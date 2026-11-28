use super::{Chat, bridge::HistoryRole};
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

fn projects_section(chat: &Chat, theme: Theme) -> El {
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
        for (index, worktree) in chat.worktrees.iter().enumerate() {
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
            .fill(if active { tone("#e1e1e1") } else { tone("#f3f3f3") })
            .focusable(!chat.busy).role("button").label(session.title.clone())
            .child(main_avatar(chat, 32.0))
            .child(text(session.title.clone()).font(type_::BODY).color(theme.text).shrink().min_w(0.0))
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
                .fill(if state == chat.state { tone("#e1e1e1") } else { tone("#f3f3f3") })
                .child(state_avatar(chat, state, 32.0))
                .child(col().gap(2.0)
                    .child(text(state.name()).font(type_::BODY).color(theme.text))
                    .child(text(state.label()).font(type_::LABEL).color(theme.text_secondary))),
        );
    }
    col().key("desktop-sidebar")
        .w(281.0)
        .h_full()
        .padding(14.0)
        .gap(14.0)
        .fill(tone("#f3f3f3"))
        .child(text_input(&chat.search, type_::BODY)
            .key("session-search")
            .label("Search conversations")
            .placeholder("Search", theme.text_secondary)
            .color(theme.text)
            .w_full().h(32.0).px(10.0).radius(8.0).fill(tone("#e9e9e9"))
            .on_edit(|state: &mut Chat| &mut state.search))
        .child(roster.child(projects_section(chat, theme)).grow(1.0).min_h(0.0).scroll(ScrollSpec::default()))
        .child(control("sidebar-inspector", "Workspace details", theme, false, |chat| {
            chat.inspector = !chat.inspector;
        }))
}

fn reply_blocks(reply: &str, theme: Theme) -> El {
    let mut blocks = col().w_full().gap(8.0);
    for (index, part) in reply.split("```").enumerate() {
        let body = if index % 2 == 0 {
            part.trim()
        } else {
            part.split_once('\n').map_or(part, |(_, code)| code).trim_end()
        };
        if body.is_empty() {
            continue;
        }
        let block = text(body.to_owned())
            .font(if index % 2 == 0 { type_::BODY } else { type_::BODY.mono() })
            .selectable(true)
            .color(theme.text)
            .w_full();
        blocks = blocks.child(if index % 2 == 0 {
            block
        } else {
            el().w_full().padding(10.0).radius(7.0).fill(tone("#f5f5f5")).child(block)
        });
    }
    blocks
}

fn bubble(body: &str, user: bool, theme: Theme) -> El {
    let contents = if user {
        text(body.to_owned()).font(type_::BODY).selectable(true).color(theme.text)
    } else {
        reply_blocks(body, theme)
    };
    let bubble = el().shrink().min_w(0.0).max_w(512.0)
        .padding(11.0)
        .radius(13.0)
        .fill(if user { tone("#f3f3f3") } else { Color::TRANSPARENT })
        .child(contents);
    if user {
        row().w_full().child(el().grow(1.0)).child(bubble)
    } else {
        row().w_full().child(bubble)
    }
}

fn conversation(chat: &Chat, theme: Theme) -> El {
    let mut transcript = col().key("transcript").w_full().gap(10.0).px(15.0);
    for entry in chat.history.iter().flatten() {
        transcript = transcript.child(bubble(&entry.text, matches!(entry.role, HistoryRole::User), theme)
            .key(format!("history-{}", entry.id)));
    }
    for (index, turn) in chat.turns.iter().enumerate() {
        let mut messages = col().key(format!("turn-{index}")).w_full().gap(8.0)
            .child(bubble(&turn.prompt, true, theme));
        if !turn.reply.is_empty() || !turn.progress.is_empty() {
            let heading = if turn.progress.is_empty() {
                row().w_full().h(36.0).center_y().gap(8.0)
                    .child(main_avatar(chat, 24.0))
                    .child(text("LofiBot").font(type_::BODY).color(theme.text))
            } else {
                let action = if turn.expanded { "Hide turn details" } else { "Show turn details" };
                row().key(format!("turn-details-{index}"))
                    .role("button").label(action).focusable(true)
                    .w_full().h(36.0).center_y().gap(8.0).hover(tone("#f5f5f5"))
                    .child(main_avatar(chat, 24.0))
                    .child(text("LofiBot").font(type_::BODY).color(theme.text))
                    .child(text(action).font(type_::LABEL).color(theme.text_secondary))
                    .on_press(move |chat: &mut Chat| {
                        if let Some(turn) = chat.turns.get_mut(index) {
                            turn.expanded = !turn.expanded;
                        }
                    })
            };
            messages = messages.child(heading).child(el().w_full().h(1.0).fill(tone("#e3e3e3")));
        }
        if turn.expanded {
            for item in &turn.progress {
                messages = messages.child(text(item.clone()).font(type_::LABEL).color(theme.text_secondary));
            }
        }
        if !turn.reply.is_empty() {
            messages = messages.child(bubble(&turn.reply, false, theme));
        }
        if turn.failed {
            messages = messages.child(text("Request failed").font(type_::LABEL).color(tone("#a32a32")));
        }
        transcript = transcript.child(messages);
    }

    let conversation_title = chat.conversations.iter()
        .find(|conversation| conversation.id == chat.conversation)
        .map(|conversation| conversation.title.as_str())
        .unwrap_or("LofiBot");
    let input = text_input(&chat.draft, type_::BODY)
        .key("composer")
        .label("Message")
        .placeholder("Message LofiBot", theme.text_secondary)
        .color(theme.text)
        .grow(1.0).shrink().min_w(0.0)
        .h(40.0).px(9.0)
        .on_edit(|state: &mut Chat| &mut state.draft)
        .on_submit(|state: &mut Chat, _| state.send());
    col().key("desktop-conversation").grow(1.0).shrink().min_w(0.0).h_full().gap(12.0)
        .child(row().w_full().h(38.0).center_y().px(8.0)
            .child(row().key("conversation-profile").role("button").label("LofiBot details")
                .focusable(true).center_y().gap(7.0).px(12.0).h(38.0)
                .radius(5.0).fill(tone("#f3f3f3"))
                .child(main_avatar(chat, 22.0))
                .child(text(conversation_title).key("conversation-title").font(type_::BODY).color(theme.text))
                .on_press(|state: &mut Chat| state.inspector = !state.inspector)))
        .child(transcript.grow(1.0).shrink().min_h(0.0).scroll(ScrollSpec::stick_bottom()))
        .child(col().w_full().gap(6.0).padding(14.0)
            .child(col().w_full().min_h(94.0).padding(6.0).gap(4.0)
                .radius(14.0).fill(tone("#ffffff")).border(1.0, tone("#dddddd"))
                .child(row().w_full().child(input))
                .child(row().w_full().center_y().gap(5.0)
                    .child(text("Replies: LofiBot").font(type_::LABEL).color(theme.text_secondary))
                    .child(el().grow(1.0))
                    .child(text(chat.model.as_deref().unwrap_or("No active model"))
                        .font(type_::LABEL).color(theme.text_secondary))
                    .child(control("send", if chat.busy { "Working…" } else { "Send" },
                        theme, !chat.busy && !chat.checking_model, Chat::send))))
            .child(row().w_full().center_y().gap(10.0).px(8.0)
                .child(text("Local").font(type_::LABEL).color(theme.text_secondary))
                .child(text(conversation_title).font(type_::LABEL).color(theme.text_secondary))
                .child(el().grow(1.0))
                .child(text(chat.connection_error.as_ref().unwrap_or(&chat.status).clone())
                    .key("status").font(type_::LABEL).color(theme.text_secondary))))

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
            .child(row().center_y().gap(10.0).padding(10.0).fill(tone("#f3f3f3")).radius(9.0)
                .child(state_avatar(chat, chat.state, 31.0))
                .child(text(chat.state.label()).font(type_::BODY).color(theme.text)))
            .child(text(chat.model.as_deref().unwrap_or("No active model"))
                .key("active-model").font(type_::LABEL).color(theme.text_secondary).w_full()),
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
    col().key("desktop-inspector").w(320.0).h_full().padding(14.0).gap(12.0).fill(tone("#f3f3f3"))
        .child(row().w_full().child(el().grow(1.0))
            .child(control("close-details", "Close", theme, false, |chat| chat.inspector = false)))
        .child(col().w_full().center_y().gap(10.0)
            .child(main_avatar(chat, 56.0))
            .child(text("LofiBot").font(type_::TITLE).color(theme.text)))
        .child(tabs)
        .child(body.grow(1.0).min_h(0.0).scroll(ScrollSpec::default()))
}

// Workspace chrome dimensions in logical pixels.
const TOP_CHROME_HEIGHT: f32 = 36.0;
const STATUS_BAR_HEIGHT: f32 = 24.0;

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

fn titlebar(chat: &Chat, theme: Theme) -> El {
    row().key("workspace-titlebar").w_full().h(TOP_CHROME_HEIGHT).px(10.0)
        .center_y().gap(5.0).fill(tone("#f7f7f7"))
        .child(main_avatar(chat, 21.0))
        .child(text("LofiBot").font(type_::LABEL).color(theme.text))
        .child(chrome_button("toggle-sidebar", "Sidebar", theme, chat.sidebar, |chat| {
            chat.sidebar = !chat.sidebar;
        }))
        .child(el().grow(1.0))
        .child(chrome_button("workspace-activity", "Activity", theme,
            chat.inspector && chat.inspector_tab == InspectorTab::Activity, |chat| {
                chat.inspector = true;
                chat.inspector_tab = InspectorTab::Activity;
            }))
        .child(chrome_button("workspace-settings", "Settings", theme,
            chat.inspector && chat.inspector_tab == InspectorTab::Settings, |chat| {
                chat.inspector = true;
                chat.inspector_tab = InspectorTab::Settings;
            }))
        .child(chrome_button("toggle-inspector", "Details", theme,
            chat.inspector && chat.inspector_tab == InspectorTab::Details, |chat| {
                if chat.inspector && chat.inspector_tab == InspectorTab::Details {
                    chat.inspector = false;
                } else {
                    chat.inspector = true;
                    chat.inspector_tab = InspectorTab::Details;
                }
            }))
}

fn status_bar(chat: &Chat, theme: Theme) -> El {
    let model = chat.model.as_deref().unwrap_or("No active model");
    row().key("workspace-statusbar").w_full().h(STATUS_BAR_HEIGHT)
        .center_y().justify_between().px(10.0).fill(tone("#f7f7f7"))
        .child(text(chat.state.label()).font(type_::LABEL).color(theme.text_secondary))
        .child(text(model).font(type_::LABEL).color(theme.text_secondary))
}

pub(crate) fn view(chat: &Chat, cx: &mut Cx<Chat>) -> El {
    let theme = tok::theme(false);
    let divider = || el().w(1.0).h_full().fill(tone("#dfdfdf"));
    let horizontal_rule = || el().w_full().h(1.0).fill(tone("#dfdfdf"));
    let mut workspace = row().w_full().grow(1.0).shrink().min_h(0.0)
        .fill(tone("#fdfdfd"));
    if chat.sidebar {
        let rail = col().key("workspace-navigation").w(39.0).h_full()
            .center_y().gap(8.0).py(8.0).fill(tone("#f3f3f3"))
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
    if chat.file_previews.is_empty() {
        workspace = workspace.child(centerpiece);
    } else {
        let mut tabs = row().key("file-tabstrip").w_full().h(38.0).center_y().gap(3.0).px(8.0)
            .child(chrome_button("conversation-tab", "Chat", theme, chat.active_preview.is_none(), |chat| {
                chat.active_preview = None;
            }));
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
        workspace = workspace.child(col().key("workspace-content").grow(1.0).shrink().min_w(0.0).h_full()
            .child(tabs)
            .child(el().w_full().h(1.0).fill(tone("#dedede")))
            .child(centerpiece));
    }
    if chat.inspector {
        workspace = workspace.child(divider()).child(inspector(chat, theme));
    }

    col().w_full().h_full().pt(cx.titlebar_inset()).fill(tone("#f7f7f7"))
        .child(titlebar(chat, theme))
        .child(horizontal_rule())
        .child(workspace)
        .child(horizontal_rule())
        .child(status_bar(chat, theme))
}
