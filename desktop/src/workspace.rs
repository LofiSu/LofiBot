use super::{Chat, bridge::{ContinuationDecision, ContinuationState, Decision}};
use crate::git_browser::ChangeView;
use crate::inspection_preview::{self, InspectionPreview};
use crate::project_files::{EntryKind, Preview};
use rune::tok::{self, Theme, type_};
use rune::{Color, Cx, El, Image, ImageCache, ImageFilter, ScrollSpec, SurfaceFit, Waker, col, el, row, text, text_input};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BotState {
    Idle,
    Working,
    Waiting,
    Done,
}

impl BotState {
    const ALL: [Self; 4] = [Self::Idle, Self::Working, Self::Waiting, Self::Done];

    fn index(self) -> usize {
        match self {
            Self::Idle => 0,
            Self::Working => 1,
            Self::Waiting => 2,
            Self::Done => 3,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Idle => "后藤一里",
            Self::Working => "伊地知虹夏",
            Self::Waiting => "山田凉",
            Self::Done => "喜多郁代",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Idle => "Idle",
            Self::Working => "Working",
            Self::Waiting => "Needs approval",
            Self::Done => "Completed",
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum InspectorTab {
    #[default]
    Details,
    Activity,
    Files,
    Changes,
    Tasks,
    Settings,
}

pub(crate) struct Avatars {
    cache: ImageCache,
    pub(crate) github: Option<Image>,
    bot: Image,
    states: [Image; 4],
}

impl Avatars {
    pub(crate) fn load(waker: Waker, fixture: bool) -> Self {
        let cache = ImageCache::new(waker);
        let bot = cache.load(&include_bytes!("../assets/lofibot.png")[..]);
        let states = [
            &include_bytes!("../assets/hitori.png")[..],
            &include_bytes!("../assets/nijika.png")[..],
            &include_bytes!("../assets/ryo.png")[..],
            &include_bytes!("../assets/ikuyo.png")[..],
        ]
        .map(|bytes| cache.load(bytes));
        if fixture {
            for image in std::iter::once(&bot).chain(&states) {
                let _ = image.wait();
            }
        }
        Self { cache, bot, states, github: None }
    }

    pub(crate) fn load_github(&mut self, avatar: image::RgbaImage) {
        let (width, height) = avatar.dimensions();
        self.github = Some(self.cache.rgba(width, height, avatar.into_raw()));
    }
}

fn tone(hex: &str) -> Color {
    rune::color::hex(hex).expect("desktop palette has valid RGB values")
}

fn avatar(image: Option<&Image>, label: &str, size: f32) -> El {
    let frame = el()
        .w(size)
        .h(size)
        .radius(size * 0.22)
        .clip_rounded(size * 0.22)
        .fill(tone("#272735"))
        .role("img")
        .label(label);
    match image {
        Some(image) => frame.pixels_fit(image.pixels(), SurfaceFit::Fit).image_filter(ImageFilter::Nearest),
        None => frame,
    }
}

fn main_avatar(chat: &Chat, size: f32) -> El {
    avatar(chat.avatars.as_ref().map(|images| &images.bot), "LofiBot", size)
}

fn state_avatar(chat: &Chat, state: BotState, size: f32) -> El {
    avatar(chat.avatars.as_ref().map(|images| &images.states[state.index()]), state.name(), size)
}

fn control(
    key: impl Into<String>,
    title: &'static str,
    theme: Theme,
    active: bool,
    action: impl Fn(&mut Chat) + 'static,
) -> El {
    el().key(key)
        .role("button")
        .label(title)
        .focusable(true)
        .h(38.0)
        .px(12.0)
        .center()
        .radius(18.0)
        .fill(if active { tone("#2c51bd") } else { tone("#202020") })
        .hover(tone("#343434"))
        .child(text(title).font(type_::LABEL).color(theme.text))
        .on_press(action)
}

fn github_settings(chat: &Chat, theme: Theme) -> El {
    let mut panel = col().key("github-account").w_full().gap(8.0)
        .child(text("GitHub account").font(type_::LABEL).color(theme.text));
    if let Some(login) = &chat.github.login {
        let image = chat.avatars.as_ref().and_then(|avatars| avatars.github.as_ref())
            .filter(|image| image.is_ready() && image.error().is_none());
        let badge = match image {
            Some(image) => avatar(Some(image), "GitHub profile photo", 32.0),
            None => el().w(32.0).h(32.0).radius(8.0).center()
                .fill(tone("#272735"))
                .child(text(login.chars().take(1).collect::<String>().to_uppercase())
                    .font(type_::LABEL).color(theme.text)),
        };
        return panel
            .child(row().gap(8.0).child(badge).child(text(format!("@{login}"))
                .font(type_::LABEL).color(theme.text)))
            .child(control("github-logout", "Sign out of GitHub", theme, false, Chat::reset_github_login));
    }
    if let Some(code) = &chat.github.code {
        panel = panel
            .child(text("Enter this code in your browser.").font(type_::LABEL).color(theme.text_secondary).w_full())
            .child(text(code.clone()).font(type_::LABEL).color(theme.text))
            .child(el().key("github-open-browser").role("button").label("Open GitHub in browser")
                .focusable(true).h(38.0).px(12.0).center().radius(18.0)
                .fill(tone("#2c51bd")).hover(tone("#343434"))
                .child(text("Open GitHub in browser").font(type_::LABEL).color(theme.text))
                .on_press_tx(Chat::open_github_login))
            .child(text(crate::github_account::VERIFICATION_URL)
                .font(type_::LABEL).color(theme.text_secondary).w_full());
    } else if chat.github.pending() {
        panel = panel.child(text("Requesting a GitHub code…")
            .font(type_::LABEL).color(theme.text_secondary));
    }
    if chat.github.pending() {
        return panel.child(control("github-cancel", "Cancel sign-in", theme, false, Chat::reset_github_login));
    }
    if let Some(notice) = chat.github.notice {
        panel = panel.child(text(notice).font(type_::LABEL).color(theme.text_secondary).w_full());
    }
    if chat.github.configured() {
        panel.child(control("github-login", "Sign in with GitHub", theme, true, Chat::start_github_login))
    } else {
        panel.child(text("GitHub sign-in requires a configured OAuth app.")
            .font(type_::LABEL).color(theme.text_secondary).w_full())
    }
}

fn sidebar(chat: &Chat, theme: Theme) -> El {
    let mut roster = col().w_full().gap(6.0);
    if !chat.fixture {
        roster = roster.child(text("Projects").font(type_::LABEL).color(theme.text_secondary));
        roster = roster.child(el().key("open-project").role("button").label("Open folder")
            .focusable(true).padding(9.0).radius(8.0).fill(tone("#202020"))
            .child(text("Open folder").font(type_::LABEL).color(theme.text))
            .on_press_tx(Chat::choose_project));
        roster = roster.child(control("project-all", "All conversations", theme,
            chat.selected_project.is_none(), |chat| chat.select_project(None)));
        for project in chat.projects.iter().flat_map(|catalog| catalog.projects()) {
            let id = project.id;
            let name = project.root.file_name().unwrap_or(project.root.as_os_str()).to_string_lossy().into_owned();
            roster = roster.child(el().key(format!("project-{id}")).role("button").label(name.clone())
                .focusable(true).padding(9.0).radius(8.0)
                .fill(tone(if chat.selected_project == Some(id) { "#2c51bd" } else { "#202020" }))
                .child(text(name).font(type_::LABEL).color(theme.text))
                .on_press(move |chat: &mut Chat| chat.select_project(Some(id))));
        }
        if let Some(error) = &chat.project_error {
            roster = roster.child(text(error.clone()).font(type_::LABEL).color(theme.text_secondary));
        }
    }
    roster = roster.child(text("Conversations").font(type_::LABEL).color(theme.text_secondary));
    for session in &chat.conversations {
        let project = chat.projects.as_ref().and_then(|catalog| catalog.project_for(&session.id));
        if chat.selected_project.is_some() && project.map(|project| project.id) != chat.selected_project {
            continue;
        }
        let id = session.id.clone();
        let active = id == chat.conversation;
        roster = roster.child(el().key(format!("conversation-{id}"))
            .w_full().padding(9.0).radius(8.0)
            .fill(if active { tone("#242424") } else { tone("#111111") })
            .focusable(!chat.busy).role("button").label(session.title.clone())
            .child(text(session.title.clone()).font(type_::LABEL).color(theme.text).w_full())
            .on_press(move |chat: &mut Chat| chat.open_conversation(id.clone())));
    }
    if !chat.fixture && !chat.busy {
        roster = roster.child(control("new-conversation", "New conversation", theme, false, Chat::new_conversation));
    }
    roster = roster.child(text("Bot states").font(type_::LABEL).color(theme.text_secondary));

    for state in BotState::ALL {
        roster = roster.child(
            row().key(format!("status-{}", state.index()))
                .w_full()
                .center_y()
                .gap(10.0)
                .padding(9.0)
                .radius(9.0)
                .fill(if state == chat.state { tone("#242424") } else { tone("#121212") })
                .child(state_avatar(chat, state, 32.0))
                .child(col().gap(2.0)
                    .child(text(state.name()).font(type_::BODY).color(theme.text))
                    .child(text(state.label()).font(type_::LABEL).color(theme.text_secondary))),
        );
    }
    col().key("desktop-sidebar")
        .w(chat.pane_width(crate::settings::Pane::Sidebar))
        .h_full()
        .padding(14.0)
        .gap(14.0)
        .fill(tone("#111111"))
        .child(col().w_full().center_y().gap(8.0).py(18.0)
            .child(main_avatar(chat, 56.0))
            .child(text("LofiBot").font(type_::BODY).color(theme.text)))
        .child(roster.grow(1.0).min_h(0.0).scroll(ScrollSpec::default()))
        .child(control("sidebar-inspector", "Workspace details", theme, false, Chat::toggle_inspector))
}

fn conversation(chat: &Chat, theme: Theme) -> El {
    let waiting = chat.busy || chat.approvals.pending.is_some();
    let transcript = session_view::read_only(
        chat,
        session_view::palette::pal(true),
        &chat.timeline.transcript.session,
        Some(&chat.timeline.transcript),
    );

    let viewing_active_project = chat.selected_project_contains_active_conversation();
    let status = if chat.reconnecting && viewing_active_project {
        chat.status.clone()
    } else if viewing_active_project {
        chat.connection_error.as_ref().unwrap_or(&chat.status).clone()
    } else {
        "Select a conversation in this project or start a new one.".into()
    };
    let input = text_input(&chat.draft, type_::BODY)
        .key("composer")
        .label("Message")
        .placeholder("Message LofiBot", theme.text_secondary)
        .color(theme.text)
        .grow(1.0).shrink().min_w(0.0)
        .h(40.0).px(9.0)
        .on_edit(|state: &mut Chat| &mut state.draft)
        .on_input_change(|state: &mut Chat, _| state.save_draft())
        .on_submit(|state: &mut Chat, _| state.send());
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let terminal_toggle = crate::terminal_panel::toggle(chat, theme);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let terminal_toggle: Option<El> = None;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let terminal = crate::terminal_panel::view(chat, theme);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let terminal: Option<El> = None;
    col().key("desktop-conversation").grow(1.0).shrink().min_w(0.0).h_full().gap(12.0)
        .child(row().w_full().h(48.0).center()
            .child(row().key("conversation-profile").role("button").label("LofiBot details")
                .focusable(true).center_y().gap(7.0).px(12.0).h(38.0)
                .radius(19.0).fill(tone("#202020"))
                .child(main_avatar(chat, 22.0))
                .child(text("LofiBot").font(type_::BODY).color(theme.text))
                .on_press(Chat::toggle_inspector))
            .children(terminal_toggle))
        .children(chat.can_load_older_history().then(|| row().w_full().center()
            .child(control("load-older-history", "Load older messages", theme, false, Chat::load_older_history))))
        .children(chat.history_pager.pending.is_some().then(|| row().w_full().center()
            .child(text("Loading older messages…").font(type_::LABEL).color(theme.text_secondary))))
        .child(transcript.grow(1.0).shrink().min_h(0.0))
        .child(col().w_full().gap(6.0).padding(14.0)
            .child(text(status)
                .key("status").font(type_::LABEL).color(theme.text_secondary))
            .children(chat.can_reconnect().then(||
                control("reconnect-agent", "Reconnect", theme, true, Chat::reconnect)))
            .children(chat.interrupted_send_notice().filter(|_| viewing_active_project)
                .map(|message| text(message).font(type_::LABEL).color(theme.text_secondary)))
            .children(chat.cancellation.notice.as_ref()
                .map(|message| text(message.clone()).font(type_::LABEL).color(theme.text_secondary)))
            .children(chat.history_pager.error.as_ref().map(|message| {
                text(message.clone()).font(type_::LABEL).color(theme.text_secondary)
            }))
            .children(chat.draft_error.or(chat.draft_save_failed.then_some("Could not save the draft."))
                .map(|message| text(message).font(type_::LABEL).color(theme.text_secondary)))
            .children(recovered_drafts(chat, theme))
            .child(row().w_full().h(46.0).center_y().gap(5.0).px(5.0)
                .radius(19.0).fill(tone("#202020")).border(1.0, tone("#343434"))
                .child(input)
                .children(chat.can_cancel_active_task().then(||
                    control("stop-task", "Stop task", theme, false, Chat::cancel_active_task)))
                .child(control("send", if waiting {
                    "Working…"
                } else if chat.requires_resend_confirmation() {
                    "Send again"
                } else {
                    "Send"
                }, theme, chat.can_send(), Chat::submit_draft)
                    .disabled(!chat.can_send()).focusable(chat.can_send()))))
        .children(terminal)
}

fn recovered_drafts(chat: &Chat, theme: Theme) -> Option<El> {
    if chat.draft_recovery.entries.is_empty() {
        return None;
    }
    let mut items = col().w_full().gap(4.0);
    for draft in &chat.draft_recovery.entries {
        let generation = draft.generation.clone();
        let preview: String = draft.text.trim().chars().take(48).map(|character| if character.is_whitespace() { ' ' } else { character }).collect();
        let label = if preview.is_empty() { "Copy recovered draft" } else { &preview };
        items = items.child(el().key(format!("copy-recovered-draft-{generation}"))
            .role("button").label(format!("Copy recovered draft: {label}")).focusable(true)
            .w_full().h(28.0).px(6.0).radius(7.0).fill(tone("#282828"))
            .child(text(label.to_owned()).font(type_::LABEL).color(theme.text))
            .on_press_tx(move |chat: &mut Chat, tx| {
                if let Some(draft) = chat.draft_recovery.entries.iter().find(|draft| draft.generation == generation) {
                    tx.copy(draft.text.clone());
                }
            }));
    }
    Some(col().w_full().gap(4.0)
        .child(text("Recovered drafts · Select to copy").font(type_::LABEL).color(theme.text_secondary))
        .child(items.max_h(100.0).scroll(ScrollSpec::default())))
}

fn approval_panel(chat: &Chat, theme: Theme) -> El {
    let available = !chat.approvals.unavailable && !chat.busy && !chat.checking_model
        && chat.approvals.pending.is_none() && chat.project_events.is_none();
    let mut panel = col().key("approval-panel").w_full().gap(8.0)
        .child(text("Approvals").font(type_::LABEL).color(theme.text_secondary));
    if let Some(notice) = &chat.approvals.notice {
        panel = panel.child(text(notice.clone()).font(type_::LABEL).color(theme.text).w_full());
    }
    if chat.approvals.pending.is_some() {
        panel = panel.child(text("Updating approvals…").font(type_::LABEL).color(theme.text_secondary));
    } else if chat.approvals.loaded && chat.approvals.entries.is_empty() {
        panel = panel.child(text("No pending approvals").font(type_::LABEL).color(theme.text_secondary));
    }
    if available {
        panel = panel.child(control("refresh-approvals", "Refresh", theme, false, Chat::refresh_approvals));
    }
    for approval in &chat.approvals.entries {
        let mut card = col().key(format!("approval-{}", approval.approval_id))
            .w_full().gap(6.0).padding(9.0).radius(9.0).fill(tone("#202020"))
            .child(text(approval.task_title.clone()).font(type_::BODY).color(theme.text).w_full())
            .child(text(approval.requested_at.clone()).font(type_::LABEL).color(theme.text_secondary).w_full())
            .child(text(approval.question.clone()).font(type_::BODY).color(theme.text).w_full());
        if approval.action != approval.question {
            card = card.child(text(approval.action.clone()).font(type_::LABEL).color(theme.text_secondary).w_full());
        }
        if approval.paused {
            card = card.child(text("Resume this task before deciding.").font(type_::LABEL).color(theme.text_secondary));
        } else if available {
            let mut can_approve = true;
            if let Some(note) = chat.approvals.notes.get(&approval.note_key()) {
                let note_key = approval.note_key();
                can_approve = !note.text.trim().is_empty() && note.text.trim().encode_utf16().count() <= 300;
                card = card.child(text_input(note, type_::BODY)
                    .key(format!("approval-note-{}", approval.approval_id))
                    .label("Clarification")
                    .placeholder("Clarification (up to 300 characters)", theme.text_secondary)
                    .w_full().h(38.0)
                    .on_edit(move |chat: &mut Chat| chat.approvals.notes.entry(note_key.clone()).or_insert_with(|| rune::TextEdit::new(""))));
            }
            let mut actions = row().gap(8.0);
            for (decision, label) in [(Decision::Approved, "Approve"), (Decision::Denied, "Deny")] {
                if decision == Decision::Approved && !can_approve {
                    continue;
                }
                let task_id = approval.task_id.clone();
                let approval_id = approval.approval_id.clone();
                let action_id = approval.action_id.clone();
                actions = actions.child(control(
                    format!("{label}-{approval_id}"),
                    label, theme, false,
                    move |chat| chat.decide_approval(&task_id, &approval_id, &action_id, decision),
                ));
            }
            card = card.child(actions);
        }
        panel = panel.child(card);
    }
    for item in &chat.approvals.continuations {
        let decision = match item.decision {
            ContinuationDecision::Approved => "Approved",
            ContinuationDecision::Denied => "Denied",
            ContinuationDecision::Dismissed => "Dismissed",
        };
        let status = match item.state {
            ContinuationState::Queued => "Continuation queued",
            ContinuationState::Retrying => "Continuation awaiting retry",
            ContinuationState::Running => "Continuation running",
            ContinuationState::Completed => "Approval processing finished",
            ContinuationState::Failed => "Approval processing failed",
        };
        panel = panel.child(col().key(format!("continued-{}-{}", item.task_id, item.approval_id))
            .w_full().gap(6.0).padding(9.0).radius(9.0).fill(tone("#202020"))
            .child(text(format!("{decision} · {}", item.task_id)).font(type_::BODY).color(theme.text).w_full())
            .child(text(status).font(type_::LABEL).color(theme.text_secondary).w_full()));
    }
    panel
}

fn project_files_panel(chat: &Chat, theme: Theme) -> El {
    let caption = |message: String| text(message).font(type_::LABEL).color(theme.text_secondary).w_full().wrap();
    let mut panel = col().key("project-files").w_full().gap(8.0);
    let Some(project_id) = chat.selected_project else {
        return panel.child(caption("Select a project to browse its files.".into()));
    };
    if let Some(error) = &chat.file_error {
        return panel.child(caption(error.clone()))
            .child(control("retry-project-files", "Retry", theme, false, Chat::open_project_files));
    }
    let Some(files) = &chat.files else {
        return panel;
    };
    let directory = if files.path.as_os_str().is_empty() {
        "Project root".into()
    } else {
        files.path.to_string_lossy().into_owned()
    };
    panel = panel.child(caption(directory));
    if let Some(parent) = files.path.parent().map(std::path::Path::to_path_buf) {
        panel = panel.child(control("file-parent", "Parent folder", theme, false, move |chat| {
            if chat.selected_project == Some(project_id) && let Some(files) = &mut chat.files {
                files.open(parent.clone());
            }
        }));
    } else if files.error.is_some() {
        panel = panel.child(control("reload-project-files", "Retry", theme, false, |chat| {
            chat.files = None;
            chat.open_project_files();
        }));
    }
    if files.loading {
        panel = panel.child(caption("Loading files…".into()));
    }
    if let Some(error) = &files.error {
        panel = panel.child(caption(error.clone())).child(control("reload-project-folder", "Reload folder", theme, false, move |chat| {
            if chat.selected_project == Some(project_id) && let Some(files) = &mut chat.files {
                files.open(files.path.clone());
            }
        }));
    }
    if let Some((path, result)) = &files.preview {
        let mut preview = col().key("file-preview").w_full().gap(6.0)
            .child(control("close-file-preview", "Close preview", theme, false, move |chat| {
                if chat.selected_project == Some(project_id) && let Some(files) = &mut chat.files {
                    files.preview = None;
                }
            }))
            .child(caption(path.to_string_lossy().into_owned()));
        match result {
            Ok(InspectionPreview::Code(_)) => {
                let palette = session_view::palette::pal(true);
                preview = preview.grow(1.0).min_h(0.0).child(
                    inspection_preview::view(chat, palette, project_id, path, None)
                        .grow(1.0).min_h(0.0),
                );
            }
            Ok(InspectionPreview::Raw(Preview::Text(_))) => {
                preview = preview.child(caption("Empty file".into()));
            }
            Ok(InspectionPreview::Raw(Preview::Binary)) => {
                preview = preview.child(caption("Binary file. Text preview unavailable.".into()));
            }
            Ok(InspectionPreview::Raw(Preview::TooLarge)) => {
                preview = preview.child(caption("File exceeds the 512 KiB preview limit.".into()));
            }
            Ok(InspectionPreview::Diff(_)) => unreachable!("file previews do not produce diffs"),
            Err(error) => preview = preview.child(caption(error.to_string())),
        }
        return panel.child(preview);
    }
    if files.entries.is_empty() && !files.loading && files.error.is_none() {
        panel = panel.child(caption("Empty folder".into()));
    }
    for (index, entry) in files.entries.iter().enumerate() {
        let name = entry.name.to_string_lossy().into_owned();
        let path = files.path.join(&entry.name);
        let key = format!("project-file-{project_id}-{index}-{path:?}");
        if entry.kind == EntryKind::Unsupported {
            panel = panel.child(caption(format!("{name} · Unavailable")).key(key));
            continue;
        }
        let folder = entry.kind == EntryKind::Directory;
        let label = if folder { format!("{name}/") } else { name };
        panel = panel.child(el().key(key).role("button").label(label.clone()).focusable(!files.loading)
            .w_full().padding(6.0).radius(6.0).hover(tone("#343434"))
            .child(text(label).font(type_::LABEL).color(theme.text).w_full().wrap())
            .on_press(move |chat: &mut Chat| {
                if chat.selected_project == Some(project_id) && let Some(files) = &mut chat.files {
                    if folder {
                        files.open(path.clone());
                    } else {
                        files.preview(path.clone());
                    }
                }
            }));
    }
    if files.has_more && !files.loading {
        panel = panel.child(control("more-project-files", "Load more", theme, false, move |chat| {
            if chat.selected_project == Some(project_id) && let Some(files) = &mut chat.files {
                files.more();
            }
        }));
    }
    panel
}

fn project_changes_panel(chat: &Chat, theme: Theme) -> El {
    let caption = |label: String| text(label).font(type_::LABEL).color(theme.text_secondary).w_full().wrap();
    let mut panel = col().key("project-changes").w_full().gap(8.0);
    let Some(project_id) = chat.selected_project else {
        return panel.child(caption("Select a project to view changes.".into()));
    };
    let revision = chat.changes_revision;
    if let Some(task) = &chat.task_changes {
        panel = panel.child(caption(format!("Task {task} · Worker changes")));
    }
    let Some(git) = &chat.git else {
        let message = if chat.task_changes.is_some() {
            "This task’s local Worker checkout is unavailable."
        } else {
            "Project changes are unavailable."
        };
        return panel.child(caption(message.into()));
    };
    if git.loading() {
        return panel.child(caption("Reading Git changes…".into()));
    }
    if git.clean_filters_disabled && git.preview.as_ref().is_none_or(|preview| preview.side == ChangeView::Unstaged) {
        panel = panel.child(caption("Git clean filters are disabled. Working-tree comparisons may differ from Git.".into()));
    }
    if let Some(error) = &git.error {
        panel = panel.child(caption(error.clone()));
    }
    if let Some(preview) = &git.preview {
        panel = panel.child(control("close-git-preview", "Back to changes", theme, false, move |chat| {
            if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                git.preview = None;
            }
        }));
        let path = &preview.path;
        panel = panel.child(caption(path.to_string_lossy().into_owned()));
        if let Some(change) = git.changes.iter().find(|change| change.path == *path) {
            let mut sides = row().gap(6.0);
            for (available, side) in [
                (change.staged.is_some(), ChangeView::Staged),
                (change.unstaged.is_some(), ChangeView::Unstaged),
            ] {
                if available {
                    let path = path.clone();
                    sides = sides.child(control(side.title(), side.title(), theme, preview.side == side, move |chat| {
                        if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                            git.show(path.clone(), side);
                        }
                    }));
                }
            }
            if !change.untracked {
                panel = panel.child(sides);
            }
        }
        match preview.side {
            ChangeView::Untracked => panel = panel.child(caption("Untracked file".into())),
            ChangeView::Conflict => panel = panel.child(caption("Merge conflict · working-tree file".into())),
            _ => {}
        }
        return panel.child(match &preview.contents {
            Ok(InspectionPreview::Code(_) | InspectionPreview::Diff(_)) => {
                inspection_preview::view(
                    chat, session_view::palette::pal(true), project_id, path, Some(preview.side),
                ).grow(1.0).min_h(0.0)
            }
            Ok(InspectionPreview::Raw(Preview::Text(contents))) if contents.is_empty() => {
                caption("No changes to display.".into())
            }
            Ok(InspectionPreview::Raw(Preview::Text(contents))) => {
                const DISPLAY_LIMIT: usize = 64 * 1024;
                let start = contents.floor_char_boundary(git.raw_offset.min(contents.len()));
                let end = contents.floor_char_boundary(start.saturating_add(DISPLAY_LIMIT).min(contents.len()));
                let mut page = col().w_full().gap(6.0)
                    .child(text(contents[start..end].to_owned()).key("git-preview-text")
                        .font(type_::MONO_CAPTION.mono()).color(theme.text).w_full().wrap().selectable(true));
                if end < contents.len() || start > 0 {
                    page = page.child(caption(format!("Bytes {}–{} of {}.", start + 1, end, contents.len())));
                }
                if start > 0 {
                    let previous = contents.ceil_char_boundary(start.saturating_sub(DISPLAY_LIMIT));
                    page = page.child(control("previous-git-patch-page", "Previous patch section", theme, false, move |chat| {
                        if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                            git.raw_offset = previous;
                        }
                    }));
                }
                if end < contents.len() {
                    page = page.child(control("next-git-patch-page", "Next patch section", theme, false, move |chat| {
                        if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                            git.raw_offset = end;
                        }
                    }));
                }
                page
            }
            Ok(InspectionPreview::Raw(Preview::Binary)) => caption("Binary or non-UTF-8 content.".into()),
            Ok(InspectionPreview::Raw(Preview::TooLarge)) => caption("File exceeds the 512 KiB preview limit.".into()),
            Err(error) => caption(error.to_string()),
        });
    }
    panel = panel.child(control("refresh-project-changes", "Refresh", theme, false, move |chat| {
        if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
            git.refresh();
        }
    }));
    if git.changes.is_empty() && git.error.is_none() {
        panel = panel.child(caption("No Git changes.".into()));
    }
    for change in git.changes.iter().take(git.shown) {
        let name = change.path.to_string_lossy();
        let side = if change.untracked { ChangeView::Untracked }
            else if change.conflicted { ChangeView::Conflict }
            else if change.unstaged.is_some() { ChangeView::Unstaged }
            else { ChangeView::Staged };
        let mut flags = Vec::new();
        if let Some(code) = change.staged {
            flags.push(format!("Staged {}", char::from(code)));
        }
        if let Some(code) = change.unstaged {
            flags.push(format!("Unstaged {}", char::from(code)));
        }
        if change.untracked {
            flags.push("Untracked".into());
        }
        if change.conflicted {
            flags.push("Conflict".into());
        }
        let label = format!("{name} · {}", flags.join(" · "));
        let path = change.path.clone();
        panel = panel.child(el().key(format!("git-file-{project_id}-{path:?}"))
            .role("button").label(label.clone()).focusable(true).w_full().padding(6.0).radius(6.0)
            .hover(tone("#343434")).child(text(label).font(type_::LABEL).color(theme.text).w_full().wrap())
            .on_press(move |chat: &mut Chat| {
                if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                    git.show(path.clone(), side);
                }
            }));
    }
    if git.shown < git.changes.len() {
        panel = panel.child(control("more-git-changes", "Load more", theme, false, move |chat| {
            if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                git.more();
            }
        }));
    }
    panel
}

fn inspector(chat: &Chat, theme: Theme) -> El {
    let mut tabs = row().w_full().center().gap(4.0);
    let mut project_tabs = row().w_full().center().gap(4.0);
    for (tab, key, label) in [
        (InspectorTab::Details, "details-tab", "Details"),
        (InspectorTab::Activity, "activity-tab", "Activity"),
        (InspectorTab::Files, "files-tab", "Files"),
        (InspectorTab::Changes, "changes-tab", "Changes"),
        (InspectorTab::Tasks, "tasks-tab", "Tasks"),
        (InspectorTab::Settings, "settings-tab", "Settings"),
    ] {
        let button = control(key, label, theme, chat.inspector_tab == tab, move |chat| {
            chat.set_inspector_tab(tab);
            match tab {
                InspectorTab::Files => chat.open_project_files(),
                InspectorTab::Changes => chat.select_project_changes(),
                InspectorTab::Tasks => chat.refresh_tasks(),
                _ => {}
            }
        });
        if matches!(tab, InspectorTab::Files | InspectorTab::Changes) {
            project_tabs = project_tabs.child(button);
        } else {
            tabs = tabs.child(button);
        }
    }
    let body = match chat.inspector_tab {
        InspectorTab::Details => col().w_full().gap(9.0)
            .child(text("Current status").font(type_::LABEL).color(theme.text_secondary))
            .child(row().center_y().gap(10.0).padding(10.0).fill(tone("#202020")).radius(9.0)
                .child(state_avatar(chat, chat.state, 31.0))
                .child(text(chat.state.label()).font(type_::BODY).color(theme.text)))
            .child(text(chat.model.as_deref().unwrap_or("No active model"))
                .key("active-model").font(type_::LABEL).color(theme.text_secondary).w_full())
            .children((!chat.fixture).then(|| approval_panel(chat, theme))),
        InspectorTab::Activity => {
            let mut body = col().w_full().gap(7.0);
            for status in chat.turns.iter().flat_map(|turn| &turn.progress) {
                body = body.child(text(status.clone()).font(type_::LABEL).color(theme.text_secondary).w_full());
            }
            if chat.turns.iter().all(|turn| turn.progress.is_empty()) {
                body = body.child(text("No task events yet").font(type_::LABEL).color(theme.text_secondary));
            }
            body
        }
        InspectorTab::Files => project_files_panel(chat, theme),
        InspectorTab::Changes => project_changes_panel(chat, theme),
        InspectorTab::Tasks => crate::task_catalog::view(
            &chat.tasks, theme, chat.task_panel_ready(), Chat::refresh_tasks, Chat::open_task_conversation, Chat::open_task_changes,
        ),
        InspectorTab::Settings => {
            let panel = col().w_full().gap(9.0)
                .child(control("audio", if chat.audio { "Sound on" } else { "Sound off" },
                    theme, chat.audio, Chat::toggle_audio))
                .children((!chat.fixture).then(|| github_settings(chat, theme)));
            #[cfg(target_os = "macos")]
            let panel = panel.child(control("system-notifications",
                if chat.notifications { "Notifications on" } else { "Notifications off" },
                theme, chat.notifications, Chat::toggle_notifications));
            if chat.settings_error {
                panel.child(text("Could not save desktop settings.").font(type_::LABEL).color(theme.text_secondary))
            } else {
                panel
            }
        }
    };
    let scroll_key = if chat.inspector_tab == InspectorTab::Files
        && chat.files.as_ref().is_some_and(|files| files.preview.is_some())
    {
        "inspector-file-preview-scroll"
    } else if chat.inspector_tab == InspectorTab::Changes {
        if chat.git.as_ref().is_some_and(|git| git.preview.is_some()) {
            "inspector-git-preview-scroll"
        } else {
            "inspector-git-list-scroll"
        }
    } else {
        "inspector-scroll"
    };
    let viewer_owns_scroll = match chat.inspector_tab {
        InspectorTab::Files => chat.files.as_ref()
            .and_then(|files| files.preview.as_ref())
            .is_some_and(|(_, content)| content.as_ref().is_ok_and(InspectionPreview::owns_scroll)),
        InspectorTab::Changes => chat.git.as_ref()
            .and_then(|git| git.preview.as_ref())
            .is_some_and(|preview| preview.contents.as_ref().is_ok_and(InspectionPreview::owns_scroll)),
        _ => false,
    };
    let body = body.grow(1.0).min_h(0.0);
    let body = if viewer_owns_scroll {
        body.key("inspector-document")
    } else {
        body.key(scroll_key).scroll(ScrollSpec::default())
    };
    col().key("desktop-inspector").w(chat.pane_width(crate::settings::Pane::Inspector)).h_full().padding(14.0).gap(12.0).fill(tone("#111111"))
        .child(row().w_full().child(el().grow(1.0))
            .child(control("close-details", "Close", theme, false, |chat| chat.set_inspector(false))))
        .child(col().w_full().center_y().gap(10.0)
            .child(main_avatar(chat, 56.0))
            .child(text("LofiBot").font(type_::TITLE).color(theme.text)))
        .child(tabs)
        .child(project_tabs)
        .child(body)
}

fn resize_divider(chat: &Chat, pane: crate::settings::Pane) -> El {
    use crate::settings::Pane;
    let (key, title, direction) = match pane {
        Pane::Sidebar => ("resize-sidebar", "Resize project sidebar", 1.0),
        Pane::Inspector => ("resize-inspector", "Resize workspace details", -1.0),
    };
    let project = chat.selected_project.unwrap_or_default();
    el().key(key).label(title).w(6.0).h_full().fill(tone("#222222")).hover(tone("#343434"))
        .on_drag(move |chat: &mut Chat, drag, _| {
            if chat.selected_project.unwrap_or_default() != project {
                return;
            }
            match drag.phase {
                rune::Phase::Down => {
                    drag.data = chat.pane_width(pane);
                    chat.pane_drag = Some((project, pane, drag.data));
                }
                rune::Phase::Move if chat.pane_drag.is_some_and(|(id, side, _)| id == project && side == pane) => {
                    chat.pane_drag = Some((project, pane, pane.width(drag.data + direction * drag.dx)));
                }
                rune::Phase::Up => {
                    if let Some((id, side, width)) = chat.pane_drag.take()
                        && id == project && side == pane && !drag.cancelled()
                    {
                        chat.persist_pane_width(project, pane, width);
                    }
                }
                _ => {}
            }
        })
}

pub(crate) fn view(chat: &Chat, cx: &mut Cx<Chat>) -> El {
    let theme = tok::theme(true);
    let workspace = row().w_full().h_full()
        .pt(cx.titlebar_inset())
        .fill(tone("#131313"))
        .child(sidebar(chat, theme))
        .child(resize_divider(chat, crate::settings::Pane::Sidebar))
        .child(conversation(chat, theme));
    let workspace = if chat.inspector {
        workspace.child(resize_divider(chat, crate::settings::Pane::Inspector)).child(inspector(chat, theme))
    } else {
        workspace
    };
    workspace.children(session_view::overlays(chat, session_view::palette::pal(true), cx))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::Pane;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn maximized_panes_keep_header_controls_inside_the_conversation() {
        let mut chat = Chat::default();
        chat.inspector = true;
        chat.apply_project_selection(Some(4));
        chat.persist_pane_width(4, Pane::Sidebar, 328.0);
        chat.persist_pane_width(4, Pane::Inspector, 356.0);
        chat.history_pager.supported = true;
        chat.history_pager.before = Some("older".into());
        let mut ui = rune::Runtime::new(chat, view, (920.0, 600.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        let ([left, top, width, height], _) = ui.presented("desktop-conversation").unwrap();
        assert!(width >= 224.0);
        for key in ["conversation-profile", "toggle-project-terminal", "load-older-history"] {
            let ([x, y, w, h], _) = ui.presented(key).unwrap();
            assert!(x >= left && x + w <= left + width, "{key} does not fit horizontally");
            assert!(y >= top && y + h <= top + height, "{key} does not fit vertically");
        }
    }

    #[test]
    fn resizing_panes_preserves_project_scope_during_a_switch() {
        let mut chat = Chat::default();
        chat.inspector = true;
        chat.apply_project_selection(Some(4));
        let mut ui = rune::Runtime::new(chat, view, (920.0, 600.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        let (x, y) = ui.find("resize-sidebar").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_move(x + 30.0, y);
        ui.pointer_up(x + 30.0, y);
        ui.frame(0.016);
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 318.0);

        let (x, y) = ui.find("resize-inspector").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_move(x - 15.0, y);
        ui.frame(0.032);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 335.0);
        ui.state.apply_project_selection(Some(7));
        ui.frame(0.048);
        ui.pointer_up(x - 15.0, y);
        ui.frame(0.064);
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 288.0);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 320.0);
        ui.state.apply_project_selection(Some(4));
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 318.0);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 320.0);
    }
}
