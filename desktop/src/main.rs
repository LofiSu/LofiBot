#![forbid(unsafe_code)]

mod bridge;
mod file_browser;
mod git_browser;
mod inspection_preview;
mod project_files;
mod project_git;
mod drafts;
mod projects;
mod sound;
mod settings;
mod timeline;
mod task_catalog;
mod workspace;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod local_pty;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod local_vt;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod terminal_panel;


use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{Receiver, Sender};

use bridge::{Approval, ApprovalContinuation, ApprovalRequest, ApprovalResponse, Decision, Event, HistoryEntry, RepliesRequest, RepliesResponse, Request};
use rune::{App, AppSpec, TextEdit, Tx, Waker};

#[derive(Default)]
struct Turn {
    request_id: Option<uuid::Uuid>,
    restored_prompt: bool,
    prompt: String,
    reply: String,
    preview: String,
    preview_retired: bool,
    active_preview: Option<String>,
    committed_previews: HashSet<String>,
    committed_reply_frames: Vec<(String, String)>,
    error: Option<String>,
    progress: Vec<String>,
}

const INITIAL_HISTORY_LIMIT: usize = 100;

#[derive(Default)]
struct HistoryPager {
    supported: bool,
    before: Option<String>,
    pending: Option<String>,
    next: u64,
    error: Option<String>,
}

/// Results that arrive after a chat turn has ended (a background task finishing). The bridge answers the
/// turn as soon as the Router has replied; this asks for what comes later.
#[derive(Default)]
struct ReplyPoll {
    /// The bridge advertised `chat.async` and `replies.poll`.
    supported: bool,
    /// A task may still produce a result: keep asking until a poll finds nothing running.
    wanted: bool,
    request: Option<String>,
    next_poll: Option<f64>,
    sequence: u64,
    /// Polls in a row that found something running but nothing new; lengthens the interval.
    idle_polls: usize,
}

const REPLY_POLL_SECONDS: [f64; 6] = [1.0, 2.0, 3.0, 5.0, 10.0, 15.0];

#[derive(Default)]
struct Approvals {
    unavailable: bool,
    entries: Vec<Approval>,
    continuations: Vec<ApprovalContinuation>,
    poll_request: Option<String>,
    next_poll: Option<f64>,
    pending: Option<String>,
    loaded: bool,
    notice: Option<String>,
    notes: HashMap<(String, String), TextEdit>,
}

#[derive(Default)]
struct Cancellation {
    supported: bool,
    active_task: Option<String>,
    pending: Option<String>,
    notice: Option<String>,
    stopped: bool,
    next_id: u64,
}

enum ProjectOperation {
    Load,
    Add(std::path::PathBuf),
    OpenConversation(String),
    OpenTaskConversation(String),
    OpenTaskChanges {
        task: String,
        conversation: String,
        project_root: std::path::PathBuf,
        home: Option<std::path::PathBuf>,
    },
    NewConversation { id: String, project: u64 },
}

struct ProjectUpdate {
    catalog: projects::ProjectCatalog,
    selection: Option<Option<u64>>,
    conversation: Option<String>,
    task_changes: Option<(String, Option<std::path::PathBuf>)>,
}

struct InterruptedSend {
    request_id: uuid::Uuid,
    prompt: String,
    draft_revision: u64,
    draft_generation: Option<String>,
    accepted: bool,
    retry_supported: bool,
    failed: bool,
}

struct Chat {
    draft: TextEdit,
    drafts: Option<drafts::Drafts>,
    draft_revision: u64,
    draft_generation: Option<String>,
    draft_error: Option<&'static str>,
    draft_recovery: drafts::RecoveryInventory,
    draft_save_failed: bool,
    submitted_draft_revision: Option<u64>,
    submitted_draft_generation: Option<String>,
    timeline: timeline::Timeline,
    timeline_view: session_view::ViewState,
    turns: Vec<Turn>,
    history: Option<Vec<HistoryEntry>>,
    history_pager: HistoryPager,
    status: String,
    model: Option<String>,
    connection_error: Option<String>,
    reconnecting: bool,
    retry_supported: bool,
    interrupted_sends: HashMap<String, InterruptedSend>,
    checking_model: bool,
    busy: bool,
    audio: bool,
    notifications: bool,
    window_focused: bool,
    #[cfg(test)]
    test_notifications: Vec<String>,
    settings_writer: Option<settings::Writer>,
    pane_widths: HashMap<u64, settings::PaneWidths>,
    pane_drag: Option<(u64, settings::Pane, f32)>,
    settings_error: bool,
    fixture: bool,
    requests: Option<Sender<Request>>,
    approvals: Approvals,
    reply_poll: ReplyPoll,
    next_approval_request: u64,
    events: Option<Receiver<Event>>,
    shutdown: bridge::Shutdown,
    inspector: bool,
    inspector_tab: workspace::InspectorTab,
    tasks: task_catalog::TaskCatalog,
    cancellation: Cancellation,
    state: workspace::BotState,
    avatars: Option<workspace::Avatars>,
    waker: Option<Waker>,
    conversation: String,
    conversations: Vec<bridge::Conversation>,
    projects: Option<projects::ProjectCatalog>,
    project_events: Option<Receiver<std::io::Result<ProjectUpdate>>>,
    project_error: Option<String>,
    selected_project: Option<u64>,
    files: Option<file_browser::FileBrowser>,
    git: Option<git_browser::GitBrowser>,
    task_changes: Option<String>,
    changes_revision: u64,
    inspection_fallback: inspection_preview::ViewerFallback,
    file_error: Option<String>,
    startup_project: Option<u64>,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    terminal: terminal_panel::Panel,
}

impl Default for Chat {
    fn default() -> Self {
        Self {
            draft: TextEdit::new(""),
            drafts: None,
            draft_revision: 0,
            draft_generation: None,
            draft_error: None,
            draft_recovery: drafts::RecoveryInventory::default(),
            draft_save_failed: false,
            submitted_draft_revision: None,
            submitted_draft_generation: None,
            timeline: timeline::Timeline::default(),
            timeline_view: session_view::ViewState::default(),
            turns: Vec::new(),
            history: None,
            history_pager: HistoryPager::default(),
            status: "Checking model…".into(),
            model: None,
            connection_error: None,
            reconnecting: false,
            retry_supported: false,
            interrupted_sends: HashMap::new(),
            checking_model: true,
            busy: false,
            audio: false,
            notifications: false,
            window_focused: true,
            #[cfg(test)]
            test_notifications: Vec::new(),
            settings_writer: None,
            pane_widths: HashMap::new(),
            pane_drag: None,
            settings_error: false,
            fixture: false,
            requests: None,
            approvals: Approvals::default(),
            reply_poll: ReplyPoll::default(),
            next_approval_request: 0,
            events: None,
            shutdown: bridge::Shutdown::default(),
            inspector: true,
            inspector_tab: workspace::InspectorTab::Details,
            tasks: task_catalog::TaskCatalog::default(),
            cancellation: Cancellation::default(),
            state: workspace::BotState::Idle,
            avatars: None,
            waker: None,
            conversation: std::env::var("LOFIBOT_DESKTOP_CONVERSATION").unwrap_or_else(|_| "local".into()),
            conversations: Vec::new(),
            projects: None,
            project_events: None,
            project_error: None,
            selected_project: None,
            files: None,
            git: None,
            task_changes: None,
            changes_revision: 0,
            inspection_fallback: inspection_preview::ViewerFallback::default(),
            file_error: None,
            startup_project: None,
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            terminal: terminal_panel::Panel::default(),
        }
    }
}

fn task_workspace(home: &std::path::Path, task: &str) -> Option<std::path::PathBuf> {
    if task.is_empty() || task.len() > 128
        || !task.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    {
        return None;
    }
    let root = home.canonicalize().ok()?.join("workspaces").join(format!("worker_{task}"));
    (root.canonicalize().ok()? == root && root.is_dir()).then_some(root)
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
        self.timeline.rebuild(
            self.history.as_deref().unwrap_or_default(),
            &self.turns,
            self.busy,
            &self.approvals.continuations,
        );
    }

    fn selected_project_contains_active_conversation(&self) -> bool {
        self.selected_project.is_none() || self.projects.as_ref()
            .and_then(|catalog| catalog.project_for(&self.conversation))
            .map(|project| project.id) == self.selected_project
    }

    fn restore_desktop_profile(&mut self, home: std::path::PathBuf, explicit_conversation: bool, waker: Waker) {
        self.restore_workspace_settings(&home, explicit_conversation);
        match drafts::Drafts::open(&home, waker.clone()) {
            Ok(drafts) => {
                self.drafts = Some(drafts);
                self.load_draft();
            }
            Err(_) => self.draft_save_failed = true,
        }
        match settings::Writer::open(home, waker) {
            Ok(writer) => self.settings_writer = Some(writer),
            Err(_) => self.settings_error = true,
        }
    }

    fn load_draft(&mut self) {
        self.draft_revision = self.draft_revision.wrapping_add(1);
        self.draft_generation = None;
        self.draft_error = None;
        self.draft_recovery.entries.clear();
        if let Some(drafts) = &self.drafts
            && !drafts.load(self.conversation.clone(), self.draft_revision)
        {
            self.draft_error = Some("Could not restore the draft.");
        }
    }

    fn save_draft(&mut self) {
        self.draft_revision = self.draft_revision.wrapping_add(1);
        if let Some(drafts) = &self.drafts {
            let draft = drafts::Draft::new(self.draft.text.clone());
            self.draft_generation = Some(draft.generation.clone());
            if !drafts.save(self.conversation.clone(), draft) {
                self.draft_save_failed = true;
            }
        }
    }

    fn clear_accepted_draft(&mut self) {
        self.draft = TextEdit::new("");
        self.draft.focused = true;
        self.draft_revision = self.draft_revision.wrapping_add(1);
        if let Some(drafts) = &self.drafts
            && let Some(generation) = self.draft_generation.take()
        {
            if drafts.clear(self.conversation.clone(), generation.clone()) {
                self.draft_recovery.begin_clear(generation);
            } else {
                self.draft_save_failed = true;
            }
        }
    }

    fn poll_drafts(&mut self) -> bool {
        let mut changed = false;
        while let Some(event) = self.drafts.as_ref().and_then(drafts::Drafts::next) {
            match event {
                drafts::Event::Loaded { conversation, revision, result, recovery } if conversation == self.conversation => {
                    if let Some(snapshots) = recovery {
                        self.draft_recovery.replace(snapshots);
                        changed = true;
                    }
                    if revision != self.draft_revision {
                        continue;
                    }
                    match result {
                        Ok(draft) => {
                            let generation = draft.as_ref().map(|draft| draft.generation.clone());
                            if self.drafts.as_ref().is_some_and(|drafts| !drafts.observe(conversation, generation)) {
                                self.draft_save_failed = true;
                            }
                            let focused = self.draft.focused;
                            let text = draft.map_or_else(String::new, |draft| {
                                self.draft_generation = Some(draft.generation);
                                draft.text
                            });
                            self.draft = TextEdit::new(text);
                            self.draft.focused = focused;
                            self.clear_confirmed_interrupted_draft();
                        }
                        Err(_) => self.draft_error = Some("Could not restore the draft."),
                    }
                    changed = true;
                }
                drafts::Event::Recovery { conversation, snapshots, cleared } => {
                    // Filter pending clears before acknowledging the current one.
                    // Earlier snapshots from this worker can still be queued.
                    if conversation == self.conversation && let Some(snapshots) = snapshots {
                        self.draft_recovery.replace(snapshots);
                        changed = true;
                    }
                    if let Some(generation) = cleared {
                        self.draft_recovery.finish_clear(&generation);
                    }
                }
                drafts::Event::Loaded { .. } => {}
                drafts::Event::SaveFailed(failed) => {
                    self.draft_save_failed = failed;
                    changed = true;
                }
            }
        }
        changed
    }

    fn can_send(&self) -> bool {
        !self.checking_model
            && self.connection_error.is_none()
            && !self.reconnecting
            && !self.busy
            && self.approvals.pending.is_none()
            && self.cancellation.pending.is_none()
            && self.project_events.is_none()
            && self.selected_project_contains_active_conversation()
            && !self.draft.text.trim().is_empty()
            && (!self.requires_resend_confirmation() || self.can_retry_interrupted_draft())
    }

    fn interrupted_send(&self) -> Option<&InterruptedSend> {
        self.interrupted_sends.get(&self.conversation)
    }

    fn requires_resend_confirmation(&self) -> bool {
        self.interrupted_send().is_some_and(|send| self.draft.text.trim() == send.prompt)
    }

    fn can_retry_interrupted_draft(&self) -> bool {
        self.retry_supported && self.interrupted_send().is_some_and(|send| send.retry_supported && !send.failed)
    }

    fn interrupted_send_notice(&self) -> Option<&'static str> {
        let send = self.interrupted_send()?;
        Some(if send.failed {
            "The earlier request failed. Edit the draft to send a new request."
        } else if !self.can_retry_interrupted_draft() && self.connection_error.is_none() {
            "The last send was interrupted. Check the conversation. This Agent cannot safely retry the unchanged draft."
        } else {
            "The last send was interrupted. Check the conversation before sending the draft again."
        })
    }

    fn guard_interrupted_draft(&mut self, failed: bool) {
        if let (Some(turn), Some(draft_revision)) = (self.turns.last(), self.submitted_draft_revision)
            && let Some(request_id) = turn.request_id
        {
            self.interrupted_sends.insert(self.conversation.clone(), InterruptedSend {
                request_id,
                prompt: turn.prompt.clone(),
                draft_revision,
                draft_generation: self.submitted_draft_generation.clone(),
                accepted: false,
                retry_supported: self.retry_supported,
                failed,
            });
        }
    }

    fn clear_confirmed_interrupted_draft(&mut self) {
        let Some(send) = self.interrupted_send().filter(|send| send.accepted) else {
            return;
        };
        let unchanged = (send.draft_revision == self.draft_revision
            || send.draft_generation.as_ref().is_some_and(|generation| Some(generation) == self.draft_generation.as_ref()))
            && self.draft.text.trim() == send.prompt;
        if unchanged {
            self.clear_accepted_draft();
        } else if self.drafts.is_some() && self.draft_generation.is_none() {
            // The session's persisted draft may still be loading.
            return;
        }
        self.interrupted_sends.remove(&self.conversation);
    }

    fn send(&mut self) {
        if !self.requires_resend_confirmation() {
            self.submit_draft();
        }
    }

    fn submit_draft(&mut self) {
        if !self.can_send() {
            return;
        }
        let prompt = self.draft.text.trim().to_owned();
        let request_id = if self.requires_resend_confirmation() {
            self.interrupted_send().expect("interrupted draft").request_id
        } else {
            self.interrupted_sends.remove(&self.conversation);
            uuid::Uuid::new_v4()
        };
        self.submitted_draft_revision = Some(self.draft_revision);
        self.submitted_draft_generation = self.draft_generation.clone();
        if let Some(drafts) = &self.drafts && !drafts.flush() {
            self.draft_save_failed = true;
        }
        if let Some(turn) = self.turns.last_mut().filter(|turn| turn.request_id == Some(request_id)) {
            turn.error = None;
        } else {
            self.turns.push(Turn {
                request_id: Some(request_id),
                prompt: prompt.clone(),
                ..Turn::default()
            });
        }
        self.cancellation.active_task = None;
        self.cancellation.notice = None;
        self.cancellation.stopped = false;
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
            .is_some_and(|sender| sender.send(Request::Chat { text: prompt, request_id }).is_ok())
        {
            self.apply(Event::ConnectionError("Could not connect to the Agent.".into()));
        }
        self.sync_timeline();
    }

    fn send_approval_request(
        &mut self,
        make_request: impl FnOnce(String) -> ApprovalRequest,
    ) {
        if self.fixture || self.busy || self.checking_model || self.approvals.unavailable
            || self.approvals.pending.is_some() || self.project_events.is_some()
        {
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

    fn want_replies(&mut self) {
        if self.reply_poll.supported {
            self.reply_poll.wanted = true;
            self.reply_poll.idle_polls = 0;
            self.reply_poll.next_poll = None;
        }
    }

    fn poll_replies(&mut self, now: f64, tx: &mut Tx) {
        if let Some(due) = self.reply_poll_step(now) {
            tx.wake_at(due);
        }
    }

    /// The scheduling decision, apart from the UI: sends a poll when one is due and returns the time to
    /// wake at when one is still pending. A poll never overlaps a chat turn or another poll.
    fn reply_poll_step(&mut self, now: f64) -> Option<f64> {
        if self.fixture || self.busy || self.model.is_none() || !self.reply_poll.supported
            || !self.reply_poll.wanted || self.reply_poll.request.is_some()
        {
            self.reply_poll.next_poll = None;
            return None;
        }
        let wait = REPLY_POLL_SECONDS[self.reply_poll.idle_polls.min(REPLY_POLL_SECONDS.len() - 1)];
        let due = *self.reply_poll.next_poll.get_or_insert(now + wait);
        if now < due {
            return Some(due);
        }
        self.reply_poll.next_poll = None;
        self.reply_poll.sequence = self.reply_poll.sequence.wrapping_add(1);
        let id = format!("replies-{}", self.reply_poll.sequence);
        if self.requests.as_ref().is_some_and(|sender| {
            sender.send(Request::Replies(RepliesRequest::Poll { request_id: id.clone() })).is_ok()
        }) {
            self.reply_poll.request = Some(id);
        } else {
            self.reply_poll.wanted = false;
        }
        None
    }

    fn apply_replies(&mut self, response: RepliesResponse) {
        if self.reply_poll.request.as_deref() != Some(response.request_id()) {
            return;
        }
        self.reply_poll.request = None;
        match response {
            RepliesResponse::Snapshot { replies, open, .. } => {
                let arrived = !replies.is_empty();
                if arrived {
                    self.timeline.add_late(self.turns.len(), self.busy, replies);
                    self.sync_timeline();
                    if self.audio && !self.fixture {
                        sound::play();
                    }
                    self.notify_while_unfocused("reply", "A background task finished.", true);
                    self.refresh_approvals();
                    self.refresh_visible_tasks();
                }
                // Keep asking while something is still running; stop once a poll finds nothing in flight.
                self.reply_poll.wanted = open > 0;
                self.reply_poll.idle_polls = if arrived { 0 } else { self.reply_poll.idle_polls + 1 };
            }
            RepliesResponse::Error { message, .. } => {
                // Stop asking rather than hammer a failing bridge; the next turn or reconnect starts it again.
                self.reply_poll.wanted = false;
                if !self.busy {
                    self.status = message;
                }
            }
        }
    }

    fn poll_approvals(&mut self, now: f64, tx: &mut Tx) {
        if self.fixture
            || self.busy
            || self.model.is_none()
            || self.approvals.unavailable
            || self.approvals.pending.is_some()
            || self.approvals.poll_request.is_some()
            || !self.approvals.continuations.iter().any(|item| item.state.needs_refresh())
        {
            self.approvals.next_poll = None;
            return;
        }
        let due = *self.approvals.next_poll.get_or_insert(now + 1.0);
        if now < due {
            tx.wake_at(due);
            return;
        }
        self.approvals.next_poll = None;
        self.next_approval_request = self.next_approval_request.wrapping_add(1);
        let id = self.next_approval_request.to_string();
        if self.requests.as_ref().is_some_and(|sender| {
            sender.send(Request::Approval(ApprovalRequest::List { request_id: id.clone() })).is_ok()
        }) {
            self.approvals.poll_request = Some(id);
        }
    }

    fn decide_approval(&mut self, task_id: &str, approval_id: &str, action_id: &str, decision: Decision) {
        if !self.selected_project_contains_active_conversation() {
            return;
        }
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
        let background = self.approvals.poll_request.as_deref() == Some(response.request_id());
        if background {
            self.approvals.poll_request = None;
        } else if self.approvals.pending.as_deref() == Some(response.request_id()) {
            self.approvals.pending = None;
        } else {
            return;
        }
        match response {
            ApprovalResponse::Snapshot { approvals, continuations, .. } => {
                self.approvals.loaded = true;
                self.approvals.entries = approvals;
                self.timeline.observe_continuations(self.turns.len(), self.busy, &continuations);
                self.approvals.continuations = continuations;
            }
            ApprovalResponse::Decided { approvals, resume_failed, continuations, .. } => {
                self.approvals.loaded = true;
                self.approvals.entries = approvals;
                self.timeline.observe_continuations(self.turns.len(), self.busy, &continuations);
                self.approvals.continuations = continuations;
                self.approvals.notice = Some(if resume_failed {
                    "Decision saved. The Agent could not resume the task.".into()
                } else {
                    "Decision saved.".into()
                });
            }
            ApprovalResponse::Error { message, .. } => {
                if background {
                    return;
                }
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
        if self.busy {
            return;
        }
        if self.approvals.entries.is_empty() && self.state == workspace::BotState::Waiting {
            self.status = "Ready".into();
            self.state = workspace::BotState::Idle;
        } else if !self.approvals.entries.is_empty() {
            self.state = workspace::BotState::Waiting;
            self.status = "Needs approval".into();
        }
    }

    fn can_cancel_active_task(&self) -> bool {
        self.busy && self.cancellation.supported
            && self.cancellation.active_task.is_some()
            && self.cancellation.pending.is_none()
            && !self.cancellation.stopped
    }

    fn cancel_active_task(&mut self) {
        if !self.can_cancel_active_task() {
            return;
        }
        let (Some(sender), Some(task_id)) = (&self.requests, self.cancellation.active_task.clone()) else {
            return;
        };
        self.cancellation.next_id = self.cancellation.next_id.wrapping_add(1);
        let id = format!("cancel-{}", self.cancellation.next_id);
        match self.shutdown.cancel_task(sender, id.clone(), task_id) {
            Ok(()) => {
                self.cancellation.notice = Some("Stopping task…".into());
                self.cancellation.pending = Some(id);
            }
            Err(error) => self.cancellation.notice = Some(error.to_string()),
        }
    }

    fn apply_cancellation(&mut self, response: bridge::TaskCancelResponse) {
        use bridge::{TaskCancelResponse, TaskCancelState};
        let id = match &response {
            TaskCancelResponse::Cancelled { request_id, .. }
            | TaskCancelResponse::Error { request_id, .. } => request_id,
        };
        if self.cancellation.pending.as_ref() != Some(id) {
            return;
        }
        self.cancellation.pending = None;
        self.cancellation.notice = Some(match response {
            TaskCancelResponse::Cancelled { state: TaskCancelState::Stopped, .. } => {
                self.cancellation.stopped = true;
                if let Some(turn) = self.turns.last_mut() {
                    turn.preview.clear();
                }
                self.status = "Task stopped".into();
                "Task stopped.".into()
            }
            TaskCancelResponse::Cancelled { state: TaskCancelState::AlreadyFinished, .. } => {
                self.cancellation.active_task = None;
                "This task has already ended.".into()
            }
            TaskCancelResponse::Error { message, .. } => message,
        });
        self.refresh_visible_tasks();
    }

    fn can_load_older_history(&self) -> bool {
        self.history_pager.supported && self.history_pager.before.is_some()
            && self.history_pager.pending.is_none() && !self.busy
            && self.approvals.pending.is_none()
            && self.project_events.is_none()
    }

    fn load_older_history(&mut self) {
        if !self.can_load_older_history() {
            return;
        }
        let (Some(sender), Some(before)) = (self.requests.as_ref(), self.history_pager.before.clone()) else {
            return;
        };
        self.history_pager.next = self.history_pager.next.wrapping_add(1);
        let request_id = format!("history-{}", self.history_pager.next);
        if sender.send(Request::History(bridge::HistoryRequest::Page { before, request_id: request_id.clone() })).is_ok() {
            self.history_pager.pending = Some(request_id);
            self.history_pager.error = None;
        } else {
            self.history_pager.error = Some("Could not load earlier messages.".into());
        }
    }

    fn apply_history_page(&mut self, page: bridge::HistoryResponse) {
        if self.history_pager.pending.as_deref() != Some(page.request_id()) {
            return;
        }
        self.history_pager.pending = None;
        match page {
            bridge::HistoryResponse::Page { mut entries, has_more, before, .. } => {
                let Some(history) = self.history.as_mut() else { return };
                let mut known: std::collections::HashSet<String> = history.iter().map(|entry| entry.id.clone()).collect();
                entries.retain(|entry| known.insert(entry.id.clone()));
                let insert_at = self.history_pager.before.as_ref()
                    .and_then(|cursor| history.iter().position(|entry| &entry.id == cursor))
                    .unwrap_or(0);
                history.splice(insert_at..insert_at, entries);
                self.history_pager.before = before.filter(|_| has_more);
            }
            bridge::HistoryResponse::Error { message, .. } => self.history_pager.error = Some(message),
        }
    }

    fn apply(&mut self, event: Event) {
        let event = match event {
            Event::Hello(hello) => {
                self.reply_poll = ReplyPoll { supported: hello.supports("chat.async") && hello.supports("replies.poll"), ..ReplyPoll::default() };
                self.retry_supported = hello.supports("chat.receipt");
                self.cancellation.supported = hello.supports("task.cancel");
                self.tasks.accept_hello(&hello);
                self.history_pager.supported = hello.supports("history.page");
                self.approvals.unavailable = !hello.supports("approvals");
                if self.approvals.unavailable {
                    self.approvals.notice = Some("This Agent bridge does not support desktop approvals.".into());
                }
                return;
            }
            Event::History(entries) => {
                if self.reconnecting {
                    self.restore_reconnected_history(entries);
                } else if self.history.is_none() {
                    if entries.len() >= INITIAL_HISTORY_LIMIT {
                        self.history_pager.before = entries.first().map(|entry| entry.id.clone());
                    }
                    self.history = Some(entries);
                }
                self.reconcile_saved_turns();
                return;
            }
            Event::HistoryPage(page) => {
                self.apply_history_page(page);
                self.reconcile_saved_turns();
                return;
            }
            Event::Catalog(conversations) => {
                self.conversations = conversations;
                return;
            }
            Event::Task(id) => {
                if self.busy && self.cancellation.active_task.is_none() {
                    self.cancellation.active_task = Some(id);
                }
                return;
            }
            Event::Cancel(response) => {
                self.apply_cancellation(response);
                return;
            }
            Event::Tasks(response) => {
                self.tasks.apply(response);
                return;
            }
            Event::Replies(response) => {
                self.apply_replies(response);
                return;
            }
            Event::Approval(response) => {
                self.apply_approval(response);
                self.refresh_visible_tasks();
                return;
            }
            Event::Receipt(receipt) => {
                self.apply_chat_receipt(receipt);
                return;
            }
            Event::Model(label) => {
                // Bridge emits Model only after a validated Hello and a full History snapshot.
                self.reconnecting = false;
                self.checking_model = false;
                self.model = Some(label);
                self.connection_error = None;
                self.want_replies();
                if !self.busy {
                    self.status = "Ready".into();
                    self.refresh_approvals();
                    self.refresh_visible_tasks();
                }
                return;
            }
            Event::ConnectionError(message) => {
                self.guard_interrupted_draft(false);
                self.retry_supported = false;
                self.reconnecting = false;
                self.tasks.disconnect();
                if self.cancellation.pending.take().is_some() {
                    self.cancellation.notice = Some("Connection lost. Check the task before retrying.".into());
                }
                self.history_pager.pending = None;
                self.history_pager.supported = false;
                self.checking_model = false;
                self.model = None;
                self.connection_error = Some(message.clone());
                if self.approvals.pending.take().is_some() {
                    self.approvals.notice = Some("Connection lost. Refresh approvals before retrying.".into());
                }
                self.approvals.entries.clear();
                self.approvals.loaded = false;
                self.approvals.poll_request = None;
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
            Event::Hello(_) | Event::Model(_) | Event::History(_) | Event::HistoryPage(_) | Event::Catalog(_) | Event::ConnectionError(_) | Event::Receipt(_) | Event::Approval(_) | Event::Tasks(_) | Event::Replies(_) | Event::Task(_) | Event::Cancel(_) => unreachable!(),
            Event::Preview(body) => {
                if body.is_empty() {
                    turn.preview.clear();
                } else if self.busy && !turn.preview_retired && !self.cancellation.stopped && self.state != workspace::BotState::Waiting
                    && turn.preview.len().saturating_add(body.len()) <= 512 * 1024
                {
                    turn.preview.push_str(&body);
                }
            }
            Event::PreviewFrame(frame) => {
                if frame.text.is_empty() {
                    if turn.active_preview.as_deref() == Some(frame.preview_id.as_str()) {
                        turn.preview.clear();
                        turn.active_preview = None;
                    }
                } else if self.busy && !self.cancellation.stopped && self.state != workspace::BotState::Waiting
                    && !turn.committed_previews.contains(&frame.preview_id)
                {
                    if turn.active_preview.as_deref() != Some(frame.preview_id.as_str()) {
                        turn.preview.clear();
                        turn.active_preview = Some(frame.preview_id);
                    }
                    if turn.preview.len().saturating_add(frame.text.len()) <= 512 * 1024 {
                        turn.preview.push_str(&frame.text);
                    }
                }
            }
            Event::ReplyCommit(frame) => {
                if !turn.committed_previews.insert(frame.preview_id.clone()) {
                    return;
                }
                if turn.active_preview.as_deref() == Some(frame.preview_id.as_str()) {
                    turn.preview.clear();
                    turn.active_preview = None;
                }
                turn.reply.push_str(&frame.text);
                turn.committed_reply_frames.push((frame.preview_id, frame.text));
            }
            Event::Delta(body) => {
                turn.preview_retired = true;
                if turn.active_preview.is_none() {
                    turn.preview.clear();
                }
                turn.reply.push_str(&body);
            }
            Event::Status(status) => {
                if status.starts_with("Needs approval") {
                    turn.preview.clear();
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
                let awaiting_approval = status.starts_with("Needs approval");
                let new_approval = awaiting_approval && !self.status.starts_with("Needs approval");
                self.status = status;
                self.notify_while_unfocused("approval", "An Agent task needs approval.", new_approval);
            }
            Event::Reply(body) => {
                let completed_reply = self.busy && !body.is_empty() && turn.reply == body;
                self.cancellation.active_task = None;
                turn.preview.clear();
                turn.reply = body;
                if self.submitted_draft_revision.take() == Some(self.draft_revision) {
                    self.clear_accepted_draft();
                }
                self.submitted_draft_generation = None;
                self.interrupted_sends.remove(&self.conversation);
                let awaiting_approval = self.status.starts_with("Needs approval");
                if !awaiting_approval {
                    self.state = workspace::BotState::Done;
                    self.status = "Ready".into();
                }
                self.busy = false;
                // The turn may have handed work to a background task whose result comes later.
                self.want_replies();
                if self.audio && !self.fixture && !awaiting_approval {
                    sound::play();
                }
                self.notify_while_unfocused("reply", "The Agent reply is ready.", completed_reply && !awaiting_approval);
                self.refresh_approvals();
                self.refresh_visible_tasks();
            }
            Event::Stopped(body) => {
                self.submitted_draft_revision = None;
                self.cancellation.active_task = None;
                self.cancellation.stopped = true;
                turn.preview.clear();
                turn.reply = body;
                turn.progress.push("Task stopped".into());
                self.state = workspace::BotState::Idle;
                self.status = "Task stopped".into();
                self.busy = false;
                self.refresh_approvals();
                self.refresh_visible_tasks();
            }
            Event::Error(body) => {
                self.cancellation.active_task = None;
                self.submitted_draft_revision = None;
                self.state = workspace::BotState::Idle;
                turn.error = Some(body);
                turn.preview.clear();
                turn.active_preview = None;
                self.status = if self.cancellation.stopped { "Task stopped" } else { "Request failed" }.into();
                self.busy = false;
                if self.audio && !self.fixture {
                    sound::attention();
                }
            }
        }
    }

    fn apply_chat_receipt(&mut self, receipt: bridge::ChatReceipt) {
        use bridge::ChatReceiptState::{Failed, Finished, Queued, Running};
        let Some(turn) = self.turns.last_mut().filter(|_| self.busy) else {
            return;
        };
        let (accepted, message) = match receipt.state {
            Queued | Running => (true, "This message was already queued or running."),
            Finished => (true, "This message was already accepted. Check the conversation and tasks."),
            Failed => (false, "The earlier request failed. Edit the draft to send a new request."),
        };
        turn.error = None;
        turn.progress.push(message.into());
        self.busy = false;
        self.cancellation.active_task = None;
        self.state = workspace::BotState::Idle;
        self.status = message.into();
        if accepted {
            self.interrupted_sends.remove(&self.conversation);
            if self.submitted_draft_revision == Some(self.draft_revision) {
                self.clear_accepted_draft();
            }
        } else {
            self.guard_interrupted_draft(true);
        }
        self.submitted_draft_revision = None;
        self.submitted_draft_generation = None;
        self.restore_reconnected_history(receipt.history);
        self.reconcile_saved_turns();
        self.refresh_approvals();
        self.refresh_visible_tasks();
    }

    fn can_reconnect(&self) -> bool {
        !self.fixture && self.connection_error.is_some()
            && !self.reconnecting && self.waker.is_some()
            && self.project_events.is_none()
            && self.selected_project_contains_active_conversation()
    }

    fn reconnect(&mut self) {
        if !self.can_reconnect() {
            return;
        }
        let Some(waker) = self.waker.clone() else {
            return;
        };
        self.requests.take();
        self.shutdown.request();
        self.events.take();
        self.reconnecting = true;
        self.checking_model = true;
        self.status = "Reconnecting and restoring conversation…".into();
        self.connect_active_conversation(waker);
    }

    fn restore_reconnected_history(&mut self, mut entries: Vec<HistoryEntry>) {
        let mut previous = self.history.take().unwrap_or_default();
        let refreshed_ids: std::collections::HashSet<&str> =
            entries.iter().map(|entry| entry.id.as_str()).collect();
        let overlaps = previous.iter().any(|entry| refreshed_ids.contains(entry.id.as_str()));
        // A disjoint full page may have a gap from the older visible transcript.
        if previous.is_empty() || (!overlaps && entries.len() >= INITIAL_HISTORY_LIMIT) {
            self.history_pager.before = entries.first()
                .filter(|_| entries.len() >= INITIAL_HISTORY_LIMIT)
                .map(|entry| entry.id.clone());
        }
        previous.retain(|entry| !refreshed_ids.contains(entry.id.as_str()));
        previous.append(&mut entries);
        self.history = Some(previous);
    }

    fn reconcile_saved_turns(&mut self) {
        let Some(history) = self.history.as_ref() else {
            return;
        };
        let saved_requests: HashSet<uuid::Uuid> = history.iter()
            .filter(|entry| matches!(entry.role, bridge::HistoryRole::User))
            .filter_map(|entry| entry.request_id.as_deref()?.parse().ok())
            .collect();
        let saved_replies: HashSet<&str> = history.iter()
            .filter(|entry| matches!(entry.role, bridge::HistoryRole::Assistant))
            .map(|entry| entry.preview_id.as_deref().unwrap_or(&entry.id))
            .collect();
        if let Some(send) = self.interrupted_sends.get_mut(&self.conversation) {
            send.accepted |= !send.failed && saved_requests.contains(&send.request_id);
        }
        self.turns.retain_mut(|turn| {
            if !turn.request_id.is_some_and(|id| saved_requests.contains(&id)) {
                return true;
            }
            turn.restored_prompt = true;
            let framed: String = turn.committed_reply_frames.iter().map(|(_, text)| text.as_str()).collect();
            if let Some(suffix) = turn.reply.strip_prefix(framed.trim_start_matches("\n\n")) {
                turn.committed_reply_frames.retain(|(key, _)| !saved_replies.contains(key.as_str()));
                let remaining: String = turn.committed_reply_frames.iter().map(|(_, text)| text.as_str()).collect();
                turn.reply = format!("{}{}", remaining.trim_start_matches("\n\n"), suffix);
            }
            !turn.reply.is_empty()
        });
        self.clear_confirmed_interrupted_draft();
    }

    fn open_conversation(&mut self, id: String) {
        if !self.busy && self.approvals.pending.is_none() && self.cancellation.pending.is_none() && self.conversation != id {
            self.update_projects(ProjectOperation::OpenConversation(id));
        }
    }

    fn activate_conversation(&mut self, id: String) {
        if self.busy || self.approvals.pending.is_some() || self.cancellation.pending.is_some() || self.conversation == id {
            return;
        }
        let Some(waker) = self.waker.clone() else {
            return;
        };
        self.requests.take();
        self.shutdown.request();
        self.events.take();
        self.conversation = id.clone();
        self.save_setting(settings::Change::Conversation(id.clone()));
        self.turns.clear();
        self.history = None;
        self.history_pager = HistoryPager::default();
        self.approvals = Approvals::default();
        self.cancellation = Cancellation::default();
        self.tasks.disconnect();
        self.timeline.transcript.session.clone_from(&id);
        self.timeline_view = session_view::ViewState::default();
        self.timeline_view.setup(waker.clone(), false);
        self.draft = TextEdit::new("");
        self.load_draft();
        self.connection_error = None;
        self.reconnecting = false;
        self.model = None;
        self.retry_supported = false;
        self.checking_model = true;
        self.status = "Opening conversation…".into();
        self.state = workspace::BotState::Idle;
        self.sync_timeline();
        self.connect_active_conversation(waker);
    }

    fn connect_active_conversation(&mut self, waker: Waker) {
        let project = self.projects.as_ref()
            .and_then(|catalog| catalog.project_for(&self.conversation))
            .map(|project| project.root.clone());
        let (requests, events, shutdown) =
            bridge::connect_conversation(waker, self.conversation.clone(), project);
        self.requests = Some(requests);
        self.events = Some(events);
        self.shutdown = shutdown;
    }

    fn new_conversation(&mut self) {
        if self.busy || self.approvals.pending.is_some() || self.cancellation.pending.is_some() || self.project_events.is_some() {
            return;
        }
        let id = format!("chat-{}", uuid::Uuid::new_v4());
        if let Some(project) = self.selected_project {
            self.update_projects(ProjectOperation::NewConversation { id, project });
        } else {
            self.open_conversation(id);
        }
    }

    fn update_projects(&mut self, operation: ProjectOperation) {
        if self.project_events.is_some() {
            return;
        }
        let Some(waker) = self.waker.clone() else {
            return;
        };
        let path = self.projects.as_ref().map(|catalog| catalog.path().to_owned());
        let (send, receive) = std::sync::mpsc::channel();
        let started = rune::task::spawn("lofibot-projects", move || {
            let catalog = match path {
                Some(path) => projects::ProjectCatalog::open(path),
                None => projects::ProjectCatalog::open_default(),
            };
            let result = catalog.and_then(|mut catalog| {
                let mut task_changes = None;
                let (selection, conversation) = match operation {
                    ProjectOperation::Load => (None, None),
                    ProjectOperation::Add(root) => (Some(Some(catalog.add_checkout(&root)?.id)), None),
                    ProjectOperation::OpenConversation(id) => (None, Some(id)),
                    ProjectOperation::OpenTaskConversation(id) => {
                        let project = catalog.project_for(&id).map(|entry| entry.id);
                        (Some(project), Some(id))
                    }
                    ProjectOperation::OpenTaskChanges { task, conversation, project_root, home } => {
                        let project = catalog.project_for(&conversation)
                            .filter(|project| project.root == project_root)
                            .ok_or_else(|| std::io::Error::other("The task is no longer bound to this desktop project."))?;
                        let root = home.as_deref().and_then(|home| task_workspace(home, &task));
                        task_changes = Some((task, root));
                        (Some(Some(project.id)), Some(conversation))
                    }
                    ProjectOperation::NewConversation { id, project } => {
                        catalog.assign_conversation(&id, project)?;
                        (Some(Some(project)), Some(id))
                    }
                };
                Ok(ProjectUpdate { catalog, selection, conversation, task_changes })
            });
            let _ = send.send(result);
            waker();
        });
        match started {
            Ok(()) => {
                self.project_events = Some(receive);
                self.project_error = None;
            }
            Err(error) => {
                let message = error.to_string();
                if self.requests.is_none() {
                    self.apply(Event::ConnectionError(format!("Could not start project catalog: {message}")));
                }
                self.project_error = Some(message);
            }
        }
    }

    fn select_project(&mut self, project: Option<u64>) {
        if self.selected_project == project {
            return;
        }
        self.apply_project_selection(project);
        self.save_setting(settings::Change::Project(project));
    }

    fn apply_project_selection(&mut self, project: Option<u64>) {
        if self.selected_project == project {
            return;
        }
        self.selected_project = project;
        self.pane_drag = None;
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            let root = self.selected_project_root().map(std::path::Path::to_owned);
            self.terminal.select_project(project, root.as_deref());
        }
        // The worker's reply receiver is owned by this selection. Abandoning it prevents
        // a directory or preview from the previous project appearing in the new one.
        self.files = None;
        self.git = None;
        self.task_changes = None;
        self.changes_revision = self.changes_revision.wrapping_add(1);
        self.file_error = None;
        match self.inspector_tab {
            workspace::InspectorTab::Files => self.open_project_files(),
            workspace::InspectorTab::Changes => self.open_project_changes(),
            _ => {}
        }
    }

    fn selected_project_root(&self) -> Option<&std::path::Path> {
        let selected = self.selected_project?;
        let project = self.projects.as_ref()?.projects().iter().find(|project| project.id == selected)?;
        Some(&project.root)
    }

    fn selected_project_folder(&self) -> Option<(std::path::PathBuf, Waker)> {
        Some((self.selected_project_root()?.to_owned(), self.waker.clone()?))
    }

    fn select_project_changes(&mut self) {
        if self.task_changes.take().is_some() {
            self.git = None;
            self.changes_revision = self.changes_revision.wrapping_add(1);
        }
        self.open_project_changes();
    }

    fn open_task_changes(&mut self, task: &str, conversation: &str, project_root: &std::path::Path) {
        if !self.task_panel_ready() {
            return;
        }
        self.update_projects(ProjectOperation::OpenTaskChanges {
            task: task.into(),
            conversation: conversation.into(),
            project_root: project_root.to_owned(),
            home: bridge::agent_home().ok(),
        });
    }

    fn install_task_changes(&mut self, task: String, root: Option<std::path::PathBuf>) {
        self.set_inspector(true);
        self.set_inspector_tab(workspace::InspectorTab::Changes);
        self.task_changes = Some(task);
        self.changes_revision = self.changes_revision.wrapping_add(1);
        self.git = root.zip(self.waker.clone())
            .map(|(root, waker)| git_browser::GitBrowser::start(root, Vec::new(), waker));
    }

    fn open_project_changes(&mut self) {
        if self.git.is_none() && let Some((root, waker)) = self.selected_project_folder() {
            let approved = self.projects.as_ref().map_or_else(Vec::new, |catalog| {
                catalog.projects().iter().map(|project| project.root.clone()).collect()
            });
            self.git = Some(git_browser::GitBrowser::start(root, approved, waker));
        }
    }

    fn open_project_files(&mut self) {
        if self.files.is_some() {
            return;
        }
        let Some((root, waker)) = self.selected_project_folder()
        else {
            return;
        };
        match file_browser::FileBrowser::start(root, waker) {
            Ok(files) => {
                self.file_error = None;
                self.files = Some(files);
            }
            Err(error) => self.file_error = Some(error.to_string()),
        }
    }

    fn restore_workspace_settings(&mut self, home: &std::path::Path, explicit_conversation: bool) {
        let stored = settings::load(home);
        self.audio = stored.audio;
        self.notifications = stored.notifications;
        self.inspector = stored.inspector;
        self.inspector_tab = stored.tab;
        self.pane_widths = stored.panes;
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        self.terminal.restore_layouts(home, stored.terminals);
        if !explicit_conversation {
            if let Some(conversation) = stored.conversation {
                self.conversation = conversation;
                self.timeline.transcript.session.clone_from(&self.conversation);
            }
            self.startup_project = stored.project;
        }
    }

    fn pane_width(&self, pane: settings::Pane) -> f32 {
        let project = self.selected_project.unwrap_or_default();
        if let Some((id, side, width)) = self.pane_drag
            && id == project && side == pane
        {
            return width;
        }
        self.pane_widths.get(&project).copied().unwrap_or_default().get(pane)
    }

    fn persist_pane_width(&mut self, project: u64, pane: settings::Pane, width: f32) {
        self.pane_widths.entry(project).or_default().set(pane, width);
        self.save_setting(settings::Change::PaneWidth(project, pane, width));
    }

    fn save_setting(&mut self, change: settings::Change) {
        if self.settings_writer.as_ref().is_some_and(|writer| !writer.set(change)) {
            self.settings_error = true;
        }
    }

    fn set_inspector(&mut self, visible: bool) {
        if self.inspector != visible {
            self.inspector = visible;
            self.save_setting(settings::Change::Inspector(visible));
        }
    }

    fn toggle_inspector(&mut self) {
        self.set_inspector(!self.inspector);
    }

    #[cfg(target_os = "macos")]
    fn toggle_notifications(&mut self) {
        self.notifications = !self.notifications;
        self.save_setting(settings::Change::Notifications(self.notifications));
    }

    fn notify_while_unfocused(&mut self, event: &str, message: &str, transitioned: bool) {
        if !transitioned || !self.notifications || self.window_focused || self.fixture {
            return;
        }
        #[cfg(test)]
        self.test_notifications.push(message.into());
        #[cfg(all(target_os = "macos", not(test)))]
        {
            let id = format!("lofibot-{}-{event}", self.conversation);
            rune_notify::post(&rune_notify::Notification::new(id, "LofiBot").body(message));
        }
        #[cfg(any(not(target_os = "macos"), test))]
        let _ = (event, message);
    }

    fn toggle_audio(&mut self) {
        self.audio = !self.audio;
        self.save_setting(settings::Change::Audio(self.audio));
    }

    fn set_inspector_tab(&mut self, tab: workspace::InspectorTab) {
        if self.inspector_tab != tab {
            self.inspector_tab = tab;
            self.save_setting(settings::Change::Tab(tab));
        }
    }

    fn task_panel_ready(&self) -> bool {
        !self.fixture && !self.busy && !self.checking_model && self.model.is_some()
            && self.approvals.pending.is_none() && self.cancellation.pending.is_none() && self.project_events.is_none()
    }

    fn refresh_tasks(&mut self) {
        if self.task_panel_ready() {
            self.tasks.refresh(self.requests.as_ref());
        }
    }

    fn refresh_visible_tasks(&mut self) {
        if self.inspector && self.inspector_tab == workspace::InspectorTab::Tasks {
            self.refresh_tasks();
        }
    }

    fn open_task_conversation(&mut self, id: &str) {
        if !self.task_panel_ready() {
            return;
        }
        self.update_projects(ProjectOperation::OpenTaskConversation(id.to_owned()));
        self.set_inspector_tab(workspace::InspectorTab::Details);
    }

    fn choose_project(&mut self, tx: &mut Tx) {
        if self.project_events.is_some() {
            return;
        }
        tx.open_folder(rune::FileDialogOptions::default(), |chat: &mut Chat, result, _| {
            match result {
                Ok(Some(directory)) => chat.update_projects(ProjectOperation::Add(directory)),
                Ok(None) => {}
                Err(error) => chat.project_error = Some(error.to_string()),
            }
        });
    }

    fn close(&mut self, _: &mut Tx) {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        self.terminal.shutdown();
        if let Some(drafts) = self.drafts.take()
            && drafts.finish().is_err()
        {
            eprintln!("LofiBot draft flush did not complete before shutdown.");
        }
        self.requests.take();
        self.shutdown.request();
        if let Some(writer) = self.settings_writer.take() && !writer.finish() {
            eprintln!("Could not flush desktop settings before closing.");
        }
    }

    fn poll(&mut self, now: f64, tx: &mut Tx) -> bool {
        let files_changed = self.files.as_mut().is_some_and(file_browser::FileBrowser::poll);
        let git_changed = self.git.as_mut().is_some_and(git_browser::GitBrowser::poll);
        let drafts_changed = self.poll_drafts();
        let mut changed = false;
        if let Some(saved) = self.settings_writer.as_ref().and_then(settings::Writer::result) {
            let was_error = self.settings_error;
            self.settings_error = !saved;
            changed = self.settings_error != was_error;
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        let terminal_changed = terminal_panel::Panel::poll_chat(self);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        let terminal_changed = false;
        if let Some(projects) = self.project_events.as_ref().and_then(|events| {
            match events.try_recv() {
                Ok(result) => Some(result),
                Err(std::sync::mpsc::TryRecvError::Empty) => None,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    Some(Err(std::io::Error::other("Project catalog worker disconnected")))
                }
            }
        }) {
            self.project_events = None;
            let initial_load = self.requests.is_none();
            match projects {
                Ok(update) => {
                    let roots_changed = self.projects.as_ref().map(|catalog| catalog.projects()) != Some(update.catalog.projects());
                    self.projects = Some(update.catalog);
                    let restored = self.startup_project.take().filter(|project| {
                        self.projects.as_ref().is_some_and(|catalog| catalog.projects().iter().any(|entry| entry.id == *project))
                    });
                    let selection = update.selection.or_else(|| restored.map(Some));
                    if roots_changed && self.git.is_some() {
                        self.git = None;
                        self.task_changes = None;
                        self.changes_revision = self.changes_revision.wrapping_add(1);
                        if selection.is_none_or(|selection| selection == self.selected_project) {
                            self.open_project_changes();
                        }
                    }
                    if let Some(selection) = update.selection {
                        self.select_project(selection);
                    } else if restored.is_some() {
                        self.apply_project_selection(restored);
                    }
                    if let Some(id) = update.conversation {
                        self.activate_conversation(id);
                    } else if initial_load && let Some(waker) = self.waker.clone() {
                        self.connect_active_conversation(waker);
                    }
                    if let Some((task, root)) = update.task_changes {
                        self.install_task_changes(task, root);
                    }
                }
                Err(error) => {
                    let message = error.to_string();
                    if initial_load {
                        self.apply(Event::ConnectionError(format!("Could not load project catalog: {message}")));
                    }
                    self.project_error = Some(message);
                }
            }
            changed = true;
        }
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
        self.poll_approvals(now, tx);
        self.poll_replies(now, tx);
        self.timeline.clock = now;
        changed | terminal_changed | files_changed | git_changed | drafts_changed | session_view::poll(self, now, tx)
    }
}

fn terminal_ime(chat: &mut Chat, ime: &rune::Ime, tx: &mut Tx) -> bool {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    { terminal_panel::Panel::ime(chat, ime, tx) }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    { let _ = (chat, ime, tx); false }
}

fn main() {
    App::new(AppSpec {
        min_size: Some((920.0, 460.0)),
        scenes: &[("example", Chat::fixture)],
        setup: Some(|chat, waker| {
            chat.timeline_view.setup(waker.clone(), chat.fixture);
            chat.avatars = Some(workspace::Avatars::load(waker.clone(), chat.fixture));
            if !chat.fixture {
                match bridge::agent_home() {
                    Ok(home) => chat.restore_desktop_profile(
                        home,
                        std::env::var_os("LOFIBOT_DESKTOP_CONVERSATION").is_some(),
                        waker.clone(),
                    ),
                    Err(_) => {
                        chat.settings_error = true;
                        chat.draft_save_failed = true;
                    }
                }
                chat.waker = Some(waker);
                chat.update_projects(ProjectOperation::Load);
            }
        }),
        poll: Some(Chat::poll),
        ..AppSpec::new("LofiBot", (1280.0, 724.0), Chat::default, workspace::view)
    })
    .on_focus(|chat, focused, _| chat.window_focused = focused)
    .on_ime(terminal_ime)
    .settle_ready(std::time::Duration::from_secs(10), |chat| {
        chat.fixture || chat.history.is_some() || chat.connection_error.is_some()
    })
    .on_close(Chat::close)
    .on_quit(Chat::close)
    .run();
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_notifications_only_post_background_transitions_after_opt_in() {
        let mut chat = Chat::default();
        assert!(!chat.notifications);
        chat.turns.push(Turn::default());
        chat.window_focused = false;
        chat.busy = true;
        chat.apply(Event::Reply("private reply".into()));
        assert!(chat.test_notifications.is_empty());

        chat.notifications = true;
        chat.window_focused = true;
        chat.busy = true;
        chat.apply(Event::Reply("another private reply".into()));
        assert!(chat.test_notifications.is_empty());
        chat.window_focused = false;
        chat.busy = true;
        chat.apply(Event::Status("Needs approval".into()));
        chat.apply(Event::Status("Needs approval · repeated poll".into()));
        chat.apply(Event::Reply("private approval reply".into()));
        assert_eq!(chat.test_notifications, ["An Agent task needs approval."]);

        chat.status = "Working…".into();
        chat.busy = true;
        chat.apply(Event::Reply("Message queued. The Agent will work on it when the inbox is available.".into()));
        assert_eq!(chat.test_notifications, ["An Agent task needs approval."]);

        chat.turns.push(Turn::default());
        chat.busy = true;
        chat.apply(Event::Delta("private completion".into()));
        chat.apply(Event::Reply("private completion".into()));
        chat.apply(Event::Reply("repeated reply".into()));
        assert_eq!(chat.test_notifications, ["An Agent task needs approval.", "The Agent reply is ready."]);
    }

    #[cfg(unix)]
    #[test]
    fn the_files_pane_navigates_and_discards_a_preview_from_the_previous_project() {
        use std::path::{Path, PathBuf};
        use std::sync::{Arc, mpsc};
        use std::time::{Duration, SystemTime, UNIX_EPOCH};

        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let temp = Temp(std::env::temp_dir().join(format!("lofibot-files-ui-{}-{nonce}", std::process::id())));
        let first = temp.0.join("first");
        let second = temp.0.join("second");
        std::fs::create_dir_all(first.join("src")).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        std::fs::write(first.join("src/first.txt"), "First project").unwrap();
        std::fs::write(second.join("second.txt"), "第二个项目").unwrap();

        let mut projects = projects::ProjectCatalog::open(temp.0.join("projects.json")).unwrap();
        let first_id = projects.add_project(&first).unwrap().id;
        let second_id = projects.add_project(&second).unwrap().id;
        let (wake, wakes) = mpsc::channel();
        let mut chat = Chat {
            projects: Some(projects),
            inspector_tab: workspace::InspectorTab::Files,
            waker: Some(Arc::new(move || { let _ = wake.send(()); })),
            ..Chat::default()
        };
        let mut tx = Tx::default();
        let wait = |chat: &mut Chat, tx: &mut Tx| {
            wakes.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(chat.poll(0.0, tx));
        };

        chat.select_project(Some(first_id));
        wait(&mut chat, &mut tx);
        let files = chat.files.as_mut().unwrap();
        assert_eq!(files.entries[0].name, "src");
        files.open("src".into());
        wait(&mut chat, &mut tx);
        let files = chat.files.as_mut().unwrap();
        assert_eq!(files.path, Path::new("src"));
        files.preview("src/first.txt".into());
        wakes.recv_timeout(Duration::from_secs(5)).unwrap();

        chat.select_project(Some(second_id));
        assert!(chat.files.as_ref().unwrap().preview.is_none());
        wait(&mut chat, &mut tx);
        let files = chat.files.as_mut().unwrap();
        assert_eq!(files.entries[0].name, "second.txt");
        assert!(files.preview.is_none());
        files.preview("second.txt".into());
        wait(&mut chat, &mut tx);
        assert!(matches!(chat.files.as_ref().unwrap().preview.as_ref(),
            Some((_, Ok(inspection_preview::InspectionPreview::Code(doc)))) if doc.text() == "第二个项目"));
        chat.select_project(None);
        assert!(chat.files.is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn task_changes_use_only_the_bound_local_worker_checkout() {
        use std::os::unix::fs::symlink;
        use std::path::{Path, PathBuf};
        use std::process::Command;
        use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let temp = Temp(std::env::temp_dir().join(format!("lofibot-task-changes-{}-{nonce}", std::process::id())));
        let home = temp.0.canonicalize().unwrap_or_else(|_| temp.0.clone());
        let project = home.join("project");
        let other = home.join("other");
        let worker = home.join("workspaces/worker_ticket_1");
        for root in [&project, &other, &worker] {
            std::fs::create_dir_all(root).unwrap();
            assert!(Command::new("/usr/bin/git").current_dir(root).args(["init", "-q"]).status().unwrap().success());
        }
        std::fs::write(project.join("owner.txt"), "Owner checkout").unwrap();
        std::fs::write(worker.join("agent.txt"), "Worker change").unwrap();
        symlink(&other, home.join("workspaces/worker_ticket_2")).unwrap();
        assert!(task_workspace(&home, "ticket_2").is_none());
        assert!(task_workspace(&home, "../project").is_none());

        let mut catalog = projects::ProjectCatalog::open(home.join("projects.json")).unwrap();
        let project = catalog.add_project(&project).unwrap();
        let other = catalog.add_project(&other).unwrap();
        catalog.assign_conversation("chat", project.id).unwrap();
        let (wake, wakes) = std::sync::mpsc::channel();
        let mut chat = Chat {
            projects: Some(catalog),
            conversation: "chat".into(),
            waker: Some(std::sync::Arc::new(move || { let _ = wake.send(()); })),
            ..Chat::default()
        };
        let run = |chat: &mut Chat, project_root: PathBuf| {
            chat.update_projects(ProjectOperation::OpenTaskChanges {
                task: "ticket_1".into(), conversation: "chat".into(),
                home: Some(home.clone()), project_root,
            });
            while chat.project_events.is_some() {
                wakes.recv_timeout(Duration::from_secs(5)).unwrap();
                chat.poll(0.0, &mut Tx::default());
            }
        };
        run(&mut chat, other.root);
        assert!(chat.git.is_none());
        assert!(chat.task_changes.is_none());

        chat.select_project(Some(project.id));
        chat.open_project_changes();
        let unrelated = home.join("unrelated");
        std::fs::create_dir(&unrelated).unwrap();
        let mut concurrent = projects::ProjectCatalog::open(home.join("projects.json")).unwrap();
        concurrent.add_project(&unrelated).unwrap();
        run(&mut chat, project.root);
        assert_eq!(chat.projects.as_ref().unwrap().projects().len(), 3);
        assert_eq!(chat.task_changes.as_deref(), Some("ticket_1"));
        let git = chat.git.as_mut().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while git.loading() {
            git.poll();
            assert!(Instant::now() < deadline, "Worker changes did not load");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(git.changes.len(), 1);
        assert_eq!(git.changes[0].path, Path::new("agent.txt"));
        chat.select_project_changes();
        assert!(chat.task_changes.is_none());
        assert_ne!(chat.changes_revision, 0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_changes_pane_previews_selected_checkout_and_discards_stale_replies() {
        use crate::git_browser::ChangeView;
        use crate::inspection_preview::InspectionPreview;
        use std::path::PathBuf;
        use std::process::Command;
        use std::sync::{Arc, mpsc};
        use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let temp = Temp(std::env::temp_dir().join(format!("lofibot-git-ui-{}-{nonce}", std::process::id())));
        let first = temp.0.join("first");
        let second = temp.0.join("second");
        for root in [&first, &second] {
            std::fs::create_dir_all(root).unwrap();
            assert!(Command::new("/usr/bin/git").current_dir(root).args(["init", "-q"]).status().unwrap().success());
        }
        std::fs::write(first.join("staged.txt"), "Staged content\n").unwrap();
        assert!(Command::new("/usr/bin/git").current_dir(&first).args(["add", "staged.txt"]).status().unwrap().success());
        std::fs::write(second.join("new.txt"), "Untracked content\n").unwrap();

        let mut catalog = projects::ProjectCatalog::open(temp.0.join("projects.json")).unwrap();
        let first_id = catalog.add_project(&first).unwrap().id;
        let second_id = catalog.add_project(&second).unwrap().id;
        let (wake, wakes) = mpsc::channel();
        let mut chat = Chat {
            projects: Some(catalog),
            inspector_tab: workspace::InspectorTab::Changes,
            waker: Some(Arc::new(move || { let _ = wake.send(()); })),
            ..Chat::default()
        };
        let wait = |chat: &mut Chat| {
            let deadline = Instant::now() + Duration::from_secs(8);
            let mut tx = Tx::default();
            while chat.git.as_ref().unwrap().loading() {
                wakes.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
                chat.poll(0.0, &mut tx);
            }
        };

        chat.select_project(Some(first_id));
        wait(&mut chat);
        let git = chat.git.as_mut().unwrap();
        assert_eq!(git.changes[0].path, PathBuf::from("staged.txt"));
        git.show("staged.txt".into(), ChangeView::Staged);
        wait(&mut chat);
        assert!(matches!(&chat.git.as_ref().unwrap().preview.as_ref().unwrap().contents,
            Ok(InspectionPreview::Diff(doc)) if doc.files()[0].hunks[0].lines[0].text == "Staged content"));

        chat.git.as_mut().unwrap().show("staged.txt".into(), ChangeView::Staged);
        chat.select_project(Some(second_id));
        wait(&mut chat);
        let git = chat.git.as_mut().unwrap();
        assert!(git.preview.is_none());
        assert_eq!(git.changes[0].path, PathBuf::from("new.txt"));
        git.show("new.txt".into(), ChangeView::Untracked);
        wait(&mut chat);
        assert!(matches!(&chat.git.as_ref().unwrap().preview.as_ref().unwrap().contents,
            Ok(InspectionPreview::Code(doc)) if doc.text() == "Untracked content\n"));
        let run_git = |args: &[&str]| Command::new("/usr/bin/git").current_dir(&second)
            .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false"])
            .args(args).output().unwrap();
        let git_ok = |args: &[&str]| assert!(run_git(args).status.success(), "{args:?}");
        let file = second.join("conflict.txt");
        git_ok(&["checkout", "-qb", "fixture-main"]);
        std::fs::write(&file, "Base\n").unwrap();
        git_ok(&["add", "conflict.txt"]);
        git_ok(&["commit", "-qm", "Base"]);
        git_ok(&["checkout", "-qb", "fixture-other"]);
        std::fs::write(&file, "Other\n").unwrap();
        git_ok(&["commit", "-qam", "Other"]);
        git_ok(&["checkout", "-q", "fixture-main"]);
        std::fs::write(&file, "Main\n").unwrap();
        git_ok(&["commit", "-qam", "Main"]);
        assert_eq!(run_git(&["merge", "fixture-other"]).status.code(), Some(1));

        chat.git.as_mut().unwrap().refresh();
        wait(&mut chat);
        let git = chat.git.as_mut().unwrap();
        assert!(git.changes.iter().any(|change| change.conflicted && change.path == PathBuf::from("conflict.txt")));
        git.show("conflict.txt".into(), ChangeView::Conflict);
        wait(&mut chat);
        assert!(matches!(&chat.git.as_ref().unwrap().preview.as_ref().unwrap().contents,
            Ok(InspectionPreview::Code(doc)) if doc.text().contains("<<<<<<<") && doc.text().contains("Other")));
        chat.select_project(None);
        assert!(chat.git.is_none());
    }

    #[test]
    fn keyed_reply_retirement_preserves_the_next_preview_in_one_turn() {
        let mut chat = Chat { busy: true, ..Default::default() };
        chat.turns.push(Turn::default());
        let frame = |id: &str, text: &str| bridge::ReplyPreviewFrame {
            preview_id: id.into(),
            text: text.into(),
        };
        chat.apply(Event::PreviewFrame(frame("first", "Draft one")));
        chat.apply(Event::PreviewFrame(frame("second", "Draft two")));
        chat.apply(Event::ReplyCommit(frame("first", "Final one")));
        chat.apply(Event::PreviewFrame(frame("first", "late")));
        chat.apply(Event::PreviewFrame(frame("first", "")));
        assert_eq!(chat.turns[0].preview, "Draft two");
        chat.apply(Event::PreviewFrame(frame("second", " continued")));
        assert_eq!(chat.turns[0].preview, "Draft two continued");
        chat.apply(Event::ReplyCommit(frame("second", "\n\nFinal two")));
        assert!(chat.turns[0].preview.is_empty());
        assert_eq!(chat.turns[0].reply, "Final one\n\nFinal two");
    }

    #[test]
    fn a_disconnect_preserves_a_committed_reply_and_discards_the_next_preview() {
        let mut chat = Chat { busy: true, ..Default::default() };
        chat.draft = TextEdit::new("Unsent edits");
        chat.turns.push(Turn::default());
        chat.apply(Event::ReplyCommit(bridge::ReplyPreviewFrame {
            preview_id: "first".into(), text: "Saved answer".into(),
        }));
        chat.apply(Event::PreviewFrame(bridge::ReplyPreviewFrame {
            preview_id: "second".into(), text: "Temporary preview".into(),
        }));
        assert_eq!(chat.turns[0].preview, "Temporary preview");

        chat.apply(Event::ConnectionError("Connection lost".into()));
        let turn = &chat.turns[0];
        assert_eq!(turn.reply, "Saved answer");
        assert_eq!(turn.error.as_deref(), Some("Connection lost"));
        assert!(turn.preview.is_empty());
        assert!(turn.active_preview.is_none());
        assert_eq!(chat.draft.text, "Unsent edits");
        assert!(!chat.busy);
    }

    #[test]
    fn a_reply_preview_is_replaced_by_the_committed_reply_and_ends_at_approval() {
        let mut chat = Chat { busy: true, ..Default::default() };
        chat.turns.push(Turn::default());
        chat.apply(Event::Preview("still generating".into()));
        assert_eq!(chat.turns[0].preview, "still generating");
        assert!(chat.turns[0].reply.is_empty());

        chat.apply(Event::Delta("saved reply".into()));
        assert!(chat.turns[0].preview.is_empty());
        assert_eq!(chat.turns[0].reply, "saved reply");

        chat.apply(Event::Preview("delayed socket chunk".into()));
        assert!(chat.turns[0].preview.is_empty());
        chat.turns.push(Turn::default());
        chat.apply(Event::Preview("next turn".into()));
        assert_eq!(chat.turns[1].preview, "next turn");
        chat.apply(Event::Status("Needs approval".into()));
        chat.apply(Event::Preview("late update".into()));
        assert!(chat.turns[1].preview.is_empty());
        chat.apply(Event::Reply("final reply".into()));
        chat.apply(Event::Preview("late update".into()));
        assert!(chat.turns[1].preview.is_empty());
        assert_eq!(chat.turns[1].reply, "final reply");
    }

    #[test]
    fn task_stop_only_applies_the_current_request_receipt() {
        let mut chat = Chat::default();
        chat.busy = true;
        chat.cancellation.supported = true;
        chat.apply(Event::Task("task-one".into()));
        assert!(chat.can_cancel_active_task());
        chat.cancellation.pending = Some("cancel-1".into());
        chat.apply(Event::Cancel(bridge::TaskCancelResponse::Cancelled {
            request_id: "cancel-0".into(), task_id: "task-one".into(),
            state: bridge::TaskCancelState::Stopped,
        }));
        assert!(!chat.cancellation.stopped);
        chat.apply(Event::Cancel(bridge::TaskCancelResponse::Cancelled {
            request_id: "cancel-1".into(), task_id: "task-one".into(),
            state: bridge::TaskCancelState::Stopped,
        }));
        assert!(chat.cancellation.stopped);
        assert_eq!(chat.cancellation.notice.as_deref(), Some("Task stopped."));
        assert!(!chat.can_cancel_active_task());
    }

    #[test]
    fn task_stop_keeps_draft_and_incomplete_reply_in_both_event_orders() {
        for receipt_first in [true, false] {
            let mut chat = Chat::default();
            chat.turns.push(Turn::default());
            chat.busy = true;
            chat.state = workspace::BotState::Working;
            chat.draft = TextEdit::new("Try again later");
            chat.submitted_draft_revision = Some(chat.draft_revision);
            chat.cancellation.pending = Some("cancel-1".into());
            let receipt = Event::Cancel(bridge::TaskCancelResponse::Cancelled {
                request_id: "cancel-1".into(),
                task_id: "task-one".into(),
                state: bridge::TaskCancelState::Stopped,
            });
            let stopped = Event::Stopped("Partial result".into());
            for event in if receipt_first { [receipt, stopped] } else { [stopped, receipt] } {
                chat.apply(event);
            }
            assert_eq!(chat.state, workspace::BotState::Idle);
            assert_eq!(chat.status, "Task stopped");
            assert_eq!(chat.turns[0].reply, "Partial result");
            assert_eq!(chat.draft.text, "Try again later");
            assert_eq!(chat.submitted_draft_revision, None);
            assert!(!chat.busy);
        }
    }

    #[test]
    fn desktop_startup_restores_profile_selection_before_loading_history() {
        use std::{fs, time::{SystemTime, UNIX_EPOCH}};
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("lofibot-startup-settings-{}-{stamp}", std::process::id()));
        struct Temp(std::path::PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
        }
        let temp = Temp(dir);
        let writer = settings::Writer::open(temp.0.clone(), std::sync::Arc::new(|| {})).unwrap();
        assert!(writer.set(settings::Change::Conversation("previous-conversation".into())));
        assert!(writer.set(settings::Change::Project(Some(7))));
        assert!(writer.finish());

        let drafts = drafts::Drafts::open(&temp.0, std::sync::Arc::new(|| {})).unwrap();
        assert!(drafts.save("previous-conversation".into(), drafts::Draft::new("未发送的草稿".into())));
        drafts.finish().unwrap();

        let (wake, events) = std::sync::mpsc::channel();
        let mut reopened = Chat::default();
        reopened.restore_desktop_profile(temp.0.clone(), false, std::sync::Arc::new(move || {
            let _ = wake.send(());
        }));
        events.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert!(reopened.poll_drafts());
        assert_eq!(reopened.draft.text, "未发送的草稿");
        assert!(reopened.settings_writer.take().unwrap().finish());
        assert_eq!(reopened.conversation, "previous-conversation");
        assert_eq!(reopened.timeline.transcript.session, reopened.conversation);
        assert_eq!(reopened.startup_project, Some(7));

        let mut explicit = Chat { conversation: "requested-session".into(), ..Chat::default() };
        explicit.restore_workspace_settings(&temp.0, true);
        assert_eq!(explicit.conversation, "requested-session");
        assert_eq!(explicit.startup_project, None);

        let mut catalog = projects::ProjectCatalog::open(temp.0.join("projects.json")).unwrap();
        let older = catalog.add_project(&temp.0).unwrap().id;
        let newer = older.wrapping_add(1);
        reopened.startup_project = Some(older);
        let writer = settings::Writer::open(temp.0.clone(), std::sync::Arc::new(|| {})).unwrap();
        assert!(writer.set(settings::Change::Project(Some(newer))));
        assert!(writer.finish());

        reopened.settings_writer = Some(settings::Writer::open(
            temp.0.clone(), std::sync::Arc::new(|| {}),
        ).unwrap());
        let (send, receive) = std::sync::mpsc::channel();
        reopened.project_events = Some(receive);
        send.send(Ok(ProjectUpdate { catalog, selection: None, conversation: None, task_changes: None })).unwrap();
        reopened.poll(0.0, &mut Tx::default());
        assert_eq!(reopened.selected_project, Some(older));
        assert!(reopened.settings_writer.take().unwrap().finish());
        assert_eq!(settings::load(&temp.0).project, Some(newer));
    }

    fn hello(capabilities: &[&str]) -> Event {
        serde_json::from_value(serde_json::json!({ "type": "hello", "text": { "version": 1, "capabilities": capabilities } })).unwrap()
    }
    fn late_reply(id: &str, text: &str) -> bridge::ContinuationReply {
        bridge::ContinuationReply { id: id.into(), text: text.into(), created_at: "2026-12-10T00:00:00Z".into() }
    }
    fn timeline_ids(chat: &Chat) -> Vec<String> {
        chat.timeline.transcript.messages.iter().filter_map(|message| match message {
            opencode_kit::model::Message::User { id, .. } => Some(id.clone()),
            opencode_kit::model::Message::Assistant(assistant) => Some(assistant.id.clone()),
            _ => None,
        }).collect()
    }
    const ASYNC_CAPABILITIES: &[&str] = &["chat", "history", "catalog", "chat.async", "replies.poll"];

    #[test]
    fn a_late_result_is_polled_for_shown_after_its_turn_and_polling_stops_when_nothing_is_running() {
        let (requests, incoming) = std::sync::mpsc::channel();
        let mut chat = Chat { requests: Some(requests), ..Default::default() };
        chat.apply(hello(ASYNC_CAPABILITIES));
        chat.apply(Event::Model("m".into())); // a fresh connection asks once, for results that arrived while closed
        assert_eq!(chat.reply_poll_step(0.0), Some(1.0));
        assert_eq!(chat.reply_poll_step(0.9), Some(1.0));
        assert!(incoming.try_recv().is_err());
        assert_eq!(chat.reply_poll_step(1.0), None);
        let Request::Replies(RepliesRequest::Poll { request_id }) = incoming.try_recv().unwrap() else { panic!("expected a replies poll") };
        assert_eq!(request_id, "replies-1");
        // One poll at a time: nothing more is sent while it is outstanding.
        assert_eq!(chat.reply_poll_step(1.5), None);
        assert!(incoming.try_recv().is_err());

        chat.turns.push(Turn { prompt: "Write the report".into(), reply: "On it.".into(), ..Turn::default() });
        chat.apply(Event::Replies(RepliesResponse::Snapshot { request_id, replies: vec![late_reply("reply_9", "Final report")], open: 1 }));
        assert_eq!(timeline_ids(&chat), ["prompt-0", "response-0", "saved-reply_9"]);
        assert!(chat.reply_poll.wanted, "a task is still running, so keep asking");
        // Something arrived, so the next check is soon again; the last one finds nothing running and ends polling.
        assert_eq!(chat.reply_poll_step(3.0), Some(4.0));
        assert_eq!(chat.reply_poll_step(4.0), None);
        let Request::Replies(RepliesRequest::Poll { request_id }) = incoming.try_recv().unwrap() else { panic!("expected a second poll") };
        assert_eq!(request_id, "replies-2");
        chat.apply(Event::Replies(RepliesResponse::Snapshot { request_id, replies: vec![], open: 0 }));
        assert!(!chat.reply_poll.wanted);
        assert_eq!(chat.reply_poll_step(60.0), None);
        assert!(incoming.try_recv().is_err());
    }

    #[test]
    fn polling_backs_off_while_a_task_runs_without_producing_anything() {
        let (requests, incoming) = std::sync::mpsc::channel();
        let mut chat = Chat { requests: Some(requests), ..Default::default() };
        chat.apply(hello(ASYNC_CAPABILITIES));
        chat.apply(Event::Model("m".into()));
        let mut now = 0.0;
        let mut gaps = Vec::new();
        for round in 1..=7 {
            let due = chat.reply_poll_step(now).expect("a poll is pending");
            gaps.push(due - now);
            now = due;
            assert_eq!(chat.reply_poll_step(now), None);
            let Request::Replies(RepliesRequest::Poll { request_id }) = incoming.try_recv().unwrap() else { panic!("poll {round}") };
            chat.apply(Event::Replies(RepliesResponse::Snapshot { request_id, replies: vec![], open: 1 }));
        }
        assert_eq!(gaps, [1.0, 2.0, 3.0, 5.0, 10.0, 15.0, 15.0]);
    }

    #[test]
    fn a_bridge_that_did_not_advertise_async_replies_is_never_polled() {
        let (requests, incoming) = std::sync::mpsc::channel();
        let mut chat = Chat { requests: Some(requests), ..Default::default() };
        chat.apply(hello(&["chat", "history", "catalog", "chat.async"])); // one of the two is not enough
        chat.apply(Event::Model("m".into()));
        chat.turns.push(Turn::default());
        chat.busy = true;
        chat.apply(Event::Reply("Done".into()));
        assert_eq!(chat.reply_poll_step(100.0), None);
        assert!(incoming.try_recv().is_err());
    }

    #[test]
    fn a_finished_turn_asks_for_results_and_a_turn_in_progress_never_overlaps_a_poll() {
        let (requests, incoming) = std::sync::mpsc::channel();
        let mut chat = Chat { requests: Some(requests), ..Default::default() };
        chat.apply(hello(ASYNC_CAPABILITIES));
        chat.apply(Event::Model("m".into()));
        chat.reply_poll.wanted = false; // pretend the connect-time check already found nothing
        chat.turns.push(Turn::default());
        chat.busy = true;
        assert_eq!(chat.reply_poll_step(10.0), None, "no poll while a turn is running");
        chat.apply(Event::Reply("On it.".into()));
        assert!(chat.reply_poll.wanted, "the answer may have started a background task");
        assert_eq!(chat.reply_poll_step(10.0), Some(11.0));
        chat.busy = true; // the owner sends another message before the due time
        assert_eq!(chat.reply_poll_step(13.0), None);
        assert!(incoming.try_recv().is_err());
    }

    #[test]
    fn a_response_to_someone_elses_poll_is_ignored_and_a_failed_poll_stops_polling_and_says_so() {
        let (requests, incoming) = std::sync::mpsc::channel();
        let mut chat = Chat { requests: Some(requests), ..Default::default() };
        chat.apply(hello(ASYNC_CAPABILITIES));
        chat.apply(Event::Model("m".into()));
        assert_eq!(chat.reply_poll_step(0.0), Some(1.0));
        assert_eq!(chat.reply_poll_step(1.0), None);
        let Request::Replies(RepliesRequest::Poll { request_id }) = incoming.try_recv().unwrap() else { panic!("expected a poll") };
        chat.apply(Event::Replies(RepliesResponse::Snapshot { request_id: "replies-99".into(), replies: vec![late_reply("x", "stray")], open: 0 }));
        assert!(timeline_ids(&chat).is_empty(), "a foreign response must not add anything");
        assert!(chat.reply_poll.request.is_some() && chat.reply_poll.wanted);
        chat.apply(Event::Replies(RepliesResponse::Error { request_id, message: "Could not load new replies.".into() }));
        assert!(!chat.reply_poll.wanted && chat.reply_poll.request.is_none());
        assert_eq!(chat.status, "Could not load new replies.");
        assert_eq!(chat.reply_poll_step(500.0), None);
    }

    #[test]
    fn history_pages_prepend_unique_entries_and_ignore_other_receipts() {
        let (requests, incoming) = std::sync::mpsc::channel();
        let mut chat = Chat { requests: Some(requests), ..Default::default() };
        chat.history_pager.supported = true;
        let entry = |id: &str| HistoryEntry { id: id.into(), role: bridge::HistoryRole::User, request_id: None, preview_id: None, text: id.into() };
        let latest = (0..INITIAL_HISTORY_LIMIT).map(|index| entry(&format!("new-{index}"))).collect();
        chat.apply(Event::History(latest));
        chat.load_older_history();
        assert!(matches!(incoming.try_recv().unwrap(), Request::History(bridge::HistoryRequest::Page {
            before, request_id,
        }) if before == "new-0" && request_id == "history-1"));
        chat.apply(Event::HistoryPage(bridge::HistoryResponse::Page {
            request_id: "older-request".into(), entries: vec![entry("foreign")],
            has_more: true, before: Some("foreign".into()),
        }));
        assert_eq!(chat.history.as_ref().unwrap().len(), INITIAL_HISTORY_LIMIT);
        chat.apply(Event::HistoryPage(bridge::HistoryResponse::Page {
            request_id: "history-1".into(), entries: vec![entry("old"), entry("new-0")],
            has_more: false, before: None,
        }));
        let history = chat.history.as_ref().unwrap();
        assert_eq!(history.len(), INITIAL_HISTORY_LIMIT + 1);
        assert_eq!(history[0].id, "old");
        assert_eq!(history[1].id, "new-0");
        assert!(!chat.can_load_older_history());
    }

    #[test]
    fn preserves_the_composer_on_rejection_and_does_not_clear_new_edits() {
        let (requests, incoming) = std::sync::mpsc::channel();
        let mut chat = Chat::default();
        chat.checking_model = false;
        chat.requests = Some(requests);
        chat.approvals.unavailable = true;
        chat.draft = TextEdit::new("  Same draft  ");
        chat.send();
        assert!(matches!(incoming.try_recv(), Ok(Request::Chat { text: prompt, .. }) if prompt == "Same draft"));
        chat.apply(Event::Error("Rejected".into()));
        assert_eq!(chat.draft.text, "  Same draft  ");

        chat.send();
        assert!(matches!(incoming.try_recv(), Ok(Request::Chat { .. })));
        chat.draft = TextEdit::new("Changed while waiting");
        chat.save_draft();
        chat.apply(Event::Reply("Accepted".into()));
        assert_eq!(chat.draft.text, "Changed while waiting");

        chat.send();
        assert!(matches!(incoming.try_recv(), Ok(Request::Chat { .. })));
        chat.apply(Event::Reply("Accepted".into()));
        assert!(chat.draft.text.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn an_unconfirmed_approval_keeps_its_source_conversation_open() {
        let mut chat = Chat::default();
        chat.waker = Some(std::sync::Arc::new(|| {}));
        chat.approvals.pending = Some("approval1".into());
        let original = chat.conversation.clone();
        chat.open_conversation("another".into());
        assert_eq!(chat.conversation, original);
        assert_eq!(chat.approvals.pending.as_deref(), Some("approval1"));
    }

    #[test]
    fn two_windows_can_create_independent_conversations_in_one_project() {
        use std::{fs, time::Duration};
        let dir = std::env::temp_dir().join(format!("lofibot-conversation-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        struct Temp(std::path::PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
        }
        let temp = Temp(dir);
        let path = temp.0.join("projects.json");
        let mut catalog = projects::ProjectCatalog::open(path.clone()).unwrap();
        let project = catalog.add_project(&temp.0).unwrap();
        let window = || Chat {
            projects: Some(projects::ProjectCatalog::open(path.clone()).unwrap()),
            waker: Some(std::sync::Arc::new(|| {})),
            selected_project: Some(project.id),
            ..Default::default()
        };
        let mut first = window();
        let mut second = window();
        first.new_conversation();
        second.new_conversation();
        let id = |chat: &mut Chat| chat.project_events.take().unwrap().recv_timeout(Duration::from_secs(5))
            .unwrap().unwrap().conversation.unwrap();
        let first = id(&mut first);
        let second = id(&mut second);
        assert_ne!(first, second);
        let catalog = projects::ProjectCatalog::open(path).unwrap();
        assert_eq!(catalog.project_for(&first), Some(&project));
        assert_eq!(catalog.project_for(&second), Some(&project));
    }

    #[test]
    fn opening_a_conversation_reloads_a_binding_created_by_another_window() {
        use std::{fs, time::{Duration, SystemTime, UNIX_EPOCH}};
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("lofibot-project-switch-{}-{stamp}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        struct Temp(std::path::PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
        }
        let temp = Temp(dir);
        let path = temp.0.join("projects.json");
        let first = projects::ProjectCatalog::open(path.clone()).unwrap();
        let mut second = projects::ProjectCatalog::open(path).unwrap();
        let project = second.add_project(&temp.0).unwrap();
        second.assign_conversation("other-window", project.id).unwrap();
        assert!(first.project_for("other-window").is_none());

        let mut chat = Chat { projects: Some(first), waker: Some(std::sync::Arc::new(|| {})), ..Default::default() };
        chat.open_conversation("other-window".into());
        let update = chat.project_events.take().unwrap().recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        assert_eq!(update.conversation.as_deref(), Some("other-window"));
        assert_eq!(update.catalog.project_for("other-window"), Some(&project));

        chat.checking_model = false;
        chat.model = Some("Offline fixture".into());
        chat.open_task_conversation("other-window");
        let update = chat.project_events.take().unwrap().recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        assert_eq!(update.conversation.as_deref(), Some("other-window"));
        assert_eq!(update.selection, Some(Some(project.id)));

        chat.open_task_conversation("unassigned");
        let update = chat.project_events.take().unwrap().recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        assert_eq!(update.conversation.as_deref(), Some("unassigned"));
        assert_eq!(update.selection, Some(None));
    }

    #[test]
    fn a_project_filter_does_not_send_to_an_unassigned_conversation() {
        let mut chat = Chat::default();
        chat.fixture();
        chat.selected_project = Some(1);
        let before = chat.turns.len();
        chat.send();
        assert_eq!(chat.turns.len(), before);
        assert!(!chat.draft.text.is_empty());
    }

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
    fn continuation_poll_allows_chat_and_stops_on_terminal_snapshot() {
        let (send, receive) = std::sync::mpsc::channel();
        let mut chat = Chat::default();
        chat.requests = Some(send);
        chat.apply(Event::Model("Example model".into()));
        receive.try_recv().unwrap();
        let continuation = |state| ApprovalContinuation {
            task_id: "test-task".into(),
            approval_id: "test-approval".into(),
            decision: bridge::ContinuationDecision::Approved,
            state,
            replies: vec![],
        };
        chat.apply(Event::Approval(ApprovalResponse::Snapshot {
            request_id: "1".into(),
            approvals: vec![],
            continuations: vec![continuation(bridge::ContinuationState::Queued)],
        }));
        let tx = &mut Tx::default();
        chat.poll(0.0, tx);
        assert!(receive.try_recv().is_err());
        chat.poll(1.0, tx);
        assert!(matches!(
            receive.try_recv().unwrap(),
            Request::Approval(ApprovalRequest::List { request_id }) if request_id == "2"
        ));
        chat.draft = TextEdit::new("Start another request");
        chat.send();
        assert!(matches!(receive.try_recv().unwrap(), Request::Chat { .. }));
        assert!(chat.busy);
        chat.apply(Event::Approval(ApprovalResponse::Snapshot {
            request_id: "2".into(),
            approvals: vec![],
            continuations: vec![continuation(bridge::ContinuationState::Completed)],
        }));
        assert_eq!(chat.state, workspace::BotState::Working);
        chat.apply(Event::Reply("New response".into()));
        assert!(matches!(receive.try_recv().unwrap(), Request::Approval(_)));
        chat.apply(Event::Approval(ApprovalResponse::Snapshot {
            request_id: "3".into(),
            approvals: vec![],
            continuations: vec![continuation(bridge::ContinuationState::Completed)],
        }));
        chat.poll(5.0, tx);
        chat.poll(6.0, tx);
        assert!(receive.try_recv().is_err());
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
            continuations: vec![],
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
        let (_project_sender, project_events) = std::sync::mpsc::channel();
        chat.project_events = Some(project_events);
        chat.refresh_approvals();
        chat.decide_approval("task", "approval", "action", Decision::Approved);
        assert!(receive.try_recv().is_err());
        assert!(chat.approvals.pending.is_none());
        chat.project_events = None;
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
            continuations: vec![],
            resume_failed: false,
        }));
        assert_eq!(chat.approvals.entries.len(), 1);
        assert_eq!(chat.approvals.pending.as_deref(), Some("2"));

        chat.apply(Event::Approval(ApprovalResponse::Decided {
            request_id: "2".into(),
            approvals: vec![],
            continuations: vec![],
            resume_failed: true,
        }));
        assert!(chat.approvals.entries.is_empty());
        assert!(chat.approvals.pending.is_none());
        assert_eq!(chat.approvals.notice.as_deref(), Some("Decision saved. The Agent could not resume the task."));
    }

    #[test]
    fn reconnect_restores_saved_history_before_sending_without_replaying_the_draft() {
        let (sender, receiver) = std::sync::mpsc::channel();
        let entry = |id: &str, role, text: &str| HistoryEntry { id: id.into(), role, request_id: None, preview_id: None, text: text.into() };
        use bridge::HistoryRole::{Assistant, User};

        let mut chat = Chat {
            history: Some(vec![entry("older", Assistant, "Already visible")]),
            checking_model: false,
            model: Some("Before".into()),
            draft: TextEdit::new("Interrupted prompt"),
            requests: Some(sender),
            ..Chat::default()
        };
        chat.send();
        let Request::Chat { text, request_id } = receiver.try_recv().unwrap() else {
            panic!("expected a chat request");
        };
        assert_eq!(text, "Interrupted prompt");
        chat.apply(Event::ReplyCommit(bridge::ReplyPreviewFrame {
            preview_id: "saved-reply-frame".into(),
            text: "Result saved before bridge exit".into(),
        }));
        chat.apply(Event::ConnectionError("Bridge exited".into()));
        assert!(chat.requires_resend_confirmation());
        assert_eq!(chat.draft.text, "Interrupted prompt");
        chat.send();
        assert!(receiver.try_recv().is_err());

        // Reconnect replaces the transport while retaining this conversation's state.
        chat.reconnecting = true;
        chat.checking_model = true;
        chat.apply(Event::History(vec![
            entry("older", Assistant, "Already visible"),
            HistoryEntry {
                request_id: Some(uuid::Uuid::new_v4().to_string()),
                ..entry("other-window", User, "Interrupted prompt")
            },
            HistoryEntry {
                request_id: Some(request_id.to_string()),
                ..entry("user", User, "Interrupted prompt")
            },
            entry("interleaved", User, "New message from another window"),
            HistoryEntry {
                preview_id: Some("saved-reply-frame".into()),
                ..entry("assistant", Assistant, "Result saved before bridge exit")
            },
        ]));
        assert!(!chat.can_send());
        assert!(chat.turns.is_empty());
        assert_eq!(chat.history.as_ref().unwrap().len(), 5);

        chat.approvals.unavailable = true;
        chat.apply(Event::Model("After".into()));
        assert_eq!(chat.draft.text, "");
        assert!(!chat.requires_resend_confirmation());
        assert!(receiver.try_recv().is_err());
        chat.draft = TextEdit::new("Next prompt");
        chat.save_draft();
        chat.send();
        assert!(matches!(receiver.try_recv(), Ok(Request::Chat { text: prompt, .. }) if prompt == "Next prompt"));
    }

    #[test]
    fn reconnect_never_treats_another_windows_identical_message_as_a_receipt() {
        let (sender, receiver) = std::sync::mpsc::channel();
        let mut chat = Chat {
            checking_model: false,
            retry_supported: true,
            draft: TextEdit::new("Repeated prompt"),
            requests: Some(sender),
            ..Chat::default()
        };
        chat.send();
        let Request::Chat { request_id, .. } = receiver.try_recv().unwrap() else {
            panic!("expected a chat request");
        };
        chat.apply(Event::Delta("Visible committed response".into()));
        chat.apply(Event::ConnectionError("Bridge exited".into()));
        let original_conversation = chat.conversation.clone();
        chat.conversation = "another-conversation".into();
        assert!(!chat.requires_resend_confirmation());
        chat.conversation = original_conversation;
        assert!(chat.requires_resend_confirmation());
        chat.reconnecting = true;
        chat.apply(Event::History(vec![HistoryEntry {
            id: "other-window-request".into(),
            role: bridge::HistoryRole::User,
            request_id: Some(uuid::Uuid::new_v4().to_string()),
            preview_id: None,
            text: "Repeated prompt".into(),
        }]));
        assert_eq!(chat.turns[0].reply, "Visible committed response");
        chat.approvals.unavailable = true;
        chat.retry_supported = true;
        chat.apply(Event::Model("After".into()));
        assert!(chat.requires_resend_confirmation());
        chat.send();
        assert!(receiver.try_recv().is_err());
        chat.submit_draft();
        let Request::Chat { text, request_id: new_id } = receiver.try_recv().unwrap() else {
            panic!("expected an explicitly resubmitted message");
        };
        assert_eq!(text, "Repeated prompt");
        assert_eq!(request_id, new_id);
        assert_eq!(chat.turns.len(), 1);
        chat.apply(Event::Receipt(bridge::ChatReceipt {
            state: bridge::ChatReceiptState::Queued,
            history: vec![],
        }));
        assert!(!chat.busy);
        assert!(chat.draft.text.is_empty());
        assert!(!chat.requires_resend_confirmation());
        assert_eq!(chat.turns.len(), 1);
        assert_eq!(chat.turns[0].reply, "Visible committed response");
        assert_eq!(chat.status, "This message was already queued or running.");
    }

    #[test]
    fn retrying_after_either_side_uses_a_legacy_bridge_requires_a_fresh_edit() {
        for (original, recovered) in [(false, true), (true, false), (false, false)] {
            let (sender, receiver) = std::sync::mpsc::channel();
            let mut chat = Chat {
                checking_model: false,
                retry_supported: original,
                draft: TextEdit::new("Interrupted prompt"),
                requests: Some(sender),
                ..Chat::default()
            };
            chat.send();
            assert!(matches!(receiver.try_recv(), Ok(Request::Chat { .. })));
            chat.apply(Event::ConnectionError("Bridge exited".into()));
            chat.approvals.unavailable = true;
            chat.retry_supported = recovered;
            chat.apply(Event::Model("Ready".into()));
            assert!(chat.requires_resend_confirmation());
            assert!(!chat.can_send());
            chat.submit_draft();
            assert!(receiver.try_recv().is_err());
            chat.draft = TextEdit::new("Edited prompt");
            chat.send();
            assert!(matches!(receiver.try_recv(), Ok(Request::Chat { text, .. }) if text == "Edited prompt"));
        }
    }

    #[test]
    fn a_failed_receipt_requires_editing_the_draft_before_a_new_delivery() {
        let (sender, receiver) = std::sync::mpsc::channel();
        let mut chat = Chat {
            checking_model: false,
            retry_supported: true,
            draft: TextEdit::new("Earlier request"),
            requests: Some(sender),
            ..Chat::default()
        };
        chat.approvals.unavailable = true;
        chat.send();
        assert!(matches!(receiver.try_recv(), Ok(Request::Chat { .. })));
        chat.apply(Event::Receipt(bridge::ChatReceipt {
            state: bridge::ChatReceiptState::Failed,
            history: vec![],
        }));
        assert!(chat.requires_resend_confirmation());
        assert!(!chat.can_send());
        chat.submit_draft();
        assert!(receiver.try_recv().is_err());
        chat.draft = TextEdit::new("Updated request");
        chat.send();
        assert!(matches!(receiver.try_recv(), Ok(Request::Chat { text, .. }) if text == "Updated request"));
    }

    #[test]
    fn older_page_receipt_clears_the_unchanged_interrupted_draft() {
        let id = uuid::Uuid::new_v4();
        let mut chat = Chat {
            draft: TextEdit::new("Interrupted prompt"),
            history: Some(vec![]),
            ..Chat::default()
        };
        chat.interrupted_sends.insert(chat.conversation.clone(), InterruptedSend {
            request_id: id,
            prompt: "Interrupted prompt".into(),
            draft_revision: chat.draft_revision,
            draft_generation: None,
            accepted: false,
            retry_supported: true,
            failed: false,
        });
        chat.history_pager.pending = Some("page".into());
        chat.apply(Event::HistoryPage(bridge::HistoryResponse::Page {
            request_id: "page".into(), has_more: false, before: None,
            entries: vec![HistoryEntry {
                id: "durable".into(),
                request_id: Some(id.to_string()),
                preview_id: None,
                role: bridge::HistoryRole::User,
                text: "Interrupted prompt".into(),
            }],
        }));
        assert!(chat.draft.text.is_empty());
        assert!(chat.interrupted_send().is_none());
    }

    #[test]
    fn reconnect_history_fills_a_gap_between_preserved_and_new_pages() {
        use bridge::HistoryRole::User;
        let entry = |id: String| HistoryEntry { text: id.clone(), id, role: User, request_id: None, preview_id: None };
        let mut chat = Chat {
            history: Some(vec![entry("old".into())]),
            ..Chat::default()
        };
        chat.restore_reconnected_history((0..INITIAL_HISTORY_LIMIT).map(|i| entry(format!("new-{i}"))).collect());
        assert_eq!(chat.history_pager.before.as_deref(), Some("new-0"));
        chat.history_pager.pending = Some("page".into());
        chat.apply_history_page(bridge::HistoryResponse::Page {
            request_id: "page".into(), entries: vec![entry("old".into()), entry("gap".into())],
            has_more: false, before: None,
        });
        let history = chat.history.as_ref().unwrap();
        assert_eq!(history.iter().take(3).map(|entry| entry.id.as_str()).collect::<Vec<_>>(),
            ["old", "gap", "new-0"]);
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
