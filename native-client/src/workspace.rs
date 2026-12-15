use crate::{
    bridge::{ClientState, Message, Request},
    ui,
};
use chrono::{DateTime, Datelike, Local};
use nsh_base::{
    MenuButtonItem, button, h_resizable, input, menu_button, resizable_panel, text_view, title_bar,
};
use nsh_core::element::{ClipboardWrite, ElementRef, ScrollEvent, SubmitBehavior};
use nsh_core::file_dialog::OpenDialog;
use nsh_core::prelude::*;
use std::sync::mpsc::Sender;

#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) enum PanelTab {
    #[default]
    Activity,
    Library,
}

fn avatar(size: f32) -> impl IntoElement {
    static PATH: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let path = PATH.get_or_init(|| {
        let bundled = std::env::current_exe().ok().and_then(|exe| {
            exe.parent()
                .map(|parent| parent.join("../Resources/lofibot.png"))
        });
        bundled
            .filter(|path| path.is_file())
            .unwrap_or_else(|| {
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("assets/lofibot.png")
            })
            .to_string_lossy()
            .into_owned()
    });
    image(path.clone())
        .w(px(size))
        .h(px(size))
        .rounded(px(size / 2.0))
}

pub(crate) fn view(
    state: Signal<ClientState>,
    draft: Signal<String>,
    tab: Signal<PanelTab>,
    commands: Sender<Request>,
) -> impl IntoElement {
    let search_open = signal(false);
    let search = signal(String::new());
    let inspector_open = signal(true);
    let management_open = signal(false);
    let show_suggestion = signal(true);
    let timeline_offset = signal(None::<Points>);
    let selected = computed(move || state.with(|s| s.selected.clone()));
    effect(move || selected.with(|_| timeline_offset.set(None)));
    let composer = element_ref();
    let chat_commands = commands.clone();
    let manage_commands = commands.clone();
    let left_resize = commands.clone();
    let right_resize = commands.clone();
    let save_media = commands.clone();
    nsh_core::element::view()
        .flex_1()
        .min_h(px(0.0))
        .child(
            nsh_core::element::view()
                .flex_1()
                .min_h(px(0.0))
                .style_when(
                    move || state.with(|s| s.image_preview.is_some()),
                    |style| style.hidden().invisible(),
                )
                .child(
                    h_resizable()
                        .flex_1()
                        .bg(ui::canvas())
                        .handle_class("bg-transparent group-hover:bg-border")
                        .handle_accessibility_label("调整分栏大小")
                        .disabled(move || !state.with(|s| s.ready))
                        .child(
                            resizable_panel()
                                .size(move || Some(px(state.with(|s| s.pane_widths.0))))
                                .min_size(px(200.0))
                                .max_size(Some(px(328.0)))
                                .fixed(true)
                                .on_resize(move |width: &Points| {
                                    let width = f32::from(*width).round() as u16;
                                    if left_resize.send(Request::ResizeSidebar(width)).is_ok() {
                                        state
                                            .update(|state| state.pane_widths.0 = f32::from(width));
                                    }
                                })
                                .child(sidebar(
                                    state,
                                    commands.clone(),
                                    search_open,
                                    search,
                                    management_open,
                                )),
                        )
                        .child(resizable_panel().min_size(px(232.0)).child({
                            let composer = composer.clone();
                            nsh_core::element::view()
                                .flex_1()
                                .child(when(management_open, move || {
                                    management(state, manage_commands.clone(), management_open)
                                }))
                                .child(when(
                                    move || !management_open.get(),
                                    move || {
                                        conversation(
                                            state,
                                            draft,
                                            composer.clone(),
                                            chat_commands.clone(),
                                            inspector_open,
                                            tab,
                                            timeline_offset,
                                        )
                                    },
                                ))
                        }))
                        .child(
                            resizable_panel()
                                .size(move || Some(px(state.with(|s| s.pane_widths.1))))
                                .min_size(px(224.0))
                                .max_size(Some(px(400.0)))
                                .fixed(true)
                                .visible(move || inspector_open.get() && !management_open.get())
                                .on_resize(move |width: &Points| {
                                    let width = f32::from(*width).round() as u16;
                                    if right_resize.send(Request::ResizeInspector(width)).is_ok() {
                                        state
                                            .update(|state| state.pane_widths.1 = f32::from(width));
                                    }
                                })
                                .child(when(
                                    move || inspector_open.get() && !management_open.get(),
                                    move || {
                                        inspector(
                                            state,
                                            tab,
                                            commands.clone(),
                                            inspector_open,
                                            management_open,
                                            show_suggestion,
                                            draft,
                                            composer.clone(),
                                        )
                                    },
                                )),
                        ),
                ),
        )
        .child(when(
            move || state.with(|s| s.image_preview.is_some()),
            move || {
                let marking = signal(false);
                let drawing = signal(Vec::<Vec<(f32, f32)>>::new());
                let dragging = signal(false);
                let file_name = move || {
                    state.with(|s| {
                        s.image_preview_path
                            .rsplit('/')
                            .next()
                            .unwrap_or_default()
                            .to_owned()
                    })
                };
                let back = element_ref();
                spawn({
                    let back = back.clone();
                    async move {
                        next_frame().await;
                        back.focus();
                    }
                });
                nsh_core::element::view()
                    .flex_1()
                    .min_h(px(0.0))
                    .bg(ui::canvas())
                    .on_key_down(move |event: &nsh_core::keyboard::KeyEvent| {
                        if event.key.as_str() == "Escape" {
                            state.update(|s| s.dismiss_preview());
                        }
                    })
                    .child(
                        nsh_core::element::view()
                            .h(px(60.0))
                            .flex_shrink_0()
                            .px_4()
                            .flex_row()
                            .items_center()
                            .gap_3()
                            .child(
                                text(file_name)
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .truncate()
                                    .text_color(ui::foreground())
                                    .text_size(px(14.0)),
                            )
                            .child(
                                text(move || state.with(|s| s.media_status.clone()))
                                    .text_color(ui::secondary()),
                            )
                            .child(
                                ui::pill("标注图片", move || {
                                    marking.update(|enabled| *enabled = !*enabled);
                                    dragging.set(false);
                                })
                                .style_when(marking, |style| style.bg(ui::selected())),
                            )
                            .child(when(marking, move || {
                                ui::pill("撤销标注", move || {
                                    drawing.update(|strokes| {
                                        strokes.pop();
                                    })
                                })
                                .disabled(move || drawing.with(|strokes| strokes.is_empty()))
                            }))
                            .child(ui::pill("下载媒体", {
                                let save_media = save_media.clone();
                                move || {
                                    let path =
                                        state.with_untracked(|s| s.image_preview_path.clone());
                                    let name =
                                        path.rsplit('/').next().unwrap_or_default().to_owned();
                                    let save_media = save_media.clone();
                                    spawn(async move {
                                        let dialog = OpenDialog::folders()
                                            .title("选择图片保存位置")
                                            .button_label("保存");
                                        match pick_paths(dialog).await {
                                            Ok(Some(paths)) => {
                                                let Some(directory) = paths.into_iter().next()
                                                else {
                                                    return;
                                                };
                                                let destination = directory.join(name);
                                                if save_media
                                                    .send(Request::SaveMedia(path, destination))
                                                    .is_err()
                                                {
                                                    state.update(|s| {
                                                        s.media_status = "无法保存图片".into()
                                                    });
                                                }
                                            }
                                            Ok(None) => {}
                                            Err(_) => state.update(|s| {
                                                s.media_status = "无法打开保存窗口".into()
                                            }),
                                        }
                                    });
                                }
                            }))
                            .child(
                                ui::pill("返回聊天", move || {
                                    state.update(|s| s.dismiss_preview())
                                })
                                .element_ref(&back),
                            ),
                    )
                    .child(
                        nsh_core::element::view()
                            .relative()
                            .flex_1()
                            .min_h(px(0.0))
                            .child(
                                image(move || {
                                    state.with(|s| {
                                        s.image_preview.clone().unwrap_or_else(|| "".into())
                                    })
                                })
                                .label(move || SharedString::from(file_name()))
                                .w_full()
                                .h_full()
                                .object_fit(nsh_core::ResizeMode::Contain),
                            )
                            .child(crate::markup::overlay(marking, drawing, dragging)),
                    )
            },
        ))
}

fn sidebar(
    state: Signal<ClientState>,
    commands: Sender<Request>,
    search_open: Signal<bool>,
    search: Signal<String>,
    management_open: Signal<bool>,
) -> impl IntoElement {
    let visible = computed(move || {
        let query = search.with(|query| query.trim().to_lowercase());
        state.with(|s| {
            s.conversations
                .iter()
                .filter(|c| {
                    if query.is_empty() {
                        return c.id != "local";
                    }
                    c.title.to_lowercase().contains(&query)
                        || c.preview
                            .as_ref()
                            .is_some_and(|preview| preview.to_lowercase().contains(&query))
                })
                .cloned()
                .collect::<Vec<_>>()
        })
    });
    let create_new = commands.clone();
    let open_conversation = commands.clone();
    let search_input = element_ref();
    let open_search = {
        let search_input = search_input.clone();
        move || {
            if search_open.get_untracked() {
                search_open.set(false);
                search.set(String::new());
            } else {
                search_open.set(true);
                let search_input = search_input.clone();
                spawn(async move {
                    next_frame().await;
                    search_input.focus();
                });
            }
        }
    };
    nsh_core::element::view()
        .h_full()
        .bg(ui::sidebar())
        .border_r_1()
        .border_color(ui::border())
        .p_3()
        .gap_3()
        .child(
            title_bar().h(px(36.0)).child(
                nsh_core::element::view()
                    .flex_1()
                    .flex_row()
                    .items_center()
                    .gap(px(10.0))
                    .pr(px(4.0))
                    .child(nsh_core::element::view().flex_1())
                    .child(ui::icon_button("搜索", ui::Icon::Search, open_search))
                    .child(ui::icon_button("新建会话", ui::Icon::Plus, move || {
                        management_open.set(false);
                        let _ = create_new.send(Request::Open(uuid::Uuid::new_v4().to_string()));
                    })),
            ),
        )
        .child(
            button()
                .accessibility_label("LofiBot，主会话")
                .items_center()
                .gap_2()
                .pt(px(18.0))
                .pb(px(10.0))
                .on_press({
                    let commands = commands.clone();
                    move || {
                        management_open.set(false);
                        let _ = commands.send(Request::Open("local".into()));
                    }
                })
                .child(
                    nsh_core::element::view()
                        .relative()
                        .w(px(56.0))
                        .h(px(56.0))
                        .child(avatar(56.0))
                        .child(when(
                            move || state.with(|state| state.ready),
                            || {
                                nsh_core::element::view()
                                    .absolute()
                                    .right(px(-2.0))
                                    .bottom(px(-2.0))
                                    .w(px(14.0))
                                    .h(px(14.0))
                                    .rounded(px(7.0))
                                    .border_2()
                                    .border_color(ui::sidebar())
                                    .bg(nsh_core::color::rgb(0x1474cc))
                            },
                        )),
                )
                .child(
                    text("LofiBot")
                        .text_color(ui::foreground())
                        .text_size(px(13.0)),
                ),
        )
        .child(when(search_open, move || {
            input()
                .element_ref(&search_input)
                .value(move || search.get())
                .on_change(move |value: &str| search.set(value.to_owned()))
                .placeholder("搜索会话")
                .h(px(36.0))
                .px_3()
                .rounded(px(18.0))
                .bg(ui::canvas())
        }))
        .child(
            scroll().flex_1().child(
                nsh_core::element::view()
                    .gap_1()
                    .child(when(
                        move || {
                            search_open.get()
                                && !search.with(|query| query.trim().is_empty())
                                && visible.with(|items| items.is_empty())
                        },
                        || {
                            text("没有匹配的会话")
                                .px_2()
                                .py_3()
                                .text_color(ui::secondary())
                                .text_size(px(13.0))
                        },
                    ))
                    .child(each(
                        visible,
                        |item| item.id.clone(),
                        move |item, _| {
                            let open = open_conversation.clone();
                            button()
                                .h(px(55.0))
                                .w_full()
                                .px_2()
                                .rounded(px(12.0))
                                .justify_center()
                                .bg(move || {
                                    if state.with(|s| s.selected == item.with(|c| c.id.clone())) {
                                        ui::selected()
                                    } else {
                                        ui::sidebar()
                                    }
                                })
                                .hover(|style| style.bg(ui::muted()))
                                .on_press(move || {
                                    management_open.set(false);
                                    let _ = open
                                        .send(Request::Open(item.with_untracked(|c| c.id.clone())));
                                })
                                .child(
                                    nsh_core::element::view()
                                        .flex_row()
                                        .items_center()
                                        .gap_3()
                                        .child(avatar(34.0))
                                        .child(
                                            nsh_core::element::view()
                                                .flex_1()
                                                .min_w(px(0.0))
                                                .gap_1()
                                                .child(
                                                    text(move || item.with(|c| c.title.clone()))
                                                        .text_color(ui::foreground())
                                                        .text_size(px(14.0))
                                                        .truncate(),
                                                )
                                                .child(
                                                    text(move || {
                                                        item.with(|c| {
                                                            c.preview.clone().unwrap_or_default()
                                                        })
                                                    })
                                                    .text_color(ui::secondary())
                                                    .text_size(px(12.0))
                                                    .truncate(),
                                                ),
                                        ),
                                )
                        },
                    )),
            ),
        )
        .child(
            nsh_core::element::view()
                .flex_row()
                .items_center()
                .px_2()
                .gap_2()
                .pb(px(4.0))
                .child(avatar(36.0))
                .child(
                    ui::pill("连接项目", move || {
                        pick_project(commands.clone());
                    })
                    .flex_1()
                    .min_w(px(0.0)),
                ),
        )
}

fn conversation_title(state: Signal<ClientState>) -> String {
    state.with(|s| {
        if s.selected == "local" {
            return "LofiBot".into();
        }
        s.conversations
            .iter()
            .find(|conversation| conversation.id == s.selected)
            .map(|conversation| conversation.title.clone())
            .unwrap_or_else(|| "新建会话".into())
    })
}

fn message_bubble(
    mine: bool,
    previous: impl Fn() -> bool + Copy + 'static,
    next: impl Fn() -> bool + Copy + 'static,
    body: impl Fn() -> String + 'static,
) -> impl IntoElement {
    let row = nsh_core::element::view().w_full().flex_row();
    let row = if mine { row.justify_end() } else { row };
    let bubble = nsh_core::element::view()
        .max_w(nsh_core::geometry::relative(0.8))
        .px_3()
        .rounded(px(18.0));
    let radius = |joined| px(if joined { 8.0 } else { 18.0 });
    let bubble = if mine {
        bubble
            .rounded_tr(move || radius(previous()))
            .rounded_br(move || radius(next()))
    } else {
        bubble
            .rounded_tl(move || radius(previous()))
            .rounded_bl(move || radius(next()))
    };
    let bubble = if mine {
        bubble.py(px(7.0)).bg(ui::accent()).child(
            text(body)
                .text_size(px(15.0))
                .line_height(px(22.0))
                .text_color(ui::surface()),
        )
    } else {
        bubble
            .px(px(11.0))
            .py(px(6.0))
            .bg(ui::muted())
            .border_1()
            .border_color(ui::border())
            .child(
                text_view()
                    .markdown(move || Some(body().into()))
                    .text_size(px(15.0))
                    .line_height(px(22.0))
                    .text_color(ui::foreground()),
            )
    };
    row.child(bubble)
}

#[derive(Clone, PartialEq)]
struct TimelineRow {
    message: Message,
    label: Option<String>,
    joins_previous: bool,
    joins_next: bool,
}

fn timeline_rows(messages: &[Message]) -> Vec<TimelineRow> {
    let today = Local::now().date_naive();
    let yesterday = today.pred_opt();
    let mut previous_day = None;
    let mut previous_role = None;
    let mut rows: Vec<_> = messages
        .iter()
        .map(|message| {
            let date = message
                .at
                .as_deref()
                .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                .map(|at| at.with_timezone(&Local));
            let label = date.and_then(|date| {
                let day = date.date_naive();
                if previous_day.replace(day) == Some(day) {
                    return None;
                }
                let weekdays = ["一", "二", "三", "四", "五", "六", "日"];
                let weekday = weekdays[date.weekday().num_days_from_monday() as usize];
                if day == today {
                    return Some(format!("今天 {}", date.format("%-H:%M")));
                }
                if Some(day) == yesterday {
                    return Some(format!("昨天 {}", date.format("%-H:%M")));
                }
                Some(format!(
                    "{}月{}日周{} {}",
                    date.month(),
                    date.day(),
                    weekday,
                    date.format("%H:%M")
                ))
            });
            let grouped = label.is_none() && previous_role == Some(message.role.as_str());
            previous_role = Some(message.role.as_str());
            TimelineRow {
                message: message.clone(),
                label,
                joins_previous: grouped,
                joins_next: false,
            }
        })
        .collect();
    for index in 1..rows.len() {
        rows[index - 1].joins_next = rows[index].joins_previous;
    }
    rows
}

fn conversation(
    state: Signal<ClientState>,
    draft: Signal<String>,
    composer: ElementRef,
    commands: Sender<Request>,
    inspector_open: Signal<bool>,
    tab: Signal<PanelTab>,
    timeline_offset: Signal<Option<Points>>,
) -> impl IntoElement {
    let messages = computed(move || state.with(|s| timeline_rows(&s.messages)));
    let preview = computed(move || state.with(|s| s.preview.clone()));
    let selected = computed(move || state.with(|s| s.selected.clone()));
    let timeline = element_ref();
    let restore_offset = signal(timeline_offset.get_untracked());
    let follow_latest = signal(true);
    let composer_height = signal(px(28.0));
    let share_label = signal("分享");
    effect(move || {
        selected.with(|_| {
            follow_latest.set(true);
            share_label.set("分享");
        });
    });
    effect({
        let timeline = timeline.clone();
        move || {
            let has_messages = !messages.with(|items| items.is_empty());
            let has_preview = preview.with(|item| item.is_some());
            if (has_messages || has_preview)
                && (restore_offset.get_untracked().is_some() || follow_latest.get_untracked())
            {
                let timeline = timeline.clone();
                spawn(async move {
                    next_frame().await;
                    if let Some(offset) = restore_offset.get_untracked() {
                        restore_offset.set(None);
                        timeline.scroll_to(Point::new(px(0.0), offset), false);
                    } else if follow_latest.get_untracked() {
                        timeline.scroll_to_end(false);
                    }
                });
            }
        }
    });
    let send_input = commands.clone();
    let send_button = commands.clone();
    let reconnect = commands.clone();
    let project = commands.clone();
    let has_draft = computed(move || draft.with(|text| !text.trim().is_empty()));
    nsh_core::element::view()
        .flex_1()
        .min_w(px(0.0))
        .h_full()
        .bg(ui::canvas())
        .child(
            nsh_core::element::view()
                .h(px(60.0))
                .flex_shrink_0()
                .px_3()
                .flex_row()
                .items_center()
                .child(
                    nsh_core::element::view()
                        .w(move || {
                            px(if state.with(|s| s.project.is_some()) {
                                104.0
                            } else {
                                62.0
                            })
                        })
                        .flex_shrink_0(),
                )
                .child(nsh_core::element::view().flex_1())
                .child(
                    button()
                        .h(px(38.0))
                        .accessibility_label("查看对话详情")
                        .items_center()
                        .justify_center()
                        .px_3()
                        .rounded(px(19.0))
                        .bg(ui::surface())
                        .shadow_sm()
                        .max_w(px(240.0))
                        .min_w(px(0.0))
                        .flex_shrink(1.0)
                        .overflow_hidden()
                        .border_1()
                        .border_color(ui::border())
                        .on_press(move || inspector_open.update(|open| *open = !*open))
                        .child(
                            nsh_core::element::view()
                                .flex_row()
                                .items_center()
                                .gap_2()
                                .min_w(px(0.0))
                                .overflow_hidden()
                                .child(avatar(22.0))
                                .child(
                                    text(move || conversation_title(state))
                                        .text_color(ui::foreground())
                                        .text_size(px(14.0))
                                        .font_weight(FontWeight::MEDIUM)
                                        .max_w(px(180.0))
                                        .min_w(px(0.0))
                                        .truncate(),
                                ),
                        ),
                )
                .child(nsh_core::element::view().flex_1())
                .child(
                    button()
                        .accessibility_label("复制会话")
                        .h(px(36.0))
                        .w(px(62.0))
                        .flex_shrink_0()
                        .items_center()
                        .justify_center()
                        .rounded(px(18.0))
                        .border_1()
                        .border_color(ui::border())
                        .bg(ui::surface())
                        .hover(|style| style.bg(ui::muted()))
                        .disabled(move || messages.with(|items| items.is_empty()))
                        .child(
                            text(move || share_label.get())
                                .text_size(px(14.0))
                                .text_color(ui::foreground()),
                        )
                        .on_press(move || {
                            let body = state.with_untracked(|s| {
                                s.messages
                                    .iter()
                                    .map(|m| {
                                        format!(
                                            "{}：{}",
                                            if m.role == "user" { "我" } else { "LofiBot" },
                                            m.text
                                        )
                                    })
                                    .collect::<Vec<_>>()
                                    .join("\n\n")
                            });
                            if !body.is_empty() {
                                spawn(async move {
                                    share_label.set(match set_clipboard(body).await {
                                        ClipboardWrite::Written => "已复制",
                                        ClipboardWrite::Requested => "分享",
                                        ClipboardWrite::Failed => "重试",
                                    });
                                });
                            }
                        }),
                )
                .child(when(
                    move || state.with(|s| s.project.is_some()),
                    move || {
                        button()
                            .accessibility_label("Bot 的电脑")
                            .w(px(36.0))
                            .h(px(36.0))
                            .ml(px(6.0))
                            .flex_shrink_0()
                            .rounded(px(18.0))
                            .items_center()
                            .justify_center()
                            .hover(|style| style.bg(ui::muted()))
                            .on_press(move || {
                                tab.set(PanelTab::Activity);
                                inspector_open.set(true);
                            })
                            .child(ui::icon_color(ui::Icon::Computer, 16.0, "#686868"))
                    },
                )),
        )
        .child(
            scroll()
                .element_ref(&timeline)
                .flex_1()
                .on_scroll(move |event: &ScrollEvent| {
                    if restore_offset.get_untracked().is_some() {
                        return;
                    }
                    let at_end =
                        event.content_size.height - event.size.height - event.offset.y <= px(32.0);
                    follow_latest.set(at_end);
                    timeline_offset.set((!at_end).then_some(event.offset.y));
                })
                .child(
                    nsh_core::element::view()
                        .px_4()
                        .pt(px(20.0))
                        .pb(px(54.0))
                        .gap(px(4.0))
                        .child(each(
                            messages,
                            |row| row.message.id.clone(),
                            |item, index| {
                                let mine = item.with_untracked(|row| row.message.role == "user");
                                nsh_core::element::view()
                                    .pt(move || {
                                        px(
                                            if index.get() == 0
                                                || item.with(|row| row.joins_previous)
                                            {
                                                0.0
                                            } else {
                                                12.0
                                            },
                                        )
                                    })
                                    .gap_4()
                                    .child(when(
                                        move || item.with(|row| row.label.is_some()),
                                        move || {
                                            text(move || {
                                                item.with(|row| {
                                                    row.label.clone().unwrap_or_default()
                                                })
                                            })
                                            .w_full()
                                            .h(px(20.0))
                                            .text_center()
                                            .text_color(ui::secondary())
                                            .text_size(px(12.0))
                                        },
                                    ))
                                    .child(message_bubble(
                                        mine,
                                        move || item.with(|row| row.joins_previous),
                                        move || item.with(|row| row.joins_next),
                                        move || item.with(|row| row.message.text.clone()),
                                    ))
                            },
                        ))
                        .child(when(
                            move || preview.with(|item| item.is_some()),
                            move || {
                                nsh_core::element::view().pt(px(12.0)).child(message_bubble(
                                    false,
                                    || false,
                                    || false,
                                    move || preview.with(|item| item.clone().unwrap_or_default()),
                                ))
                            },
                        )),
                ),
        )
        .child(
            nsh_core::element::view()
                .px_4()
                .pb_4()
                .gap_2()
                .child(when(
                    move || state.with(|s| !s.layout_status.is_empty()),
                    move || {
                        text(move || state.with(|s| s.layout_status))
                            .text_color(ui::secondary())
                            .text_size(px(12.0))
                    },
                ))
                .child(when(
                    move || state.with(|s| !s.status.eq_ignore_ascii_case("ready")),
                    move || {
                        nsh_core::element::view()
                            .flex_row()
                            .items_center()
                            .gap_2()
                            .child(
                                text(move || state.with(|s| s.status.clone()))
                                    .text_color(ui::secondary())
                                    .text_size(px(12.0)),
                            )
                            .child(when(move || state.with(|s| !s.busy), {
                                let reconnect = reconnect.clone();
                                move || {
                                    ui::pill("重连", {
                                        let reconnect = reconnect.clone();
                                        move || {
                                            let _ = reconnect.send(Request::Reconnect);
                                        }
                                    })
                                }
                            }))
                    },
                ))
                .child(
                    ui::card()
                        .min_h(px(44.0))
                        .rounded(px(22.0))
                        .shadow_sm()
                        .flex_row()
                        .items_center()
                        .px_2()
                        .py(px(7.0))
                        .gap_2()
                        .child(ui::composer_add(move || pick_project(project.clone())))
                        .child(
                            input()
                                .element_ref(&composer)
                                .value(move || draft.get())
                                .on_change(move |value: &str| draft.set(value.to_owned()))
                                .multiline(true)
                                .submit_behavior(SubmitBehavior::Submit)
                                .on_content_size_change(move |size: &Size<Points>| {
                                    composer_height.set(size.height.max(px(28.0)).min(px(140.0)));
                                })
                                .on_submit(move |_: &str| {
                                    follow_latest.set(true);
                                    submit(state, draft, &send_input);
                                })
                                .placeholder(move || {
                                    let title = conversation_title(state);
                                    let mut characters = title.chars();
                                    let mut short: String = characters.by_ref().take(24).collect();
                                    if characters.next().is_some() {
                                        short.push('…');
                                    }
                                    format!("给 {short} 发消息")
                                })
                                .placeholder_color(ui::placeholder())
                                .text_color(ui::foreground())
                                .text_size(px(14.0))
                                .flex_1()
                                .min_w(px(0.0))
                                .h(move || composer_height.get()),
                        )
                        .child(
                            ui::composer_action("语音输入不可用", ui::Icon::Microphone, false)
                                .disabled(true),
                        )
                        .child(dynamic(move || {
                            if has_draft.get() {
                                let send_button = send_button.clone();
                                ui::composer_action("发送消息", ui::Icon::ArrowUp, true)
                                    .disabled(move || state.with(|s| !s.ready || s.busy))
                                    .hover(|style| style.bg(ui::secondary()))
                                    .on_press(move || {
                                        follow_latest.set(true);
                                        submit(state, draft, &send_button);
                                    })
                            } else {
                                ui::composer_action("语音聊天不可用", ui::Icon::Waveform, true)
                                    .disabled(true)
                            }
                        })),
                ),
        )
}

fn pick_project(commands: Sender<Request>) {
    spawn(async move {
        if let Ok(Some(paths)) = pick_paths(OpenDialog::folders()).await {
            if let Some(path) = paths.into_iter().next() {
                let _ = commands.send(Request::SelectProject(path));
            }
        }
    });
}

fn submit(state: Signal<ClientState>, draft: Signal<String>, commands: &Sender<Request>) {
    if !state.with_untracked(|s| s.ready && !s.busy) {
        return;
    }
    let body = draft.get_untracked();
    let body = body.trim();
    if body.is_empty() {
        return;
    }
    let text = body.to_owned();
    if commands.send(Request::Send(text.clone())).is_ok() {
        state.update(|state| {
            state.messages.push(Message {
                id: uuid::Uuid::new_v4().to_string(),
                role: "user".into(),
                text,
                at: Some(Local::now().to_rfc3339()),
            });
            state.busy = true;
        });
        draft.set(String::new());
    }
}

fn management(
    state: Signal<ClientState>,
    commands: Sender<Request>,
    open: Signal<bool>,
) -> impl IntoElement {
    let compact = commands.clone();
    let standard = commands.clone();
    nsh_core::element::view()
        .flex_1()
        .min_w(px(0.0))
        .h_full()
        .items_center()
        .px_4()
        .gap(px(24.0))
        .child(
            nsh_core::element::view()
                .w_full()
                .h(px(60.0))
                .flex_row()
                .justify_end()
                .items_center()
                .child(ui::pill("返回聊天", move || open.set(false))),
        )
        .child(avatar(64.0))
        .child(
            text(move || conversation_title(state))
                .text_size(px(24.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(ui::foreground())
                .truncate(),
        )
        .child(
            nsh_core::element::view()
                .w_full()
                .max_w(px(576.0))
                .gap_3()
                .child(section_label("通用"))
                .child(
                    ui::card()
                        .p_3()
                        .gap_3()
                        .child(text("布局设置").text_color(ui::foreground()))
                        .child(
                            text(move || {
                                state.with(|s| {
                                    format!(
                                        "侧栏 {:.0} · 详情 {:.0}",
                                        s.pane_widths.0, s.pane_widths.1
                                    )
                                })
                            })
                            .text_color(ui::secondary())
                            .text_size(px(13.0)),
                        )
                        .child(
                            nsh_core::element::view()
                                .flex_row()
                                .gap_2()
                                .child(ui::pill("标准", move || {
                                    let _ = standard.send(Request::Layout(Some("standard")));
                                }))
                                .child(ui::pill("紧凑", move || {
                                    let _ = compact.send(Request::Layout(Some("compact")));
                                })),
                        )
                        .child(when(
                            move || state.with(|s| !s.layout_status.is_empty()),
                            move || {
                                text(move || state.with(|s| s.layout_status))
                                    .text_color(ui::secondary())
                                    .text_size(px(12.0))
                            },
                        )),
                )
                .child(
                    ui::card()
                        .p_3()
                        .gap_3()
                        .child(text("项目").text_color(ui::foreground()))
                        .child(when(
                            move || state.with(|s| s.project.is_some()),
                            move || {
                                text(move || state.with(|s| s.project.clone().unwrap_or_default()))
                                    .text_color(ui::secondary())
                                    .text_size(px(13.0))
                                    .truncate()
                            },
                        ))
                        .child(ui::pill("连接项目", move || {
                            pick_project(commands.clone())
                        })),
                ),
        )
}

fn section_label(label: &'static str) -> impl IntoElement {
    text(label)
        .px_3()
        .text_color(ui::secondary())
        .text_size(px(13.0))
        .font_weight(FontWeight::MEDIUM)
}

fn inspector_tab(
    label: &'static str,
    value: PanelTab,
    selected: Signal<PanelTab>,
    on_press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .h(px(26.0))
        .px_2()
        .items_center()
        .justify_center()
        .rounded(px(13.0))
        .bg(move || {
            if selected.get() == value {
                ui::muted()
            } else {
                ui::panel()
            }
        })
        .hover(|style| style.bg(ui::muted()))
        .on_press(move || {
            selected.set(value);
            on_press();
        })
        .child(text(label).text_size(px(13.0)).text_color(move || {
            if selected.get() == value {
                ui::foreground()
            } else {
                ui::secondary()
            }
        }))
}

fn inspector(
    state: Signal<ClientState>,
    tab: Signal<PanelTab>,
    commands: Sender<Request>,
    open: Signal<bool>,
    management_open: Signal<bool>,
    show_suggestion: Signal<bool>,
    draft: Signal<String>,
    composer: ElementRef,
) -> impl IntoElement {
    let tasks = computed(move || {
        state.with(|s| {
            s.tasks
                .iter()
                .filter(|task| task.conversation_id == s.selected)
                .cloned()
                .collect::<Vec<_>>()
        })
    });
    let refresh = commands.clone();
    let library_options = signal(ui::LibraryOptions::default());
    let library_tabs = computed(move || state.with(|s| LibraryFilter::tabs(&s.files)));
    nsh_core::element::view()
        .h_full()
        .bg(ui::panel())
        .border_l_1()
        .border_color(ui::border())
        .p_4()
        .pt(px(12.0))
        .gap(px(20.0))
        .child(
            nsh_core::element::view()
                .h(px(36.0))
                .flex_row()
                .justify_between()
                .child(ui::icon_button("管理", ui::Icon::Settings, move || {
                    management_open.set(true);
                }))
                .child(ui::icon_button(
                    "关闭详情",
                    ui::Icon::Close,
                    move || open.set(false),
                )),
        )
        .child(
            nsh_core::element::view()
                .items_center()
                .gap(px(22.0))
                .pt(px(3.0))
                .child(avatar(60.0))
                .child(
                    text(move || conversation_title(state))
                        .text_color(ui::foreground())
                        .text_size(px(18.0))
                        .font_weight(FontWeight::MEDIUM)
                        .truncate(),
                ),
        )
        .child(
            nsh_core::element::view()
                .flex_row()
                .items_center()
                .justify_center()
                .relative()
                .gap(px(2.0))
                .child(inspector_tab(
                    "动态",
                    PanelTab::Activity,
                    tab,
                    move || {
                        let _ = commands.send(Request::RefreshTasks);
                    },
                ))
                .child(inspector_tab("资料库", PanelTab::Library, tab, || {}))
                .child(when(
                    move || {
                        tab.get() == PanelTab::Library && library_tabs.with(|tabs| tabs.len() == 1)
                    },
                    move || {
                        nsh_core::element::view()
                            .absolute()
                            .right(px(8.0))
                            .child(ui::library_sort(library_options, || false))
                    },
                )),
        )
        .child(dynamic(move || match tab.get() {
            PanelTab::Activity => scroll()
                .flex_1()
                .child(
                    nsh_core::element::view()
                        .gap(px(22.0))
                        .child(when(show_suggestion, {
                            let composer = composer.clone();
                            move || {
                                let composer = composer.clone();
                                nsh_core::element::view()
                                    .gap(px(10.0))
                                    .child(
                                        nsh_core::element::view()
                                            .flex_row()
                                            .items_center()
                                            .justify_between()
                                            .child(section_label("建议"))
                                            .child(
                                                button()
                                                    .px_3()
                                                    .on_press(move || show_suggestion.set(false))
                                                    .child(
                                                        text("隐藏")
                                                            .text_color(ui::secondary())
                                                            .text_size(px(12.0)),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        button()
                                            .w_full()
                                            .h(px(45.0))
                                            .px_4()
                                            .rounded(px(12.0))
                                            .bg(ui::surface())
                                            .border_1()
                                            .border_color(ui::border())
                                            .hover(|style| style.bg(ui::muted()))
                                            .justify_center()
                                            .on_press(move || {
                                                const ROUTINE_PROMPT: &str =
                                                    "什么是例行任务？我该如何设置？";
                                                draft.update(|value| {
                                                    if value.trim().is_empty() {
                                                        *value = ROUTINE_PROMPT.into();
                                                    } else if !value.ends_with(ROUTINE_PROMPT) {
                                                        value.push_str("\n\n");
                                                        value.push_str(ROUTINE_PROMPT);
                                                    }
                                                });
                                                composer.focus();
                                            })
                                            .child(
                                                nsh_core::element::view()
                                                    .flex_row()
                                                    .items_center()
                                                    .gap(px(10.0))
                                                    .child(ui::icon(ui::Icon::Clock, 16.0))
                                                    .child(
                                                        text("创建例行任务")
                                                            .text_color(ui::foreground())
                                                            .text_size(px(13.0)),
                                                    )
                                                    .child(nsh_core::element::view().flex_1())
                                                    .child(ui::icon(ui::Icon::Chevron, 14.0)),
                                            ),
                                    )
                            }
                        }))
                        .child(when(
                            move || !tasks.with(|items| items.is_empty()),
                            || section_label("任务"),
                        ))
                        .child(each(
                            tasks,
                            |task| task.id.clone(),
                            |task, _| {
                                ui::card()
                                    .p_3()
                                    .gap_1()
                                    .child(
                                        text(move || task.with(|t| t.title.clone()))
                                            .text_color(ui::foreground())
                                            .text_size(px(14.0)),
                                    )
                                    .child(
                                        text(move || task.with(|t| t.state.clone()))
                                            .text_color(ui::secondary())
                                            .text_size(px(12.0)),
                                    )
                            },
                        ))
                        .child(
                            nsh_core::element::view()
                                .gap(px(10.0))
                                .child(section_label("电脑"))
                                .child(
                                    button()
                                        .w_full()
                                        .h(px(60.0))
                                        .px_3()
                                        .rounded(px(12.0))
                                        .bg(ui::surface())
                                        .border_1()
                                        .border_color(ui::border())
                                        .justify_center()
                                        .on_press({
                                            let project = refresh.clone();
                                            move || pick_project(project.clone())
                                        })
                                        .child(
                                            nsh_core::element::view()
                                                .flex_row()
                                                .items_center()
                                                .gap_3()
                                                .child(
                                                    nsh_core::element::view()
                                                        .flex_1()
                                                        .gap_1()
                                                        .child(
                                                            text("Bot 的电脑")
                                                                .text_color(ui::foreground())
                                                                .text_size(px(14.0)),
                                                        )
                                                        .child(
                                                            text(move || {
                                                                state.with(|s| {
                                                                    if s.project.is_some() {
                                                                        "项目已连接"
                                                                    } else {
                                                                        "连接项目"
                                                                    }
                                                                })
                                                            })
                                                            .text_color(ui::secondary())
                                                            .text_size(px(12.0)),
                                                        ),
                                                )
                                                .child(
                                                    nsh_core::element::view()
                                                        .w(px(64.0))
                                                        .h(px(40.0))
                                                        .rounded(px(9.0))
                                                        .bg(ui::muted())
                                                        .items_center()
                                                        .justify_center()
                                                        .child(ui::icon(ui::Icon::Computer, 24.0)),
                                                ),
                                        ),
                                ),
                        )
                        .child(
                            nsh_core::element::view()
                                .gap(px(10.0))
                                .child(section_label("语音聊天"))
                                .child(
                                    ui::card()
                                        .h(px(39.0))
                                        .px_3()
                                        .flex_row()
                                        .items_center()
                                        .justify_between()
                                        .child(
                                            text("语音")
                                                .text_color(ui::foreground())
                                                .text_size(px(13.0)),
                                        )
                                        .child(
                                            text("不可用")
                                                .text_color(ui::secondary())
                                                .text_size(px(12.0)),
                                        ),
                                ),
                        ),
                )
                .into_element(),
            PanelTab::Library => library(state, refresh.clone(), library_options, move || {
                library_tabs.get()
            })
            .into_element(),
        }))
}

#[derive(Clone, Copy, Default, PartialEq)]
enum LibraryFilter {
    #[default]
    All,
    Media,
    Pinned,
    Files,
}

impl LibraryFilter {
    fn tabs(entries: &[crate::bridge::FileEntry]) -> Vec<Self> {
        let mut pinned = false;
        let mut media = false;
        let mut files = false;
        for entry in entries.iter().filter(|entry| entry.kind == "file") {
            pinned |= entry.starred;
            if Self::is_media(entry) {
                media = true
            } else {
                files = true
            }
        }
        let mut tabs = Vec::new();
        if pinned {
            tabs.push(Self::Pinned);
        }
        if media || files {
            tabs.push(Self::All);
        }
        if media && files {
            tabs.extend([Self::Media, Self::Files]);
        }
        tabs
    }

    fn label(self) -> &'static str {
        match self {
            Self::Pinned => "已加星标",
            Self::All => "全部",
            Self::Media => "媒体",
            Self::Files => "文件",
        }
    }

    fn matches(self, entry: &crate::bridge::FileEntry) -> bool {
        match self {
            Self::Pinned => entry.starred,
            Self::All => true,
            Self::Media => Self::is_media(entry),
            Self::Files => !Self::is_media(entry),
        }
    }

    fn is_media(entry: &crate::bridge::FileEntry) -> bool {
        Self::media_label(entry).is_some()
    }

    fn media_label(entry: &crate::bridge::FileEntry) -> Option<&'static str> {
        if entry.kind == "directory" {
            return None;
        }
        match std::path::Path::new(&entry.name)
            .extension()?
            .to_str()?
            .to_ascii_lowercase()
            .as_str()
        {
            "avif" | "bmp" | "gif" | "heic" | "jpeg" | "jpg" | "png" | "svg" | "tiff" | "webp" => {
                Some("图片")
            }
            "m4v" | "mov" | "mp4" | "webm" => Some("视频"),
            "aac" | "flac" | "m4a" | "mp3" | "ogg" | "wav" => Some("音频"),
            _ => None,
        }
    }
}

fn library_groups(
    mut files: Vec<crate::bridge::FileEntry>,
    options: ui::LibraryOptions,
    today: chrono::NaiveDate,
    single_category: Option<&'static str>,
) -> Vec<(&'static str, Vec<crate::bridge::FileEntry>)> {
    let names = options.by_name.then(|| {
        use icu_collator::{
            Collator, CollatorPreferences,
            options::{CollatorOptions, Strength},
            preferences::CollationNumericOrdering,
        };
        let mut prefs = CollatorPreferences::from(icu_locale_core::locale!("zh-CN"));
        prefs.numeric_ordering = Some(CollationNumericOrdering::True);
        let mut settings = CollatorOptions::default();
        settings.strength = Some(Strength::Primary);
        Collator::try_new(prefs, settings).expect("compiled Chinese collation data")
    });
    files.sort_by(|a, b| {
        let order = if let Some(names) = &names {
            names.compare(&a.name, &b.name)
        } else if a.modified_at.is_some() && b.modified_at.is_some() {
            a.modified_at.cmp(&b.modified_at)
        } else {
            std::cmp::Ordering::Equal
        };
        // Equivalent names always show the newest item first. Undated files sort last.
        (if options.ascending {
            order
        } else {
            order.reverse()
        })
        .then_with(|| b.modified_at.cmp(&a.modified_at))
        .then_with(|| a.path.cmp(&b.path))
    });
    let mut groups: Vec<(&str, Vec<_>)> = Vec::new();
    for file in files {
        let date = file
            .modified_at
            .and_then(|t| DateTime::from_timestamp(t, 0))
            .map(|d| d.with_timezone(&Local).date_naive());
        // Calendar days keep the rolling week stable across DST and Monday boundaries.
        let days = date.map(|date| (today - date).num_days());
        let period = match days {
            Some(..=0) => ui::Period::Today,
            Some(1..=6) => ui::Period::Week,
            _ => ui::Period::Earlier,
        };
        if !options.dates.includes(period) {
            continue;
        }
        let label = if file.starred {
            "已加星标"
        } else if let Some(label) = single_category.filter(|_| options.by_name) {
            label
        } else if single_category.is_none() && options.by_type {
            if file.kind == "directory" {
                "文件夹"
            } else if LibraryFilter::is_media(&file) {
                "媒体"
            } else {
                "文件"
            }
        } else {
            match period {
                ui::Period::Today => "今天",
                ui::Period::Week => "本周",
                ui::Period::Earlier => "更早",
            }
        };
        if let Some((_, rows)) = groups.iter_mut().find(|(key, _)| *key == label) {
            rows.push(file);
        } else {
            groups.push((label, vec![file]));
        }
    }
    // Name sorting affects rows within each group, never the order of date headings.
    let oldest_first = !options.by_name && options.ascending;
    groups.sort_by_key(|(label, _)| match *label {
        "已加星标" => 0,
        "今天" if oldest_first => 3,
        "更早" if oldest_first => 1,
        "今天" | "媒体" => 1,
        "本周" | "文件" => 2,
        "更早" => 3,
        _ => 5,
    });
    groups
}

fn library_file_label(file: &crate::bridge::FileEntry, now: i64) -> String {
    let Some(modified) = file.modified_at else {
        return file.name.clone();
    };
    let elapsed = now.saturating_sub(modified).max(0);
    let age = match elapsed {
        0..=59 => "刚刚".to_owned(),
        60..=3599 => format!("{} 分钟", elapsed / 60),
        3600..=86399 => format!("{} 小时", elapsed / 3600),
        _ => format!("{} 天", elapsed / 86400),
    };
    format!("{}，{age}", file.name)
}

fn library(
    state: Signal<ClientState>,
    commands: Sender<Request>,
    library_options: Signal<ui::LibraryOptions>,
    tabs: impl Fn() -> Vec<LibraryFilter> + Copy + 'static,
) -> impl IntoElement {
    let query = signal(String::new());
    let selected_tab = signal(None::<LibraryFilter>);
    let category = computed(move || {
        let available = tabs();
        selected_tab
            .get()
            .filter(|tab| available.contains(tab))
            .or_else(|| available.first().copied())
            .unwrap_or_default()
    });
    let show_tabs = move || tabs().len() > 1;
    let subtype = signal(None::<&'static str>);
    let preview_trigger = signal(None::<ElementRef>);
    let preview_open = computed(move || state.with(|s| s.image_preview.is_some()));
    effect(move || {
        if !preview_open.get() {
            if let Some(trigger) = preview_trigger.get_untracked() {
                preview_trigger.set(None);
                spawn(async move {
                    next_frame().await;
                    trigger.focus();
                });
            }
        }
    });
    let entries = computed(move || {
        state.with(|s| {
            s.files
                .iter()
                .filter(|entry| entry.name != ".git")
                .cloned()
                .collect::<Vec<_>>()
        })
    });
    let project = computed(move || state.with(|s| s.ready.then(|| s.project.clone()).flatten()));
    effect({
        let commands = commands.clone();
        move || {
            if project.with(|project| project.is_some()) {
                let _ = commands.send(Request::Browse(String::new()));
            }
        }
    });
    let media_kinds = computed(move || {
        entries.with(|files| {
            let mut kinds = Vec::new();
            for kind in files.iter().filter_map(LibraryFilter::media_label) {
                if !kinds.contains(&kind) {
                    kinds.push(kind);
                }
            }
            kinds.sort();
            kinds
        })
    });
    let show_types = move || {
        media_kinds.with(|k| k.len() >= 2)
            && (category.get() == LibraryFilter::Media || !show_tabs())
    };
    effect(move || {
        let available = tabs();
        if !available.is_empty() && selected_tab.get_untracked() != Some(category.get()) {
            selected_tab.set(Some(category.get()));
        }
        if !show_types()
            || subtype
                .get_untracked()
                .is_some_and(|kind| !media_kinds.with(|k| k.contains(&kind)))
        {
            subtype.set(None);
        }
    });
    let matching_files = computed(move || {
        let filter = query.with(|value| value.trim().to_lowercase());
        let category = category.get();
        let kind = subtype.get();
        let options = library_options.get();
        entries.with(|entries| {
            let files = entries
                .iter()
                .filter(|entry| {
                    category.matches(entry)
                        && kind.is_none_or(|k| LibraryFilter::media_label(entry) == Some(k))
                        && entry.name.to_lowercase().contains(&filter)
                })
                .cloned()
                .collect();
            let single_category = match category {
                LibraryFilter::All if show_tabs() => None,
                LibraryFilter::All if !media_kinds.get().is_empty() => Some("媒体"),
                LibraryFilter::Media => Some("媒体"),
                LibraryFilter::Pinned => Some("已加星标"),
                _ => Some("文件"),
            };
            library_groups(files, options, Local::now().date_naive(), single_category)
        })
    });
    let empty = computed(move || {
        entries.with(|entries| entries.is_empty()) && state.with(|s| s.file_preview.is_none())
    });
    let has_entries = computed(move || entries.with(|entries| !entries.is_empty()));
    let choose_project = commands.clone();
    let parent = commands.clone();
    let more = commands.clone();
    let search_ref = element_ref();
    let search = ui::card()
        .h(px(36.0))
        .flex_shrink_0()
        .rounded(px(18.0))
        .flex_row()
        .items_center()
        .px_3()
        .gap_3()
        .child(ui::icon_color(ui::Icon::Search, 16.0, "#808080"))
        .child(
            input()
                .flex_1()
                .min_w(px(0.0))
                .h(px(34.0))
                .element_ref(&search_ref)
                .on_key_press(move |key: &str| {
                    if key == "Escape" {
                        query.set(String::new());
                    }
                })
                .placeholder("搜索")
                .placeholder_color(nsh_core::color::rgb(0x808080))
                .text_size(px(13.0))
                .value(move || query.get())
                .on_change(move |value: &str| query.set(value.to_owned())),
        )
        .child(when(
            move || query.with(|q| !q.is_empty()),
            move || {
                button()
                    .accessibility_label("清除搜索")
                    .w(px(22.0))
                    .h(px(22.0))
                    .items_center()
                    .justify_center()
                    .rounded(px(11.0))
                    .hover(|style| style.bg(ui::muted()))
                    .on_press(move || {
                        query.set(String::new());
                        search_ref.focus();
                    })
                    .child(ui::icon_color(ui::Icon::Close, 14.0, "#808080"))
            },
        ));
    nsh_core::element::view()
        .flex_1()
        .min_h(px(0.0))
        .gap_3()
        .child(when(has_entries, move || {
            nsh_core::element::view().flex_row().items_center().gap_2().flex_shrink_0()
                .child(search.clone().flex_1().min_w(px(0.0)))
                .child(when(show_types, move || {
                    menu_button().accessibility_label("按类型筛选")
                        .items(move || {
                            let mut items = vec![MenuButtonItem::new("all","全部").checked(subtype.get().is_none())];
                            for kind in media_kinds.get() {
                                items.push(MenuButtonItem::new(kind,kind).checked(subtype.get() == Some(kind)));
                            }
                            items
                        })
                        .on_select(move |id: &SharedString| subtype.set(media_kinds.get().into_iter().find(|kind| *kind == id.as_str())))
                        .w(px(36.0)).h(px(36.0)).rounded(px(18.0)).items_center().justify_center()
                        .hover(|style| style.bg(ui::muted()))
                        .child(dynamic(move || ui::icon_color(ui::Icon::Sort, 19.0, if subtype.get().is_some() { "#1680f3" } else { "#686868" })))
                }))
        }))
        .child(when(show_tabs, move || {
            nsh_core::element::view().flex_row().flex_shrink_0().gap(px(6.0)).px_2().pt(px(8.0))
                .child(scroll().horizontal().flex_1().min_w(px(0.0)).h(px(26.0))
                    .child(dynamic(move || {
                        nsh_core::element::view().flex_row().gap(px(6.0)).children(tabs().into_iter().map(move |value| {
                            let selected = move || category.get() == value;
                            button().h(px(26.0)).px(px(10.0)).flex_shrink_0().rounded(px(13.0))
                                .items_center().justify_center()
                                .on_press(move || selected_tab.set(Some(value)))
                                .bg(move || if selected() { ui::accent() } else { ui::muted() })
                                .child(text(value.label()).text_size(px(13.0)).text_color(move || {
                                    if selected() { ui::surface() } else { ui::foreground() }
                                }))
                        }))
                    })))
                .child(ui::library_sort(library_options, move || category.get() == LibraryFilter::All))
        }))
        .child(when(empty, || nsh_core::element::view().flex_1()))
        .child(when(
            move || state.with(|s| !s.library_path.is_empty()),
            move || {
                ui::pill("上一级", {
                    let parent = parent.clone();
                    move || {
                        let path = state.with_untracked(|s| {
                            s.library_path
                                .rsplit_once('/')
                                .map_or("", |(parent, _)| parent)
                                .to_owned()
                        });
                        query.set(String::new());
                        state.update(|s| s.dismiss_preview());
                        let _ = parent.send(Request::Browse(path));
                    }
                })
            },
        ))
        .child(when(
            move || matching_files.with(|files| files.is_empty()),
            move || {
                nsh_core::element::view()
                    .items_center()
                    .gap_3()
                    .px_3()
                    .py_4()
                    .child(
                        text(move || {
                            if project.with(|project| project.is_none()) {
                                "连接项目后，文件会显示在这里"
                            } else if !library_options.get().dates.active() && subtype.get().is_none() && category.get() == LibraryFilter::All
                                && query.with(|query| query.trim().is_empty())
                            {
                                "此目录暂无文件"
                            } else {
                                "没有匹配的文件"
                            }
                        })
                        .text_center()
                        .text_color(ui::secondary())
                        .text_size(px(14.0)),
                    )
                    .child(when(move || project.with(|project| project.is_none()), {
                        let choose_project = choose_project.clone();
                        move || {
                            ui::pill("连接项目", {
                                let choose_project = choose_project.clone();
                                move || pick_project(choose_project.clone())
                            })
                        }
                    }))
            },
        ))
        .child(when(
            move || !empty.get(),
            move || {
                scroll()
                    .flex_1()
                    .child(nsh_core::element::view().gap(px(16.0)).child(each(
                        matching_files,
                        |(label, _)| *label,
                        {
                            let commands = commands.clone();
                            move |group, _| {
                                let commands = commands.clone();
                                const COLLAPSED_ROWS: usize = 10;
                                let expanded = signal(false);
                                let files = computed(move || group.with(|(_, files)| {
                                    let count = if expanded.get() { files.len() } else { COLLAPSED_ROWS };
                                    files.iter().take(count).cloned().collect::<Vec<_>>()
                                }));
                                nsh_core::element::view()
                                    .gap_2()
                                    .child(
                                        text(move || group.with(|(label, _)| *label))
                                            .px_3()
                                            .text_color(ui::secondary())
                                            .text_size(px(13.0)),
                                    )
                                    .child(ui::card().overflow_hidden().py_1().child(each(
                                        files,
                                        |file| file.path.clone(),
                                        move |entry, _| {
                                            let commands = commands.clone();
                                            let star_commands = commands.clone();
                                            let starred = move || entry.with(|file| file.starred);
                                            let trigger = element_ref();
                                            let preview = button()
                                                .element_ref(&trigger)
                                                .accessibility_label(move || entry.with(|file| {
                                                    Some(SharedString::from(library_file_label(file, Local::now().timestamp())))
                                                }))
                                                .flex_1()
                                                .min_w(px(0.0))
                                                .h(px(36.0))
                                                .px_3()
                                                .flex_row()
                                                .gap_2()
                                                .items_center()
                                                .hover(|style| style.bg(ui::muted()))
                                                .on_press(move || {
                                                    let request = entry.with_untracked(|file| {
                                                        if file.kind == "directory" {
                                                            query.set(String::new());
                                                            state.update(|s| s.dismiss_preview());
                                                            Some(Request::Browse(file.path.clone()))
                                                        } else {
                                                            preview_trigger.set(Some(trigger.clone()));
                                                            state.update(|s| {
                                                                let _ = commands.send(s.request_preview(file.path.clone()));
                                                            });
                                                            return None;
                                                        }
                                                    });
                                                    if let Some(request) = request {
                                                        let _ = commands.send(request);
                                                    }
                                                })
                                                .child(when(
                                                    move || {
                                                        entry.with(|file| file.kind == "directory")
                                                    },
                                                    || ui::icon(ui::Icon::Folder, 18.0),
                                                ))
                                                .child(when(
                                                    move || {
                                                        entry.with(|file| {
                                                            file.kind != "directory"
                                                                && (file.kind != "file"
                                                                    || !LibraryFilter::is_media(
                                                                        file,
                                                                    ))
                                                        })
                                                    },
                                                    || ui::icon(ui::Icon::File, 18.0),
                                                ))
                                                .child(when(
                                                    move || entry.with(|file| file.kind == "file" && LibraryFilter::is_media(file)),
                                                    move || {
                                                        use base64::Engine as _;
                                                        let pixels = entry.with(|file| file.thumbnail.as_deref().and_then(|source| {
                                                            base64::engine::general_purpose::STANDARD.decode(source).ok()
                                                        }));
                                                        match pixels {
                                                            Some(pixels) if pixels.len() == 32 * 32 * 4 => image(nsh_core::element::ImageSrc::rgba(32, 32, pixels))
                                                                .w(px(20.0)).h(px(20.0)).rounded(px(4.0)).flex_shrink_0().into_element(),
                                                            _ => ui::icon(ui::Icon::Media, 18.0).into_element(),
                                                        }
                                                    },
                                                ))
                                                .child(
                                                    text(move || {
                                                        entry.with(|file| file.name.clone())
                                                    })
                                                    .min_w(px(0.0))
                                                    .text_color(ui::foreground())
                                                    .text_size(px(13.0))
                                                    .truncate(),
                                                );
                                            nsh_core::element::view()
                                                .group()
                                                .flex_row()
                                                .items_center()
                                                .child(preview)
                                                .child(when(
                                                    move || entry.with(|file| file.kind == "file" && (file.starred || !LibraryFilter::is_media(file))),
                                                    move || button()
                                                        .w(px(36.0))
                                                        .h(px(36.0))
                                                        .flex_shrink_0()
                                                        .opacity(move || -> f32 { if starred() { 1.0 } else { 0.0 } })
                                                        .group_hover(|style| style.opacity(1.0))
                                                        .group_focus_within(|style| style.opacity(1.0))
                                                        .items_center()
                                                        .justify_center()
                                                        .accessibility_label(move || entry.with(|file| {
                                                            let action = if starred() { "取消星标" } else { "加星标" };
                                                            Some(SharedString::from(format!("{action} {}", file.name)))
                                                        }))
                                                        .on_press({
                                                            let star_commands = star_commands.clone();
                                                            move || {
                                                                let path = entry.with_untracked(|file| file.path.clone());
                                                                let _ = star_commands.send(Request::SetFileStar(path, !starred()));
                                                            }
                                                        })
                                                        .child(text(move || if starred() { "★" } else { "☆" })
                                                            .text_color(ui::secondary())
                                                            .text_size(px(16.0))),
                                                ))
                                        },
                                    )).child(when(
                                        move || !expanded.get() && group.with(|(_, files)| files.len() > COLLAPSED_ROWS),
                                        move || button()
                                            .w_full()
                                            .h(px(36.0))
                                            .items_center()
                                            .justify_center()
                                            .hover(|style| style.bg(ui::muted()))
                                            .on_press(move || expanded.set(true))
                                            .child(text("展开")
                                                .text_color(ui::secondary())
                                                .text_size(px(13.0))),
                                    )))
                            }
                        },
                    )))
            },
        ))
        .child(when(
            move || state.with(|s| s.library_cursor.is_some()),
            move || {
                let more = more.clone();
                ui::pill("加载更多", move || {
                    if let Some(request) = state.with_untracked(|s| {
                        s.library_cursor
                            .clone()
                            .map(|cursor| Request::BrowseMore(s.library_path.clone(), cursor))
                    }) {
                        let _ = more.send(request);
                    }
                })
            },
        ))
        .child(when(
            move || state.with(|s| s.file_preview.is_some()),
            move || {
                scroll().h(px(160.0)).child(
                    ui::card().p_2().child(
                        text(move || state.with(|s| s.file_preview.clone().unwrap_or_default()))
                            .text_color(ui::foreground())
                            .text_size(px(12.0)),
                    ),
                )
            },
        ))
        .child(when(empty, || nsh_core::element::view().flex_grow(2.0)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_tabs_combine_media_and_remove_the_last_star() {
        let file = |name: &str| crate::bridge::FileEntry {
            name: name.into(),
            path: name.into(),
            kind: "file".into(),
            modified_at: None,
            thumbnail: None,
            starred: false,
        };
        let media = [file("c.PNG"), file("d.mp4")];
        assert_eq!(LibraryFilter::tabs(&media).len(), 1);
        assert!(media.iter().all(|item| LibraryFilter::Media.matches(item)));
        let mut mixed = media.to_vec();
        mixed.push(file("note.txt"));
        assert_eq!(
            LibraryFilter::tabs(&mixed)
                .into_iter()
                .map(LibraryFilter::label)
                .collect::<Vec<_>>(),
            ["全部", "媒体", "文件"]
        );
        mixed[2].starred = true;
        assert_eq!(
            LibraryFilter::tabs(&mixed)
                .into_iter()
                .map(LibraryFilter::label)
                .collect::<Vec<_>>(),
            ["已加星标", "全部", "媒体", "文件"]
        );
        assert_eq!(
            mixed
                .iter()
                .filter(|item| LibraryFilter::Pinned.matches(item))
                .count(),
            1
        );
        assert_eq!(LibraryFilter::tabs(&mixed[2..]).len(), 2);
        mixed[2].starred = false;
        assert_eq!(LibraryFilter::tabs(&mixed[2..]).len(), 1);
        assert!(!LibraryFilter::tabs(&mixed).contains(&LibraryFilter::Pinned));
        assert!(LibraryFilter::tabs(&[]).is_empty());
    }

    #[test]
    fn library_sort_preserves_unique_groups_and_local_date_boundaries() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 12).unwrap();
        let file = |name: &str, days: i64| crate::bridge::FileEntry {
            name: name.into(),
            path: name.into(),
            kind: "file".into(),
            modified_at: Some(
                (today - chrono::Duration::days(days))
                    .and_hms_opt(12, 0, 0)
                    .unwrap()
                    .and_local_timezone(Local)
                    .unwrap()
                    .timestamp(),
            ),
            thumbnail: None,
            starred: false,
        };
        assert!(LibraryFilter::Files.matches(&file("b.txt", 0)));
        let files = vec![
            file("c.PNG", 0),
            file("b.txt", 7),
            file("A.png", 0),
            file("d.mp4", 6),
        ];
        let mut options = ui::LibraryOptions {
            by_name: true,
            ascending: true,
            ..Default::default()
        };
        let groups = library_groups(files.clone(), options, today, None);
        assert_eq!(
            groups.iter().map(|g| g.0).collect::<Vec<_>>(),
            ["今天", "本周", "更早"]
        );
        assert_eq!(
            groups[0]
                .1
                .iter()
                .map(|f| f.name.as_str())
                .collect::<Vec<_>>(),
            ["A.png", "c.PNG"]
        );
        let single = library_groups(files.clone(), options, today, Some("文件"));
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].0, "文件");
        assert_eq!(
            single[0]
                .1
                .iter()
                .map(|f| f.name.as_str())
                .collect::<Vec<_>>(),
            ["A.png", "b.txt", "c.PNG", "d.mp4"]
        );
        options.by_type = true;
        options.dates.week = true;
        let groups = library_groups(files.clone(), options, today, None);
        assert_eq!(
            groups
                .iter()
                .map(|(k, v)| (*k, v.len()))
                .collect::<Vec<_>>(),
            [("媒体", 3)]
        );
        options.dates.earlier = true;
        let count = |options| {
            library_groups(files.clone(), options, today, None)
                .iter()
                .map(|(_, rows)| rows.len())
                .sum::<usize>()
        };
        assert_eq!(count(options), 4);
        options.dates.today = true;
        assert_eq!(count(options), 4);
        options.dates.week = false;
        assert_eq!(count(options), 3);
        options.dates.today = false;
        let groups = library_groups(files, options, today, None);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].1[0].name, "b.txt");
    }

    #[test]
    fn name_sort_uses_numeric_chinese_collation_and_newest_first_for_ties() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
        let files = [
            ("报告10", 1),
            ("报告2", 2),
            ("报告02", 3),
            ("阿", 4),
            ("张", 5),
        ]
        .map(|(name, timestamp)| crate::bridge::FileEntry {
            name: name.into(),
            path: name.into(),
            kind: "file".into(),
            modified_at: Some(timestamp),
            thumbnail: None,
            starred: false,
        });
        let sorted = |ascending| {
            let options = ui::LibraryOptions {
                by_name: true,
                ascending,
                ..Default::default()
            };
            library_groups(files.to_vec(), options, today, None)
                .into_iter()
                .flat_map(|(_, rows)| rows.into_iter().map(|file| file.name))
                .collect::<Vec<_>>()
        };
        assert_eq!(sorted(true), ["阿", "报告02", "报告2", "报告10", "张"]);
        assert_eq!(sorted(false), ["张", "报告10", "报告02", "报告2", "阿"]);
    }

    #[test]
    fn stars_move_between_groups_without_duplicate_rows() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
        let entry = |name: &str, age: i64, starred| crate::bridge::FileEntry {
            name: name.into(),
            path: name.into(),
            kind: "file".into(),
            modified_at: Some(
                (today - chrono::Duration::days(age))
                    .and_hms_opt(12, 0, 0)
                    .unwrap()
                    .and_local_timezone(Local)
                    .unwrap()
                    .timestamp(),
            ),
            thumbnail: None,
            starred,
        };
        let mut files = vec![
            entry("a.txt", 7, false),
            entry("b.txt", 1, false),
            entry("c.txt", 0, false),
            entry("z.txt", 1, true),
        ];
        let mut options = ui::LibraryOptions {
            ascending: true,
            ..Default::default()
        };
        let labels = |files: Vec<_>, options| {
            library_groups(files, options, today, None)
                .into_iter()
                .map(|(label, rows)| (label, rows.len()))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            labels(files.clone(), options),
            [("已加星标", 1), ("更早", 1), ("本周", 1), ("今天", 1)]
        );
        options.by_name = true;
        assert_eq!(
            labels(files.clone(), options),
            [("已加星标", 1), ("今天", 1), ("本周", 1), ("更早", 1)]
        );
        options.by_type = true;
        assert_eq!(
            labels(files.clone(), options),
            [("已加星标", 1), ("文件", 3)]
        );
        files[3].starred = false;
        assert_eq!(labels(files, options), [("文件", 4)]);
    }

    #[test]
    fn timeline_groups_only_consecutive_messages_from_the_same_role_and_day() {
        let messages: Vec<_> = [
            ("assistant", "2026-12-01T12:00:00Z"),
            ("assistant", "2026-12-01T12:01:00Z"),
            ("user", "2026-12-01T12:02:00Z"),
            ("user", "2026-12-02T12:02:00Z"),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (role, at))| Message {
            id: index.to_string(),
            role: role.into(),
            text: String::new(),
            at: Some(at.into()),
        })
        .collect();

        let rows = timeline_rows(&messages);
        assert_eq!(
            rows.iter()
                .map(|row| (row.joins_previous, row.joins_next))
                .collect::<Vec<_>>(),
            [(false, true), (true, false), (false, false), (false, false)],
        );
    }
}
