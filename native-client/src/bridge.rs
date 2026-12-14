use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command as Process, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};

#[derive(Clone, PartialEq, Deserialize)]
pub(crate) struct Conversation {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub preview: Option<String>,
}

#[derive(Clone, PartialEq, Deserialize)]
pub(crate) struct Message {
    pub id: String,
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub at: Option<String>,
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Task {
    pub id: String,
    pub title: String,
    pub state: String,
    pub conversation_id: String,
}

#[derive(Clone, PartialEq, Deserialize)]
pub(crate) struct FileEntry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "modifiedAt")]
    pub modified_at: Option<i64>,
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub starred: bool,
}

#[derive(Clone, PartialEq)]
pub(crate) struct ClientState {
    pub conversations: Vec<Conversation>,
    pub messages: Vec<Message>,
    pub tasks: Vec<Task>,
    pub selected: String,
    pub model: String,
    pub status: String,
    pub ready: bool,
    pub pane_widths: (f32, f32),
    saved_pane_widths: (f32, f32),
    pub layout_status: &'static str,
    pub project: Option<String>,
    pub files: Vec<FileEntry>,
    pub library_path: String,
    pub library_cursor: Option<String>,
    pub file_preview: Option<String>,
    preview_generation: u32,
    pending_preview: Option<u32>,
    pub image_preview_path: String,
    pub media_status: String,
    pub image_preview: Option<nsh_core::element::ImageSrc>,
    pub preview: Option<String>,
    pub busy: bool,
}

impl Default for ClientState {
    fn default() -> Self {
        Self {
            conversations: Vec::new(),
            messages: Vec::new(),
            tasks: Vec::new(),
            selected: "local".into(),
            model: String::new(),
            status: "连接后台…".into(),
            ready: false,
            pane_widths: (240.0, 320.0),
            saved_pane_widths: (240.0, 320.0),
            layout_status: "",
            project: None,
            files: Vec::new(),
            library_path: String::new(),
            library_cursor: None,
            file_preview: None,
            preview_generation: 0,
            pending_preview: None,
            image_preview_path: String::new(),
            media_status: String::new(),
            image_preview: None,
            preview: None,
            busy: false,
        }
    }
}

pub(crate) enum Event {
    Opened(String),
    Project(String),
    Frame { conversation: String, value: Value },
    ConnectionError(String),
}

impl ClientState {
    pub(crate) fn request_preview(&mut self, path: String) -> Request {
        self.preview_generation = self.preview_generation.wrapping_add(1);
        self.pending_preview = Some(self.preview_generation);
        Request::PreviewFile(path, self.preview_generation)
    }

    pub(crate) fn dismiss_preview(&mut self) {
        self.pending_preview = None;
        self.image_preview = None;
        self.file_preview = None;
    }

    fn finish_preview(&mut self, frame: &Value) -> bool {
        let Some(id) = self.pending_preview else {
            return false;
        };
        if frame["previewRequest"].as_u64() != Some(u64::from(id)) {
            return false;
        }
        self.pending_preview = None;
        true
    }

    pub fn apply(&mut self, event: Event) {
        match event {
            Event::Opened(id) => {
                self.selected = id;
                self.messages.clear();
                self.preview = None;
                self.files.clear();
                self.dismiss_preview();
                self.library_path.clear();
                self.library_cursor = None;
                self.project = None;
                self.busy = false;
                self.ready = false;
                self.status = "加载会话…".into();
            }
            Event::ConnectionError(message) => {
                self.status = message;
                self.busy = false;
                self.ready = false;
            }
            Event::Project(path) => {
                self.project = Some(path);
                self.files.clear();
                self.library_path.clear();
                self.library_cursor = None;
                self.dismiss_preview();
            }
            Event::Frame {
                conversation,
                value,
            } => {
                if conversation != self.selected {
                    return;
                }
                match value.get("type").and_then(Value::as_str) {
                    Some("catalog") => {
                        if let Ok(items) = serde_json::from_value(value["text"].clone()) {
                            self.conversations = items;
                        }
                    }
                    Some("history") => {
                        if let Ok(items) = serde_json::from_value(value["text"].clone()) {
                            self.messages = items;
                            self.preview = None;
                        }
                    }
                    Some("receipt") => {
                        if let Ok(items) = serde_json::from_value(value["text"]["history"].clone())
                        {
                            self.messages = items;
                            self.preview = None;
                        }
                        self.busy = false;
                        self.status = "Ready".into();
                    }
                    Some("reply") => {
                        if let Some(body) = value["text"].as_str() {
                            self.messages.push(Message {
                                id: uuid::Uuid::new_v4().to_string(),
                                role: "assistant".into(),
                                text: body.into(),
                                at: Some(chrono::Local::now().to_rfc3339()),
                            });
                            self.preview = None;
                        }
                        self.busy = false;
                        self.status = "Ready".into();
                    }
                    Some("preview") | Some("previewframe") | Some("replycommit") => {
                        self.preview = value["text"]
                            .as_str()
                            .or_else(|| value["text"]["text"].as_str())
                            .map(str::to_owned);
                    }
                    Some("tasks.snapshot") => {
                        if let Ok(items) = serde_json::from_value(value["tasks"].clone()) {
                            self.tasks = items;
                        }
                    }
                    Some("workspace.star") => {
                        if let (Some(path), Some(starred)) = (
                            value["text"]["path"].as_str(),
                            value["text"]["starred"].as_bool(),
                        ) {
                            if let Some(file) = self.files.iter_mut().find(|file| file.path == path)
                            {
                                file.starred = starred;
                            }
                        }
                    }
                    Some("workspace.files") => {
                        if let Ok(items) =
                            serde_json::from_value::<Vec<FileEntry>>(value["text"]["files"].clone())
                        {
                            let path = value["path"].as_str().unwrap_or_default();
                            if let Some(cursor) = value["cursor"].as_str() {
                                if self.library_path != path
                                    || self.library_cursor.as_deref() != Some(cursor)
                                {
                                    return;
                                }
                                self.files.extend(items);
                            } else {
                                self.files = items;
                                self.library_path = path.into();
                                self.dismiss_preview();
                            }
                            self.library_cursor =
                                value["text"]["nextCursor"].as_str().map(str::to_owned);
                        }
                    }
                    Some("workspace.layout") => {
                        self.pane_widths = (
                            value["sidebarWidth"]
                                .as_f64()
                                .unwrap_or(240.0)
                                .clamp(200.0, 328.0) as f32,
                            value["inspectorWidth"]
                                .as_f64()
                                .unwrap_or(320.0)
                                .clamp(224.0, 400.0) as f32,
                        );
                        self.saved_pane_widths = self.pane_widths;
                        self.layout_status = "";
                    }
                    Some("workspace.layout.error") => {
                        self.pane_widths = self.saved_pane_widths;
                        self.layout_status = "无法读取或保存布局设置。"
                    }
                    Some("workspace.preview") if self.finish_preview(&value) => {
                        use crate::media_preview::SIDE;
                        use base64::Engine as _;
                        const RGBA_BYTES: usize = SIDE * SIDE * 4;
                        self.image_preview = value["text"]["image"]
                            .as_str()
                            .filter(|image| image.len() == RGBA_BYTES.div_ceil(3) * 4)
                            .and_then(|image| {
                                base64::engine::general_purpose::STANDARD.decode(image).ok()
                            })
                            .filter(|pixels| pixels.len() == RGBA_BYTES)
                            .map(|pixels| {
                                nsh_core::element::ImageSrc::rgba(SIDE as u32, SIDE as u32, pixels)
                            });
                        self.image_preview_path =
                            value["path"].as_str().unwrap_or_default().to_owned();
                        self.media_status.clear();
                        self.file_preview = if self.image_preview.is_some() {
                            None
                        } else {
                            value["text"]["text"].as_str().map(str::to_owned)
                        };
                    }
                    Some("workspace.media.status") => {
                        self.media_status = value["text"].as_str().unwrap_or_default().to_owned();
                    }
                    Some("workspace.preview.error") if self.finish_preview(&value) => {
                        self.image_preview = None;
                        self.file_preview = value["text"].as_str().map(str::to_owned);
                    }
                    Some("workspace.error") => {
                        self.image_preview = None;
                        self.file_preview = value["text"].as_str().map(str::to_owned)
                    }
                    Some("project") => {
                        self.project = value["text"]["root"].as_str().map(str::to_owned);
                        self.files.clear();
                        self.library_path.clear();
                        self.library_cursor = None;
                        self.dismiss_preview();
                    }
                    Some("model") => self.model = value["text"].as_str().unwrap_or_default().into(),
                    Some("status") => {
                        self.status = value["text"].as_str().unwrap_or_default().into();
                        self.ready |= self.status == "Ready";
                    }
                    Some("task") => {
                        self.busy = true;
                        self.status = value["text"].as_str().unwrap_or("运行中").into();
                    }
                    Some("stopped") | Some("error") | Some("connectionerror") => {
                        self.busy = false;
                        if value["type"] == "connectionerror" {
                            self.ready = false;
                        }
                        self.status = value["text"].as_str().unwrap_or("后台连接失败").into();
                    }
                    _ => {}
                }
            }
        }
    }
}

pub(crate) enum Request {
    Open(String),
    SelectProject(PathBuf),
    Send(String),
    RefreshTasks,
    Layout(Option<&'static str>),
    ResizeSidebar(u16),
    ResizeInspector(u16),
    Browse(String),
    BrowseMore(String, String),
    PreviewFile(String, u32),
    SaveMedia(String, PathBuf),
    SetFileStar(String, bool),
    Reconnect,
}

fn cli_command() -> Process {
    if let Some(path) = std::env::var_os("LOFIBOT_DESKTOP_CLI") {
        Process::new(path)
    } else {
        let mut command = Process::new("node");
        command.arg(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/cli/main.js"));
        command
    }
}

fn launch(
    id: &str,
    project: Option<&PathBuf>,
    events: Sender<Event>,
) -> std::io::Result<(Child, ChildStdin)> {
    let mut command = cli_command();
    command
        .arg("desktop-bridge")
        .env("LOFIBOT_DESKTOP_CONVERSATION", id)
        .env("LOFIBOT_DESKTOP_PROTOCOL", "1")
        .env("LOFIBOT_DESKTOP_PREVIEW", "1")
        .env("LOFIBOT_DESKTOP_PREVIEW_IDS", "1");
    if let Some(project) = project {
        command.env("LOFIBOT_DESKTOP_PROJECT_ROOT", project);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let stdin = child.stdin.take().expect("piped bridge input");
    let stdout = child.stdout.take().expect("piped bridge output");
    let conversation = id.to_owned();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if line.len() > 1_048_576 {
                break;
            }
            if let Ok(value) = serde_json::from_str(&line) {
                if events
                    .send(Event::Frame {
                        conversation: conversation.clone(),
                        value,
                    })
                    .is_err()
                {
                    break;
                }
            }
        }
    });
    Ok((child, stdin))
}

fn write(input: &mut ChildStdin, value: Value) -> std::io::Result<()> {
    serde_json::to_writer(&mut *input, &value)?;
    input.write_all(b"\n")?;
    input.flush()
}

pub(crate) fn start() -> (Sender<Request>, Receiver<Event>) {
    let (commands, requests) = mpsc::channel();
    let (events, incoming) = mpsc::channel();
    std::thread::spawn(move || {
        let mut id = "local".to_owned();
        let mut project: Option<PathBuf> = None;
        let mut session: Option<(Child, ChildStdin)> = None;
        loop {
            if session.is_none() {
                let _ = events.send(Event::Opened(id.clone()));
                match launch(&id, project.as_ref(), events.clone()) {
                    Ok((child, mut input)) => {
                        let _ = write(
                            &mut input,
                            json!({"type":"tasks.list","requestId":uuid::Uuid::new_v4().to_string()}),
                        );
                        session = Some((child, input));
                        if let Some((_, input)) = &mut session {
                            let _ = write(input, json!({"type":"workspace.layout"}));
                        }
                    }
                    Err(error) => {
                        let _ = events.send(Event::ConnectionError(error.to_string()));
                    }
                }
            }
            let Ok(request) = requests.recv() else { break };
            match request {
                Request::Open(next) => {
                    id = next;
                    project = None;
                    stop(&mut session);
                }
                Request::SelectProject(path) => {
                    project = Some(path.clone());
                    let _ = events.send(Event::Project(path.to_string_lossy().into_owned()));
                    stop(&mut session);
                }
                Request::Reconnect => stop(&mut session),
                Request::Send(text) => {
                    if let Some((_, input)) = &mut session {
                        if let Err(error) = write(
                            input,
                            json!({"text":text,"requestId":uuid::Uuid::new_v4().to_string()}),
                        ) {
                            let _ = events.send(Event::ConnectionError(error.to_string()));
                            session = None;
                        }
                    }
                }
                Request::RefreshTasks => {
                    if let Some((_, input)) = &mut session {
                        let _ = write(
                            input,
                            json!({"type":"tasks.list","requestId":uuid::Uuid::new_v4().to_string()}),
                        );
                    }
                }
                Request::Layout(layout) => {
                    if let Some((_, input)) = &mut session {
                        let _ = write(
                            input,
                            match layout {
                                Some(layout) => json!({"type":"workspace.layout","layout":layout}),
                                None => json!({"type":"workspace.layout"}),
                            },
                        );
                    }
                }
                Request::ResizeSidebar(width) | Request::ResizeInspector(width) => {
                    let patch = if matches!(request, Request::ResizeSidebar(_)) {
                        json!({"type":"workspace.layout","sidebarWidth":width})
                    } else {
                        json!({"type":"workspace.layout","inspectorWidth":width})
                    };
                    if session
                        .as_mut()
                        .is_none_or(|(_, input)| write(input, patch).is_err())
                    {
                        let _ = events.send(Event::Frame {
                            conversation: id.clone(),
                            value: json!({"type":"workspace.layout.error"}),
                        });
                    }
                }
                Request::Browse(path) => {
                    if let Some((_, input)) = &mut session {
                        let _ = write(input, json!({"type":"workspace.files","path":path}));
                    }
                }
                Request::BrowseMore(path, cursor) => {
                    if let Some((_, input)) = &mut session {
                        let _ = write(
                            input,
                            json!({"type":"workspace.files","path":path,"cursor":cursor}),
                        );
                    }
                }
                Request::SetFileStar(path, starred) => {
                    if let Some((_, input)) = &mut session {
                        let _ = write(
                            input,
                            json!({"type":"workspace.star","path":path,"starred":starred}),
                        );
                    }
                }
                Request::SaveMedia(path, destination) => {
                    if let Some((_, input)) = &mut session {
                        let _ = write(
                            input,
                            json!({"type":"workspace.media.save","path":path,"destination":destination}),
                        );
                    }
                }
                Request::PreviewFile(path, preview_request) => {
                    if let Some((_, input)) = &mut session {
                        let _ = write(
                            input,
                            json!({"type":"workspace.preview","path":path,"previewRequest":preview_request}),
                        );
                    }
                }
            }
        }
        stop(&mut session);
    });
    (commands, incoming)
}

fn stop(session: &mut Option<(Child, ChildStdin)>) {
    if let Some((mut child, mut input)) = session.take() {
        let _ = write(&mut input, json!({"shutdown":true}));
        drop(input);
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_appends_only_the_current_directory_page() {
        let mut state = ClientState::default();
        let page = |path: &str, cursor: Option<&str>, name: &str, next: Option<&str>| {
            Event::Frame {
                conversation: "local".into(),
                value: json!({
                    "type": "workspace.files", "path": path, "cursor": cursor,
                    "text": { "files": [{ "path": name, "name": name, "type": "file" }], "nextCursor": next }
                }),
            }
        };
        state.apply(page("", None, "first", Some("next")));
        state.apply(page("old", Some("next"), "stale", None));
        state.apply(page("", Some("next"), "second", None));
        state.apply(page("", Some("next"), "second", None));
        assert_eq!(
            state
                .files
                .iter()
                .map(|file| file.name.as_str())
                .collect::<Vec<_>>(),
            ["first", "second"]
        );
        assert_eq!(state.library_cursor, None);
    }

    #[test]
    fn ignores_preview_responses_after_a_new_selection_or_dismissal() {
        let mut state = ClientState::default();
        let response = |id, kind| Event::Frame {
            conversation: "local".into(),
            value: json!({"type": kind, "previewRequest": id, "text": {"text": "second"}}),
        };
        state.request_preview("first.png".into());
        state.request_preview("second.txt".into());
        state.apply(response(1, "workspace.preview.error"));
        state.apply(response(2, "workspace.preview"));
        assert_eq!(state.file_preview.as_deref(), Some("second"));
        state.apply(response(1, "workspace.preview"));
        assert_eq!(state.file_preview.as_deref(), Some("second"));
        state.request_preview("third.png".into());
        state.dismiss_preview();
        state.apply(response(3, "workspace.preview"));
        assert!(state.file_preview.is_none());
        state.apply(response(3, "workspace.preview.error"));
        assert!(state.file_preview.is_none());
    }

    #[test]
    fn rejected_resize_restores_saved_pane_widths() {
        let mut state = ClientState::default();
        state.apply(Event::Frame {
            conversation: "local".into(),
            value: json!({"type":"workspace.layout","sidebarWidth":251,"inspectorWidth":345}),
        });
        state.pane_widths.0 = 290.0;
        state.apply(Event::Frame {
            conversation: "local".into(),
            value: json!({"type":"workspace.layout.error"}),
        });
        assert_eq!(state.pane_widths, (251.0, 345.0));
        assert!(!state.layout_status.is_empty());
    }
}
