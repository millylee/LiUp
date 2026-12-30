#[cfg(windows)]
mod install;
#[cfg(windows)]
mod package;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    use std::process::ExitCode;
    let args: Vec<_> = std::env::args().skip(1).collect();
    let quiet = args.iter().any(|arg| arg == "--silent");
    let result = install::run(&args);
    let code = match result {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("LiUp: {e:#}");
            ExitCode::FAILURE
        }
    };
    if !quiet {
        println!("按 Enter 关闭");
        let _ = std::io::stdin().read_line(&mut String::new());
    }
    code
}

#[cfg(not(windows))]
fn main() {
    std::process::exit(1)
}
