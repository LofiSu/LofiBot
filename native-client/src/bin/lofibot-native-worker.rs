#[path = "../media_preview.rs"]
mod media_preview;
#[path = "../worker/local_pty.rs"]
mod local_pty;
#[path = "../worker/native_worker.rs"]
mod native_worker;
#[path = "../worker/project_files.rs"]
mod project_files;
#[path = "../worker/project_git.rs"]
mod project_git;

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() < 2 || args[0] != "--native-worker" || (args.len() - 2) % 2 != 0 {
        eprintln!("Expected --native-worker ROOT [--approved-root PRIMARY]");
        std::process::exit(1);
    }
    let mut approved = Vec::new();
    for pair in args[2..].chunks_exact(2) {
        if pair[0] != "--approved-root" {
            eprintln!("Unknown worker startup argument");
            std::process::exit(1);
        }
        approved.push(std::path::PathBuf::from(&pair[1]));
    }
    if let Err(error) = native_worker::run(std::path::Path::new(&args[1]), &approved) {
        eprintln!("LofiBot worker: {error}");
        std::process::exit(1);
    }
}
