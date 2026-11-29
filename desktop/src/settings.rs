use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use rune::prefs::Prefs;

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
        Self { sidebar: 275.0, inspector: 330.0 }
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
        std::thread::Builder::new().name("lofibot-settings".into()).spawn(move || {
            let mut failed = HashSet::new();
            for command in incoming {
                match command {
                    WriteCommand::Save(change, _terminal_claim) => {
                        let project = match &change {
                            Change::Terminal(project, field) => Some((*project, std::mem::discriminant(field))),
                            _ => None,
                        };
                        let pane = match &change {
                            Change::PaneWidth(project, pane, _) => Some((*project, *pane)),
                            _ => None,
                        };
                        let key = (std::mem::discriminant(&change), project, pane);
                        let additive = matches!(change, Change::Terminal(_, TerminalChange::Shells(_)));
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

    pub(crate) fn set_owned_terminal(&self, project: u64, change: TerminalChange, claim: Arc<fs::File>) -> bool {
        self.commands.send(WriteCommand::Save(Change::Terminal(project, change), Some(claim))).is_ok()
    }

    pub(crate) fn result(&self) -> Option<bool> {
        self.results.try_iter().last()
    }

    pub(crate) fn finish(self) -> bool {
        let (done, wait) = mpsc::channel();
        self.commands.send(WriteCommand::Finish(done)).is_ok()
            && wait.recv_timeout(Duration::from_millis(300)) == Ok(true)
    }
}

pub(crate) fn claim_terminal_layout(home: &Path, project: u64) -> io::Result<fs::File> {
    fs::create_dir_all(home)?;
    let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(home.join(format!("desktop-terminal-{project}.lock")))?;
    lock.try_lock().map_err(io::Error::other)?;
    Ok(lock)
}

fn prefs(home: &Path) -> Prefs {
    Prefs::at(home.join("desktop-settings.json"))
}

pub(crate) fn load(home: &Path) -> WorkspaceSettings {
    let stored = prefs(home);
    WorkspaceSettings {
        audio: stored.get("audio").unwrap_or(false),
        notifications: stored.get("notifications").unwrap_or(false),
        inspector: stored.get("inspector").unwrap_or(true),
        tab: stored.get("inspector_tab").unwrap_or_default(),
        conversation: stored.get::<String>("conversation").filter(|id| crate::projects::valid_conversation(id)),
        project: stored.get("project").filter(|id| *id > 0),
        terminals: stored.get("terminals").unwrap_or_default(),
        panes: stored.get("panes").unwrap_or_default(),
    }
}

fn save(home: &Path, change: Change) -> io::Result<()> {
    fs::create_dir_all(home)?;
    let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(home.join("desktop-settings.lock"))?;
    // Load again under the lock so another window's unrelated settings remain intact.
    lock.lock()?;
    let mut stored = prefs(home);
    let result = match change {
        Change::Audio(enabled) => stored.set("audio", &enabled),
        Change::Notifications(enabled) => stored.set("notifications", &enabled),
        Change::Inspector(visible) => stored.set("inspector", &visible),
        Change::Tab(tab) => stored.set("inspector_tab", &tab),
        Change::Conversation(id) => stored.set("conversation", &id),
        Change::Project(id) => stored.set("project", &id),
        Change::PaneWidth(project, pane, width) => {
            let mut panes: HashMap<u64, PaneWidths> = stored.get("panes").unwrap_or_default();
            panes.entry(project).or_default().set(pane, width);
            stored.set("panes", &panes)
        }
        Change::Terminal(project, field) => {
            let mut layouts: HashMap<u64, TerminalLayout> =
                stored.get("terminals").unwrap_or_default();
            layouts.entry(project).or_default().apply(field);
            stored.set("terminals", &layouts)
        }
    };
    result.map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unrelated_success_does_not_hide_an_unsaved_setting() {
        use std::sync::Arc;
        let (wake, ready) = mpsc::channel();
        let writer = Writer::with_save(PathBuf::new(), Arc::new(move || { let _ = wake.send(()); }), |_, change| {
            match change {
                Change::Conversation(id) if id == "unwritten" => Err(io::Error::other("injected write failure")),
                _ => Ok(()),
            }
        }).unwrap();
        assert!(writer.set(Change::Conversation("unwritten".into())));
        assert!(writer.set(Change::Project(Some(7))));
        for _ in 0..2 {
            ready.recv_timeout(Duration::from_secs(2)).unwrap();
        }
        assert_eq!(writer.result(), Some(false));
        assert!(writer.set(Change::Conversation("replacement".into())));
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(writer.result(), Some(true));
        assert!(writer.finish());

        let writer = Writer::with_save(PathBuf::new(), Arc::new(|| {}), |_, change| {
            if matches!(change, Change::Conversation(_)) {
                Err(io::Error::other("injected write failure"))
            } else {
                Ok(())
            }
        }).unwrap();
        assert!(writer.set(Change::Conversation("still unwritten".into())));
        assert!(writer.set(Change::Project(Some(7))));
        assert!(!writer.finish());
    }

    #[test]
    fn enqueues_changes_while_another_window_holds_the_settings_lock() {
        use std::sync::Arc;
        let home = std::env::temp_dir().join(format!(
            "lofibot-settings-async-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        ));
        save(&home, Change::Audio(true)).unwrap();
        let lock = OpenOptions::new().read(true).write(true).open(home.join("desktop-settings.lock")).unwrap();
        lock.lock().unwrap();

        let writer = Writer::open(home.clone(), Arc::new(|| {})).unwrap();
        assert!(writer.set(Change::Tab(InspectorTab::Settings)));
        assert!(writer.set(Change::Project(Some(7))));
        assert_eq!(writer.result(), None);
        assert!(load(&home).project.is_none());
        drop(lock);
        assert!(writer.finish());
        let restored = load(&home);
        assert!(restored.audio);
        assert!(restored.tab == InspectorTab::Settings);
        assert_eq!(restored.project, Some(7));
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn queued_terminal_write_holds_ownership_until_it_finishes() {
        let home = std::env::temp_dir().join(format!(
            "lofibot-terminal-pending-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        ));
        let claim = Arc::new(claim_terminal_layout(&home, 4).unwrap());
        let (entered, writing) = mpsc::channel();
        let (release, unblocked) = mpsc::channel();
        let (completed, finished) = mpsc::channel();
        let writer = Writer::with_save(home.clone(), Arc::new(|| {}), move |home, change| {
            entered.send(()).unwrap();
            unblocked.recv().unwrap();
            let result = save(home, change);
            completed.send(()).unwrap();
            result
        }).unwrap();
        assert!(writer.set_owned_terminal(4, TerminalChange::Shells(1), claim.clone()));
        writing.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(!writer.finish());
        drop(claim);
        assert!(claim_terminal_layout(&home, 4).is_err());
        release.send(()).unwrap();
        finished.recv_timeout(Duration::from_secs(2)).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let claim = loop {
            if let Ok(claim) = claim_terminal_layout(&home, 4) {
                break claim;
            }
            assert!(std::time::Instant::now() < deadline, "Completed write still owns the layout");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(load(&home).terminals[&4].shells, 1);
        drop(claim);
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn only_one_window_owns_a_project_terminal_layout_at_a_time() {
        let home = std::env::temp_dir().join(format!(
            "lofibot-terminal-owner-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        ));
        let first = claim_terminal_layout(&home, 4).unwrap();
        assert!(claim_terminal_layout(&home, 4).is_err());
        let second = claim_terminal_layout(&home, 7).unwrap();
        drop(first);
        let reopened = claim_terminal_layout(&home, 4).unwrap();
        drop((second, reopened));
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn terminal_layout_is_scoped_to_project_and_profile() {
        let root = std::env::temp_dir().join(format!(
            "lofibot-terminal-settings-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        ));
        let home = root.join("first");
        let other_home = root.join("second");
        let first = TerminalLayout { open: true, height: Some(340.0), shells: 2 };
        let second = TerminalLayout { open: false, height: Some(160.0), shells: 1 };
        use TerminalChange::{Height, Open, Shells};
        use std::sync::Arc;
        let writer_a = Writer::open(home.clone(), Arc::new(|| {})).unwrap();
        let writer_b = Writer::open(home.clone(), Arc::new(|| {})).unwrap();
        assert!(writer_a.set(Change::Terminal(4, Open(true))));
        assert!(writer_a.set(Change::Terminal(4, Shells(1))));
        assert!(writer_b.set(Change::Terminal(4, Height(Some(340.0)))));
        assert!(writer_b.set(Change::Terminal(4, Shells(1))));
        assert!(writer_b.set(Change::Terminal(7, Height(Some(160.0)))));
        assert!(writer_b.set(Change::Terminal(7, Shells(1))));
        assert!(writer_a.finish());
        assert!(writer_b.finish());
        let layouts = load(&home).terminals;
        assert_eq!(layouts.get(&4), Some(&first));
        assert_eq!(layouts.get(&7), Some(&second));
        assert!(load(&other_home).terminals.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pane_widths_reload_per_project_without_overwriting_the_other_pane() {
        let root = std::env::temp_dir().join(format!(
            "lofibot-pane-settings-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        ));
        let first = Writer::open(root.clone(), Arc::new(|| {})).unwrap();
        let second = Writer::open(root.clone(), Arc::new(|| {})).unwrap();
        assert!(first.set(Change::PaneWidth(4, Pane::Sidebar, 900.0)));
        assert!(second.set(Change::PaneWidth(4, Pane::Inspector, 255.0)));
        assert!(second.set(Change::PaneWidth(7, Pane::Inspector, 10.0)));
        assert!(first.finish());
        assert!(second.finish());
        let loaded = load(&root);
        assert_eq!(loaded.panes[&4].get(Pane::Sidebar), 328.0);
        assert_eq!(loaded.panes[&4].get(Pane::Inspector), 255.0);
        assert_eq!(loaded.panes[&7].get(Pane::Sidebar), 275.0);
        assert_eq!(loaded.panes[&7].get(Pane::Inspector), 224.0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn preferences_reload_without_crossing_agent_profiles() {
        let root = std::env::temp_dir().join(format!(
            "lofibot-desktop-settings-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        ));
        let first = root.join("first");
        let second = root.join("second");
        save(&first, Change::Audio(true)).unwrap();
        save(&first, Change::Inspector(false)).unwrap();
        save(&first, Change::Tab(InspectorTab::Activity)).unwrap();
        save(&first, Change::Conversation("chat-resumed".into())).unwrap();
        save(&first, Change::Project(Some(7))).unwrap();
        let saved = load(&first);
        assert!(saved.audio);
        assert!(!saved.inspector);
        assert!(saved.tab == InspectorTab::Activity);
        assert_eq!(saved.conversation.as_deref(), Some("chat-resumed"));
        assert_eq!(saved.project, Some(7));

        save(&second, Change::Tab(InspectorTab::Settings)).unwrap();
        let separate = load(&second);
        assert!(!separate.audio);
        assert!(separate.inspector);
        assert!(separate.tab == InspectorTab::Settings);
        assert_eq!(separate.project, None);
        assert_eq!(separate.conversation, None);
        save(&first, Change::Project(None)).unwrap();
        assert_eq!(load(&first).project, None);
        assert_eq!(load(&first).conversation.as_deref(), Some("chat-resumed"));
        fs::remove_dir_all(root).unwrap();
    }
}
