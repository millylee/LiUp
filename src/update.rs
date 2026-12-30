use super::{
    Host, Installation, PROTOCOL, Plugin, ProviderStatus, UpdateStatus, launch_target,
    read_inventory, scan_provider, transport,
};

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::time::Duration;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UpdateMode {
    Exact,
    Latest,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum UpdateAction {
    Run { mode: UpdateMode },
    Blocked { reason: String },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateRequest {
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub name: String,
    pub provider: String,
    pub id: String,
    pub expected_installed: String,
    pub expected_candidate: String,
    pub mode: UpdateMode,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateResultStatus {
    Updated,
    AlreadyCurrent,
    Stale,
    Failed,
    Unverified,
    RestartRequired,
    Busy,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct UpdateResult {
    pub status: UpdateResultStatus,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed: Option<String>,
}

impl UpdateResult {
    pub(crate) fn new(status: UpdateResultStatus, detail: impl Into<String>) -> Self {
        Self {
            status,
            detail: detail.into(),
            installed: None,
        }
    }
    fn observed(mut self, item: Option<&Installation>) -> Self {
        self.installed = item.map(|item| item.installed.clone());
        self
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ProviderStatusAfterUpdate {
    Completed,
    AlreadyCurrent,
    Failed,
    Stale,
    Unverified,
    RestartRequired,
}

#[derive(Deserialize)]
struct ProviderResult {
    status: ProviderStatusAfterUpdate,
    detail: Option<String>,
}

fn target_version_installed(
    plugin: &Plugin,
    request: &UpdateRequest,
    candidate: &str,
    observed: Option<&Installation>,
    timeout: Duration,
) -> bool {
    let Some(row) = observed else {
        return false;
    };
    if row.installed == candidate {
        return true;
    }
    if request.mode != UpdateMode::Latest || row.installed == request.expected_installed {
        return false;
    }
    // The channel may have advanced during installation. Let it compare the actual version.
    let fresh = scan_provider(plugin, timeout);
    fresh.status == ProviderStatus::Ok
        && fresh.items.iter().any(|f| {
            f.installation.id == row.id
                && f.installation.scope == row.scope
                && f.installation.installed == row.installed
                && f.status == UpdateStatus::Current
        })
}

impl Host {
    /// Revalidate the selected installation, run exactly one provider update,
    /// then verify the same instance. Scan timeouts only apply to read operations.
    pub(super) fn update_locked(
        &self,
        request: &UpdateRequest,
        read_timeout: Duration,
        phase: impl Fn(&str),
    ) -> UpdateResult {
        use UpdateResultStatus::*;
        if [
            &request.provider,
            &request.id,
            &request.expected_installed,
            &request.expected_candidate,
        ]
        .iter()
        .any(|s| s.trim().is_empty())
        {
            return UpdateResult::new(Failed, "更新请求缺少渠道、安装 ID 或版本");
        }
        let Some(plugin) = self
            .plugins
            .iter()
            .find(|p| p.kind == "provider" && p.id == request.provider)
        else {
            return UpdateResult::new(Failed, "找不到所选的渠道插件");
        };
        phase("checking");
        let report = scan_provider(plugin, read_timeout);
        if report.status != ProviderStatus::Ok {
            return UpdateResult::new(Failed, report.detail);
        }
        let Some(finding) = report
            .items
            .iter()
            .find(|f| f.installation.id == request.id)
        else {
            return UpdateResult::new(Stale, "找不到原先的安装记录，请刷新列表");
        };
        let item = &finding.installation;
        if (!request.scope.is_empty() && request.scope != item.scope)
            || (!request.name.is_empty() && request.name != item.name)
        {
            return UpdateResult::new(Stale, "安装范围或名称已变化，请重新选择");
        }
        if finding.ignored {
            return UpdateResult::new(Stale, "此版本已忽略").observed(Some(item));
        }
        if item.installed == request.expected_candidate
            && item.installed != request.expected_installed
        {
            return UpdateResult::new(AlreadyCurrent, "此安装已达到所选版本").observed(Some(item));
        }
        let allowed = matches!(finding.update_action, Some(UpdateAction::Run { mode }) if mode == request.mode);
        if item.installed != request.expected_installed
            || finding.status != UpdateStatus::UpdateAvailable
            || !allowed
        {
            let detail = match &finding.update_action {
                Some(UpdateAction::Blocked { reason }) => reason.as_str(),
                _ => "安装版本或可用操作已变化，请刷新列表",
            };
            return UpdateResult::new(Stale, detail).observed(Some(item));
        }
        let candidate = finding
            .candidate
            .as_deref()
            .expect("validated update candidate");
        if request.mode == UpdateMode::Exact && candidate != request.expected_candidate {
            return UpdateResult::new(Stale, "目标版本已变化，请确认新的版本").observed(Some(item));
        }
        let target = match launch_target(plugin) {
            Ok(t) => t,
            Err(e) => return UpdateResult::new(Failed, e),
        };
        let args = json!({"protocol":PROTOCOL,"operation":"update","item":item,"mode":request.mode,"expectedCandidate":candidate});
        phase("updating");
        let response = transport::invoke_update(&target.0, &target.1, &args).and_then(|v| {
            if let Some(e) = v.get("error").and_then(|e| e.as_str()) {
                return Err(e.to_owned());
            }
            serde_json::from_value::<ProviderResult>(v).map_err(|e| e.to_string())
        });
        phase("verifying");
        let inventory = read_inventory(&target, read_timeout);
        let observed = inventory.as_ref().ok().and_then(|rows| {
            rows.iter()
                .find(|i| i.id == item.id && i.scope == item.scope)
        });
        let response = match response {
            Ok(r) => r,
            Err(e) => {
                return UpdateResult::new(Unverified, format!("渠道未返回可靠结果：{e}"))
                    .observed(observed);
            }
        };
        let detail = response.detail.filter(|s| !s.trim().is_empty());
        let result = match response.status {
            ProviderStatusAfterUpdate::RestartRequired => UpdateResult::new(
                RestartRequired,
                detail.as_deref().unwrap_or("渠道报告需要重启"),
            ),
            ProviderStatusAfterUpdate::Failed => {
                UpdateResult::new(Failed, detail.as_deref().unwrap_or("渠道更新失败"))
            }
            ProviderStatusAfterUpdate::Stale => UpdateResult::new(
                Stale,
                detail.as_deref().unwrap_or("安装信息已变化，请刷新列表"),
            ),
            ProviderStatusAfterUpdate::Unverified => {
                UpdateResult::new(Unverified, detail.as_deref().unwrap_or("无法确认安装结果"))
            }
            ProviderStatusAfterUpdate::Completed | ProviderStatusAfterUpdate::AlreadyCurrent => {
                if target_version_installed(plugin, request, candidate, observed, read_timeout) {
                    let status =
                        if matches!(response.status, ProviderStatusAfterUpdate::AlreadyCurrent) {
                            AlreadyCurrent
                        } else {
                            Updated
                        };
                    UpdateResult::new(status, detail.as_deref().unwrap_or("已核实安装版本"))
                } else {
                    UpdateResult::new(
                        Unverified,
                        "更新命令已结束，尚未核实目标安装版本，请重新扫描",
                    )
                }
            }
        };
        result.observed(observed)
    }
}
