use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const VERSION: u32 = 1;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Project {
    pub(crate) id: u64,
    pub(crate) root: PathBuf,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredCatalog {
    version: u32,
    projects: Vec<Project>,
    conversations: BTreeMap<String, u64>,
}

impl Default for StoredCatalog {
    fn default() -> Self {
        Self {
            version: VERSION,
            projects: Vec::new(),
            conversations: BTreeMap::new(),
        }
    }
}

pub(crate) struct ProjectCatalog {
    path: PathBuf,
    catalog: StoredCatalog,
}

impl ProjectCatalog {
    pub(crate) fn open_default() -> io::Result<Self> {
        Self::open_for_profile(&crate::bridge::agent_home()?)
    }

    fn open_for_profile(profile: &Path) -> io::Result<Self> {
        Self::open(profile.join("desktop").join("projects.json"))
    }

    pub(crate) fn open(path: PathBuf) -> io::Result<Self> {
        let catalog = read_catalog(&path)?;
        Ok(Self { path, catalog })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn projects(&self) -> &[Project] {
        &self.catalog.projects
    }

    pub(crate) fn project_for(&self, conversation: &str) -> Option<&Project> {
        let id = *self.catalog.conversations.get(conversation)?;
        self.projects().iter().find(|project| project.id == id)
    }

    pub(crate) fn add_checkout(&mut self, root: &Path) -> io::Result<Project> {
        let root = fs::canonicalize(root)?;
        let info = std::process::Command::new("git")
            .args(["--no-optional-locks", "-C"])
            .arg(&root)
            .args(["rev-parse", "--show-toplevel"])
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()?;
        let output = info.stdout.strip_suffix(b"\r\n").or_else(|| info.stdout.strip_suffix(b"\n"));
        #[cfg(unix)]
        let reported = output.map(|bytes| {
            use std::os::unix::ffi::OsStrExt;
            Path::new(std::ffi::OsStr::from_bytes(bytes))
        });
        #[cfg(not(unix))]
        let reported = output.and_then(|bytes| std::str::from_utf8(bytes).ok()).map(Path::new);
        if !info.status.success() || reported.and_then(|path| fs::canonicalize(path).ok()).as_ref() != Some(&root) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Select the root folder of a Git checkout."));
        }
        self.add_project(&root)
    }

    pub(crate) fn add_project(&mut self, root: &Path) -> io::Result<Project> {
        let root = fs::canonicalize(root)?;
        if !fs::metadata(&root)?.is_dir() {
            return Err(io::Error::new(io::ErrorKind::NotADirectory, "Select a project directory"));
        }
        self.update(|catalog| {
            if let Some(project) = catalog.projects.iter().find(|project| project.root == root) {
                return Ok(project.clone());
            }
            let id = catalog.projects.iter().map(|project| project.id).max().unwrap_or(0)
                .checked_add(1)
                .ok_or_else(|| io::Error::other("Project IDs are exhausted"))?;
            let project = Project { id, root };
            catalog.projects.push(project.clone());
            Ok(project)
        })
    }

    pub(crate) fn assign_conversation(&mut self, conversation: &str, project_id: u64) -> io::Result<()> {
        if !valid_conversation(conversation) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid conversation ID"));
        }
        self.update(|catalog| {
            if !catalog.projects.iter().any(|project| project.id == project_id) {
                return Err(io::Error::new(io::ErrorKind::NotFound, "Unknown project"));
            }
            if catalog.conversations.get(conversation).is_some_and(|id| *id != project_id) {
                return Err(io::Error::new(io::ErrorKind::AlreadyExists, "Conversation belongs to a different project"));
            }
            catalog.conversations.insert(conversation.to_owned(), project_id);
            Ok(())
        })
    }

    fn update<T>(&mut self, action: impl FnOnce(&mut StoredCatalog) -> io::Result<T>) -> io::Result<T> {
        if let Some(dir) = self.path.parent().filter(|path| !path.as_os_str().is_empty()) {
            fs::create_dir_all(dir)?;
        }
        let lock = OpenOptions::new().create(true).truncate(false).read(true).write(true)
            .open(sidecar_path(&self.path, ".lock"))?;
        // The operating system releases the lock when the handle is dropped or the app exits.
        lock.lock()?;
        let mut catalog = read_catalog(&self.path)?;
        let result = action(&mut catalog)?;
        save_catalog(&self.path, &catalog)?;
        self.catalog = catalog;
        Ok(result)
    }
}

pub(crate) fn valid_conversation(id: &str) -> bool {
    matches!(id.as_bytes().first(), Some(first) if first.is_ascii_alphanumeric())
        && id.len() <= 64
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn read_catalog(path: &Path) -> io::Result<StoredCatalog> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(StoredCatalog::default()),
        Err(error) => return Err(error),
    };
    let catalog: StoredCatalog = serde_json::from_slice(&bytes)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let mut ids = BTreeSet::new();
    let mut roots = BTreeSet::new();
    if catalog.version != VERSION
        || catalog.projects.iter().any(|project| {
            project.id == 0 || !project.root.is_absolute() || !ids.insert(project.id) || !roots.insert(&project.root)
        })
        || catalog.conversations.iter().any(|(conversation, id)| !valid_conversation(conversation) || !ids.contains(id))
    {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "Invalid LofiBot project catalog"));
    }
    Ok(catalog)
}

fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn save_catalog(path: &Path, catalog: &StoredCatalog) -> io::Result<()> {
    let bytes = serde_json::to_vec_pretty(catalog)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    // This path is written only under the lock. A prior process may have left a staged file.
    let staging = sidecar_path(path, ".tmp");
    match fs::remove_file(&staging) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut file = File::create_new(&staging)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(staging, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            static NEXT_ID: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "lofibot-project-{}-{}", std::process::id(), NEXT_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn catalog_path(&self) -> PathBuf {
            self.0.join("projects.json")
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn native_project_picker_rejects_non_git_and_nested_folders() {
        let temp = TestDir::new();
        let checkout = temp.0.join("checkout ");
        let nested = checkout.join("nested");
        fs::create_dir_all(&nested).unwrap();
        let mut catalog = ProjectCatalog::open(temp.catalog_path()).unwrap();
        assert!(catalog.add_checkout(&checkout).is_err());
        assert!(std::process::Command::new("git").args(["init", "-q"]).arg(&checkout).status().unwrap().success());
        assert!(catalog.add_checkout(&nested).is_err());
        assert!(catalog.add_checkout(&checkout).is_ok());
        assert_eq!(catalog.projects().len(), 1);
    }

    #[test]
    fn project_bindings_are_isolated_by_agent_profile() {
        let root = TestDir::new();
        let base = &root.0;
        let mut first = ProjectCatalog::open_for_profile(&base.join("first-profile")).unwrap();
        let id = first.add_project(base).unwrap().id;
        first.assign_conversation("local", id).unwrap();

        let other = ProjectCatalog::open_for_profile(&base.join("other-profile")).unwrap();
        assert!(other.project_for("local").is_none());
        assert!(other.projects().is_empty());
        let first = ProjectCatalog::open_for_profile(&base.join("first-profile")).unwrap();
        assert_eq!(first.project_for("local").unwrap().id, id);
    }

    #[test]
    fn restores_canonical_projects_and_conversation_scope() {
        let temp = TestDir::new();
        let root = temp.0.join("project");
        fs::create_dir(&root).unwrap();
        let mut catalog = ProjectCatalog::open(temp.catalog_path()).unwrap();
        let project = catalog.add_project(&root).unwrap();
        assert_eq!(project, catalog.add_project(&root.join(".")).unwrap());
        catalog.assign_conversation("chat-1", project.id).unwrap();
        let reopened = ProjectCatalog::open(temp.catalog_path()).unwrap();
        assert_eq!(reopened.projects(), [project.clone()]);
        assert_eq!(reopened.project_for("chat-1"), Some(&project));
        assert_eq!(reopened.project_for("legacy"), None);
    }

    #[test]
    fn stale_instances_do_not_lose_updates_or_move_an_assigned_conversation() {
        let temp = TestDir::new();
        let root = temp.0.join("second");
        fs::create_dir(&root).unwrap();
        let mut first = ProjectCatalog::open(temp.catalog_path()).unwrap();
        let mut second = ProjectCatalog::open(temp.catalog_path()).unwrap();
        let first_project = first.add_project(&temp.0).unwrap();
        let second_project = second.add_project(&root).unwrap();
        first.assign_conversation("chat-1", first_project.id).unwrap();
        second.assign_conversation("chat-2", second_project.id).unwrap();
        assert_eq!(
            second.assign_conversation("chat-1", second_project.id).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists,
        );
        let reopened = ProjectCatalog::open(temp.catalog_path()).unwrap();
        assert_eq!(reopened.projects().len(), 2);
        assert_eq!(reopened.project_for("chat-1"), Some(&first_project));
        assert_eq!(reopened.project_for("chat-2"), Some(&second_project));
    }

    #[test]
    fn malformed_data_is_preserved_and_invalid_roots_are_rejected() {
        let temp = TestDir::new();
        let path = temp.catalog_path();
        let mut catalog = ProjectCatalog::open(path.clone()).unwrap();
        let root = temp.0.join("file");
        fs::write(&root, b"file").unwrap();
        assert_eq!(catalog.add_project(&root).unwrap_err().kind(), io::ErrorKind::NotADirectory);
        fs::write(&path, b"{broken").unwrap();
        assert!(matches!(ProjectCatalog::open(path.clone()), Err(error) if error.kind() == io::ErrorKind::InvalidData));
        assert_eq!(catalog.add_project(&temp.0).unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(fs::read(path).unwrap(), b"{broken");
    }
}
