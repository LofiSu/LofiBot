use std::sync::mpsc::Sender;

use rune::tok::{Theme, type_};
use rune::{El, col, el, row, text};

use crate::bridge::{ProtocolHello, Request, TaskRequest, TaskResponse, TaskState, TaskSummary};

#[derive(Default)]
pub(crate) struct TaskCatalog {
    supported: bool,
    pending: Option<String>,
    sequence: u64,
    tasks: Option<Vec<TaskSummary>>,
    has_more: bool,
    error: Option<String>,
}

impl TaskCatalog {
    pub(crate) fn accept_hello(&mut self, hello: &ProtocolHello) {
        self.disconnect();
        self.supported = hello.supports("tasks.catalog");
    }

    pub(crate) fn disconnect(&mut self) {
        self.supported = false;
        self.pending = None;
        self.tasks = None;
        self.has_more = false;
        self.error = None;
    }

    pub(crate) fn refresh(&mut self, sender: Option<&Sender<Request>>) -> bool {
        if !self.supported || self.pending.is_some() {
            return false;
        }
        self.sequence = self.sequence.wrapping_add(1);
        let request_id = format!("tasks-{}", self.sequence);
        let request = Request::Tasks(TaskRequest::List { request_id: request_id.clone() });
        if sender.is_some_and(|sender| sender.send(request).is_ok()) {
            self.pending = Some(request_id);
            self.error = None;
        } else {
            self.error = Some("无法请求桌面任务。".into());
        }
        true
    }

    pub(crate) fn apply(&mut self, response: TaskResponse) -> bool {
        if self.pending.as_deref() != Some(response.request_id()) {
            return false;
        }
        self.pending = None;
        match response {
            TaskResponse::Snapshot { tasks, has_more, .. } => {
                self.tasks = Some(tasks);
                self.has_more = has_more;
                self.error = None;
            }
            TaskResponse::Error { message, .. } => self.error = Some(message),
        }
        true
    }

    pub(crate) fn details(&self, theme: Theme) -> El {
        let mut list = col().w_full().gap(6.0);
        if let Some(tasks) = &self.tasks {
            for task in tasks.iter().take(3) {
                let status = match task.state {
                    TaskState::Queued => "排队中",
                    TaskState::Running => "运行中",
                    TaskState::Paused => "已暂停",
                    TaskState::Approval => "需要审批",
                    TaskState::Finished => "已完成",
                };
                let enabled = !matches!(task.state, TaskState::Paused | TaskState::Finished);
                list = list.child(row().w_full().center_y().gap(10.0).padding(10.0)
                    .radius(12.0).fill(theme.card)
                    .child(el().w(24.0).h(24.0).center().radius(12.0)
                        .fill(theme.control_off)
                        .child(text("◷").font(type_::BODY).color(theme.text_secondary)))
                    .child(col().grow(1.0).gap(3.0)
                        .child(text(task.title.clone()).font(type_::BODY).color(theme.text))
                        .child(text(status).font(type_::LABEL).color(theme.text_secondary)))
                    .child(el().key(format!("task-enabled-{}", task.id)).role("switch")
                        .label(format!("{} {}", task.title, if enabled { "已启用" } else { "已暂停" }))
                        .focusable(true).checked(enabled).w(36.0).h(22.0).radius(11.0)
                        .fill(if enabled {
                            rune::color::hex("#2f80ed").expect("task switch uses a valid color")
                        } else {
                            theme.control_off
                        })
                        .child(el().absolute(if enabled { 16.0 } else { 2.0 }, 2.0).w(18.0).h(18.0).radius(9.0)
                            .fill(rune::color::hex("#ffffff").expect("task switch knob uses a valid color")))));
            }
        }
        if self.tasks.as_ref().is_none_or(Vec::is_empty) {
            list = list.child(text("暂无例行任务").font(type_::LABEL).color(theme.text_secondary));
        }
        col().key("recurring-tasks-card").w_full().gap(6.0).child(list)
    }
}

pub(crate) fn view<S: 'static>(
    catalog: &TaskCatalog,
    theme: Theme,
    ready: bool,
    refresh: impl Fn(&mut S) + 'static,
    open_conversation: impl Fn(&mut S, &str) + Copy + 'static,
    open_changes: impl Fn(&mut S, &str, &str, &std::path::Path) + Copy + 'static,
) -> El {
    let caption = |label: String| text(label).font(type_::LABEL).color(theme.text_secondary).w_full();
    let badge = |label: String| el().padding(4.0).radius(4.0).fill(theme.control_off)
        .child(text(label).font(type_::LABEL).color(theme.text));
    let mut panel = col().key("task-catalog").w_full().gap(8.0);
    if ready && catalog.supported && catalog.pending.is_none() {
        panel = panel.child(
            el().key("refresh-tasks").role("button").label("刷新任务").focusable(true)
                .padding(8.0).radius(8.0).fill(theme.card).hover(theme.hover)
            .child(text("刷新任务").font(type_::LABEL).color(theme.text))
                .on_press(refresh),
        );
    }
    if let Some(error) = &catalog.error {
        panel = panel.child(caption(error.clone()));
    }
    if catalog.pending.is_some() {
        panel = panel.child(caption("正在加载任务…".into()));
    } else if !ready {
        panel = panel.child(caption("连接 Agent 以加载任务。".into()));
    } else if !catalog.supported {
        panel = panel.child(caption("Agent 桥接不支持任务概览。".into()));
    } else if catalog.tasks.as_ref().is_some_and(Vec::is_empty) {
        panel = panel.child(caption("没有桌面任务。".into()));
    }
    for task in catalog.tasks.iter().flatten() {
        let status = match task.state {
            TaskState::Queued => "排队中",
            TaskState::Running => "运行中",
            TaskState::Paused => "已暂停",
            TaskState::Approval => "需要审批",
            TaskState::Finished => "已完成",
        };
        let conversation = task.conversation_id.clone();
        let mut badges = row().gap(6.0).child(badge(status.into()));
        if task.pending_approvals > 0 {
            badges = badges.child(badge(format!("待处理审批：{}", task.pending_approvals)));
        }
        let mut item = col().key(format!("task-{}", task.id)).w_full().gap(6.0)
            .padding(8.0).radius(8.0).fill(theme.card)
            .child(text(task.title.clone()).font(type_::BODY).color(theme.text).w_full())
            .child(badges);
        if let Some(outcome) = &task.outcome {
            item = item.child(caption(outcome.clone()));
        }
        item = item.child(caption(task.created_at.clone()));
        if ready {
            let open = conversation.clone();
            item = item.child(el().key(format!("open-task-{}", task.id)).role("button")
                .label(format!("打开 {} 的会话。{status}", task.title))
                .focusable(true).hover(theme.hover)
                .child(text("打开会话").font(type_::LABEL).color(theme.text))
                .on_press(move |state| open_conversation(state, &open)));
            if let Some(project) = task.workspace_project.clone() {
                let task_id = task.id.clone();
                item = item.child(el().key(format!("changes-task-{task_id}")).role("button")
                    .label("查看任务更改").focusable(true).hover(theme.hover)
                    .child(text("查看任务更改").font(type_::LABEL).color(theme.text))
                    .on_press(move |state| open_changes(state, &task_id, &conversation, &project)));
            }
        }
        panel = panel.child(item);
    }
    if catalog.has_more {
        panel = panel.child(caption("最多显示 100 个任务。".into()));
    }
    panel
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clicking_task_changes_dispatches_the_catalogued_task_conversation_and_project() {
        #[derive(Default)]
        struct Fixture {
            catalog: TaskCatalog,
            opened: Option<(String, String, std::path::PathBuf)>,
        }
        let mut state = Fixture::default();
        state.catalog.tasks = Some(vec![TaskSummary {
            id: "ticket_7".into(),
            conversation_id: "work".into(),
            title: "Fixture task".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            state: TaskState::Finished,
            pending_approvals: 0,
            outcome: None,
            workspace_project: Some("/fixture/project".into()),
        }]);
        let mut view = rune::Runtime::new(state, |state, _| {
            super::view(
                &state.catalog, rune::tok::theme(true), true, |_| {}, |_, _| {},
                |state: &mut Fixture, task, conversation, project| {
                    state.opened = Some((task.into(), conversation.into(), project.to_owned()));
                },
            )
        }, (480.0, 320.0), rune::Env::new(true, 1.0));
        view.frame(0.0);
        let (x, y) = view.find("changes-task-ticket_7").expect("task changes button");
        view.pointer_down(x, y);
        view.pointer_up(x, y);
        view.frame(0.016);
        assert_eq!(view.state.opened, Some(("ticket_7".into(), "work".into(), "/fixture/project".into())));
    }

    #[test]
    fn refresh_is_capability_gated_and_stale_responses_are_ignored() {
        let mut catalog = TaskCatalog::default();
        let (send, receive) = std::sync::mpsc::channel();
        assert!(!catalog.refresh(Some(&send)));
        let hello = serde_json::from_value(serde_json::json!({
            "version": 1, "capabilities": ["tasks.catalog"]
        })).unwrap();
        catalog.accept_hello(&hello);
        assert!(catalog.refresh(Some(&send)));
        assert!(!catalog.refresh(Some(&send)));
        assert!(matches!(receive.try_recv().unwrap(),
            Request::Tasks(TaskRequest::List { request_id }) if request_id == "tasks-1"));
        catalog.disconnect();
        catalog.accept_hello(&hello);
        assert!(catalog.refresh(Some(&send)));
        assert!(!catalog.apply(TaskResponse::Snapshot { request_id: "tasks-1".into(),
            tasks: Vec::new(), has_more: true }));
        assert!(catalog.apply(TaskResponse::Snapshot { request_id: "tasks-2".into(),
            tasks: Vec::new(), has_more: false }));
        assert!(!catalog.has_more);
        assert!(catalog.tasks.is_some());
    }

    #[test]
    fn errors_release_pending_refresh_and_preserve_the_last_snapshot() {
        let mut catalog = TaskCatalog { supported: true, tasks: Some(Vec::new()), ..Default::default() };
        let (send, _) = std::sync::mpsc::channel();
        assert!(catalog.refresh(Some(&send)));
        assert!(catalog.pending.is_none());
        assert!(catalog.error.is_some());

        let (send, _receive) = std::sync::mpsc::channel();
        assert!(catalog.refresh(Some(&send)));
        assert!(catalog.apply(TaskResponse::Error { request_id: "tasks-2".into(), message: "Unavailable".into() }));
        assert_eq!(catalog.error.as_deref(), Some("Unavailable"));
        assert!(catalog.tasks.is_some());
        assert!(catalog.refresh(Some(&send)));
        assert!(catalog.error.is_none());
    }
}
