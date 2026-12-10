use std::ffi::OsStr;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel, sync_channel};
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
    Task(String),
    Delta(String),
    Preview(String),
    PreviewFrame(ReplyPreviewFrame),
    ReplyCommit(ReplyPreviewFrame),
    Reply(String),
    Receipt(ChatReceipt),
    Stopped(String),
    Status(String),
    Error(String),
    #[serde(skip)]
    Approval(ApprovalResponse),
    #[serde(skip)]
    Tasks(TaskResponse),
    #[serde(skip)]
    Replies(RepliesResponse),
    #[serde(skip)]
    Cancel(TaskCancelResponse),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyPreviewFrame {
    pub preview_id: String,
    pub text: String,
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
    pub workspace_project: Option<PathBuf>,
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

/// Asks for results that arrived after a chat turn ended, such as a background task finishing.
#[derive(Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum RepliesRequest {
    #[serde(rename = "replies.poll")]
    Poll { request_id: String },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum RepliesResponse {
    /// `open` is how many of this conversation's tasks are still running.
    #[serde(rename = "replies.snapshot")]
    Snapshot { request_id: String, replies: Vec<ContinuationReply>, open: u32 },
    #[serde(rename = "request.error")]
    Error { request_id: String, message: String },
}

impl RepliesResponse {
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

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskCancelState {
    Stopped,
    AlreadyFinished,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum TaskCancelResponse {
    #[serde(rename = "task.cancelled")]
    Cancelled { request_id: String, task_id: String, state: TaskCancelState },
    #[serde(rename = "request.error")]
    Error { request_id: String, message: String },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
enum TaskCancelRequest {
    #[serde(rename = "task.cancel")]
    Cancel { request_id: String, task_id: String },
}

pub enum Request {
    Chat { text: String, request_id: uuid::Uuid },
    Approval(ApprovalRequest),
    Tasks(TaskRequest),
    Replies(RepliesRequest),
    #[doc(hidden)]
    CollectCancel { sequence: u64, written: Receiver<io::Result<()>> },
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
    #[serde(rename = "requestId")]
    pub request_id: Option<String>,
    #[serde(rename = "previewId")]
    pub preview_id: Option<String>,
    pub text: String,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoryRole {
    User,
    Assistant,
}

#[derive(Debug, Deserialize)]
pub struct ChatReceipt {
    pub state: ChatReceiptState,
    pub history: Vec<HistoryEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatReceiptState {
    Queued,
    Running,
    Finished,
    Failed,
}

impl Event {
    fn terminal(&self) -> bool {
        matches!(self, Self::Reply(_) | Self::Receipt(_) | Self::Stopped(_) | Self::Error(_))
    }
}

#[derive(Clone, Default)]
pub struct Shutdown(Arc<BridgeControl>);

#[derive(Default)]
struct BridgeControl {
    input: Mutex<Option<ChildStdin>>,
    requested: AtomicBool,
    cancellation: Mutex<CancelControl>,
}

#[derive(Default)]
struct CancelControl {
    supported: bool,
    sequence: u64,
    pending: Option<PendingCancel>,
}

struct PendingCancel {
    sequence: u64,
    request_id: String,
    task_id: String,
    acknowledged: bool,
}

impl Shutdown {
    pub fn request(&self) {
        self.0.requested.store(true, Ordering::SeqCst);
        self.close_input();
    }

    /// Write a control request while the bridge worker is reading a regular reply.
    /// Pass this connection's request sender. Reserve a unique `cancel-`-prefixed ID.
    pub fn cancel_task(
        &self,
        requests: &Sender<Request>,
        request_id: String,
        task_id: String,
    ) -> io::Result<()> {
        let valid_id = |id: &str| !id.is_empty() && id.len() <= 128
            && id.as_bytes()[0].is_ascii_alphanumeric()
            && id.bytes().all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c));
        if !request_id.starts_with("cancel-") || !valid_id(&request_id) || !valid_id(&task_id) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid task cancellation ID"));
        }

        let sequence = {
            let mut control = self.0.cancellation.try_lock().map_err(|_| {
                io::Error::new(io::ErrorKind::WouldBlock, "Cancellation state is busy")
            })?;
            if self.0.requested.load(Ordering::SeqCst) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "Desktop is closing"));
            }
            if !control.supported {
                return Err(io::Error::new(io::ErrorKind::Unsupported, "Agent bridge does not support task cancellation"));
            }
            if control.pending.is_some() {
                return Err(io::Error::new(io::ErrorKind::WouldBlock, "A cancellation request is already in progress"));
            }
            control.sequence = control.sequence.wrapping_add(1);
            let sequence = control.sequence;
            control.pending = Some(PendingCancel {
                sequence,
                request_id: request_id.clone(),
                task_id: task_id.clone(),
                acknowledged: false,
            });
            sequence
        };

        // Queue the read marker before writing. The regular reply can finish at
        // any point, and a closed request queue must not trigger a wire write.
        let (write_result, written) = sync_channel(1);
        if requests.send(Request::CollectCancel { sequence, written }).is_err() {
            self.release_cancel(sequence);
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "Agent bridge is disconnected"));
        }
        let shutdown = self.clone();
        let writer = std::thread::Builder::new().name("lofibot-task-cancel".into()).spawn(move || {
            let frame = TaskCancelRequest::Cancel { request_id, task_id };
            let result = shutdown.write_cancel(sequence, &frame);
            let _ = write_result.send(result);
        });
        if let Err(error) = writer {
            self.release_cancel(sequence);
            return Err(error);
        }
        Ok(())
    }

    fn write_cancel(&self, sequence: u64, frame: &TaskCancelRequest) -> io::Result<()> {
        let result = (|| {
            let mut slot = self.0.input.lock().expect("bridge stdin lock");
            let current = self.0.cancellation.lock().expect("bridge cancellation lock")
                .pending.as_ref().is_some_and(|pending| pending.sequence == sequence);
            if !current || self.0.requested.load(Ordering::SeqCst) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "Cancellation connection was closed"));
            }
            let input = slot.as_mut().ok_or_else(|| {
                io::Error::new(io::ErrorKind::BrokenPipe, "Agent bridge is closing")
            })?;
            write_line(input, frame)
        })();
        if self.0.requested.load(Ordering::SeqCst) {
            self.close_input();
        }
        result
    }

    fn release_cancel(&self, sequence: u64) {
        let mut control = self.0.cancellation.lock().expect("bridge cancellation lock");
        if control.pending.as_ref().is_some_and(|pending| pending.sequence == sequence) {
            control.pending = None;
        }
    }

    fn close_input(&self) {
        if let Ok(mut slot) = self.0.input.try_lock()
            && let Some(mut input) = slot.take()
        {
            let _ = input.write_all(b"{\"shutdown\":true}\n");
        }
    }
}

fn write_line(input: &mut ChildStdin, payload: &impl Serialize) -> io::Result<()> {
    serde_json::to_writer(&mut *input, payload)?;
    input.write_all(b"\n")?;
    input.flush()
}

struct Bridge {
    child: Child,
    shutdown: Shutdown,
    output: Option<BufReader<ChildStdout>>,
    /// The bridge advertised `chat.async` and `replies.poll`: chat turns end once the Router has answered.
    async_chat: bool,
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
            .env("LOFIBOT_DESKTOP_PREVIEW", "1")
            .env("LOFIBOT_DESKTOP_PREVIEW_IDS", "1")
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
            async_chat: false,
        })
    }

    fn write_request(&self, payload: &impl Serialize) -> io::Result<()> {
        {
            let mut slot = self.shutdown.0.input.lock().expect("bridge stdin lock");
            let input = slot.as_mut().ok_or_else(|| {
                io::Error::new(io::ErrorKind::BrokenPipe, "Agent bridge is closing")
            })?;
            write_line(input, payload)?;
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
                let response: HistoryResponse = self.read_reply(emit)?;
                let HistoryRequest::Page { request_id, .. } = request;
                if response.request_id() != request_id {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "Unexpected history response"));
                }
                emit(Event::HistoryPage(response));
                return Ok(());
            }
            Request::Approval(request) => {
                self.write_request(request)?;
                let response: ApprovalResponse = self.read_reply(emit)?;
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
                let response: TaskResponse = self.read_reply(emit)?;
                let TaskRequest::List { request_id } = request;
                if response.request_id() != request_id {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "Unexpected task response"));
                }
                emit(Event::Tasks(response));
                return Ok(());
            }
            Request::Replies(request) => {
                self.write_request(request)?;
                let response: RepliesResponse = self.read_reply(emit)?;
                let RepliesRequest::Poll { request_id } = request;
                if response.request_id() != request_id {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "Unexpected replies response"));
                }
                emit(Event::Replies(response));
                return Ok(());
            }
            Request::CollectCancel { sequence, written } => return self.collect_cancel(*sequence, written, emit),
            Request::Chat { text, request_id } => {
                let mut body = serde_json::json!({ "text": text, "requestId": request_id.to_string() });
                // Only a bridge that advertised it may be asked; an older bridge never sees the field.
                if self.async_chat {
                    body["async"] = serde_json::Value::Bool(true);
                }
                self.write_request(&body)?
            }
        }
        loop {
            let event: Event = self.read_reply(emit)?;
            let terminal = event.terminal();
            emit(event);
            if terminal {
                return Ok(());
            }
        }
    }
    fn read_reply<T: DeserializeOwned>(&mut self, emit: &impl Fn(Event)) -> io::Result<T> {
        loop {
            let frame: serde_json::Value = self.read_event()?;
            if !self.route_cancel(&frame, emit)? {
                return Ok(serde_json::from_value(frame)?);
            }
        }
    }

    fn route_cancel(&self, frame: &serde_json::Value, emit: &impl Fn(Event)) -> io::Result<bool> {
        let kind = frame.get("type").and_then(serde_json::Value::as_str);
        let request_id = frame.get("requestId").and_then(serde_json::Value::as_str);
        if kind != Some("task.cancelled")
            && !(kind == Some("request.error") && request_id.is_some_and(|id| id.starts_with("cancel-")))
        {
            return Ok(false);
        }
        let response: TaskCancelResponse = serde_json::from_value(frame.clone())?;
        let mut control = self.shutdown.0.cancellation.lock().expect("bridge cancellation lock");
        let pending = control.pending.as_mut().filter(|pending| {
            !pending.acknowledged
                && request_id == Some(pending.request_id.as_str())
                && match &response {
                    TaskCancelResponse::Cancelled { task_id, .. } => task_id == &pending.task_id,
                    TaskCancelResponse::Error { .. } => true,
                }
        }).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Unexpected cancellation response"))?;
        pending.acknowledged = true;
        drop(control);
        emit(Event::Cancel(response));
        Ok(true)
    }

    fn collect_cancel(
        &mut self,
        sequence: u64,
        written: &Receiver<io::Result<()>>,
        emit: &impl Fn(Event),
    ) -> io::Result<()> {
        let written = written.recv();
        let pending = self.shutdown.0.cancellation.lock().expect("bridge cancellation lock")
            .pending.as_ref().filter(|pending| pending.sequence == sequence)
            .map(|pending| (pending.acknowledged, pending.request_id.clone()));
        let Some((acknowledged, request_id)) = pending else {
            return Ok(());
        };
        let result = (|| match written {
            Ok(Ok(())) if acknowledged => Ok(()),
            Ok(Ok(())) => {
                let frame: serde_json::Value = self.read_event()?;
                if self.route_cancel(&frame, emit)? {
                    Ok(())
                } else {
                    Err(io::Error::new(io::ErrorKind::InvalidData, "Missing cancellation response"))
                }
            }
            Ok(Err(error)) => {
                emit(Event::Cancel(TaskCancelResponse::Error {
                    request_id,
                    message: "Could not write cancellation request.".into(),
                }));
                Err(error)
            }
            Err(_) => Err(io::Error::new(io::ErrorKind::BrokenPipe, "Cancellation writer stopped")),
        })();
        self.shutdown.release_cancel(sequence);
        result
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
            bridge.shutdown.0.cancellation.lock().expect("bridge cancellation lock").supported = hello.supports("task.cancel");
            bridge.async_chat = hello.supports("chat.async") && hello.supports("replies.poll");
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
        {
            let mut control = self.shutdown.0.cancellation.lock().expect("bridge cancellation lock");
            control.supported = false;
            control.pending = None;
        }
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
        let Some(mut bridge) = Bridge::open(worker_shutdown, OsStr::new(&conversation), project.as_deref(), &emit) else {
            return;
        };
        loop {
            let pending_request = pending.recv_timeout(std::time::Duration::from_millis(250));
            let result = match pending_request {
                Ok(request) => bridge.send(&request, &emit),
                Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => match bridge.child.try_wait() {
                    Ok(None) => continue,
                    Ok(Some(_)) => Err(io::Error::new(io::ErrorKind::BrokenPipe, "The Agent bridge exited")),
                    Err(error) => Err(error),
                },
            };
            if let Err(error) = result {
                emit(Event::ConnectionError(format!(
                    "Agent connection failed: {error}. Build the CLI with pnpm build and check your Agent configuration."
                )));
                break;
            }
        }
    });
    (requests, replies, shutdown)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_keyed_preview_and_commit_frames_on_the_desktop_wire() {
        let preview = serde_json::from_str::<Event>(
            r#"{"type":"previewframe","text":{"previewId":"reply-a","text":"Draft"}}"#,
        ).unwrap();
        assert!(matches!(preview, Event::PreviewFrame(frame) if frame.preview_id == "reply-a" && frame.text == "Draft"));
        let commit = serde_json::from_str::<Event>(
            r#"{"type":"replycommit","text":{"previewId":"reply-a","text":"Done"}}"#,
        ).unwrap();
        assert!(matches!(commit, Event::ReplyCommit(frame) if frame.preview_id == "reply-a" && frame.text == "Done"));
        let legacy = serde_json::from_str::<Event>(r#"{"type":"delta","text":"Done"}"#).unwrap();
        assert!(matches!(legacy, Event::Delta(body) if body == "Done"));
    }

    #[cfg(unix)]
    fn cancellation_fixture(script: &str, args: &[&str]) -> Bridge {
        let mut child = Command::new("/bin/sh").args(["-c", script, "test"]).args(args)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let shutdown = Shutdown::default();
        *shutdown.0.input.lock().unwrap() = child.stdin.take();
        shutdown.0.cancellation.lock().unwrap().supported = true;
        let output = Some(BufReader::new(child.stdout.take().unwrap()));
        Bridge { child, shutdown, output, async_chat: false }
    }

    #[cfg(unix)]
    fn run_requests(mut bridge: Bridge, requests: Vec<Request>) -> Vec<io::Result<()>> {
        let results = requests.iter().map(|request| bridge.send(request, &|_| ())).collect();
        drop(bridge);
        results
    }

    #[cfg(unix)]
    #[test]
    fn a_replies_poll_round_trips_and_a_mismatched_response_is_rejected() {
        let script = r#"
            IFS= read -r poll || exit 1
            [ "$poll" = '{"type":"replies.poll","requestId":"replies-1"}' ] || exit 2
            printf '%s\n' '{"type":"replies.snapshot","requestId":"replies-1","replies":[{"id":"reply_9","taskId":"ticket_2","text":"Final report","createdAt":"2026-12-10T00:00:00Z","purpose":"result"}],"open":2}'
            IFS= read -r poll || exit 3
            printf '%s\n' '{"type":"replies.snapshot","requestId":"someone-else","replies":[],"open":0}'
        "#;
        let mut bridge = cancellation_fixture(script, &[]);
        let (emit, events) = channel();
        let ok = bridge.send(&Request::Replies(RepliesRequest::Poll { request_id: "replies-1".into() }), &|event| emit.send(event).unwrap());
        assert!(ok.is_ok(), "{ok:?}");
        match events.try_recv().unwrap() {
            Event::Replies(RepliesResponse::Snapshot { request_id, replies, open }) => {
                assert_eq!((request_id.as_str(), open), ("replies-1", 2));
                assert_eq!((replies[0].id.as_str(), replies[0].text.as_str()), ("reply_9", "Final report"));
            }
            other => panic!("unexpected event {other:?}"),
        }
        let mismatched = bridge.send(&Request::Replies(RepliesRequest::Poll { request_id: "replies-2".into() }), &|_| panic!("a foreign response must not be emitted"));
        assert_eq!(mismatched.unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[cfg(unix)]
    #[test]
    fn a_chat_request_asks_for_an_async_turn_only_from_a_bridge_that_advertised_it() {
        // The bridge exits with 3 unless the request carries `"async":true` (and 4 if it carries it when it should not).
        let wants_async = r#"
            IFS= read -r chat || exit 1
            case "$chat" in *'"async":true'*) ;; *) exit 3 ;; esac
            printf '%s\n' '{"type":"reply","text":"Answered"}'
        "#;
        let plain = r#"
            IFS= read -r chat || exit 1
            case "$chat" in *async*) exit 4 ;; esac
            printf '%s\n' '{"type":"reply","text":"Answered"}'
        "#;
        let chat = || Request::Chat { text: "hi".into(), request_id: uuid::Uuid::new_v4() };
        let mut advertised = cancellation_fixture(wants_async, &[]);
        advertised.async_chat = true;
        assert!(run_requests(advertised, vec![chat()]).remove(0).is_ok());
        assert!(run_requests(cancellation_fixture(plain, &[]), vec![chat()]).remove(0).is_ok());
        // And the negative: an old bridge handed the async field would fail the second script, so the flag stays off by default.
        assert!(!cancellation_fixture("exit 0", &[]).async_chat);
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_receipts_arrive_on_either_side_of_the_chat_terminal_frame() {
        for order in ["first", "last"] {
            let mut bridge = cancellation_fixture(r#"
                IFS= read -r chat || exit 1
                printf '%s\n' '{"type":"status","text":"Started"}'
                IFS= read -r cancel || exit 2
                [ "$cancel" = '{"type":"task.cancel","requestId":"cancel-1","taskId":"task"}' ] || exit 3
                ack='{"type":"task.cancelled","requestId":"cancel-1","taskId":"task","state":"stopped"}'
                reply='{"type":"reply","text":"Finished"}'
                if [ "$1" = first ]; then printf '%s\n' "$ack" "$reply"
                else printf '%s\n' "$reply" "$ack"; fi
            "#, &[order]);
            let shutdown = bridge.shutdown.clone();
            let (send, requests) = channel();
            let (emit, events) = channel();
            let worker = std::thread::spawn(move || {
                for request in requests {
                    bridge.send(&request, &|event| emit.send(event).unwrap()).unwrap();
                }
            });
            let next = || events.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
            send.send(Request::Chat { text: "A task".into(), request_id: uuid::Uuid::new_v4() }).unwrap();
            assert!(matches!(next(), Event::Status(status) if status == "Started"));
            shutdown.cancel_task(&send, "cancel-1".into(), "task".into()).unwrap();
            let first = next();
            let second = next();
            let (ack, reply) = if order == "first" { (first, second) } else { (second, first) };
            assert!(matches!(reply, Event::Reply(text) if text == "Finished"));
            assert!(matches!(ack, Event::Cancel(TaskCancelResponse::Cancelled {
                request_id, task_id, state: TaskCancelState::Stopped,
            }) if request_id == "cancel-1" && task_id == "task"));
            drop(send);
            worker.join().unwrap();
            assert!(shutdown.0.cancellation.lock().unwrap().pending.is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_does_not_consume_the_catalog_response() {
        let mut bridge = cancellation_fixture(r#"
            IFS= read -r first || exit 1
            IFS= read -r second || exit 2
            printf '%s\n' '{"type":"request.error","requestId":"cancel-2","code":"not_found","message":"Unavailable"}'
            printf '%s\n' '{"type":"tasks.snapshot","requestId":"tasks-1","hasMore":false,"tasks":[]}'
        "#, &[]);
        let (send, requests) = channel();
        bridge.shutdown.cancel_task(&send, "cancel-2".into(), "task".into()).unwrap();
        let (emit, events) = channel();
        let emit = |event| emit.send(event).unwrap();
        bridge.send(&Request::Tasks(TaskRequest::List { request_id: "tasks-1".into() }), &emit).unwrap();
        let marker = requests.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        bridge.send(&marker, &emit).unwrap();
        assert!(matches!(events.try_recv().unwrap(), Event::Cancel(TaskCancelResponse::Error {
            request_id, message
        }) if request_id == "cancel-2" && message == "Unavailable"));
        assert!(matches!(events.try_recv().unwrap(), Event::Tasks(TaskResponse::Snapshot {
            request_id, ..
        }) if request_id == "tasks-1"));
        assert!(events.try_recv().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_does_not_consume_the_history_response() {
        let mut bridge = cancellation_fixture(r#"
            IFS= read -r first || exit 1
            IFS= read -r second || exit 2
            printf '%s\n' '{"type":"request.error","requestId":"cancel-2","code":"not_found","message":"Unavailable"}'
            printf '%s\n' '{"type":"history.page","requestId":"history-1","hasMore":false,"entries":[],"before":null}'
        "#, &[]);
        let (send, requests) = channel();
        bridge.shutdown.cancel_task(&send, "cancel-2".into(), "task".into()).unwrap();
        let (emit, events) = channel();
        let emit = |event| emit.send(event).unwrap();
        bridge.send(&Request::History(HistoryRequest::Page { request_id: "history-1".into(), before: "cursor".into() }), &emit).unwrap();
        let marker = requests.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        bridge.send(&marker, &emit).unwrap();
        assert!(matches!(events.try_recv().unwrap(), Event::Cancel(TaskCancelResponse::Error {
            request_id, message
        }) if request_id == "cancel-2" && message == "Unavailable"));
        assert!(matches!(events.try_recv().unwrap(), Event::HistoryPage(HistoryResponse::Page {
            request_id, ..
        }) if request_id == "history-1"));
        assert!(events.try_recv().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_can_receive_an_idle_receipt_and_clears_on_disconnect() {
        let mut bridge = cancellation_fixture(r#"
            IFS= read -r first || exit 1
            printf '%s\n' '{"type":"task.cancelled","requestId":"cancel-idle","taskId":"task","state":"already_finished"}'
            IFS= read -r second || exit 2
        "#, &[]);
        let (send, requests) = channel();
        let (emit, events) = channel();
        let emit = |event| emit.send(event).unwrap();
        bridge.shutdown.cancel_task(&send, "cancel-idle".into(), "task".into()).unwrap();
        let duplicate = bridge.shutdown.cancel_task(&send, "cancel-duplicate".into(), "task".into()).unwrap_err();
        assert_eq!(duplicate.kind(), io::ErrorKind::WouldBlock);
        let marker = requests.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        bridge.send(&marker, &emit).unwrap();
        assert!(matches!(events.try_recv().unwrap(), Event::Cancel(TaskCancelResponse::Cancelled {
            request_id, state: TaskCancelState::AlreadyFinished, ..
        }) if request_id == "cancel-idle"));

        bridge.shutdown.cancel_task(&send, "cancel-disconnect".into(), "task".into()).unwrap();
        let marker = requests.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        assert_eq!(bridge.send(&marker, &emit).unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
        assert!(bridge.shutdown.0.cancellation.lock().unwrap().pending.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_writer_closes_input_if_shutdown_wins_the_write_lock() {
        let mut bridge = cancellation_fixture(r#"
            IFS= read -r first || exit 1
            [ "$first" = '{"shutdown":true}' ] || exit 2
        "#, &[]);
        let (send, requests) = channel();
        let shutdown = bridge.shutdown.clone();
        let held = shutdown.0.input.lock().unwrap();
        shutdown.cancel_task(&send, "cancel-shutdown".into(), "task".into()).unwrap();
        shutdown.request();
        drop(held);

        let (emit, events) = channel();
        let marker = requests.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        let error = bridge.send(&marker, &|event| emit.send(event).unwrap()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Interrupted);
        assert!(matches!(events.try_recv().unwrap(), Event::Cancel(TaskCancelResponse::Error {
            request_id, ..
        }) if request_id == "cancel-shutdown"));
        assert!(shutdown.0.input.lock().unwrap().is_none());
        assert!(shutdown.0.cancellation.lock().unwrap().pending.is_none());
        assert!(bridge.child.wait().unwrap().success());
    }

    #[test]
    fn cancellation_rejects_unsupported_closed_and_shutting_down_connections() {
        let shutdown = Shutdown::default();
        let (send, requests) = channel();
        let cancel = || shutdown.cancel_task(&send, "cancel-test".into(), "task".into());
        assert_eq!(cancel().unwrap_err().kind(), io::ErrorKind::Unsupported);
        shutdown.0.cancellation.lock().unwrap().supported = true;
        drop(requests);
        assert_eq!(cancel().unwrap_err().kind(), io::ErrorKind::BrokenPipe);
        assert!(shutdown.0.cancellation.lock().unwrap().pending.is_none());
        shutdown.request();
        assert_eq!(cancel().unwrap_err().kind(), io::ErrorKind::Interrupted);
    }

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
        drop(Bridge { child, shutdown, output, async_chat: false });
        assert!(marker.is_file());
        std::fs::remove_file(marker).unwrap();
    }

    /// The whole chain, in two languages: this client, the built Node bridge, and a background Agent CLI
    /// that is held until the test releases it. The turn must end while the CLI is still working, the
    /// poll must report it as running, and the result must arrive exactly once after the release.
    #[test]
    #[ignore = "requires pnpm build, an isolated LOFIBOT_HOME, the offline fixture and a held fake CLI (FAKE_DIR, LOFIBOT_AGENT_CLI*)"]
    fn a_held_background_cli_task_ends_the_turn_early_and_delivers_through_a_poll_with_the_built_node_backend() {
        assert_eq!(std::env::var("LOFIBOT_ALLOW_MOCK_FIXTURE").as_deref(), Ok("1"));
        let fake = PathBuf::from(std::env::var_os("FAKE_DIR").expect("FAKE_DIR names the fake CLI's directory"));
        let release = fake.join("release");
        let _ = std::fs::remove_file(&release);
        let (requests, events, shutdown) = connect_conversation(Arc::new(|| {}), "held".into(), None);
        let next = || events.recv_timeout(std::time::Duration::from_secs(20)).unwrap();
        assert!(matches!(next(), Event::Hello(hello) if hello.supports("chat.async") && hello.supports("replies.poll")));
        assert!(matches!(next(), Event::History(_)));
        assert!(matches!(next(), Event::Catalog(_)));
        assert!(matches!(next(), Event::Model(_)));

        let started = std::time::Instant::now();
        requests.send(Request::Chat { text: "Write the market close report".into(), request_id: uuid::Uuid::new_v4() }).unwrap();
        let answer = loop {
            match next() {
                Event::Reply(text) => break text,
                Event::Error(error) | Event::ConnectionError(error) => panic!("{error}"),
                _ => {}
            }
        };
        assert!(started.elapsed() < std::time::Duration::from_secs(15), "the turn waited for the held CLI: {:?}", started.elapsed());
        assert!(!answer.contains("Final report"), "{answer}");

        let mut poll = |label: &str| -> (Vec<String>, u32) {
            requests.send(Request::Replies(RepliesRequest::Poll { request_id: label.into() })).unwrap();
            loop {
                match next() {
                    Event::Replies(RepliesResponse::Snapshot { request_id, replies, open }) if request_id == label => {
                        return (replies.into_iter().map(|reply| reply.text).collect(), open);
                    }
                    Event::Replies(other) => panic!("unexpected poll response {other:?}"),
                    Event::Error(error) | Event::ConnectionError(error) => panic!("{error}"),
                    _ => {}
                }
            }
        };
        // While the CLI is held: nothing to deliver, and the task is reported as still running.
        let (texts, open) = poll("held-1");
        assert!(texts.iter().all(|text| !text.contains("Final report")), "{texts:?}");
        assert_eq!(open, 1, "the held task must count as running");

        std::fs::write(&release, "1").unwrap();
        let mut results = Vec::new();
        let mut still_open = 1;
        for round in 0..60 {
            let (texts, open) = poll(&format!("held-r{round}"));
            results.extend(texts.into_iter().filter(|text| text.contains("Final report")));
            still_open = open;
            if !results.is_empty() && open == 0 { break; }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        assert_eq!(results.len(), 1, "the result must arrive exactly once: {results:?}");
        assert_eq!(still_open, 0);
        let (again, _) = poll("held-final");
        assert!(again.iter().all(|text| !text.contains("Final report")), "a delivered result must not be sent again");
        drop(requests);
        shutdown.request();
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
        requests.send(Request::Chat { text: prompt.into(), request_id: uuid::Uuid::new_v4() }).unwrap();
        let mut title_refreshed = false;
        let mut task_announced = false;
        // The bridge advertises `chat.async`, so the turn ends once the Router has answered.
        let answer = loop {
            match next() {
                Event::Task(id) => task_announced |= !id.is_empty(),
                Event::Catalog(entries) => {
                    title_refreshed |= entries.iter().any(|entry| entry.id == "smoke" && entry.title == prompt);
                }
                Event::Reply(text) => break text,
                Event::Error(error) | Event::ConnectionError(error) => panic!("{error}"),
                _ => {}
            }
        };
        assert!(title_refreshed);
        assert!(task_announced);
        // The Worker's result is not in the turn; it arrives through a poll.
        let mut result = answer.contains("investigation recorded").then(|| answer.clone());
        for round in 0..40 {
            if result.is_some() { break; }
            requests.send(Request::Replies(RepliesRequest::Poll { request_id: format!("smoke-poll-{round}") })).unwrap();
            match next() {
                Event::Replies(RepliesResponse::Snapshot { replies, .. }) => {
                    result = replies.into_iter().map(|reply| reply.text).find(|text| text.contains("investigation recorded"));
                }
                other => panic!("unexpected event while polling: {other:?}"),
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        assert!(result.is_some(), "the background result never arrived through the poll (answer was {answer:?})");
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
