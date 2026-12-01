//! Native project catalog projection. The backend is the sole binding authority.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Project {
    pub(crate) id: u64,
    pub(crate) root: PathBuf,
}
pub(crate) struct ProjectCatalog {
    profile: PathBuf,
    projects: Vec<Project>,
    identities: BTreeMap<u64, String>,
    conversations: BTreeMap<String, u64>,
}
/// Stable in-memory view identity; never becomes a backend or on-disk identifier.
pub(crate) fn numeric_id(id: &str) -> u64 {
    id.bytes()
        .fold(0xcbf29ce484222325u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
        })
        .max(1)
}
pub(crate) fn backend_id(profile: &Path, id: u64) -> io::Result<String> {
    let snapshot =
        crate::bridge::shared_request_in(profile, "GET", "/api/workspace/projects", None)?;
    let catalog = ProjectCatalog::from_value(PathBuf::new(), snapshot)?;
    catalog
        .identities
        .get(&id)
        .cloned()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Unknown project"))
}
impl ProjectCatalog {
    pub(crate) fn open_default() -> io::Result<Self> {
        Self::open(crate::bridge::agent_home()?)
    }
    // `profile` remains an opaque reopen token for existing callers, never a JSON path.
    pub(crate) fn open(profile: PathBuf) -> io::Result<Self> {
        let snapshot =
            crate::bridge::shared_request_in(&profile, "GET", "/api/workspace/projects", None)?;
        Self::from_value(profile, snapshot)
    }
    fn from_value(profile: PathBuf, snapshot: Value) -> io::Result<Self> {
        let rows = snapshot["projects"]
            .as_array()
            .ok_or_else(|| io::Error::other("Invalid project catalog"))?;
        let mut projects = Vec::new();
        let mut identities = BTreeMap::new();
        let mut roots = BTreeSet::new();
        for row in rows {
            if row["status"] != "ready" {
                continue;
            }
            let api_id = row["id"]
                .as_str()
                .filter(|id| valid_identifier(id))
                .ok_or_else(|| io::Error::other("Invalid project identity"))?;
            let root = PathBuf::from(
                row["root"]
                    .as_str()
                    .ok_or_else(|| io::Error::other("Invalid project root"))?,
            );
            if !root.is_absolute() || !roots.insert(root.clone()) {
                return Err(io::Error::other("Invalid project roots"));
            }
            let id = numeric_id(api_id);
            if identities.insert(id, api_id.to_owned()).is_some() {
                return Err(io::Error::other("Project view identity collision"));
            }
            projects.push(Project { id, root });
        }
        let mut conversations = BTreeMap::new();
        if let Some(assignments) = snapshot["assignments"].as_object() {
            for (conversation, value) in assignments {
                let Some(api_id) = value.as_str() else {
                    return Err(io::Error::other("Invalid project assignment"));
                };
                let id = numeric_id(api_id);
                if !valid_conversation(conversation)
                    || identities.get(&id).map(String::as_str) != Some(api_id)
                {
                    return Err(io::Error::other("Invalid project assignment"));
                }
                conversations.insert(conversation.clone(), id);
            }
        }
        Ok(Self {
            profile,
            projects,
            identities,
            conversations,
        })
    }
    pub(crate) fn path(&self) -> &Path {
        &self.profile
    }
    pub(crate) fn projects(&self) -> &[Project] {
        &self.projects
    }
    pub(crate) fn project_for(&self, conversation: &str) -> Option<&Project> {
        let id = self.conversations.get(conversation)?;
        self.projects.iter().find(|p| &p.id == id)
    }
    pub(crate) fn add_checkout(&mut self, root: &Path) -> io::Result<Project> {
        self.add_project(root)
    }
    pub(crate) fn add_project(&mut self, root: &Path) -> io::Result<Project> {
        let root = root
            .to_str()
            .filter(|_| root.is_absolute())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Select an absolute project root",
                )
            })?;
        let response = crate::bridge::shared_request_in(
            &self.profile,
            "POST",
            "/api/workspace/projects/register",
            Some(json!({"root":root})),
        )?;
        let api_id = response["project"]["id"]
            .as_str()
            .ok_or_else(|| io::Error::other("Invalid project receipt"))?;
        let id = numeric_id(api_id);
        *self = Self::open(self.profile.clone())?;
        self.projects
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or_else(|| io::Error::other("Registered project is unavailable"))
    }
    pub(crate) fn assign_conversation(
        &mut self,
        conversation: &str,
        project_id: u64,
    ) -> io::Result<()> {
        if !valid_conversation(conversation) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid conversation identity",
            ));
        }
        let id = self
            .identities
            .get(&project_id)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Unknown project"))?;
        crate::bridge::shared_request_in(
            &self.profile,
            "POST",
            &format!("/api/workspace/projects/{id}/open"),
            Some(json!({"conversationId":conversation})),
        )?;
        *self = Self::open(self.profile.clone())?;
        Ok(())
    }
}
pub(crate) fn valid_conversation(id: &str) -> bool {
    id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
fn valid_identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn backend_identity_is_stable_and_bindings_survive_project_reordering() {
        let project = json!({"id":"project-a","root":"/tmp/project","status":"ready"});
        let other = json!({"id":"project-b","root":"/tmp/other","status":"ready"});
        let a = ProjectCatalog::from_value(
            PathBuf::new(),
            json!({"projects":[project,other],"assignments":{"Case":"project-a"}}),
        )
        .unwrap();
        let b = ProjectCatalog::from_value(
            PathBuf::new(),
            json!({"projects":[other,project],"assignments":{"Case":"project-a"}}),
        )
        .unwrap();
        assert_eq!(a.project_for("Case"), b.project_for("Case"));
        assert!(a.project_for("case").is_none());
    }
    #[test]
    fn pending_roots_are_not_exposed_and_dangling_bindings_fail_closed() {
        let p = json!({"id":"project-a","status":"pending"});
        assert!(
            ProjectCatalog::from_value(PathBuf::new(), json!({"projects":[p]}))
                .unwrap()
                .projects()
                .is_empty()
        );
        assert!(
            ProjectCatalog::from_value(
                PathBuf::new(),
                json!({"projects":[p],"assignments":{"local":"project-a"}})
            )
            .is_err()
        );
        assert!(
            ProjectCatalog::from_value(
                PathBuf::new(),
                json!({"projects":[{"id":"a","root":"relative","status":"ready"}]})
            )
            .is_err()
        );
    }
}
