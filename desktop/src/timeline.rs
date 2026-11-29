use std::collections::{HashMap, HashSet};

use opencode_kit::model::{Assistant, Message, ModelRef, Notice, NoticeKind, Part, TextPhase, Transcript};
use rune_knobs::Knobs;
use session_view::TimelineHost;

use crate::bridge::{ApprovalContinuation, HistoryEntry, HistoryRole};
use crate::{Chat, Turn};

pub(crate) struct Timeline {
    pub(crate) transcript: Transcript,
    pub(crate) clock: f64,
    knobs: Knobs,
    revision: u64,
    continuation_session: String,
    continuation_slots: HashMap<String, usize>,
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
        }
    }
}

impl Timeline {
    pub(crate) fn observe_continuations(&mut self, turns: usize, busy: bool, continuations: &[ApprovalContinuation]) {
        if self.continuation_session != self.transcript.session {
            self.continuation_session.clone_from(&self.transcript.session);
            self.continuation_slots.clear();
        }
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
        for entry in history {
            let id = format!("saved-{}", entry.id);
            match entry.role {
                HistoryRole::User => messages.push(Message::User { id, text: entry.text.clone() }),
                HistoryRole::Assistant => {
                    if let Some(author) = &entry.author {
                        messages.push(Message::Notice(Notice {
                            id: format!("{id}-author"),
                            kind: NoticeKind::Text(author.clone()),
                        }));
                    }
                    messages.push(assistant(id, &[], &entry.text, None, None, 0, Some(0), entry.author.as_deref()));
                }
            }
        }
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
        replies.sort_by(|(left_slot, left), (right_slot, right)| {
            (left_slot, &left.created_at, &left.id).cmp(&(right_slot, &right.created_at, &right.id))
        });
        let mut replies = replies.into_iter().peekable();
        for (index, turn) in turns.iter().enumerate() {
            while replies.peek().is_some_and(|(slot, _)| *slot == index) {
                let (_, reply) = replies.next().expect("checked continuation reply");
                messages.push(assistant(format!("saved-{}", reply.id), &[], &reply.text, None, None, 0, Some(0), None));
            }
            messages.push(Message::User {
                id: format!("prompt-{index}"),
                text: turn.prompt.clone(),
            });
            if let Some(end) = turn.completed_at.filter(|_| turn.started_at > 0) {
                let elapsed = activity_duration(end.saturating_sub(turn.started_at).max(0));
                let status = if turn.stopped {
                    "Stopped after"
                } else if turn.error.is_some() {
                    "Failed after"
                } else {
                    "Worked for"
                };
                messages.push(Message::Notice(Notice {
                    id: format!("reply-header-{index}"),
                    kind: NoticeKind::Text(format!("{} · {status} {elapsed}", turn.author.as_deref().unwrap_or("LofiBot"))),
                }));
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
                turn.model.as_deref(),
                turn.started_at,
                if busy && index + 1 == turns.len() {
                    None
                } else {
                    turn.completed_at.or(Some(0))
                },
                turn.author.as_deref(),
            ));
        }
        messages.extend(replies.map(|(_, reply)| {
            assistant(format!("saved-{}", reply.id), &[], &reply.text, None, None, 0, Some(0), None)
        }));
    }
}

fn activity_duration(millis: i64) -> String {
    let seconds = millis / 1000;
    match seconds {
        0 => format!("{millis}ms"),
        1..=59 => format!("{seconds}s"),
        _ => format!("{}m {}s", seconds / 60, seconds % 60),
    }
}

fn assistant(
    id: String,
    progress: &[String],
    reply: &str,
    error: Option<&str>,
    model: Option<&str>,
    created: i64,
    completed: Option<i64>,
    author: Option<&str>,
) -> Message {
    let mut message = Assistant {
        id,
        created,
        completed,
        agent: Some(author.unwrap_or("LofiBot").into()),
        model: model.map(|id| ModelRef { id: id.into(), ..ModelRef::default() }),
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

    fn timeline_detail(&self) -> session_view::detail::Detail {
        use session_view::detail::{Activity, Category, Detail, Placement};

        let mut detail = Detail::default();
        detail.set(Category::Notices, Activity {
            placement: Placement::Separate,
            expanded: false,
        });
        detail.set(Category::Commentary, Activity {
            placement: Placement::Grouped,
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

    #[test]
    fn restores_history_before_live_prompt_and_keeps_progress_separate() {
        let mut timeline = Timeline::default();
        let history = [
            HistoryEntry {
                id: "prompt".into(),
                role: HistoryRole::User,
                text: "first\nrequest".into(),
                author: None,
            },
            HistoryEntry {
                id: "reply".into(),
                role: HistoryRole::Assistant,
                text: "saved result".into(),
                author: None,
            },
        ];
        let turns = [Turn {
            prompt: "second request".into(),
            progress: vec!["Queued".into()],
            reply: "live output".into(),
            model: Some("Test model".into()),
            started_at: 900,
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
        assert_eq!(live.created, 900);
        assert_eq!(live.agent.as_deref(), Some("LofiBot"));
        assert_eq!(live.model.as_ref().map(|model| model.id.as_str()), Some("Test model"));
        assert_eq!(live.text_phase(0), Some(TextPhase::Commentary));
        assert_eq!(live.text_phase(1), Some(TextPhase::FinalAnswer));
        assert!(matches!(&live.parts[1], Part::Text { text } if text == "live output"));
    }

    #[test]
    fn continuation_replies_keep_their_place_and_deduplicate_persisted_ids() {
        let history = [HistoryEntry {
            id: "known".into(),
            role: HistoryRole::Assistant,
            text: "Saved reply".into(),
            author: None,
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
    fn measures_reply_activity_in_readable_units() {
        assert_eq!(activity_duration(300), "300ms");
        assert_eq!(activity_duration(12_400), "12s");
        assert_eq!(activity_duration(61_000), "1m 1s");
    }

    #[test]
    fn displays_a_committed_reply_and_terminal_error_together() {
        let mut timeline = Timeline::default();
        timeline.rebuild(&[], &[Turn {
            prompt: "test".into(),
            reply: "Saved answer".into(),
            error: Some("offline".into()),
            started_at: 900,
            completed_at: Some(1200),
            ..Turn::default()
        }], false, &[]);
        let Some(Message::Assistant(failed)) = timeline.transcript.messages.last() else {
            panic!("expected assistant error");
        };
        assert_eq!(failed.error.as_deref(), Some("offline"));
        assert_eq!(failed.completed, Some(1200));
        assert!(matches!(&timeline.transcript.messages[1], Message::Notice(header)
            if header.kind == NoticeKind::Text("LofiBot · Failed after 300ms".into())));
        assert!(matches!(failed.parts.as_slice(), [Part::Text { text }] if text == "Saved answer"));
    }
}
