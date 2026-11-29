use opencode_kit::model::{Assistant, Message, ModelRef, Notice, NoticeKind, Part, TextPhase, Transcript};
use rune_knobs::Knobs;
use session_view::TimelineHost;

use crate::bridge::{HistoryEntry, HistoryRole};
use crate::{Chat, Turn};

pub(crate) struct Timeline {
    pub(crate) transcript: Transcript,
    pub(crate) clock: f64,
    knobs: Knobs,
    revision: u64,
}

impl Default for Timeline {
    fn default() -> Self {
        Self {
            transcript: Transcript {
                session: std::env::var("LOFIBOT_DESKTOP_CONVERSATION")
                    .unwrap_or_else(|_| "local".into()),
                messages: Vec::new(),
            },
            clock: 0.0,
            knobs: Knobs::default(),
            revision: 0,
        }
    }
}

impl Timeline {
    pub(crate) fn rebuild(&mut self, history: &[HistoryEntry], turns: &[Turn], busy: bool) {
        self.revision = self.revision.wrapping_add(1);
        let messages = &mut self.transcript.messages;
        messages.clear();
        messages.extend(history.iter().map(|entry| {
            let id = format!("saved-{}", entry.id);
            match entry.role {
                HistoryRole::User => Message::User {
                    id,
                    text: entry.text.clone(),
                },
                HistoryRole::Assistant => assistant(id, &[], &entry.text, false, None, 0, Some(0)),
            }
        }));
        for (index, turn) in turns.iter().enumerate() {
            messages.push(Message::User {
                id: format!("prompt-{index}"),
                text: turn.prompt.clone(),
            });
            if let Some(end) = turn.completed_at.filter(|_| turn.started_at > 0) {
                let elapsed = end.saturating_sub(turn.started_at) as f64 / 1000.0;
                let status = if turn.failed { "Failed after" } else { "Worked for" };
                messages.push(Message::Notice(Notice {
                    id: format!("reply-header-{index}"),
                    kind: NoticeKind::Text(format!("LofiBot · {status} {elapsed:.1}s")),
                }));
            }
            messages.push(assistant(
                format!("response-{index}"),
                &turn.progress,
                &turn.reply,
                turn.failed,
                turn.model.as_deref(),
                turn.started_at,
                if busy && index + 1 == turns.len() {
                    None
                } else {
                    turn.completed_at.or(Some(0))
                },
            ));
        }
    }
}

fn assistant(
    id: String,
    progress: &[String],
    reply: &str,
    failed: bool,
    model: Option<&str>,
    created: i64,
    completed: Option<i64>,
) -> Message {
    let mut message = Assistant {
        id,
        created,
        completed,
        agent: Some("LofiBot".into()),
        model: model.map(|id| ModelRef { id: id.into(), ..ModelRef::default() }),
        error: failed.then(|| reply.to_owned()),
        ..Assistant::default()
    };
    for status in progress {
        message.set_text_phase(message.parts.len(), TextPhase::Commentary);
        message.parts.push(Part::Text { text: status.clone() });
    }
    if !failed && !reply.is_empty() {
        message.set_text_phase(message.parts.len(), TextPhase::FinalAnswer);
        message.parts.push(Part::Text { text: reply.to_owned() });
    }
    Message::Assistant(message)
}

impl TimelineHost for Chat {
    fn knobs(&self) -> &Knobs {
        &self.timeline.knobs
    }

    fn clock(&self) -> f64 {
        self.timeline.clock
    }

    fn active_session_id(&self) -> Option<&str> {
        Some(&self.timeline.transcript.session)
    }

    fn transcript(&self, session: &str) -> Option<&Transcript> {
        let transcript = &self.timeline.transcript;
        (session == transcript.session).then_some(transcript)
    }

    fn transcript_version(&self, session: &str) -> Option<u64> {
        (session == self.timeline.transcript.session).then_some(self.timeline.revision)
    }

    fn timeline_busy(&self, _: &Transcript) -> bool {
        self.busy
    }

    fn is_session_live(&self, session: &str) -> bool {
        session == self.timeline.transcript.session && self.busy
    }

    fn timeline_detail(&self) -> session_view::detail::Detail {
        use session_view::detail::{Activity, Category, Detail, Placement};

        let mut detail = Detail::default();
        detail.set(Category::Notices, Activity {
            placement: Placement::Separate,
            expanded: false,
        });
        detail
    }

    fn code_block_lang(&self, _: &str) -> bool {
        // Render fenced code without taking ownership of custom plugin UI markup.
        false
    }

    fn open_link(&mut self, url: &str, tx: &mut rune::Tx) {
        if url.starts_with("https://") || url.starts_with("http://") {
            let _ = tx.open_url(url);
        }
    }

    session_view::delegate_view_state!(timeline_view);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_history_before_live_prompt_and_keeps_progress_separate() {
        let mut timeline = Timeline::default();
        let history = [
            HistoryEntry {
                id: "prompt".into(),
                role: HistoryRole::User,
                text: "first\nrequest".into(),
            },
            HistoryEntry {
                id: "reply".into(),
                role: HistoryRole::Assistant,
                text: "saved result".into(),
            },
        ];
        let turns = [Turn {
            prompt: "second request".into(),
            progress: vec!["Queued".into()],
            reply: "live output".into(),
            failed: false,
            model: Some("Test model".into()),
            started_at: 900,
            completed_at: None,
        }];

        timeline.rebuild(&history, &turns, true);
        let [Message::User { text, .. }, Message::Assistant(saved), Message::User { .. }, Message::Assistant(live)] =
            timeline.transcript.messages.as_slice()
        else {
            panic!("expected the two restored messages before the live turn");
        };
        assert_eq!(text, "first\nrequest");
        assert!(saved.completed.is_some());
        assert!(live.completed.is_none());
        assert_eq!(live.created, 900);
        assert_eq!(live.agent.as_deref(), Some("LofiBot"));
        assert_eq!(live.model.as_ref().map(|model| model.id.as_str()), Some("Test model"));
        assert_eq!(live.text_phase(0), Some(TextPhase::Commentary));
        assert_eq!(live.text_phase(1), Some(TextPhase::FinalAnswer));
        assert!(matches!(&live.parts[1], Part::Text { text } if text == "live output"));
    }

    #[test]
    fn exposes_failed_turn_in_the_timeline_error_slot() {
        let mut timeline = Timeline::default();
        timeline.rebuild(&[], &[Turn {
            prompt: "test".into(),
            reply: "offline".into(),
            failed: true,
            started_at: 900,
            completed_at: Some(1200),
            ..Turn::default()
        }], false);
        let Some(Message::Assistant(failed)) = timeline.transcript.messages.last() else {
            panic!("expected assistant error");
        };
        assert_eq!(failed.error.as_deref(), Some("offline"));
        assert_eq!(failed.completed, Some(1200));
        assert!(matches!(&timeline.transcript.messages[1], Message::Notice(header)
            if header.kind == NoticeKind::Text("LofiBot · Failed after 0.3s".into())));
        assert!(failed.parts.is_empty());
    }
}
