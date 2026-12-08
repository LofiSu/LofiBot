use nsh_platform_macos as platform;

fn main() -> impl std::process::Termination {
    env_logger::init();
    platform::run_app(
        platform::AppSource::Rust(platform::Root::of::<nsh_app_lofibot::App>()),
        platform::AppOptions {
            app_id: "com.lofisu.lofibot.desktop".to_owned(),
            title: "LofiBot".to_owned(),
            size: (1280, 724),
            ..Default::default()
        },
    )
}
