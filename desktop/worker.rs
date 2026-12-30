use async_channel::{Receiver, Sender};
use liup_core::{Batch, Host, Plan, ScanEvent, UpdateRequest, history};
use std::{path::PathBuf, thread, time::Duration};

pub enum Job {
    Discover,
    Scan(Option<String>),
    Update(Plan),
    Ignore(UpdateRequest, bool),
}

pub enum Message {
    Catalog(Vec<String>, Vec<String>),
    Scan(ScanEvent),
    Phase(String),
    History(Vec<Batch>),
    End(Result<(), String>),
}

const TIMEOUT: Duration = Duration::from_secs(90);

// Each run owns its channel. Dropping the view also drops the receiver, so a
// detached scan cannot write into a newer session or block on a full queue.
pub fn start(root: PathBuf, job: Job) -> Receiver<Message> {
    let (tx, rx) = async_channel::bounded(8);
    let done = tx.clone();
    let spawned = thread::Builder::new()
        .name("liup-session".into())
        .spawn(move || {
            let result = run(root, job, &tx);
            let _ = tx.send_blocking(Message::End(result));
        });
    if let Err(error) = spawned {
        let _ = done.try_send(Message::End(Err(error.to_string())));
    }
    rx
}

fn run(root: PathBuf, job: Job, tx: &Sender<Message>) -> Result<(), String> {
    let host = Host::load(&root)?;
    let send = |message| {
        tx.send_blocking(message)
            .map_err(|_| "窗口已关闭".to_string())
    };
    send(Message::History(history()?))?;
    let (scanner, scope) = match job {
        Job::Discover => {
            let ids = host
                .plugins()
                .iter()
                .filter(|p| p.kind == "provider")
                .map(|p| p.id.clone())
                .collect();
            return send(Message::Catalog(ids, host.diagnostics().to_vec()));
        }
        Job::Scan(provider) => (host, provider),
        Job::Ignore(request, value) => {
            host.set_ignore(&request, value, TIMEOUT)?;
            (Host::load(&root)?, Some(request.provider))
        }
        Job::Update(plan) => {
            let result = host.batch(&plan, TIMEOUT, |index, phase, record| {
                let label = match phase {
                    "checking" => "复核",
                    "updating" => "更新",
                    "verifying" => "验证",
                    _ => "完成",
                };
                let _ = send(Message::Phase(format!(
                    "{} / {} · {} {}",
                    index + 1,
                    plan.items.len(),
                    label,
                    plan.items[index].provider
                )));
                if record.is_some()
                    && let Ok(rows) = history()
                {
                    let _ = send(Message::History(rows));
                }
            });
            result.map_err(|r| r.detail)?;
            (
                Host::load(&root)?,
                if plan.items.len() == 1 {
                    Some(plan.items[0].provider.clone())
                } else {
                    None
                },
            )
        }
    };
    scanner.scan_stream(scope.as_deref(), TIMEOUT, |event| {
        send(Message::Scan(event.clone()))
    })?;
    Ok(())
}
