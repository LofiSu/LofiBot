use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use rune::prefs::Prefs;

use crate::workspace::InspectorTab;

pub(crate) struct WorkspaceSettings {
    pub(crate) audio: bool,
    pub(crate) inspector: bool,
    pub(crate) tab: InspectorTab,
    pub(crate) conversation: Option<String>,
    pub(crate) project: Option<u64>,
}

pub(crate) enum Change {
    Audio(bool),
    Inspector(bool),
    Tab(InspectorTab),
    Conversation(String),
    Project(Option<u64>),
}

enum WriteCommand {
    Save(Change),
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
                    WriteCommand::Save(change) => {
                        let key = std::mem::discriminant(&change);
                        if persist(&home, change).is_ok() {
                            failed.remove(&key);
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
        self.commands.send(WriteCommand::Save(change)).is_ok()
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

fn prefs(home: &Path) -> Prefs {
    Prefs::at(home.join("desktop-settings.json"))
}

pub(crate) fn load(home: &Path) -> WorkspaceSettings {
    let stored = prefs(home);
    WorkspaceSettings {
        audio: stored.get("audio").unwrap_or(false),
        inspector: stored.get("inspector").unwrap_or(true),
        tab: stored.get("inspector_tab").unwrap_or_default(),
        conversation: stored.get::<String>("conversation").filter(|id| crate::projects::valid_conversation(id)),
        project: stored.get("project").filter(|id| *id > 0),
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
        Change::Inspector(visible) => stored.set("inspector", &visible),
        Change::Tab(tab) => stored.set("inspector_tab", &tab),
        Change::Conversation(id) => stored.set("conversation", &id),
        Change::Project(id) => stored.set("project", &id),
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
