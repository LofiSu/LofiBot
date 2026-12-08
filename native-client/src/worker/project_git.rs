use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

const OUTPUT_LIMIT: usize = 2 * 1024 * 1024;
const TIME_LIMIT: Duration = Duration::from_secs(5);

pub(crate) struct ProjectGit {
    root: PathBuf,
    git_binary: PathBuf,
    cancelled: Arc<AtomicBool>,
    metadata: Option<WorktreeMetadata>,
}

struct WorktreeMetadata {
    common: PathBuf,
    private: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct GitChange {
    pub(crate) path: PathBuf,
    pub(crate) staged: Option<u8>,
    pub(crate) unstaged: Option<u8>,
    pub(crate) untracked: bool,
    pub(crate) conflicted: bool,
}

#[derive(Clone, Copy)]
pub(crate) enum DiffSide {
    Staged,
    Unstaged,
}

impl ProjectGit {
    #[cfg(test)]
    pub(crate) fn open(root: &Path) -> io::Result<Self> {
        Self::open_cancellable(root, &[], Arc::default())
    }

    pub(crate) fn open_cancellable(
        root: &Path,
        approved: &[PathBuf],
        cancelled: Arc<AtomicBool>,
    ) -> io::Result<Self> {
        let git_binary = resolve_git(&cancelled)?;
        let metadata = worktree_metadata(root, approved)?;
        let project = Self {
            root: root.to_owned(),
            git_binary,
            cancelled,
            metadata,
        };
        project.check_root()?;
        Ok(project)
    }

    pub(crate) fn status(&self) -> io::Result<(Vec<GitChange>, bool)> {
        self.check_root()?;
        let overrides = self.filter_overrides()?;
        let output = self.run(
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=all",
                "--no-renames",
            ],
            &[],
            &overrides,
            false,
        )?;
        Ok((parse_status(&output)?, !overrides.is_empty()))
    }

    pub(crate) fn diff(&self, relative: &Path, side: DiffSide) -> io::Result<Vec<u8>> {
        self.check_root()?;
        let staged = matches!(side, DiffSide::Staged);
        let path = self.checked_path(relative, !staged)?;
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-color",
            "--ignore-submodules=all",
        ];
        if staged {
            args.push("--cached");
        }
        args.extend(["--raw", "--patch", "-z", "--"]);
        // Git can apply clean filters when comparing working tree content.
        let overrides = if staged {
            Vec::new()
        } else {
            self.filter_overrides()?
        };
        let output = self.run(&args, &[path], &overrides, false)?;
        if output.is_empty() {
            return Ok(output);
        }
        // The literal pathspec can still match directory descendants. Verify the
        // exact path in the raw part of the same invocation before exposing the patch.
        let mut fields = output.splitn(4, |byte| *byte == 0);
        let exact = fields.next().is_some_and(|record| record.starts_with(b":"))
            && fields.next().map(os_string).transpose()?.as_deref() == Some(path)
            && fields.next() == Some(b"");
        if !exact {
            return Err(invalid(
                "The selected file changed. Refresh Changes and try again.",
            ));
        }
        Ok(fields.next().unwrap_or_default().to_vec())
    }

    fn check_root(&self) -> io::Result<()> {
        if !self.root.is_absolute() || fs::canonicalize(&self.root)? != self.root {
            return Err(invalid("Expected a canonical Git project root"));
        }
        let top = self.run(&["rev-parse", "--show-toplevel"], &[], &[], false)?;
        let top = top
            .strip_suffix(b"\n")
            .ok_or_else(|| invalid("Invalid Git project root"))?;
        if fs::canonicalize(PathBuf::from(os_string(top)?))? != self.root {
            return Err(invalid("Select the Git checkout root"));
        }
        Ok(())
    }

    fn checked_path<'a>(&self, path: &'a Path, check_working_tree: bool) -> io::Result<&'a OsStr> {
        if path.as_os_str().is_empty() {
            return Err(invalid("Expected a project-relative file path"));
        }
        let mut absolute = self.root.clone();
        let mut components = path.components().peekable();
        while let Some(component) = components.next() {
            let Component::Normal(name) = component else {
                return Err(invalid("Expected a project-relative file path"));
            };
            if name.eq_ignore_ascii_case(".git") {
                return Err(invalid("Git metadata cannot be previewed"));
            }
            if !check_working_tree {
                continue;
            }
            absolute.push(name);
            match fs::symlink_metadata(&absolute) {
                Ok(info)
                    if if components.peek().is_some() {
                        info.is_dir()
                    } else {
                        info.is_file()
                    } => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
                _ => {
                    return Err(invalid(
                        "Diff requires a regular file with no symlink components",
                    ));
                }
            }
        }
        Ok(path.as_os_str())
    }

    fn filter_overrides(&self) -> io::Result<Vec<String>> {
        let keys = self.run(
            &[
                "config",
                "--null",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(clean|process|required)$",
            ],
            &[],
            &[],
            true,
        )?;
        keys.split(|&byte| byte == 0)
            .filter(|key| !key.is_empty())
            .map(|key| {
                let key =
                    std::str::from_utf8(key).map_err(|_| invalid("Unsupported Git filter key"))?;
                if key.contains('=') {
                    return Err(invalid("Unsupported Git filter key"));
                }
                let value = if key.ends_with(".required") {
                    "false"
                } else {
                    ""
                };
                Ok(format!("{key}={value}"))
            })
            .collect()
    }

    fn run(
        &self,
        args: &[&str],
        paths: &[&OsStr],
        overrides: &[String],
        allow_no_match: bool,
    ) -> io::Result<Vec<u8>> {
        const PROFILE: &str = r#"
            (version 1)
            (allow default)
            (deny process-fork)
            (deny process-exec)
            (allow process-exec (literal (param "GIT_BINARY")))
            (deny network*)
            (deny file-read-data)
            (allow file-read-data
                (literal "/")
                (subpath (param "PROJECT_ROOT"))
                (subpath (param "GIT_METADATA"))
                (literal (param "GIT_BINARY"))
                (subpath "/System/Library")
                (subpath "/System/Cryptexes/OS")
                (subpath "/usr/lib")
                (literal "/dev/null")
                (literal "/dev/urandom"))
            (deny file-write*)
            (allow file-write* (literal "/dev/null"))
        "#;
        let mut binary_param = OsString::from("GIT_BINARY=");
        binary_param.push(&self.git_binary);
        let mut root_param = OsString::from("PROJECT_ROOT=");
        root_param.push(&self.root);
        let mut metadata_param = OsString::from("GIT_METADATA=");
        metadata_param.push(
            self.metadata
                .as_ref()
                .map_or(self.root.as_path(), |entry| &entry.common),
        );
        let mut command = Command::new("/usr/bin/sandbox-exec");
        command
            .env_clear()
            .arg("-D")
            .arg(binary_param)
            .arg("-D")
            .arg(root_param)
            .arg("-D")
            .arg(metadata_param)
            .args(["-p", PROFILE])
            .arg(&self.git_binary);
        command
            .current_dir(&self.root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .args([
                "--no-pager",
                "--literal-pathspecs",
                "-c",
                "core.fsmonitor=false",
            ]);
        if let Some(metadata) = &self.metadata {
            command
                .env("GIT_DIR", &metadata.private)
                .env("GIT_COMMON_DIR", &metadata.common)
                .env("GIT_WORK_TREE", &self.root);
        }
        for item in overrides {
            command.args(["-c", item]);
        }
        command.args(args).args(paths);
        bounded_output(command, allow_no_match, &self.cancelled)
    }
}

/// Identify a checkout without executing Git or consulting any Git configuration.
/// Inspection remains separately confined to the platform sandbox.
pub(crate) fn validate_project(root: &Path, approved: &[PathBuf]) -> io::Result<()> {
    if !root.is_absolute() || fs::canonicalize(root)? != root {
        return Err(invalid("Expected a canonical project root"));
    }
    if let Some(metadata) = worktree_metadata(root, approved)? {
        validate_head(&crate::project_files::ProjectFiles::open(
            &metadata.private,
        )?)?;
        validate_object_directories(&crate::project_files::ProjectFiles::open(&metadata.common)?)
    } else {
        validate_primary(root)
    }
}

fn validate_primary(root: &Path) -> io::Result<()> {
    if !root.is_absolute() || fs::canonicalize(root)? != root {
        return Err(invalid("Expected a canonical primary checkout"));
    }
    // Every component is opened O_NOFOLLOW; no config/include is evaluated.
    let files = crate::project_files::ProjectFiles::open(&root.join(".git"))?;
    validate_head(&files)?;
    validate_object_directories(&files)
}
fn validate_object_directories(files: &crate::project_files::ProjectFiles) -> io::Result<()> {
    files.directory(Path::new("objects"))?;
    files.directory(Path::new("refs"))?;
    Ok(())
}
fn validate_head(files: &crate::project_files::ProjectFiles) -> io::Result<()> {
    let head = files.read_git_link(&[OsStr::new("HEAD")])?;
    let value = head.strip_suffix(b"\n").unwrap_or(&head);
    let valid = if let Some(reference) = value.strip_prefix(b"ref: refs/") {
        !reference.is_empty()
            && reference.split(|byte| *byte == b'/').all(|part| {
                !part.is_empty()
                    && part != b"."
                    && part != b".."
                    && part
                        .iter()
                        .all(|byte| *byte > 32 && *byte != 127 && !b"~^:?*[\\".contains(byte))
            })
    } else {
        matches!(value.len(), 40 | 64) && value.iter().all(u8::is_ascii_hexdigit)
    };
    if !valid {
        return Err(invalid("Invalid Git HEAD"));
    }
    Ok(())
}

fn worktree_metadata(root: &Path, approved: &[PathBuf]) -> io::Result<Option<WorktreeMetadata>> {
    use crate::project_files::ProjectFiles;

    let marker = root.join(".git");
    if fs::symlink_metadata(&marker).is_ok_and(|info| info.is_dir()) {
        return Ok(None);
    }
    let link = ProjectFiles::open(root)?.read_git_link(&[OsStr::new(".git")])?;
    let target = link
        .strip_prefix(b"gitdir: ")
        .ok_or_else(|| invalid("Invalid Git metadata link"))?;
    let target = target.strip_suffix(b"\n").unwrap_or(target);
    let target = fs::canonicalize(root.join(os_string(target)?))?;
    let name = target
        .file_name()
        .ok_or_else(|| invalid("Invalid worktree metadata directory"))?;
    for owner in approved {
        let common = owner.join(".git");
        if target != common.join("worktrees").join(name) {
            continue;
        }
        validate_primary(owner)?;
        let files = ProjectFiles::open(owner)?;
        let read = |leaf| {
            files.read_git_link(&[
                OsStr::new(".git"),
                OsStr::new("worktrees"),
                name,
                OsStr::new(leaf),
            ])
        };
        let backlink = read("gitdir")?;
        let backlink = backlink.strip_suffix(b"\n").unwrap_or(&backlink);
        if PathBuf::from(os_string(backlink)?) == marker
            && matches!(
                read("commondir")?.as_slice(),
                b"../.." | b"../../" | b"../..\n"
            )
        {
            return Ok(Some(WorktreeMetadata {
                common,
                private: target,
            }));
        }
    }
    Err(io::Error::new(
        io::ErrorKind::PermissionDenied,
        "Open the primary Git checkout in LofiBot before inspecting this linked worktree",
    ))
}

fn resolve_git(cancelled: &AtomicBool) -> io::Result<PathBuf> {
    if !cfg!(target_os = "macos") {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Read-only Git inspection requires macOS confinement.",
        ));
    }
    // Resolve Apple's Git outside the checkout. The /usr/bin/git shim may need to
    // launch the developer tools resolver, which is disallowed inside confinement.
    let mut command = Command::new("/usr/bin/xcrun");
    command.env_clear().current_dir("/").args(["--find", "git"]);
    let found = bounded_output(command, false, cancelled)?;
    let found = found
        .strip_suffix(b"\n")
        .ok_or_else(|| invalid("Could not locate Apple Git"))?;
    let binary = fs::canonicalize(PathBuf::from(os_string(found)?))?;
    if !binary.is_absolute() {
        return Err(invalid("Expected an absolute Git executable path"));
    }
    Ok(binary)
}

fn bounded_output(
    mut command: Command,
    allow_no_match: bool,
    cancelled: &AtomicBool,
) -> io::Result<Vec<u8>> {
    let deadline = Instant::now() + TIME_LIMIT;
    let check_active = || {
        if cancelled.load(Ordering::Relaxed) {
            Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "Git inspection cancelled",
            ))
        } else if Instant::now() >= deadline {
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Git command timed out",
            ))
        } else {
            Ok(())
        }
    };
    check_active()?;
    command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped());
    let mut child = command.spawn()?;
    let pipe = child.stdout.take().expect("piped Git output");
    let (send, receive) = mpsc::channel();
    let reader = std::thread::Builder::new().spawn(move || {
        let mut bytes = Vec::new();
        let read = pipe.take((OUTPUT_LIMIT + 1) as u64).read_to_end(&mut bytes);
        let _ = send.send(read.map(|_| bytes));
    });
    let result = (|| {
        reader?;
        let interval = Duration::from_millis(10);
        let output = loop {
            check_active()?;
            match receive.recv_timeout(interval) {
                Ok(output) => break output?,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(io::Error::other("Git output reader disconnected"));
                }
            }
        };
        if output.len() > OUTPUT_LIMIT {
            return Err(io::Error::other("Git output exceeds the preview limit"));
        }
        loop {
            check_active()?;
            match child.try_wait()? {
                Some(status) if status.success() || allow_no_match && status.code() == Some(1) => {
                    return Ok(output);
                }
                Some(_) => {
                    return Err(io::Error::other(
                        "Could not inspect the selected Git checkout",
                    ));
                }
                None => std::thread::sleep(interval),
            }
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

fn parse_status(output: &[u8]) -> io::Result<Vec<GitChange>> {
    if !output.is_empty() && !output.ends_with(&[0]) {
        return Err(invalid("Incomplete Git status record"));
    }
    output
        .split(|&byte| byte == 0)
        .filter(|record| !record.is_empty())
        .map(|record| {
            let [staged, unstaged, b' ', path @ ..] = record else {
                return Err(invalid("Invalid Git status record"));
            };
            if path.is_empty()
                || [*staged, *unstaged]
                    .iter()
                    .any(|code| !b" MADTUC?!".contains(code))
            {
                return Err(invalid("Invalid Git status record"));
            }
            let untracked = [*staged, *unstaged] == *b"??";
            let conflicted = matches!(
                [*staged, *unstaged],
                [b'D', b'D']
                    | [b'A', b'U']
                    | [b'U', b'D']
                    | [b'U', b'A']
                    | [b'D', b'U']
                    | [b'A', b'A']
                    | [b'U', b'U']
            );
            Ok(GitChange {
                path: PathBuf::from(os_string(path)?),
                staged: (!untracked && !conflicted && *staged != b' ').then_some(*staged),
                unstaged: (!untracked && !conflicted && *unstaged != b' ').then_some(*unstaged),
                untracked,
                conflicted,
            })
        })
        .collect()
}

#[cfg(unix)]
fn os_string(bytes: &[u8]) -> io::Result<OsString> {
    use std::os::unix::ffi::OsStringExt;
    Ok(OsString::from_vec(bytes.to_vec()))
}

#[cfg(not(unix))]
fn os_string(bytes: &[u8]) -> io::Result<OsString> {
    std::str::from_utf8(bytes)
        .map(OsString::from)
        .map_err(|_| invalid("Invalid UTF-8 Git path"))
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "lofibot-project-git-{}-{stamp}",
                std::process::id()
            ));
            fs::create_dir(&root).unwrap();
            let fixture = Self(root.canonicalize().unwrap());
            fixture.git(&["init", "-q"]);
            fixture.git(&["config", "user.name", "Fixture"]);
            fixture.git(&["config", "user.email", "fixture@example.test"]);
            fixture.git(&["config", "commit.gpgsign", "false"]);
            fixture
        }

        fn git(&self, args: &[&str]) {
            let status = Command::new("git")
                .current_dir(&self.0)
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "{args:?}");
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn validates_roots_without_loading_config_or_running_helpers() {
        let fixture = Fixture::new();
        fs::write(
            fixture.0.join(".git/config"),
            "this is intentionally invalid Git config\n",
        )
        .unwrap();
        validate_project(&fixture.0, &[]).unwrap();
        let nested = fixture.0.join("nested");
        fs::create_dir(&nested).unwrap();
        assert!(validate_project(&nested, &[]).is_err());
        fs::write(fixture.0.join(".git/HEAD"), b"ref: refs/heads/../outside\n").unwrap();
        assert!(validate_project(&fixture.0, &[]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn validation_refuses_symlinked_metadata() {
        let fixture = Fixture::new();
        let external = Fixture::new();
        fs::remove_file(fixture.0.join(".git/HEAD")).unwrap();
        std::os::unix::fs::symlink(external.0.join(".git/HEAD"), fixture.0.join(".git/HEAD"))
            .unwrap();
        assert!(validate_project(&fixture.0, &[]).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn linked_worktree_uses_only_the_registered_primary_checkout_metadata() {
        let primary = Fixture::new();
        let sibling = Fixture::new();
        let linked = sibling.0.join("linked");
        fs::write(primary.0.join("shared.txt"), "base\n").unwrap();
        primary.git(&["add", "shared.txt"]);
        primary.git(&["commit", "-qm", "base"]);
        primary.git(&["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]);
        fs::write(linked.join("shared.txt"), "linked change\n").unwrap();
        fs::write(
            primary.0.join("primary-only.txt"),
            "[preview]\nmarker = primary\n",
        )
        .unwrap();

        assert_eq!(
            ProjectGit::open(&linked).err().unwrap().kind(),
            io::ErrorKind::PermissionDenied
        );
        let git =
            ProjectGit::open_cancellable(&linked, &[primary.0.clone()], Arc::default()).unwrap();
        let (changes, _) = git.status().unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].path, Path::new("shared.txt"));
        let diff = git
            .diff(Path::new("shared.txt"), DiffSide::Unstaged)
            .unwrap();
        assert!(String::from_utf8(diff).unwrap().contains("+linked change"));
        let outside = primary.0.join("primary-only.txt");
        let read_config = |git: &ProjectGit| {
            git.run(
                &["config", "--list", "--file"],
                &[outside.as_os_str()],
                &[],
                false,
            )
        };
        assert_eq!(
            read_config(&ProjectGit::open(&primary.0).unwrap()).unwrap(),
            b"preview.marker=primary\n"
        );
        assert!(read_config(&git).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn git_can_read_fixture_config_only_inside_the_selected_checkout() {
        let selected = Fixture::new();
        let other = Fixture::new();
        let git = ProjectGit::open(&selected.0).unwrap();
        for root in [&selected.0, &other.0] {
            fs::write(root.join("preview.config"), "[preview]\nmarker = fixture\n").unwrap();
        }
        let read = |root: &Path| {
            let path = root.join("preview.config");
            git.run(
                &["config", "--list", "--file"],
                &[path.as_os_str()],
                &[],
                false,
            )
        };
        assert_eq!(read(&selected.0).unwrap(), b"preview.marker=fixture\n");
        assert!(read(&other.0).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn staged_deletion_can_be_previewed_after_the_path_becomes_a_directory() {
        let fixture = Fixture::new();
        fs::write(fixture.0.join("entry"), "old content\n").unwrap();
        fixture.git(&["add", "entry"]);
        fixture.git(&["commit", "-qm", "fixture"]);
        fixture.git(&["rm", "-q", "entry"]);
        fs::create_dir(fixture.0.join("entry")).unwrap();
        let git = ProjectGit::open(&fixture.0).unwrap();
        let patch = git.diff(Path::new("entry"), DiffSide::Staged).unwrap();
        assert!(String::from_utf8(patch).unwrap().contains("-old content"));
        fs::write(fixture.0.join("entry/child"), "new content\n").unwrap();
        fixture.git(&["add", "entry/child"]);
        assert!(git.diff(Path::new("entry"), DiffSide::Staged).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn missing_unstaged_path_cannot_preview_an_indexed_descendant() {
        let fixture = Fixture::new();
        fs::create_dir(fixture.0.join("entry")).unwrap();
        fs::write(fixture.0.join("entry/child"), "indexed content\n").unwrap();
        fixture.git(&["add", "entry/child"]);
        fixture.git(&["commit", "-qm", "fixture"]);
        fs::remove_file(fixture.0.join("entry/child")).unwrap();
        fs::remove_dir(fixture.0.join("entry")).unwrap();
        let git = ProjectGit::open(&fixture.0).unwrap();
        let patch = git
            .diff(Path::new("entry/child"), DiffSide::Unstaged)
            .unwrap();
        assert!(
            String::from_utf8(patch)
                .unwrap()
                .contains("-indexed content")
        );
        assert!(git.diff(Path::new("entry"), DiffSide::Unstaged).is_err());
    }

    #[test]
    fn classifies_unmerged_status_as_a_conflict() {
        let entries = parse_status(b"UU contested\0AA added-by-both\0M  staged\0").unwrap();
        assert!(entries[0].conflicted && entries[1].conflicted);
        assert!(entries[0].staged.is_none() && entries[0].unstaged.is_none());
        assert_eq!(entries[2].staged, Some(b'M'));
    }

    #[cfg(unix)]
    #[test]
    fn cancels_a_child_waiting_to_produce_output() {
        let cancelled = AtomicBool::new(false);
        let start = Instant::now();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(100));
                cancelled.store(true, Ordering::Relaxed);
            });
            let mut command = Command::new("/bin/sleep");
            command.arg("10");
            let result = bounded_output(command, false, &cancelled);
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Interrupted);
        });
        assert!(start.elapsed() < TIME_LIMIT);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn separates_staged_unstaged_and_untracked_without_writing_the_index() {
        let repo = Fixture::new();
        let tracked = "literal [*].txt";
        fs::write(repo.0.join(tracked), "original\n").unwrap();
        repo.git(&["--literal-pathspecs", "add", "--", tracked]);
        repo.git(&["commit", "-qm", "initial"]);
        fs::write(repo.0.join(tracked), "staged\n").unwrap();
        repo.git(&["--literal-pathspecs", "add", "--", tracked]);
        fs::write(repo.0.join(tracked), "unstaged\n").unwrap();
        fs::write(repo.0.join("new file.txt"), "untracked\n").unwrap();
        let index = fs::read(repo.0.join(".git/index")).unwrap();
        let git = ProjectGit::open(&repo.0).unwrap();

        assert_eq!(
            git.status().unwrap().0,
            [
                GitChange {
                    path: tracked.into(),
                    staged: Some(b'M'),
                    unstaged: Some(b'M'),
                    untracked: false,
                    conflicted: false
                },
                GitChange {
                    path: "new file.txt".into(),
                    staged: None,
                    unstaged: None,
                    untracked: true,
                    conflicted: false
                },
            ]
        );
        let staged =
            String::from_utf8(git.diff(Path::new(tracked), DiffSide::Staged).unwrap()).unwrap();
        let unstaged =
            String::from_utf8(git.diff(Path::new(tracked), DiffSide::Unstaged).unwrap()).unwrap();
        assert!(staged.contains("-original\n+staged"));
        assert!(unstaged.contains("-staged\n+unstaged"));
        assert_eq!(fs::read(repo.0.join(".git/index")).unwrap(), index);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn refuses_patches_larger_than_the_output_limit() {
        let repo = Fixture::new();
        let path = Path::new("large.txt");
        fs::write(repo.0.join(path), "a".repeat(OUTPUT_LIMIT) + "\n").unwrap();
        repo.git(&["add", "large.txt"]);
        let git = ProjectGit::open(&repo.0).unwrap();
        let error = git.diff(path, DiffSide::Staged).unwrap_err();
        assert_eq!(error.to_string(), "Git output exceeds the preview limit");
    }

    #[cfg(unix)]
    #[test]
    fn preserves_non_utf8_and_whitespace_in_git_paths() {
        use std::os::unix::ffi::OsStrExt;

        let changes = parse_status(b"?? foo\n\xff \0 D gone\tfile\0").unwrap();
        assert_eq!(changes[0].path.as_os_str().as_bytes(), b"foo\n\xff ");
        assert_eq!(changes[1].path.as_os_str().as_bytes(), b"gone\tfile");
        assert_eq!(changes[1].unstaged, Some(b'D'));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn rejects_nested_roots_traversal_and_symlinks() {
        let repo = Fixture::new();
        fs::create_dir(repo.0.join("nested")).unwrap();
        assert!(ProjectGit::open(&repo.0.join("nested")).is_err());
        let git = ProjectGit::open(&repo.0).unwrap();
        std::os::unix::fs::symlink("nested", repo.0.join("link")).unwrap();
        for path in ["../file", ".git/config", "link/file", "/etc/passwd"] {
            assert!(
                git.diff(Path::new(path), DiffSide::Unstaged).is_err(),
                "{path}"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn never_starts_a_promisor_transport_for_missing_objects() {
        let repo = Fixture::new();
        fs::write(repo.0.join("file.txt"), "original\n").unwrap();
        repo.git(&["add", "file.txt"]);
        repo.git(&["commit", "-qm", "initial"]);
        let id = Command::new("git")
            .current_dir(&repo.0)
            .args(["rev-parse", "HEAD:file.txt"])
            .output()
            .unwrap();
        assert!(id.status.success());
        let id = String::from_utf8(id.stdout).unwrap();
        let id = id.trim();
        fs::remove_file(repo.0.join(".git/objects").join(&id[..2]).join(&id[2..])).unwrap();
        fs::write(repo.0.join("file.txt"), "changed\n").unwrap();
        repo.git(&["config", "core.repositoryformatversion", "1"]);
        repo.git(&["config", "extensions.partialclone", "fixture"]);
        repo.git(&["config", "remote.fixture.promisor", "true"]);
        repo.git(&["config", "remote.fixture.url", "ext::touch marker"]);
        repo.git(&["config", "protocol.ext.allow", "always"]);

        let git = ProjectGit::open(&repo.0).unwrap();
        assert!(git.diff(Path::new("file.txt"), DiffSide::Unstaged).is_err());
        assert!(!repo.0.join("marker").exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn blocks_a_helper_added_after_discovering_filter_keys() {
        let repo = Fixture::new();
        fs::write(repo.0.join("file.txt"), "initial\n").unwrap();
        repo.git(&["add", "file.txt"]);
        repo.git(&["commit", "-qm", "initial"]);
        let git = ProjectGit::open(&repo.0).unwrap();
        let overrides = git.filter_overrides().unwrap();

        fs::write(repo.0.join(".gitattributes"), "*.txt filter=late\n").unwrap();
        fs::write(repo.0.join("file.txt"), "changed\n").unwrap();
        repo.git(&["config", "filter.late.clean", "touch marker; cat"]);
        repo.git(&["config", "filter.late.required", "true"]);
        let result = git.run(
            &["diff", "--no-ext-diff", "--no-textconv", "--"],
            &[OsStr::new("file.txt")],
            &overrides,
            false,
        );
        assert!(result.is_err());
        assert!(!repo.0.join("marker").exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn disables_repository_configured_filters_and_external_diff_programs() {
        let repo = Fixture::new();
        fs::write(repo.0.join("file.txt"), "initial\n").unwrap();
        repo.git(&["add", "file.txt"]);
        repo.git(&["commit", "-qm", "initial"]);
        fs::write(
            repo.0.join(".gitattributes"),
            "*.txt filter=fixture diff=fixture\n",
        )
        .unwrap();
        fs::write(repo.0.join("file.txt"), "changed\n").unwrap();
        repo.git(&["config", "filter.fixture.clean", "touch marker; cat"]);
        repo.git(&["config", "filter.fixture.required", "true"]);
        repo.git(&["config", "diff.fixture.command", "touch marker"]);
        repo.git(&["config", "diff.fixture.textconv", "touch marker"]);
        let git = ProjectGit::open(&repo.0).unwrap();
        assert!(git.status().unwrap().1);
        let diff = git.diff(Path::new("file.txt"), DiffSide::Unstaged).unwrap();
        assert!(diff.windows(8).any(|part| part == b"+changed"));
        assert!(!repo.0.join("marker").exists());
    }
}
