//! Fixed, policy-free entry point. The versioned app owns the update policy.
use std::{
    env, io,
    process::{Command, ExitCode},
};

fn launch() -> io::Result<ExitCode> {
    let root = env::current_exe()?.parent().unwrap().to_owned();
    let app = root.join("app");
    let mut args = env::args_os().skip(1).peekable();
    let mut child = if args.peek().is_some_and(|arg| arg == "self-update") {
        args.next();
        // Never resolve node.exe from the caller's working directory.
        let node = env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|p| p.is_absolute())
            .map(|p| p.join("node.exe"))
            .find(|p| p.is_file())
            .ok_or_else(|| io::Error::other("需要 PATH 中的 Node.js 24"))?;
        let mut c = Command::new(node);
        c.env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .arg(app.join("maintenance/self-update.mjs"));
        c
    } else {
        Command::new(app.join("liup.exe"))
    };
    let status = child.args(args).status()?;
    Ok(ExitCode::from(
        status
            .code()
            .and_then(|n| u8::try_from(n).ok())
            .unwrap_or(1),
    ))
}

fn main() -> ExitCode {
    launch().unwrap_or_else(|e| {
        eprintln!("LiUp 启动失败，请检查依赖或重新运行安装器恢复。{e}");
        ExitCode::FAILURE
    })
}
