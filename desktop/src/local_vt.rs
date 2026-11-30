//! Local PTY byte transport paired with OpenCode's pinned Ghostty terminal core.
//! No WebSocket, process invocation or UI event wiring is performed by the VT core.
#![cfg(any(target_os = "macos", target_os = "linux"))]

use crate::local_pty;

use std::io;
use std::path::PathBuf;
use std::sync::{Arc, mpsc::TryRecvError};

use local_pty::{LocalPty, PtyEvent};
use portable_pty::PtySize;
use terminal::{KeyInput, ScrollOp, TerminalSnapshot, TerminalTheme, VtCore};

const MAX_EVENTS_PER_POLL: usize = 16;
const MAX_AUTO_REPLY_BYTES: usize = 1024 * 1024;
const REPLY_CHUNK: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct TerminalGrid {
    pub(crate) cols: u16,
    pub(crate) rows: u16,
    pub(crate) cell_width_px: u16,
    pub(crate) cell_height_px: u16,
}

impl TerminalGrid {
    fn pty_size(self) -> io::Result<PtySize> {
        if !(1..=500).contains(&self.cols) || !(1..=240).contains(&self.rows)
            || self.cell_width_px == 0 || self.cell_height_px == 0
        {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid terminal grid dimensions"));
        }
        Ok(PtySize {
            cols: self.cols,
            rows: self.rows,
            pixel_width: self.cols.saturating_mul(self.cell_width_px),
            pixel_height: self.rows.saturating_mul(self.cell_height_px),
        })
    }

    fn apply(self, core: &mut VtCore) {
        core.resize(self.cols, self.rows, self.cell_width_px.into(), self.cell_height_px.into());
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TerminalStatus {
    Running,
    Exited(u32),
    Failed(String),
}

pub(crate) struct LocalTerminal {
    pty: Option<LocalPty>,
    core: VtCore,
    snapshot: Arc<TerminalSnapshot>,
    status: TerminalStatus,
    grid: TerminalGrid,
    replies: Vec<u8>,
    wake: Arc<dyn Fn() + Send + Sync>,
}

impl LocalTerminal {
    /// Called by the host after an explicit user action opening a local terminal tab.
    pub(crate) fn open(
        cwd: PathBuf,
        grid: TerminalGrid,
        theme: TerminalTheme,
        wake: Arc<dyn Fn() + Send + Sync>,
    ) -> io::Result<Self> {
        let size = grid.pty_size()?;
        let transport_wake = wake.clone();
        let pty = LocalPty::open(cwd, size, move || transport_wake())?;
        Self::new(pty, grid, theme, wake)
    }

    pub(crate) fn new(
        pty: LocalPty,
        grid: TerminalGrid,
        theme: TerminalTheme,
        wake: Arc<dyn Fn() + Send + Sync>,
    ) -> io::Result<Self> {
        grid.pty_size()?;
        let mut core = VtCore::new(grid.cols, grid.rows, 2_000, theme).map_err(io::Error::other)?;
        grid.apply(&mut core);
        let snapshot = core.snapshot();
        Ok(Self {
            pty: Some(pty), core, snapshot, status: TerminalStatus::Running,
            grid, replies: Vec::new(), wake,
        })
    }

    pub(crate) fn close(&self) {
        if let Some(pty) = &self.pty {
            pty.close();
        }
    }

    pub(crate) fn wait_closed(&self, timeout: std::time::Duration) -> bool {
        self.pty.as_ref().is_none_or(|pty| pty.wait_closed(timeout))
    }

    pub(crate) fn snapshot(&self) -> &TerminalSnapshot {
        &self.snapshot
    }

    pub(crate) fn status(&self) -> &TerminalStatus {
        &self.status
    }

    pub(crate) fn resize(&mut self, grid: TerminalGrid) -> io::Result<()> {
        if grid != self.grid {
            self.transport()?.resize(grid.pty_size()?)?;
            grid.apply(&mut self.core);
            self.grid = grid;
            self.snapshot = self.core.snapshot();
        }
        Ok(())
    }

    pub(crate) fn scroll(&mut self, operation: ScrollOp) {
        self.core.scroll(operation);
        self.snapshot = self.core.snapshot();
    }

    pub(crate) fn key(&mut self, input: &KeyInput) -> io::Result<()> {
        let bytes = self.core.encode_key(input);
        self.transport()?.write(bytes)
    }

    /// The host owns any paste confirmation. This method only encodes the text.
    pub(crate) fn paste(&self, text: &str) -> io::Result<()> {
        self.transport()?.write(self.core.encode_paste(text))
    }

    fn transport(&self) -> io::Result<&LocalPty> {
        self.pty.as_ref().ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "Terminal has closed"))
    }

    /// Applies a bounded batch of PTY output and publishes a snapshot for the next frame.
    pub(crate) fn poll(&mut self) -> bool {
        let mut changed = false;
        for processed in 0..MAX_EVENTS_PER_POLL {
            let Some(pty) = &self.pty else { break };
            match pty.try_event() {
                Ok(PtyEvent::Output(bytes)) => {
                    self.core.feed(&bytes);
                    self.replies.extend(self.core.take_pty_writes());
                    let _ = self.core.take_events();
                    changed = true;
                    if self.replies.len() > MAX_AUTO_REPLY_BYTES {
                        self.finish(TerminalStatus::Failed("Terminal reply backlog exceeded 1 MiB.".into()));
                        break;
                    }
                    if processed + 1 == MAX_EVENTS_PER_POLL {
                        (self.wake)();
                    }
                }
                Ok(PtyEvent::Exit(code)) => {
                    self.finish(TerminalStatus::Exited(code));
                    changed = true;
                    break;
                }
                Ok(PtyEvent::Error(error)) => {
                    self.finish(TerminalStatus::Failed(error));
                    changed = true;
                    break;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    self.finish(TerminalStatus::Failed("Terminal transport disconnected.".into()));
                    changed = true;
                    break;
                }
            }
        }
        if let Err(error) = self.flush_replies() {
            self.finish(TerminalStatus::Failed(error.to_string()));
            changed = true;
        }
        if changed {
            self.snapshot = self.core.snapshot();
        }
        changed
    }

    fn flush_replies(&mut self) -> io::Result<()> {
        let Some(pty) = &self.pty else { return Ok(()) };
        while !self.replies.is_empty() {
            let amount = self.replies.len().min(REPLY_CHUNK);
            match pty.write(self.replies[..amount].to_vec()) {
                Ok(()) => {
                    self.replies.drain(..amount);
                }
                // The PTY worker wakes this host when it consumes queued input.
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::BrokenPipe) => break,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn finish(&mut self, status: TerminalStatus) {
        self.pty.take();
        self.replies.clear();
        self.status = status;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir()
                .join(format!("lofibot-local-vt-{}-{stamp}-{sequence}", std::process::id()));
            std::fs::create_dir(&dir).unwrap();
            Self(dir.canonicalize().unwrap())
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir(&self.0);
        }
    }

    fn poll_until_exit(terminal: &mut LocalTerminal) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while terminal.status() == &TerminalStatus::Running && Instant::now() < deadline {
            terminal.poll();
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(terminal.status(), &TerminalStatus::Exited(0));
    }

    #[test]
    fn pinned_terminal_links_and_decodes_local_pty_ansi_bytes() {
        let fixture = Temp::new();
        let dir = fixture.0.clone();
        let mut command = local_pty::command_at(&dir, Path::new("/usr/bin/printf")).unwrap();
        command.arg("\\033[31mHello\\033[0m from PTY\\n");
        let grid = TerminalGrid { rows: 6, cols: 40, cell_width_px: 8, cell_height_px: 16 };
        let pty = LocalPty::start(dir, grid.pty_size().unwrap(), command, || {}).unwrap();
        let theme = TerminalTheme::default();
        let foreground = theme.fg;
        let mut terminal = LocalTerminal::new(pty, grid, theme, Arc::new(|| {})).unwrap();

        poll_until_exit(&mut terminal);
        assert_eq!((terminal.snapshot().cols, terminal.snapshot().rows), (40, 6));
        let row = terminal.snapshot().screen_rows.iter().find(|row| row.trimmed_text() == "Hello from PTY").unwrap();
        assert_ne!(row.cells[0].fg, foreground);
        assert_eq!(row.cells[6].fg, foreground);
    }
    #[test]
    fn transports_encoded_input_and_resizes_the_snapshot() {
        use terminal::GhosttyKey;

        let fixture = Temp::new();
        let dir = fixture.0.clone();
        let command = local_pty::command_at(&dir, Path::new("/bin/cat")).unwrap();
        let grid = TerminalGrid { rows: 6, cols: 40, cell_width_px: 8, cell_height_px: 16 };
        let pty = LocalPty::start(dir, grid.pty_size().unwrap(), command, || {}).unwrap();
        let mut terminal = LocalTerminal::new(pty, grid, TerminalTheme::default(), Arc::new(|| {})).unwrap();
        terminal.resize(TerminalGrid { rows: 8, cols: 45, ..grid }).unwrap();
        terminal.paste("fixed input").unwrap();
        terminal.key(&KeyInput::press(GhosttyKey::Enter)).unwrap();
        terminal.transport().unwrap().write(vec![4]).unwrap();
        poll_until_exit(&mut terminal);

        assert_eq!((terminal.snapshot().cols, terminal.snapshot().rows), (45, 8));
        assert_eq!(terminal.snapshot().screen_rows.iter()
            .filter(|row| row.trimmed_text() == "fixed input").count(), 2);
        assert!(LocalTerminal::open("relative-project".into(), grid, TerminalTheme::default(), Arc::new(|| {})).is_err());
    }

}
