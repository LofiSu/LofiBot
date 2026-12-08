//! The desktop authorizes an account independently of the Agent and GitHub CLI.
use image::ImageReader;
use serde::Deserialize;
use std::io::Cursor;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};
use ureq::Agent;
use ureq::http::Uri;

const DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
const TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const USER_URL: &str = "https://api.github.com/user";
pub(crate) const VERIFICATION_URL: &str = "https://github.com/login/device";
const CONFIG: &str = "LOFIBOT_GITHUB_CLIENT_ID";

#[derive(Default)]
pub(crate) struct Account {
    client_id: Option<String>,
    attempt: Option<Attempt>,
    pub(crate) code: Option<String>,
    pub(crate) login: Option<String>,
    pub(crate) notice: Option<&'static str>,
}

struct Attempt {
    // Dropping the sender interrupts the worker's polling wait.
    _cancel: Sender<()>,
    events: Receiver<Event>,
}

enum Event {
    Code(String),
    Finished(Result<Profile, &'static str>),
}

struct Profile {
    login: String,
    avatar: Option<image::RgbaImage>,
}

impl Account {
    pub(crate) fn configure(&mut self) {
        let runtime = std::env::var(CONFIG).ok();
        self.client_id = runtime
            .as_deref()
            .filter(|id| !id.trim().is_empty())
            .or(option_env!("LOFIBOT_GITHUB_CLIENT_ID"))
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
    }

    pub(crate) fn configured(&self) -> bool {
        self.client_id.is_some()
    }

    pub(crate) fn pending(&self) -> bool {
        self.attempt.is_some()
    }

    pub(crate) fn start(&mut self, wake: impl Fn() + Send + 'static) {
        let Some(client_id) = self.client_id.clone() else {
            return;
        };
        if self.pending() || self.login.is_some() {
            return;
        }
        let (cancel, cancelled) = mpsc::channel();
        let (send, events) = mpsc::channel();
        self.notice = None;
        let worker = thread::Builder::new()
            .name("github-login".into())
            .spawn(move || {
                let result = authorize(&client_id, &cancelled, |code| {
                    let sent = send.send(Event::Code(code)).is_ok();
                    wake();
                    sent
                });
                let _ = send.send(Event::Finished(result));
                wake();
            });
        if worker.is_ok() {
            self.attempt = Some(Attempt {
                _cancel: cancel,
                events,
            });
        } else {
            self.notice = Some("Could not start GitHub sign-in. Try again.");
        }
    }

    pub(crate) fn reset(&mut self) {
        self.attempt = None;
        self.code = None;
        self.login = None;
        self.notice = None;
    }

    // A successful profile update carries optional avatar bytes to the UI.
    pub(crate) fn poll(&mut self) -> (bool, Option<image::RgbaImage>) {
        let Some(attempt) = &self.attempt else {
            return (false, None);
        };
        let mut changed = false;
        loop {
            match attempt.events.try_recv() {
                Ok(Event::Code(code)) => {
                    self.code = Some(code);
                    changed = true;
                }
                Ok(Event::Finished(result)) => {
                    self.reset();
                    match result {
                        Ok(profile) => {
                            self.login = Some(profile.login);
                            return (true, profile.avatar);
                        }
                        Err(error) => {
                            self.notice = Some(error);
                            return (true, None);
                        }
                    }
                }
                Err(TryRecvError::Empty) => return (changed, None),
                Err(TryRecvError::Disconnected) => {
                    self.reset();
                    self.notice = Some("GitHub sign-in ended unexpectedly. Try again.");
                    return (true, None);
                }
            }
        }
    }
}

#[derive(Deserialize)]
struct DeviceCode {
    device_code: String,
    user_code: String,
    expires_in: u64,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    error: Option<String>,
    interval: Option<u64>,
}

enum TokenPoll {
    Authorized(String),
    Pending,
    SlowDown(Option<Duration>),
}

const UNKNOWN_RESPONSE: &str = "GitHub returned an unexpected sign-in response. Try again.";
const EXPIRED: &str = "The GitHub code expired. Start sign-in again.";
const CANCELLED: &str = "GitHub sign-in was cancelled.";

impl TokenResponse {
    fn outcome(self) -> Result<TokenPoll, &'static str> {
        match self.error.as_deref() {
            Some("authorization_pending") => Ok(TokenPoll::Pending),
            Some("slow_down") => Ok(TokenPoll::SlowDown(self.interval.map(Duration::from_secs))),
            Some("expired_token" | "token_expired") => Err(EXPIRED),
            Some("access_denied") => Err("GitHub authorization was declined. Try again."),
            Some(_) => Err(UNKNOWN_RESPONSE),
            None => self
                .access_token
                .filter(|token| !token.is_empty())
                .map(TokenPoll::Authorized)
                .ok_or(UNKNOWN_RESPONSE),
        }
    }
}

#[derive(Deserialize)]
struct User {
    login: String,
    avatar_url: Option<String>,
}

fn authorize(
    client_id: &str,
    cancelled: &Receiver<()>,
    show_code: impl FnOnce(String) -> bool,
) -> Result<Profile, &'static str> {
    let agent: Agent = Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(12)))
        .max_redirects(0)
        .build()
        .into();

    let code: DeviceCode = oauth_json(&agent, DEVICE_CODE_URL, &[("client_id", client_id)])
        .ok_or("Could not request a GitHub code. Check the connection and OAuth app setup.")?;
    let expires_at = Instant::now() + Duration::from_secs(code.expires_in.min(3600));
    let mut interval = Duration::from_secs(code.interval.unwrap_or(5).max(1));
    if !show_code(code.user_code) {
        return Err(CANCELLED);
    }
    let token = loop {
        wait_for_poll(cancelled, interval, expires_at)?;
        let response: TokenResponse = oauth_json(
            &agent,
            TOKEN_URL,
            &[
                ("client_id", client_id),
                ("device_code", &code.device_code),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ],
        )
        .ok_or("Could not reach GitHub to finish sign-in. Try again.")?;
        match response.outcome()? {
            TokenPoll::Authorized(token) => break token,
            TokenPoll::Pending => {}
            TokenPoll::SlowDown(server_interval) => {
                interval = interval
                    .saturating_add(Duration::from_secs(5))
                    .max(server_interval.unwrap_or_default());
            }
        }
    };
    if cancelled.try_recv() != Err(TryRecvError::Empty) {
        return Err(CANCELLED);
    }

    let mut response = agent
        .get(USER_URL)
        .header("User-Agent", "LofiBot desktop")
        .header("Accept", "application/vnd.github+json")
        .header("Authorization", format!("Bearer {token}"))
        .call()
        .map_err(|_| "Could not load your GitHub profile. Try again.")?;
    drop(token);
    let user: User = read_json(response.body_mut()).ok_or(UNKNOWN_RESPONSE)?;
    if user.login.is_empty() {
        return Err(UNKNOWN_RESPONSE);
    }
    let avatar = user
        .avatar_url
        .as_deref()
        .and_then(|url| load_avatar(&agent, url));
    Ok(Profile {
        login: user.login,
        avatar,
    })
}

fn wait_for_poll(
    cancelled: &Receiver<()>,
    interval: Duration,
    expires_at: Instant,
) -> Result<(), &'static str> {
    let remaining = expires_at.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(EXPIRED);
    }
    if cancelled.recv_timeout(interval.min(remaining)) != Err(RecvTimeoutError::Timeout) {
        return Err(CANCELLED);
    }
    if Instant::now() >= expires_at {
        return Err(EXPIRED);
    }
    Ok(())
}

fn oauth_json<T: serde::de::DeserializeOwned>(
    agent: &Agent,
    url: &str,
    form: &[(&str, &str)],
) -> Option<T> {
    let mut response = agent
        .post(url)
        .header("Accept", "application/json")
        .send_form(form.iter().copied())
        .ok()?;
    read_json(response.body_mut())
}

fn read_json<T: serde::de::DeserializeOwned>(body: &mut ureq::Body) -> Option<T> {
    let bytes = body.with_config().limit(32 * 1024).read_to_vec().ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn avatar_uri(url: &str) -> Option<Uri> {
    let uri: Uri = url.parse().ok()?;
    (uri.scheme_str() == Some("https")
        && uri.authority().map(|host| host.as_str()) == Some("avatars.githubusercontent.com"))
    .then_some(uri)
}

fn load_avatar(agent: &Agent, url: &str) -> Option<image::RgbaImage> {
    let mut response = agent
        .get(avatar_uri(url)?)
        .query("s", "128")
        .header("Accept", "image/png, image/jpeg")
        .call()
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(1024 * 1024)
        .read_to_vec()
        .ok()?;
    checked_avatar(bytes)
}

fn checked_avatar(bytes: Vec<u8>) -> Option<image::RgbaImage> {
    let mut reader = ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .ok()?;
    if !matches!(
        reader.format(),
        Some(image::ImageFormat::Png | image::ImageFormat::Jpeg)
    ) {
        return None;
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(1024);
    limits.max_image_height = Some(1024);
    limits.max_alloc = Some(8 * 1024 * 1024);
    reader.limits(limits);
    // Send a single bounded thumbnail to the UI, including for animated PNG input.
    Some(reader.decode().ok()?.thumbnail(128, 128).into_rgba8())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcome(json: &str) -> Result<TokenPoll, &'static str> {
        serde_json::from_str::<TokenResponse>(json)
            .unwrap()
            .outcome()
    }

    #[test]
    fn device_flow_handles_pending_slow_down_and_terminal_errors() {
        assert!(matches!(
            outcome(r#"{"error":"authorization_pending"}"#),
            Ok(TokenPoll::Pending)
        ));
        assert!(matches!(
            outcome(r#"{"error":"slow_down"}"#),
            Ok(TokenPoll::SlowDown(None))
        ));
        assert!(matches!(
            outcome(r#"{"error":"slow_down","interval":30}"#),
            Ok(TokenPoll::SlowDown(Some(interval))) if interval == Duration::from_secs(30)
        ));
        assert!(matches!(
            outcome(r#"{"error":"expired_token"}"#),
            Err(EXPIRED)
        ));
        assert!(matches!(
            outcome(r#"{"error":"token_expired"}"#),
            Err(EXPIRED)
        ));
        assert!(matches!(
            outcome(r#"{"error":"access_denied"}"#),
            Err("GitHub authorization was declined. Try again.")
        ));
        assert!(matches!(
            outcome(r#"{"access_token":""}"#),
            Err(UNKNOWN_RESPONSE)
        ));
        assert!(matches!(outcome(r#"{"access_token":"test-token"}"#),
            Ok(TokenPoll::Authorized(token)) if token == "test-token"));
    }

    #[test]
    fn polling_wait_respects_cancellation_and_expiry() {
        let (stop, cancelled) = mpsc::channel();
        assert_eq!(
            wait_for_poll(&cancelled, Duration::from_secs(60), Instant::now()),
            Err(EXPIRED)
        );
        drop(stop);
        assert_eq!(
            wait_for_poll(
                &cancelled,
                Duration::from_secs(60),
                Instant::now() + Duration::from_secs(1)
            ),
            Err(CANCELLED)
        );
    }

    #[test]
    fn avatar_download_requires_the_canonical_github_cdn() {
        assert!(avatar_uri("https://avatars.githubusercontent.com/u/1?v=4").is_some());
        for url in [
            "http://avatars.githubusercontent.com/u/1",
            "https://avatars.githubusercontent.com.evil.test/u/1",
            "https://avatars.githubusercontent.com@evil.test/u/1",
            "https://avatars.githubusercontent.com:8443/u/1",
            "file:///local/image.png",
        ] {
            assert!(avatar_uri(url).is_none(), "{url}");
        }
    }

    #[test]
    fn avatar_validation_rejects_corrupt_and_oversized_images() {
        let encode = |width, height| {
            let mut png = Cursor::new(Vec::new());
            image::DynamicImage::new_rgba8(width, height)
                .write_to(&mut png, image::ImageFormat::Png)
                .unwrap();
            png.into_inner()
        };
        let avatar = checked_avatar(encode(320, 160)).unwrap();
        assert_eq!(avatar.dimensions(), (128, 64));
        assert!(checked_avatar(encode(1025, 1)).is_none());
        assert!(checked_avatar(vec![0; 128]).is_none());
    }

    #[test]
    fn coalesced_wakes_install_a_completed_profile_without_leaving_a_code() {
        let (cancel, _) = mpsc::channel();
        let (send, events) = mpsc::channel();
        let mut account = Account {
            attempt: Some(Attempt {
                _cancel: cancel,
                events,
            }),
            ..Account::default()
        };
        send.send(Event::Code("TEST-CODE".into())).unwrap();
        send.send(Event::Finished(Ok(Profile {
            login: "test".into(),
            avatar: Some(image::RgbaImage::from_pixel(
                1,
                1,
                image::Rgba([1, 2, 3, 255]),
            )),
        })))
        .unwrap();

        let (changed, avatar) = account.poll();
        assert!(changed);
        assert_eq!(avatar.unwrap().into_raw(), [1, 2, 3, 255]);
        assert_eq!(account.login.as_deref(), Some("test"));
        assert!(account.code.is_none());
        assert!(!account.pending());
    }

    #[test]
    fn cancelling_a_login_discards_queued_results_and_clears_code() {
        let (cancel, cancelled) = mpsc::channel();
        let (send, events) = mpsc::channel();
        let mut account = Account {
            attempt: Some(Attempt {
                _cancel: cancel,
                events,
            }),
            ..Account::default()
        };
        send.send(Event::Code("TEST-CODE".into())).unwrap();
        assert!(account.poll().0);
        assert_eq!(account.code.as_deref(), Some("TEST-CODE"));
        send.send(Event::Finished(Ok(Profile {
            login: "test".into(),
            avatar: None,
        })))
        .unwrap();
        account.reset();
        assert_eq!(account.poll(), (false, None));
        assert!(account.login.is_none());
        assert!(account.code.is_none());
        assert_eq!(cancelled.try_recv(), Err(TryRecvError::Disconnected));
    }
}
