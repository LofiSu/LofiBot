use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEBOUNCE: Duration = Duration::from_millis(300);
const RETRY: Duration = Duration::from_secs(2);

enum Command {
    Load { conversation: String, revision: u64 },
    Observed { conversation: String, generation: Option<String> },
    Save { conversation: String, draft: Draft },
    Clear { conversation: String, generation: String },
    Flush,
    Finish(Sender<io::Result<()>>),
}

pub(crate) enum Event {
    Loaded { conversation: String, revision: u64, result: io::Result<Option<Draft>>, recovery: Option<Vec<Draft>> },
    Recovery { conversation: String, snapshots: Option<Vec<Draft>>, cleared: Option<String> },
    SaveFailed(bool),
}

#[derive(Clone)]
pub(crate) struct Draft {
    pub(crate) generation: String,
    pub(crate) text: String,
}

impl Draft {
    pub(crate) fn new(text: String) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let generation = format!("{}-{nanos}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        Self { generation, text }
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
    pub(crate) fn open(waker: rune::Waker) -> io::Result<Self> {
        let home = crate::bridge::agent_home()?;
        Self::at(profile_drafts(&home), waker)
    }

    fn at(root: PathBuf, waker: rune::Waker) -> io::Result<Self> {
        let (commands, incoming) = mpsc::channel();
        let (outgoing, events) = mpsc::channel();
        std::thread::Builder::new()
            .name("lofibot-drafts".into())
            .spawn(move || worker(&root, incoming, |event| {
                if outgoing.send(event).is_ok() {
                    waker();
                }
            }))?;
        Ok(Self { commands, events })
    }

    pub(crate) fn load(&self, conversation: String, revision: u64) -> bool {
        self.commands.send(Command::Load { conversation, revision }).is_ok()
    }

    pub(crate) fn observe(&self, conversation: String, generation: Option<String>) -> bool {
        self.commands.send(Command::Observed { conversation, generation }).is_ok()
    }

    pub(crate) fn save(&self, conversation: String, draft: Draft) -> bool {
        self.commands.send(Command::Save { conversation, draft }).is_ok()
    }

    pub(crate) fn clear(&self, conversation: String, generation: String) -> bool {
        self.commands.send(Command::Clear { conversation, generation }).is_ok()
    }

    pub(crate) fn flush(&self) -> bool {
        self.commands.send(Command::Flush).is_ok()
    }

    pub(crate) fn next(&self) -> Option<Event> {
        self.events.try_recv().ok()
    }

    pub(crate) fn finish(self) -> io::Result<()> {
        let (done, wait) = mpsc::channel();
        self.commands.send(Command::Finish(done))
            .map_err(|_| io::Error::other("Draft worker stopped"))?;
        // Close waits only briefly for the background flush. A failed or
        // unfinished flush is reported, while the previous disk version survives.
        wait.recv_timeout(DEBOUNCE).map_err(io::Error::other)?
    }
}

fn profile_drafts(home: &Path) -> PathBuf {
    home.join("desktop-drafts")
}

fn worker(root: &Path, commands: Receiver<Command>, emit: impl Fn(Event)) {
    let instance = Draft::new(String::new()).generation;
    let mut pending = HashMap::<String, Draft>::new();
    let mut clears = HashSet::<(String, String)>::new();
    let mut observed = HashMap::<String, String>::new();
    let mut due: Option<Instant> = None;
    let mut save_failed = false;
    loop {
        let command = match due {
            Some(deadline) => commands.recv_timeout(deadline.saturating_duration_since(Instant::now())),
            None => commands.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let finish = match command {
            Ok(Command::Load { conversation, revision }) => {
                let result = match pending.get(&conversation) {
                    Some(draft) => Ok(Some(draft.clone())),
                    _ => read(root, &conversation),
                };
                let recovery = read_recovery(root, &conversation).ok();
                emit(Event::Loaded { conversation, revision, result, recovery });
                continue;
            }
            Ok(Command::Observed { conversation, generation }) => {
                match generation {
                    Some(generation) if pending.get(&conversation).is_some_and(|draft| draft.generation == generation) => {}
                    Some(generation) => { observed.insert(conversation, generation); }
                    None => { observed.remove(&conversation); }
                }
                continue;
            }
            Ok(Command::Save { conversation, draft }) => {
                pending.insert(conversation, draft);
                due = Some(Instant::now() + DEBOUNCE);
                continue;
            }
            Ok(Command::Clear { conversation, generation }) => {
                if pending.get(&conversation).is_some_and(|draft| draft.generation == generation) {
                    pending.remove(&conversation);
                }
                clears.insert((conversation, generation));
                None
            }
            Ok(Command::Flush) | Err(RecvTimeoutError::Timeout) => None,
            Ok(Command::Finish(done)) => Some(Some(done)),
            Err(RecvTimeoutError::Disconnected) => Some(None),
        };
        let mut failure = None;
        pending.retain(|conversation, draft| {
            let expected = observed.get(conversation).map(String::as_str);
            let result = write(root, conversation, draft, expected).and_then(|saved| {
                if saved {
                    observed.insert(conversation.clone(), draft.generation.clone());
                } else {
                    write_record(&recovery_path(root, conversation, &instance)?, draft)?;
                    emit(Event::Recovery {
                        conversation: conversation.clone(),
                        snapshots: read_recovery(root, conversation).ok(),
                        cleared: None,
                    });
                }
                Ok(())
            });
            retain_failed(&mut failure, result)
        });
        clears.retain(|(conversation, generation)| {
            let result = clear(root, conversation, generation).and_then(|()| {
                let recovery = recovery_path(root, conversation, &instance)?;
                if read_record(&recovery)?.is_some_and(|draft| draft.generation == *generation) {
                    fs::remove_file(recovery)?;
                }
                if observed.get(conversation) == Some(generation) {
                    observed.remove(conversation);
                }
                emit(Event::Recovery {
                    conversation: conversation.clone(),
                    snapshots: read_recovery(root, conversation).ok(),
                    cleared: Some(generation.clone()),
                });
                Ok(())
            });
            retain_failed(&mut failure, result)
        });
        let failed = failure.is_some();
        if failed != save_failed {
            emit(Event::SaveFailed(failed));
            save_failed = failed;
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

fn retain_failed(failure: &mut Option<io::Error>, result: io::Result<()>) -> bool {
    match result {
        Ok(()) => false,
        Err(error) => {
            failure.get_or_insert(error);
            true
        }
    }
}

fn draft_path(root: &Path, conversation: &str) -> io::Result<PathBuf> {
    if !crate::projects::valid_conversation(conversation) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid conversation ID"));
    }
    // Hex keeps case-sensitive conversation IDs distinct on case-insensitive volumes.
    let file: String = conversation.bytes().map(|byte| format!("{byte:02x}")).collect();
    Ok(root.join(file))
}

fn read(root: &Path, conversation: &str) -> io::Result<Option<Draft>> {
    read_record(&draft_path(root, conversation)?)
}

fn read_record(path: &Path) -> io::Result<Option<Draft>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.is_file() => Err(io::Error::other("Draft is not a regular file")),
        Ok(_) => {
            let raw = fs::read_to_string(path)?;
            let (generation, text) = raw.split_once('\n')
                .filter(|(generation, _)| !generation.is_empty())
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid draft record"))?;
            Ok(Some(Draft { generation: generation.to_owned(), text: text.to_owned() }))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn lock(root: &Path, conversation: &str) -> io::Result<fs::File> {
    let path = draft_path(root, conversation)?.with_extension("lock");
    fs::create_dir_all(root)?;
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let lock = options.open(path)?;
    lock.lock()?;
    Ok(lock)
}

fn clear(root: &Path, conversation: &str, generation: &str) -> io::Result<()> {
    let _lock = lock(root, conversation)?;
    if read(root, conversation)?.is_some_and(|draft| draft.generation == generation) {
        fs::remove_file(draft_path(root, conversation)?)?;
    }
    Ok(())
}

fn recovery_directory(root: &Path, conversation: &str) -> io::Result<PathBuf> {
    draft_path(&root.join("recovery"), conversation)
}

fn recovery_path(root: &Path, conversation: &str, instance: &str) -> io::Result<PathBuf> {
    Ok(recovery_directory(root, conversation)?.join(instance))
}

fn read_recovery(root: &Path, conversation: &str) -> io::Result<Vec<Draft>> {
    let directory = recovery_directory(root, conversation)?;
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut snapshots = Vec::new();
    for entry in entries {
        let entry = entry?;
        if !entry.file_type()?.is_file() || entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        if let Some(draft) = read_record(&entry.path())? {
            let modified = entry.metadata().and_then(|metadata| metadata.modified());
            match modified {
                Ok(modified) => snapshots.push((modified, draft)),
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            }
        }
    }
    snapshots.sort_unstable_by(|(a_time, a), (b_time, b)| {
        b_time.cmp(a_time).then_with(|| b.generation.cmp(&a.generation))
    });
    Ok(snapshots.into_iter().map(|(_, draft)| draft).collect())
}

fn write(root: &Path, conversation: &str, draft: &Draft, expected: Option<&str>) -> io::Result<bool> {
    let path = draft_path(root, conversation)?;
    let _lock = lock(root, conversation)?;
    if read(root, conversation)?.as_ref().map(|draft| draft.generation.as_str()) != expected {
        return Ok(false);
    }
    write_record(&path, draft)?;
    Ok(true)
}

fn write_record(path: &Path, draft: &Draft) -> io::Result<()> {
    let root = path.parent().ok_or_else(|| io::Error::other("Invalid draft path"))?;
    fs::create_dir_all(root)?;
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    fs::create_dir_all(root)?;
    let temp = root.join(format!(
        ".draft-{}-{}", std::process::id(), NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let result = writeln!(file, "{}", draft.generation)
        .and_then(|()| file.write_all(draft.text.as_bytes()))
        .and_then(|()| file.sync_all());
    drop(file);
    let result = result.and_then(|()| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn fixture(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("lofibot-drafts-{name}-{}", std::process::id()))
    }

    fn load(drafts: &Drafts, conversation: &str, revision: u64) -> Option<Draft> {
        assert!(drafts.load(conversation.into(), revision));
        match drafts.events.recv_timeout(Duration::from_secs(2)).unwrap() {
            Event::Loaded { revision: received, result, .. } => {
                assert_eq!(received, revision);
                let draft = result.unwrap();
                assert!(drafts.observe(conversation.into(), draft.as_ref().map(|draft| draft.generation.clone())));
                draft
            }
            _ => panic!("expected a draft load result"),
        }
    }

    #[test]
    fn retries_a_failed_write_without_losing_the_latest_text() {
        let root = fixture("retry");
        fs::write(&root, "not a directory").unwrap();
        let drafts = Drafts::at(root.clone(), Arc::new(|| {})).unwrap();
        assert!(drafts.save("local".into(), Draft::new("unsaved".into())));
        assert!(drafts.flush());
        assert!(matches!(
            drafts.events.recv_timeout(Duration::from_secs(2)).unwrap(),
            Event::SaveFailed(true)
        ));
        assert_eq!(load(&drafts, "local", 5).unwrap().text, "unsaved");
        fs::remove_file(&root).unwrap();
        assert!(drafts.save("local".into(), Draft::new("latest".into())));
        assert!(drafts.flush());
        assert!(matches!(
            drafts.events.recv_timeout(Duration::from_secs(2)).unwrap(),
            Event::SaveFailed(false)
        ));
        drafts.finish().unwrap();
        assert_eq!(read(&root, "local").unwrap().unwrap().text, "latest");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn close_reports_a_write_failure() {
        let root = fixture("close");
        fs::write(&root, "not a directory").unwrap();
        let drafts = Drafts::at(root.clone(), Arc::new(|| {})).unwrap();
        assert!(drafts.save("local".into(), Draft::new("unsaved".into())));
        assert!(drafts.finish().is_err());
        fs::remove_file(root).unwrap();
    }

    #[test]
    fn restores_exact_drafts_and_clears_only_the_selected_conversation() {
        let root = fixture("restore");
        let waker: rune::Waker = Arc::new(|| {});
        let first = Drafts::at(root.clone(), waker.clone()).unwrap();
        let second = Drafts::at(root.clone(), waker.clone()).unwrap();
        assert!(first.save("Case".into(), Draft::new(" superseded ".into())));
        assert!(first.save("Case".into(), Draft::new(" 你好\n ".into())));
        assert!(second.save("case".into(), Draft::new("other conversation".into())));
        first.finish().unwrap();
        second.finish().unwrap();

        let reopened = Drafts::at(root.clone(), waker).unwrap();
        let draft = load(&reopened, "Case", 4).unwrap();
        assert_eq!(draft.text, " 你好\n ");
        assert!(reopened.clear("Case".into(), draft.generation));
        reopened.finish().unwrap();
        assert!(read(&root, "Case").unwrap().is_none());
        assert_eq!(read(&root, "case").unwrap().unwrap().text, "other conversation");
        assert!(draft_path(&root, "../outside").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn does_not_clear_a_newer_generation_from_another_window() {
        let root = fixture("concurrent");
        let waker: rune::Waker = Arc::new(|| {});
        let first = Drafts::at(root.clone(), waker.clone()).unwrap();
        let second = Drafts::at(root.clone(), waker).unwrap();
        let sent = Draft::new("first".into());
        assert!(first.save("local".into(), sent.clone()));
        assert!(first.flush());
        assert_eq!(load(&first, "local", 1).unwrap().generation, sent.generation);

        assert_eq!(load(&second, "local", 1).unwrap().generation, sent.generation);
        let newer = Draft::new("newer".into());
        assert!(second.save("local".into(), newer.clone()));
        second.finish().unwrap();
        assert!(first.clear("local".into(), sent.generation));
        first.finish().unwrap();
        assert_eq!(read(&root, "local").unwrap().unwrap().generation, newer.generation);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_edit_before_an_unapplied_load_preserves_the_other_windows_draft() {
        let root = fixture("unapplied-load");
        let waker: rune::Waker = Arc::new(|| {});
        let first = Drafts::at(root.clone(), waker.clone()).unwrap();
        let second = Drafts::at(root.clone(), waker).unwrap();
        let existing = Draft::new("other window".into());
        assert!(second.save("local".into(), existing.clone()));
        second.finish().unwrap();

        assert!(first.load("local".into(), 1));
        assert!(matches!(first.events.recv_timeout(Duration::from_secs(2)).unwrap(),
            Event::Loaded { result: Ok(Some(draft)), .. } if draft.generation == existing.generation));
        let local = Draft::new("typed before the load reached the editor".into());
        assert!(first.save("local".into(), local.clone()));
        first.finish().unwrap();
        assert_eq!(read(&root, "local").unwrap().unwrap().generation, existing.generation);
        assert!(read_recovery(&root, "local").unwrap().iter().any(|draft| draft.generation == local.generation));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_delayed_send_flush_does_not_replace_another_windows_draft() {
        let root = fixture("stale-save");
        let waker: rune::Waker = Arc::new(|| {});
        let first = Drafts::at(root.clone(), waker.clone()).unwrap();
        let second = Drafts::at(root.clone(), waker).unwrap();
        assert!(load(&first, "local", 1).is_none());
        let newer = Draft::new("newer".into());
        assert!(second.save("local".into(), newer.clone()));
        second.finish().unwrap();

        let stale = Draft::new("stale".into());
        assert!(first.save("local".into(), stale.clone()));
        assert!(first.flush());
        assert!(matches!(
            first.events.recv_timeout(Duration::from_secs(2)).unwrap(),
            Event::Recovery { conversation, snapshots: Some(snapshots), cleared: None }
                if conversation == "local" && snapshots.iter().any(|draft| draft.generation == stale.generation)
        ));
        assert!(first.clear("local".into(), stale.generation));
        first.finish().unwrap();
        assert_eq!(read(&root, "local").unwrap().unwrap().generation, newer.generation);
        assert!(read_recovery(&root, "local").unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn conflict_recovery_survives_worker_restart_without_overwriting_normal_draft() {
        let root = fixture("reopen-conflict");
        let waker: rune::Waker = Arc::new(|| {});
        let window = Drafts::at(root.clone(), waker.clone()).unwrap();
        assert!(load(&window, "local", 1).is_none());
        let other = Draft::new("normal".into());
        assert!(write(&root, "local", &other, None).unwrap());
        let exact = "  草稿\n有空格  ";
        assert!(window.save("local".into(), Draft::new(exact.into())));
        window.finish().unwrap();

        let reopened = Drafts::at(root.clone(), waker).unwrap();
        assert!(reopened.load("local".into(), 1));
        assert!(matches!(
            reopened.events.recv_timeout(Duration::from_secs(2)).unwrap(),
            Event::Loaded { result: Ok(Some(normal)), recovery: Some(recovery), .. }
                if normal.text == "normal" && recovery.len() == 1 && recovery[0].text == exact
        ));
        reopened.finish().unwrap();
        assert!(read_recovery(&root, "different").unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn loads_every_recovery_for_the_selected_conversation() {
        let root = fixture("inventory");
        let normal = Draft::new("normal".into());
        assert!(write(&root, "local", &normal, None).unwrap());
        let waker: rune::Waker = Arc::new(|| {});
        let first = Drafts::at(root.clone(), waker.clone()).unwrap();
        let second = Drafts::at(root.clone(), waker.clone()).unwrap();
        assert!(first.save("local".into(), Draft::new("  first\n".into())));
        assert!(second.save("local".into(), Draft::new("second  ".into())));
        assert!(second.save("another".into(), Draft::new("unrelated".into())));
        first.finish().unwrap();
        second.finish().unwrap();

        let reopened = Drafts::at(root.clone(), waker).unwrap();
        assert!(reopened.load("local".into(), 1));
        assert!(matches!(
            reopened.events.recv_timeout(Duration::from_secs(2)).unwrap(),
            Event::Loaded { result: Ok(Some(normal)), recovery: Some(snapshots), .. }
                if normal.text == "normal" && snapshots.len() == 2
                    && snapshots.iter().any(|draft| draft.text == "  first\n")
                    && snapshots.iter().any(|draft| draft.text == "second  ")
        ));
        reopened.finish().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_delayed_recovery_snapshot_cannot_reappear_while_clear_is_pending() {
        let mut inventory = RecoveryInventory::default();
        let sent = Draft::new("sent".into());
        let unrelated = Draft::new("recoverable".into());
        inventory.begin_clear(sent.generation.clone());
        inventory.replace(vec![sent.clone(), unrelated.clone()]);
        assert_eq!(inventory.entries.len(), 1);
        assert_eq!(inventory.entries[0].generation, unrelated.generation);

        inventory.replace(vec![unrelated]);
        inventory.finish_clear(&sent.generation);
        assert!(!inventory.clearing.contains(&sent.generation));
        assert_eq!(inventory.entries[0].text, "recoverable");
    }

    #[test]
    fn backend_profiles_have_independent_draft_storage() {
        let root = fixture("profiles");
        let first = profile_drafts(&root.join("first"));
        let second = profile_drafts(&root.join("second"));
        let saved = Draft::new("profile one".into());
        write(&first, "local", &saved, None).unwrap();
        assert!(read(&second, "local").unwrap().is_none());
        write(&second, "local", &Draft::new("profile two".into()), None).unwrap();
        clear(&first, "local", &saved.generation).unwrap();
        assert_eq!(read(&second, "local").unwrap().unwrap().text, "profile two");
        fs::remove_dir_all(root).unwrap();
    }
}
