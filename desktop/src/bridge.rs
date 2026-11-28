use std::ffi::{OsStr, OsString};
use std::io::{self, BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};

use rune::Waker;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", content = "text", rename_all = "lowercase")]
pub enum Event {
    Model(String),
    History(Vec<HistoryEntry>),
    Catalog(Vec<Conversation>),
    ConnectionError(String),
    Delta(String),
    Reply(String),
    Status(String),
    Error(String),
    #[serde(skip)]
    Approval(ApprovalResponse),
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Approved,
    Denied,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub task_id: String,
    pub approval_id: String,
    pub action_id: String,
    pub question: String,
    pub task_title: String,
    pub requested_at: String,
    pub action: String,
    pub paused: bool,
    pub requires_note: bool,
}

impl Approval {
    pub fn note_key(&self) -> (String, String) {
        (self.approval_id.clone(), self.action_id.clone())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalContinuation {
    pub task_id: String,
    pub approval_id: String,
    pub decision: ContinuationDecision,
    pub state: ContinuationState,
    pub replies: Vec<ContinuationReply>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContinuationDecision {
    Approved,
    Denied,
    Dismissed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ContinuationState {
    Queued,
    Retrying,
    Running,
    Completed,
    Failed,
}

impl ContinuationState {
    pub fn needs_refresh(self) -> bool {
        matches!(self, Self::Queued | Self::Retrying | Self::Running)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinuationReply {
    pub id: String,
    pub text: String,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum ApprovalResponse {
    #[serde(rename = "approvals.snapshot")]
    Snapshot {
        request_id: String,
        approvals: Vec<Approval>,
        #[serde(default)]
        continuations: Vec<ApprovalContinuation>,
    },
    #[serde(rename = "approval.decided")]
    Decided {
        request_id: String,
        approvals: Vec<Approval>,
        resume_failed: bool,
        #[serde(default)]
        continuations: Vec<ApprovalContinuation>,
    },
    #[serde(rename = "request.error")]
    Error { request_id: String, message: String },
}

impl ApprovalResponse {
    pub fn request_id(&self) -> &str {
        match self {
            Self::Snapshot { request_id, .. }
            | Self::Decided { request_id, .. }
            | Self::Error { request_id, .. } => request_id,
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum ApprovalRequest {
    #[serde(rename = "approvals.list")]
    List { request_id: String },
    #[serde(rename = "approval.decide")]
    Decide {
        request_id: String,
        task_id: String,
        approval_id: String,
        action_id: String,
        decision: Decision,
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
}

pub enum Request {
    Chat(String),
    Approval(ApprovalRequest),
}

#[derive(Clone, Debug, Deserialize)]
pub struct Conversation {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Deserialize)]
pub struct HistoryEntry {
    pub id: String,
    pub role: HistoryRole,
    pub text: String,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoryRole {
    User,
    Assistant,
}

impl Event {
    fn terminal(&self) -> bool {
        matches!(self, Self::Reply(_) | Self::Error(_))
    }
}

#[derive(Clone, Default)]
pub struct Shutdown(Arc<BridgeControl>);

#[derive(Default)]
struct BridgeControl {
    input: Mutex<Option<ChildStdin>>,
    requested: AtomicBool,
}

impl Shutdown {
    pub fn request(&self) {
        self.0.requested.store(true, Ordering::SeqCst);
        self.close_input();
    }

    fn close_input(&self) {
        if let Ok(mut slot) = self.0.input.try_lock()
            && let Some(mut input) = slot.take()
        {
            let _ = input.write_all(b"{\"shutdown\":true}\n");
        }
    }
}

struct Bridge {
    child: Child,
    shutdown: Shutdown,
    output: Option<BufReader<ChildStdout>>,
}

impl Bridge {
    fn start(shutdown: Shutdown, conversation: &OsStr) -> io::Result<Self> {
        if shutdown.0.requested.load(Ordering::SeqCst) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "Desktop is closing",
            ));
        }
        let executable = std::env::var_os("LOFIBOT_DESKTOP_CLI");
        let mut command = executable.map_or_else(
            || {
                let mut command = Command::new("node");
                command
                    .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
                    .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/../dist/cli/main.js"));
                command
            },
            Command::new,
        );
        let mut child = command
            .arg("desktop-bridge")
            .env("LOFIBOT_DESKTOP_CONVERSATION", conversation)
            .env(
                "LOFIBOT_DESKTOP_PARENT_PID",
                std::process::id().to_string(),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?;
        *shutdown.0.input.lock().expect("bridge stdin lock") = child.stdin.take();
        if shutdown.0.requested.load(Ordering::SeqCst) {
            shutdown.close_input();
        }
        let output = BufReader::new(child.stdout.take().expect("piped stdout"));
        Ok(Self {
            child,
            shutdown,
            output: Some(output),
        })
    }

    fn write_request(&self, payload: &impl Serialize) -> io::Result<()> {
        {
            let mut slot = self.shutdown.0.input.lock().expect("bridge stdin lock");
            let input = slot.as_mut().ok_or_else(|| {
                io::Error::new(io::ErrorKind::BrokenPipe, "Agent bridge is closing")
            })?;
            serde_json::to_writer(&mut *input, payload)?;
            input.write_all(b"\n")?;
            input.flush()?;
        }
        if self.shutdown.0.requested.load(Ordering::SeqCst) {
            self.shutdown.close_input();
        }
        Ok(())
    }

    fn send(&mut self, request: &Request, emit: &impl Fn(Event)) -> io::Result<()> {
        match request {
            Request::Approval(request) => {
                self.write_request(request)?;
                let response: ApprovalResponse = self.read_event()?;
                let (id, decision) = match request {
                    ApprovalRequest::List { request_id } => (request_id, false),
                    ApprovalRequest::Decide { request_id, .. } => (request_id, true),
                };
                let matches_operation = match response {
                    ApprovalResponse::Snapshot { .. } => !decision,
                    ApprovalResponse::Decided { .. } => decision,
                    ApprovalResponse::Error { .. } => true,
                };
                if response.request_id() != id || !matches_operation {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "Unexpected approval response"));
                }
                emit(Event::Approval(response));
                return Ok(());
            }
            Request::Chat(text) => self.write_request(&serde_json::json!({ "text": text }))?,
        }
        loop {
            let event: Event = self.read_event()?;
            let terminal = event.terminal();
            emit(event);
            if terminal {
                return Ok(());
            }
        }
    }
    fn read_event<T: DeserializeOwned>(&mut self) -> io::Result<T> {
        let mut line = String::new();
        if self.output.as_mut().expect("bridge stdout").read_line(&mut line)? == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "Agent bridge exited",
            ));
        }
        Ok(serde_json::from_str(&line)?)
    }

    fn open(shutdown: Shutdown, conversation: &OsStr, emit: &impl Fn(Event)) -> Option<Self> {
        let result = (|| {
            let mut bridge = Self::start(shutdown, conversation)?;
            match bridge.read_event()? {
                Event::Model(label) => match (
                    bridge.read_event()?,
                    bridge.read_event()?,
                    bridge.read_event()?,
                ) {
                    (Event::History(entries), Event::Catalog(catalog), Event::Status(status))
                        if status == "Ready" =>
                    {
                        emit(Event::History(entries));
                        emit(Event::Catalog(catalog));
                        emit(Event::Model(label));
                        Ok(Some(bridge))
                    }
                    _ => Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Missing desktop history or ready status",
                    )),
                },
                Event::Error(message) => {
                    emit(Event::ConnectionError(message));
                    Ok(None)
                }
                _ => Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Missing model status",
                )),
            }
        })();
        match result {
            Ok(bridge) => bridge,
            Err(error) => {
                emit(Event::ConnectionError(format!(
                    "Agent connection failed: {error}. Build the CLI with pnpm build and check your Agent configuration."
                )));
                None
            }
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.shutdown.close_input();
        // Drop stdout so an old process cannot block on a full output pipe
        // after the UI has switched away.
        self.output.take();
        let grace = if self.shutdown.0.requested.load(Ordering::SeqCst) {
            let model_timeout_ms = std::env::var("LOFIBOT_API_TIMEOUT_MS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|&value| value > 0)
                .unwrap_or(60_000);
            std::time::Duration::from_millis(model_timeout_ms.saturating_mul(2).saturating_add(30_000))
        } else {
            std::time::Duration::from_secs(1)
        };
        let started = std::time::Instant::now();
        while matches!(self.child.try_wait(), Ok(None)) && started.elapsed() < grace {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn connect(waker: Waker) -> (Sender<Request>, Receiver<Event>, Shutdown) {
    let conversation = std::env::var_os("LOFIBOT_DESKTOP_CONVERSATION")
        .unwrap_or_else(|| "local".into());
    connect_with_value(waker, conversation)
}

pub fn connect_conversation(
    waker: Waker,
    conversation: String,
) -> (Sender<Request>, Receiver<Event>, Shutdown) {
    connect_with_value(waker, conversation.into())
}

fn connect_with_value(
    waker: Waker,
    conversation: OsString,
) -> (Sender<Request>, Receiver<Event>, Shutdown) {
    let (requests, pending) = channel::<Request>();
    let (events, replies) = channel();
    let shutdown = Shutdown::default();
    let worker_shutdown = shutdown.clone();
    std::thread::spawn(move || {
        let emit = |event| {
            if events.send(event).is_ok() {
                waker();
            }
        };
        let mut bridge = Bridge::open(worker_shutdown.clone(), &conversation, &emit);
        for request in pending {
            if bridge.is_none() {
                bridge = Bridge::open(worker_shutdown.clone(), &conversation, &emit);
            }
            let Some(active) = bridge.as_mut() else {
                continue;
            };
            let result = active.send(&request, &emit);
            if let Err(error) = result {
                bridge = None;
                emit(Event::ConnectionError(format!(
                    "Agent connection failed: {error}. Build the CLI with pnpm build and check your Agent configuration."
                )));
            }
        }
    });
    (requests, replies, shutdown)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_wire_parses_continuation_status_and_persisted_reply() {
        let value = serde_json::json!({
            "type": "approvals.snapshot",
            "requestId": "continued",
            "approvals": [],
            "continuations": [{
                "taskId": "task",
                "approvalId": "approval",
                "decision": "dismissed",
                "state": "retrying",
                "replies": [{"id": "reply", "text": "Saved result", "createdAt": "2026-11-29T10:00:00Z"}]
            }]
        });
        let response: ApprovalResponse = serde_json::from_value(value).unwrap();
        assert!(matches!(response, ApprovalResponse::Snapshot { continuations, .. }
            if continuations[0].state == ContinuationState::Retrying
                && matches!(continuations[0].decision, ContinuationDecision::Dismissed)
                && continuations[0].replies[0].id == "reply"));
    }

    #[test]
    fn approval_wire_preserves_structured_request_and_reply() {
        let request = ApprovalRequest::Decide {
            request_id: "3".into(),
            task_id: "task".into(),
            approval_id: "approval".into(),
            action_id: "action".into(),
            decision: Decision::Denied,
            note: None,
        };
        assert_eq!(
            serde_json::to_value(request).unwrap(),
            serde_json::json!({
                "type": "approval.decide",
                "requestId": "3",
                "taskId": "task",
                "approvalId": "approval",
                "actionId": "action",
                "decision": "denied"
            }),
        );
        let response: ApprovalResponse = serde_json::from_value(serde_json::json!({
            "type": "approval.decided",
            "requestId": "3",
            "taskId": "task",
            "approvalId": "approval",
            "decision": "denied",
            "approvals": [],
            "resumeFailed": true
        })).unwrap();
        assert!(matches!(
            response,
            ApprovalResponse::Decided { request_id, approvals, resume_failed: true, .. }
                if request_id == "3" && approvals.is_empty()
        ));
    }

    #[test]
    fn a_shutdown_requested_during_an_input_write_prevents_a_spawn() {
        let shutdown = Shutdown::default();
        let input = shutdown.0.input.lock().unwrap();
        shutdown.request();
        drop(input);
        assert!(
            matches!(Bridge::start(shutdown, OsStr::new("local")), Err(error) if error.kind() == io::ErrorKind::Interrupted)
        );
    }

    #[cfg(unix)]
    #[test]
    fn retiring_a_conversation_allows_slow_child_shutdown() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let marker = std::env::temp_dir().join(format!("lofibot-bridge-exit-{}-{stamp}", std::process::id()));
        let mut child = Command::new("sh")
            .args(["-c", "sleep 1.2 && : > \"$1\"", "lofibot-test"])
            .arg(&marker)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let output = Some(BufReader::new(child.stdout.take().unwrap()));
        let shutdown = Shutdown::default();
        shutdown.request();
        drop(Bridge { child, shutdown, output });
        assert!(marker.is_file());
        std::fs::remove_file(marker).unwrap();
    }

    #[test]
    #[ignore = "requires pnpm build and an isolated LOFIBOT_HOME with the offline fixture enabled"]
    fn exchanges_catalog_and_reply_with_the_built_node_backend() {
        assert_eq!(
            std::env::var("LOFIBOT_ALLOW_MOCK_FIXTURE").as_deref(),
            Ok("1")
        );
        assert!(std::env::var_os("LOFIBOT_HOME").is_some());
        let (requests, events, shutdown) = connect_conversation(Arc::new(|| {}), "smoke".into());
        let next = || events.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        assert!(matches!(next(), Event::History(entries) if entries.is_empty()));
        assert!(matches!(next(), Event::Catalog(entries) if entries.iter().any(|entry| entry.id == "smoke")));
        assert!(matches!(next(), Event::Model(label) if label == "Offline fixture"));

        requests.send(Request::Approval(ApprovalRequest::List { request_id: "smoke-list".into() })).unwrap();
        assert!(matches!(next(), Event::Approval(ApprovalResponse::Snapshot { request_id, approvals, .. })
            if request_id == "smoke-list" && approvals.is_empty()));

        let prompt = "Please investigate and write a note";
        requests.send(Request::Chat(prompt.into())).unwrap();
        let mut title_refreshed = false;
        loop {
            match next() {
                Event::Catalog(entries) => {
                    title_refreshed |= entries.iter().any(|entry| entry.id == "smoke" && entry.title == prompt);
                }
                Event::Reply(text) => {
                    assert!(text.contains("investigation recorded"), "{text}");
                    break;
                }
                Event::Error(error) | Event::ConnectionError(error) => panic!("{error}"),
                _ => {}
            }
        }
        assert!(title_refreshed);
        drop(requests);
        shutdown.request();
    }

}
