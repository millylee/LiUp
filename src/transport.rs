use command_group::{CommandGroup, GroupChild};
use serde_json::Value;
use std::{
    io::{Read, Write},
    path::Path,
    process::{Command, ExitStatus, Stdio},
    sync::mpsc::{self, Receiver, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

const MESSAGE_LIMIT: usize = 8 * 1024 * 1024;

pub(crate) fn invoke(
    entry: &Path,
    args: &[String],
    request: &Value,
    timeout: Duration,
) -> Result<Value, String> {
    invoke_with_deadline(
        entry,
        args,
        request,
        Some(
            Instant::now()
                .checked_add(timeout)
                .ok_or("invalid timeout")?,
        ),
    )
}

// A package manager may be waiting for the OS installer or user approval.
// The scan watchdog must never interrupt installation halfway through.
pub(crate) fn invoke_update(
    entry: &Path,
    args: &[String],
    request: &Value,
) -> Result<Value, String> {
    invoke_with_deadline(entry, args, request, None)
}

fn invoke_with_deadline(
    entry: &Path,
    args: &[String],
    request: &Value,
    deadline: Option<Instant>,
) -> Result<Value, String> {
    if !entry.is_absolute() {
        return Err("plugin executable must be an absolute path".into());
    }
    let mut bytes = serde_json::to_vec(request).map_err(|error| error.to_string())?;
    bytes.push(b'\n');
    if bytes.len() > MESSAGE_LIMIT {
        return Err("plugin request exceeds the 8 MiB limit".into());
    }
    let mut command = Command::new(entry);
    command
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut builder = command.group();
    #[cfg(windows)]
    builder
        .kill_on_drop(deadline.is_some())
        .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = builder
        .spawn()
        .map_err(|error| format!("could not start plugin: {error}"))?;
    let (status, output) = exchange(&mut child, bytes, deadline).inspect_err(|_| {
        if deadline.is_none() {
            let _ = child.inner().wait();
            return;
        }
        // A descendant may still own one of the pipes. At this point the
        // leader has not been reaped and its group ID cannot be reused.
        if child.kill().is_ok() {
            let _ = child.inner().wait();
        } else {
            let _ = child.inner().try_wait();
        }
    })?;
    if !status.success() {
        return Err(format!("plugin exited with {status}"));
    }
    let response: Value =
        serde_json::from_slice(&output).map_err(|error| format!("invalid plugin JSON: {error}"))?;
    if !response.is_object() {
        return Err("expected one plugin response object".into());
    }
    Ok(response)
}

fn exchange(
    child: &mut GroupChild,
    request: Vec<u8>,
    deadline: Option<Instant>,
) -> Result<(ExitStatus, Vec<u8>), String> {
    let mut stdin = child
        .inner()
        .stdin
        .take()
        .ok_or("plugin stdin unavailable")?;
    let stdout = child
        .inner()
        .stdout
        .take()
        .ok_or("plugin stdout unavailable")?;
    let (written, writer) = mpsc::channel();
    thread::Builder::new()
        .name("plugin-stdin".into())
        .spawn(move || {
            let result = stdin
                .write_all(&request)
                .map_err(|error| format!("plugin stdin: {error}"));
            drop(stdin);
            let _ = written.send(result);
        })
        .map_err(|error| error.to_string())?;
    let (read, reader) = mpsc::channel();
    thread::Builder::new()
        .name("plugin-stdout".into())
        .spawn(move || {
            let mut output = Vec::new();
            let mut stdout = stdout;
            let result = stdout
                .by_ref()
                .take(MESSAGE_LIMIT as u64 + 1)
                .read_to_end(&mut output)
                .map_err(|error| format!("plugin stdout: {error}"))
                .and_then(|size| {
                    if size > MESSAGE_LIMIT {
                        if deadline.is_none() {
                            // Drain oversized installer output so it can still exit normally.
                            let _ = std::io::copy(&mut stdout, &mut std::io::sink());
                        }
                        Err("plugin output exceeds the 8 MiB limit".into())
                    } else {
                        Ok(output)
                    }
                });
            let _ = read.send(result);
        })
        .map_err(|error| error.to_string())?;

    let output = receive(reader, deadline)?;
    receive(writer, deadline)?;
    let Some(deadline) = deadline else {
        return child
            .inner()
            .wait()
            .map(|status| (status, output))
            .map_err(|e| e.to_string());
    };
    loop {
        if let Some(status) = child
            .inner()
            .try_wait()
            .map_err(|error| error.to_string())?
        {
            return Ok((status, output));
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("plugin timed out")?;
        thread::sleep(Duration::from_millis(10).min(remaining));
    }
}

fn receive<T>(rx: Receiver<Result<T, String>>, deadline: Option<Instant>) -> Result<T, String> {
    let Some(deadline) = deadline else {
        return rx
            .recv()
            .map_err(|_| "plugin I/O worker stopped".to_owned())?;
    };
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|error| match error {
            RecvTimeoutError::Timeout => "plugin timed out",
            RecvTimeoutError::Disconnected => "plugin I/O worker stopped",
        })?
}

#[cfg(test)]
mod tests {
    use super::invoke;
    use serde_json::{Value, json};
    use std::{
        env,
        path::PathBuf,
        time::{Duration, Instant},
    };

    fn node() -> PathBuf {
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .map(|dir| dir.join(name))
            .find(|path| path.is_file())
            .expect("Node.js is required for subprocess protocol tests")
            .canonicalize()
            .unwrap()
    }

    fn run(js: &str, req: Value, timeout: Duration) -> Result<Value, String> {
        invoke(&node(), &["-e".into(), js.into()], &req, timeout)
    }

    #[test]
    fn round_trips_a_request_larger_than_a_pipe() {
        let request = json!({ "value": "出色".repeat(32768) });
        let js = r"const s=require('fs').readFileSync(0,'utf8'); if (!s.endsWith('\n')) process.exit(9); process.stdout.write(JSON.stringify(JSON.parse(s)))";
        assert_eq!(
            run(js, request.clone(), Duration::from_secs(10)).unwrap(),
            request
        );
    }

    #[test]
    fn rejects_invalid_protocol_and_unsuccessful_exit() {
        for js in [
            "console.log('noise')",
            "console.log('{} {}')",
            "console.log('[]')",
            "console.log('{}');process.exitCode=2",
        ] {
            assert!(run(js, json!({}), Duration::from_secs(10)).is_err(), "{js}");
        }
    }

    #[test]
    fn limits_plugin_output() {
        let err = run(
            "process.stdout.write(' '.repeat(9*1024*1024))",
            json!({}),
            Duration::from_secs(10),
        )
        .unwrap_err();
        assert!(err.contains("limit"), "{err}");
    }

    #[test]
    fn times_out_a_plugin_waiting_for_its_descendant() {
        let js = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'inherit'});";
        let start = Instant::now();
        let err = run(js, json!({}), Duration::from_millis(700)).unwrap_err();
        assert!(err.contains("timed out"), "{err}");
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
