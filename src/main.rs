mod cli;
mod cli_output;
mod selection;

use clap::{CommandFactory, Parser};
use cli::{Cli, Command, PluginCommand, UpdateArgs};
use liup_core::{Host, PROTOCOL, Plan, UpdateRequest, UpdateResultStatus, history};
use serde_json::json;
use std::{
    env,
    error::Error,
    ffi::OsString,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
    time::Duration,
};

const READ_TIMEOUT: Duration = Duration::from_secs(90);
type CliResult = Result<i32, Box<dyn Error>>;

fn stdin_request<T: serde::de::DeserializeOwned>() -> Result<T, Box<dyn Error>> {
    const LIMIT: u64 = 4 * 1024 * 1024;
    let mut input = Vec::new();
    io::stdin().take(LIMIT + 1).read_to_end(&mut input)?;
    if input.len() > LIMIT as usize {
        return Err("update request exceeds 4 MiB".into());
    }
    if input.is_empty() {
        return Err("请指定软件名，例如 liup update jj，或通过标准输入传入 JSON 请求".into());
    }
    Ok(serde_json::from_slice(&input).map_err(|e| format!("invalid update request: {e}"))?)
}

fn update(host: &Host, args: UpdateArgs) -> CliResult {
    let machine = args.stdin || cli_output::wants_json(args.json);
    let selection = if args.stdin {
        selection::Selection::Request(stdin_request()?)
    } else {
        selection::resolve(
            host,
            args.name.as_deref(),
            args.provider.as_deref(),
            args.id.as_deref(),
            READ_TIMEOUT,
        )?
    };
    let result = match selection {
        selection::Selection::Finished(result) => result,
        selection::Selection::Request(request) => host.update(&request, READ_TIMEOUT, |phase| {
            if machine {
                eprintln!("liup-phase:{phase}");
            } else {
                match phase {
                    "checking" => eprintln!("正在复核安装信息…"),
                    "updating" => eprintln!("正在更新软件…"),
                    "verifying" => eprintln!("正在复查安装版本…"),
                    _ => {}
                }
            }
        }),
    };
    if machine {
        cli_output::json(&result)?;
    } else {
        cli_output::update(&result)?;
    }
    Ok(match result.status {
        UpdateResultStatus::Updated
        | UpdateResultStatus::AlreadyCurrent
        | UpdateResultStatus::RestartRequired => 0,
        _ => 2,
    })
}

fn choose(host: &Host, provider: &str, id: &str) -> Result<UpdateRequest, String> {
    match selection::resolve(host, None, Some(provider), Some(id), READ_TIMEOUT)? {
        selection::Selection::Request(r) => Ok(r),
        selection::Selection::Finished(r) => Err(r.detail),
    }
}

fn open_frontend(host: &Host, binary: &Path, id: &str, args: Vec<OsString>) -> CliResult {
    let status = host
        .frontend_command(id, binary)?
        .args(args)
        .status()
        .map_err(|e| format!("frontend {id}: {e}"))?;
    Ok(status.code().unwrap_or(1))
}

fn run() -> CliResult {
    #[cfg(windows)]
    let _lease = if env::args_os().nth(1).is_some_and(|arg| arg == "--version") {
        None
    } else {
        liup_core::installation_lease(false)?
    };
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(message) => {
            // Keep exit code 2 for a valid command with partial or unsuccessful results.
            let code = i32::from(message.use_stderr());
            message.print()?;
            return Ok(code);
        }
    };
    let Some(command) = cli.command else {
        Cli::command().print_help()?;
        return Ok(0);
    };
    if let Command::Update(args) = &command
        && !args.stdin
        && args.name.is_none()
        && args.id.is_none()
    {
        return Err("请指定软件名，例如 liup update jj，或使用 liup update --help 查看用法".into());
    }
    let binary = env::current_exe()?;
    let root = cli
        .plugin_dir
        .or_else(|| env::var_os("LIUP_PLUGIN_DIR").map(PathBuf::from))
        .unwrap_or_else(|| binary.with_file_name("plugins"));
    let host = Host::load(&root)?;
    match command {
        Command::Plugin {
            command: PluginCommand::List(args),
        } => {
            if cli_output::wants_json(args.json) {
                cli_output::json(
                    &json!({"protocol":PROTOCOL, "plugins":host.plugins(), "diagnostics":host.diagnostics()}),
                )?;
            } else {
                cli_output::plugins(&host)?;
            }
            Ok(if host.diagnostics().is_empty() { 0 } else { 2 })
        }
        Command::Scan {
            provider,
            stream,
            json,
        } => {
            let report = if stream {
                let mut out = io::BufWriter::new(io::stdout().lock());
                host.scan_stream(provider.as_deref(), READ_TIMEOUT, |event| {
                    serde_json::to_writer(&mut out, event).map_err(|e| e.to_string())?;
                    out.write_all(b"\n")
                        .and_then(|()| out.flush())
                        .map_err(|e| e.to_string())
                })?
            } else {
                let report = host.scan(provider.as_deref(), READ_TIMEOUT)?;
                if cli_output::wants_json(json) {
                    cli_output::json(&report)?;
                } else {
                    cli_output::scan(&report)?;
                }
                report
            };
            Ok(if report.has_errors() { 2 } else { 0 })
        }
        Command::Update(args) => update(&host, args),
        Command::History { id, .. } => {
            let mut rows = history()?;
            rows.retain(|b| id.is_none_or(|i| i == b.id));
            cli_output::json(&rows)?;
            Ok(0)
        }
        Command::Ignore {
            provider,
            id,
            version,
            remove,
            stdin,
        } => {
            let r = if stdin {
                stdin_request()?
            } else {
                let request = choose(&host, &provider.unwrap(), &id.unwrap())?;
                if Some(&request.expected_candidate) != version.as_ref() {
                    return Err("候选版本不匹配".into());
                }
                request
            };
            host.set_ignore(&r, !remove, READ_TIMEOUT)?;
            cli_output::json(&json!({"ignored":!remove,"item":r}))?;
            Ok(0)
        }
        Command::Batch {
            targets,
            retry,
            confirm,
            ..
        } => {
            if confirm {
                let plan: Plan = stdin_request()?;
                let result = host.batch(&plan, READ_TIMEOUT, |index, phase, result| {
                    eprintln!(
                        "liup-progress:{}",
                        json!({"index":index,"phase":phase,"result":result})
                    );
                });
                match result {
                    Ok(batch) => {
                        cli_output::json(&batch)?;
                        Ok(
                            if batch.records.iter().all(|r| {
                                matches!(
                                    r.result.status,
                                    UpdateResultStatus::Updated
                                        | UpdateResultStatus::AlreadyCurrent
                                        | UpdateResultStatus::RestartRequired
                                )
                            }) {
                                0
                            } else {
                                2
                            },
                        )
                    }
                    Err(err) => {
                        cli_output::json(&err)?;
                        Ok(2)
                    }
                }
            } else {
                let plan = if let Some(id) = retry {
                    history()?
                        .into_iter()
                        .find(|b| b.id == id)
                        .and_then(|b| b.retry())
                        .ok_or("找不到该批次或没有失败项")?
                } else {
                    if targets.is_empty() {
                        return Err("请列出 渠道:安装ID 或指定 --retry 批次号".into());
                    }
                    let mut items = Vec::new();
                    let mut seen = std::collections::HashSet::new();
                    for key in &targets {
                        if !seen.insert(key) {
                            return Err("重复选择".into());
                        }
                        let (provider, id) = key.split_once(':').ok_or("请使用 渠道:安装ID")?;
                        items.push(choose(&host, provider, id)?);
                    }
                    Plan {
                        items,
                        retry_of: None,
                    }
                };
                eprintln!(
                    "请核对实例与范围。exact 锁定所示版本，latest 跟随执行时最新版。将此 JSON 传入 liup batch --stdin --confirm 才会执行。"
                );
                cli_output::json(&plan)?;
                Ok(0)
            }
        }
        Command::Web { port, no_open } => {
            let mut args = Vec::new();
            if let Some(port) = port {
                args.extend(["--port".into(), port.to_string().into()]);
            }
            if no_open {
                args.push("--no-open".into());
            }
            open_frontend(&host, &binary, "web", args)
        }
        Command::Open { frontend, args } => open_frontend(&host, &binary, &frontend, args),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
        Err(message) => {
            eprintln!("liup: {message}");
            ExitCode::FAILURE
        }
    }
}
