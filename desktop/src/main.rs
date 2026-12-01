#![forbid(unsafe_code)]

mod discovery;
mod local_pty;
mod native_worker;
mod project_files;
mod project_git;

#[derive(Debug)]
enum ViewEvent {
    CleanupFinished,
}

#[derive(Default)]
struct CloseHandshake {
    deadline: Option<std::time::Instant>,
    finished: bool,
}
impl CloseHandshake {
    fn begin(&mut self, now: std::time::Instant) -> bool {
        if self.deadline.is_some() {
            return false;
        }
        self.deadline = Some(now + std::time::Duration::from_secs(5));
        true
    }
    fn acknowledge(&mut self) {
        if self.deadline.is_some() {
            self.finished = true;
        }
    }
    fn should_exit(&self, now: std::time::Instant) -> bool {
        self.finished || self.deadline.is_some_and(|deadline| now >= deadline)
    }
}

fn cleanup_message(message: &str) -> bool {
    message == "lofibot-view-closed"
}

fn main() {
    if let Err(error) = run() {
        eprintln!("LofiBot desktop: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--native-worker") {
        if args.len() < 2 || (args.len() - 2) % 2 != 0 || args.len() > 258 {
            return Err("Expected --native-worker ROOT [--approved-root PRIMARY]".into());
        }
        let mut approved = Vec::new();
        for pair in args[2..].chunks_exact(2) {
            if pair[0] != "--approved-root" {
                return Err("Unknown worker startup argument".into());
            }
            approved.push(std::path::PathBuf::from(&pair[1]));
        }
        return native_worker::run(std::path::Path::new(&args[1]), &approved).map_err(Into::into);
    }
    if !args.is_empty() {
        return Err("Unknown desktop argument".into());
    }
    let connection = discovery::discover()?;
    let event_loop = tao::event_loop::EventLoopBuilder::<ViewEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let window = tao::window::WindowBuilder::new()
        .with_title("LofiBot")
        .with_inner_size(tao::dpi::LogicalSize::new(1200.0, 760.0))
        .with_min_inner_size(tao::dpi::LogicalSize::new(800.0, 600.0))
        .build(&event_loop)?;
    let navigation = connection.clone();
    let ipc_origin = connection.clone();
    let builder = wry::WebViewBuilder::new()
        .with_url(connection.bootstrap_url().as_str())
        .with_navigation_handler(move |url| navigation.allows(&url))
        .with_ipc_handler(move |request| {
            // The sole IPC capability acknowledges a requested view close. It
            // exposes no backend, filesystem, command or profile operations.
            if cleanup_message(request.body()) && ipc_origin.allows(&request.uri().to_string()) {
                let _ = proxy.send_event(ViewEvent::CleanupFinished);
            }
        })
        .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny);
    #[cfg(target_os = "macos")]
    let webview = builder.build(&window)?;
    #[cfg(target_os = "linux")]
    let webview = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().ok_or("Missing GTK container")?)?
    };
    let mut close = CloseHandshake::default();
    event_loop.run(move |event, _, control| {
        let now = std::time::Instant::now();
        match event {
            tao::event::Event::WindowEvent {
                event: tao::event::WindowEvent::CloseRequested,
                ..
            } => {
                if close.begin(now) {
                    // The shared page saves its final draft and disposes its
                    // views before sending the exact acknowledgement above.
                    let _ = webview.evaluate_script(
                        "window.dispatchEvent(new Event('lofibot-close-request'))",
                    );
                }
            }
            tao::event::Event::UserEvent(ViewEvent::CleanupFinished) => close.acknowledge(),
            _ => {}
        }
        *control = if close.should_exit(now) {
            tao::event_loop::ControlFlow::Exit
        } else if let Some(deadline) = close.deadline {
            tao::event_loop::ControlFlow::WaitUntil(deadline)
        } else {
            tao::event_loop::ControlFlow::Wait
        };
    });
}

#[cfg(test)]
mod close_tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn close_requests_dispatch_once_and_wait_for_page_cleanup() {
        let now = Instant::now();
        let mut close = CloseHandshake::default();
        close.acknowledge(); // Unsolicited page messages cannot close a view.
        assert!(!close.should_exit(now));
        assert!(close.begin(now));
        assert!(!close.begin(now + Duration::from_secs(1)));
        assert!(!close.should_exit(now + Duration::from_secs(4)));
        close.acknowledge();
        assert!(close.should_exit(now + Duration::from_secs(4)));
        close.acknowledge();
        assert!(!close.begin(now + Duration::from_secs(4)));
    }

    #[test]
    fn stalled_page_exits_at_original_deadline_even_after_repeated_close() {
        let now = Instant::now();
        let mut close = CloseHandshake::default();
        assert!(close.begin(now));
        assert!(!close.begin(now + Duration::from_secs(4)));
        assert!(!close.should_exit(now + Duration::from_millis(4999)));
        assert!(close.should_exit(now + Duration::from_secs(5)));
        assert_eq!(close.deadline, Some(now + Duration::from_secs(5)));
    }

    #[test]
    fn ipc_accepts_only_the_exact_close_acknowledgement() {
        assert!(cleanup_message("lofibot-view-closed"));
        for value in [
            "",
            "close",
            "lofibot-view-closed\n",
            "{\"type\":\"lofibot-view-closed\"}",
            "run /bin/sh",
        ] {
            assert!(!cleanup_message(value));
        }
    }
}
