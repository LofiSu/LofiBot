#![forbid(unsafe_code)]

mod bridge;
mod sound;
mod timeline;
mod workspace;

use std::sync::mpsc::{Receiver, Sender};

use bridge::{Event, HistoryEntry};
use rune::{App, AppSpec, TextEdit, Tx, Waker};

#[derive(Default)]
struct Turn {
    prompt: String,
    reply: String,
    failed: bool,
    progress: Vec<String>,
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
    requests: Option<Sender<String>>,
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
        if self.checking_model || self.busy || prompt.is_empty() {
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
            .is_some_and(|sender| sender.send(prompt).is_ok())
        {
            self.apply(Event::Error("Could not connect to the Agent.".into()));
        }
        self.sync_timeline();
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
            Event::Model(label) => {
                self.checking_model = false;
                self.model = Some(label);
                self.connection_error = None;
                if !self.busy {
                    self.status = "Ready".into();
                }
                return;
            }
            Event::ConnectionError(message) => {
                self.checking_model = false;
                self.model = None;
                self.connection_error = Some(message.clone());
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
            Event::Model(_) | Event::History(_) | Event::Catalog(_) | Event::ConnectionError(_) => unreachable!(),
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
