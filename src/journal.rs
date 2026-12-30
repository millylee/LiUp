//! A single writer owns update.lock through validation, execution and verification.
//! Readers see either the previous or the new snapshot, never a truncated journal.
use crate::{
    Host, ProviderReport, ProviderStatus, UpdateAction, UpdateRequest, UpdateResult,
    UpdateResultStatus as Status, UpdateStatus,
    update_lock::{lock_updates, state_dir},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    io::{ErrorKind, Write},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    pub items: Vec<UpdateRequest>,
    #[serde(default)]
    pub retry_of: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub time: u64,
    pub request: UpdateRequest,
    pub result: UpdateResult,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Batch {
    pub id: u64,
    pub retry_of: Option<u64>,
    pub records: Vec<Record>,
}

impl Batch {
    pub fn retry(&self) -> Option<Plan> {
        let items: Vec<_> = self
            .records
            .iter()
            .filter(|r| r.result.status == Status::Failed)
            .map(|r| r.request.clone())
            .collect();
        (!items.is_empty()).then_some(Plan {
            items,
            retry_of: Some(self.id),
        })
    }
}

#[derive(Hash, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Ignore {
    provider: String,
    id: String,
    scope: String,
    version: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    ignored: HashSet<Ignore>,
    batches: Vec<Batch>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn dir() -> Result<std::path::PathBuf, String> {
    state_dir().ok_or_else(|| "无法确定状态目录".into())
}
impl Journal {
    fn load() -> Result<Self, String> {
        match fs::read(dir()?.join("journal-v1.json")) {
            Ok(b) => {
                serde_json::from_slice(&b).map_err(|e| format!("历史文件损坏，已停止写入：{e}"))
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(format!("无法读取历史：{e}")),
        }
    }
    fn save(&self) -> Result<(), String> {
        let base = dir()?;
        let tmp = base.join(format!(".journal-{}-{}.tmp", std::process::id(), now()));
        let mut file = fs::File::create_new(&tmp).map_err(|e| e.to_string())?;
        let result = (|| -> std::io::Result<()> {
            file.write_all(&serde_json::to_vec(self)?)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, base.join("journal-v1.json"))
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result.map_err(|e| format!("无法保存历史，请重新核实安装状态：{e}"))
    }
}

pub fn history() -> Result<Vec<Batch>, String> {
    let mut batches = Journal::load()?.batches;
    batches.reverse();
    Ok(batches)
}

pub(super) fn known_version(s: &str) -> bool {
    !matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "" | "unknown" | "latest" | "未知" | "最新" | "n/a" | "-" | "?"
    )
}

pub(super) fn mark_ignored(report: &mut ProviderReport) -> Result<(), String> {
    let ignored = Journal::load()?.ignored;
    if !ignored.is_empty() {
        for row in &mut report.items {
            if row.status == UpdateStatus::UpdateAvailable
                && let Some(version) = &row.candidate
            {
                row.ignored = ignored.contains(&Ignore {
                    provider: report.provider.clone(),
                    id: row.installation.id.clone(),
                    scope: row.installation.scope.clone(),
                    version: version.clone(),
                });
            }
        }
    }
    Ok(())
}

pub fn is_ignored_version(
    provider: &str,
    id: &str,
    scope: &str,
    version: &str,
) -> Result<bool, String> {
    Ok(Journal::load()?.ignored.contains(&Ignore {
        provider: provider.into(),
        id: id.into(),
        scope: scope.into(),
        version: version.into(),
    }))
}

fn failed(s: impl Into<String>) -> UpdateResult {
    UpdateResult::new(Status::Failed, s)
}
impl Host {
    pub fn set_ignore(
        &self,
        r: &UpdateRequest,
        ignore: bool,
        timeout: Duration,
    ) -> Result<(), String> {
        let _guard = lock_updates().map_err(|e| e.detail)?;
        let mut state = Journal::load()?;
        let scan = self.scan(Some(&r.provider), timeout)?;
        let valid = scan
            .providers
            .iter()
            .filter(|p| p.status == ProviderStatus::Ok)
            .any(|p| {
                p.items.iter().any(|f| {
                    let i = &f.installation;
                    i.id == r.id
                        && i.name == r.name
                        && i.scope == r.scope
                        && i.installed == r.expected_installed
                        && f.status == UpdateStatus::UpdateAvailable
                        && f.candidate.as_ref() == Some(&r.expected_candidate)
                        && matches!(f.update_action,Some(UpdateAction::Run{mode}) if mode==r.mode)
                })
            });
        if !valid {
            return Err("安装或候选已变化，无法修改忽略状态".into());
        }
        let key = Ignore {
            provider: r.provider.clone(),
            id: r.id.clone(),
            scope: r.scope.clone(),
            version: r.expected_candidate.clone(),
        };
        if ignore {
            state.ignored.insert(key);
        } else {
            state.ignored.remove(&key);
        }
        state.save()
    }

    pub fn update(
        &self,
        r: &UpdateRequest,
        timeout: Duration,
        phase: impl Fn(&str),
    ) -> UpdateResult {
        match self.execute(
            &Plan {
                items: vec![r.clone()],
                retry_of: None,
            },
            timeout,
            |_, p, _| phase(p),
            true,
        ) {
            Ok(batch) => batch.records.into_iter().next().unwrap().result,
            Err(e) => e,
        }
    }

    pub fn batch(
        &self,
        plan: &Plan,
        timeout: Duration,
        progress: impl Fn(usize, &str, Option<&UpdateResult>),
    ) -> Result<Batch, UpdateResult> {
        self.execute(plan, timeout, progress, false)
    }

    fn execute(
        &self,
        plan: &Plan,
        timeout: Duration,
        progress: impl Fn(usize, &str, Option<&UpdateResult>),
        legacy_single: bool,
    ) -> Result<Batch, UpdateResult> {
        let _guard = lock_updates()?;
        let mut state = Journal::load().map_err(failed)?;
        let mut unique = HashSet::new();
        if plan.items.is_empty()
            || plan.items.iter().any(|r| {
                !unique.insert((&r.provider, &r.id))
                    || (!legacy_single && (r.scope.trim().is_empty() || r.name.trim().is_empty()))
                    || r.provider.trim().is_empty()
                    || r.id.trim().is_empty()
                    || !known_version(&r.expected_candidate)
                    || !known_version(&r.expected_installed)
            })
        {
            return Err(failed("更新计划为空、重复或实例与版本信息不完整"));
        }
        if let Some(id) = plan.retry_of
            && state
                .batches
                .iter()
                .find(|b| b.id == id)
                .and_then(Batch::retry)
                .as_ref()
                != Some(plan)
        {
            return Err(failed("重试仅允许原批次的失败项"));
        }
        let id = now().max(state.batches.last().map_or(1, |b| b.id.saturating_add(1)));
        state.batches.push(Batch {
            id,
            retry_of: plan.retry_of,
            records: Vec::new(),
        });
        for (index, r) in plan.items.iter().enumerate() {
            // Reserve a durable, non-retryable record before the provider can mutate anything.
            state.batches.last_mut().unwrap().records.push(Record {
                time: now(),
                request: r.clone(),
                result: UpdateResult::new(Status::Unverified, "执行中或上次执行中断，请复查"),
            });
            state.save().map_err(failed)?;
            let result = self.update_locked(r, timeout, |p| progress(index, p, None));
            let record = state
                .batches
                .last_mut()
                .unwrap()
                .records
                .last_mut()
                .unwrap();
            record.result = result.clone();
            state
                .save()
                .map_err(|e| UpdateResult::new(Status::Unverified, e))?;
            progress(index, "done", Some(&result));
        }
        Ok(state.batches.pop().unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_failed_records_can_retry() {
        let request = UpdateRequest {
            provider: "test".into(),
            id: "user".into(),
            scope: "local".into(),
            name: "test".into(),
            expected_installed: "1".into(),
            expected_candidate: "2".into(),
            mode: crate::UpdateMode::Exact,
        };
        let records = [
            Status::Updated,
            Status::Unverified,
            Status::AlreadyCurrent,
            Status::Stale,
            Status::Failed,
            Status::RestartRequired,
        ]
        .into_iter()
        .map(|status| Record {
            time: 1,
            request: request.clone(),
            result: UpdateResult::new(status, ""),
        })
        .collect();
        let batch = Batch {
            id: 42,
            retry_of: None,
            records,
        };
        assert_eq!(
            batch.retry(),
            Some(Plan {
                items: vec![request],
                retry_of: Some(42)
            })
        );
    }
    #[test]
    fn reject_placeholder_versions() {
        for s in ["UNKNOWN", " ? ", "最新", "n/a"] {
            assert!(!known_version(s));
        }
    }
}
