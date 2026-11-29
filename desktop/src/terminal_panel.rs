use std::path::PathBuf;
use std::rc::Rc;

use rune::{El, GridRow, Ime, Key, KeyEvent, TextStyle, Tx, col, el, grid, row, text};
use rune::tok::{Theme, type_};
use terminal::{CellFlags, GhosttyKey, KeyAction, KeyInput, ScrollOp, TerminalSnapshot, TerminalTheme};

use crate::{Chat, local_vt::{LocalTerminal, TerminalGrid, TerminalStatus}};

const WIDTH: f32 = 8.0;
const HEIGHT: f32 = 17.0;
const STYLE: TextStyle = TextStyle::new(13.0, 400.0).mono().lh(HEIGHT);
fn screen_key(id: u64) -> String {
    format!("project-terminal-screen-{id}")
}
const MAX_TABS: usize = 12;
const DEFAULT_HEIGHT: f32 = 218.0;

struct Tab {
    id: u64,
    root: PathBuf,
    terminal: LocalTerminal,
    rows: Vec<(u128, u64, Rc<GridRow>)>,
}

impl Tab {
    fn update_rows(&mut self) {
        let snapshot = self.terminal.snapshot();
        let old: std::collections::HashMap<_, _> = self.rows.drain(..)
            .map(|(id, hash, row)| ((id, hash), row)).collect();
        self.rows = snapshot.screen_rows.iter().map(|row| {
            let rendered = old.get(&(row.id, row.content_hash)).cloned()
                .unwrap_or_else(|| Rc::new(render_row(snapshot, row)));
            (row.id, row.content_hash, rendered)
        }).collect();
    }
}

fn render_row(snapshot: &TerminalSnapshot, row: &terminal::TerminalRow) -> GridRow {
    let mut rendered = GridRow::new(" ".repeat(snapshot.cols.into()), Vec::new(), STYLE).wraps(row.wrapped);
    for span in &row.bg_spans {
        if let Some(color) = span.color {
            rendered = rendered.fill(span.start_col, span.end_col, color.to_rune());
        }
    }
    for (col, cell) in (0..snapshot.cols).zip(&row.cells) {
        let grapheme = cell.grapheme.as_str();
        if grapheme.trim().is_empty() {
            continue;
        }
        let mut style = STYLE;
        if cell.flags.contains(CellFlags::BOLD) {
            style.weight = 700.0;
        }
        if cell.flags.contains(CellFlags::ITALIC) {
            style = style.italic();
        }
        rendered = rendered.cell(col, cell.width.into(), grapheme, style, cell.fg.to_rune());
    }
    rendered
}

#[derive(Default)]
pub(crate) struct Panel {
    tabs: Vec<Tab>,
    closing: Vec<LocalTerminal>,
    next: u64,
    active: Option<u64>,
    open: bool,
    height: Option<f32>,
    viewport: Option<(f32, f32)>,
    focused: bool,
    preedit: String,
    composition_tab: Option<u64>,
    notice: Option<String>,
}

impl Panel {
    pub(crate) fn project_changed(&mut self, root: Option<&std::path::Path>) {
        let next = self.tabs.iter().find(|tab| Some(tab.root.as_path()) == root).map(|tab| tab.id);
        self.activate(next);
    }

    fn activate(&mut self, id: Option<u64>) {
        if self.active != id {
            self.active = id;
            self.focused = false;
        }
        self.notice = None;
        self.preedit.clear();
        if let Some((width, height)) = self.viewport {
            self.resize(width, height);
        }
    }

    fn active(&self) -> Option<&Tab> {
        self.tabs.iter().find(|tab| Some(tab.id) == self.active)
    }

    fn visible_tab(chat: &Chat) -> Option<&Tab> {
        let root = chat.selected_project_root()?;
        chat.terminal.active().filter(|tab| chat.terminal.open && tab.root == root)
    }

    fn active_mut(&mut self) -> Option<&mut Tab> {
        self.tabs.iter_mut().find(|tab| Some(tab.id) == self.active)
    }

    pub(crate) fn toggle(chat: &mut Chat, tx: &mut Tx) {
        chat.terminal.open = !chat.terminal.open;
        if let Some(id) = Self::visible_tab(chat).map(|tab| tab.id) {
            tx.focus(screen_key(id), true);
        } else if !chat.terminal.open {
            tx.focus("composer", true);
        }
    }

    fn create(chat: &mut Chat, tx: &mut Tx) {
        let Some((root, wake)) = chat.selected_project_folder() else { return };
        let panel = &mut chat.terminal;
        if panel.tabs.len() + panel.closing.len() >= MAX_TABS {
            panel.notice = Some("Close a terminal before opening another.".into());
            return;
        }
        match LocalTerminal::open(root.clone(), dimensions(640.0, 170.0), TerminalTheme::default(), wake) {
            Ok(terminal) => {
                panel.next += 1;
                let mut tab = Tab { id: panel.next, root, terminal, rows: Vec::new() };
                tab.update_rows();
                panel.tabs.push(tab);
                panel.activate(Some(panel.next));
                tx.focus(screen_key(panel.next), true);
            }
            Err(error) => panel.notice = Some(format!("Could not open terminal: {error}")),
        }
    }

    fn close(chat: &mut Chat, tx: &mut Tx) {
        let Some(id) = chat.terminal.active else { return };
        if let Some(index) = chat.terminal.tabs.iter().position(|tab| tab.id == id) {
            let tab = chat.terminal.tabs.remove(index);
            tab.terminal.close();
            chat.terminal.closing.push(tab.terminal);
        }
        let root = chat.selected_project_folder().map(|(root, _)| root);
        chat.terminal.project_changed(root.as_deref());
        if chat.terminal.active.is_none() {
            tx.focus("new-project-terminal", true);
        }
    }

    pub(crate) fn shutdown(&mut self) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        for tab in &self.tabs {
            tab.terminal.close();
        }
        for terminal in self.tabs.iter().map(|tab| &tab.terminal).chain(&self.closing) {
            if !terminal.wait_closed(deadline.saturating_duration_since(std::time::Instant::now())) {
                eprintln!("LofiBot shell did not finish before shutdown.");
            }
        }
        self.tabs.clear();
        self.closing.clear();
    }

    pub(crate) fn poll(&mut self) -> bool {
        self.closing.retain(|terminal| !terminal.wait_closed(std::time::Duration::ZERO));
        let mut changed = false;
        for tab in &mut self.tabs {
            if tab.terminal.poll() {
                tab.update_rows();
                changed |= self.open && self.active == Some(tab.id);
            }
        }
        changed
    }

    fn resize(&mut self, width: f32, height: f32) {
        if width < 1.0 || height < 1.0 {
            return;
        }
        self.viewport = Some((width, height));
        let Some(tab) = self.active_mut() else { return };
        if *tab.terminal.status() != TerminalStatus::Running {
            return;
        }
        if let Err(error) = tab.terminal.resize(dimensions(width, height)) {
            self.notice = Some(error.to_string());
        } else {
            tab.update_rows();
        }
    }

    pub(crate) fn ime(chat: &mut Chat, ime: &Ime, tx: &mut Tx) -> bool {
        let Some(id) = Self::visible_tab(chat).map(|tab| tab.id).filter(|id| tx.focused() == Some(screen_key(*id).as_str())) else {
            return false;
        };
        match ime {
            Ime::Preedit(value, ..) => {
                if !value.is_empty() {
                    chat.terminal.composition_tab = Some(id);
                }
                chat.terminal.preedit.clone_from(value);
            }
            Ime::Commit(value) => {
                chat.terminal.preedit.clear();
                if chat.terminal.composition_tab.take().is_none_or(|origin| origin == id) {
                    chat.terminal.paste(value);
                }
            }
            Ime::Disabled => chat.terminal.preedit.clear(),
            _ => {}
        }
        true
    }

    fn paste(&mut self, value: &str) {
        if value.chars().any(char::is_control) {
            self.notice = Some("Terminal paste accepts a single line of text.".into());
            return;
        }
        if let Some(tab) = self.active()
            && let Err(error) = tab.terminal.paste(value)
        {
            self.notice = Some(error.to_string());
        }
    }

    fn key(chat: &mut Chat, id: u64, event: &KeyEvent, tx: &mut Tx) -> bool {
        if !Self::visible_tab(chat).is_some_and(|tab| tab.id == id)
            || tx.focused() != Some(screen_key(id).as_str())
        {
            return false;
        }
        if event.is_command('v') && (!cfg!(target_os = "linux") || event.mods.shift) {
            tx.read_clipboard(move |chat: &mut Chat, value, tx| {
                if Self::visible_tab(chat).is_some_and(|tab| tab.id == id)
                    && tx.focused() == Some(screen_key(id).as_str())
                {
                    chat.terminal.paste(value.text());
                }
            });
            return true;
        }
        if cfg!(target_os = "macos") && matches!(event.key, Key::Command(_)) {
            return false;
        }
        let Some(input) = map_key_event(event) else { return false };
        if let Some(tab) = chat.terminal.active_mut()
            && let Err(error) = tab.terminal.key(&input)
        {
            chat.terminal.notice = Some(error.to_string());
        }
        true
    }
}

fn dimensions(width: f32, height: f32) -> TerminalGrid {
    TerminalGrid {
        cols: ((width / WIDTH).floor() as u16).clamp(1, 500),
        rows: ((height / HEIGHT).floor() as u16).clamp(1, 240),
        cell_width_px: WIDTH as u16,
        cell_height_px: HEIGHT as u16,
    }
}

fn button(id: impl Into<String>, title: impl Into<String>, theme: Theme,
          action: impl Fn(&mut Chat, &mut Tx) + 'static) -> El {
    let title = title.into();
    el().key(id).role("button").label(title.clone()).focusable(true)
        .h(28.0).px(9.0).center().radius(5.0).hover(theme.hover)
        .child(text(title).font(type_::LABEL).color(theme.text))
        .on_press_tx(action)
}

pub(crate) fn toggle(chat: &Chat, theme: Theme) -> Option<El> {
    (!chat.fixture && chat.selected_project.is_some())
        .then(|| button("toggle-project-terminal", "Terminal", theme, Panel::toggle))
}

pub(crate) fn view(chat: &Chat, theme: Theme) -> Option<El> {
    let panel = &chat.terminal;
    if !panel.open {
        return None;
    }
    let root = chat.selected_project_folder().map(|(root, _)| root);
    let mut toolbar = row().w_full().h(30.0).gap(3.0).center_y();
    for tab in panel.tabs.iter().filter(|tab| Some(&tab.root) == root.as_ref()) {
        let id = tab.id;
        let mut control = button(format!("project-terminal-{id}"), format!("Shell {id}"), theme, move |chat, tx| {
            chat.terminal.activate(Some(id));
            tx.focus(screen_key(id), true);
        });
        if Some(id) == panel.active {
            control = control.fill(theme.hover);
        }
        toolbar = toolbar.child(control);
    }
    if root.is_some() {
        toolbar = toolbar.child(button("new-project-terminal", "New shell", theme, Panel::create));
    }
    if Panel::visible_tab(chat).is_some() {
        toolbar = toolbar.child(button("close-project-terminal", "Close shell", theme, Panel::close));
    }
    toolbar = toolbar
        .child(button("resize-terminal-panel", if panel.height.unwrap_or(DEFAULT_HEIGHT) > DEFAULT_HEIGHT { "Smaller" } else { "Larger" }, theme,
            |chat, _| {
                chat.terminal.height = if chat.terminal.height.unwrap_or(DEFAULT_HEIGHT) > DEFAULT_HEIGHT {
                    None
                } else {
                    Some(340.0)
                };
            }))
        .child(button("hide-terminal-panel", "Hide", theme, Panel::toggle));
    let screen = match Panel::visible_tab(chat) {
        Some(tab) => {
            let snapshot = tab.terminal.snapshot();
            let id = tab.id;
            let mut screen = grid(snapshot.cols, WIDTH, HEIGHT, tab.rows.iter().map(|(_, _, row)| row.clone()).collect())
                .key(screen_key(id)).w(snapshot.cols as f32 * WIDTH).h(snapshot.rows as f32 * HEIGHT)
                .label("Terminal output").focusable(true).on_key(move |chat, event, tx| Panel::key(chat, id, event, tx))
                .on_focus_change(move |chat: &mut Chat, focused, _| {
                    if chat.terminal.active == Some(id) {
                        chat.terminal.focused = focused;
                        if !focused {
                            chat.terminal.preedit.clear();
                        }
                    }
                })
                .on_press_tx(move |_: &mut Chat, tx| tx.focus(screen_key(id), false));
            if snapshot.cursor.visible && snapshot.cursor.in_viewport {
                screen = screen.grid_caret(snapshot.cursor.col, snapshot.cursor.row);
            }
            let cursor_x = snapshot.cursor.col as f32 * WIDTH;
            let cursor_y = snapshot.cursor.row as f32 * HEIGHT;
            let focused = panel.focused && *tab.terminal.status() == TerminalStatus::Running;
            el().w_full().grow(1.0).shrink().min_h(0.0).clip_soft(0.0).fill(snapshot.bg.to_rune())
                .key(format!("project-terminal-viewport-{id}")).child(screen)
                .children((snapshot.cursor.visible && snapshot.cursor.in_viewport).then(|| {
                    el().absolute(cursor_x, cursor_y + HEIGHT - 2.0).size(WIDTH, 2.0)
                        .fill(snapshot.cursor_color.to_rune()).inert()
                }))
                .children((focused && !snapshot.cursor.password_input).then(|| {
                    el().absolute(cursor_x, cursor_y).size(WIDTH, HEIGHT).a11y_hidden().ime_cursor()
                }))
                .children((focused && !panel.preedit.is_empty()).then(|| {
                    el().absolute(cursor_x, cursor_y).fill(snapshot.bg.to_rune()).inert()
                        .child(text(panel.preedit.clone()).font(STYLE).color(snapshot.fg.to_rune()))
                }))
                .on_layout(move |chat: &mut Chat, [_, _, width, height]| {
                    if chat.terminal.active == Some(id) {
                        chat.terminal.resize(width, height);
                    }
                })
                .on_wheel(|chat: &mut Chat, wheel, _| {
                    let Some(tab) = chat.terminal.active_mut() else { return false };
                    if wheel.dy == 0.0 || tab.terminal.snapshot().alt_screen {
                        return false;
                    }
                    let lines = (wheel.dy / HEIGHT).abs().round().max(1.0) as isize;
                    let delta = if wheel.dy > 0.0 { -lines } else { lines };
                    tab.terminal.scroll(ScrollOp::Delta(delta));
                    tab.update_rows();
                    true
                })
        }
        None => text(if root.is_some() { "Open a shell in this project." } else { "Open a project to use its terminal." })
            .font(type_::LABEL).color(theme.text_secondary),
    };
    let status = panel.notice.clone().or_else(|| match panel.active()?.terminal.status() {
        TerminalStatus::Running => None,
        TerminalStatus::Exited(code) => Some(format!("Shell exited with code {code}.")),
        TerminalStatus::Failed(error) => Some(error.clone()),
    });
    let resize = el().key("terminal-resize-handle").label("Resize terminal panel")
        .w_full().h(6.0).fill(theme.hover)
        .on_drag(|chat: &mut Chat, drag, _| match drag.phase {
            rune::Phase::Down => drag.data = chat.terminal.height.unwrap_or(DEFAULT_HEIGHT),
            rune::Phase::Move => chat.terminal.height = Some((drag.data - drag.dy).clamp(130.0, 520.0)),
            rune::Phase::Up if drag.cancelled() => chat.terminal.height = Some(drag.data),
            rune::Phase::Up => {}
        });
    Some(col().key("project-terminal-panel").w_full().h(panel.height.unwrap_or(DEFAULT_HEIGHT))
        .shrink().min_h(0.0).padding(8.0).gap(4.0)
        .child(resize).child(toolbar).child(screen)
        .children(status.map(|status| text(status).font(type_::LABEL).color(theme.text_secondary))))
}

// Adapted from OpenCode Rune terminal-surface input mapping. See THIRD_PARTY_NOTICES.md.
fn map_key_event(ev: &KeyEvent) -> Option<KeyInput> {
    let m = ev.mods;
    let (key, text, unshifted) = match &ev.key {
        Key::Enter => (GhosttyKey::Enter, None, Some('\r' as u32)),
        Key::Backspace => (GhosttyKey::Backspace, None, Some(0x7f)),
        Key::Delete => (GhosttyKey::Delete, None, None),
        Key::Tab => (GhosttyKey::Tab, None, Some('\t' as u32)),
        Key::Escape => (GhosttyKey::Escape, None, Some(0x1b)),
        Key::Up => (GhosttyKey::ArrowUp, None, None),
        Key::Down => (GhosttyKey::ArrowDown, None, None),
        Key::Left => (GhosttyKey::ArrowLeft, None, None),
        Key::Right => (GhosttyKey::ArrowRight, None, None),
        Key::Home => (GhosttyKey::Home, None, None),
        Key::End => (GhosttyKey::End, None, None),
        Key::PageUp => (GhosttyKey::PageUp, None, None),
        Key::PageDown => (GhosttyKey::PageDown, None, None),
        Key::Function(n @ 1..=12) => {
            let fk = match n {
                1 => GhosttyKey::F1,
                2 => GhosttyKey::F2,
                3 => GhosttyKey::F3,
                4 => GhosttyKey::F4,
                5 => GhosttyKey::F5,
                6 => GhosttyKey::F6,
                7 => GhosttyKey::F7,
                8 => GhosttyKey::F8,
                9 => GhosttyKey::F9,
                10 => GhosttyKey::F10,
                11 => GhosttyKey::F11,
                _ => GhosttyKey::F12,
            };
            (fk, None, None)
        }
        // Off macOS a Ctrl chord arrives as `Key::Command` (Ctrl is the primary key there); the shell
        // reads it as the control character.
        Key::Command(c) => {
            let (gk, base_cp) = char_to_ghostty_key(*c);
            (gk, None, Some(base_cp))
        }
        Key::Text(s) if !s.is_empty() => {
            let mut chars = s.chars();
            let first = chars.next()?;
            if chars.next().is_none() {
                let (gk, base_cp) = char_to_ghostty_key(first);
                let txt = (!m.ctrl && !m.alt).then(|| s.clone());
                (gk, txt, Some(base_cp))
            } else {
                (GhosttyKey::Unidentified, Some(s.clone()), Some(first as u32))
            }
        }
        _ => return None,
    };

    Some(KeyInput {
        key,
        action: KeyAction::Press,
        shift: m.shift,
        ctrl: m.ctrl,
        alt: m.alt,
        cmd: false,
        text,
        unshifted_codepoint: unshifted,
    })
}

fn char_to_ghostty_key(ch: char) -> (GhosttyKey, u32) {
    let lower = ch.to_ascii_lowercase();
    let gk = match lower {
        'a' => GhosttyKey::A,
        'b' => GhosttyKey::B,
        'c' => GhosttyKey::C,
        'd' => GhosttyKey::D,
        'e' => GhosttyKey::E,
        'f' => GhosttyKey::F,
        'g' => GhosttyKey::G,
        'h' => GhosttyKey::H,
        'i' => GhosttyKey::I,
        'j' => GhosttyKey::J,
        'k' => GhosttyKey::K,
        'l' => GhosttyKey::L,
        'm' => GhosttyKey::M,
        'n' => GhosttyKey::N,
        'o' => GhosttyKey::O,
        'p' => GhosttyKey::P,
        'q' => GhosttyKey::Q,
        'r' => GhosttyKey::R,
        's' => GhosttyKey::S,
        't' => GhosttyKey::T,
        'u' => GhosttyKey::U,
        'v' => GhosttyKey::V,
        'w' => GhosttyKey::W,
        'x' => GhosttyKey::X,
        'y' => GhosttyKey::Y,
        'z' => GhosttyKey::Z,
        '0' | ')' => return (GhosttyKey::Digit0, '0' as u32),
        '1' | '!' => return (GhosttyKey::Digit1, '1' as u32),
        '2' | '@' => return (GhosttyKey::Digit2, '2' as u32),
        '3' | '#' => return (GhosttyKey::Digit3, '3' as u32),
        '4' | '$' => return (GhosttyKey::Digit4, '4' as u32),
        '5' | '%' => return (GhosttyKey::Digit5, '5' as u32),
        '6' | '^' => return (GhosttyKey::Digit6, '6' as u32),
        '7' | '&' => return (GhosttyKey::Digit7, '7' as u32),
        '8' | '*' => return (GhosttyKey::Digit8, '8' as u32),
        '9' | '(' => return (GhosttyKey::Digit9, '9' as u32),
        ' ' => return (GhosttyKey::Space, ' ' as u32),
        '-' | '_' => return (GhosttyKey::Minus, '-' as u32),
        '=' | '+' => return (GhosttyKey::Equal, '=' as u32),
        '[' | '{' => return (GhosttyKey::BracketLeft, '[' as u32),
        ']' | '}' => return (GhosttyKey::BracketRight, ']' as u32),
        '\\' | '|' => return (GhosttyKey::Backslash, '\\' as u32),
        ';' | ':' => return (GhosttyKey::Semicolon, ';' as u32),
        '\'' | '"' => return (GhosttyKey::Quote, '\'' as u32),
        ',' | '<' => return (GhosttyKey::Comma, ',' as u32),
        '.' | '>' => return (GhosttyKey::Period, '.' as u32),
        '/' | '?' => return (GhosttyKey::Slash, '/' as u32),
        '`' | '~' => return (GhosttyKey::Backquote, '`' as u32),
        _ => return (GhosttyKey::Unidentified, ch as u32),
    };
    (gk, lower as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_panel_can_be_opened_resized_and_hidden_in_rune() {
        fn view(chat: &Chat, _: &mut rune::Cx<Chat>) -> El {
            let theme = rune::tok::theme(true);
            col().child(button("toggle", "Terminal", theme, Panel::toggle))
                .children(super::view(chat, theme))
        }

        let mut ui = rune::Runtime::new(Chat::default(), view, (640.0, 480.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        let click = |ui: &mut rune::Runtime<Chat>, id| {
            let (x, y) = ui.find(id).unwrap();
            ui.pointer_down(x, y);
            ui.pointer_up(x, y);
            ui.frame(0.0);
        };
        click(&mut ui, "toggle");
        assert!(ui.find("project-terminal-panel").is_some());
        assert!(ui.find("new-project-terminal").is_none());
        click(&mut ui, "resize-terminal-panel");
        assert_eq!(ui.state.terminal.height, Some(340.0));
        click(&mut ui, "hide-terminal-panel");
        assert!(ui.find("project-terminal-panel").is_none());
    }
    #[test]
    fn rune_tab_selection_resizes_and_sends_keys_only_to_the_focused_pty() {
        use crate::local_pty::{LocalPty, command_at};
        use std::path::Path;
        use std::sync::Arc;
        use std::time::{Duration, Instant};

        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let temp = std::env::temp_dir().join(format!("lofibot-terminal-tabs-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&temp).unwrap();
        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
        }
        let temp = Temp(temp);
        let mut catalog = crate::projects::ProjectCatalog::open(temp.0.join("projects.json")).unwrap();
        let project = catalog.add_project(&temp.0).unwrap();
        let root = project.root.clone();
        let project_id = project.id;
        let mut chat = Chat {
            projects: Some(catalog),
            selected_project: Some(project_id),
            waker: Some(Arc::new(|| {})),
            ..Chat::default()
        };
        let tab = |id| {
            let command = command_at(&root, Path::new("/bin/cat")).unwrap();
            let pty = LocalPty::start(root.clone(), portable_pty::PtySize::default(), command, || {}).unwrap();
            let terminal = LocalTerminal::new(pty, dimensions(80.0, 85.0), TerminalTheme::default(), Arc::new(|| {})).unwrap();
            let mut tab = Tab { id, root: root.clone(), terminal, rows: Vec::new() };
            tab.update_rows();
            tab
        };
        chat.terminal.open = true;
        chat.terminal.active = Some(1);
        chat.terminal.tabs = vec![tab(1), tab(2)];
        let mut ui = rune::Runtime::new(chat, |chat, _| {
            col().size(640.0, 480.0).children(super::view(chat, rune::tok::theme(true)))
        }, (640.0, 480.0), rune::Env::new(true, 1.0));
        ui.frame(0.0);
        ui.frame(0.016);
        let cols = ui.state.terminal.tabs[0].terminal.snapshot().cols;
        assert!(cols > 10, "Expected a viewport-sized grid, got {cols} cols; {:?}", ui.state.terminal.notice);
        assert_eq!(ui.state.terminal.tabs[1].terminal.snapshot().cols, 10);
        let (x, y) = ui.find("project-terminal-2").unwrap();
        ui.pointer_down(x, y);
        ui.pointer_up(x, y);
        ui.frame(0.0);
        assert_eq!(ui.state.terminal.active, Some(2));
        assert_eq!(ui.state.terminal.tabs[1].terminal.snapshot().cols, cols);

        ui.frame(0.016);
        assert!(ui.state.terminal.focused, "Switch did not focus the active shell");
        for letter in "fixture".chars() {
            ui.key(KeyEvent { key: Key::Text(letter.to_string()), mods: rune::Mods::default() });
        }
        ui.key(KeyEvent { key: Key::Enter, mods: rune::Mods::default() });
        ui.frame(0.016);
        let has_fixture = |tab: &Tab| tab.terminal.snapshot().screen_rows.iter().any(|row| row.text.contains("fixture"));
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            ui.state.terminal.poll();
            if has_fixture(&ui.state.terminal.tabs[1]) {
                break;
            }
            assert!(Instant::now() < deadline, "Focused terminal did not receive Rune key events");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!has_fixture(&ui.state.terminal.tabs[0]));
        let mut desktop = rune::Runtime::new(
            ui.state, crate::workspace::view, (1200.0, 720.0), rune::Env::new(true, 1.0),
        );
        desktop.frame(0.0);
        assert!(desktop.find(&screen_key(2)).is_some());
        let click = |desktop: &mut rune::Runtime<Chat>, key: &str| {
            let (x, y) = desktop.find(key).unwrap();
            desktop.pointer_down(x, y);
            desktop.pointer_up(x, y);
            desktop.frame(0.016);
        };
        click(&mut desktop, "files-tab");
        assert!(desktop.state.files.is_some());
        assert!(desktop.find(&screen_key(2)).is_some());
        click(&mut desktop, "changes-tab");
        assert!(desktop.state.git.is_some());
        assert!(desktop.find(&screen_key(2)).is_some());
        click(&mut desktop, "project-all");
        assert!(desktop.state.files.is_none());
        assert!(desktop.state.git.is_none());
        assert_eq!(desktop.state.selected_project, None);
        assert_eq!(desktop.state.terminal.active, None);
        assert!(desktop.find(&screen_key(2)).is_none());
        assert_eq!(desktop.state.terminal.tabs.len(), 2);
        desktop.state.terminal.shutdown();
    }

}
