//! Native editor adapter over the shared backend draft CAS protocol.
//! Generations are editor identities, not a second persistence format.
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

const DEBOUNCE: Duration = Duration::from_millis(300);
const RETRY: Duration = Duration::from_secs(2);
type Request = Arc<dyn Fn(&str, &str, Option<Value>) -> io::Result<Value> + Send + Sync>;

enum Command {
    Load {
        conversation: String,
        revision: u64,
    },
    Observed {
        conversation: String,
        generation: Option<String>,
    },
    Save {
        conversation: String,
        draft: Draft,
    },
    Clear {
        conversation: String,
        generation: String,
    },
    Flush,
    Checkpoint(Sender<io::Result<()>>),
    Finish(Sender<io::Result<()>>),
}
pub(crate) enum Event {
    Loaded {
        conversation: String,
        revision: u64,
        result: io::Result<Option<Draft>>,
        recovery: Option<Vec<Draft>>,
    },
    Recovery {
        conversation: String,
        snapshots: Option<Vec<Draft>>,
        cleared: Option<String>,
    },
    SaveFailed(bool),
}
#[derive(Clone)]
pub(crate) struct Draft {
    pub(crate) generation: String,
    pub(crate) text: String,
}
impl Draft {
    pub(crate) fn new(text: String) -> Self {
        Self {
            generation: uuid::Uuid::new_v4().to_string(),
            text,
        }
    }
}
#[derive(Default)]
pub(crate) struct RecoveryInventory {
    pub(crate) entries: Vec<Draft>,
    clearing: HashSet<String>,
}
impl RecoveryInventory {
    pub(crate) fn replace(&mut self, mut snapshots: Vec<Draft>) {
        snapshots.retain(|draft| !self.clearing.contains(&draft.generation));
        self.entries = snapshots;
    }
    pub(crate) fn begin_clear(&mut self, generation: String) {
        self.entries.retain(|draft| draft.generation != generation);
        self.clearing.insert(generation);
    }
    pub(crate) fn finish_clear(&mut self, generation: &str) {
        self.clearing.remove(generation);
    }
}
pub(crate) struct Drafts {
    commands: Sender<Command>,
    events: Receiver<Event>,
}
impl Drafts {
    pub(crate) fn open(home: &Path, waker: rune::Waker) -> io::Result<Self> {
        let profile = home.to_owned();
        Self::with_request(
            waker,
            Arc::new(move |method, path, body| {
                crate::bridge::shared_request_in(&profile, method, path, body)
            }),
        )
    }
    fn with_request(waker: rune::Waker, request: Request) -> io::Result<Self> {
        let (commands, incoming) = mpsc::channel();
        let (outgoing, events) = mpsc::channel();
        std::thread::Builder::new()
            .name("lofibot-drafts".into())
            .spawn(move || {
                worker(incoming, request, |event| {
                    if outgoing.send(event).is_ok() {
                        waker();
                    }
                })
            })?;
        Ok(Self { commands, events })
    }
    pub(crate) fn load(&self, conversation: String, revision: u64) -> bool {
        self.commands
            .send(Command::Load {
                conversation,
                revision,
            })
            .is_ok()
    }
    pub(crate) fn observe(&self, conversation: String, generation: Option<String>) -> bool {
        self.commands
            .send(Command::Observed {
                conversation,
                generation,
            })
            .is_ok()
    }
    pub(crate) fn save(&self, conversation: String, draft: Draft) -> bool {
        self.commands
            .send(Command::Save {
                conversation,
                draft,
            })
            .is_ok()
    }
    pub(crate) fn clear(&self, conversation: String, generation: String) -> bool {
        self.commands
            .send(Command::Clear {
                conversation,
                generation,
            })
            .is_ok()
    }
    pub(crate) fn flush(&self) -> bool {
        self.commands.send(Command::Flush).is_ok()
    }
    pub(crate) fn next(&self) -> Option<Event> {
        self.events.try_recv().ok()
    }
    /// Flushes queued saves without ending the worker; callers poll the receipt.
    pub(crate) fn checkpoint(&self) -> io::Result<Receiver<io::Result<()>>> {
        let (done, wait) = mpsc::channel();
        self.commands
            .send(Command::Checkpoint(done))
            .map_err(|_| io::Error::other("Draft worker stopped"))?;
        Ok(wait)
    }
    pub(crate) fn finish(self) -> io::Result<()> {
        let (done, wait) = mpsc::channel();
        self.commands
            .send(Command::Finish(done))
            .map_err(|_| io::Error::other("Draft worker stopped"))?;
        wait.recv_timeout(Duration::from_secs(5))
            .map_err(|_| io::Error::other("Draft save did not finish"))?
    }
}
fn path(conversation: &str) -> io::Result<String> {
    if !crate::projects::valid_conversation(conversation) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid conversation ID",
        ));
    }
    Ok(format!("/api/workspace/drafts/{conversation}"))
}
fn normal(value: &Value) -> Option<Draft> {
    Some(Draft {
        generation: value["revision"].as_str()?.into(),
        text: value["text"].as_str()?.into(),
    })
}
fn recovery(value: &Value) -> Vec<Draft> {
    value["recovery"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            Some(Draft {
                generation: format!("recovery:{}", item["id"].as_str()?),
                text: item["text"].as_str()?.into(),
            })
        })
        .collect()
}
#[derive(Clone)]
enum Saved {
    Normal(String),
    Recovery(String),
}
fn worker(commands: Receiver<Command>, request: Request, emit: impl Fn(Event)) {
    let mut pending = HashMap::<String, Draft>::new();
    let mut clears = HashSet::<(String, String)>::new();
    let mut observed = HashMap::<String, Option<String>>::new();
    // A load only becomes write authority when the UI acknowledges applying it.
    let mut loads = HashMap::<(String, Option<String>), Option<String>>::new();
    let mut aliases = HashMap::<(String, String), Saved>::new();
    let mut due: Option<Instant> = None;
    let mut save_failed = false;
    loop {
        let command = match due {
            Some(at) => commands.recv_timeout(at.saturating_duration_since(Instant::now())),
            None => commands.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let mut checkpoint = None;
        let finish = match command {
            Ok(Command::Load {
                conversation,
                revision,
            }) => {
                let response = path(&conversation).and_then(|path| request("GET", &path, None));
                let (result, snapshots) = match response {
                    Ok(value) => {
                        let saved = normal(&value["draft"]);
                        let generation = saved.as_ref().map(|draft| draft.generation.clone());
                        loads.insert(
                            (conversation.clone(), generation),
                            value["revision"].as_str().map(str::to_owned),
                        );
                        (
                            Ok(pending.get(&conversation).cloned().or(saved)),
                            Some(recovery(&value)),
                        )
                    }
                    Err(error) => (Err(error), None),
                };
                emit(Event::Loaded {
                    conversation,
                    revision,
                    result,
                    recovery: snapshots,
                });
                continue;
            }
            Ok(Command::Observed {
                conversation,
                generation,
            }) => {
                if pending
                    .get(&conversation)
                    .is_some_and(|draft| Some(&draft.generation) == generation.as_ref())
                {
                    continue;
                }
                if let Some(revision) = loads.remove(&(conversation.clone(), generation.clone())) {
                    observed.insert(conversation, revision);
                } else if let Some(generation) = generation {
                    if let Some(Saved::Normal(revision)) =
                        aliases.get(&(conversation.clone(), generation))
                    {
                        observed.insert(conversation, Some(revision.clone()));
                    }
                }
                continue;
            }
            Ok(Command::Save {
                conversation,
                draft,
            }) => {
                pending.insert(conversation, draft);
                due = Some(Instant::now() + DEBOUNCE);
                continue;
            }
            Ok(Command::Clear {
                conversation,
                generation,
            }) => {
                if pending
                    .get(&conversation)
                    .is_some_and(|draft| draft.generation == generation)
                {
                    pending.remove(&conversation);
                }
                clears.insert((conversation, generation));
                None
            }
            Ok(Command::Flush) | Err(RecvTimeoutError::Timeout) => None,
            Ok(Command::Checkpoint(done)) => {
                checkpoint = Some(done);
                None
            }
            Ok(Command::Finish(done)) => Some(Some(done)),
            Err(RecvTimeoutError::Disconnected) => Some(None),
        };
        let mut failure = None;
        pending.retain(|conversation, draft| {
            let result = (|| {
                let route = path(conversation)?;
                let value = request("POST", &route, Some(json!({"text":draft.text,"expectedRevision":observed.get(conversation).cloned().flatten()})))?;
                match value["status"].as_str() {
                    Some("saved") => { let revision = value["draft"]["revision"].as_str().ok_or_else(|| io::Error::other("Invalid draft save receipt"))?.to_owned(); observed.insert(conversation.clone(), Some(revision.clone())); aliases.insert((conversation.clone(), draft.generation.clone()), Saved::Normal(revision)); },
                    Some("conflict") => { let id = value["candidate"]["id"].as_str().ok_or_else(|| io::Error::other("Invalid draft conflict receipt"))?.to_owned(); aliases.insert((conversation.clone(), draft.generation.clone()), Saved::Recovery(id));
                        let snapshots = request("GET", &route, None)?; emit(Event::Recovery { conversation: conversation.clone(), snapshots: Some(recovery(&snapshots)), cleared: None }); },
                    _ => return Err(io::Error::other("Invalid draft receipt")),
                } Ok(())
            })(); retain_failed(&mut failure, result)
        });
        clears.retain(|(conversation, generation)| {
            let result = (|| {
                let route = path(conversation)?;
                let saved = aliases
                    .get(&(conversation.clone(), generation.clone()))
                    .cloned()
                    .unwrap_or_else(|| match generation.strip_prefix("recovery:") {
                        Some(id) => Saved::Recovery(id.into()),
                        None => Saved::Normal(generation.clone()),
                    });
                let cleared = match saved {
                    Saved::Normal(revision) => {
                        request(
                            "POST",
                            &format!("{route}/clear"),
                            Some(json!({"revision":revision})),
                        )?["cleared"]
                            == true
                    }
                    Saved::Recovery(id) => {
                        if !valid_identifier(&id) {
                            return Err(io::Error::other("Invalid recovery identity"));
                        }
                        request(
                            "POST",
                            &format!("{route}/recovery/{id}/discard"),
                            Some(json!({})),
                        )?;
                        false
                    }
                };
                let current = request("GET", &route, None)?;
                if cleared && current["draft"].is_null() {
                    observed.insert(
                        conversation.clone(),
                        current["revision"].as_str().map(str::to_owned),
                    );
                }
                emit(Event::Recovery {
                    conversation: conversation.clone(),
                    snapshots: Some(recovery(&current)),
                    cleared: Some(generation.clone()),
                });
                Ok(())
            })();
            retain_failed(&mut failure, result)
        });
        let failed = failure.is_some();
        if failed != save_failed {
            emit(Event::SaveFailed(failed));
            save_failed = failed;
        }
        if let Some(done) = checkpoint {
            let result = failure.as_ref().map_or(Ok(()), |error| {
                Err(io::Error::new(
                    error.kind(),
                    "Draft checkpoint failed; retry after reconnecting",
                ))
            });
            let _ = done.send(result);
        }
        if let Some(done) = finish {
            if let Some(done) = done {
                let _ = done.send(failure.map_or(Ok(()), Err));
            }
            break;
        }
        due = failed.then(|| Instant::now() + RETRY);
    }
}
fn valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
fn retain_failed(failure: &mut Option<io::Error>, result: io::Result<()>) -> bool {
    match result {
        Ok(()) => false,
        Err(error) => {
            failure.get_or_insert(error);
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Backend {
        draft: Option<Value>,
        revision: Option<String>,
        recovery: Vec<Value>,
        next: usize,
    }
    fn backend() -> (Request, Arc<Mutex<Backend>>) {
        let state = Arc::new(Mutex::new(Backend::default()));
        let owned = state.clone();
        let request: Request = Arc::new(move |method, route, body| {
            let mut s = owned.lock().unwrap();
            if method == "GET" {
                return Ok(json!({"draft":s.draft,"revision":s.revision,"recovery":s.recovery}));
            }
            let body = body.unwrap();
            s.next += 1;
            let revision = format!("r{}", s.next);
            if route.ends_with("/clear") {
                let cleared = body["revision"].as_str() == s.revision.as_deref();
                if cleared {
                    s.draft = None;
                    s.revision = Some(revision);
                }
                return Ok(json!({"cleared":cleared}));
            }
            if route.ends_with("/discard") {
                let id = route.split('/').nth_back(1).unwrap();
                s.recovery.retain(|v| v["id"] != id);
                return Ok(json!({"discarded":true}));
            }
            if body["expectedRevision"].as_str() != s.revision.as_deref() {
                let candidate = json!({"id":revision,"revision":revision,"text":body["text"]});
                s.recovery.push(candidate.clone());
                return Ok(
                    json!({"status":"conflict","currentRevision":s.revision,"candidate":candidate}),
                );
            }
            let draft = json!({"revision":revision,"text":body["text"]});
            s.revision = Some(revision);
            s.draft = Some(draft.clone());
            Ok(json!({"status":"saved","draft":draft}))
        });
        (request, state)
    }
    fn load(drafts: &Drafts, apply: bool) -> Option<Draft> {
        assert!(drafts.load("local".into(), 1));
        loop {
            if let Event::Loaded { result, .. } =
                drafts.events.recv_timeout(Duration::from_secs(2)).unwrap()
            {
                let value = result.unwrap();
                if apply {
                    assert!(
                        drafts
                            .observe("local".into(), value.as_ref().map(|d| d.generation.clone()))
                    );
                }
                return value;
            }
        }
    }
    fn draft_worker(request: Request) -> Drafts {
        Drafts::with_request(Arc::new(|| {}), request).unwrap()
    }
    #[test]
    fn saved_editor_generation_clears_its_backend_revision_and_tombstone_accepts_next_edit() {
        let (request, state) = backend();
        let d = draft_worker(request);
        assert!(load(&d, true).is_none());
        let sent = Draft::new(" 你好\n ".into());
        d.save("local".into(), sent.clone());
        d.flush();
        load(&d, true);
        assert_eq!(
            state.lock().unwrap().draft.as_ref().unwrap()["text"],
            " 你好\n "
        );
        d.clear("local".into(), sent.generation);
        d.flush();
        load(&d, true);
        assert!(state.lock().unwrap().draft.is_none());
        d.save("local".into(), Draft::new("next".into()));
        d.finish().unwrap();
        let s = state.lock().unwrap();
        assert_eq!(s.draft.as_ref().unwrap()["text"], "next");
        assert!(s.recovery.is_empty());
    }
    #[test]
    fn stale_save_is_recoverable_and_stale_clear_never_removes_another_windows_draft() {
        let (request, state) = backend();
        let a = draft_worker(request.clone());
        let b = draft_worker(request);
        load(&a, true);
        load(&b, true);
        let sent = Draft::new("first".into());
        a.save("local".into(), sent.clone());
        a.flush();
        load(&a, true);
        load(&b, true);
        b.save("local".into(), Draft::new("newer".into()));
        b.finish().unwrap();
        a.clear("local".into(), sent.generation);
        a.save("local".into(), Draft::new("stale".into()));
        a.finish().unwrap();
        let s = state.lock().unwrap();
        assert_eq!(s.draft.as_ref().unwrap()["text"], "newer");
        assert_eq!(s.recovery.len(), 1);
        assert_eq!(s.recovery[0]["text"], "stale");
    }
    #[test]
    fn unapplied_load_does_not_grant_write_authority() {
        let (request, state) = backend();
        let a = draft_worker(request.clone());
        a.save("local".into(), Draft::new("other window".into()));
        a.finish().unwrap();
        let b = draft_worker(request);
        load(&b, false);
        b.save(
            "local".into(),
            Draft::new("typed before load applied".into()),
        );
        b.finish().unwrap();
        let s = state.lock().unwrap();
        assert_eq!(s.draft.as_ref().unwrap()["text"], "other window");
        assert_eq!(s.recovery[0]["text"], "typed before load applied");
    }
    #[test]
    fn a_failed_checkpoint_keeps_pending_text_and_the_worker_can_retry() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let (base, state) = backend();
        let failing = Arc::new(AtomicBool::new(true));
        let flag = failing.clone();
        let request: Request = Arc::new(move |method, route, body| {
            if method == "POST" && flag.load(Ordering::SeqCst) {
                return Err(io::Error::other("injected offline backend"));
            }
            base(method, route, body)
        });
        let drafts = draft_worker(request);
        drafts.save("local".into(), Draft::new("unsaved exact text".into()));
        assert!(
            drafts
                .checkpoint()
                .unwrap()
                .recv_timeout(Duration::from_secs(2))
                .unwrap()
                .is_err()
        );
        assert!(state.lock().unwrap().draft.is_none());
        failing.store(false, Ordering::SeqCst);
        drafts
            .checkpoint()
            .unwrap()
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap();
        assert_eq!(
            state.lock().unwrap().draft.as_ref().unwrap()["text"],
            "unsaved exact text"
        );
        drafts.save("local".into(), Draft::new("still editable".into()));
        drafts
            .checkpoint()
            .unwrap()
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap();
        assert_eq!(
            state.lock().unwrap().draft.as_ref().unwrap()["text"],
            "still editable"
        );
        drafts.finish().unwrap();
    }
    #[test]
    fn recovery_acknowledgement_filters_delayed_inventory() {
        let mut r = RecoveryInventory::default();
        r.begin_clear("recovery:r1".into());
        r.replace(vec![
            Draft {
                generation: "recovery:r1".into(),
                text: "old".into(),
            },
            Draft {
                generation: "recovery:r2".into(),
                text: "keep".into(),
            },
        ]);
        assert_eq!(r.entries.len(), 1);
        assert_eq!(r.entries[0].text, "keep");
        r.finish_clear("recovery:r1");
    }
}
