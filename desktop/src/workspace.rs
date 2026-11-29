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
    _cache: ImageCache,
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
        Self { _cache: cache, bot, states }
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
        .fill(tone("#e7e7e7"))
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
        .fill(if active { tone("#dedede") } else { tone("#f3f3f3") })
        .hover(tone("#dddddd"))
        .child(text(title).font(type_::LABEL).color(theme.text))
        .on_press(action)
}

fn projects_section(chat: &Chat, theme: Theme, query: &str) -> El {
    let mut project = col().key("project-section").w_full().gap(4.0)
        .child(el().w_full().h(1.0).fill(tone("#dedede")))
        .child(row().key("toggle-projects").role("button")
            .label(if chat.projects_open { "Collapse projects" } else { "Expand projects" })
            .focusable(true).w_full().h(35.0).center_y().gap(8.0)
            .child(text(if chat.projects_open { "⌄" } else { "›" }).font(type_::LABEL).color(theme.text_secondary))
            .child(text("Projects").font(type_::LABEL).color(theme.text_secondary))
            .on_press(|chat: &mut Chat| chat.projects_open = !chat.projects_open));
    if chat.projects_open {
        if !chat.fixture {
            project = project.child(el().key("open-project").role("button").label("Open folder")
                .focusable(true).padding(9.0).radius(8.0).fill(tone("#f3f3f3"))
                .child(text("Open folder").font(type_::LABEL).color(theme.text))
                .on_press_tx(Chat::choose_project));
            project = project.child(control("project-all", "All conversations", theme,
                chat.selected_project.is_none(), |chat| chat.select_project(None)));
            for saved in chat.projects.iter().flat_map(|catalog| catalog.projects()) {
                let id = saved.id;
                let name = saved.root.file_name().unwrap_or(saved.root.as_os_str()).to_string_lossy().into_owned();
                if !name.to_lowercase().contains(&query)
                    && !saved.root.to_string_lossy().to_lowercase().contains(&query)
                {
                    continue;
                }
                project = project.child(el().key(format!("project-{id}")).role("button").label(name.clone())
                    .focusable(true).padding(9.0).radius(8.0)
                    .fill(tone(if chat.selected_project == Some(id) { "#e1e1e1" } else { "#f3f3f3" }))
                    .child(text(name).font(type_::LABEL).color(theme.text))
                    .on_press(move |chat: &mut Chat| chat.select_project(Some(id))));
            }
            if let Some(error) = &chat.project_error {
                project = project.child(text(error.clone()).font(type_::LABEL).color(theme.text_secondary));
            }
        }
        if chat.worktrees.is_empty() {
            return project.child(text("No local worktrees").font(type_::LABEL).color(theme.text_secondary));
        }
        let mut worktrees = chat.worktrees.iter().enumerate().filter(|(_, worktree)| {
            query.is_empty()
                || worktree.label.to_lowercase().contains(query)
                || worktree.path.to_string_lossy().to_lowercase().contains(query)
        }).peekable();
        if worktrees.peek().is_none() {
            return project.child(text("No matching worktrees").font(type_::LABEL).color(theme.text_secondary));
        }
        for (index, worktree) in worktrees {
            project = project.child(row().key(format!("worktree-{index}")).role("button")
                .label(worktree.label.clone()).focusable(true).w_full().min_h(36.0)
                .center_y().gap(8.0).px(7.0).radius(7.0)
                .fill(if chat.selected_worktree == Some(index) { tone("#e1e1e1") } else { Color::TRANSPARENT })
                .child(text("◇").font(type_::LABEL).color(theme.text_secondary))
                .child(text(worktree.label.clone()).font(type_::BODY).color(theme.text).shrink().min_w(0.0))
                .on_press(move |chat: &mut Chat| {
                    chat.open_worktree(index);
                }));
        }
    }
    project
}

fn bot_avatar(chat: &Chat, entry: &crate::bridge::Conversation, size: f32) -> El {
    entry.avatar.and_then(|index| BotState::ALL.get(index))
        .map_or_else(|| main_avatar(chat, size), |state| state_avatar(chat, *state, size))
}

fn conversation_avatar(chat: &Chat, id: &str, size: f32) -> El {
    let Some(entry) = chat.conversations.iter().find(|entry| entry.id == id) else {
        return main_avatar(chat, size);
    };
    if let [first, second, ..] = entry.members.as_slice()
        && let Some(first) = chat.conversations.iter().find(|entry| entry.id == *first)
        && let Some(second) = chat.conversations.iter().find(|entry| entry.id == *second)
    {
        let avatar_size = size * 0.68;
        let offset = size - avatar_size;
        return el().key("group-avatars").size(size, size)
            .child(bot_avatar(chat, second, avatar_size).absolute(offset, 0.0))
            .child(bot_avatar(chat, first, avatar_size).absolute(0.0, offset));
    }
    bot_avatar(chat, entry, size)
}

fn conversation_age(last_at: i64, now: i64) -> String {
    let minutes = now.saturating_sub(last_at).max(0) / 60_000;
    match minutes {
        0 => "now".into(),
        1..=59 => format!("{minutes}m"),
        60..=1439 => format!("{}h", minutes / 60),
        _ => format!("{}d", minutes / 1440),
    }
}

fn sidebar(chat: &Chat, theme: Theme) -> El {
    let query = chat.search.text.trim().to_lowercase();
    let mut roster = col().w_full().gap(6.0);
    roster = roster.child(row().w_full().center_y().justify_between()
        .child(text("Conversations").font(type_::LABEL).color(theme.text_secondary))
        .children((!chat.fixture && !chat.busy && chat.project_events.is_none()).then(|| {
            row().gap(4.0)
                .child(chrome_button("new-group", "New group", "♧", theme, false, |chat| {
                    chat.group_draft = Some(crate::GroupDraft::default());
                }))
                .child(chrome_button("new-bot", "New bot", "+", theme, false, |chat| {
                    chat.bot_draft = Some(crate::BotDraft::default());
                }))
        })));
    for session in &chat.conversations {
        let project = chat.projects.as_ref().and_then(|catalog| catalog.project_for(&session.id));
        if chat.selected_project.is_some() && project.map(|project| project.id) != chat.selected_project {
            continue;
        }
        if !session.title.to_lowercase().contains(&query) {
            continue;
        }
        let id = session.id.clone();
        let active = id == chat.conversation;
        roster = roster.child(row().key(format!("conversation-{id}"))
            .w_full().min_h(48.0).center_y().gap(9.0).padding(6.0).radius(10.0)
            .fill(if active { tone("#e1e1e1") } else { tone(SIDEBAR_BG) })
            .focusable(!chat.busy).role("button").label(session.title.clone())
            .child(conversation_avatar(chat, &session.id, 32.0))
            .child(col().grow(1.0).shrink().min_w(0.0).gap(2.0)
                .child(text(session.title.clone()).font(type_::BODY).color(theme.text).truncate())
                .children(session.preview.as_ref()
                    .filter(|preview| !preview.is_empty() && preview.as_str() != session.title)
                    .map(|preview| text(preview.clone()).font(type_::LABEL).color(theme.text_secondary).truncate())))
            .children(session.last_at_ms.map(|last_at| {
                text(conversation_age(last_at, crate::unix_time_millis()))
                    .key(format!("conversation-age-{}", session.id))
                    .font(type_::LABEL).color(theme.text_secondary)
            }))
            .on_press(move |chat: &mut Chat| chat.open_conversation(id.clone())));
    }
    roster = roster.child(text("Bot states").font(type_::LABEL).color(theme.text_secondary));

    let mut states = BotState::ALL.into_iter().filter(|state| {
        state.name().to_lowercase().contains(&query) || state.label().to_lowercase().contains(&query)
    }).peekable();
    if states.peek().is_none() {
        roster = roster.child(text("No matching bot states").font(type_::LABEL).color(theme.text_secondary));
    }
    for state in states {
        roster = roster.child(
            row().key(format!("status-{}", state.index()))
                .w_full()
                .center_y()
                .gap(10.0)
                .padding(9.0)
                .radius(9.0)
                .fill(if state == chat.state { tone("#e1e1e1") } else { tone(SIDEBAR_BG) })
                .child(state_avatar(chat, state, 32.0))
                .child(col().gap(2.0)
                    .child(text(state.name()).font(type_::BODY).color(theme.text))
                    .child(text(state.label()).font(type_::LABEL).color(theme.text_secondary))),
        );
    }
    col().key("desktop-sidebar")
        .w(chat.pane_width(crate::settings::Pane::Sidebar)).shrink().min_w(196.0)
        .h_full()
        .padding(14.0)
        .gap(14.0)
        .fill(tone(SIDEBAR_BG))
        .child(text_input(&chat.search, type_::BODY)
            .key("session-search")
            .label("Search conversations, bot states, and worktrees")
            .single_line()
            .placeholder("Search", theme.text_secondary)
            .color(theme.text)
            .w_full().h(32.0).px(10.0).radius(8.0).fill(tone("#e9e9e9"))
            .on_edit(|state: &mut Chat| &mut state.search))
        .child(roster.child(projects_section(chat, theme, &query)).grow(1.0).min_h(0.0).scroll(ScrollSpec::default()))
        .child(control("sidebar-inspector", "Workspace details", theme, false, Chat::toggle_inspector))
}

fn conversation_title<'a>(chat: &'a Chat, id: &str) -> &'a str {
    chat.conversations.iter()
        .find(|conversation| conversation.id == id)
        .map(|conversation| conversation.title.as_str())
        .unwrap_or("LofiBot")
}

fn conversation(chat: &Chat, theme: Theme) -> El {
    let transcript = session_view::read_only(
        chat,
        session_view::palette::pal(false),
        &chat.timeline.transcript.session,
        Some(&chat.timeline.transcript),
    );

    let viewing_active_project = chat.selected_project_contains_active_conversation();
    let status = if viewing_active_project {
        chat.connection_error.as_ref().unwrap_or(&chat.status).clone()
    } else {
        "Select a conversation in this project or start a new one.".into()
    };
    let title = conversation_title(chat, &chat.conversation);
    let group = chat.conversation.starts_with("group-");
    let placeholder = if group { "Message the group, @ to mention a bot".into() } else { format!("Message {title}") };
    let members = chat.conversations.iter().find(|entry| entry.id == chat.conversation)
        .map(|entry| entry.members.as_slice()).unwrap_or_default();
    let member = chat.group_reply_member.as_ref().filter(|member| members.contains(member))
        .or_else(|| members.first());
    let responder = member.map(|id| conversation_title(chat, id)).unwrap_or(title);
    let responder_label = format!("Replies: {responder}");
    let responder_text = text(responder_label.clone()).font(type_::LABEL)
        .color(theme.text_secondary).shrink().truncate();
    let responder_control = if members.is_empty() {
        responder_text
    } else {
        let menu = rune::PopupMenu::new().items(members.iter().map(|id| {
            rune::PopupItem::new(id.clone(), conversation_title(chat, id))
                .checked(member == Some(id))
        }));
        let conversation = chat.conversation.clone();
        row().key("group-reply-picker").role("button").label(responder_label)
            .focusable(true).center_y().gap(4.0).h(28.0).px(4.0).radius(5.0)
            .shrink().hover(tone("#ededed"))
            .child(responder_text)
            .child(text("⌄").font(type_::LABEL).color(theme.text_secondary))
            .on_press_tx(move |_: &mut Chat, tx| {
                let conversation = conversation.clone();
                tx.popup_menu(menu.clone(), "group-reply-picker", move |chat: &mut Chat, picked, _| {
                    if chat.conversation == conversation && let Some(id) = picked {
                        chat.group_reply_member = Some(id.to_owned());
                    }
                });
            })
    };
    let input = rune_kit::TextArea::new(&chat.draft)
        .label("Message")
        .description("Press Command or Control and Enter to send")
        .placeholder(placeholder)
        .width(None)
        .auto_grow(2, 6)
        .plain()
        .on_edit(|state: &mut Chat| &mut state.draft)
        .on_change(|state: &mut Chat, _| state.save_draft())
        .on_submit(|state: &mut Chat, _| {
            state.draft.insert("\n");
            state.save_draft();
        })
        .on_key(|state: &mut Chat, event, _| {
            if matches!(event.key, rune::Key::Enter) && (event.mods.cmd || event.mods.ctrl) {
                state.send();
                true
            } else {
                false
            }
        })
        .build(&rune_kit::Kit::neutral(false))
        .key("composer")
        .grow(1.0).shrink().min_w(0.0);
    let can_send = chat.can_send();
    let send = el().key("send").role("button")
        .label(if chat.busy { "Working" } else { "Send" })
        .focusable(can_send).w(32.0).h(32.0).center().radius(16.0)
        .fill(if can_send { tone("#242424") } else { tone("#8f8f8f") })
        .child(text(if chat.busy { "…" } else { "↑" }).font(type_::BODY).color(tone("#ffffff")));
    let send = if can_send { send.on_press(Chat::send) } else { send };
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let terminal_toggle = crate::terminal_panel::toggle(chat, theme);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let terminal_toggle: Option<El> = None;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let terminal = crate::terminal_panel::view(chat, theme);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let terminal: Option<El> = None;
    let column = col().key("conversation-column").w_full().max_w(762.0).h_full().gap(12.0)
        .children(chat.can_load_older_history().then(|| row().w_full().center()
            .child(control("load-older-history", "Load older messages", theme, false, Chat::load_older_history))))
        .children(chat.history_pager.pending.is_some().then(|| row().w_full().center()
            .child(text("Loading older messages…").font(type_::LABEL).color(theme.text_secondary))))
        .child(transcript.grow(1.0).shrink().min_h(0.0))
        .child(col().w_full().gap(6.0).padding(16.0)
            .children(chat.cancellation.notice.as_ref()
                .map(|message| text(message.clone()).font(type_::LABEL).color(theme.text_secondary)))
            .children(chat.history_pager.error.as_ref()
                .map(|message| text(message.clone()).font(type_::LABEL).color(theme.text_secondary)))
            .children(chat.draft_error.or(chat.draft_save_failed.then_some("Could not save the draft."))
                .map(|message| text(message).font(type_::LABEL).color(theme.text_secondary)))
            .children(recovered_drafts(chat, theme))
            .child(col().key("conversation-composer-box").w_full().min_h(94.0).padding(6.0).gap(4.0)
                .radius(14.0).fill(tone("#ffffff")).border(1.0, tone("#dddddd"))
                .child(row().w_full().child(input))
                .child(row().key("composer-toolbar").w_full().center_y().gap(5.0).px(4.0)
                    .child(responder_control)
                    .child(el().grow(1.0))
                    .child(text(chat.model.as_deref().unwrap_or("No active model"))
                        .font(type_::LABEL).color(theme.text_secondary).shrink().truncate())
                    .children(terminal_toggle)
                    .children(chat.can_cancel_active_task().then(||
                        control("stop-task", "Stop task", theme, false, Chat::cancel_active_task)))
                    .child(send)))
            .child(row().w_full().center_y().gap(10.0).px(8.0)
                .child(text("Local").font(type_::LABEL).color(theme.text_secondary))
                .child(text(title).font(type_::LABEL).color(theme.text_secondary))
                .child(el().grow(1.0))
                .child(text(status)
                    .key("status").font(type_::LABEL).color(theme.text_secondary))));
    row().key("desktop-conversation").grow(1.0).shrink().min_w(224.0).h_full()
        .center()
        .child(column.children(terminal))
}

fn file_explorer(chat: &Chat, theme: Theme) -> El {
    let mut list = col().key("workspace-files").w_full().gap(4.0);
    if let Some(error) = &chat.folder_error {
        list = list.child(text(error.clone()).font(type_::LABEL).color(theme.text_secondary));
    }
    let Some(root) = chat.selected_worktree.and_then(|index| chat.worktrees.get(index)) else {
        return list.child(text("Select a workspace").font(type_::LABEL).color(theme.text_secondary));
    };
    let root_path = root.path.canonicalize().unwrap_or_else(|_| root.path.clone());
    let folder = chat.selected_folder.as_deref().unwrap_or(&root.path);
    let relative = folder.strip_prefix(&root_path).unwrap_or(folder);
    list = list.child(text(root.label.clone()).font(type_::BODY).color(theme.text));
    if !relative.as_os_str().is_empty() && folder.starts_with(&root_path)
        && let Some(parent) = folder.parent().map(std::path::Path::to_path_buf)
    {
        list = list.child(control("folder-parent", "Up", theme, false, move |chat| {
            chat.open_folder(parent.clone());
        }));
    }
    for (index, entry) in chat.folder_entries.iter().enumerate() {
        let path = entry.path.clone();
        let row = row().key(format!("folder-entry-{index}")).w_full().h(30.0)
            .center_y().gap(7.0).px(6.0).radius(5.0)
            .child(text(if entry.directory { "▸" } else { "·" }).font(type_::LABEL).color(theme.text_secondary))
            .child(text(entry.name.clone()).font(type_::LABEL).color(theme.text).shrink().min_w(0.0));
        list = list.child(if entry.directory {
            row.role("button").label(entry.name.clone()).focusable(true)
                .hover(tone("#e9e9e9")).on_press(move |chat: &mut Chat| chat.open_folder(path.clone()))
        } else if entry.regular_file {
            let name = entry.name.clone();
            row.role("button").label(name.clone()).focusable(true)
                .hover(tone("#e9e9e9")).on_press(move |chat: &mut Chat| chat.open_file(&path, &name))
        } else {
            row
        });
    }
    if chat.folder_entries.is_empty() && chat.folder_error.is_none() {
        list = list.child(text("This folder is empty").font(type_::LABEL).color(theme.text_secondary));
    }
    list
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
            .w_full().h(28.0).px(6.0).radius(7.0).fill(tone("#eeeeee"))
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
            .w_full().gap(6.0).padding(9.0).radius(9.0).fill(tone("#f3f3f3"))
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
            .w_full().gap(6.0).padding(9.0).radius(9.0).fill(tone("#f3f3f3"))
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
            .w_full().padding(6.0).radius(6.0).hover(tone("#dddddd"))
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
            .hover(tone("#dddddd")).child(text(label).font(type_::LABEL).color(theme.text).w_full().wrap())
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
            .child(row().center_y().gap(10.0).padding(10.0).fill(tone(SIDEBAR_BG)).radius(9.0)
                .child(state_avatar(chat, chat.state, 31.0))
                .child(text(chat.state.label()).font(type_::BODY).color(theme.text)))
            .child(text(chat.model.as_deref().unwrap_or("No active model"))
                .key("active-model").font(type_::LABEL).color(theme.text_secondary).w_full())
            .children((!chat.fixture).then(|| approval_panel(chat, theme))),
        InspectorTab::Activity => {
            let mut body = col().w_full().gap(10.0);
            for (index, turn) in chat.turns.iter().enumerate().rev() {
                if turn.started_at == 0 && turn.progress.is_empty() {
                    continue;
                }
                let status = match turn.completed_at {
                    Some(end) if turn.started_at > 0 => {
                        let elapsed = end.saturating_sub(turn.started_at);
                        let outcome = if turn.stopped {
                            "Stopped"
                        } else if turn.error.is_some() {
                            "Failed"
                        } else {
                            "Completed"
                        };
                        format!("{outcome} · {:.1}s", elapsed as f64 / 1000.0)
                    }
                    _ => String::from("Working"),
                };
                let mut activity = col().key(format!("activity-turn-{index}")).w_full().gap(5.0)
                    .child(row().w_full().center_y().gap(8.0)
                        .child(conversation_avatar(chat, turn.author_id.as_deref().unwrap_or("local"), 22.0))
                        .child(text(turn.author.as_deref().unwrap_or("LofiBot"))
                            .font(type_::BODY).color(theme.text).shrink().truncate())
                        .child(text(status).font(type_::LABEL).color(theme.text_secondary)));
                for update in &turn.progress {
                    activity = activity.child(text(update.clone()).font(type_::LABEL).color(theme.text_secondary).w_full());
                }
                body = body.child(activity);
            }
            if chat.turns.iter().all(|turn| turn.started_at == 0 && turn.progress.is_empty()) {
                body = body.child(text("No task events yet").font(type_::LABEL).color(theme.text_secondary));
            }
            body
        }
        InspectorTab::Files if chat.selected_project.is_none() => {
            col().w_full().child(file_explorer(chat, theme))
        }
        InspectorTab::Files => project_files_panel(chat, theme),
        InspectorTab::Changes => project_changes_panel(chat, theme),
        InspectorTab::Tasks => crate::task_catalog::view(
            &chat.tasks, theme, chat.task_panel_ready(), Chat::refresh_tasks, Chat::open_task_conversation, Chat::open_task_changes,
        ),
        InspectorTab::Settings => {
            let panel = col().w_full().gap(9.0)
                .child(control("audio", if chat.audio { "Sound on" } else { "Sound off" },
                    theme, chat.audio, Chat::toggle_audio));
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
    col().key("desktop-inspector").w(chat.pane_width(crate::settings::Pane::Inspector)).shrink().min_w(224.0).h_full().padding(14.0).gap(12.0).fill(tone(INSPECTOR_BG))
        .child(row().key("inspector-header").w_full().min_h(40.0).center_y().gap(9.0)
            .child(conversation_avatar(chat, &chat.conversation, 36.0))
            .child(col().grow(1.0).shrink().min_w(0.0).gap(3.0)
                .child(text(conversation_title(chat, &chat.conversation)).font(type_::BODY).color(theme.text))
                .child(text(chat.state.label()).font(type_::LABEL).color(theme.text_secondary)))
            .child(el().key("close-details").role("button").label("Close details").focusable(true)
                .w(28.0).h(28.0).center().radius(5.0).hover(tone("#e0e0e0"))
                .child(text("×").font(type_::BODY).color(theme.text_secondary))
                .on_press(|chat: &mut Chat| chat.set_inspector(false))))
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
    el().key(key).label(title).w(6.0).h_full().center()
        .hover(tone("#e9e9e9"))
        .child(el().w(1.0).h_full().fill(tone("#dfdfdf")))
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

// Workspace chrome dimensions in logical pixels.
const TOP_CHROME_HEIGHT: f32 = 36.0;
const RAIL_WIDTH: f32 = 39.0;
const STATUS_BAR_HEIGHT: f32 = 15.0;
const SIDEBAR_BG: &str = "#f5f5f5";
const INSPECTOR_BG: &str = "#fafafa";
const WORKSPACE_BG: &str = "#ffffff";

fn chrome_button(
    key: &'static str,
    label: &'static str,
    glyph: &'static str,
    theme: Theme,
    selected: bool,
    action: impl Fn(&mut Chat) + 'static,
) -> El {
    el().key(key)
        .role("button")
        .label(label)
        .focusable(true)
        .w(28.0)
        .h(28.0)
        .center()
        .radius(5.0)
        .fill(if selected { tone("#e4e4e4") } else { Color::TRANSPARENT })
        .hover(tone("#e0e0e0"))
        .child(text(glyph).font(type_::LABEL).color(theme.text))
        .on_press(action)
}

fn panel_toggle(
    key: &'static str,
    label: &'static str,
    right: bool,
    action: impl Fn(&mut Chat) + 'static,
) -> El {
    let panel = el().w(4.0).h_full().fill(tone("#666666"));
    let rest = el().grow(1.0);
    let icon = row().w(14.0).h(11.0).radius(2.0).border(1.0, tone("#666666"));
    let icon = if right { icon.child(rest).child(panel) } else { icon.child(panel).child(rest) };
    el().key(key).role("button").label(label).focusable(true)
        .w(28.0).h(28.0).center().radius(5.0)
        .hover(tone("#e0e0e0"))
        .child(icon)
        .on_press(action)
}

fn titlebar(chat: &Chat, theme: Theme, leading_inset: f32) -> El {
    let brand_width = if chat.sidebar { RAIL_WIDTH + chat.pane_width(crate::settings::Pane::Sidebar) + 7.0 } else { 138.0 + leading_inset };
    let brand = row().w(brand_width).h_full().pl(10.0 + leading_inset).pr(10.0)
        .center_y().gap(5.0).fill(tone(SIDEBAR_BG))
        .child(main_avatar(chat, 21.0))
        .child(text("LofiBot").font(type_::LABEL).color(theme.text))
        .child(panel_toggle(
            "toggle-sidebar",
            if chat.sidebar { "Hide sidebar" } else { "Show sidebar" },
            false,
            |chat| chat.sidebar = !chat.sidebar,
        ));
    let mut brand = if chat.sidebar { brand.shrink().min_w(RAIL_WIDTH + 203.0) } else { brand };
    if chat.sidebar {
        brand = brand.child(el().grow(1.0));
        for (forward, key, label, glyph, available) in [
            (false, "workspace-back", "Previous conversation", "‹", chat.previous_conversations.iter().any(|id| id != &chat.conversation)),
            (true, "workspace-forward", "Next conversation", "›", chat.next_conversations.iter().any(|id| id != &chat.conversation)),
        ] {
            let enabled = available && !chat.busy;
            let button = el().key(key).role("button").label(label).focusable(enabled)
                .w(26.0).h(28.0).center().radius(5.0)
                .child(text(glyph).font(type_::BODY).color(if enabled { theme.text } else { tone("#adadad") }));
            brand = brand.child(if enabled {
                button.hover(tone("#e0e0e0")).on_press(move |chat: &mut Chat| chat.navigate_conversation(forward))
            } else {
                button
            });
        }
    }
    let mut tabs = row().center_y().gap(3.0);
    for id in &chat.conversation_tabs {
        let title = conversation_title(chat, id);
        let active = id == &chat.conversation;
        let tab_id = id.clone();
        let mut tab = row().key(format!("workspace-chat-{id}")).center_y().h(30.0).radius(5.0)
            .fill(if active && chat.active_preview.is_none() { tone("#e4e4e4") } else { Color::TRANSPARENT })
            .child(row().key(format!("conversation-tab-{id}"))
                .role("button").label(title).focusable(active || !chat.busy)
                .center_y().gap(5.0).h(30.0).px(7.0)
                .hover(tone("#e0e0e0"))
                .child(conversation_avatar(chat, &id, 20.0))
                .child(text(title).font(type_::LABEL).color(theme.text))
                .on_press(move |chat: &mut Chat| chat.open_conversation(tab_id.clone())));
        if chat.conversation_tabs.len() > 1 && !chat.busy {
            let tab_id = id.clone();
            tab = tab.child(el().key(format!("close-chat-{id}")).role("button")
                .label(format!("Close {title}")).focusable(true).h(30.0).px(6.0).center()
                .child(text("×").font(type_::LABEL).color(theme.text_secondary))
                .on_press(move |chat: &mut Chat| chat.close_conversation_tab(&tab_id)));
        }
        tabs = tabs.child(tab);
    }
    for (index, file) in chat.file_previews.iter().enumerate() {
        let name = file.name.clone();
        tabs = tabs.child(row().center_y().gap(3.0).h(30.0).radius(5.0)
            .fill(if chat.active_preview == Some(index) { tone("#e1e1e1") } else { tone("#f6f6f6") })
            .child(el().key(format!("file-tab-{index}")).role("button").label(name.clone()).focusable(true)
                .h(30.0).px(7.0).center()
                .child(text(name).font(type_::LABEL).color(theme.text))
                .on_press(move |chat: &mut Chat| chat.active_preview = Some(index)))
            .child(el().key(format!("close-file-{index}")).role("button")
                .label(format!("Close {}", file.name)).focusable(true).h(30.0).px(6.0).center()
                .child(text("×").font(type_::LABEL).color(theme.text_secondary))
                .on_press(move |chat: &mut Chat| chat.close_file(index))));
    }
    let mut tabstrip = row().key("file-tabstrip").h_full().grow(1.0).shrink().min_w(0.0)
        .center_y().gap(3.0).px(6.0).fill(tone(WORKSPACE_BG))
        .child(col().key("scrollable-tabs").h_full().grow(1.0).shrink().min_w(0.0)
            .scroll_x().child(tabs.h_full()));
    if !chat.fixture && !chat.busy {
        tabstrip = tabstrip.child(el().key("new-conversation").role("button").label("New conversation")
            .focusable(true).w(30.0).h(30.0).center().radius(5.0)
            .hover(tone("#e0e0e0"))
            .child(text("+").font(type_::BODY).color(theme.text_secondary))
            .on_press(Chat::new_conversation));
    }
    let inspector_width = if chat.inspector { chat.pane_width(crate::settings::Pane::Inspector) + 6.0 } else { 81.0 };
    let inspector_controls = row().w(inspector_width).h_full().px(8.0).center_y().gap(3.0)
        .fill(tone(INSPECTOR_BG))
        .child(el().grow(1.0))
        .child(panel_toggle(
            "toggle-inspector",
            if chat.inspector { "Hide panel" } else { "Show panel" },
            true,
            Chat::toggle_inspector,
        ));
    if chat.inspector {
        tabstrip = tabstrip.min_w(224.0);
    }
    let inspector_controls = if chat.inspector {
        inspector_controls.shrink().min_w(230.0)
    } else {
        inspector_controls
    };
    row().key("workspace-titlebar").w_full().h(TOP_CHROME_HEIGHT)
        .fill(tone(WORKSPACE_BG))
        .child(brand)
        .child(tabstrip)
        .child(inspector_controls)
}

fn status_bar(chat: &Chat, theme: Theme) -> El {
    let model = chat.model.as_deref().unwrap_or("No active model");
    row().key("workspace-statusbar").w_full().h(STATUS_BAR_HEIGHT)
        .center_y().justify_between().px(10.0).fill(tone(WORKSPACE_BG))
        .child(text(chat.state.label()).font(type_::LABEL).color(theme.text_secondary))
        .child(text(model).font(type_::LABEL).color(theme.text_secondary))
}

fn bot_dialog(chat: &Chat, theme: Theme) -> Option<El> {
    let draft = chat.bot_draft.as_ref()?;
    let close = |chat: &mut Chat| chat.bot_draft = None;
    let name = text_input(&draft.name, type_::BODY)
        .key("bot-name").label("Name").single_line().autofocus()
        .placeholder("Name", theme.text_secondary)
        .w_full().h(38.0).px(10.0).radius(8.0).border(1.0, tone("#ddd"))
        .on_edit(|chat: &mut Chat| &mut chat.bot_draft.as_mut().expect("open bot dialog").name);
    let description = rune_kit::TextArea::new(&draft.description)
        .label("Description").placeholder("Who it is and what it does")
        .width(None).auto_grow(4, 7)
        .on_edit(|chat: &mut Chat| &mut chat.bot_draft.as_mut().expect("open bot dialog").description)
        .build(&rune_kit::Kit::neutral(false)).key("bot-description").w_full();
    let can_create = !draft.name.text.trim().is_empty()
        && draft.name.text.trim().encode_utf16().count() <= 80
        && draft.description.text.trim().encode_utf16().count() <= 4000;
    let create = el().key("create-bot").role("button").label("Create").focusable(can_create)
        .h(34.0).px(14.0).center().radius(7.0)
        .fill(tone(if can_create { "#171717" } else { "#888888" }))
        .child(text("Create").font(type_::LABEL).color(tone("#ffffff")));
    let create = if can_create { create.on_press(Chat::create_bot) } else { create };
    let dialog = col().key("new-bot-dialog").role("dialog").label("New bot").modal(true, close)
        .w(475.0).max_w(500.0).padding(20.0).gap(12.0)
        .radius(10.0).fill(tone("#fafafa")).border(1.0, tone("#dedede"))
        .child(row().w_full().center_y().justify_between()
            .child(text("New bot").font(type_::BODY).color(theme.text))
            .child(chrome_button("close-new-bot", "Close", "×", theme, false, close)))
        .child(row().w_full().center_y().gap(12.0)
            .child(state_avatar(chat, BotState::ALL[draft.avatar], 60.0))
            .child(name.grow(1.0).shrink().min_w(0.0)))
        .child(row().w_full().gap(6.0).children(BotState::ALL.into_iter().map(|state| {
            let index = state.index();
            el().key(format!("bot-avatar-{index}")).role("button").label(state.name())
                .focusable(true).size(38.0, 38.0).center().radius(8.0)
                .fill(tone(if index == draft.avatar { "#dedede" } else { "#f5f5f5" }))
                .hover(tone("#e9e9e9"))
                .child(state_avatar(chat, state, 28.0))
                .on_press(move |chat: &mut Chat| {
                    if let Some(draft) = &mut chat.bot_draft {
                        draft.avatar = index;
                    }
                })
        })))
        .child(description)
        .children(draft.error.as_ref().map(|error| text(error.clone()).font(type_::LABEL).color(theme.text_secondary)))
        .child(row().w_full().justify_end().gap(8.0)
            .child(control("cancel-new-bot", "Cancel", theme, false, close))
            .child(create));
    Some(el().key("new-bot-scrim").absolute(0.0, 0.0).w_full().h_full().center()
        .fill(tone("#00000088")).child(dialog).raise())
}

fn group_dialog(chat: &Chat, theme: Theme) -> Option<El> {
    let draft = chat.group_draft.as_ref()?;
    let close = |chat: &mut Chat| chat.group_draft = None;
    let name = text_input(&draft.name, type_::BODY)
        .key("group-name").label("Group name").single_line().autofocus()
        .placeholder("Name your group", theme.text_secondary)
        .w_full().h(38.0).px(10.0).radius(8.0).border(1.0, tone("#ddd"))
        .on_edit(|chat: &mut Chat| &mut chat.group_draft.as_mut().expect("open group dialog").name);
    let members = chat.conversations.iter().filter(|entry| entry.id.starts_with("bot-")).map(|entry| {
        let id = entry.id.clone();
        let checked = draft.members.contains(&id);
        row().key(format!("group-member-{id}")).role("checkbox").checked(checked)
            .label(entry.title.clone()).focusable(true).w_full().h(40.0).center_y().gap(8.0).px(8.0)
            .hover(tone("#eeeeee"))
            .child(conversation_avatar(chat, &entry.id, 26.0))
            .child(text(entry.title.clone()).font(type_::BODY).color(theme.text).grow(1.0).shrink().truncate())
            .child(text(if checked { "☑" } else { "☐" }).font(type_::BODY).color(theme.text))
            .on_press(move |chat: &mut Chat| {
                if let Some(draft) = &mut chat.group_draft {
                    if !draft.members.remove(&id) {
                        draft.members.insert(id.clone());
                    }
                }
            })
    });
    let can_create = !draft.name.text.trim().is_empty()
        && draft.name.text.trim().encode_utf16().count() <= 80 && draft.members.len() >= 2;
    let create = el().key("create-group").role("button").label("Create").focusable(can_create)
        .h(34.0).px(14.0).center().radius(7.0)
        .fill(tone(if can_create { "#171717" } else { "#888888" }))
        .child(text("Create").font(type_::LABEL).color(tone("#ffffff")));
    let create = if can_create { create.on_press(Chat::create_group) } else { create };
    let dialog = col().key("new-group-dialog").role("dialog").label("New group").modal(true, close)
        .w(448.0).padding(17.0).gap(12.0).radius(10.0)
        .fill(tone("#fafafa")).border(1.0, tone("#dedede"))
        .child(row().w_full().center_y().justify_between()
            .child(text("New group").font(type_::BODY).color(theme.text))
            .child(chrome_button("close-new-group", "Close", "×", theme, false, close)))
        .child(name)
        .child(text("Members").font(type_::LABEL).color(theme.text))
        .child(col().w_full().max_h(160.0).padding(3.0).radius(8.0).border(1.0, tone("#ddd"))
            .scroll(ScrollSpec::default()).children(members))
        .children(draft.error.as_ref().map(|error| text(error.clone()).font(type_::LABEL).color(theme.text_secondary)))
        .child(row().w_full().center_y().gap(8.0)
            .child(text("Pick 2 or more bots").font(type_::LABEL).color(theme.text_secondary).grow(1.0))
            .child(control("cancel-new-group", "Cancel", theme, false, close))
            .child(create));
    Some(el().key("new-group-scrim").absolute(0.0, 0.0).w_full().h_full().center()
        .fill(tone("#00000088")).child(dialog).raise())
}

pub(crate) fn view(chat: &Chat, cx: &mut Cx<Chat>) -> El {
    let theme = tok::theme(false);
    let divider = || el().w(1.0).h_full().fill(tone("#dfdfdf"));
    let horizontal_rule = || el().w_full().h(1.0).fill(tone("#dfdfdf"));
    let mut workspace = row().w_full().grow(1.0).shrink().min_h(0.0)
        .fill(tone(WORKSPACE_BG));
    if chat.sidebar {
        let rail = col().key("workspace-navigation").w(RAIL_WIDTH).h_full()
            .center_y().gap(8.0).py(8.0).fill(tone(SIDEBAR_BG))
            .child(chrome_button(
                "rail-conversations", "Hide conversations sidebar", "▤", theme, true,
                |chat| chat.sidebar = false,
            ))
            .child(chrome_button(
                "rail-activity", "Activity", "≡", theme,
                chat.inspector && chat.inspector_tab == InspectorTab::Activity,
                |chat| {
                    chat.set_inspector(true);
                    chat.set_inspector_tab(InspectorTab::Activity);
                },
            ))
            .child(el().grow(1.0))
            .child(chrome_button(
                "rail-settings", "Settings", "⚙", theme,
                chat.inspector && chat.inspector_tab == InspectorTab::Settings,
                |chat| {
                    chat.set_inspector(true);
                    chat.set_inspector_tab(InspectorTab::Settings);
                },
            ));
        workspace = workspace.child(rail).child(divider()).child(sidebar(chat, theme)).child(resize_divider(chat, crate::settings::Pane::Sidebar));
    }
    let centerpiece = if let Some(file) = chat.active_preview.and_then(|index| chat.file_previews.get(index)) {
        el().w_full().grow(1.0).min_h(0.0).padding(12.0)
            .child(text(file.body.clone()).font(type_::BODY.mono()).selectable(true).color(theme.text).w_full())
            .scroll(ScrollSpec::default())
    } else {
        conversation(chat, theme)
    };
    workspace = workspace.child(centerpiece);
    if chat.inspector {
        workspace = workspace.child(resize_divider(chat, crate::settings::Pane::Inspector)).child(inspector(chat, theme));
    }

    col().w_full().h_full().fill(tone(WORKSPACE_BG))
        .child(titlebar(chat, theme, cx.titlebar_inset()))
        .child(horizontal_rule())
        .child(workspace)
        .child(horizontal_rule())
        .child(status_bar(chat, theme))
        .children(session_view::overlays(chat, session_view::palette::pal(false), cx))
        .children(bot_dialog(chat, theme))
        .children(group_dialog(chat, theme))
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
        for key in ["send", "toggle-project-terminal", "load-older-history"] {
            let ([x, y, w, h], _) = ui.presented(key).unwrap();
            assert!(x >= left && x + w <= left + width, "{key} does not fit horizontally");
            assert!(y >= top && y + h <= top + height, "{key} does not fit vertically");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sends_to_the_member_selected_in_the_native_reply_menu() {
        let (requests, incoming) = std::sync::mpsc::channel();
        let mut chat = Chat::default();
        chat.conversation = "group-test".into();
        chat.checking_model = false;
        chat.requests = Some(requests);
        chat.conversations = serde_json::from_value(serde_json::json!([
            {"id": "bot-review", "title": "Review"},
            {"id": "bot-build", "title": "Build"},
            {"id": "group-test", "title": "Crew", "members": ["bot-review", "bot-build"]}
        ])).unwrap();
        chat.draft = rune::TextEdit::new("Check this");
        let mut ui = rune::Runtime::new(chat, view, (1266.0, 794.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        let (x, y) = ui.find("group-reply-picker").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_up(x, y);
        ui.frame(0.016);
        assert!(ui.popup_menu().is_some());
        ui.resolve_popup(Some("bot-build")).unwrap();
        ui.frame(0.032);
        ui.state.send();
        assert!(matches!(incoming.try_recv(), Ok(crate::bridge::Request::GroupChat { text, member })
            if text == "Check this" && member == "bot-build"));
    }

    #[test]
    fn opens_and_cancels_the_new_bot_dialog() {
        let mut ui = rune::Runtime::new(Chat::default(), view, (1266.0, 794.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        let (x, y) = ui.find("new-bot").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_up(x, y);
        ui.frame(0.016);
        assert!(ui.find("new-bot-dialog").is_some());
        assert!(ui.find("bot-name").is_some());
        assert!(ui.state.bot_draft.is_some());
        let (x, y) = ui.find("cancel-new-bot").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_up(x, y);
        ui.frame(0.032);
        assert!(ui.state.bot_draft.is_none());
    }

    #[test]
    fn shows_activity_time_only_for_conversations_with_a_timestamp() {
        let mut chat = Chat::default();
        chat.conversations = serde_json::from_value(serde_json::json!([
            {"id": "recent", "title": "Recent", "lastAtMs": crate::unix_time_millis()},
            {"id": "older", "title": "Older", "lastAt": "2026-11-29T01:00:00Z"}
        ])).unwrap();
        let mut ui = rune::Runtime::new(chat, view, (1266.0, 794.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        assert!(ui.find("conversation-age-recent").is_some());
        assert!(ui.find("conversation-older").is_some());
        assert!(ui.find("conversation-age-older").is_none());
    }

    #[test]
    fn project_controls_collapse_with_the_project_section() {
        let mut ui = rune::Runtime::new(Chat::default(), view, (1266.0, 794.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        assert!(ui.find("open-project").is_some());
        assert!(ui.find("project-all").is_some());
        let (x, y) = ui.find("toggle-projects").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_up(x, y);
        ui.frame(0.016);
        assert!(ui.find("open-project").is_none());
        assert!(ui.find("project-all").is_none());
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
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 305.0);

        let (x, y) = ui.find("resize-inspector").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_move(x - 15.0, y);
        ui.frame(0.032);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 345.0);
        ui.state.apply_project_selection(Some(7));
        ui.frame(0.048);
        ui.pointer_up(x - 15.0, y);
        ui.frame(0.064);
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 275.0);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 330.0);
        ui.state.apply_project_selection(Some(4));
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 305.0);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 330.0);
    }
}
