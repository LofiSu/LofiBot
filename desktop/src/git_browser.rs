use std::io;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, TryRecvError};

use rune::Waker;

use crate::project_files::{Preview, ProjectFiles};
use crate::project_git::{DiffSide, GitChange, ProjectGit};

const PAGE_SIZE: usize = 100;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ChangeView {
    Staged,
    Unstaged,
    Untracked,
}

impl ChangeView {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::Staged => "Staged",
            Self::Unstaged => "Unstaged",
            Self::Untracked => "Untracked",
        }
    }
}

pub(crate) struct ChangePreview {
    pub(crate) path: PathBuf,
    pub(crate) side: ChangeView,
    pub(crate) contents: io::Result<Preview>,
}

enum Reply {
    Status(io::Result<Vec<GitChange>>),
    Preview(ChangePreview),
}

pub(crate) struct GitBrowser {
    root: PathBuf,
    waker: Waker,
    pending: Option<Receiver<Reply>>,
    pub(crate) changes: Vec<GitChange>,
    pub(crate) shown: usize,
    pub(crate) preview: Option<ChangePreview>,
    pub(crate) error: Option<String>,
}

impl GitBrowser {
    pub(crate) fn start(root: PathBuf, waker: Waker) -> Self {
        let mut browser = Self {
            root,
            waker,
            pending: None,
            changes: Vec::new(),
            shown: PAGE_SIZE,
            preview: None,
            error: None,
        };
        browser.refresh();
        browser
    }

    pub(crate) fn loading(&self) -> bool {
        self.pending.is_some()
    }

    pub(crate) fn refresh(&mut self) {
        if self.load(|root| Reply::Status(ProjectGit::open(&root).and_then(|git| git.status()))) {
            self.preview = None;
        }
    }

    pub(crate) fn more(&mut self) {
        self.shown = self.shown.saturating_add(PAGE_SIZE);
    }

    pub(crate) fn show(&mut self, path: PathBuf, side: ChangeView) {
        if self.load(move |root| {
            let contents = match side {
                ChangeView::Untracked => ProjectFiles::open(&root).and_then(|files| files.preview(&path)),
                ChangeView::Staged | ChangeView::Unstaged => ProjectGit::open(&root).and_then(|git| {
                    let side = if side == ChangeView::Staged { DiffSide::Staged } else { DiffSide::Unstaged };
                    git.diff(&path, side).map(|bytes| match String::from_utf8(bytes) {
                        Ok(text) => Preview::Text(text),
                        Err(_) => Preview::Binary,
                    })
                }),
            };
            Reply::Preview(ChangePreview { path, side, contents })
        }) {
            self.preview = None;
        }
    }

    fn load(&mut self, command: impl FnOnce(PathBuf) -> Reply + Send + 'static) -> bool {
        if self.loading() {
            return false;
        }
        self.error = None;
        let (send, receive) = mpsc::channel();
        let root = self.root.clone();
        let waker = self.waker.clone();
        match rune::task::spawn("lofibot-project-git", move || {
            if send.send(command(root)).is_ok() {
                waker();
            }
        }) {
            Ok(()) => {
                self.pending = Some(receive);
                true
            }
            Err(error) => {
                self.error = Some(error.to_string());
                false
            }
        }
    }

    pub(crate) fn poll(&mut self) -> bool {
        let Some(pending) = &self.pending else {
            return false;
        };
        let reply = match pending.try_recv() {
            Ok(reply) => Some(reply),
            Err(TryRecvError::Empty) => return false,
            Err(TryRecvError::Disconnected) => None,
        };
        self.pending = None;
        match reply {
            Some(Reply::Status(Ok(changes))) => {
                self.changes = changes;
                self.shown = PAGE_SIZE;
            }
            Some(Reply::Status(Err(error))) => self.error = Some(error.to_string()),
            Some(Reply::Preview(preview)) => self.preview = Some(preview),
            None => self.error = Some("Project Git worker disconnected.".into()),
        }
        true
    }
}
