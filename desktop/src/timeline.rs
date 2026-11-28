use opencode_kit::model::{Assistant, Message, Part, TextPhase, Transcript};
use rune_knobs::Knobs;
use session_view::{TimelineHost, ViewState};

use crate::bridge::{HistoryEntry, HistoryRole};
use crate::{Chat, Turn};

pub(crate) struct Timeline {
    pub(crate) transcript: Transcript,
    pub(crate) view: ViewState,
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
            view: ViewState::default(),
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
                HistoryRole::Assistant => assistant(id, &[], &entry.text, false, false),
            }
        }));
        for (index, turn) in turns.iter().enumerate() {
            messages.push(Message::User {
                id: format!("prompt-{index}"),
                text: turn.prompt.clone(),
            });
            messages.push(assistant(
                format!("response-{index}"),
                &turn.progress,
                &turn.reply,
                turn.failed,
                busy && index + 1 == turns.len(),
            ));
        }
    }
}

fn assistant(id: String, progress: &[String], reply: &str, failed: bool, open: bool) -> Message {
    let mut message = Assistant {
        id,
        completed: (!open).then_some(0),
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

    fn code_block_lang(&self, _: &str) -> bool {
        // Render fenced code without taking ownership of custom plugin UI markup.
        false
    }

    fn expanded(&self) -> &session_view::disclosure::Disclosures {
        &self.timeline.view.expanded
    }

    fn expanded_mut(&mut self) -> &mut session_view::disclosure::Disclosures {
        &mut self.timeline.view.expanded
    }

    fn copied_state(&self) -> &session_view::copied::Copied {
        &self.timeline.view.copied
    }

    fn copied_state_mut(&mut self) -> &mut session_view::copied::Copied {
        &mut self.timeline.view.copied
    }

    fn working_state(&self) -> &session_view::working::Working {
        &self.timeline.view.working
    }

    fn working_state_mut(&mut self) -> &mut session_view::working::Working {
        &mut self.timeline.view.working
    }

    fn diagrams(&self) -> &session_view::diagram::Diagrams {
        &self.timeline.view.diagram
    }

    fn diagrams_mut(&mut self) -> &mut session_view::diagram::Diagrams {
        &mut self.timeline.view.diagram
    }

    fn media_store(&self) -> &session_view::images::MediaStore {
        &self.timeline.view.media
    }

    fn media_store_mut(&mut self) -> &mut session_view::images::MediaStore {
        &mut self.timeline.view.media
    }

    fn line_hold(&self) -> &session_view::line_reveal::Hold {
        &self.timeline.view.line_hold
    }

    fn line_hold_mut(&mut self) -> &mut session_view::line_reveal::Hold {
        &mut self.timeline.view.line_hold
    }

    fn ends(&self) -> &session_view::jump::Ends {
        &self.timeline.view.ends
    }

    fn ends_mut(&mut self) -> &mut session_view::jump::Ends {
        &mut self.timeline.view.ends
    }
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
            ..Turn::default()
        }], false);
        let Some(Message::Assistant(failed)) = timeline.transcript.messages.last() else {
            panic!("expected assistant error");
        };
        assert_eq!(failed.error.as_deref(), Some("offline"));
        assert!(failed.parts.is_empty());
    }
}
