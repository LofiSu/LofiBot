//! Private parent-process protocol; never exposed as a browser HTTP endpoint.
use crate::{
    local_pty::{LocalPty, PtyEvent},
    project_files::{EntryKind, Preview, ProjectDirectory, ProjectFiles},
    project_git::{DiffSide, ProjectGit, validate_project},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

const MAX_FRAME: u64 = 128 * 1024;
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    ValidateProject {},
    Files {
        path: PathBuf,
    },
    Preview {
        path: PathBuf,
        #[serde(default)]
        image: bool,
    },
    FilesNext {},
    ReadMedia {
        path: PathBuf,
    },
    GitStatus {},
    GitDiff {
        path: PathBuf,
        staged: bool,
    },
    TerminalOpen {
        rows: u16,
        cols: u16,
    },
    TerminalInput {
        bytes: Vec<u8>,
    },
    TerminalResize {
        rows: u16,
        cols: u16,
    },
    TerminalPoll {},
    TerminalClose {},
}
struct Worker {
    root: PathBuf,
    approved: Vec<PathBuf>,
    files: ProjectFiles,
    terminal: Option<LocalPty>,
    directory: Option<ProjectDirectory>,
    directory_path: PathBuf,
}
impl Worker {
    fn open(root: &Path, approved: &[PathBuf]) -> io::Result<Self> {
        if !root.is_absolute() || root.canonicalize()? != root {
            return Err(io::Error::other("Expected canonical project root"));
        }
        Ok(Self {
            root: root.to_owned(),
            approved: approved.to_vec(),
            files: ProjectFiles::open(root)?,
            terminal: None,
            directory: None,
            directory_path: PathBuf::new(),
        })
    }
    fn next_page(&mut self) -> io::Result<Value> {
        let page = self
            .directory
            .as_mut()
            .ok_or_else(|| io::Error::other("No directory is open"))?
            .next_page()?;
        let mut thumbnail_budget = 8;
        let entries: Vec<_> = page.entries.into_iter().map(|entry| {
            let kind = match entry.kind {
                EntryKind::Directory => "directory",
                EntryKind::File => "file",
                EntryKind::Unsupported => "unsupported",
            };
            let path = self.directory_path.join(&entry.name);
            let thumbnail = if kind == "file" && thumbnail_budget > 0
                && path.extension().is_some_and(|extension| ["png", "jpg", "jpeg"].iter().any(|format| extension.eq_ignore_ascii_case(format)))
            {
                thumbnail_budget -= 1;
                self.files.thumbnail(&path)
            } else {
                None
            };
            json!({"name":entry.name.to_str(), "modified_at":entry.modified_at, "kind":kind, "thumbnail":thumbnail})
        }).collect();
        Ok(json!({"entries":entries,"has_more":page.has_more}))
    }
    fn close_terminal(&mut self) {
        if let Some(terminal) = self.terminal.take() {
            terminal.close();
            terminal.wait_closed(std::time::Duration::from_secs(3));
        }
    }
    fn terminal(&self) -> io::Result<&LocalPty> {
        self.terminal
            .as_ref()
            .ok_or_else(|| io::Error::other("No terminal is open"))
    }
    fn dispatch(&mut self, request: Request) -> io::Result<Value> {
        Ok(match request {
            Request::ValidateProject {} => {
                validate_project(&self.root, &self.approved)?;
                json!({"validated":true,"git_inspection":cfg!(target_os = "macos")})
            }
            Request::Files { path } => {
                self.directory = Some(self.files.directory(&path)?);
                self.directory_path = path;
                self.next_page()?
            }
            Request::FilesNext {} => self.next_page()?,
            Request::ReadMedia { path } => {
                use base64::Engine as _;
                let bytes = self.files.read_media(&path)?;
                json!({"media":base64::engine::general_purpose::STANDARD.encode(bytes)})
            }
            Request::Preview { path, image } => {
                if image {
                    if let Some(pixels) = self.files.image_preview(&path) {
                        return Ok(json!({"kind":"image","pixels":pixels}));
                    }
                }
                match self.files.preview(&path)? {
                    Preview::Text(text) => json!({"kind":"text","text":text}),
                    Preview::Binary => json!({"kind":"binary"}),
                    Preview::TooLarge => json!({"kind":"too_large"}),
                }
            }
            Request::GitStatus {} => {
                let git = ProjectGit::open_cancellable(&self.root, &self.approved, Arc::default())?;
                let (changes, filters_disabled) = git.status()?;
                if changes.iter().any(|change| change.path.to_str().is_none()) {
                    return Err(io::Error::other(
                        "Non-UTF8 Git path is unsupported by this protocol",
                    ));
                }
                json!({"filters_disabled":filters_disabled,"changes":changes.into_iter().map(|change| json!({"path":change.path,"staged":change.staged,"unstaged":change.unstaged,"untracked":change.untracked,"conflicted":change.conflicted})).collect::<Vec<_>>()})
            }
            Request::GitDiff { path, staged } => {
                let git = ProjectGit::open_cancellable(&self.root, &self.approved, Arc::default())?;
                json!({"bytes":git.diff(&path, if staged { DiffSide::Staged } else { DiffSide::Unstaged })?})
            }
            Request::TerminalOpen { rows, cols } => {
                if self.terminal.is_some() {
                    return Err(io::Error::other("Close the current terminal first"));
                }
                self.terminal = Some(LocalPty::open(self.root.clone(), size(rows, cols), || {})?);
                json!({})
            }
            Request::TerminalInput { bytes } => {
                self.terminal()?.write(bytes)?;
                json!({})
            }
            Request::TerminalResize { rows, cols } => {
                self.terminal()?.resize(size(rows, cols))?;
                json!({})
            }
            Request::TerminalPoll {} => {
                // One bounded event per poll preserves backpressure and byte fidelity.
                match self.terminal()?.try_event() {
                    Ok(PtyEvent::Output(bytes)) => json!({"type":"output","bytes":bytes}),
                    Ok(PtyEvent::Exit(code)) => json!({"type":"exit","code":code}),
                    Ok(PtyEvent::Error(error)) => {
                        drop(error);
                        json!({"type":"error","error":"Terminal failed"})
                    }
                    Err(_) => json!({"type":"idle"}),
                }
            }
            Request::TerminalClose {} => {
                self.close_terminal();
                json!({})
            }
        })
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.close_terminal();
    }
}
fn size(rows: u16, cols: u16) -> portable_pty::PtySize {
    portable_pty::PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}
pub(crate) fn run(root: &Path, approved: &[PathBuf]) -> io::Result<()> {
    let mut worker = Worker::open(root, approved)?;
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let mut output = io::stdout().lock();
    loop {
        let mut line = Vec::new();
        let length = std::io::Read::take(&mut input, MAX_FRAME + 1).read_until(b'\n', &mut line)?;
        if length == 0 {
            break;
        }
        if length as u64 > MAX_FRAME {
            return Err(io::Error::other("Native request exceeds limit"));
        }
        let response = match serde_json::from_slice::<Request>(&line) {
            Ok(request) => {
                let inspection =
                    matches!(&request, Request::GitStatus {} | Request::GitDiff { .. });
                match worker.dispatch(request) {
                    Ok(result) => json!({"version":1,"ok":true,"result":result}),
                    Err(error) if inspection && error.kind() == io::ErrorKind::Unsupported => {
                        json!({"version":1,"ok":false,"code":"git_inspection_unsupported","error":"Native capability unsupported"})
                    }
                    Err(_) => json!({"version":1,"ok":false,"error":"Native operation rejected"}),
                }
            }
            Err(_) => json!({"version":1,"ok":false,"error":"Invalid native request"}),
        };
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_generic_commands_and_extra_authority() {
        for request in [
            r#"{"op":"shell","command":"pwd"}"#,
            r#"{"op":"git_status","root":"/"}"#,
            r#"{"op":"terminal_open","rows":24,"cols":80,"command":"pwd"}"#,
        ] {
            assert!(serde_json::from_str::<Request>(request).is_err());
        }
        assert!(Worker::open(Path::new("."), &[]).is_err());
    }
    #[test]
    fn confines_previews_to_fixed_root() {
        let root = std::env::temp_dir().canonicalize().unwrap();
        let mut worker = Worker::open(&root, &[]).unwrap();
        for path in [
            PathBuf::from("../etc/passwd"),
            PathBuf::from("/etc/passwd"),
            PathBuf::from(".git/config"),
        ] {
            for image in [false, true] {
                assert!(
                    worker
                        .dispatch(Request::Preview {
                            path: path.clone(),
                            image
                        })
                        .is_err()
                );
            }
        }
        assert!(
            worker
                .dispatch(Request::TerminalInput { bytes: vec![0] })
                .is_err()
        );
    }
}
