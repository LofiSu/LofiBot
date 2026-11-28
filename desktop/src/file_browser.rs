use std::io;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};

use rune::Waker;

use crate::inspection_preview::{InspectionPreview, PreparedPreview};
use crate::project_files::{DirectoryEntry, DirectoryPage, ProjectDirectory, ProjectFiles};

enum Command {
    Directory(PathBuf),
    More,
    Preview(PathBuf),
}

enum Reply {
    Directory(PathBuf, io::Result<DirectoryPage>),
    More(io::Result<DirectoryPage>),
    Preview(PathBuf, io::Result<PreparedPreview>),
}

pub(crate) struct FileBrowser {
    send: Sender<Command>,
    receive: Receiver<Reply>,
    pub(crate) path: PathBuf,
    pub(crate) entries: Vec<DirectoryEntry>,
    pub(crate) has_more: bool,
    pub(crate) loading: bool,
    pub(crate) error: Option<String>,
    pub(crate) preview: Option<(PathBuf, io::Result<InspectionPreview>)>,
}

impl FileBrowser {
    pub(crate) fn start(root: PathBuf, waker: Waker) -> io::Result<Self> {
        let (send, commands) = mpsc::channel();
        let (replies, receive) = mpsc::channel();
        std::thread::Builder::new().name("lofibot-project-files".into()).spawn(move || {
            let files = ProjectFiles::open(&root);
            let mut folder = None;
            for command in commands {
                let reply = match command {
                    Command::Directory(path) => {
                        let page = match &files {
                            Ok(files) => load_directory(files, &path, &mut folder),
                            Err(error) => Err(io::Error::new(error.kind(), error.to_string())),
                        };
                        Reply::Directory(path, page)
                    }
                    Command::More => {
                        let page = folder.as_mut().ok_or_else(|| io::Error::other("Directory is unavailable"))
                            .and_then(ProjectDirectory::next_page);
                        if page.is_err() {
                            folder = None;
                        }
                        Reply::More(page)
                    }
                    Command::Preview(path) => {
                        let preview = match &files {
                            Ok(files) => files.preview(&path),
                            Err(error) => Err(io::Error::new(error.kind(), error.to_string())),
                        };
                        let preview = preview.map(|data| PreparedPreview::source(&path, data));
                        Reply::Preview(path, preview)
                    }
                };
                if replies.send(reply).is_err() {
                    break;
                }
                waker();
            }
        })?;
        let mut browser = Self {
            send,
            receive,
            path: PathBuf::new(),
            entries: Vec::new(),
            has_more: false,
            loading: false,
            error: None,
            preview: None,
        };
        browser.open(PathBuf::new());
        Ok(browser)
    }

    pub(crate) fn open(&mut self, path: PathBuf) {
        if self.request(Command::Directory(path)) {
            self.preview = None;
        }
    }

    pub(crate) fn more(&mut self) {
        if self.has_more {
            self.request(Command::More);
        }
    }

    pub(crate) fn preview(&mut self, path: PathBuf) {
        if self.request(Command::Preview(path)) {
            self.preview = None;
        }
    }

    fn request(&mut self, command: Command) -> bool {
        if self.loading {
            return false;
        }
        self.error = None;
        if self.send.send(command).is_err() {
            self.error = Some("Project file worker disconnected.".into());
            return false;
        }
        self.loading = true;
        true
    }

    pub(crate) fn poll(&mut self) -> bool {
        if !self.loading {
            return false;
        }
        let reply = match self.receive.try_recv() {
            Ok(reply) => reply,
            Err(TryRecvError::Empty) => return false,
            Err(TryRecvError::Disconnected) => {
                self.error = Some("Project file worker disconnected.".into());
                self.loading = false;
                return true;
            }
        };
        self.loading = false;
        match reply {
            Reply::Directory(path, Ok(page)) => {
                self.path = path;
                self.entries = page.entries;
                self.has_more = page.has_more;
            }
            Reply::More(Ok(page)) => {
                self.entries.extend(page.entries);
                self.has_more = page.has_more;
            }
            Reply::More(Err(error)) => {
                self.has_more = false;
                self.error = Some(format!("{error}. Reload the folder to rebuild the list."));
            }
            Reply::Directory(_, Err(error)) => {
                self.error = Some(error.to_string());
            }
            Reply::Preview(path, result) => {
                let result = result.map(|data| data.mount(&path));
                self.preview = Some((path, result));
            }
        }
        true
    }
}

fn load_directory(
    files: &ProjectFiles,
    path: &std::path::Path,
    cursor: &mut Option<ProjectDirectory>,
) -> io::Result<DirectoryPage> {
    let mut directory = files.directory(path)?;
    let page = directory.next_page()?;
    *cursor = Some(directory);
    Ok(page)
}
