use super::Chat;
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

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum InspectorTab {
    #[default]
    Details,
    Activity,
    Files,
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
    key: &'static str,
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

fn sidebar(chat: &Chat, theme: Theme) -> El {
    let mut roster = col().w_full().gap(6.0)
        .child(text("Conversations").font(type_::LABEL).color(theme.text_secondary));
    let query = chat.search.text.trim().to_lowercase();
    for session in &chat.conversations {
        if !session.title.to_lowercase().contains(&query) {
            continue;
        }
        let id = session.id.clone();
        let active = id == chat.conversation;
        roster = roster.child(row().key(format!("conversation-{id}"))
            .w_full().min_h(48.0).center_y().gap(9.0).padding(6.0).radius(10.0)
            .fill(if active { tone("#e1e1e1") } else { tone(SIDEBAR_BG) })
            .focusable(!chat.busy).role("button").label(session.title.clone())
            .child(main_avatar(chat, 32.0))
            .child(text(session.title.clone()).font(type_::BODY).color(theme.text).shrink().min_w(0.0))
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
        .w(SIDEBAR_WIDTH)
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
        .child(control("sidebar-inspector", "Workspace details", theme, false, |chat| {
            chat.inspector = !chat.inspector;
        }))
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
    let conversation_title = conversation_title(chat, &chat.conversation);
    let input = rune_kit::TextArea::new(&chat.draft)
        .label("Message")
        .description("Press Command or Control and Enter to send")
        .placeholder("Message LofiBot")
        .width(None)
        .auto_grow(2, 6)
        .plain()
        .on_edit(|state: &mut Chat| &mut state.draft)
        .on_submit(|state: &mut Chat, _| state.draft.insert("\n"))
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
    let can_send = !chat.busy && !chat.checking_model && !chat.draft.text.trim().is_empty();
    let send = el().key("send").role("button")
        .label(if chat.busy { "Working" } else { "Send" })
        .focusable(can_send).w(32.0).h(32.0).center().radius(16.0)
        .fill(if can_send { tone("#242424") } else { tone("#8f8f8f") })
        .child(text(if chat.busy { "…" } else { "↑" }).font(type_::BODY).color(tone("#ffffff")));
    let send = if can_send { send.on_press(Chat::send) } else { send };
    let column = col().key("conversation-column").w_full().max_w(762.0).h_full().gap(12.0)
        .child(transcript.grow(1.0).shrink().min_h(0.0))
        .child(col().w_full().gap(6.0).padding(16.0)
            .child(col().key("conversation-composer-box").w_full().min_h(94.0).padding(6.0).gap(4.0)
                .radius(14.0).fill(tone("#ffffff")).border(1.0, tone("#dddddd"))
                .child(row().w_full().child(input))
                .child(row().key("composer-toolbar").w_full().center_y().gap(5.0).px(4.0)
                    .child(text("Replies: LofiBot").font(type_::LABEL).color(theme.text_secondary))
                    .child(el().grow(1.0))
                    .child(text(chat.model.as_deref().unwrap_or("No active model"))
                        .font(type_::LABEL).color(theme.text_secondary))
                    .child(send)))
            .child(row().w_full().center_y().gap(10.0).px(8.0)
                .child(text("Local").font(type_::LABEL).color(theme.text_secondary))
                .child(text(conversation_title).font(type_::LABEL).color(theme.text_secondary))
                .child(el().grow(1.0))
                .child(text(chat.connection_error.as_ref().unwrap_or(&chat.status).clone())
                    .key("status").font(type_::LABEL).color(theme.text_secondary))));
    row().key("desktop-conversation").grow(1.0).shrink().min_w(0.0).h_full()
        .center()
        .child(column)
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

fn inspector(chat: &Chat, theme: Theme) -> El {
    let mut tabs = row().w_full().center().gap(4.0);
    for (tab, key, label) in [
        (InspectorTab::Details, "details-tab", "Details"),
        (InspectorTab::Activity, "activity-tab", "Activity"),
        (InspectorTab::Files, "files-tab", "Files"),
        (InspectorTab::Settings, "settings-tab", "Settings"),
    ] {
        tabs = tabs.child(control(key, label, theme, chat.inspector_tab == tab, move |chat| {
            chat.inspector_tab = tab;
        }));
    }
    let mut body = match chat.inspector_tab {
        InspectorTab::Details => col().w_full().gap(9.0)
            .child(text("Current status").font(type_::LABEL).color(theme.text_secondary))
            .child(row().center_y().gap(10.0).padding(10.0).fill(tone(SIDEBAR_BG)).radius(9.0)
                .child(state_avatar(chat, chat.state, 31.0))
                .child(text(chat.state.label()).font(type_::BODY).color(theme.text)))
            .child(text(chat.model.as_deref().unwrap_or("No active model"))
                .key("active-model").font(type_::LABEL).color(theme.text_secondary).w_full()),
        InspectorTab::Activity => {
            let mut body = col().w_full().gap(10.0);
            for (index, turn) in chat.turns.iter().enumerate().rev() {
                if turn.started_at == 0 && turn.progress.is_empty() {
                    continue;
                }
                let status = match turn.completed_at {
                    Some(end) if turn.started_at > 0 => {
                        let elapsed = end.saturating_sub(turn.started_at);
                        let outcome = if turn.failed { "Failed" } else { "Completed" };
                        format!("{outcome} · {:.1}s", elapsed as f64 / 1000.0)
                    }
                    _ => String::from("Working"),
                };
                let mut activity = col().key(format!("activity-turn-{index}")).w_full().gap(5.0)
                    .child(row().w_full().center_y().gap(8.0)
                        .child(main_avatar(chat, 22.0))
                        .child(text("LofiBot").font(type_::BODY).color(theme.text))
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
        InspectorTab::Files => file_explorer(chat, theme),
        InspectorTab::Settings => col().w_full().gap(9.0)
            .child(control("audio", if chat.audio { "Sound on" } else { "Sound off" }, theme, chat.audio,
                |state| state.audio = !state.audio)),
    };
    if chat.inspector_tab == InspectorTab::Details
        && let Some(worktree) = chat.selected_worktree.and_then(|index| chat.worktrees.get(index))
    {
        body = body
            .child(text("Workspace").font(type_::LABEL).color(theme.text_secondary))
            .child(text(worktree.path.display().to_string()).font(type_::BODY).selectable(true).color(theme.text).w_full());
    }
    col().key("desktop-inspector").w(INSPECTOR_WIDTH).h_full().padding(14.0).gap(12.0).fill(tone(INSPECTOR_BG))
        .child(row().key("inspector-header").w_full().min_h(40.0).center_y().gap(9.0)
            .child(main_avatar(chat, 36.0))
            .child(col().grow(1.0).shrink().min_w(0.0).gap(3.0)
                .child(text(conversation_title(chat, &chat.conversation)).font(type_::BODY).color(theme.text))
                .child(text(chat.state.label()).font(type_::LABEL).color(theme.text_secondary)))
            .child(el().key("close-details").role("button").label("Close details").focusable(true)
                .w(28.0).h(28.0).center().radius(5.0).hover(tone("#e0e0e0"))
                .child(text("×").font(type_::BODY).color(theme.text_secondary))
                .on_press(|chat: &mut Chat| chat.inspector = false)))
        .child(tabs)
        .child(body.grow(1.0).min_h(0.0).scroll(ScrollSpec::default()))
}

// Workspace chrome dimensions in logical pixels.
const TOP_CHROME_HEIGHT: f32 = 36.0;
const RAIL_WIDTH: f32 = 39.0;
const SIDEBAR_WIDTH: f32 = 279.5;
const INSPECTOR_WIDTH: f32 = 335.5;
const STATUS_BAR_HEIGHT: f32 = 15.0;
const SIDEBAR_BG: &str = "#f5f5f5";
const INSPECTOR_BG: &str = "#fafafa";
const WORKSPACE_BG: &str = "#ffffff";

fn chrome_button(
    key: &'static str,
    title: &'static str,
    theme: Theme,
    selected: bool,
    action: impl Fn(&mut Chat) + 'static,
) -> El {
    el().key(key)
        .role("button")
        .label(title)
        .focusable(true)
        .h(28.0)
        .px(9.0)
        .center()
        .radius(5.0)
        .fill(if selected { tone("#e4e4e4") } else { Color::TRANSPARENT })
        .hover(tone("#e0e0e0"))
        .child(text(title).font(type_::LABEL).color(theme.text))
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
    let brand_width = if chat.sidebar { RAIL_WIDTH + SIDEBAR_WIDTH + 2.0 } else { 138.0 + leading_inset };
    let mut brand = row().w(brand_width).h_full().pl(10.0 + leading_inset).pr(10.0)
        .center_y().gap(5.0).fill(tone(SIDEBAR_BG))
        .child(main_avatar(chat, 21.0))
        .child(text("LofiBot").font(type_::LABEL).color(theme.text))
        .child(panel_toggle(
            "toggle-sidebar",
            if chat.sidebar { "Hide sidebar" } else { "Show sidebar" },
            false,
            |chat| chat.sidebar = !chat.sidebar,
        ));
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
                .child(main_avatar(chat, 20.0))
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
    let inspector_width = if chat.inspector { INSPECTOR_WIDTH + 1.0 } else { 81.0 };
    let inspector_controls = row().w(inspector_width).h_full().px(8.0).center_y().gap(3.0)
        .fill(tone(INSPECTOR_BG))
        .child(el().grow(1.0))
        .child(panel_toggle(
            "toggle-inspector",
            if chat.inspector { "Hide panel" } else { "Show panel" },
            true,
            |chat| chat.inspector = !chat.inspector,
        ));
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

pub(crate) fn view(chat: &Chat, cx: &mut Cx<Chat>) -> El {
    let theme = tok::theme(false);
    let divider = || el().w(1.0).h_full().fill(tone("#dfdfdf"));
    let horizontal_rule = || el().w_full().h(1.0).fill(tone("#dfdfdf"));
    let mut workspace = row().w_full().grow(1.0).shrink().min_h(0.0)
        .fill(tone(WORKSPACE_BG));
    if chat.sidebar {
        let rail = col().key("workspace-navigation").w(RAIL_WIDTH).h_full()
            .center_y().gap(8.0).py(8.0).fill(tone(SIDEBAR_BG))
            .child(chrome_button("rail-conversations", "▤", theme, true, |chat| {
                chat.sidebar = !chat.sidebar;
            }))
            .child(chrome_button("rail-activity", "≡", theme, false, |chat| {
                chat.inspector = true;
                chat.inspector_tab = InspectorTab::Activity;
            }))
            .child(el().grow(1.0))
            .child(chrome_button("rail-settings", "⚙", theme, false, |chat| {
                chat.inspector = true;
                chat.inspector_tab = InspectorTab::Settings;
            }));
        workspace = workspace.child(rail).child(divider()).child(sidebar(chat, theme)).child(divider());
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
        workspace = workspace.child(divider()).child(inspector(chat, theme));
    }

    col().w_full().h_full().fill(tone(WORKSPACE_BG))
        .child(titlebar(chat, theme, cx.titlebar_inset()))
        .child(horizontal_rule())
        .child(workspace)
        .child(horizontal_rule())
        .child(status_bar(chat, theme))
        .children(session_view::overlays(chat, session_view::palette::pal(false), cx))
}
