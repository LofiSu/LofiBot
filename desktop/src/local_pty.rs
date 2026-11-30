//! Local PTY byte transport. The host owns terminal rendering and user input.
#![cfg(any(target_os = "linux", target_os = "macos"))]

use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::path::{Path, PathBuf};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}, mpsc};
use std::time::Duration;

use filedescriptor::FileDescriptor;
use portable_pty::{Child, CommandBuilder, PtySize, native_pty_system};
use rustix::process::{Pid, Signal, kill_process_group};

const QUEUE: usize = 16;
const CHUNK: usize = 16 * 1024;
const MAX_INPUT: usize = 64 * 1024;
const IDLE: Duration = Duration::from_millis(16);

pub(crate) enum PtyEvent {
    Output(Vec<u8>),
    Exit(u32),
    Error(String),
}

enum Request {
    Input(Vec<u8>),
    Resize(PtySize),
}

pub(crate) struct LocalPty {
    requests: mpsc::SyncSender<Request>,
    events: mpsc::Receiver<PtyEvent>,
    closing: Arc<AtomicBool>,
    done: mpsc::Receiver<()>,
}

impl LocalPty {
    /// Open only in response to a user opening a local terminal tab.
    pub(crate) fn open(cwd: PathBuf, size: PtySize, wake: impl Fn() + Send + 'static) -> io::Result<Self> {
        let shell = CommandBuilder::new_default_prog().get_shell();
        let mut command = command_at(&cwd, Path::new(&shell))?;
        command.arg("-l");
        for name in ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        command.env("TERM", "xterm-256color");
        Self::start(cwd, size, command, wake)
    }

    pub(crate) fn start(cwd: PathBuf, size: PtySize, command: CommandBuilder, wake: impl Fn() + Send + 'static) -> io::Result<Self> {
        validate_size(size)?;
        if !cwd.is_absolute() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Expected an absolute terminal directory"));
        }
        let (requests, pending) = mpsc::sync_channel(QUEUE);
        let (output, events) = mpsc::sync_channel(QUEUE);
        let (finished, done) = mpsc::channel();
        let closing = Arc::new(AtomicBool::new(false));
        let cancelled = closing.clone();
        std::thread::Builder::new().name("lofibot-local-pty".into()).spawn(move || {
            if !cancelled.load(Ordering::Acquire)
                && let Err(error) = run(&cwd, size, command, &pending, &output, &cancelled, &wake)
            {
                deliver(PtyEvent::Error(error.to_string()), &output, &cancelled, &wake);
            }
            let _ = finished.send(());
            wake();
        })?;
        Ok(Self { requests, events, closing, done })
    }

    pub(crate) fn close(&self) {
        self.closing.store(true, Ordering::Release);
    }

    pub(crate) fn wait_closed(&self, timeout: Duration) -> bool {
        !matches!(self.done.recv_timeout(timeout), Err(mpsc::RecvTimeoutError::Timeout))
    }

    pub(crate) fn try_event(&self) -> Result<PtyEvent, mpsc::TryRecvError> {
        self.events.try_recv()
    }

    pub(crate) fn write(&self, bytes: Vec<u8>) -> io::Result<()> {
        if bytes.len() > MAX_INPUT {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Terminal input exceeds 64 KiB"));
        }
        if bytes.is_empty() {
            return Ok(());
        }
        self.request(Request::Input(bytes))
    }

    pub(crate) fn resize(&self, size: PtySize) -> io::Result<()> {
        validate_size(size)?;
        self.request(Request::Resize(size))
    }

    fn request(&self, request: Request) -> io::Result<()> {
        self.requests.try_send(request).map_err(|error| match error {
            mpsc::TrySendError::Full(_) => io::Error::new(io::ErrorKind::WouldBlock, "Terminal input queue is full"),
            mpsc::TrySendError::Disconnected(_) => io::Error::new(io::ErrorKind::BrokenPipe, "Terminal has closed"),
        })
    }
}

impl Drop for LocalPty {
    fn drop(&mut self) {
        self.close();
    }
}

pub(crate) fn command_at(cwd: &Path, program: &Path) -> io::Result<CommandBuilder> {
    if !program.is_absolute() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Expected an absolute terminal program"));
    }
    // portable-pty falls back to the home directory if its cwd disappears.
    // Enforce the selected path again before executing the user's shell.
    let mut command = CommandBuilder::new("/usr/bin/env");
    command.env_clear();
    command.arg("-C");
    command.arg(cwd);
    command.arg(program);
    Ok(command)
}

fn validate_size(size: PtySize) -> io::Result<()> {
    if size.rows == 0 || size.cols == 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Terminal must have nonzero rows and columns"));
    }
    Ok(())
}

struct MasterDescriptor(RawFd);

impl AsRawFd for MasterDescriptor {
    fn as_raw_fd(&self) -> RawFd {
        self.0
    }
}

struct OwnedChild(Box<dyn Child + Send + Sync>);

impl Drop for OwnedChild {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(Some(_))) {
            return;
        }
        // The spawned child starts a new terminal session in portable-pty.
        if let Some(group) = self.0.process_id().and_then(|id| i32::try_from(id).ok()).and_then(Pid::from_raw) {
            let _ = kill_process_group(group, Signal::HUP);
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn run(
    cwd: &Path,
    size: PtySize,
    mut command: CommandBuilder,
    pending: &mpsc::Receiver<Request>,
    output: &mpsc::SyncSender<PtyEvent>,
    closed: &AtomicBool,
    wake: &impl Fn(),
) -> io::Result<()> {
    if cwd.canonicalize()? != cwd || !cwd.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Expected a canonical terminal directory"));
    }
    command.cwd(cwd);
    let pair = native_pty_system().openpty(size).map_err(io::Error::other)?;
    let raw = pair.master.as_raw_fd().ok_or_else(|| io::Error::other("PTY has no native descriptor"))?;
    let mut pipe = FileDescriptor::dup(&MasterDescriptor(raw)).map_err(io::Error::other)?;
    pipe.set_non_blocking(true).map_err(io::Error::other)?;
    let mut child = OwnedChild(pair.slave.spawn_command(command).map_err(io::Error::other)?);
    drop(pair.slave);
    let mut read = [0; CHUNK];
    let mut input = Vec::new();
    let mut offset = 0;
    let mut exit = None;
    while !closed.load(Ordering::Acquire) {
        let mut progress = false;
        let drained = match pipe.read(&mut read) {
            Ok(0) => true,
            Ok(bytes) => {
                progress = true;
                if !deliver(PtyEvent::Output(read[..bytes].to_vec()), output, closed, wake) {
                    return Ok(());
                }
                false
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => true,
            // Linux reports EIO when the final slave handle closes.
            Err(error) if error.raw_os_error() == Some(rustix::io::Errno::IO.raw_os_error()) => true,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => false,
            Err(error) => return Err(error),
        };
        if drained {
            if let Some(code) = exit {
                deliver(PtyEvent::Exit(code), output, closed, wake);
                return Ok(());
            }
            if let Some(status) = child.0.try_wait()? {
                // Bytes can become ready between the read and the exit notification.
                exit = Some(status.exit_code());
                continue;
            }
        }
        if exit.is_some() {
            continue;
        }
        if offset == input.len() {
            match pending.try_recv() {
                Ok(Request::Input(bytes)) => {
                    input = bytes;
                    offset = 0;
                    wake();
                }
                Ok(Request::Resize(size)) => {
                    pair.master.resize(size).map_err(io::Error::other)?;
                    progress = true;
                    wake();
                }
                Err(mpsc::TryRecvError::Empty) => {}
                Err(mpsc::TryRecvError::Disconnected) => break,
            }
        }
        if offset < input.len() {
            match pipe.write(&input[offset..]) {
                Ok(written) => {
                    offset += written;
                    progress |= written != 0;
                }
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {}
                Err(error) => return Err(error),
            }
        }
        if !progress {
            std::thread::sleep(IDLE);
        }
    }
    Ok(())
}

fn deliver(mut event: PtyEvent, output: &mpsc::SyncSender<PtyEvent>, closed: &AtomicBool, wake: &impl Fn()) -> bool {
    while !closed.load(Ordering::Acquire) {
        match output.try_send(event) {
            Ok(()) => {
                wake();
                return true;
            }
            Err(mpsc::TrySendError::Disconnected(_)) => break,
            Err(mpsc::TrySendError::Full(returned)) => {
                event = returned;
                std::thread::sleep(IDLE);
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_FIXTURE: AtomicUsize = AtomicUsize::new(0);

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let sequence = NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!("lofibot-pty-{}-{stamp}-{sequence}", std::process::id()));
            std::fs::create_dir(&root).unwrap();
            Self(root.canonicalize().unwrap())
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir(&self.0);
        }
    }

    fn fixture(cwd: &Path, program: &str) -> LocalPty {
        LocalPty::start(cwd.to_owned(), PtySize::default(), command_at(cwd, Path::new(program)).unwrap(), || {}).unwrap()
    }

    fn output_and_exit(pty: &LocalPty) -> String {
        let mut bytes = Vec::new();
        loop {
            match pty.events.recv_timeout(Duration::from_secs(3)).unwrap() {
                PtyEvent::Output(chunk) => bytes.extend(chunk),
                PtyEvent::Exit(code) => {
                    assert_eq!(code, 0);
                    return String::from_utf8(bytes).unwrap();
                }
                PtyEvent::Error(error) => panic!("{error}"),
            }
        }
    }

    #[test]
    fn child_has_a_terminal_and_exact_working_directory() {
        let temp = Temp::new();
        assert!(output_and_exit(&fixture(&temp.0, "/usr/bin/tty")).starts_with("/dev/"));
        assert_eq!(output_and_exit(&fixture(&temp.0, "/bin/pwd")).trim_end(), temp.0.to_str().unwrap());
        let mut command = command_at(&temp.0, Path::new("/bin/stty")).unwrap();
        command.arg("size");
        let size = PtySize { rows: 31, cols: 97, ..PtySize::default() };
        let pty = LocalPty::start(temp.0.clone(), size, command, || {}).unwrap();
        assert_eq!(output_and_exit(&pty).trim_end(), "31 97");
    }

    #[test]
    fn bounds_input_accepts_resize_and_drains_output_before_exit() {
        let temp = Temp::new();
        let pty = fixture(&temp.0, "/bin/cat");
        assert_eq!(pty.write(vec![b'a'; MAX_INPUT + 1]).unwrap_err().kind(), io::ErrorKind::InvalidInput);
        pty.resize(PtySize { rows: 30, cols: 90, ..PtySize::default() }).unwrap();
        pty.write(b"terminal fixture\n\x04".to_vec()).unwrap();
        assert_eq!(output_and_exit(&pty).matches("terminal fixture").count(), 2);
    }

    #[test]
    fn missing_project_cannot_fall_back_to_home() {
        let temp = Temp::new();
        let pty = fixture(&temp.0.join("missing"), "/bin/pwd");
        assert!(matches!(pty.events.recv_timeout(Duration::from_secs(3)).unwrap(), PtyEvent::Error(_)));
        assert!(matches!(pty.try_event(), Err(mpsc::TryRecvError::Empty | mpsc::TryRecvError::Disconnected)));
        assert!(LocalPty::open("relative-project".into(), PtySize::default(), || {}).is_err());
    }

    #[test]
    fn closing_a_live_terminal_reaps_its_child_without_more_input() {
        let temp = Temp::new();
        let pty = fixture(&temp.0, "/bin/cat");
        pty.write(b"fixed fixture\n".to_vec()).unwrap();
        assert!(matches!(pty.events.recv_timeout(Duration::from_secs(3)).unwrap(), PtyEvent::Output(_)));
        pty.close();
        assert!(pty.wait_closed(Duration::from_secs(1)), "PTY worker did not reap its shell");
    }
    #[test]
    fn saturated_output_queue_can_close_without_a_reader() {
        let temp = Temp::new();
        let command = command_at(&temp.0, Path::new("/usr/bin/yes")).unwrap();
        let (_send, pending) = mpsc::sync_channel(QUEUE);
        let (output, events) = mpsc::sync_channel(1);
        let (wakes, wake_rx) = mpsc::channel();
        let closed = Arc::new(AtomicBool::new(false));
        let cancelled = closed.clone();
        let (done, done_rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let result = run(&temp.0, PtySize::default(), command, &pending, &output, &cancelled, &|| {
                let _ = wakes.send(());
            });
            done.send(result).unwrap();
        });
        wake_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(wake_rx.recv_timeout(Duration::from_millis(50)), Err(mpsc::RecvTimeoutError::Timeout));
        closed.store(true, Ordering::Release);
        done_rx.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
        worker.join().unwrap();
        assert!(matches!(events.try_recv(), Ok(PtyEvent::Output(bytes)) if bytes.len() <= CHUNK));
    }

}
