#![forbid(unsafe_code)]

mod discovery;
mod local_pty;
mod native_worker;
mod project_files;
mod project_git;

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
    let event_loop = tao::event_loop::EventLoop::new();
    let window = tao::window::WindowBuilder::new()
        .with_title("LofiBot")
        .build(&event_loop)?;
    let navigation = connection.clone();
    let builder = wry::WebViewBuilder::new()
        .with_url(connection.bootstrap_url().as_str())
        .with_navigation_handler(move |url| navigation.allows(&url))
        .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny);
    #[cfg(target_os = "macos")]
    let webview = builder.build(&window)?;
    #[cfg(target_os = "linux")]
    let webview = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().ok_or("Missing GTK container")?)?
    };
    event_loop.run(move |event, _, control| {
        let _keep_alive = &webview;
        *control = tao::event_loop::ControlFlow::Wait;
        if let tao::event::Event::WindowEvent {
            event: tao::event::WindowEvent::CloseRequested,
            ..
        } = event
        {
            *control = tao::event_loop::ControlFlow::Exit;
        }
    });
}
