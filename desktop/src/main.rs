#![forbid(unsafe_code)]

mod bridge;
mod sound;
mod timeline;

use std::sync::mpsc::{Receiver, Sender};

use bridge::{Event, HistoryEntry};
use rune::tok::{self, Theme, motion, type_};
use rune::{App, AppSpec, Cx, El, TextEdit, Tx, col, el, row, text, text_input};

#[derive(Default)]
struct Turn {
    prompt: String,
    reply: String,
    failed: bool,
    progress: Vec<String>,
}

struct Chat {
    draft: TextEdit,
    turns: Vec<Turn>,
    history: Option<Vec<HistoryEntry>>,
    timeline: timeline::Timeline,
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
}

impl Default for Chat {
    fn default() -> Self {
        Self {
            draft: TextEdit::new(""),
            turns: Vec::new(),
            history: None,
            timeline: timeline::Timeline::default(),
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

    fn sync_timeline(&mut self) {
        self.timeline.rebuild(self.history.as_deref().unwrap_or_default(), &self.turns, self.busy);
    }

    fn apply(&mut self, event: Event) {
        let event = match event {
            Event::History(entries) => {
                self.history.get_or_insert(entries);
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
            Event::Model(_) | Event::History(_) | Event::ConnectionError(_) => unreachable!(),
            Event::Delta(body) => turn.reply.push_str(&body),
            Event::Status(status) => {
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
                    self.status = "Ready".into();
                }
                self.busy = false;
                if self.audio && !self.fixture && !awaiting_approval {
                    sound::play();
                }
            }
            Event::Error(body) => {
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

fn button(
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
        .h(40.0)
        .px(14.0)
        .center()
        .radius(9.0)
        .motion(motion::SNAPPY)
        .fill(if active {
            theme.text.alpha(0.14)
        } else {
            theme.card
        })
        .hover(theme.text.alpha(0.18))
        .press_scale(0.96)
        .child(text(title).font(type_::LABEL).color(theme.text))
        .on_press(action)
}

fn view(chat: &Chat, cx: &mut Cx<Chat>) -> El {
    let dark = cx.system_dark();
    let theme = tok::theme(dark);
    let palette = session_view::palette::pal(dark);
    let transcript = session_view::read_only(
        chat,
        palette,
        &chat.timeline.transcript.session,
        Some(&chat.timeline.transcript),
    );
    let composer = text_input(&chat.draft, type_::BODY)
        .key("composer")
        .label("Message")
        .placeholder("Message the agent", theme.text_secondary)
        .color(theme.text)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .h(44.0)
        .padding(12.0)
        .radius(9.0)
        .fill(theme.card)
        .on_edit(|state: &mut Chat| &mut state.draft)
        .on_submit(|state: &mut Chat, _| state.send());
    col()
        .w_full()
        .h_full()
        .padding(24.0)
        .pt(cx.titlebar_inset().max(24.0))
        .gap(12.0)
        .fill(theme.bg)
        .child(
            row()
                .w_full()
                .justify_between()
                .center_y()
                .child(
                    col()
                        .gap(4.0)
                        .shrink()
                        .min_w(0.0)
                        .child(text("LofiBot").font(type_::TITLE).color(theme.text))
                        .child(
                            text(chat.model.as_deref().map_or_else(
                                || "No active model".into(),
                                |label| format!("Default model: {label}"),
                            ))
                                .key("active-model")
                                .font(type_::LABEL)
                                .color(theme.text_secondary)
                                .w_full(),
                        ),
                )
                .child(button(
                    "audio",
                    if chat.audio { "Sound on" } else { "Sound off" },
                    theme,
                    chat.audio,
                    |state| {
                        state.audio = !state.audio;
                    },
                )),
        )
        .child(
            transcript
                .grow(1.0)
                .shrink()
                .min_h(0.0),
        )
        .child(
            text(chat.connection_error.as_ref().unwrap_or(&chat.status).clone())
                .key("status")
                .font(type_::LABEL)
                .color(theme.text_secondary)
                .w_full(),
        )
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(composer)
                .child(button(
                    "send",
                    if chat.checking_model {
                        "Checking…"
                    } else if chat.busy {
                        "Working…"
                    } else {
                        "Send"
                    },
                    theme,
                    !chat.busy && !chat.checking_model,
                    Chat::send,
                )),
        )
        .children(session_view::overlays(chat, palette, cx))
}

fn main() {
    App::new(AppSpec {
        min_size: Some((460.0, 420.0)),
        scenes: &[("example", Chat::fixture)],
        setup: Some(|chat, waker| {
            chat.timeline.view.setup(waker.clone(), chat.fixture);
            if !chat.fixture {
                let (requests, events, shutdown) = bridge::connect(waker);
                chat.requests = Some(requests);
                chat.events = Some(events);
                chat.shutdown = shutdown;
            }
        }),
        poll: Some(Chat::poll),
        ..AppSpec::new("LofiBot", (840.0, 640.0), Chat::default, view)
    })
    .on_close(Chat::close)
    .on_quit(Chat::close)
    .run();
}


#[cfg(test)]
mod tests {
    use super::*;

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
