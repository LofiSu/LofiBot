use std::collections::{HashMap, HashSet};

use opencode_kit::model::{Assistant, Message, Part, TextPhase, Transcript};
use rune_knobs::Knobs;
use session_view::TimelineHost;

use crate::bridge::{ApprovalContinuation, ContinuationReply, HistoryEntry, HistoryRole};
use crate::{Chat, Turn};

pub(crate) struct Timeline {
    pub(crate) transcript: Transcript,
    pub(crate) clock: f64,
    knobs: Knobs,
    revision: u64,
    continuation_session: String,
    continuation_slots: HashMap<String, usize>,
    /// Results that arrived after a turn ended, each with the turn count when it arrived.
    late: Vec<(usize, ContinuationReply)>,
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
            continuation_session: String::new(),
            continuation_slots: HashMap::new(),
            late: Vec::new(),
        }
    }
}

impl Timeline {
    /// Keep a result that arrived after its turn ended. It sits after the turns that existed when it
    /// arrived and before any later one, and a reload of the saved history replaces it (same id).
    pub(crate) fn add_late(&mut self, turns: usize, busy: bool, replies: Vec<ContinuationReply>) {
        // Decide which conversation these belong to first: otherwise the first rebuild would take
        // an unset session for a switch and discard what was just added.
        self.follow_session();
        let slot = turns.saturating_sub(usize::from(busy));
        for reply in replies {
            if !self.late.iter().any(|(_, known)| known.id == reply.id) {
                self.late.push((slot, reply));
            }
        }
    }

    /// Slots and late results belong to one conversation; drop them when the transcript moves to another.
    fn follow_session(&mut self) {
        if self.continuation_session != self.transcript.session {
            self.continuation_session.clone_from(&self.transcript.session);
            self.continuation_slots.clear();
            self.late.clear();
        }
    }

    pub(crate) fn observe_continuations(&mut self, turns: usize, busy: bool, continuations: &[ApprovalContinuation]) {
        self.follow_session();
        let slot = turns.saturating_sub(usize::from(busy));
        for reply in continuations.iter().flat_map(|item| &item.replies) {
            self.continuation_slots.entry(reply.id.clone()).or_insert(slot);
        }
    }

    pub(crate) fn rebuild(
        &mut self,
        history: &[HistoryEntry],
        turns: &[Turn],
        busy: bool,
        continuations: &[ApprovalContinuation],
    ) {
        self.revision = self.revision.wrapping_add(1);
        self.observe_continuations(turns.len(), busy, continuations);
        let messages = &mut self.transcript.messages;
        messages.clear();
        messages.extend(history.iter().map(|entry| {
            let id = format!("saved-{}", entry.id);
            match entry.role {
                HistoryRole::User => Message::User {
                    id,
                    text: entry.text.clone(),
                },
                HistoryRole::Assistant => assistant(id, &[], &entry.text, None, false),
            }
        }));
        let mut known_ids: HashSet<&str> = history.iter().map(|entry| entry.id.as_str()).collect();
        let mut replies: Vec<_> = continuations
            .iter()
            .flat_map(|item| &item.replies)
            .filter(|reply| known_ids.insert(&reply.id))
            .map(|reply| {
                let slot = self.continuation_slots[&reply.id];
                (slot, reply)
            })
            .collect();
        for (slot, reply) in &self.late {
            if known_ids.insert(&reply.id) {
                replies.push((*slot, reply));
            }
        }
        replies.sort_by(|(left_slot, left), (right_slot, right)| {
            (left_slot, &left.created_at, &left.id).cmp(&(right_slot, &right.created_at, &right.id))
        });
        let mut replies = replies.into_iter().peekable();
        for (index, turn) in turns.iter().enumerate() {
            while replies.peek().is_some_and(|(slot, _)| *slot == index) {
                let (_, reply) = replies.next().expect("checked continuation reply");
                messages.push(assistant(format!("saved-{}", reply.id), &[], &reply.text, None, false));
            }
            if !turn.restored_prompt {
                messages.push(Message::User {
                    id: format!("prompt-{index}"),
                    text: turn.prompt.clone(),
                });
            }
            let response = match (turn.reply.is_empty(), turn.preview.is_empty()) {
                (_, true) => std::borrow::Cow::Borrowed(turn.reply.as_str()),
                (true, false) => std::borrow::Cow::Borrowed(turn.preview.as_str()),
                (false, false) => std::borrow::Cow::Owned(format!("{}\n\n{}", turn.reply, turn.preview)),
            };
            messages.push(assistant(
                format!("response-{index}"),
                &turn.progress,
                &response,
                turn.error.as_deref(),
                busy && index + 1 == turns.len(),
            ));
        }
        messages.extend(replies.map(|(_, reply)| {
            assistant(format!("saved-{}", reply.id), &[], &reply.text, None, false)
        }));
    }
}

fn assistant(id: String, progress: &[String], reply: &str, error: Option<&str>, open: bool) -> Message {
    let mut message = Assistant {
        id,
        completed: (!open).then_some(0),
        error: error.map(str::to_owned),
        ..Assistant::default()
    };
    for status in progress {
        message.set_text_phase(message.parts.len(), TextPhase::Commentary);
        message.parts.push(Part::Text { text: status.clone() });
    }
    if !reply.is_empty() {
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
    fn approval_reply_keeps_the_slot_observed_before_chat_completion() {
        let mut timeline = Timeline::default();
        let continuations = [ApprovalContinuation {
            task_id: "task-1".into(),
            approval_id: "approval-1".into(),
            decision: crate::bridge::ContinuationDecision::Approved,
            state: crate::bridge::ContinuationState::Completed,
            replies: vec![crate::bridge::ContinuationReply {
                id: "continued".into(), text: "Approval result".into(), created_at: "2026-11-29".into(),
            }],
        }];
        timeline.observe_continuations(1, true, &continuations);
        let turns = [Turn { prompt: "Concurrent chat".into(), ..Turn::default() }];
        timeline.rebuild(&[], &turns, false, &continuations);
        let [Message::Assistant(approval), Message::User { .. }, Message::Assistant(_)] =
            timeline.transcript.messages.as_slice() else { panic!("unexpected message order") };
        assert_eq!(approval.id, "saved-continued");
    }

    fn late(id: &str, text: &str) -> crate::bridge::ContinuationReply {
        crate::bridge::ContinuationReply { id: id.into(), text: text.into(), created_at: "2026-12-10T00:00:00Z".into() }
    }
    fn ids(timeline: &Timeline) -> Vec<String> {
        timeline.transcript.messages.iter().map(|message| match message {
            Message::User { id, .. } => id.clone(),
            Message::Assistant(assistant) => assistant.id.clone(),
            other => panic!("unexpected message kind in a chat timeline: {other:?}"),
        }).collect()
    }

    #[test]
    fn a_late_result_sits_after_the_turn_it_arrived_in_and_before_the_next_one() {
        let mut timeline = Timeline::default();
        let turn = |prompt: &str| Turn { prompt: prompt.into(), reply: "ok".into(), ..Turn::default() };
        let mut turns = vec![turn("first")];
        timeline.add_late(turns.len(), false, vec![late("result-1", "Final report")]);
        timeline.rebuild(&[], &turns, false, &[]);
        assert_eq!(ids(&timeline), ["prompt-0", "response-0", "saved-result-1"]);
        // A message sent afterwards comes after the result that was already shown.
        turns.push(turn("second"));
        timeline.rebuild(&[], &turns, false, &[]);
        assert_eq!(ids(&timeline), ["prompt-0", "response-0", "saved-result-1", "prompt-1", "response-1"]);
        // A result that arrives while a turn is running goes before that running turn, not after it.
        timeline.add_late(turns.len(), true, vec![late("result-2", "Another")]);
        timeline.rebuild(&[], &turns, true, &[]);
        assert_eq!(ids(&timeline), ["prompt-0", "response-0", "saved-result-1", "saved-result-2", "prompt-1", "response-1"]);
    }

    #[test]
    fn a_late_result_is_kept_once_and_yields_to_the_saved_history_after_a_reload() {
        let mut timeline = Timeline::default();
        let turns = [Turn { prompt: "first".into(), reply: "ok".into(), ..Turn::default() }];
        timeline.add_late(1, false, vec![late("result-1", "Final report")]);
        timeline.add_late(1, false, vec![late("result-1", "Final report")]); // a repeated poll
        assert_eq!(timeline.late.len(), 1, "a repeated result is stored once, not accumulated");
        timeline.rebuild(&[], &turns, false, &[]);
        assert_eq!(ids(&timeline).iter().filter(|id| id.as_str() == "saved-result-1").count(), 1);
        // The history reload now contains the same reply (same id): it is shown once, from the history.
        let history = [HistoryEntry { id: "result-1".into(), role: HistoryRole::Assistant, request_id: None, preview_id: None, text: "Final report".into() }];
        timeline.rebuild(&history, &turns, false, &[]);
        assert_eq!(ids(&timeline).iter().filter(|id| id.as_str() == "saved-result-1").count(), 1);
        assert_eq!(ids(&timeline)[0], "saved-result-1");
    }

    #[test]
    fn late_results_do_not_follow_a_switch_to_another_conversation() {
        let mut timeline = Timeline::default();
        timeline.add_late(0, false, vec![late("result-1", "Final report")]);
        timeline.rebuild(&[], &[], false, &[]);
        assert_eq!(ids(&timeline), ["saved-result-1"]);
        timeline.transcript.session = "another".into();
        timeline.rebuild(&[], &[], false, &[]);
        assert!(ids(&timeline).is_empty());
    }

    #[test]
    fn restores_history_before_live_prompt_and_keeps_progress_separate() {
        let mut timeline = Timeline::default();
        let history = [
            HistoryEntry {
                id: "prompt".into(),
                role: HistoryRole::User,
                request_id: None,
                preview_id: None,
                text: "first\nrequest".into(),
            },
            HistoryEntry {
                id: "reply".into(),
                role: HistoryRole::Assistant,
                request_id: None,
                preview_id: None,
                text: "saved result".into(),
            },
        ];
        let turns = [Turn {
            prompt: "second request".into(),
            progress: vec!["Queued".into()],
            reply: "live output".into(),
            ..Turn::default()
        }];

        timeline.rebuild(&history, &turns, true, &[]);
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
    fn continuation_replies_keep_their_place_and_deduplicate_persisted_ids() {
        let history = [HistoryEntry {
            id: "known".into(),
            role: HistoryRole::Assistant,
            request_id: None,
            preview_id: None,
            text: "Saved reply".into(),
        }];
        let reply = |id: &str| crate::bridge::ContinuationReply {
            id: id.into(),
            text: "Continuation reply".into(),
            created_at: "2026-11-29T10:00:00Z".into(),
        };
        let continuations = [ApprovalContinuation {
            task_id: "task".into(),
            approval_id: "approval".into(),
            decision: crate::bridge::ContinuationDecision::Approved,
            state: crate::bridge::ContinuationState::Completed,
            replies: vec![reply("known"), reply("new"), reply("new")],
        }];
        let mut timeline = Timeline::default();
        timeline.rebuild(&history, &[], false, &continuations);

        let turns = [Turn { prompt: "Another request".into(), ..Turn::default() }];
        for busy in [true, false] {
            timeline.rebuild(&history, &turns, busy, &continuations);
            let [Message::Assistant(saved), Message::Assistant(new), Message::User { .. }, Message::Assistant(_)] =
                timeline.transcript.messages.as_slice()
            else {
                panic!("expected exactly one saved and one continued reply before the next turn");
            };
            assert_eq!(saved.id, "saved-known");
            assert_eq!(new.id, "saved-new");
        }
    }

    #[test]
    fn displays_a_committed_reply_and_terminal_error_together() {
        let mut timeline = Timeline::default();
        timeline.rebuild(&[], &[Turn {
            prompt: "test".into(),
            reply: "Saved answer".into(),
            error: Some("offline".into()),
            ..Turn::default()
        }], false, &[]);
        let Some(Message::Assistant(failed)) = timeline.transcript.messages.last() else {
            panic!("expected assistant error");
        };
        assert_eq!(failed.error.as_deref(), Some("offline"));
        assert!(matches!(failed.parts.as_slice(), [Part::Text { text }] if text == "Saved answer"));
    }
}
