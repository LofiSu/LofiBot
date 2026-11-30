use serde::Deserialize;
use std::{
    io,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use url::Url;

// Intentionally no Debug: the connection contains a bearer credential.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Connection {
    version: u8,
    address: String,
    token: String,
}
impl Connection {
    pub(crate) fn parse(bytes: &[u8]) -> io::Result<Self> {
        let parsed: Self = serde_json::from_slice(bytes).map_err(|_| invalid())?;
        let url = Url::parse(&parsed.address).map_err(|_| invalid())?;
        if parsed.version != 1
            || parsed.token.is_empty()
            || parsed.token.len() > 4096
            || url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || url.port().is_none()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(invalid());
        }
        Ok(parsed)
    }
    pub(crate) fn bootstrap_url(&self) -> Url {
        let mut url = Url::parse(&self.address).unwrap();
        let token: String = url::form_urlencoded::byte_serialize(self.token.as_bytes()).collect();
        url.set_fragment(Some(&format!("token={}", token.replace('+', "%20"))));
        url
    }
    pub(crate) fn allows(&self, candidate: &str) -> bool {
        Url::parse(candidate).is_ok_and(|url| {
            url.origin() == Url::parse(&self.address).unwrap().origin()
                && url.username().is_empty()
                && url.password().is_none()
        })
    }
}
fn invalid() -> io::Error {
    io::Error::other("Invalid local client discovery response")
}

pub(crate) fn discover() -> io::Result<Connection> {
    let mut command = if let Some(cli) = std::env::var_os("LOFIBOT_DESKTOP_CLI") {
        Command::new(cli)
    } else {
        let mut command = Command::new("node");
        command.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/../dist/cli/main.js"));
        command
    };
    let mut child = command
        .args(["client", "--connect"])
        .env("LOFIBOT_NATIVE_WORKER_BIN", std::env::current_exe()?)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    // Drain a bounded pipe concurrently: a noisy or compromised CLI cannot deadlock startup.
    let stdout = child.stdout.take().unwrap();
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut bytes = Vec::new();
        let result = stdout.take(16385).read_to_end(&mut bytes).map(|_| bytes);
        let _ = send.send(result);
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                return Err(io::Error::other("Client connection failed"));
            }
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::other("Client connection timed out"));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let bytes = receive
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| invalid())??;
    if bytes.len() > 16384 {
        return Err(invalid());
    }
    Connection::parse(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn response(address: &str) -> Vec<u8> {
        serde_json::to_vec(
            &serde_json::json!({"version":1,"address":address,"token":"fixture &/#"}),
        )
        .unwrap()
    }
    #[test]
    fn permits_only_discovered_origin() {
        let connection = Connection::parse(&response("http://127.0.0.1:3210")).unwrap();
        assert!(connection.allows("http://127.0.0.1:3210/path"));
        for url in [
            "http://127.0.0.1:3211/",
            "https://example.com",
            "file:///tmp/x",
            "http://user@127.0.0.1:3210/",
        ] {
            assert!(!connection.allows(url));
        }
        assert_eq!(
            connection.bootstrap_url().fragment(),
            Some("token=fixture%20%26%2F%23")
        );
    }
    #[test]
    fn rejects_untrusted_discovery_without_echoing_secrets() {
        for url in [
            "http://localhost:1",
            "https://127.0.0.1:1",
            "http://example.com:1",
            "http://127.0.0.1:1/?token=secret",
            "http://user@127.0.0.1:1",
        ] {
            assert_eq!(
                Connection::parse(&response(url)).err().unwrap().to_string(),
                "Invalid local client discovery response"
            );
        }
        assert!(Connection::parse(b"{}").is_err());
        assert!(Connection::parse(b"{}\n{}").is_err());
    }
}
