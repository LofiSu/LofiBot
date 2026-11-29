#![forbid(unsafe_code)]

mod bridge;
mod projects;
mod sound;
mod timeline;
mod workspace;

use std::collections::HashMap;
use std::sync::mpsc::{Receiver, Sender};

use bridge::{Event, HistoryEntry};
use rune::{App, AppSpec, TextEdit, Tx, Waker};

#[derive(Default)]
struct Turn {
    prompt: String,
    reply: String,
    failed: bool,
    progress: Vec<String>,
    model: Option<String>,
    started_at: i64,
    completed_at: Option<i64>,
}

fn unix_time_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_millis()).ok())
        .unwrap_or(0)
}

struct FilePreview {
    path: std::path::PathBuf,
    name: String,
    body: String,
}

struct Chat {
    draft: TextEdit,
    search: TextEdit,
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
    sidebar: bool,
    projects_open: bool,
    worktrees: Vec<projects::ProjectWorktree>,
    selected_worktree: Option<usize>,
    selected_folder: Option<std::path::PathBuf>,
    folder_entries: Vec<projects::FolderEntry>,
    folder_error: Option<String>,
    file_previews: Vec<FilePreview>,
    active_preview: Option<usize>,
    inspector: bool,
    inspector_tab: workspace::InspectorTab,
    state: workspace::BotState,
    avatars: Option<workspace::Avatars>,
    waker: Option<Waker>,
    conversation: String,
    conversations: Vec<bridge::Conversation>,
    conversation_tabs: Vec<String>,
    previous_conversations: Vec<String>,
    next_conversations: Vec<String>,
    conversation_drafts: HashMap<String, TextEdit>,
    next_conversation: u32,
}

impl Default for Chat {
    fn default() -> Self {
        let conversation = std::env::var("LOFIBOT_DESKTOP_CONVERSATION").unwrap_or_else(|_| "local".into());
        Self {
            draft: TextEdit::new(""),
            search: TextEdit::new(""),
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
            sidebar: true,
            projects_open: true,
            worktrees: Vec::new(),
            selected_worktree: None,
            selected_folder: None,
            folder_entries: Vec::new(),
            folder_error: None,
            file_previews: Vec::new(),
            active_preview: None,
            inspector: true,
            inspector_tab: workspace::InspectorTab::Details,
            state: workspace::BotState::Idle,
            avatars: None,
            waker: None,
            conversation_tabs: vec![conversation.clone()],
            previous_conversations: Vec::new(),
            next_conversations: Vec::new(),
            conversation,
            conversation_drafts: HashMap::new(),
            conversations: Vec::new(),
            next_conversation: 0,
        }
    }
}

impl Chat {
    fn open_folder(&mut self, folder: std::path::PathBuf) {
        let Some(root) = self.selected_worktree.and_then(|index| self.worktrees.get(index)) else {
            return;
        };
        match projects::read_folder(&root.path, &folder) {
            Ok(entries) => {
                self.selected_folder = Some(folder);
                self.folder_entries = entries;
                self.folder_error = None;
            }
            Err(error) => self.folder_error = Some(error.to_string()),
        }
    }

    fn open_file(&mut self, path: &std::path::Path, name: &str) {
        if let Some(root) = self.selected_worktree.and_then(|index| self.worktrees.get(index)) {
            if let Some(index) = self.file_previews.iter().position(|file| file.path == path) {
                self.active_preview = Some(index);
                return;
            }
            let body = projects::read_preview(&root.path, path).unwrap_or_else(|error| error.to_string());
            self.active_preview = Some(self.file_previews.len());
            self.file_previews.push(FilePreview { path: path.to_owned(), name: name.to_owned(), body });
        }
    }

    fn close_file(&mut self, index: usize) {
        if index >= self.file_previews.len() {
            return;
        }
        self.file_previews.remove(index);
        self.active_preview = match self.active_preview {
            Some(_) if self.file_previews.is_empty() => None,
            Some(active) if active > index => Some(active - 1),
            Some(active) if active == index => Some(active.min(self.file_previews.len() - 1)),
            other => other,
        };
    }

    fn open_worktree(&mut self, index: usize) {
        let Some(worktree) = self.worktrees.get(index) else {
            return;
        };
        let root = worktree.path.clone();
        if self.selected_worktree != Some(index) {
            self.file_previews.clear();
            self.active_preview = None;
        }
        self.selected_worktree = Some(index);
        self.selected_folder = None;
        self.folder_entries.clear();
        self.open_folder(root);
        self.inspector = true;
        self.inspector_tab = workspace::InspectorTab::Files;
    }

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
            model: self.model.clone(),
            started_at: unix_time_millis(),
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
            Event::Catalog(mut conversations) => {
                for previous in &self.conversations {
                    if !self.conversation_tabs.contains(&previous.id) {
                        continue;
                    }
                    match conversations.iter_mut().find(|entry| entry.id == previous.id) {
                        Some(entry) if entry.last_at.is_none() => entry.clone_from(previous),
                        Some(_) => {}
                        None => conversations.push(previous.clone()),
                    }
                }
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
                turn.completed_at = Some(unix_time_millis().max(turn.started_at));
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
                turn.completed_at = Some(unix_time_millis().max(turn.started_at));
                self.status = "Request failed".into();
                self.busy = false;
                if self.audio && !self.fixture {
                    sound::attention();
                }
            }
        }
    }

    fn open_conversation(&mut self, id: String) {
        if self.conversation == id {
            self.active_preview = None;
            return;
        }
        if self.busy || self.waker.is_none() {
            return;
        }
        self.previous_conversations.push(self.conversation.clone());
        self.next_conversations.clear();
        self.switch_conversation(id);
    }

    fn navigate_conversation(&mut self, forward: bool) {
        if self.busy || self.waker.is_none() {
            return;
        }
        let (source, destination) = if forward {
            (&mut self.next_conversations, &mut self.previous_conversations)
        } else {
            (&mut self.previous_conversations, &mut self.next_conversations)
        };
        while let Some(id) = source.pop() {
            if id != self.conversation {
                destination.push(self.conversation.clone());
                self.switch_conversation(id);
                return;
            }
        }
    }

    fn switch_conversation(&mut self, id: String) {
        let Some(waker) = self.waker.clone() else {
            return;
        };
        self.requests.take();
        self.shutdown.request();
        self.events.take();
        let draft = self.conversation_drafts.remove(&id).unwrap_or_else(|| TextEdit::new(""));
        let previous_draft = std::mem::replace(&mut self.draft, draft);
        let previous = std::mem::replace(&mut self.conversation, id.clone());
        if !previous_draft.text.is_empty() {
            self.conversation_drafts.insert(previous, previous_draft);
        }
        if !self.conversation_tabs.contains(&id) {
            self.conversation_tabs.push(id.clone());
        }
        self.active_preview = None;
        self.turns.clear();
        self.history = None;
        self.timeline.transcript.session.clone_from(&id);
        self.timeline_view = session_view::ViewState::default();
        self.timeline_view.setup(waker.clone(), false);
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

    fn close_conversation_tab(&mut self, id: &str) {
        if self.busy || self.conversation_tabs.len() < 2 {
            return;
        }
        let Some(index) = self.conversation_tabs.iter().position(|tab| tab == id) else {
            return;
        };
        if self.conversation == id {
            let other = if index > 0 { index - 1 } else { index + 1 };
            self.open_conversation(self.conversation_tabs[other].clone());
            if self.conversation == id {
                return;
            }
        }
        self.conversation_tabs.remove(index);
        self.conversations.retain(|entry| entry.id != id || entry.last_at.is_some());
        self.previous_conversations.retain(|entry| entry != id);
        self.next_conversations.retain(|entry| entry != id);
    }

    fn new_conversation(&mut self) {
        if self.busy || self.waker.is_none() {
            return;
        }
        let millis = unix_time_millis();
        self.next_conversation = self.next_conversation.wrapping_add(1);
        let id = format!("chat-{millis}-{}", self.next_conversation);
        self.conversations.push(bridge::Conversation {
            id: id.clone(),
            title: format!("New conversation {}", self.next_conversation),
            last_at: None,
        });
        self.open_conversation(id);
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
            chat.worktrees = projects::load_worktrees();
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
