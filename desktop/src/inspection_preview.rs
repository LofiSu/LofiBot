use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;

use opencode_code_view::{
    CodeDocState, CodeViewer, DefaultKeys, DiffDocState, DiffViewer, KeyMatch, Prepared, PreparedDiffDoc, Prior,
};
use rune::{El, Key, TextEdit, TextStyle, Tx, col, row, text, text_input};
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

fn find_target(chat: &Chat, key: &str) -> Option<Target> {
    let project = chat.selected_project?;
    let file = chat.files.as_ref().and_then(|files| files.preview.as_ref()).map(|(path, _)| Target {
        project, path: path.clone(), side: None, changes_revision: None,
    });
    let change = chat.git.as_ref().and_then(|git| git.preview.as_ref()).map(|preview| Target {
        project, path: preview.path.clone(), side: Some(preview.side), changes_revision: Some(chat.changes_revision),
    });
    [file, change].into_iter().flatten().find(|target| target.key() == key)
}

fn active_preview<'a>(chat: &'a mut Chat, key: &str) -> Option<&'a mut InspectionPreview> {
    find_target(chat, key)?.write(chat.selected_project, chat.changes_revision, &mut chat.files, &mut chat.git)
}

fn find_edit<'a>(chat: &'a mut Chat, key: &str) -> &'a mut TextEdit {
    let preview = find_target(chat, key).and_then(|target| target.write(
        chat.selected_project, chat.changes_revision, &mut chat.files, &mut chat.git,
    ));
    match preview {
        Some(InspectionPreview::Code(doc)) => &mut doc.find_input,
        Some(InspectionPreview::Diff(doc)) => &mut doc.find.input,
        _ => &mut chat.inspection_fallback.code.find_input,
    }
}

fn find_changed(chat: &mut Chat, key: &str, _: &mut Tx) {
    match active_preview(chat, key) {
        Some(InspectionPreview::Code(doc)) => { doc.sync_find_query(); }
        Some(InspectionPreview::Diff(doc)) => { doc.sync_find_query(); }
        _ => {}
    }
}

fn find_step(chat: &mut Chat, key: &str, forward: bool, tx: &mut Tx) {
    match active_preview(chat, key) {
        Some(InspectionPreview::Code(doc)) => doc.step_match(&format!("{key}-scroll"), forward, tx),
        Some(InspectionPreview::Diff(doc)) => doc.step_find(forward, tx),
        _ => {}
    }
}

fn find_close(chat: &mut Chat, key: &str, tx: &mut Tx) {
    match active_preview(chat, key) {
        Some(InspectionPreview::Code(doc)) => doc.set_find_open(false),
        Some(InspectionPreview::Diff(doc)) => doc.set_find_open(false),
        _ => return,
    }
    tx.focus(format!("{key}-keyboard"), true);
}

fn compact_find_bar(palette: &Pal, key: &str, input: &TextEdit, count: usize, index: usize) -> El {
    let edit = key.to_owned();
    let changed = key.to_owned();
    let keyboard = key.to_owned();
    let toolbar = key.to_owned();
    let style = TextStyle::new(12.0, 450.0);
    let field = text_input(input, style).key("inspection-find-input")
        .single_line().spellcheck(false).label("Find in preview")
        .placeholder("Find", palette.faint).color(palette.text)
        .grow(1.0).shrink().min_w(0.0).h(28.0).px(5.0)
        .on_edit(move |chat: &mut Chat| find_edit(chat, &edit))
        .on_input_change(move |chat: &mut Chat, tx| find_changed(chat, &changed, tx))
        .on_input_key(move |chat: &mut Chat, event, tx| {
            let is_find = DefaultKeys.is_find(event, tx);
            if !is_find && !matches!(event.key, Key::Escape | Key::Enter) {
                return false;
            }
            let field = find_edit(chat, &keyboard);
            if field.is_composing() {
                return false;
            }
            if is_find {
                field.set_selection(0, field.text.len());
                return true;
            }
            if event.key == Key::Escape {
                find_close(chat, &keyboard, tx);
            } else {
                find_step(chat, &keyboard, !event.mods.shift, tx);
            }
            true
        });
    let button = |id, label, glyph, direction: Option<bool>| {
        let key = key.to_owned();
        let enabled = direction.is_none() || count > 0;
        row().key(id).role("button").label(label).focusable(enabled).disabled(!enabled)
            .size(24.0, 28.0).center().radius(4.0).hover(palette.hover)
            .child(text(glyph).font(style).color(if enabled { palette.text } else { palette.faint }))
            .on_press_tx(move |chat: &mut Chat, tx| {
                if let Some(forward) = direction {
                    find_step(chat, &key, forward, tx);
                } else {
                    find_close(chat, &key, tx);
                }
            })
    };
    let matches = if count == 0 { "0/0".to_owned() } else { format!("{}/{count}", index + 1) };
    col().key("inspection-find-bar").w_full().min_w(0.0).gap(2.0)
        .on_key(move |chat: &mut Chat, event, tx| {
            if event.key != Key::Escape {
                return false;
            }
            find_close(chat, &toolbar, tx);
            true
        })
        .child(field)
        .child(row().w_full().center_y().gap(4.0)
            .child(text(matches).key("inspection-find-count").font(style).color(palette.faint).grow(1.0))
            .child(button("inspection-find-prev", "Previous match", "↑", Some(false)))
            .child(button("inspection-find-next", "Next match", "↓", Some(true)))
            .child(button("inspection-find-close", "Close find", "×", None)))
}

fn keyboard_scope(chat: &Chat, palette: &Pal, target: Target, content: El) -> El {
    let key = target.key();
    let find = match target.read(chat) {
        Some(InspectionPreview::Code(doc)) if doc.find_open() =>
            Some((&doc.find_input, doc.match_count(), doc.active_match_index())),
        Some(InspectionPreview::Diff(doc)) if doc.find_open() =>
            Some((&doc.find.input, doc.find_count(), doc.find_index())),
        _ => None,
    };
    let bar = find.map(|(input, count, index)| compact_find_bar(palette, &key, input, count, index));
    col().key(format!("{key}-keyboard")).w_full().grow(1.0).min_h(0.0)
        .label("Code preview").focusable(true)
        .on_key(move |chat: &mut Chat, event, tx| {
            if tx.focused() == Some("inspection-find-input") && DefaultKeys.is_find(event, tx) {
                return false;
            }
            if DefaultKeys.is_copy_selection(event, tx)
                && tx.text_selection().is_some_and(|selection| !selection.texts().is_empty())
            {
                return false;
            }
            match target.write(chat.selected_project, chat.changes_revision, &mut chat.files, &mut chat.git) {
                Some(InspectionPreview::Code(doc)) if doc.content().is_text() => {
                    doc.handle_key(&format!("{key}-scroll"), event, tx, &DefaultKeys)
                }
                Some(InspectionPreview::Diff(doc)) => doc.handle_key(event, tx, &DefaultKeys),
                _ => false,
            }
        })
        .children(bar)
        .child(content)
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
    let keyboard = target.clone();
    if matches!(target.read(chat), Some(InspectionPreview::Diff(_))) {
        let content = DiffViewer::new(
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
        return keyboard_scope(chat, palette, keyboard, content);
    }
    let content = CodeViewer::new(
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
    .build(chat, palette);
    keyboard_scope(chat, palette, keyboard, content)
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
    fn find_controls_fit_the_minimum_inspector_width() {
        let mut ui = rune::Runtime::new(
            Chat::default(),
            |_: &Chat, _| col().w_full().padding(14.0).child(compact_find_bar(
                &session_view::palette::pal(true), "fixture", &TextEdit::new("北京"), 2, 0,
            )),
            (224.0, 200.0),
            rune::Env::new(true, 1.0),
        );
        ui.frame(0.0);
        let ([left, top, width, height], _) = ui.presented("inspection-find-bar").unwrap();
        for key in ["inspection-find-input", "inspection-find-count", "inspection-find-prev",
            "inspection-find-next", "inspection-find-close"] {
            let ([x, y, w, h], _) = ui.presented(key).unwrap();
            assert!(w > 0.0 && x >= left && x + w <= left + width, "{key} overflows horizontally");
            assert!(h > 0.0 && y >= top && y + h <= top + height, "{key} overflows vertically");
        }
    }

    #[test]
    fn search_shortcut_types_steps_and_closes_in_the_rune_runtime() {
        use crate::git_browser::{ChangePreview, GitBrowser};
        use rune::{KeyEvent, Mods};

        for diff in [false, true] {
            let path = Path::new("main.rs");
            let mut git = GitBrowser::start(std::env::temp_dir(), Vec::new(), std::sync::Arc::new(|| {}));
            git.preview = Some(ChangePreview {
                path: path.to_owned(), side: ChangeView::Untracked,
                contents: Ok(if diff {
                    PreparedPreview::patch(path, "diff --git a/main.rs b/main.rs\n--- a/main.rs\n+++ b/main.rs\n@@ -1 +1,3 @@\n-old\n+北京\n+上海\n+北京\n".into()).mount(path)
                } else {
                    PreparedPreview::source(path, Preview::Text("北京\n上海\n北京".into())).mount(path)
                }),
            });
            let chat = Chat { selected_project: Some(4), git: Some(git), ..Chat::default() };
            let mut ui = rune::Runtime::new(chat, |chat: &Chat, _| view(
                chat, &session_view::palette::pal(true), 4, Path::new("main.rs"), Some(ChangeView::Untracked),
            ), (224.0, 260.0), rune::Env::new(true, 1.0));
            ui.frame(0.0);
            ui.key(KeyEvent { key: Key::Tab, mods: Mods::default() });
            let find = || KeyEvent { key: Key::Command('f'), mods: Mods { cmd: cfg!(target_os = "macos"), ctrl: !cfg!(target_os = "macos"), ..Mods::default() } };
            ui.key(find());
            ui.frame(0.016);
            assert!(ui.presented("inspection-find-input").is_some());
            ui.key(KeyEvent { key: Key::Text("北京".into()), mods: Mods::default() });
            ui.frame(0.032);
            let target = Target { project: 4, path: path.to_owned(), side: Some(ChangeView::Untracked), changes_revision: Some(ui.state.changes_revision) };
            let read = |chat: &Chat| match target.read(chat) {
                Some(InspectionPreview::Code(doc)) => (doc.match_count(), doc.active_match_index()),
                Some(InspectionPreview::Diff(doc)) => (doc.find_count(), doc.find_index()),
                _ => panic!("missing preview"),
            };
            assert_eq!(read(&ui.state), (2, 0));
            ui.key(KeyEvent { key: Key::Enter, mods: Mods::default() });
            ui.frame(0.048);
            assert_eq!(read(&ui.state), (2, 1));
            ui.key(find());
            ui.key(KeyEvent { key: Key::Text("上海".into()), mods: Mods::default() });
            ui.frame(0.064);
            assert_eq!(read(&ui.state), (1, 0));
            let (x, y) = ui.find("inspection-find-prev").unwrap();
            ui.pointer_down(x, y);
            ui.pointer_up(x, y);
            ui.frame(0.072);
            ui.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
            ui.frame(0.080);
            assert!(match target.read(&ui.state) {
                Some(InspectionPreview::Code(doc)) => !doc.find_open(),
                Some(InspectionPreview::Diff(doc)) => !doc.find_open(),
                _ => false,
            });
            ui.frame(0.5);
        }
    }

    #[test]
    fn search_callbacks_are_scoped_to_the_displayed_change_revision() {
        use crate::git_browser::{ChangePreview, GitBrowser};

        let path = Path::new("main.rs");
        let baseline = Target {
            project: 4, path: path.to_owned(), side: Some(ChangeView::Untracked),
            changes_revision: Some(1),
        };
        let current = Target { changes_revision: Some(2), ..baseline.clone() };
        let mut git = GitBrowser::start(std::env::temp_dir(), Vec::new(), std::sync::Arc::new(|| {}));
        let mut preview = PreparedPreview::source(path, Preview::Text("北京\n上海\n北京".into())).mount(path);
        if let InspectionPreview::Code(doc) = &mut preview {
            doc.set_find_open(true);
        }
        git.preview = Some(ChangePreview {
            path: path.to_owned(), side: ChangeView::Untracked, contents: Ok(preview),
        });
        let mut chat = Chat {
            selected_project: Some(4), changes_revision: 2, git: Some(git), ..Chat::default()
        };

        find_edit(&mut chat, &baseline.key()).text = "上海".into();
        assert!(active_preview(&mut chat, &baseline.key()).is_none());
        find_edit(&mut chat, &current.key()).text = "北京".into();
        let Some(InspectionPreview::Code(doc)) = active_preview(&mut chat, &current.key()) else {
            panic!("expected current code preview");
        };
        assert!(doc.sync_find_query());
        assert_eq!(doc.match_count(), 2);
        assert_eq!(doc.find_query().as_deref(), Some("北京"));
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
