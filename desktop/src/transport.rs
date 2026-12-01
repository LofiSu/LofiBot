//! Authenticated local HTTP transport. The caller runs it off the Rune thread.
//! No redirects, proxy environment, profile writes or secondary runtime owner.
use crate::discovery::{self, Connection};
use serde_json::Value;
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    time::{Duration, Instant},
};

const MAX_HEADERS: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const MAX_STREAM: usize = 16 * 1024 * 1024;
const LIFETIME: Duration = Duration::from_secs(120);
const INVALID: &str = "Invalid response from the local backend.";

#[derive(Clone)]
pub(crate) struct Transport {
    connection: Connection,
}
impl Transport {
    pub(crate) fn connect() -> Result<Self, String> {
        discovery::discover()
            .map(|connection| Self { connection })
            .map_err(|_| {
                "Cannot connect to the local backend. Check the selected profile and retry.".into()
            })
    }
    pub(crate) fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let mut response = self.open(method, path, body, MAX_BODY)?;
        let mut bytes = Vec::new();
        response
            .read_to_end(&mut bytes)
            .map_err(|_| INVALID.to_owned())?;
        serde_json::from_slice(&bytes).map_err(|_| INVALID.to_owned())
    }
    pub(crate) fn stream(
        &self,
        conversation: &str,
        request: Value,
        mut emit: impl FnMut(Value),
    ) -> Result<(), String> {
        if !valid_conversation(conversation) {
            return Err("Invalid conversation.".into());
        }
        let request_id = request
            .get("requestId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.len() <= 128)
            .ok_or("Invalid request identity.")?
            .to_owned();
        let mut response = BufReader::new(self.open(
            "POST",
            &format!("/v1/conversations/{conversation}/requests"),
            Some(request),
            MAX_STREAM,
        )?);
        loop {
            let mut line = Vec::new();
            let count = response
                .by_ref()
                .take((MAX_BODY + 1) as u64)
                .read_until(b'\n', &mut line)
                .map_err(|_| INVALID.to_owned())?;
            if count == 0 {
                return Ok(());
            }
            if line.len() > MAX_BODY || line.last() != Some(&b'\n') {
                return Err(INVALID.into());
            }
            let value: Value = serde_json::from_slice(&line).map_err(|_| INVALID.to_owned())?;
            if value.get("version").and_then(Value::as_u64) != Some(1)
                || value.get("conversationId").and_then(Value::as_str) != Some(conversation)
                || value.get("requestId").and_then(Value::as_str) != Some(request_id.as_str())
                || value.get("type").and_then(Value::as_str).is_none()
            {
                return Err(INVALID.into());
            }
            emit(value);
        }
    }
    fn open(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        limit: usize,
    ) -> Result<Body, String> {
        if !matches!(method, "GET" | "POST")
            || !valid_path(path)
            || (method == "GET" && body.is_some())
        {
            return Err("Invalid local request.".into());
        }
        let bytes = body
            .map(|body| serde_json::to_vec(&body))
            .transpose()
            .map_err(|_| "Invalid local request.")?
            .unwrap_or_default();
        if bytes.len() > 262_144 {
            return Err("Local request is too large.".into());
        }
        let deadline = Instant::now() + LIFETIME;
        let port = self.connection.port();
        let mut stream = TcpStream::connect_timeout(
            &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            Duration::from_secs(5),
        )
        .map_err(|_| "Local backend is unavailable. Reconnect and retry.".to_owned())?;
        stream
            .set_read_timeout(Some(LIFETIME))
            .map_err(|_| INVALID.to_owned())?;
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .map_err(|_| INVALID.to_owned())?;
        write!(stream, "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", self.connection.bearer(), bytes.len()).and_then(|_| stream.write_all(&bytes)).map_err(|_| "Cannot send to the local backend.".to_owned())?;
        let mut reader = BufReader::new(stream);
        let mut header_size = 0;
        let status =
            header_line(&mut reader, &mut header_size, deadline).map_err(|_| INVALID.to_owned())?;
        let fields: Vec<_> = status.split_ascii_whitespace().collect();
        if fields.len() < 2 || fields[0] != "HTTP/1.1" {
            return Err(INVALID.into());
        }
        let code: u16 = fields[1].parse().map_err(|_| INVALID.to_owned())?;
        if !(200..300).contains(&code) {
            return Err(match code {
                401 | 403 => "Local backend authentication expired. Reconnect and retry.".into(),
                409 => "The backend state changed. Refresh and retry.".into(),
                429 | 503 => "The local backend is busy. Retry shortly.".into(),
                _ => format!("Local backend rejected the request (HTTP {code})."),
            });
        }
        let mut length = None;
        let mut chunked = false;
        loop {
            let line = header_line(&mut reader, &mut header_size, deadline)
                .map_err(|_| INVALID.to_owned())?;
            if line.is_empty() {
                break;
            }
            let (name, value) = line.split_once(':').ok_or(INVALID)?;
            match name.to_ascii_lowercase().as_str() {
                "content-length" => {
                    if length.is_some() {
                        return Err(INVALID.into());
                    }
                    let size = value
                        .trim()
                        .parse::<usize>()
                        .map_err(|_| INVALID.to_owned())?;
                    if size > limit {
                        return Err(INVALID.into());
                    }
                    length = Some(size);
                }
                "transfer-encoding" => {
                    if chunked || !value.trim().eq_ignore_ascii_case("chunked") {
                        return Err(INVALID.into());
                    }
                    chunked = true;
                }
                "content-encoding" if !value.trim().eq_ignore_ascii_case("identity") => {
                    return Err(INVALID.into());
                }
                _ => {}
            }
        }
        if chunked && length.is_some() {
            return Err(INVALID.into());
        }
        Ok(Body {
            reader,
            remaining: length,
            chunked,
            chunk_remaining: 0,
            finished: false,
            total: 0,
            limit,
            deadline,
        })
    }
}
fn valid_conversation(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_alphanumeric() || (i > 0 && matches!(b, b'_' | b'-')))
}
fn valid_path(value: &str) -> bool {
    value.starts_with('/')
        && !value.starts_with("//")
        && value.len() <= 4096
        && value
            .bytes()
            .all(|b| (0x21..=0x7e).contains(&b) && b != b'#' && b != b'\\')
}
fn bad() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, INVALID)
}
fn timeout(reader: &BufReader<TcpStream>, deadline: Instant) -> io::Result<()> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "Local request timed out."))?;
    reader.get_ref().set_read_timeout(Some(remaining))
}
fn read_exact_before(
    reader: &mut BufReader<TcpStream>,
    mut bytes: &mut [u8],
    deadline: Instant,
) -> io::Result<()> {
    while !bytes.is_empty() {
        timeout(reader, deadline)?;
        match reader.read(bytes) {
            Ok(0) => return Err(io::Error::new(io::ErrorKind::UnexpectedEof, INVALID)),
            Ok(count) => bytes = &mut bytes[count..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(())
}
fn header_line(
    reader: &mut BufReader<TcpStream>,
    total: &mut usize,
    deadline: Instant,
) -> io::Result<String> {
    let mut bytes = Vec::new();
    loop {
        let mut byte = [0];
        read_exact_before(reader, &mut byte, deadline)?;
        *total += 1;
        if *total > MAX_HEADERS {
            return Err(bad());
        }
        bytes.push(byte[0]);
        if byte[0] == b'\n' {
            break;
        }
    }
    if !bytes.ends_with(b"\r\n") {
        return Err(bad());
    }
    bytes.truncate(bytes.len() - 2);
    String::from_utf8(bytes).map_err(|_| bad())
}

struct Body {
    reader: BufReader<TcpStream>,
    remaining: Option<usize>,
    chunked: bool,
    chunk_remaining: usize,
    finished: bool,
    total: usize,
    limit: usize,
    deadline: Instant,
}
impl Read for Body {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() || self.finished {
            return Ok(0);
        }
        timeout(&self.reader, self.deadline)?;
        if self.chunked && self.chunk_remaining == 0 {
            let mut size = 0;
            let line = header_line(&mut self.reader, &mut size, self.deadline)?;
            self.chunk_remaining = usize::from_str_radix(line.split(';').next().unwrap_or(""), 16)
                .map_err(|_| bad())?;
            if self.chunk_remaining > self.limit.saturating_sub(self.total) {
                return Err(bad());
            }
            if self.chunk_remaining == 0 {
                loop {
                    if header_line(&mut self.reader, &mut size, self.deadline)?.is_empty() {
                        break;
                    }
                }
                self.finished = true;
                return Ok(0);
            }
        }
        if self.remaining == Some(0) {
            self.finished = true;
            return Ok(0);
        }
        let available = if self.chunked {
            self.chunk_remaining
        } else {
            self.remaining.unwrap_or(buffer.len())
        };
        let read_size = buffer
            .len()
            .min(available)
            .min(self.limit.saturating_sub(self.total).saturating_add(1));
        timeout(&self.reader, self.deadline)?;
        let count = self.reader.read(&mut buffer[..read_size])?;
        if count == 0 {
            if self.chunked || self.remaining.is_some_and(|left| left > 0) {
                return Err(bad());
            }
            self.finished = true;
            return Ok(0);
        }
        self.total += count;
        if self.total > self.limit {
            return Err(bad());
        }
        if self.chunked {
            self.chunk_remaining -= count;
            if self.chunk_remaining == 0 {
                let mut end = [0; 2];
                read_exact_before(&mut self.reader, &mut end, self.deadline)?;
                if end != *b"\r\n" {
                    return Err(bad());
                }
            }
        } else if let Some(left) = &mut self.remaining {
            *left -= count;
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::net::TcpListener;
    const TOKEN: &str = "fixture-token-0123456789abcdef0123456789";
    fn fixture(reply: Vec<u8>) -> (Transport, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let connection = Connection::parse(
            &serde_json::to_vec(
                &json!({"version":1,"address":format!("http://127.0.0.1:{port}"),"token":TOKEN}),
            )
            .unwrap(),
        )
        .unwrap();
        let worker = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(socket);
            let mut headers = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                headers.push_str(&line);
                if line == "\r\n" {
                    break;
                }
            }
            let length: usize = headers
                .lines()
                .find_map(|line| line.strip_prefix("Content-Length: "))
                .unwrap()
                .parse()
                .unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let _ = reader.get_mut().write_all(&reply);
            headers + &String::from_utf8(body).unwrap()
        });
        (Transport { connection }, worker)
    }
    fn json_response(value: Value) -> Vec<u8> {
        let body = value.to_string();
        format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }
    /// Explicit acceptance against the built Node service, not an HTTP fixture.
    /// Provide a new empty disposable LOFIBOT_HOME and LOFIBOT_DESKTOP_CLI launcher.
    #[test]
    #[ignore = "requires an explicit disposable profile and built shared backend"]
    fn real_shared_backend_bot_history_drafts_and_snapshots() {
        assert_eq!(
            std::env::var("LOFIBOT_NATIVE_ACCEPTANCE").as_deref(),
            Ok("1")
        );
        assert_eq!(
            std::env::var("LOFIBOT_ALLOW_MOCK_FIXTURE").as_deref(),
            Ok("1")
        );
        let home = std::path::PathBuf::from(
            std::env::var_os("LOFIBOT_HOME").expect("disposable profile required"),
        );
        let cli = std::env::var_os("LOFIBOT_DESKTOP_CLI").expect("built CLI launcher required");
        assert!(home.is_absolute() && home.starts_with(std::env::temp_dir()));
        assert!(
            std::fs::read_dir(&home).unwrap().next().is_none(),
            "acceptance profile must initially be empty"
        );
        struct StopBackend(std::ffi::OsString);
        impl Drop for StopBackend {
            fn drop(&mut self) {
                let _ = std::process::Command::new(&self.0)
                    .args(["client", "--stop"])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status();
            }
        }
        let _stop = StopBackend(cli);
        let client = Transport::connect().expect("real shared backend discovery");
        let initial = client.request("GET", "/api/bots", None).unwrap();
        assert!(
            initial["bots"]
                .as_array()
                .unwrap()
                .iter()
                .any(|bot| bot["conversationId"] == "local" && bot["name"] == "LofiBot")
        );
        assert!(
            initial["devices"]
                .as_array()
                .unwrap()
                .iter()
                .any(|device| device["id"] == "local" && device["status"] == "ready")
        );
        let bot = client.request("POST", "/api/bots", Some(json!({
            "name":"Rune transport acceptance", "purpose":"Help the owner organize and review local tasks.",
            "device":"local", "engine":"ds-agent"
        }))).unwrap();
        let id = bot["id"].as_str().expect("Bot ID");
        let conversation = bot["conversationId"]
            .as_str()
            .expect("shared conversation ID");
        assert!(valid_conversation(conversation));
        assert_eq!(bot["executionEnabled"], true);
        assert_eq!(bot["validation"], "validated");
        let listed = client.request("GET", "/api/bots", None).unwrap();
        assert!(
            listed["bots"]
                .as_array()
                .unwrap()
                .iter()
                .any(|value| value["id"] == id && value["conversationId"] == conversation)
        );
        let history = client
            .request("GET", &format!("/api/bots/{id}/turns"), None)
            .unwrap();
        assert_eq!(history["turns"], json!([]));
        assert_eq!(history["hasMore"], false);
        assert!(history["before"].is_null());
        let draft_path = format!("/api/workspace/drafts/bot:{id}");
        let empty = client.request("GET", &draft_path, None).unwrap();
        assert!(empty["draft"].is_null() && empty["revision"].is_null());
        let saved = client
            .request(
                "POST",
                &draft_path,
                Some(json!({"text":"原生客户端草稿", "expectedRevision":null})),
            )
            .unwrap();
        assert_eq!(saved["status"], "saved");
        let revision = saved["draft"]["revision"].as_str().unwrap();
        let read = client.request("GET", &draft_path, None).unwrap();
        assert_eq!(read["revision"], revision);
        assert_eq!(read["draft"]["text"], "原生客户端草稿");
        let conflict = client
            .request(
                "POST",
                &draft_path,
                Some(json!({"text":"stale edit", "expectedRevision":null})),
            )
            .unwrap();
        assert_eq!(conflict["status"], "conflict");
        assert_eq!(conflict["currentRevision"], revision);
        assert_eq!(conflict["current"]["text"], "原生客户端草稿");
        assert_eq!(conflict["candidate"]["text"], "stale edit");
        for (kind, frame_type, field) in [
            ("tasks.list", "tasks.snapshot", "tasks"),
            ("approvals.list", "approvals.snapshot", "approvals"),
        ] {
            let mut frames = Vec::new();
            client
                .stream(
                    conversation,
                    json!({"version":1,"requestId":kind,"type":kind}),
                    |frame| frames.push(frame),
                )
                .unwrap();
            assert_eq!(frames.len(), 1);
            assert_eq!(frames[0]["type"], frame_type);
            assert_eq!(frames[0]["conversationId"], conversation);
            assert!(frames[0][field].as_array().unwrap().is_empty());
            if kind == "approvals.list" {
                assert!(frames[0]["continuations"].is_array());
            }
        }
        assert!(home.join("lofibot.db").is_file());
        assert!(!home.join("bots.db").exists());
        drop(_stop);
        let deadline = Instant::now() + Duration::from_secs(5);
        while home.join(".client.sock").exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            !home.join(".client.sock").exists(),
            "disposable backend did not stop"
        );
    }
    #[test]
    fn chunk_delimiter_cannot_extend_the_absolute_deadline() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.write_all(b"1\r\n").unwrap();
            for part in [b"x", b"\r", b"\n"] {
                std::thread::sleep(Duration::from_millis(150));
                if socket.write_all(part).is_err() {
                    break;
                }
            }
        });
        let socket = TcpStream::connect(address).unwrap();
        let mut body = Body {
            reader: BufReader::new(socket),
            remaining: None,
            chunked: true,
            chunk_remaining: 0,
            finished: false,
            total: 0,
            limit: 1024,
            deadline: Instant::now() + Duration::from_millis(200),
        };
        // Every fragment arrives inside the initial timeout, but the delimiter
        // must not restart that timeout after the absolute deadline expires.
        let result = body.read(&mut [0; 1]);
        drop(body);
        worker.join().unwrap();
        assert!(result.is_err(), "late chunk delimiter returned {result:?}");
    }
    #[test]
    fn authenticates_only_fixed_loopback_and_reads_json() {
        let (client, worker) = fixture(json_response(json!({"bots":[]})));
        assert_eq!(
            client.request("GET", "/api/bots", None).unwrap(),
            json!({"bots":[]})
        );
        let request = worker.join().unwrap();
        assert!(request.starts_with("GET /api/bots HTTP/1.1\r\n"));
        assert!(request.contains(&format!("Authorization: Bearer {TOKEN}\r\n")));
        for path in [
            "//evil.test/",
            "http://evil.test/",
            "/api\r\nX: injected",
            "/api#fragment",
            "/\\evil",
        ] {
            assert!(client.request("GET", path, None).is_err());
        }
    }
    #[test]
    fn decodes_chunked_ndjson_and_preserves_scope() {
        let frame = json!({"version":1,"conversationId":"local","requestId":"r1","type":"delta","text":"你好"});
        let line = format!("{frame}\n");
        let split = 10;
        let wire = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            split,
            &line[..split],
            line.len() - split,
            &line[split..]
        );
        let (client, worker) = fixture(wire.into_bytes());
        let mut received = vec![];
        client
            .stream(
                "local",
                json!({"requestId":"r1","version":1,"type":"history.list"}),
                |value| received.push(value),
            )
            .unwrap();
        assert_eq!(received, vec![frame]);
        assert!(
            worker
                .join()
                .unwrap()
                .contains("POST /v1/conversations/local/requests")
        );
    }
    #[test]
    fn rejects_foreign_scope_and_incomplete_stream_frames() {
        for body in [
            "{\"version\":1,\"conversationId\":\"other\",\"requestId\":\"r1\",\"type\":\"delta\"}\n",
            "{\"version\":1,\"conversationId\":\"local\",\"requestId\":\"other\",\"type\":\"delta\"}\n",
            "{}",
        ] {
            let wire = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            let (client, worker) = fixture(wire.into_bytes());
            let mut emitted = false;
            assert!(
                client
                    .stream("local", json!({"requestId":"r1"}), |_| emitted = true)
                    .is_err()
            );
            assert!(!emitted);
            worker.join().unwrap();
        }
    }
    #[test]
    fn refuses_redirects_ambiguous_lengths_truncation_and_oversize() {
        let responses = [
            format!("HTTP/1.1 302 Found\r\nLocation: https://evil.test/{TOKEN}\r\n\r\n{TOKEN}"),
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}".into(),
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n{}".into(),
            "HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n{}".into(),
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                MAX_BODY + 1
            ),
            format!(
                "HTTP/1.1 200 OK\r\nX-Long: {}\r\n\r\n",
                "x".repeat(MAX_HEADERS)
            ),
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}ZZ0\r\n\r\n".into(),
        ];
        for response in responses {
            let (client, worker) = fixture(response.into_bytes());
            let error = client.request("GET", "/api/bots", None).unwrap_err();
            assert!(!error.contains(TOKEN));
            worker.join().unwrap();
        }
    }
    #[test]
    fn enforces_stream_byte_budget_before_allocating_a_chunk() {
        let wire = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
            MAX_STREAM + 1
        );
        let (client, worker) = fixture(wire.into_bytes());
        assert!(
            client
                .stream("local", json!({"requestId":"r1"}), |_| panic!(
                    "unexpected frame"
                ))
                .is_err()
        );
        worker.join().unwrap();
    }
}
