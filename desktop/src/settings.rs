use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use serde_json::{Value, json};

use crate::workspace::InspectorTab;

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize, serde::Serialize)]
pub(crate) struct TerminalLayout {
    pub(crate) open: bool,
    pub(crate) height: Option<f32>,
    pub(crate) shells: usize,
}

#[derive(Clone, Copy)]
pub(crate) enum TerminalChange {
    Open(bool),
    Height(Option<f32>),
    Shells(i32),
}

impl TerminalLayout {
    pub(crate) fn apply(&mut self, change: TerminalChange) {
        match change {
            TerminalChange::Open(open) => self.open = open,
            TerminalChange::Height(height) => self.height = height,
            TerminalChange::Shells(delta) => {
                self.shells = self.shells.saturating_add_signed(delta as isize).min(12);
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub(crate) enum Pane {
    Sidebar,
    Inspector,
}

impl Pane {
    pub(crate) fn width(self, value: f32) -> f32 {
        match self {
            Self::Sidebar => value.clamp(196.0, 328.0),
            Self::Inspector => value.clamp(224.0, 356.0),
        }
    }
}

#[derive(Clone, Copy, Debug, serde::Deserialize, serde::Serialize)]
pub(crate) struct PaneWidths {
    pub(crate) sidebar: f32,
    pub(crate) inspector: f32,
}

impl Default for PaneWidths {
    fn default() -> Self {
        Self {
            sidebar: 288.0,
            inspector: 320.0,
        }
    }
}

impl PaneWidths {
    pub(crate) fn get(self, pane: Pane) -> f32 {
        pane.width(match pane {
            Pane::Sidebar => self.sidebar,
            Pane::Inspector => self.inspector,
        })
    }

    pub(crate) fn set(&mut self, pane: Pane, width: f32) {
        if width.is_finite() {
            match pane {
                Pane::Sidebar => self.sidebar = pane.width(width),
                Pane::Inspector => self.inspector = pane.width(width),
            }
        }
    }
}

pub(crate) struct WorkspaceSettings {
    pub(crate) audio: bool,
    pub(crate) notifications: bool,
    pub(crate) inspector: bool,
    pub(crate) tab: InspectorTab,
    pub(crate) conversation: Option<String>,
    pub(crate) project: Option<u64>,
    pub(crate) terminals: HashMap<u64, TerminalLayout>,
    pub(crate) panes: HashMap<u64, PaneWidths>,
}

pub(crate) enum Change {
    Audio(bool),
    Notifications(bool),
    Inspector(bool),
    Tab(InspectorTab),
    Conversation(String),
    Project(Option<u64>),
    Terminal(u64, TerminalChange),
    PaneWidth(u64, Pane, f32),
}

enum WriteCommand {
    Save(Change, Option<Arc<fs::File>>),
    Finish(Sender<bool>),
}

pub(crate) struct Writer {
    commands: Sender<WriteCommand>,
    results: Receiver<bool>,
}

impl Writer {
    pub(crate) fn open(home: PathBuf, wake: rune::Waker) -> io::Result<Self> {
        Self::with_save(home, wake, save)
    }

    fn with_save(
        home: PathBuf,
        wake: rune::Waker,
        mut persist: impl FnMut(&Path, Change) -> io::Result<()> + Send + 'static,
    ) -> io::Result<Self> {
        let (commands, incoming) = mpsc::channel();
        let (outgoing, results) = mpsc::channel();
        std::thread::Builder::new()
            .name("lofibot-settings".into())
            .spawn(move || {
                let mut failed = HashSet::new();
                for command in incoming {
                    match command {
                        WriteCommand::Save(change, _terminal_claim) => {
                            let project = match &change {
                                Change::Terminal(project, field) => {
                                    Some((*project, std::mem::discriminant(field)))
                                }
                                _ => None,
                            };
                            let pane = match &change {
                                Change::PaneWidth(project, pane, _) => Some((*project, *pane)),
                                _ => None,
                            };
                            let key = (std::mem::discriminant(&change), project, pane);
                            let additive =
                                matches!(change, Change::Terminal(_, TerminalChange::Shells(_)));
                            if persist(&home, change).is_ok() {
                                if !additive {
                                    failed.remove(&key);
                                }
                            } else {
                                failed.insert(key);
                            }
                            if outgoing.send(failed.is_empty()).is_ok() {
                                wake();
                            }
                        }
                        WriteCommand::Finish(done) => {
                            let _ = done.send(failed.is_empty());
                            break;
                        }
                    }
                }
            })?;
        Ok(Self { commands, results })
    }

    pub(crate) fn set(&self, change: Change) -> bool {
        self.commands.send(WriteCommand::Save(change, None)).is_ok()
    }

    pub(crate) fn set_owned_terminal(
        &self,
        project: u64,
        change: TerminalChange,
        claim: Arc<fs::File>,
    ) -> bool {
        self.commands
            .send(WriteCommand::Save(
                Change::Terminal(project, change),
                Some(claim),
            ))
            .is_ok()
    }

    pub(crate) fn result(&self) -> Option<bool> {
        self.results.try_iter().last()
    }

    pub(crate) fn finish(self) -> bool {
        let (done, wait) = mpsc::channel();
        self.commands.send(WriteCommand::Finish(done)).is_ok()
            && wait.recv_timeout(Duration::from_secs(5)) == Ok(true)
    }
}

pub(crate) fn claim_terminal_layout(home: &Path, project: u64) -> io::Result<fs::File> {
    fs::create_dir_all(home)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(home.join(format!("desktop-terminal-{project}.lock")))?;
    lock.try_lock().map_err(io::Error::other)?;
    Ok(lock)
}

/// Read the shared preferences; no native preference file is loaded or created.
pub(crate) fn try_load(home: &Path) -> io::Result<WorkspaceSettings> {
    let value = crate::bridge::shared_request_in(home, "GET", "/api/workspace/preferences", None)?;
    if value["version"] != 1
        || !value["sidebarCollapsed"].is_boolean()
        || !matches!(value["theme"].as_str(), Some("system" | "light" | "dark"))
    {
        return Err(io::Error::other("Invalid shared preference response"));
    }
    Ok(from_preferences(&value))
}

pub(crate) fn load(home: &Path) -> WorkspaceSettings {
    try_load(home).unwrap_or_else(|_| from_preferences(&Value::Null))
}

fn from_preferences(value: &Value) -> WorkspaceSettings {
    let mut widths = PaneWidths::default();
    if let Some(width) = value["sidebarWidth"].as_f64() {
        widths.set(Pane::Sidebar, width as f32);
    }
    if let Some(width) = value["inspectorWidth"].as_f64() {
        widths.set(Pane::Inspector, width as f32);
    }
    WorkspaceSettings {
        audio: value["audio"].as_bool().unwrap_or(false),
        notifications: value["notifications"].as_bool().unwrap_or(false),
        inspector: value["inspector"].as_bool().unwrap_or(true),
        tab: serde_json::from_value(value["inspectorTab"].clone()).unwrap_or_default(),
        conversation: value["lastConversationId"]
            .as_str()
            .filter(|id| crate::projects::valid_conversation(id))
            .map(str::to_owned),
        project: value["lastProjectId"]
            .as_str()
            .map(crate::projects::numeric_id),
        // Shared layout is global. Live shell counts are never replayed.
        terminals: HashMap::from([(
            0,
            TerminalLayout {
                open: value["terminalOpen"].as_bool().unwrap_or(false),
                height: value["terminalHeight"].as_f64().map(|height| height as f32),
                shells: 0,
            },
        )]),
        panes: HashMap::from([(0, widths)]),
    }
}
fn save(home: &Path, change: Change) -> io::Result<()> {
    let field = match change {
        Change::Audio(value) => json!({"audio":value}),
        Change::Notifications(value) => json!({"notifications":value}),
        Change::Inspector(value) => json!({"inspector":value}),
        Change::Tab(value) => json!({"inspectorTab":value}),
        Change::Conversation(value) => json!({"lastConversationId":value}),
        Change::Project(value) => {
            json!({"lastProjectId":value.map(|id| crate::projects::backend_id(home, id)).transpose()?})
        }
        Change::PaneWidth(_, pane, width) => match pane {
            Pane::Sidebar => json!({"sidebarWidth":pane.width(width)}),
            Pane::Inspector => json!({"inspectorWidth":pane.width(width)}),
        },
        Change::Terminal(_, TerminalChange::Open(value)) => json!({"terminalOpen":value}),
        Change::Terminal(_, TerminalChange::Height(value)) => match value {
            Some(value) => json!({"terminalHeight":value.clamp(120.0,1000.0)}),
            None => return Ok(()),
        },
        Change::Terminal(_, TerminalChange::Shells(_)) => return Ok(()),
    };
    let mut patch = field
        .as_object()
        .cloned()
        .ok_or_else(|| io::Error::other("Invalid preference patch"))?;
    patch.insert("version".into(), json!(1));
    crate::bridge::shared_request_in(
        home,
        "POST",
        "/api/workspace/preferences",
        Some(Value::Object(patch)),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_preferences_project_into_existing_native_settings() {
        let value = json!({"audio":true,"notifications":true,"inspector":false,"inspectorTab":"tasks","lastConversationId":"Case","lastProjectId":"project-a","sidebarWidth":310,"inspectorWidth":300,"terminalOpen":true});
        let settings = from_preferences(&value);
        assert!(settings.audio && settings.notifications && !settings.inspector);
        assert!(matches!(settings.tab, InspectorTab::Tasks));
        assert_eq!(settings.conversation.as_deref(), Some("Case"));
        assert_eq!(
            settings.project,
            Some(crate::projects::numeric_id("project-a"))
        );
        assert_eq!(settings.panes[&0].sidebar, 310.0);
        assert!(settings.terminals[&0].open);
        assert_eq!(settings.terminals[&0].shells, 0);
    }
    #[test]
    fn an_unrelated_success_does_not_hide_an_unsaved_setting() {
        let (wake, ready) = mpsc::channel();
        let writer = Writer::with_save(
            PathBuf::new(),
            Arc::new(move || {
                let _ = wake.send(());
            }),
            |_, change| match change {
                Change::Conversation(id) if id == "unwritten" => Err(io::Error::other("injected")),
                _ => Ok(()),
            },
        )
        .unwrap();
        assert!(writer.set(Change::Conversation("unwritten".into())));
        assert!(writer.set(Change::Inspector(true)));
        for _ in 0..2 {
            ready.recv_timeout(Duration::from_secs(2)).unwrap();
        }
        assert_eq!(writer.result(), Some(false));
        assert!(writer.set(Change::Conversation("replacement".into())));
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(writer.result(), Some(true));
        assert!(writer.finish());
    }
}
