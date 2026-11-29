use std::ffi::OsStr;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};

use rune::Waker;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", content = "text", rename_all = "lowercase")]
pub enum Event {
    Hello(ProtocolHello),
    Model(String),
    History(Vec<HistoryEntry>),
    #[serde(skip)]
    HistoryPage(HistoryResponse),
    Catalog(Vec<Conversation>),
    ConnectionError(String),
    Delta(String),
    Reply(String),
    Status(String),
    Error(String),
    #[serde(skip)]
    Approval(ApprovalResponse),
    #[serde(skip)]
    Tasks(TaskResponse),
}

const DESKTOP_PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Deserialize)]
pub struct ProtocolHello {
    version: u32,
    capabilities: Vec<String>,
}

impl ProtocolHello {
    pub fn supports(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|name| name == capability)
    }

    fn validate(&self, project: bool) -> io::Result<()> {
        if self.version != DESKTOP_PROTOCOL_VERSION
            || !["chat", "history", "catalog"].iter().all(|name| self.supports(name))
        {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Incompatible desktop bridge protocol"));
        }
        if project && !self.supports("project.workspace") {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Agent bridge does not support project workspaces"));
        }
        Ok(())
    }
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

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TaskState {
    Queued,
    Running,
    Paused,
    Approval,
    Finished,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSummary {
    pub id: String,
    pub conversation_id: String,
    pub title: String,
    pub created_at: String,
    pub state: TaskState,
    pub pending_approvals: usize,
    pub outcome: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum TaskResponse {
    #[serde(rename = "tasks.snapshot")]
    Snapshot { request_id: String, has_more: bool, tasks: Vec<TaskSummary> },
    #[serde(rename = "request.error")]
    Error { request_id: String, message: String },
}

impl TaskResponse {
    pub fn request_id(&self) -> &str {
        match self {
            Self::Snapshot { request_id, .. } | Self::Error { request_id, .. } => request_id,
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum TaskRequest {
    #[serde(rename = "tasks.list")]
    List { request_id: String },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum HistoryRequest {
    #[serde(rename = "history.page")]
    Page { request_id: String, before: String },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum HistoryResponse {
    #[serde(rename = "history.page")]
    Page { request_id: String, entries: Vec<HistoryEntry>, has_more: bool, before: Option<String> },
    #[serde(rename = "request.error")]
    Error { request_id: String, message: String },
}

impl HistoryResponse {
    pub fn request_id(&self) -> &str {
        match self {
            Self::Page { request_id, .. } | Self::Error { request_id, .. } => request_id,
        }
    }
}

pub enum Request {
    Chat(String),
    Approval(ApprovalRequest),
    Tasks(TaskRequest),
    History(HistoryRequest),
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

pub(crate) fn agent_home() -> io::Result<PathBuf> {
    let overridden_cli = std::env::var_os("LOFIBOT_DESKTOP_CLI").is_some();
    let cwd = if overridden_cli {
        std::env::current_dir()?
    } else {
        PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
    };
    Ok(match std::env::var_os("LOFIBOT_HOME") {
        Some(home) => cwd.join(home),
        None => cwd.join(".lofibot"),
    })
}

impl Bridge {
    fn start(shutdown: Shutdown, conversation: &OsStr, project: Option<&Path>) -> io::Result<Self> {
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
        if let Some(project) = project {
            command.env("LOFIBOT_DESKTOP_PROJECT_ROOT", project);
        } else {
            command.env_remove("LOFIBOT_DESKTOP_PROJECT_ROOT");
        }
        let mut child = command
            .arg("desktop-bridge")
            .env("LOFIBOT_HOME", agent_home()?)
            .env("LOFIBOT_DESKTOP_CONVERSATION", conversation)
            .env("LOFIBOT_DESKTOP_PROTOCOL", DESKTOP_PROTOCOL_VERSION.to_string())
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
            Request::History(request) => {
                self.write_request(request)?;
                let response: HistoryResponse = self.read_event()?;
                let HistoryRequest::Page { request_id, .. } = request;
                if response.request_id() != request_id {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "Unexpected history response"));
                }
                emit(Event::HistoryPage(response));
                return Ok(());
            }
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
            Request::Tasks(request) => {
                self.write_request(request)?;
                let response: TaskResponse = self.read_event()?;
                let TaskRequest::List { request_id } = request;
                if response.request_id() != request_id {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "Unexpected task response"));
                }
                emit(Event::Tasks(response));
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

    fn open(shutdown: Shutdown, conversation: &OsStr, project: Option<&Path>, emit: &impl Fn(Event)) -> Option<Self> {
        let result = (|| {
            let mut bridge = Self::start(shutdown, conversation, project)?;
            let (hello, first) = match bridge.read_event()? {
                Event::Hello(hello) => {
                    hello.validate(project.is_some())?;
                    let model = bridge.read_event()?;
                    (hello, model)
                }
                Event::Error(message) => {
                    emit(Event::ConnectionError(message));
                    return Ok(None);
                }
                Event::Model(label) if project.is_none() => (
                    ProtocolHello { version: 0, capabilities: Vec::new() },
                    Event::Model(label),
                ),
                _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "Agent bridge does not support protocol negotiation")),
            };
            let label = match first {
                Event::Model(label) => label,
                Event::Error(message) => {
                    emit(Event::ConnectionError(message));
                    return Ok(None);
                }
                _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "Missing model status")),
            };
            let Event::History(entries) = bridge.read_event()? else {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "Missing desktop history"));
            };
            let (catalog, status) = match bridge.read_event()? {
                Event::Catalog(catalog) => (catalog, bridge.read_event()?),
                status if hello.version == 0 => (Vec::new(), status),
                _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "Missing conversation catalog")),
            };
            if !matches!(status, Event::Status(status) if status == "Ready") {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "Missing desktop ready status"));
            }
            emit(Event::Hello(hello));
            emit(Event::History(entries));
            emit(Event::Catalog(catalog));
            emit(Event::Model(label));
            Ok(Some(bridge))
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

pub fn connect_conversation(
    waker: Waker,
    conversation: String,
    project: Option<PathBuf>,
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
        let mut bridge = Bridge::open(worker_shutdown.clone(), OsStr::new(&conversation), project.as_deref(), &emit);
        for request in pending {
            if bridge.is_none() {
                bridge = Bridge::open(worker_shutdown.clone(), OsStr::new(&conversation), project.as_deref(), &emit);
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
    fn task_catalog_wire_preserves_request_id_and_status() {
        let request = TaskRequest::List { request_id: "tasks-8".into() };
        assert_eq!(serde_json::to_value(request).unwrap(),
            serde_json::json!({"type": "tasks.list", "requestId": "tasks-8"}));
        let response: TaskResponse = serde_json::from_value(serde_json::json!({
            "type": "tasks.snapshot", "requestId": "tasks-8", "hasMore": true,
            "tasks": [{
                "id": "task", "conversationId": "local", "title": "Review",
                "createdAt": "2026-11-29T10:00:00Z", "state": "approval",
                "pendingApprovals": 2, "outcome": null
            }]
        })).unwrap();
        assert_eq!(response.request_id(), "tasks-8");
        assert!(matches!(response, TaskResponse::Snapshot { has_more: true, tasks, .. }
            if tasks[0].state == TaskState::Approval && tasks[0].pending_approvals == 2));
    }

    #[test]
    fn project_turns_require_a_compatible_workspace_capability() {
        let parse = |value: serde_json::Value| serde_json::from_value::<ProtocolHello>(value).unwrap();
        let compatible = parse(serde_json::json!({
            "version": 1, "capabilities": ["chat", "history", "catalog"]
        }));
        assert!(compatible.validate(false).is_ok());
        assert!(compatible.validate(true).is_err());
        let unknown = parse(serde_json::json!({
            "version": 2, "capabilities": ["chat", "history", "catalog", "project.workspace"]
        }));
        assert!(unknown.validate(true).is_err());
    }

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
            matches!(Bridge::start(shutdown, OsStr::new("local"), None), Err(error) if error.kind() == io::ErrorKind::Interrupted)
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
        let (requests, events, shutdown) = connect_conversation(Arc::new(|| {}), "smoke".into(), None);
        let next = || events.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        assert!(matches!(next(), Event::Hello(hello) if hello.supports("approvals") && hello.supports("history.page") && hello.supports("tasks.catalog")));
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

        let (requests, events, shutdown) = connect_conversation(Arc::new(|| {}), "smoke".into(), None);
        let next = || events.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        assert!(matches!(next(), Event::Hello(_)));
        let Event::History(history) = next() else { panic!("expected saved desktop history") };
        let before = history.last().expect("saved reply").id.clone();
        assert!(matches!(next(), Event::Catalog(_)));
        assert!(matches!(next(), Event::Model(_)));
        requests.send(Request::History(HistoryRequest::Page {
            request_id: "smoke-history".into(),
            before,
        })).unwrap();
        assert!(matches!(next(), Event::HistoryPage(HistoryResponse::Page {
            request_id, entries, has_more: false, before: None,
        }) if request_id == "smoke-history"
            && entries.iter().any(|entry| entry.text == prompt)));
        requests.send(Request::Tasks(TaskRequest::List {
            request_id: "smoke-tasks".into(),
        })).unwrap();
        assert!(matches!(next(), Event::Tasks(TaskResponse::Snapshot { request_id, tasks, .. })
            if request_id == "smoke-tasks" && tasks.iter().any(|task| task.conversation_id == "smoke")));
        drop(requests);
        shutdown.request();
    }

}
