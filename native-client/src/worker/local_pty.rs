//! Local PTY byte transport. The host owns terminal rendering and user input.
#![cfg(any(target_os = "linux", target_os = "macos"))]

use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::Duration;

use filedescriptor::FileDescriptor;
use portable_pty::{Child, CommandBuilder, PtySize, native_pty_system};
use rustix::process::{Pid, Signal};
#[cfg(target_os = "macos")]
use rustix::process::{kill_process, kill_process_group};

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
    pub(crate) fn open(
        cwd: PathBuf,
        size: PtySize,
        wake: impl Fn() + Send + 'static,
    ) -> io::Result<Self> {
        let shell = CommandBuilder::new_default_prog().get_shell();
        let mut command = command_at(&cwd, Path::new(&shell))?;
        command.arg("-l");
        for name in [
            "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE",
        ] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        command.env("TERM", "xterm-256color");
        Self::start(cwd, size, command, wake)
    }

    pub(crate) fn start(
        cwd: PathBuf,
        size: PtySize,
        command: CommandBuilder,
        wake: impl Fn() + Send + 'static,
    ) -> io::Result<Self> {
        validate_size(size)?;
        #[cfg(target_os = "linux")]
        {
            // Fail before creating a shell if the kernel/sandbox cannot provide
            // stable signal handles or the process identity checks we require.
            let handle = rustix::process::pidfd_open(
                rustix::process::getpid(),
                rustix::process::PidfdFlags::empty(),
            )?;
            rustix::process::pidfd_send_signal(&handle, Signal::CONT)?;
            TerminalSession::identity(rustix::process::getpid())?;
        }
        if !cwd.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Expected an absolute terminal directory",
            ));
        }
        let (requests, pending) = mpsc::sync_channel(QUEUE);
        let (output, events) = mpsc::sync_channel(QUEUE);
        let (finished, done) = mpsc::channel();
        let closing = Arc::new(AtomicBool::new(false));
        let cancelled = closing.clone();
        std::thread::Builder::new()
            .name("lofibot-local-pty".into())
            .spawn(move || {
                if !cancelled.load(Ordering::Acquire)
                    && let Err(error) =
                        run(&cwd, size, command, &pending, &output, &cancelled, &wake)
                {
                    deliver(
                        PtyEvent::Error(error.to_string()),
                        &output,
                        &cancelled,
                        &wake,
                    );
                }
                let _ = finished.send(());
                wake();
            })?;
        Ok(Self {
            requests,
            events,
            closing,
            done,
        })
    }

    pub(crate) fn close(&self) {
        self.closing.store(true, Ordering::Release);
    }

    pub(crate) fn wait_closed(&self, timeout: Duration) -> bool {
        !matches!(
            self.done.recv_timeout(timeout),
            Err(mpsc::RecvTimeoutError::Timeout)
        )
    }

    pub(crate) fn try_event(&self) -> Result<PtyEvent, mpsc::TryRecvError> {
        self.events.try_recv()
    }

    pub(crate) fn write(&self, bytes: Vec<u8>) -> io::Result<()> {
        if bytes.len() > MAX_INPUT {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Terminal input exceeds 64 KiB",
            ));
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
        self.requests
            .try_send(request)
            .map_err(|error| match error {
                mpsc::TrySendError::Full(_) => {
                    io::Error::new(io::ErrorKind::WouldBlock, "Terminal input queue is full")
                }
                mpsc::TrySendError::Disconnected(_) => {
                    io::Error::new(io::ErrorKind::BrokenPipe, "Terminal has closed")
                }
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
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected an absolute terminal program",
        ));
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
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Terminal must have nonzero rows and columns",
        ));
    }
    Ok(())
}

struct MasterDescriptor(RawFd);

impl AsRawFd for MasterDescriptor {
    fn as_raw_fd(&self) -> RawFd {
        self.0
    }
}

struct OwnedChild {
    child: Box<dyn Child + Send + Sync>,
    #[cfg(target_os = "linux")]
    session: Option<TerminalSession>,
    #[cfg(target_os = "linux")]
    handle: Option<rustix::fd::OwnedFd>,
}
#[cfg(any(target_os = "linux", test))]
fn peek_exit(pid: Pid) -> io::Result<Option<portable_pty::ExitStatus>> {
    use rustix::process::{WaitId, WaitIdOptions, waitid};
    let result = waitid(
        WaitId::Pid(pid),
        WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT,
    )?;
    Ok(result.map(|status| match status.exit_status() {
        Some(code) => portable_pty::ExitStatus::with_exit_code(code as u32),
        None => portable_pty::ExitStatus::with_signal(
            &status.terminating_signal().unwrap_or(0).to_string(),
        ),
    }))
}

impl OwnedChild {
    fn try_wait(&mut self) -> io::Result<Option<portable_pty::ExitStatus>> {
        #[cfg(target_os = "linux")]
        {
            let pid = self
                .child
                .process_id()
                .and_then(|id| i32::try_from(id).ok())
                .and_then(Pid::from_raw)
                .ok_or_else(|| io::Error::other("Missing terminal child identity"))?;
            // Keep the zombie leader waitable until all session members are
            // cleaned. Its reserved PID/start-time anchors every SID check.
            peek_exit(pid)
        }
        #[cfg(target_os = "macos")]
        {
            self.child.try_wait()
        }
    }

    fn new(child: Box<dyn Child + Send + Sync>) -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        let pid = child
            .process_id()
            .and_then(|id| i32::try_from(id).ok())
            .and_then(Pid::from_raw);
        #[cfg(target_os = "linux")]
        let handle = pid.and_then(|pid| {
            rustix::process::pidfd_open(pid, rustix::process::PidfdFlags::empty()).ok()
        });
        #[cfg(target_os = "linux")]
        let session = pid.and_then(TerminalSession::capture);
        let owned = Self {
            child,
            #[cfg(target_os = "linux")]
            session,
            #[cfg(target_os = "linux")]
            handle,
        };
        #[cfg(target_os = "linux")]
        if owned.handle.is_none() || owned.session.is_none() {
            // Drop still closes the PTY and safely signals any acquired handle.
            return Err(io::Error::other(
                "Terminal process isolation is unavailable",
            ));
        }
        Ok(owned)
    }
}

#[cfg(target_os = "linux")]
struct TerminalSession {
    leader: Pid,
    started: u64,
}
#[cfg(target_os = "linux")]
impl TerminalSession {
    fn identity(pid: Pid) -> io::Result<(i32, u64)> {
        let stat = std::fs::read_to_string(format!("/proc/{}/stat", pid.as_raw_nonzero()))?;
        let tail = stat
            .rsplit_once(") ")
            .ok_or_else(|| io::Error::other("Invalid process identity"))?
            .1;
        let fields: Vec<_> = tail.split_whitespace().collect();
        let session = fields.get(3).and_then(|field| field.parse().ok());
        let started = fields.get(19).and_then(|field| field.parse().ok());
        session
            .zip(started)
            .ok_or_else(|| io::Error::other("Invalid process identity"))
    }
    fn capture(leader: Pid) -> Option<Self> {
        if rustix::process::getsid(Some(leader)).ok()? != leader {
            return None;
        }
        let (session, started) = Self::identity(leader).ok()?;
        (session == leader.as_raw_nonzero().get()).then_some(Self { leader, started })
    }
    fn original_session(&self) -> bool {
        match Self::identity(self.leader) {
            Ok((session, started)) => {
                session == self.leader.as_raw_nonzero().get() && started == self.started
            }
            // No discovery without the original unreaped leader identity.
            // A missing/replaced leader never authorizes a numeric SID match.
            Err(_) => false,
        }
    }
    fn signal_pid(&self, pid: Pid, signal: Signal) -> bool {
        // Bind delivery before checking authority; PID recycling cannot redirect
        // the signal to a later process. Never use a numeric-signal fallback.
        let Ok(handle) = rustix::process::pidfd_open(pid, rustix::process::PidfdFlags::empty())
        else {
            return false;
        };
        // /proc reports SID 0 for some system processes. Do not pass those to
        // rustix::getsid, whose positive-Pid wrapper cannot represent zero.
        self.original_session()
            && Self::identity(pid)
                .ok()
                .is_some_and(|(session, _)| session == self.leader.as_raw_nonzero().get())
            && rustix::process::pidfd_send_signal(&handle, signal).is_ok()
    }
    fn signal(&self, signal: Signal) -> usize {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return 0;
        };
        let deadline = std::time::Instant::now() + Duration::from_millis(100);
        let mut signalled = 0;
        for entry in entries.take(16_384).flatten() {
            if std::time::Instant::now() >= deadline {
                break;
            }
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse().ok())
                .and_then(Pid::from_raw)
            else {
                continue;
            };
            // Never infer authority from ancestry or a shared job PGID. Recheck
            // the original session identity and kernel SID before EVERY signal.
            if self.signal_pid(pid, signal) {
                signalled += 1;
            }
        }
        signalled
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        let exited = matches!(self.try_wait(), Ok(Some(_)));
        #[cfg(target_os = "linux")]
        let notified = self
            .session
            .as_ref()
            .map_or(0, |session| session.signal(Signal::HUP));
        #[cfg(target_os = "macos")]
        let notified = if !exited {
            self.child
                .process_id()
                .and_then(|id| i32::try_from(id).ok())
                .and_then(Pid::from_raw)
                .map_or(0, |group| {
                    usize::from(kill_process_group(group, Signal::HUP).is_ok())
                })
        } else {
            0
        };
        if notified > 0 {
            // Let shells forward HUP/reap their jobs before escalation. Linux
            // also signals every job in this PTY's SID, including orphaned jobs
            // and separate job-control groups which dash need not forward to.
            std::thread::sleep(Duration::from_millis(150));
        }
        #[cfg(target_os = "linux")]
        if let Some(session) = &self.session {
            if session.signal(Signal::TERM) > 0 {
                std::thread::sleep(Duration::from_millis(50));
            }
            session.signal(Signal::KILL);
        }
        #[cfg(target_os = "linux")]
        if let Some(handle) = &self.handle {
            // Direct-child authority is bound at spawn, independent of discovery.
            let _ = rustix::process::pidfd_send_signal(handle, Signal::KILL);
        }
        #[cfg(target_os = "macos")]
        if !exited {
            // Do not call portable-pty's kill here: it has an additional hidden
            // HUP grace. Our own stages stay below the broker's one-second drain.
            if let Some(pid) = self
                .child
                .process_id()
                .and_then(|id| i32::try_from(id).ok())
                .and_then(Pid::from_raw)
            {
                let _ = kill_process(pid, Signal::KILL);
            }
        }
        #[cfg(target_os = "linux")]
        {
            // Never block on a live/uninterruptible child if permission changes
            // prevent termination. Successful NOWAIT is the only path to reap.
            let deadline = std::time::Instant::now() + Duration::from_millis(100);
            loop {
                if matches!(self.try_wait(), Ok(Some(_))) {
                    let _ = self.child.wait();
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        #[cfg(target_os = "macos")]
        let _ = self.child.wait();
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
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected a canonical terminal directory",
        ));
    }
    command.cwd(cwd);
    let pair = native_pty_system()
        .openpty(size)
        .map_err(io::Error::other)?;
    let raw = pair
        .master
        .as_raw_fd()
        .ok_or_else(|| io::Error::other("PTY has no native descriptor"))?;
    let mut pipe = FileDescriptor::dup(&MasterDescriptor(raw)).map_err(io::Error::other)?;
    pipe.set_non_blocking(true).map_err(io::Error::other)?;
    let mut child = OwnedChild::new(
        pair.slave
            .spawn_command(command)
            .map_err(io::Error::other)?,
    )?;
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
                if !deliver(
                    PtyEvent::Output(read[..bytes].to_vec()),
                    output,
                    closed,
                    wake,
                ) {
                    return Ok(());
                }
                false
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => true,
            // Linux reports EIO when the final slave handle closes.
            Err(error) if error.raw_os_error() == Some(rustix::io::Errno::IO.raw_os_error()) => {
                true
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => false,
            Err(error) => return Err(error),
        };
        if drained {
            if let Some(code) = exit {
                deliver(PtyEvent::Exit(code), output, closed, wake);
                return Ok(());
            }
            if let Some(status) = child.try_wait()? {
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
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(error) => return Err(error),
            }
        }
        if !progress {
            std::thread::sleep(IDLE);
        }
    }
    Ok(())
}

fn deliver(
    mut event: PtyEvent,
    output: &mpsc::SyncSender<PtyEvent>,
    closed: &AtomicBool,
    wake: &impl Fn(),
) -> bool {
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
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let sequence = NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "lofibot-pty-{}-{stamp}-{sequence}",
                std::process::id()
            ));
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
        LocalPty::start(
            cwd.to_owned(),
            PtySize::default(),
            command_at(cwd, Path::new(program)).unwrap(),
            || {},
        )
        .unwrap()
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
        assert_eq!(
            output_and_exit(&fixture(&temp.0, "/bin/pwd")).trim_end(),
            temp.0.to_str().unwrap()
        );
        let mut command = command_at(&temp.0, Path::new("/bin/stty")).unwrap();
        command.arg("size");
        let size = PtySize {
            rows: 31,
            cols: 97,
            ..PtySize::default()
        };
        let pty = LocalPty::start(temp.0.clone(), size, command, || {}).unwrap();
        assert_eq!(output_and_exit(&pty).trim_end(), "31 97");
    }

    #[test]
    fn bounds_input_accepts_resize_and_drains_output_before_exit() {
        let temp = Temp::new();
        let pty = fixture(&temp.0, "/bin/cat");
        assert_eq!(
            pty.write(vec![b'a'; MAX_INPUT + 1]).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        pty.resize(PtySize {
            rows: 30,
            cols: 90,
            ..PtySize::default()
        })
        .unwrap();
        pty.write(b"terminal fixture\n\x04".to_vec()).unwrap();
        assert_eq!(output_and_exit(&pty).matches("terminal fixture").count(), 2);
    }

    #[test]
    fn missing_project_cannot_fall_back_to_home() {
        let temp = Temp::new();
        let pty = fixture(&temp.0.join("missing"), "/bin/pwd");
        assert!(matches!(
            pty.events.recv_timeout(Duration::from_secs(3)).unwrap(),
            PtyEvent::Error(_)
        ));
        assert!(matches!(
            pty.try_event(),
            Err(mpsc::TryRecvError::Empty | mpsc::TryRecvError::Disconnected)
        ));
        assert!(LocalPty::open("relative-project".into(), PtySize::default(), || {}).is_err());
    }

    #[test]
    fn closing_a_live_terminal_reaps_its_child_without_more_input() {
        let temp = Temp::new();
        let pty = fixture(&temp.0, "/bin/cat");
        pty.write(b"fixed fixture\n".to_vec()).unwrap();
        assert!(matches!(
            pty.events.recv_timeout(Duration::from_secs(3)).unwrap(),
            PtyEvent::Output(_)
        ));
        pty.close();
        assert!(
            pty.wait_closed(Duration::from_secs(1)),
            "PTY worker did not reap its shell"
        );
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
            let result = run(
                &temp.0,
                PtySize::default(),
                command,
                &pending,
                &output,
                &cancelled,
                &|| {
                    let _ = wakes.send(());
                },
            );
            done.send(result).unwrap();
        });
        wake_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(
            wake_rx.recv_timeout(Duration::from_millis(50)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        closed.store(true, Ordering::Release);
        done_rx
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap();
        worker.join().unwrap();
        assert!(matches!(events.try_recv(), Ok(PtyEvent::Output(bytes)) if bytes.len() <= CHUNK));
    }
}

#[cfg(test)]
mod hangup_tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn exit_observation_does_not_reap_the_terminal_identity() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let pid = Pid::from_raw(child.id() as i32).unwrap();
        for _ in 0..100 {
            if peek_exit(pid).unwrap().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(peek_exit(pid).unwrap().unwrap().exit_code(), 0);
        assert!(peek_exit(pid).unwrap().is_some());
        child.wait().unwrap();
        assert!(peek_exit(pid).is_err());
    }

    #[test]
    fn close_allows_the_shell_to_finish_its_hangup_handler() {
        let root = std::env::temp_dir().join(format!("lofibot-hangup-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let mut command = command_at(&root, Path::new("/bin/sh")).unwrap();
        command.arg("-c");
        command.arg("trap 'sleep 0.05; echo handled > handled; exit 0' HUP; echo ready; while :; do read line; done");
        let terminal = LocalPty::start(root.clone(), PtySize::default(), command, || {}).unwrap();
        assert!(matches!(
            terminal
                .events
                .recv_timeout(Duration::from_secs(3))
                .unwrap(),
            PtyEvent::Output(_)
        ));
        let start = Instant::now();
        terminal.close();
        assert!(terminal.wait_closed(Duration::from_secs(1)));
        assert!(start.elapsed() < Duration::from_secs(1));
        assert_eq!(
            std::fs::read_to_string(root.join("handled")).unwrap(),
            "handled\n"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(all(test, target_os = "linux"))]
mod session_tests {
    use super::*;
    use std::process::{Command, Stdio};

    struct OutsideChild(std::process::Child);
    impl Drop for OutsideChild {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    fn wait_file(path: &Path) {
        for _ in 0..100 {
            if path.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("Session fixture did not start");
    }
    fn running(pid: i32) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .ok()
            .and_then(|stat| {
                stat.rsplit_once(") ")
                    .map(|(_, tail)| !tail.starts_with('Z'))
            })
            .unwrap_or(false)
    }

    #[test]
    fn close_cleans_separate_job_groups_even_after_the_shell_exits_without_touching_other_sessions()
    {
        for exited in [false, true] {
            let root = std::env::temp_dir()
                .join(format!("lofibot-session-{}-{exited}", std::process::id()));
            std::fs::create_dir_all(&root).unwrap();
            let mut outside = OutsideChild(Command::new("/bin/sleep").arg("60").spawn().unwrap());
            let mut shell = Command::new("/usr/bin/python3")
                .args([
                    "-c",
                    r#"
import os, signal, sys, time
os.setsid()
job = os.fork()
if job == 0:
    os.setpgrp()
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with open(sys.argv[1] + '/job', 'w') as output:
        output.write(str(os.getpid()))
    while True: time.sleep(1)
while not os.path.exists(sys.argv[1] + '/job'): time.sleep(0.01)
with open(sys.argv[1] + '/ready', 'w') as output: output.write('ready')
input()
"#,
                ])
                .arg(&root)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()
                .unwrap();
            let mut input = shell.stdin.take().unwrap();
            wait_file(&root.join("ready"));
            let job: i32 = std::fs::read_to_string(root.join("job"))
                .unwrap()
                .parse()
                .unwrap();
            let mut owned = OwnedChild::new(Box::new(shell)).unwrap();
            let session = owned.session.as_ref().unwrap();
            assert_ne!(
                rustix::process::getpgid(Pid::from_raw(job)).unwrap(),
                session.leader
            );
            assert!(running(job));
            // A reused leader PID/start-time identity never grants authority.
            let wrong = TerminalSession {
                leader: session.leader,
                started: session.started + 1,
            };
            assert_eq!(wrong.signal(Signal::KILL), 0);
            assert!(running(job));
            if exited {
                input.write_all(b"exit\n").unwrap();
                for _ in 0..100 {
                    if owned.try_wait().unwrap().is_some() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                assert!(owned.try_wait().unwrap().is_some());
                assert!(owned.session.as_ref().unwrap().original_session());
                assert!(
                    running(job),
                    "The job must outlive the shell for this regression"
                );
            }
            let start = std::time::Instant::now();
            drop(owned);
            assert!(start.elapsed() < Duration::from_secs(1));
            for _ in 0..100 {
                if !running(job) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!running(job), "Same-SID job escaped terminal cleanup");
            assert!(
                outside.0.try_wait().unwrap().is_none(),
                "An unrelated session was signalled"
            );
            std::fs::remove_dir_all(root).unwrap();
        }
    }
}
