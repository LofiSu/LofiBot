//! In-memory implementation of the shared-state wire boundary for native unit
//! tests. It never launches the CLI, writes a profile, or contacts an owner DB.
//! Backend validation and real transport acceptance are tested separately.
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

struct DraftState {
    draft: Option<Value>,
    revision: Option<String>,
    recovery: Vec<Value>,
}
#[derive(Default)]
struct Profile {
    projects: Vec<Value>,
    assignments: Map<String, Value>,
    preferences: Map<String, Value>,
    drafts: HashMap<String, DraftState>,
    sequence: u64,
}
impl Profile {
    fn identity(&mut self, prefix: &str) -> String {
        self.sequence += 1;
        format!("{prefix}_{}", self.sequence)
    }
}
fn invalid() -> io::Error {
    io::Error::other("Unsupported native test backend request")
}

pub(crate) fn request(
    profile: &Path,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> io::Result<Value> {
    static PROFILES: OnceLock<Mutex<HashMap<PathBuf, Profile>>> = OnceLock::new();
    let mut profiles = PROFILES
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| invalid())?;
    let state = profiles.entry(profile.to_path_buf()).or_default();
    let body = body.unwrap_or_else(|| json!({}));
    match (method, path) {
        ("GET", "/api/workspace/projects") => {
            return Ok(json!({"projects":state.projects,"assignments":state.assignments}));
        }
        ("POST", "/api/workspace/projects/register") => {
            let root = PathBuf::from(body["root"].as_str().ok_or_else(invalid)?).canonicalize()?;
            let root = root.to_str().ok_or_else(invalid)?;
            if let Some(project) = state
                .projects
                .iter()
                .find(|project| project["root"] == root)
            {
                return Ok(json!({"project":project}));
            }
            let id = state.identity("project");
            let project = json!({"id":id,"root":root,"status":"ready"});
            state.projects.push(project.clone());
            return Ok(json!({"project":project}));
        }
        ("GET", "/api/workspace/preferences") | ("POST", "/api/workspace/preferences") => {
            if method == "POST" {
                for (key, value) in body.as_object().ok_or_else(invalid)? {
                    state.preferences.insert(key.clone(), value.clone());
                }
            }
            let mut preferences = json!({"version":1,"theme":"system","sidebarCollapsed":false})
                .as_object()
                .unwrap()
                .clone();
            preferences.extend(state.preferences.clone());
            return Ok(Value::Object(preferences));
        }
        _ => {}
    }
    if let Some(rest) = path.strip_prefix("/api/workspace/projects/") {
        let (id, operation) = rest.split_once('/').ok_or_else(invalid)?;
        let project = state
            .projects
            .iter()
            .find(|project| project["id"] == id)
            .cloned()
            .ok_or_else(invalid)?;
        if method != "POST" || operation != "open" {
            return Err(invalid());
        }
        if let Some(conversation) = body["conversationId"].as_str() {
            if state
                .assignments
                .get(conversation)
                .is_some_and(|bound| bound != id)
            {
                return Err(io::Error::other("Conversation belongs to another project"));
            }
            state.assignments.insert(conversation.to_owned(), json!(id));
        }
        return Ok(json!({"project":project}));
    }
    let rest = path
        .strip_prefix("/api/workspace/drafts/")
        .ok_or_else(invalid)?;
    let (conversation, operation) = rest.split_once('/').unwrap_or((rest, ""));
    if conversation.is_empty() {
        return Err(invalid());
    }
    if method == "POST" && operation.is_empty() {
        let revision = state.identity("revision");
        let draft = state
            .drafts
            .entry(conversation.to_owned())
            .or_insert_with(|| DraftState {
                draft: None,
                revision: None,
                recovery: vec![],
            });
        let text = body["text"].as_str().ok_or_else(invalid)?;
        let expected = body["expectedRevision"].as_str();
        if draft.revision.as_deref() != expected {
            let candidate = json!({"id":revision,"revision":revision,"conversationId":conversation,"text":text,"expectedRevision":body["expectedRevision"]});
            draft.recovery.push(candidate.clone());
            return Ok(
                json!({"status":"conflict","current":draft.draft,"currentRevision":draft.revision,"candidate":candidate}),
            );
        }
        let current = json!({"revision":revision,"text":text});
        draft.revision = Some(revision);
        draft.draft = Some(current.clone());
        return Ok(json!({"status":"saved","draft":current}));
    }
    if method == "POST" && operation == "clear" {
        let revision = state.identity("revision");
        let Some(draft) = state.drafts.get_mut(conversation) else {
            return Ok(json!({"cleared":false}));
        };
        let cleared =
            draft.draft.is_some() && draft.revision.as_deref() == body["revision"].as_str();
        if cleared {
            draft.draft = None;
            draft.revision = Some(revision);
        }
        return Ok(json!({"cleared":cleared}));
    }
    if method == "POST" && operation.starts_with("recovery/") && operation.ends_with("/discard") {
        let id = operation
            .strip_prefix("recovery/")
            .unwrap()
            .strip_suffix("/discard")
            .unwrap();
        let mut discarded = false;
        if let Some(draft) = state.drafts.get_mut(conversation) {
            draft.recovery.retain(|item| {
                let keep = item["id"] != id;
                discarded |= !keep;
                keep
            });
        }
        return Ok(json!({"discarded":discarded}));
    }
    if method == "GET" && operation.is_empty() {
        return Ok(match state.drafts.get(conversation) {
            Some(draft) => {
                json!({"draft":draft.draft,"revision":draft.revision,"recovery":draft.recovery})
            }
            None => json!({"draft":null,"revision":null,"recovery":[]}),
        });
    }
    Err(invalid())
}
