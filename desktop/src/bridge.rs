use std::ffi::{OsStr, OsString};
use std::io::{self, BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};

use rune::Waker;
use serde::{Deserialize, de::DeserializeOwned};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", content = "text", rename_all = "lowercase")]
pub enum Event {
    Model(String),
    History(Vec<HistoryEntry>),
    ConnectionError(String),
    Delta(String),
    Reply(String),
    Status(String),
    Error(String),
}

#[derive(Clone, Debug, Deserialize)]
pub struct Conversation {
    pub id: String,
    pub title: String,
}

#[derive(Deserialize)]
struct CatalogFrame {
    #[serde(rename = "type")]
    kind: String,
    text: Vec<Conversation>,
}

#[derive(Debug, Deserialize)]
pub struct HistoryEntry {
    pub id: String,
    pub role: HistoryRole,
    pub text: String,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoryRole {
    User,
    Assistant,
}

impl Event {
    fn terminal(&self) -> bool {
        matches!(self, Self::Reply(_) | Self::Error(_))
    }
}

#[derive(Clone, Default)]
pub struct Shutdown(Arc<BridgeControl>);

#[derive(Default)]
struct BridgeControl {
    input: Mutex<Option<ChildStdin>>,
    conversations: Mutex<Vec<Conversation>>,
    requested: AtomicBool,
}

impl Shutdown {
    pub fn conversations(&self) -> Vec<Conversation> {
        self.0.conversations.lock().expect("bridge catalog lock").clone()
    }

    pub fn request(&self) {
        self.0.requested.store(true, Ordering::SeqCst);
        self.close_input();
    }

    fn close_input(&self) {
        if let Ok(mut slot) = self.0.input.try_lock()
            && let Some(mut input) = slot.take()
        {
            let _ = input.write_all(b"{\"shutdown\":true}\n");
        }
    }
}

struct Bridge {
    child: Child,
    shutdown: Shutdown,
    output: Option<BufReader<ChildStdout>>,
}

impl Bridge {
    fn start(shutdown: Shutdown, conversation: &OsStr) -> io::Result<Self> {
        if shutdown.0.requested.load(Ordering::SeqCst) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "Desktop is closing",
            ));
        }
        let executable = std::env::var_os("LOFIBOT_DESKTOP_CLI");
        let mut command = executable.map_or_else(
            || {
                let mut command = Command::new("node");
                command
                    .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
                    .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/../dist/cli/main.js"));
                command
            },
            Command::new,
        );
        let mut child = command
            .arg("desktop-bridge")
            .env("LOFIBOT_DESKTOP_CONVERSATION", conversation)
            .env(
                "LOFIBOT_DESKTOP_PARENT_PID",
                std::process::id().to_string(),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?;
        *shutdown.0.input.lock().expect("bridge stdin lock") = child.stdin.take();
        if shutdown.0.requested.load(Ordering::SeqCst) {
            shutdown.close_input();
        }
        let output = BufReader::new(child.stdout.take().expect("piped stdout"));
        Ok(Self {
            child,
            shutdown,
            output: Some(output),
        })
    }

    fn send(&mut self, text: &str, emit: &impl Fn(Event)) -> io::Result<()> {
        {
            let mut slot = self.shutdown.0.input.lock().expect("bridge stdin lock");
            let input = slot.as_mut().ok_or_else(|| {
                io::Error::new(io::ErrorKind::BrokenPipe, "Agent bridge is closing")
            })?;
            serde_json::to_writer(&mut *input, &serde_json::json!({ "text": text }))?;
            input.write_all(b"\n")?;
            input.flush()?;
        }
        if self.shutdown.0.requested.load(Ordering::SeqCst) {
            self.shutdown.close_input();
        }
        loop {
            let event: Event = self.read_event()?;
            let terminal = event.terminal();
            emit(event);
            if terminal {
                return Ok(());
            }
        }
    }
    fn read_event<T: DeserializeOwned>(&mut self) -> io::Result<T> {
        let mut line = String::new();
        if self.output.as_mut().expect("bridge stdout").read_line(&mut line)? == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "Agent bridge exited",
            ));
        }
        Ok(serde_json::from_str(&line)?)
    }

    fn open(shutdown: Shutdown, conversation: &OsStr, emit: &impl Fn(Event)) -> Option<Self> {
        let result = (|| {
            let mut bridge = Self::start(shutdown, conversation)?;
            match bridge.read_event()? {
                Event::Model(label) => match (
                    bridge.read_event()?,
                    bridge.read_event::<CatalogFrame>()?,
                    bridge.read_event()?,
                ) {
                    (Event::History(entries), catalog, Event::Status(status))
                        if catalog.kind == "catalog" && status == "Ready" =>
                    {
                        *bridge.shutdown.0.conversations.lock().expect("bridge catalog lock") = catalog.text;
                        emit(Event::History(entries));
                        emit(Event::Model(label));
                        Ok(Some(bridge))
                    }
                    _ => Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Missing desktop history or ready status",
                    )),
                },
                Event::Error(message) => {
                    emit(Event::ConnectionError(message));
                    Ok(None)
                }
                _ => Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Missing model status",
                )),
            }
        })();
        match result {
            Ok(bridge) => bridge,
            Err(error) => {
                emit(Event::ConnectionError(format!(
                    "Agent connection failed: {error}. Build the CLI with pnpm build and check your Agent configuration."
                )));
                None
            }
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.shutdown.close_input();
        // Drop stdout so an old process cannot block on a full output pipe
        // after the UI has switched away.
        self.output.take();
        let grace = if self.shutdown.0.requested.load(Ordering::SeqCst) {
            let model_timeout_ms = std::env::var("LOFIBOT_API_TIMEOUT_MS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|&value| value > 0)
                .unwrap_or(60_000);
            std::time::Duration::from_millis(model_timeout_ms.saturating_mul(2).saturating_add(30_000))
        } else {
            std::time::Duration::from_secs(1)
        };
        let started = std::time::Instant::now();
        while matches!(self.child.try_wait(), Ok(None)) && started.elapsed() < grace {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn connect(waker: Waker) -> (Sender<String>, Receiver<Event>, Shutdown) {
    let conversation = std::env::var_os("LOFIBOT_DESKTOP_CONVERSATION")
        .unwrap_or_else(|| "local".into());
    connect_with_value(waker, conversation)
}

pub fn connect_conversation(
    waker: Waker,
    conversation: String,
) -> (Sender<String>, Receiver<Event>, Shutdown) {
    connect_with_value(waker, conversation.into())
}

fn connect_with_value(
    waker: Waker,
    conversation: OsString,
) -> (Sender<String>, Receiver<Event>, Shutdown) {
    let (requests, pending) = channel::<String>();
    let (events, replies) = channel();
    let shutdown = Shutdown::default();
    let worker_shutdown = shutdown.clone();
    std::thread::spawn(move || {
        let emit = |event| {
            if events.send(event).is_ok() {
                waker();
            }
        };
        let mut bridge = Bridge::open(worker_shutdown.clone(), &conversation, &emit);
        for text in pending {
            if bridge.is_none() {
                bridge = Bridge::open(worker_shutdown.clone(), &conversation, &emit);
            }
            let Some(active) = bridge.as_mut() else {
                continue;
            };
            let result = active.send(&text, &emit);
            if let Err(error) = result {
                bridge = None;
                emit(Event::ConnectionError(format!(
                    "Agent connection failed: {error}. Build the CLI with pnpm build and check your Agent configuration."
                )));
            }
        }
    });
    (requests, replies, shutdown)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shutdown_requested_during_an_input_write_prevents_a_spawn() {
        let shutdown = Shutdown::default();
        let input = shutdown.0.input.lock().unwrap();
        shutdown.request();
        drop(input);
        assert!(
            matches!(Bridge::start(shutdown, OsStr::new("local")), Err(error) if error.kind() == io::ErrorKind::Interrupted)
        );
    }

    #[cfg(unix)]
    #[test]
    fn retiring_a_conversation_allows_slow_child_shutdown() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let marker = std::env::temp_dir().join(format!("lofibot-bridge-exit-{}-{stamp}", std::process::id()));
        let mut child = Command::new("sh")
            .args(["-c", "sleep 1.2 && : > \"$1\"", "lofibot-test"])
            .arg(&marker)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let output = Some(BufReader::new(child.stdout.take().unwrap()));
        let shutdown = Shutdown::default();
        shutdown.request();
        drop(Bridge { child, shutdown, output });
        assert!(marker.is_file());
        std::fs::remove_file(marker).unwrap();
    }

}
