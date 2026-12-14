use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, TryRecvError};

use rune::Waker;

use crate::inspection_preview::{InspectionPreview, PreparedPreview};
use crate::project_files::{Preview, ProjectFiles};
use crate::project_git::{DiffSide, GitChange, ProjectGit};

const PAGE_SIZE: usize = 100;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum ChangeView {
    Staged,
    Unstaged,
    Untracked,
    Conflict,
}

impl ChangeView {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::Staged => "Staged",
            Self::Unstaged => "Unstaged",
            Self::Untracked => "Untracked",
            Self::Conflict => "Conflict",
        }
    }
}

pub(crate) struct ChangePreview<T = InspectionPreview> {
    pub(crate) path: PathBuf,
    pub(crate) side: ChangeView,
    pub(crate) contents: io::Result<T>,
}

enum Reply {
    Status(io::Result<(Vec<GitChange>, bool)>),
    Preview(ChangePreview<PreparedPreview>),
}

pub(crate) struct GitBrowser {
    root: PathBuf,
    approved: Vec<PathBuf>,
    waker: Waker,
    pending: Option<(Receiver<Reply>, Arc<AtomicBool>)>,
    pub(crate) changes: Vec<GitChange>,
    pub(crate) clean_filters_disabled: bool,
    pub(crate) shown: usize,
    pub(crate) raw_offset: usize,
    pub(crate) preview: Option<ChangePreview>,
    pub(crate) error: Option<String>,
}

impl GitBrowser {
    pub(crate) fn start(root: PathBuf, approved: Vec<PathBuf>, waker: Waker) -> Self {
        let mut browser = Self {
            root,
            approved,
            waker,
            pending: None,
            changes: Vec::new(),
            clean_filters_disabled: false,
            shown: PAGE_SIZE,
            raw_offset: 0,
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
        if self.load(|root, approved, cancelled| Reply::Status(ProjectGit::open_cancellable(&root, &approved, cancelled).and_then(|git| git.status()))) {
            self.preview = None;
        }
    }

    pub(crate) fn more(&mut self) {
        self.shown = self.shown.saturating_add(PAGE_SIZE);
    }

    pub(crate) fn show(&mut self, path: PathBuf, side: ChangeView) {
        if self.load(move |root, approved, cancelled| {
            let contents = match side {
                ChangeView::Untracked | ChangeView::Conflict => ProjectFiles::open(&root).and_then(|files| files.preview(&path))
                    .map(|data| PreparedPreview::source(&path, data)),
                ChangeView::Staged | ChangeView::Unstaged => ProjectGit::open_cancellable(&root, &approved, cancelled).and_then(|git| {
                    let side = if side == ChangeView::Staged { DiffSide::Staged } else { DiffSide::Unstaged };
                    git.diff(&path, side).map(|bytes| match String::from_utf8(bytes) {
                        Ok(text) => PreparedPreview::patch(&path, text),
                        Err(_) => PreparedPreview::Raw(Preview::Binary),
                    })
                }),
            };
            Reply::Preview(ChangePreview { path, side, contents })
        }) {
            self.preview = None;
        }
    }

    fn load(&mut self, command: impl FnOnce(PathBuf, Vec<PathBuf>, Arc<AtomicBool>) -> Reply + Send + 'static) -> bool {
        if self.loading() {
            return false;
        }
        self.error = None;
        let (send, receive) = mpsc::channel();
        let root = self.root.clone();
        let approved = self.approved.clone();
        let waker = self.waker.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let worker_cancelled = Arc::clone(&cancelled);
        match rune::task::spawn("lofibot-project-git", move || {
            if send.send(command(root, approved, worker_cancelled)).is_ok() {
                waker();
            }
        }) {
            Ok(()) => {
                self.pending = Some((receive, cancelled));
                true
            }
            Err(error) => {
                self.error = Some(error.to_string());
                false
            }
        }
    }

    pub(crate) fn poll(&mut self) -> bool {
        let Some((pending, _)) = &self.pending else {
            return false;
        };
        let reply = match pending.try_recv() {
            Ok(reply) => Some(reply),
            Err(TryRecvError::Empty) => return false,
            Err(TryRecvError::Disconnected) => None,
        };
        self.pending = None;
        match reply {
            Some(Reply::Status(Ok((changes, clean_filters_disabled)))) => {
                self.clean_filters_disabled = clean_filters_disabled;
                self.changes = changes;
                self.shown = PAGE_SIZE;
            }
            Some(Reply::Status(Err(error))) => self.error = Some(error.to_string()),
            Some(Reply::Preview(ChangePreview { path, side, contents })) => {
                self.raw_offset = 0;
                let contents = contents.map(|data| data.mount(&path));
                self.preview = Some(ChangePreview { path, side, contents });
            }
            None => self.error = Some("Project Git worker disconnected.".into()),
        }
        true
    }
}


impl Drop for GitBrowser {
    fn drop(&mut self) {
        if let Some((_, cancelled)) = &self.pending {
            cancelled.store(true, Ordering::Relaxed);
        }
    }
}
