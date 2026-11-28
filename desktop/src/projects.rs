use std::{fs, io, path::{Path, PathBuf}, process::Command};

pub(crate) struct ProjectWorktree {
    pub(crate) path: PathBuf,
    pub(crate) label: String,
}

pub(crate) struct FolderEntry {
    pub(crate) name: String,
    pub(crate) path: PathBuf,
    pub(crate) directory: bool,
    pub(crate) regular_file: bool,
}

pub(crate) fn read_folder(root: &Path, folder: &Path) -> io::Result<Vec<FolderEntry>> {
    let root = root.canonicalize()?;
    let folder = folder.canonicalize()?;
    if !folder.starts_with(root) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Folder is outside the worktree"));
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        if entry.file_name() == ".git" {
            continue;
        }
        let kind = entry.file_type()?;
        entries.push(FolderEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry.path(),
            directory: kind.is_dir(),
            regular_file: kind.is_file(),
        });
    }
    entries.sort_by(|a, b| b.directory.cmp(&a.directory).then_with(|| a.name.cmp(&b.name)));
    Ok(entries)
}

pub(crate) fn read_preview(root: &Path, path: &Path) -> io::Result<String> {
    use std::io::Read;
    const LIMIT: u64 = 256 * 1024;
    let path = path.canonicalize()?;
    if !path.starts_with(root.canonicalize()?) || !path.is_file() {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "File is outside the worktree or cannot be previewed"));
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT || bytes.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "Preview supports text files up to 256 KiB"));
    }
    String::from_utf8(bytes).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Preview requires UTF-8 text"))
}

pub(crate) fn load_worktrees() -> Vec<ProjectWorktree> {
    let root = std::env::var_os("LOFIBOT_WORKSPACE")
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok());
    let Some(root) = root else {
        return Vec::new();
    };
    let Ok(output) = Command::new("git")
        .current_dir(root)
        .args(["worktree", "list", "--porcelain", "-z"])
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let result = String::from_utf8_lossy(&output.stdout);
    parse_worktrees(&result).into_iter().filter(|worktree| worktree.path.is_dir()).collect()
}

fn parse_worktrees(data: &str) -> Vec<ProjectWorktree> {
    let mut worktrees = Vec::<ProjectWorktree>::new();
    for field in data.split('\0') {
        if let Some(path) = field.strip_prefix("worktree ") {
            let path = PathBuf::from(path);
            let label = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.display().to_string());
            worktrees.push(ProjectWorktree { path, label });
        } else if let Some(branch) = field.strip_prefix("branch refs/heads/")
            && let Some(worktree) = worktrees.last_mut()
        {
            worktree.label = branch.to_owned();
        }
    }
    worktrees
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_names_preserve_spaces_and_detached_paths() {
        let input = "worktree /tmp/first project\0HEAD eee\0branch refs/heads/main\0\0worktree /tmp/second project\0HEAD fff\0detached\0\0";
        let worktrees = parse_worktrees(input);
        assert_eq!(worktrees.len(), 2);
        assert_eq!(worktrees[0].path, PathBuf::from("/tmp/first project"));
        assert_eq!(worktrees[0].label, "main");
        assert_eq!(worktrees[1].label, "second project");
    }
}
