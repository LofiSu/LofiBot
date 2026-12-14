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
            Self::Idle => "空闲",
            Self::Working => "工作中",
            Self::Waiting => "需要审批",
            Self::Done => "已完成",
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
        .radius(size * 0.5)
        .clip_rounded(size * 0.5)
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

fn conversation_avatar(chat: &Chat, session: &str, label: &str, size: f32) -> El {
    let index = session.bytes().fold(0usize, |sum, byte| sum + byte as usize) % 4;
    avatar(chat.avatars.as_ref().map(|images| &images.states[index]), label, size)
}

fn display_status(status: &str) -> String {
    if status == "Checking model…" {
        "正在检查模型…".into()
    } else if status == "Ready" {
        "就绪".into()
    } else if status.starts_with("Needs approval") {
        status.replacen("Needs approval", "需要审批", 1).replace(": ", "：")
    } else if status == "Working on task" {
        "任务处理中".into()
    } else {
        status.to_owned()
    }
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
        .fill(if active { tone("#dedede") } else { tone("#f1f1f1") })
        .hover(tone("#e5e5e5"))
        .child(text(title).font(type_::LABEL).color(theme.text))
        .on_press(action)
}

fn tab_control(
    key: &'static str,
    title: &'static str,
    theme: Theme,
    active: bool,
    action: impl Fn(&mut Chat) + 'static,
) -> El {
    el().key(key)
        .role("tab")
        .label(title)
        .focusable(true)
        .h(34.0)
        .px(11.0)
        .center()
        .radius(17.0)
        .fill(if active { tone("#e9e9e9") } else { tone("#fdfdfd") })
        .hover(tone("#f0f0f0"))
        .child(text(title).font(type_::LABEL).color(theme.text))
        .on_press(action)
}

fn round_control(key: &'static str, label: &'static str, action: impl Fn(&mut Chat) + 'static) -> El {
    el().key(key).role("button").label(label).focusable(true)
        .w(if label.chars().count() > 1 { 58.0 } else { 34.0 }).h(34.0).center().radius(17.0)
        .fill(tone("#ffffff")).border(1.0, tone("#e9e9e9"))
        .hover(tone("#f5f5f5"))
        .child(text(label).font(type_::TITLE).color(tone("#252525")))
        .on_press(action)
}

fn icon_control(
    key: &'static str,
    label: &'static str,
    glyph: &'static str,
    action: impl Fn(&mut Chat) + 'static,
) -> El {
    el().key(key).role("button").label(label).focusable(true)
        .w(34.0).h(34.0).center().radius(17.0)
        .fill(tone("#ffffff")).border(1.0, tone("#e9e9e9"))
        .hover(tone("#f5f5f5"))
        .child(text(glyph).font(type_::TITLE).color(tone("#252525")))
        .on_press(action)
}

fn sidebar(chat: &Chat, theme: Theme) -> El {
    let mut roster = col().w_full().gap(5.0);
    let pinned_avatar = el().w(56.0).h(56.0).child(main_avatar(chat, 56.0))
        .child(el().absolute(38.0, 38.0).w(20.0).h(20.0).center().radius(10.0)
            .fill(tone("#f5a623")).child(text("★").font(type_::LABEL).color(tone("#ffffff"))));
    let pinned_bot = el().key("sidebar-pinned-bot").role("button")
        .label("LofiBot，主 Bot").focusable(true)
        .w(95.0).padding(10.0).center().gap(5.0).radius(14.0).fill(tone("#e5e5e5"))
        .child(pinned_avatar)
        .child(text("LofiBot").font(type_::BODY).color(theme.text))
        .on_press(Chat::toggle_inspector);
    roster = roster.child(el().key("pinned-bot-group").role("group").label("已置顶的 Bot").a11y_hidden());
    roster = roster.child(row().w_full().center().child(pinned_bot));
    if !chat.fixture && chat.projects_open {
        roster = roster.child(text("项目").font(type_::LABEL).color(theme.text_secondary));
        roster = roster.child(el().key("open-project").role("button").label("打开文件夹")
            .focusable(true).padding(9.0).radius(8.0).fill(tone("#f1f1f1"))
            .child(text("打开文件夹").font(type_::LABEL).color(theme.text))
            .on_press_tx(Chat::choose_project));
        roster = roster.child(control("project-all", "全部会话", theme,
            chat.selected_project.is_none(), |chat| chat.select_project(None)));
        for project in chat.projects.iter().flat_map(|catalog| catalog.projects()) {
            let id = project.id;
            let name = project.root.file_name().unwrap_or(project.root.as_os_str()).to_string_lossy().into_owned();
            roster = roster.child(el().key(format!("project-{id}")).role("button").label(name.clone())
                .focusable(true).padding(9.0).radius(8.0)
                .fill(tone(if chat.selected_project == Some(id) { "#dedede" } else { "#f1f1f1" }))
                .child(text(name).font(type_::LABEL).color(theme.text))
                .on_press(move |chat: &mut Chat| chat.select_project(Some(id))));
        }
        if let Some(error) = &chat.project_error {
            roster = roster.child(text(error.clone()).font(type_::LABEL).color(theme.text_secondary));
        }
    }
    roster = roster.child(text("Bot 列表").font(type_::LABEL).color(theme.text_secondary));
    for session in &chat.conversations {
        let project = chat.projects.as_ref().and_then(|catalog| catalog.project_for(&session.id));
        if chat.selected_project.is_some() && project.map(|project| project.id) != chat.selected_project {
            continue;
        }
        if !session.title.to_lowercase().contains(&chat.search.text.to_lowercase()) { continue; }
        let id = session.id.clone();
        let active = id == chat.conversation;
        roster = roster.child(el().key(format!("conversation-{id}"))
            .w_full().h(58.0).px(9.0).radius(11.0)
            .fill(if active { tone("#e5e5e5") } else { tone("#f7f7f7") })
            .focusable(!chat.busy).role("button").label(session.title.clone())
            .child(row().center_y().gap(9.0)
                .child(conversation_avatar(chat, &session.id, &session.title, 30.0))
                .child(text(session.title.clone()).font(type_::LABEL).color(theme.text).truncate().grow(1.0).min_w(0.0)))
            .on_press(move |chat: &mut Chat| chat.open_conversation(id.clone())));
    }
    col().key("desktop-sidebar")
        .w(chat.pane_width(crate::settings::Pane::Sidebar))
        .h_full()
        .padding(12.0)
        .gap(10.0)
        .fill(tone("#f7f7f7"))
        .child(row().w_full().center_y().gap(7.0)
            .child(el().grow(1.0))
            .child(icon_control("sidebar-search-toggle", "搜索", "⌕", |chat| {
                chat.search_open = !chat.search_open;
                if !chat.search_open { chat.search = rune::TextEdit::new(""); }
            }))
            .child(icon_control("sidebar-new", "新建 Bot", "+", Chat::new_conversation)))
        .children(chat.search_open.then(|| text_input(&chat.search, type_::BODY).key("session-search").label("搜索会话")
            .placeholder("搜索会话", theme.text_secondary).color(theme.text).h(36.0).px(12.0)
            .radius(18.0).fill(tone("#ffffff")).on_edit(|chat: &mut Chat| &mut chat.search)))
        .child(roster.grow(1.0).min_h(0.0).scroll(ScrollSpec::default()))
        .child(row().w_full().center_y().gap(10.0)
            .child(main_avatar(chat, 36.0))
            .child(row().w(160.0).h(48.0).center_y().px(14.0)
                .radius(24.0).fill(tone("#ffffff")).border(1.0, tone("#e9e9e9"))
                .child(el().key("sidebar-projects").role("button").label("连接应用").focusable(true)
                    .w_full().h_full().center_y()
                    .child(row().w_full().center_y().gap(8.0)
                        .child(text("连接应用").font(type_::BODY).color(theme.text))
                        .child(row().gap(3.0)
                            .child(el().w(18.0).h(18.0).center().radius(4.0).fill(tone("#f0f4ff"))
                                .child(text("◈").font(type_::LABEL).color(tone("#4285f4"))))
                            .child(el().w(18.0).h(18.0).center().radius(4.0).fill(tone("#e8f5e9"))
                                .child(text("31").font(type_::LABEL).color(tone("#34a853"))))
                            .child(el().w(18.0).h(18.0).center().radius(4.0).fill(tone("#f3f0ff"))
                                .child(text("N").font(type_::LABEL).color(tone("#5e35b1")))))
                    .on_press(|chat: &mut Chat| chat.projects_open = !chat.projects_open)))))
}

fn conversation(chat: &Chat, theme: Theme) -> El {
    let waiting = chat.busy || chat.approvals.pending.is_some();
    let transcript = session_view::read_only(
        chat,
        session_view::palette::pal(false),
        &chat.timeline.transcript.session,
        Some(&chat.timeline.transcript),
    );

    let viewing_active_project = chat.selected_project_contains_active_conversation();
    let status = if chat.reconnecting && viewing_active_project {
        chat.status.clone()
    } else if viewing_active_project {
        chat.connection_error.as_ref().unwrap_or(&chat.status).clone()
    } else {
        "请选择此项目中的会话，或新建一个会话。".into()
    };
    let displayed_status = display_status(&status);
    let input = text_input(&chat.draft, type_::BODY)
        .key("composer")
        .label("消息")
        .placeholder("给 LofiBot 发消息", theme.text_secondary)
        .color(theme.text)
        .grow(1.0).shrink().min_w(0.0)
        .h(30.0).px(7.0)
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
    let header = row().w_full().h(48.0).center()
        .child(el().w(116.0))
        .child(row().key("conversation-profile").role("button").label("查看对话详情")
            .focusable(true).w(112.0).center_y().gap(7.0).px(12.0).h(38.0)
            .radius(19.0).fill(tone("#ffffff"))
            .child(main_avatar(chat, 22.0))
            .child(text("LofiBot").font(type_::BODY).color(theme.text))
            .on_press(Chat::toggle_inspector))
        .child(row().w(116.0).center_y().justify_end().gap(8.0)
            .children(terminal_toggle)
            .child(el().key("conversation-share").role("button").label("分享").focusable(true)
                .w(64.0).h(36.0).center().radius(18.0)
                .fill(tone("#ffffff")).border(1.0, tone("#e9e9e9"))
                .hover(tone("#f5f5f5"))
                .child(text("分享").font(type_::BODY).color(theme.text))));
    col().key("desktop-conversation").grow(1.0).shrink().min_w(0.0).h_full().gap(12.0)
        .child(header)
        .children(chat.can_load_older_history().then(|| row().w_full().center()
            .child(control("load-older-history", "加载更早消息", theme, false, Chat::load_older_history))))
            .children(chat.history_pager.pending.is_some().then(|| row().w_full().center()
            .child(text("正在加载更早消息…").font(type_::LABEL).color(theme.text_secondary))))
        .child(transcript.grow(1.0).shrink().min_h(0.0))
        .child(col().w_full().gap(6.0).padding(14.0)
            .children((displayed_status != "就绪").then(|| {
                text(displayed_status.clone())
                    .key("status")
                    .font(type_::LABEL)
                    .color(theme.text_secondary)
            }))
            .children(chat.can_reconnect().then(||
                control("reconnect-agent", "重新连接", theme, true, Chat::reconnect)))
            .children(chat.interrupted_send_notice().filter(|_| viewing_active_project)
                .map(|message| text(message).font(type_::LABEL).color(theme.text_secondary)))
            .children(chat.cancellation.notice.as_ref()
                .map(|message| text(message.clone()).font(type_::LABEL).color(theme.text_secondary)))
            .children(chat.history_pager.error.as_ref().map(|message| {
                text(message.clone()).font(type_::LABEL).color(theme.text_secondary)
            }))
            .children(chat.draft_error.or(chat.draft_save_failed.then_some("草稿保存失败。"))
                .map(|message| text(message).font(type_::LABEL).color(theme.text_secondary)))
            .children(recovered_drafts(chat, theme))
            .child(row().w_full().h(44.0).center_y().gap(7.0).px(8.0)
                .radius(22.0).fill(tone("#ffffff")).border(1.0, tone("#e5e5e5"))
                .child(el().key("composer-attach").role("button").label("添加附件").focusable(true)
                    .w(28.0).h(28.0).center().radius(14.0).fill(tone("#f3f3f3"))
                    .child(text("+").font(type_::TITLE).color(theme.text_secondary)))
                .child(input)
                .children(chat.can_cancel_active_task().then(||
                    control("stop-task", "停止任务", theme, false, Chat::cancel_active_task)))
                .child(el().key("composer-voice").role("button").label("开始语音输入")
                    .focusable(true).w(28.0).h(28.0).center().radius(14.0)
                    .fill(tone("#f3f3f3"))
                    .child(text("🎙").font(type_::BODY).color(theme.text_secondary)))
                .child(el().key("send").role("button").label(if waiting { "工作中…" } else if chat.requires_resend_confirmation() { "再次发送" } else { "发送" })
                    .focusable(chat.can_send()).w(30.0).h(30.0).center().radius(15.0)
                    .fill(if chat.can_send() { tone("#202020") } else { tone("#e5e5e5") })
                    .child(text(if waiting { "…" } else { "▂▆█▆▂" }).font(type_::LABEL).color(tone("#ffffff")))
                    .on_press(Chat::submit_draft).disabled(!chat.can_send()))))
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
        let label = if preview.is_empty() { "复制恢复的草稿" } else { &preview };
        items = items.child(el().key(format!("copy-recovered-draft-{generation}"))
            .role("button").label(format!("复制恢复的草稿：{label}")).focusable(true)
            .w_full().h(28.0).px(6.0).radius(7.0).fill(tone("#f1f1f1"))
            .child(text(label.to_owned()).font(type_::LABEL).color(theme.text))
            .on_press_tx(move |chat: &mut Chat, tx| {
                if let Some(draft) = chat.draft_recovery.entries.iter().find(|draft| draft.generation == generation) {
                    tx.copy(draft.text.clone());
                }
            }));
    }
    Some(col().w_full().gap(4.0)
        .child(text("恢复的草稿 · 选择以复制").font(type_::LABEL).color(theme.text_secondary))
        .child(items.max_h(100.0).scroll(ScrollSpec::default())))
}

fn approval_panel(chat: &Chat, theme: Theme) -> El {
    let available = !chat.approvals.unavailable && !chat.busy && !chat.checking_model
        && chat.approvals.pending.is_none() && chat.project_events.is_none();
    let mut panel = col().key("approval-panel").w_full().gap(8.0)
        .child(text("审批").font(type_::LABEL).color(theme.text_secondary));
    if let Some(notice) = &chat.approvals.notice {
        panel = panel.child(text(notice.clone()).font(type_::LABEL).color(theme.text).w_full());
    }
    if chat.approvals.pending.is_some() {
        panel = panel.child(text("正在更新审批…").font(type_::LABEL).color(theme.text_secondary));
    } else if chat.approvals.loaded && chat.approvals.entries.is_empty() {
        panel = panel.child(text("没有待处理审批").font(type_::LABEL).color(theme.text_secondary));
    }
    if available {
        panel = panel.child(control("refresh-approvals", "刷新", theme, false, Chat::refresh_approvals));
    }
    for approval in &chat.approvals.entries {
        let mut card = col().key(format!("approval-{}", approval.approval_id))
            .w_full().gap(6.0).padding(9.0).radius(9.0).fill(tone("#f1f1f1"))
            .child(text(approval.task_title.clone()).font(type_::BODY).color(theme.text).w_full())
            .child(text(approval.requested_at.clone()).font(type_::LABEL).color(theme.text_secondary).w_full())
            .child(text(approval.question.clone()).font(type_::BODY).color(theme.text).w_full());
        if approval.action != approval.question {
            card = card.child(text(approval.action.clone()).font(type_::LABEL).color(theme.text_secondary).w_full());
        }
        if approval.paused {
            card = card.child(text("请先恢复任务，再进行决定。").font(type_::LABEL).color(theme.text_secondary));
        } else if available {
            let mut can_approve = true;
            if let Some(note) = chat.approvals.notes.get(&approval.note_key()) {
                let note_key = approval.note_key();
                can_approve = !note.text.trim().is_empty() && note.text.trim().encode_utf16().count() <= 300;
                card = card.child(text_input(note, type_::BODY)
                    .key(format!("approval-note-{}", approval.approval_id))
                    .label("补充说明")
                    .placeholder("补充说明（最多 300 个字符）", theme.text_secondary)
                    .w_full().h(38.0)
                    .on_edit(move |chat: &mut Chat| chat.approvals.notes.entry(note_key.clone()).or_insert_with(|| rune::TextEdit::new(""))));
            }
            let mut actions = row().gap(8.0);
            for (decision, label) in [(Decision::Approved, "批准"), (Decision::Denied, "拒绝")] {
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
            ContinuationDecision::Approved => "已批准",
            ContinuationDecision::Denied => "已拒绝",
            ContinuationDecision::Dismissed => "已忽略",
        };
        let status = match item.state {
            ContinuationState::Queued => "续跑已排队",
            ContinuationState::Retrying => "续跑等待重试",
            ContinuationState::Running => "续跑进行中",
            ContinuationState::Completed => "审批处理完成",
            ContinuationState::Failed => "审批处理失败",
        };
        panel = panel.child(col().key(format!("continued-{}-{}", item.task_id, item.approval_id))
            .w_full().gap(6.0).padding(9.0).radius(9.0).fill(tone("#f1f1f1"))
            .child(text(format!("{decision} · {}", item.task_id)).font(type_::BODY).color(theme.text).w_full())
            .child(text(status).font(type_::LABEL).color(theme.text_secondary).w_full()));
    }
    panel
}

fn project_files_panel(chat: &Chat, theme: Theme) -> El {
    let caption = |message: String| text(message).font(type_::LABEL).color(theme.text_secondary).w_full().wrap();
    let mut panel = col().key("project-files").w_full().gap(8.0);
    let Some(project_id) = chat.selected_project else {
        return panel.child(caption("请选择项目以浏览文件。".into()));
    };
    if let Some(error) = &chat.file_error {
        return panel.child(caption(error.clone()))
            .child(control("retry-project-files", "重试", theme, false, Chat::open_project_files));
    }
    let Some(files) = &chat.files else {
        return panel;
    };
    let directory = if files.path.as_os_str().is_empty() {
        "项目根目录".into()
    } else {
        files.path.to_string_lossy().into_owned()
    };
    panel = panel.child(caption(directory));
    if let Some(parent) = files.path.parent().map(std::path::Path::to_path_buf) {
        panel = panel.child(control("file-parent", "上级文件夹", theme, false, move |chat| {
            if chat.selected_project == Some(project_id) && let Some(files) = &mut chat.files {
                files.open(parent.clone());
            }
        }));
    } else if files.error.is_some() {
        panel = panel.child(control("reload-project-files", "重试", theme, false, |chat| {
            chat.files = None;
            chat.open_project_files();
        }));
    }
    if files.loading {
        panel = panel.child(caption("正在加载文件…".into()));
    }
    if let Some(error) = &files.error {
        panel = panel.child(caption(error.clone())).child(control("reload-project-folder", "重新加载文件夹", theme, false, move |chat| {
            if chat.selected_project == Some(project_id) && let Some(files) = &mut chat.files {
                files.open(files.path.clone());
            }
        }));
    }
    if let Some((path, result)) = &files.preview {
        let mut preview = col().key("file-preview").w_full().gap(6.0)
            .child(control("close-file-preview", "关闭预览", theme, false, move |chat| {
                if chat.selected_project == Some(project_id) && let Some(files) = &mut chat.files {
                    files.preview = None;
                }
            }))
            .child(caption(path.to_string_lossy().into_owned()));
        match result {
            Ok(InspectionPreview::Code(_)) => {
                let palette = session_view::palette::pal(false);
                preview = preview.grow(1.0).min_h(0.0).child(
                    inspection_preview::view(chat, palette, project_id, path, None)
                        .grow(1.0).min_h(0.0),
                );
            }
            Ok(InspectionPreview::Raw(Preview::Text(_))) => {
                preview = preview.child(caption("空文件".into()));
            }
            Ok(InspectionPreview::Raw(Preview::Binary)) => {
                preview = preview.child(caption("二进制文件，无法预览文本。".into()));
            }
            Ok(InspectionPreview::Raw(Preview::TooLarge)) => {
                preview = preview.child(caption("文件超过 512 KiB 预览限制。".into()));
            }
            Ok(InspectionPreview::Diff(_)) => unreachable!("file previews do not produce diffs"),
            Err(error) => preview = preview.child(caption(error.to_string())),
        }
        return panel.child(preview);
    }
    if files.entries.is_empty() && !files.loading && files.error.is_none() {
        panel = panel.child(caption("空文件夹".into()));
    }
    for (index, entry) in files.entries.iter().enumerate() {
        let name = entry.name.to_string_lossy().into_owned();
        let path = files.path.join(&entry.name);
        let key = format!("project-file-{project_id}-{index}-{path:?}");
        if entry.kind == EntryKind::Unsupported {
            panel = panel.child(caption(format!("{name} · 不可用")).key(key));
            continue;
        }
        let folder = entry.kind == EntryKind::Directory;
        let label = if folder { format!("{name}/") } else { name };
        panel = panel.child(el().key(key).role("button").label(label.clone()).focusable(!files.loading)
            .w_full().padding(6.0).radius(6.0).fill(tone("#f7f7f7")).hover(tone("#e5e5e5"))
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
        panel = panel.child(control("more-project-files", "加载更多", theme, false, move |chat| {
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
        return panel.child(caption("请选择项目以查看更改。".into()));
    };
    let revision = chat.changes_revision;
    if let Some(task) = &chat.task_changes {
        panel = panel.child(caption(format!("任务 {task} · 工作进程更改")));
    }
    let Some(git) = &chat.git else {
        let message = if chat.task_changes.is_some() {
            "此任务的本地工作进程检出不可用。"
        } else {
            "项目更改不可用。"
        };
        return panel.child(caption(message.into()));
    };
    if git.loading() {
        return panel.child(caption("正在读取 Git 更改…".into()));
    }
    if git.clean_filters_disabled && git.preview.as_ref().is_none_or(|preview| preview.side == ChangeView::Unstaged) {
        panel = panel.child(caption("Git 清理过滤器已禁用，工作区比较结果可能与 Git 不同。".into()));
    }
    if let Some(error) = &git.error {
        panel = panel.child(caption(error.clone()));
    }
    if let Some(preview) = &git.preview {
        panel = panel.child(control("close-git-preview", "返回更改", theme, false, move |chat| {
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
            ChangeView::Untracked => panel = panel.child(caption("未跟踪文件".into())),
            ChangeView::Conflict => panel = panel.child(caption("合并冲突 · 工作区文件".into())),
            _ => {}
        }
        return panel.child(match &preview.contents {
            Ok(InspectionPreview::Code(_) | InspectionPreview::Diff(_)) => {
                inspection_preview::view(
                    chat, session_view::palette::pal(false), project_id, path, Some(preview.side),
                ).grow(1.0).min_h(0.0)
            }
            Ok(InspectionPreview::Raw(Preview::Text(contents))) if contents.is_empty() => {
                caption("没有可显示的更改。".into())
            }
            Ok(InspectionPreview::Raw(Preview::Text(contents))) => {
                const DISPLAY_LIMIT: usize = 64 * 1024;
                let start = contents.floor_char_boundary(git.raw_offset.min(contents.len()));
                let end = contents.floor_char_boundary(start.saturating_add(DISPLAY_LIMIT).min(contents.len()));
                let mut page = col().w_full().gap(6.0)
                    .child(text(contents[start..end].to_owned()).key("git-preview-text")
                        .font(type_::MONO_CAPTION.mono()).color(theme.text).w_full().wrap().selectable(true));
                if end < contents.len() || start > 0 {
                    page = page.child(caption(format!("字节 {}–{}，共 {}。", start + 1, end, contents.len())));
                }
                if start > 0 {
                    let previous = contents.ceil_char_boundary(start.saturating_sub(DISPLAY_LIMIT));
                    page = page.child(control("previous-git-patch-page", "上一段补丁", theme, false, move |chat| {
                        if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                            git.raw_offset = previous;
                        }
                    }));
                }
                if end < contents.len() {
                    page = page.child(control("next-git-patch-page", "下一段补丁", theme, false, move |chat| {
                        if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                            git.raw_offset = end;
                        }
                    }));
                }
                page
            }
            Ok(InspectionPreview::Raw(Preview::Binary)) => caption("二进制或非 UTF-8 内容。".into()),
            Ok(InspectionPreview::Raw(Preview::TooLarge)) => caption("文件超过 512 KiB 预览限制。".into()),
            Err(error) => caption(error.to_string()),
        });
    }
    panel = panel.child(control("refresh-project-changes", "刷新", theme, false, move |chat| {
        if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
            git.refresh();
        }
    }));
    if git.changes.is_empty() && git.error.is_none() {
        panel = panel.child(caption("没有 Git 更改。".into()));
    }
    for change in git.changes.iter().take(git.shown) {
        let name = change.path.to_string_lossy();
        let side = if change.untracked { ChangeView::Untracked }
            else if change.conflicted { ChangeView::Conflict }
            else if change.unstaged.is_some() { ChangeView::Unstaged }
            else { ChangeView::Staged };
        let mut flags = Vec::new();
        if let Some(code) = change.staged {
            flags.push(format!("已暂存 {}", char::from(code)));
        }
        if let Some(code) = change.unstaged {
            flags.push(format!("未暂存 {}", char::from(code)));
        }
        if change.untracked {
            flags.push("未跟踪".into());
        }
        if change.conflicted {
            flags.push("冲突".into());
        }
        let label = format!("{name} · {}", flags.join(" · "));
        let path = change.path.clone();
        panel = panel.child(el().key(format!("git-file-{project_id}-{path:?}"))
            .role("button").label(label.clone()).focusable(true).w_full().padding(6.0).radius(6.0)
            .fill(tone("#f7f7f7")).hover(tone("#e5e5e5")).child(text(label).font(type_::LABEL).color(theme.text).w_full().wrap())
            .on_press(move |chat: &mut Chat| {
                if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                    git.show(path.clone(), side);
                }
            }));
    }
    if git.shown < git.changes.len() {
        panel = panel.child(control("more-git-changes", "加载更多", theme, false, move |chat| {
            if chat.selected_project == Some(project_id) && chat.changes_revision == revision && let Some(git) = &mut chat.git {
                git.more();
            }
        }));
    }
    panel
}

fn inspector(chat: &Chat, theme: Theme) -> El {
    let mut tabs = row()
        .key("inspector-tabs")
        .role("tablist")
        .label("对话详情")
        .w_full()
        .center()
        .gap(4.0);
    let mut project_tabs = row().w_full().center().gap(4.0);
    for (tab, key, label) in [
        (InspectorTab::Details, "details-tab", "动态"),
        (InspectorTab::Files, "files-tab", "资料库"),
    ] {
        let button = tab_control(key, label, theme, chat.inspector_tab == tab, move |chat| {
            chat.set_inspector_tab(tab);
            match tab {
                InspectorTab::Files => chat.open_project_files(),
                InspectorTab::Changes => chat.select_project_changes(),
                InspectorTab::Tasks => chat.refresh_tasks(),
                _ => {}
            }
        });
        tabs = tabs.child(button);
    }
    if chat.selected_project.is_some() {
        for (tab, key, label) in [
            (InspectorTab::Changes, "changes-tab", "更改"),
        ] {
            let button = tab_control(key, label, theme, chat.inspector_tab == tab, move |chat| {
                chat.set_inspector_tab(tab);
                if tab == InspectorTab::Changes {
                    chat.select_project_changes();
                }
            });
            project_tabs = project_tabs.child(button);
        }
    }
    let body = match chat.inspector_tab {
        InspectorTab::Details => col().w_full().gap(12.0)
            .child(text("例行任务").font(type_::LABEL).color(theme.text_secondary))
            .child(crate::task_catalog::TaskCatalog::details(&chat.tasks, theme))
            .child(text("电脑").font(type_::LABEL).color(theme.text_secondary))
            .child(row().key("computer-status-card").role("button").label(format!("Bot 的电脑 {}", chat.state.label())).focusable(true)
                .w_full().center_y().gap(10.0).padding(8.0).fill(tone("#ffffff"))
                .border(1.0, tone("#e9e9e9")).radius(12.0)
                .child(col().gap(3.0)
                    .child(text("Bot 的电脑").font(type_::BODY).color(theme.text))
                    .child(text(chat.state.label()).font(type_::LABEL).color(theme.text_secondary)))
                .child(el().grow(1.0))
                .child(el().w(64.0).h(44.0).center().radius(10.0).fill(tone("#eeeeee"))
                    .child(text("☾••").font(type_::LABEL).color(tone("#9a9a9a")))))
            .child(text("语音聊天").font(type_::LABEL).color(theme.text_secondary))
            .child(row().key("voice-status-card").w_full().center_y().gap(10.0).padding(8.0).fill(tone("#ffffff"))
                .border(1.0, tone("#e9e9e9")).radius(12.0)
                .child(text("语音").font(type_::BODY).color(theme.text))
                .child(el().grow(1.0))
                .child(el().role("combobox").label("语音").focusable(true)
                    .h(24.0).center_y().px(10.0).radius(8.0).fill(tone("#f6f6f6"))
                    .child(text("Liora⌄").font(type_::LABEL).color(theme.text_secondary))))
            .children((!chat.fixture).then(|| approval_panel(chat, theme))),
        InspectorTab::Activity => {
            let mut body = col().w_full().gap(7.0);
            for status in chat.turns.iter().flat_map(|turn| &turn.progress) {
                body = body.child(text(display_status(status)).font(type_::LABEL).color(theme.text_secondary).w_full());
            }
            if chat.turns.iter().all(|turn| turn.progress.is_empty()) {
                body = body.child(text("还没有任务事件").font(type_::LABEL).color(theme.text_secondary));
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
                .child(control("audio", if chat.audio { "声音已开启" } else { "声音已关闭" },
                    theme, chat.audio, Chat::toggle_audio));
            #[cfg(target_os = "macos")]
            let panel = panel.child(control("system-notifications",
                if chat.notifications { "通知已开启" } else { "通知已关闭" },
                theme, chat.notifications, Chat::toggle_notifications));
            if chat.settings_error {
                panel.child(text("桌面设置保存失败。").font(type_::LABEL).color(theme.text_secondary))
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
    col().key("desktop-inspector").w(chat.pane_width(crate::settings::Pane::Inspector)).h_full().padding(14.0).gap(12.0).fill(tone("#fdfdfd"))
        .child(row().w_full().center_y().gap(8.0)
            .child(round_control("inspector-settings", "⚙", |chat| chat.set_inspector_tab(InspectorTab::Settings)))
            .child(el().grow(1.0))
            .child(el().key("close-details").role("button").label("关闭").focusable(true)
                .w(38.0).h(38.0).center().radius(19.0)
                .fill(tone("#ffffff")).border(1.0, tone("#e9e9e9"))
                .hover(tone("#f5f5f5"))
                .child(text("×").font(type_::TITLE).color(theme.text))
                .on_press(|chat: &mut Chat| chat.set_inspector(false))))
        .child(col().w_full().center_y().gap(10.0).pt(12.0)
            .child(main_avatar(chat, 60.0))
            .child(text("LofiBot").font(type_::BODY).color(theme.text)))
        .child(tabs)
        .children(chat.selected_project.is_some().then_some(project_tabs))
        .child(body)
}

fn resize_divider(chat: &Chat, pane: crate::settings::Pane) -> El {
    use crate::settings::Pane;
    let (key, title, direction) = match pane {
        Pane::Sidebar => ("resize-sidebar", "调整项目侧栏大小", 1.0),
        Pane::Inspector => ("resize-inspector", "调整工作区详情大小", -1.0),
    };
    let project = chat.selected_project.unwrap_or_default();
    el().key(key).label(title).w(1.0).h_full().fill(tone("#e9e9e9")).hover(tone("#dcdcdc"))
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
    let theme = tok::theme(false);
    let workspace = row().w_full().h_full()
        .pt(cx.titlebar_inset().min(30.0))
        .fill(tone("#ffffff"))
        .child(sidebar(chat, theme))
        .child(resize_divider(chat, crate::settings::Pane::Sidebar))
        .child(conversation(chat, theme));
    let workspace = if chat.inspector {
        workspace.child(resize_divider(chat, crate::settings::Pane::Inspector)).child(inspector(chat, theme))
    } else {
        workspace
    };
    workspace.children(session_view::overlays(chat, session_view::palette::pal(false), cx))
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
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 328.0);

        let (x, y) = ui.find("resize-inspector").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_move(x - 15.0, y);
        ui.frame(0.032);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 335.0);
        ui.state.apply_project_selection(Some(7));
        ui.frame(0.048);
        ui.pointer_up(x - 15.0, y);
        ui.frame(0.064);
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 240.0);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 320.0);
        ui.state.apply_project_selection(Some(4));
        assert_eq!(ui.state.pane_width(Pane::Sidebar), 318.0);
        assert_eq!(ui.state.pane_width(Pane::Inspector), 320.0);
    }

    #[test]
    fn sidebar_exposes_search_and_project_controls() {
        let chat = Chat::default();
        let mut ui = rune::Runtime::new(chat, view, (920.0, 600.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        assert!(ui.find("sidebar-search-toggle").is_some());
        assert!(ui.find("sidebar-new").is_some());
        assert!(ui.find("sidebar-pinned-bot").is_some());
        assert!(ui.find("sidebar-projects").is_some());
        assert!(ui.find("conversation-share").is_some());
        assert!(ui.find("inspector-settings").is_some());
        assert!(ui.find("inspector-tabs").is_some());
        assert!(ui.find("computer-status-card").is_some());
        assert!(ui.find("voice-status-card").is_some());
        assert!(ui.find("recurring-tasks-card").is_some());
        assert!(ui.find("composer-attach").is_some());
        assert!(ui.find("send").is_some());
        assert!(ui.find("status").is_some());
        ui.state.status = "Ready".into();
        ui.state.checking_model = false;
        ui.frame(0.016);
        assert!(ui.find("status").is_none());
    }

    #[test]
    fn status_labels_follow_the_localized_workspace_language() {
        assert_eq!(display_status("Checking model…"), "正在检查模型…");
        assert_eq!(display_status("Ready"), "就绪");
        assert_eq!(display_status("Needs approval: review"), "需要审批：review");
        assert_eq!(display_status("Working on task"), "任务处理中");
    }
}
