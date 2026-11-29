use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;

use opencode_code_view::{
    CodeDocState, CodeViewer, DiffDocState, DiffViewer, Prepared, PreparedDiffDoc, Prior,
};
use rune::El;
use rune_kit::diff::parse;
use session_view::palette::Pal;

use crate::Chat;
use crate::git_browser::ChangeView;
use crate::project_files::Preview;

pub(crate) enum PreparedPreview {
    Code(Box<Prepared>),
    Diff(Box<PreparedDiffDoc>),
    Raw(Preview),
}

impl PreparedPreview {
    pub(crate) fn source(path: &Path, preview: Preview) -> Self {
        match preview {
            Preview::Text(text) if !text.is_empty() => {
                let prior = Prior::initial(&path.to_string_lossy());
                Self::Code(Box::new(Prepared::new(text, None, prior)))
            }
            preview => Self::Raw(preview),
        }
    }

    pub(crate) fn patch(path: &Path, patch: String) -> Self {
        if patch.contains('\r') || patch.lines().any(|line| line.starts_with("old mode ") || line.starts_with("new mode ")) {
            return Self::Raw(Preview::Text(patch));
        }
        let mut files = parse(&patch);
        // Rune's parser shrinks a truncated hunk to the lines it could read.
        // Compare with the original header to keep incomplete patches visible as raw text.
        let mut headers = patch.lines().filter(|line| line.starts_with("@@"));
        if files.len() != 1
            || files[0].binary
            || files[0].hunks.is_empty()
            || files[0].hunks.iter().any(|hunk| {
                hunk.lines.is_empty()
                    || headers.next().and_then(hunk_counts) != Some((hunk.old_count, hunk.new_count))
            })
            || headers.next().is_some()
        {
            return Self::Raw(Preview::Text(patch));
        }
        let mut file = files.remove(0);
        let path = path.to_string_lossy();
        for name in [&mut file.old_path, &mut file.new_path].into_iter().flatten() {
            *name = path.to_string();
        }
        Self::Diff(Box::new(DiffDocState::inline_prepared(file)))
    }

    pub(crate) fn mount(self, path: &Path) -> InspectionPreview {
        match self {
            Self::Code(doc) => {
                let mut state = CodeDocState::loading(path.to_string_lossy());
                state.refresh(*doc);
                InspectionPreview::Code(Box::new(state))
            }
            Self::Diff(doc) => InspectionPreview::Diff(Box::new(doc.into_state())),
            Self::Raw(preview) => InspectionPreview::Raw(preview),
        }
    }
}

fn hunk_counts(header: &str) -> Option<(u32, u32)> {
    let mut fields = header.strip_prefix("@@ ")?.split_ascii_whitespace();
    let count = |field: &str, sign| {
        let range = field.strip_prefix(sign)?;
        match range.split_once(',') {
            Some((_, size)) => size.parse().ok(),
            None => Some(1),
        }
    };
    let old = count(fields.next()?, '-')?;
    let new = count(fields.next()?, '+')?;
    (fields.next()? == "@@").then_some((old, new))
}

pub(crate) enum InspectionPreview {
    Code(Box<CodeDocState>),
    Diff(Box<DiffDocState>),
    Raw(Preview),
}

impl InspectionPreview {
    pub(crate) fn owns_scroll(&self) -> bool {
        matches!(self, Self::Code(_) | Self::Diff(_))
    }
}

/// A retained callback for an abandoned viewer must never edit the new project.
pub(crate) struct ViewerFallback {
    code: CodeDocState,
    diff: DiffDocState,
}

impl Default for ViewerFallback {
    fn default() -> Self {
        Self {
            code: CodeDocState::loading(""),
            diff: DiffDocState::new(Vec::new()),
        }
    }
}

#[derive(Clone)]
struct Target {
    project: u64,
    path: std::path::PathBuf,
    side: Option<ChangeView>,
    changes_revision: Option<u64>,
}

impl Target {
    fn key(&self) -> String {
        let mut hash = DefaultHasher::new();
        (self.project, &self.path, self.side, self.changes_revision).hash(&mut hash);
        format!("project-code-{:016x}", hash.finish())
    }

    fn read<'a>(&self, chat: &'a Chat) -> Option<&'a InspectionPreview> {
        if chat.selected_project != Some(self.project)
            || self.changes_revision.is_some_and(|revision| revision != chat.changes_revision)
        {
            return None;
        }
        if let Some(side) = self.side {
            let preview = chat.git.as_ref()?.preview.as_ref()?;
            if preview.path != self.path || preview.side != side {
                return None;
            }
            return preview.contents.as_ref().ok();
        }
        let (path, result) = chat.files.as_ref()?.preview.as_ref()?;
        (path == &self.path).then(|| result.as_ref().ok()).flatten()
    }

    fn write<'a>(
        &self,
        project: Option<u64>,
        changes_revision: u64,
        files: &'a mut Option<crate::file_browser::FileBrowser>,
        git: &'a mut Option<crate::git_browser::GitBrowser>,
    ) -> Option<&'a mut InspectionPreview> {
        if project != Some(self.project) || self.changes_revision.is_some_and(|revision| revision != changes_revision) {
            return None;
        }
        if let Some(side) = self.side {
            let preview = git.as_mut()?.preview.as_mut()?;
            if preview.path != self.path || preview.side != side {
                return None;
            }
            return preview.contents.as_mut().ok();
        }
        let (path, result) = files.as_mut()?.preview.as_mut()?;
        if path != &self.path {
            return None;
        }
        result.as_mut().ok()
    }
}

pub(crate) fn view(
    chat: &Chat,
    palette: &Pal,
    project: u64,
    path: &Path,
    side: Option<ChangeView>,
) -> El {
    let target = Target { project, path: path.to_owned(), side, changes_revision: side.map(|_| chat.changes_revision) };
    let key = target.key();
    let read = target.clone();
    if matches!(target.read(chat), Some(InspectionPreview::Diff(_))) {
        return DiffViewer::new(
            key,
            move |chat: &Chat| match read.read(chat) {
                Some(InspectionPreview::Diff(doc)) => doc,
                _ => &chat.inspection_fallback.diff,
            },
            move |chat: &mut Chat| {
                match target.write(chat.selected_project, chat.changes_revision, &mut chat.files, &mut chat.git) {
                    Some(InspectionPreview::Diff(doc)) => doc,
                    _ => &mut chat.inspection_fallback.diff,
                }
            },
        )
        .sticky_headers(false)
        .build(chat, palette);
    }
    CodeViewer::new(
        key,
        move |chat: &Chat| match read.read(chat) {
            Some(InspectionPreview::Code(doc)) => doc,
            _ => &chat.inspection_fallback.code,
        },
        move |chat: &mut Chat| {
            match target.write(chat.selected_project, chat.changes_revision, &mut chat.files, &mut chat.git) {
                Some(InspectionPreview::Code(doc)) => doc,
                _ => &mut chat.inspection_fallback.code,
            }
        },
    )
    .build(chat, palette)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_changes_viewer_cannot_read_or_update_the_same_path_in_another_checkout() {
        use crate::git_browser::{ChangePreview, GitBrowser};
        let path = Path::new("same.txt");
        let previous = Target {
            project: 4, path: path.to_owned(), side: Some(ChangeView::Untracked), changes_revision: Some(1),
        };
        let current = Target { changes_revision: Some(2), ..previous.clone() };
        let mut git = GitBrowser::start(std::env::temp_dir(), Vec::new(), std::sync::Arc::new(|| {}));
        git.preview = Some(ChangePreview {
            path: path.to_owned(), side: ChangeView::Untracked,
            contents: Ok(PreparedPreview::source(path, Preview::Text("Worker file".into())).mount(path)),
        });
        let mut chat = Chat {
            selected_project: Some(4), changes_revision: 2, git: Some(git), ..Chat::default()
        };
        assert_ne!(previous.key(), current.key());
        assert!(previous.read(&chat).is_none());
        assert!(current.read(&chat).is_some());
        assert!(previous.write(chat.selected_project, chat.changes_revision, &mut chat.files, &mut chat.git).is_none());
        assert!(current.write(chat.selected_project, chat.changes_revision, &mut chat.files, &mut chat.git).is_some());
    }

    #[test]
    fn prepares_source_lines_and_preserves_whitespace() {
        let path = Path::new("main.rs");
        let source = "fn main() {\n\tprintln!(\"中文\");\n}\n";
        let view = PreparedPreview::source(path, Preview::Text(source.into())).mount(path);
        let InspectionPreview::Code(doc) = view else { panic!("expected code viewer") };
        assert_eq!(doc.text(), source);
        assert_eq!(doc.line(2), Some("\tprintln!(\"中文\");"));
    }

    #[test]
    fn models_unified_hunks_and_retains_non_textual_patches() {
        let text = "diff --git a/main.rs b/main.rs\n--- a/main.rs\n+++ b/main.rs\n@@ -9 +9 @@\n-old\n+new\n";
        let path = Path::new("main.rs ");
        let preview = PreparedPreview::patch(path, text.into()).mount(path);
        let InspectionPreview::Diff(doc) = preview else { panic!("expected diff viewer") };
        assert_eq!(doc.mode(), rune_kit::diff::DiffMode::Unified);
        assert_eq!(doc.files()[0].new_path.as_deref(), Some("main.rs "));
        assert_eq!(doc.files()[0].hunks[0].lines[0].old, Some(9));
        assert_eq!(doc.files()[0].hunks[0].lines[1].new, Some(9));
        assert_eq!(doc.files()[0].hunks[0].lines[1].text, "new");

        for patch in [
            "diff --git a/main.rs b/main.rs\nold mode 100644\nnew mode 100755\n",
            "diff --git a/main.rs b/main.rs\nold mode 100644\nnew mode 100755\n--- a/main.rs\n+++ b/main.rs\n@@ -1 +1 @@\n-old\n+new\n",
            "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
            "diff --git a/main.rs b/main.rs\n--- a/main.rs\n+++ b/main.rs\n@@ -1 +1 @@\n-old\r\n+old\n",
            "diff --cc main.rs\n@@@ -4 -4 +4 @@@\n",
            "diff --git a/main.rs b/main.rs\n--- a/main.rs\n+++ b/main.rs\n@@ -1,2 +1,2 @@\n-old\n+new\n",
        ] {
            assert!(matches!(PreparedPreview::patch(path, patch.into()), PreparedPreview::Raw(Preview::Text(raw)) if raw == patch));
        }
    }
}
