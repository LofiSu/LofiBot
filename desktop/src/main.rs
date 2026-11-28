#![forbid(unsafe_code)]

mod bridge;
mod sound;
mod timeline;
mod workspace;

use std::collections::HashMap;
use std::sync::mpsc::{Receiver, Sender};

use bridge::{Approval, ApprovalRequest, ApprovalResponse, Decision, Event, HistoryEntry, Request};
use rune::{App, AppSpec, TextEdit, Tx, Waker};

#[derive(Default)]
struct Turn {
    prompt: String,
    reply: String,
    failed: bool,
    progress: Vec<String>,
}

#[derive(Default)]
struct Approvals {
    entries: Vec<Approval>,
    pending: Option<String>,
    loaded: bool,
    notice: Option<String>,
    notes: HashMap<(String, String), TextEdit>,
}

struct Chat {
    draft: TextEdit,
    timeline: timeline::Timeline,
    timeline_view: session_view::ViewState,
    turns: Vec<Turn>,
    history: Option<Vec<HistoryEntry>>,
    status: String,
    model: Option<String>,
    connection_error: Option<String>,
    checking_model: bool,
    busy: bool,
    audio: bool,
    fixture: bool,
    requests: Option<Sender<Request>>,
    approvals: Approvals,
    next_approval_request: u64,
    events: Option<Receiver<Event>>,
    shutdown: bridge::Shutdown,
    inspector: bool,
    inspector_tab: workspace::InspectorTab,
    state: workspace::BotState,
    avatars: Option<workspace::Avatars>,
    waker: Option<Waker>,
    conversation: String,
    conversations: Vec<bridge::Conversation>,
    next_conversation: u32,
}

impl Default for Chat {
    fn default() -> Self {
        Self {
            draft: TextEdit::new(""),
            timeline: timeline::Timeline::default(),
            timeline_view: session_view::ViewState::default(),
            turns: Vec::new(),
            history: None,
            status: "Checking model…".into(),
            model: None,
            connection_error: None,
            checking_model: true,
            busy: false,
            audio: false,
            fixture: false,
            requests: None,
            approvals: Approvals::default(),
            next_approval_request: 0,
            events: None,
            shutdown: bridge::Shutdown::default(),
            inspector: true,
            inspector_tab: workspace::InspectorTab::Details,
            state: workspace::BotState::Idle,
            avatars: None,
            waker: None,
            conversation: std::env::var("LOFIBOT_DESKTOP_CONVERSATION").unwrap_or_else(|_| "local".into()),
            conversations: Vec::new(),
            next_conversation: 0,
        }
    }
}

impl Chat {
    fn fixture(&mut self) {
        self.fixture = true;
        self.checking_model = false;
        self.model = Some("Offline example".into());
        self.status = "Ready".into();
        self.draft = TextEdit::new("Summarize the tasks");
        self.turns.push(Turn {
            prompt: "你好！请展示一个代码例子。".into(),
            reply: "可以。这里是一个简单的 Rust 例子。\n\n```rust\nfn main() {\n    println!(\"Hello from Rune!\");\n}\n```".into(),
            ..Turn::default()
        });
        self.sync_timeline();
    }

    fn sync_timeline(&mut self) {
        self.timeline.rebuild(self.history.as_deref().unwrap_or_default(), &self.turns, self.busy);
    }

    fn send(&mut self) {
        let prompt = self.draft.text.trim().to_owned();
        if self.checking_model || self.busy || self.approvals.pending.is_some() || prompt.is_empty() {
            return;
        }
        self.draft = TextEdit::new("");
        self.draft.focused = true;
        self.turns.push(Turn {
            prompt: prompt.clone(),
            ..Turn::default()
        });
        self.busy = true;
        self.state = workspace::BotState::Working;
        self.status = "Sending…".into();
        if self.fixture {
            self.apply(Event::Reply(
                "Offline example · 2 tasks completed, 1 pending.".into(),
            ));
        } else if !self
            .requests
            .as_ref()
            .is_some_and(|sender| sender.send(Request::Chat(prompt)).is_ok())
        {
            self.apply(Event::Error("Could not connect to the Agent.".into()));
        }
        self.sync_timeline();
    }

    fn send_approval_request(
        &mut self,
        make_request: impl FnOnce(String) -> ApprovalRequest,
    ) {
        if self.fixture || self.busy || self.checking_model || self.approvals.pending.is_some() {
            return;
        }
        self.next_approval_request = self.next_approval_request.wrapping_add(1);
        let id = self.next_approval_request.to_string();
        if self.requests.as_ref().is_some_and(|sender| {
            sender.send(Request::Approval(make_request(id.clone()))).is_ok()
        }) {
            self.approvals.notice = None;
            self.approvals.pending = Some(id);
        } else {
            self.approvals.notice = Some("Could not load or update approvals.".into());
        }
    }

    fn refresh_approvals(&mut self) {
        self.send_approval_request(|request_id| ApprovalRequest::List { request_id });
    }

    fn decide_approval(&mut self, task_id: &str, approval_id: &str, action_id: &str, decision: Decision) {
        let Some(item) = self.approvals.entries.iter().find(|item| {
            item.task_id == task_id && item.approval_id == approval_id && item.action_id == action_id && !item.paused
        }) else {
            return;
        };
        let note = self.approvals.notes.get(&item.note_key()).map_or("", |note| note.text.trim());
        if item.requires_note && decision == Decision::Approved && (note.is_empty() || note.encode_utf16().count() > 300) {
            return;
        }
        let note = (item.requires_note && decision == Decision::Approved).then(|| note.to_owned());
        let task_id = item.task_id.clone();
        let approval_id = item.approval_id.clone();
        let action_id = item.action_id.clone();
        self.send_approval_request(|request_id| ApprovalRequest::Decide {
            request_id, task_id, approval_id, action_id, decision, note,
        });
    }

    fn apply_approval(&mut self, response: ApprovalResponse) {
        if self.approvals.pending.as_deref() != Some(response.request_id()) {
            return;
        }
        self.approvals.pending = None;
        match response {
            ApprovalResponse::Snapshot { approvals, .. } => {
                self.approvals.loaded = true;
                self.approvals.entries = approvals;
            }
            ApprovalResponse::Decided { approvals, resume_failed, .. } => {
                self.approvals.loaded = true;
                self.approvals.entries = approvals;
                self.approvals.notice = Some(if resume_failed {
                    "Decision saved. The Agent could not resume the task.".into()
                } else {
                    "Decision saved.".into()
                });
            }
            ApprovalResponse::Error { message, .. } => {
                self.approvals.entries.clear();
                self.approvals.loaded = false;
                self.approvals.notice = Some(message);
                return;
            }
        }
        self.approvals.notes.retain(|(approval_id, action_id), _| {
            self.approvals.entries.iter().any(|item| {
                &item.approval_id == approval_id && &item.action_id == action_id && item.requires_note
            })
        });
        for approval in &self.approvals.entries {
            if approval.requires_note {
                self.approvals.notes.entry(approval.note_key()).or_insert_with(|| TextEdit::new(""));
            }
        }
        if self.approvals.entries.is_empty() && self.state == workspace::BotState::Waiting {
            self.status = "Ready".into();
            self.state = workspace::BotState::Idle;
        } else if !self.approvals.entries.is_empty() {
            self.state = workspace::BotState::Waiting;
            self.status = "Needs approval".into();
        }
    }

    fn apply(&mut self, event: Event) {
        let event = match event {
            Event::History(entries) => {
                self.history.get_or_insert(entries);
                return;
            }
            Event::Catalog(conversations) => {
                self.conversations = conversations;
                return;
            }
            Event::Approval(response) => {
                self.apply_approval(response);
                return;
            }
            Event::Model(label) => {
                self.checking_model = false;
                self.model = Some(label);
                self.connection_error = None;
                if !self.busy {
                    self.status = "Ready".into();
                    self.refresh_approvals();
                }
                return;
            }
            Event::ConnectionError(message) => {
                self.checking_model = false;
                self.model = None;
                self.connection_error = Some(message.clone());
                if self.approvals.pending.take().is_some() {
                    self.approvals.notice = Some("Connection lost. Refresh approvals before retrying.".into());
                }
                self.approvals.entries.clear();
                self.approvals.loaded = false;
                if !self.busy {
                    self.status = "Model unavailable".into();
                    return;
                }
                Event::Error(message)
            }
            other => other,
        };
        let Some(turn) = self.turns.last_mut() else {
            return;
        };
        match event {
            Event::Model(_) | Event::History(_) | Event::Catalog(_) | Event::ConnectionError(_) | Event::Approval(_) => unreachable!(),
            Event::Delta(body) => turn.reply.push_str(&body),
            Event::Status(status) => {
                if status.starts_with("Needs approval") {
                    self.state = workspace::BotState::Waiting;
                } else if self.busy {
                    self.state = workspace::BotState::Working;
                }
                if self.audio && !self.fixture && status.starts_with("Needs approval") {
                    sound::attention();
                }
                if status != "Ready" && turn.progress.last() != Some(&status) {
                    turn.progress.push(status.clone());
                }
                self.status = status;
            }
            Event::Reply(body) => {
                turn.reply = body;
                let awaiting_approval = self.status.starts_with("Needs approval");
                if !awaiting_approval {
                    self.state = workspace::BotState::Done;
                    self.status = "Ready".into();
                }
                self.busy = false;
                if self.audio && !self.fixture && !awaiting_approval {
                    sound::play();
                }
                self.refresh_approvals();
            }
            Event::Error(body) => {
                self.state = workspace::BotState::Idle;
                turn.failed = true;
                turn.reply = body;
                self.status = "Request failed".into();
                self.busy = false;
                if self.audio && !self.fixture {
                    sound::attention();
                }
            }
        }
    }

    fn open_conversation(&mut self, id: String) {
        if self.busy || self.conversation == id {
            return;
        }
        let Some(waker) = self.waker.clone() else {
            return;
        };
        self.requests.take();
        self.shutdown.request();
        self.events.take();
        self.conversation = id.clone();
        self.turns.clear();
        self.history = None;
        self.approvals = Approvals::default();
        self.timeline.transcript.session.clone_from(&id);
        self.timeline_view = session_view::ViewState::default();
        self.timeline_view.setup(waker.clone(), false);
        self.draft = TextEdit::new("");
        self.connection_error = None;
        self.model = None;
        self.checking_model = true;
        self.status = "Opening conversation…".into();
        self.state = workspace::BotState::Idle;
        self.sync_timeline();
        let (requests, events, shutdown) = bridge::connect_conversation(waker, id);
        self.requests = Some(requests);
        self.events = Some(events);
        self.shutdown = shutdown;
    }

    fn new_conversation(&mut self) {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        self.next_conversation = self.next_conversation.wrapping_add(1);
        self.open_conversation(format!("chat-{millis}-{}", self.next_conversation));
    }

    fn close(&mut self, _: &mut Tx) {
        self.requests.take();
        self.shutdown.request();
    }

    fn poll(&mut self, now: f64, tx: &mut Tx) -> bool {
        let mut changed = false;
        while let Some(event) = self
            .events
            .as_ref()
            .and_then(|events| events.try_recv().ok())
        {
            self.apply(event);
            changed = true;
        }
        if changed {
            self.sync_timeline();
        }
        self.timeline.clock = now;
        changed | session_view::poll(self, now, tx)
    }
}

fn main() {
    App::new(AppSpec {
        min_size: Some((920.0, 460.0)),
        scenes: &[("example", Chat::fixture)],
        setup: Some(|chat, waker| {
            chat.timeline_view.setup(waker.clone(), chat.fixture);
            chat.avatars = Some(workspace::Avatars::load(waker.clone(), chat.fixture));
            if !chat.fixture {
                chat.waker = Some(waker.clone());
                let (requests, events, shutdown) = bridge::connect(waker);
                chat.requests = Some(requests);
                chat.events = Some(events);
                chat.shutdown = shutdown;
            }
        }),
        poll: Some(Chat::poll),
        ..AppSpec::new("LofiBot", (1280.0, 724.0), Chat::default, workspace::view)
    })
    .on_close(Chat::close)
    .on_quit(Chat::close)
    .run();
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_status_keeps_approval_visible_until_the_next_request() {
        let mut chat = Chat::default();
        chat.fixture();
        chat.busy = true;
        chat.apply(Event::Status("Working on task".into()));
        assert_eq!(chat.state, workspace::BotState::Working);
        chat.apply(Event::Status("Needs approval: example".into()));
        chat.apply(Event::Reply("Waiting for the owner".into()));
        assert_eq!(chat.state, workspace::BotState::Waiting);
        assert!(!chat.busy);

        chat.draft = TextEdit::new("Next request");
        chat.send();
        assert_eq!(chat.state, workspace::BotState::Done);
    }

    #[test]
    fn approval_decision_matches_the_displayed_action_and_blocks_duplicate_requests() {
        let (send, receive) = std::sync::mpsc::channel();
        let mut chat = Chat::default();
        chat.requests = Some(send);
        chat.apply(Event::Model("Example model".into()));
        assert!(matches!(
            receive.try_recv().unwrap(),
            Request::Approval(ApprovalRequest::List { request_id }) if request_id == "1"
        ));
        chat.apply(Event::Approval(ApprovalResponse::Snapshot {
            request_id: "1".into(),
            approvals: vec![Approval {
                task_id: "task".into(),
                approval_id: "approval".into(),
                action_id: "action".into(),
                task_title: "Example task".into(),
                question: "Where should the file go?".into(),
                requested_at: "2026-11-29".into(),
                action: "Save a file".into(),
                paused: false,
                requires_note: true,
            }],
        }));
        chat.decide_approval("task", "approval", "action", Decision::Approved);
        assert!(receive.try_recv().is_err());
        chat.approvals.notes.get_mut(&("approval".into(), "action".into())).unwrap().text = "Test folder".into();
        chat.decide_approval("task", "approval", "earlier-action", Decision::Approved);
        assert!(receive.try_recv().is_err());
        chat.decide_approval("task", "approval", "action", Decision::Approved);
        chat.decide_approval("task", "approval", "action", Decision::Denied);
        assert!(matches!(
            receive.try_recv().unwrap(),
            Request::Approval(ApprovalRequest::Decide { request_id, action_id, decision: Decision::Approved, note: Some(note), .. })
                if request_id == "2" && action_id == "action" && note == "Test folder"
        ));
        assert!(receive.try_recv().is_err());

        chat.apply(Event::Approval(ApprovalResponse::Decided {
            request_id: "1".into(),
            approvals: vec![],
            resume_failed: false,
        }));
        assert_eq!(chat.approvals.entries.len(), 1);
        assert_eq!(chat.approvals.pending.as_deref(), Some("2"));

        chat.apply(Event::Approval(ApprovalResponse::Decided {
            request_id: "2".into(),
            approvals: vec![],
            resume_failed: true,
        }));
        assert!(chat.approvals.entries.is_empty());
        assert!(chat.approvals.pending.is_none());
        assert_eq!(chat.approvals.notice.as_deref(), Some("Decision saved. The Agent could not resume the task."));
    }

    #[test]
    fn startup_model_error_is_visible_without_a_chat_turn() {
        let mut chat = Chat::default();
        chat.draft = TextEdit::new("Wait for startup");
        chat.send();
        assert_eq!(chat.draft.text, "Wait for startup");
        chat.apply(Event::ConnectionError("Configure a model".into()));
        assert!(!chat.checking_model);
        assert!(chat.turns.is_empty());
        assert_eq!(chat.connection_error.as_deref(), Some("Configure a model"));
        assert!(chat.model.is_none());

        chat.apply(Event::Model("Example model".into()));
        assert_eq!(chat.model.as_deref(), Some("Example model"));
        assert!(chat.connection_error.is_none());
        assert_eq!(chat.status, "Ready");
    }
}
