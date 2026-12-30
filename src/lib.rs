//! Shared plugin catalog and update scanner for all LiUp frontends.
mod catalog;
mod journal;
pub use journal::{Batch, Plan, Record, history, is_ignored_version};
pub mod command;
mod stream;
mod transport;
mod update;
mod update_lock;
pub use update::{UpdateAction, UpdateMode, UpdateRequest, UpdateResult, UpdateResultStatus};
pub use update_lock::state_dir;

pub use catalog::{Plugin, PluginApi};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    env,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
pub use stream::ScanEvent;

pub const PROTOCOL: u32 = 1;

/// Installed CLI (including its Web child) and the directly started desktop
/// share this handle for their entire lifetime, including time in the tray.
#[cfg(windows)]
pub fn installation_lease(desktop: bool) -> std::io::Result<Option<std::fs::File>> {
    use std::os::windows::fs::OpenOptionsExt;
    let exe = env::current_exe()?;
    let Some(app) = exe.ancestors().nth(if desktop { 3 } else { 1 }) else {
        return Ok(None);
    };
    if !app.join(".liup-install.json").try_exists()? {
        return Ok(None);
    }
    std::fs::File::options()
        .read(true)
        .share_mode(1)
        .open(app.parent().unwrap().join(".liup-lock"))
        .map(Some)
        .map_err(|_| {
            std::io::Error::other("LiUp 正在切换版本或安装不完整，请稍后重试或重新运行安装器")
        })
}

pub struct Host {
    directory: PathBuf,
    plugins: Vec<Plugin>,
    diagnostics: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Installation {
    pub id: String,
    pub name: String,
    pub installed: String,
    pub scope: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStatus {
    UpdateAvailable,
    Current,
    NotReported,
    Unknown,
}

#[derive(Clone, Debug, Serialize)]
pub struct Finding {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ignored: bool,
    #[serde(flatten)]
    pub installation: Installation,
    pub status: UpdateStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(rename = "updateAction", skip_serializing_if = "Option::is_none")]
    pub update_action: Option<UpdateAction>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ProviderReport {
    pub provider: String,
    pub status: ProviderStatus,
    pub detail: String,
    pub items: Vec<Finding>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderStatus {
    Ok,
    Unavailable,
    Error,
}

#[derive(Debug, Serialize)]
pub struct ScanReport {
    pub protocol: u32,
    pub providers: Vec<ProviderReport>,
    pub diagnostics: Vec<String>,
}

impl ScanReport {
    pub fn has_errors(&self) -> bool {
        !self.diagnostics.is_empty()
            || self
                .providers
                .iter()
                .any(|p| p.status == ProviderStatus::Error)
    }
}

impl Host {
    pub fn load(directory: &Path) -> Result<Self, String> {
        let (plugins, diagnostics) = catalog::discover(directory)?;
        let directory = directory.canonicalize().map_err(|e| e.to_string())?;
        Ok(Self {
            directory,
            plugins,
            diagnostics,
        })
    }

    pub fn plugins(&self) -> &[Plugin] {
        &self.plugins
    }
    pub fn diagnostics(&self) -> &[String] {
        &self.diagnostics
    }

    pub fn scan(
        &self,
        selected: Option<&str>,
        operation_timeout: Duration,
    ) -> Result<ScanReport, String> {
        let providers = self
            .providers(selected)?
            .into_iter()
            .map(|p| scan_provider(p, operation_timeout))
            .collect();
        Ok(ScanReport {
            protocol: PROTOCOL,
            providers,
            diagnostics: self.diagnostics.clone(),
        })
    }

    fn providers(&self, selected: Option<&str>) -> Result<Vec<&Plugin>, String> {
        let providers = self
            .plugins
            .iter()
            .filter(|p| p.kind == "provider")
            .filter(|p| selected.is_none_or(|id| p.id == id))
            .collect::<Vec<_>>();
        if providers.is_empty()
            && let Some(id) = selected
        {
            return Err(format!("provider not found: {id}"));
        }
        Ok(providers)
    }

    /// Launch a trusted frontend with the same catalog and machine API as the CLI.
    pub fn frontend_command(&self, id: &str, binary: &Path) -> Result<Command, String> {
        let plugin = self
            .plugins
            .iter()
            .find(|p| p.id == id && p.kind == "frontend")
            .ok_or_else(|| format!("frontend not found: {id}"))?;
        let (program, args) = launch_target(plugin)?;
        let mut command = Command::new(program);
        command
            .args(args)
            .env("LIUP_BIN", binary)
            .env("LIUP_PLUGIN_DIR", &self.directory);
        Ok(command)
    }
}

fn launch_target(plugin: &Plugin) -> Result<(PathBuf, Vec<String>), String> {
    if plugin.runtime.is_none() {
        return Ok((plugin.entry.clone(), vec![]));
    }
    let node = if cfg!(windows) { "node.exe" } else { "node" };
    let path = env::var_os("PATH").unwrap_or_default();
    let interpreter = env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(node))
        .find(|file| file.is_file())
        .ok_or_else(|| "node runtime missing from PATH".to_owned())?;
    let entry = plugin
        .entry
        .to_str()
        .ok_or("Node plugin path must be UTF-8")?;
    // Rust canonicalization returns verbatim Windows paths. Node's module
    // loader expects an ordinary drive or UNC path for its script argument.
    #[cfg(windows)]
    let entry = if let Some(unc) = entry.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        entry.strip_prefix(r"\\?\").unwrap_or(entry).to_owned()
    };
    let mut args = Vec::new();
    if let Some(api) = plugin.api {
        args.extend([
            "--input-type=module".into(),
            "--eval".into(),
            include_str!("../sdk/node/runner.mjs").into(),
            "--".into(),
        ]);
        if api == PluginApi::NodeProviderV2 {
            args.extend(["--api".into(), "node-provider-v2".into()]);
        }
    }
    args.push(entry.to_owned());
    Ok((interpreter, args))
}

#[derive(Deserialize)]
struct Probe {
    available: bool,
    detail: String,
    can_check: Option<bool>,
    #[serde(default)]
    can_update: bool,
}
#[derive(Deserialize)]
struct Inventory {
    items: Vec<Installation>,
}
#[derive(Deserialize)]
struct Check {
    results: Vec<Outcome>,
}
#[derive(Deserialize)]
struct Outcome {
    id: String,
    status: UpdateStatus,
    candidate: Option<String>,
    detail: Option<String>,
    #[serde(rename = "updateAction")]
    update_action: Option<UpdateAction>,
}

fn call<T: DeserializeOwned>(
    target: &(PathBuf, Vec<String>),
    request: Value,
    timeout: Duration,
) -> Result<T, String> {
    let operation = request["operation"].as_str().unwrap_or("unknown");
    let value = transport::invoke(&target.0, &target.1, &request, timeout)
        .map_err(|error| format!("{operation}: {error}"))?;
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        return Err(format!("{operation}: {error}"));
    }
    serde_json::from_value(value).map_err(|error| format!("{operation}: invalid response: {error}"))
}

fn scan_provider(plugin: &Plugin, timeout: Duration) -> ProviderReport {
    scan_provider_with_inventory(plugin, timeout, |_| true)
}

fn scan_provider_with_inventory(
    plugin: &Plugin,
    timeout: Duration,
    on_inventory: impl FnOnce(&[Installation]) -> bool,
) -> ProviderReport {
    let mut report = ProviderReport {
        provider: plugin.id.clone(),
        status: ProviderStatus::Ok,
        detail: String::new(),
        items: vec![],
    };
    if let Err(error) = collect(plugin, timeout, &mut report, on_inventory) {
        report.status = ProviderStatus::Error;
        report.detail = error;
    }
    report
}

fn collect(
    plugin: &Plugin,
    timeout: Duration,
    report: &mut ProviderReport,
    on_inventory: impl FnOnce(&[Installation]) -> bool,
) -> Result<(), String> {
    let target = launch_target(plugin)?;
    let probe: Probe = call(
        &target,
        json!({"protocol": PROTOCOL, "operation":"probe"}),
        timeout,
    )?;
    report.detail = probe.detail;
    if !probe.available {
        report.status = ProviderStatus::Unavailable;
        return Ok(());
    }
    let items = read_inventory(&target, timeout)?;
    if !on_inventory(&items) || items.is_empty() {
        return Ok(());
    }
    let request = json!({"protocol": PROTOCOL, "operation":"check", "items":items});
    report.items = items
        .into_iter()
        .map(|installation| Finding {
            ignored: false,
            installation,
            status: UpdateStatus::Unknown,
            candidate: None,
            detail: None,
            update_action: None,
        })
        .collect();
    if probe.can_check == Some(false) {
        for item in &mut report.items {
            item.detail = Some(report.detail.clone());
        }
        return Ok(());
    }
    apply_check(&target, request, timeout, report, probe.can_update)?;
    journal::mark_ignored(report)
}

fn read_inventory(
    target: &(PathBuf, Vec<String>),
    timeout: Duration,
) -> Result<Vec<Installation>, String> {
    let inventory: Inventory = call(
        target,
        json!({"protocol": PROTOCOL, "operation":"inventory"}),
        timeout,
    )?;
    let mut ids = HashSet::new();
    for item in &inventory.items {
        if [&item.id, &item.name, &item.installed, &item.scope]
            .iter()
            .any(|s| s.trim().is_empty())
            || !ids.insert(&item.id)
        {
            return Err("inventory: incomplete installation or duplicate id".into());
        }
    }
    Ok(inventory.items)
}

fn apply_check(
    target: &(PathBuf, Vec<String>),
    request: Value,
    timeout: Duration,
    report: &mut ProviderReport,
    can_update: bool,
) -> Result<(), String> {
    let check: Check = call(target, request, timeout)?;
    let mut results = HashMap::new();
    for result in check.results {
        if result.status == UpdateStatus::UpdateAvailable
            && result
                .candidate
                .as_deref()
                .is_none_or(|v| v.trim().is_empty())
        {
            return Err("check: update_available requires a candidate".into());
        }
        if results.insert(result.id.clone(), result).is_some() {
            return Err("check: duplicate installation id".into());
        }
    }
    if results.len() != report.items.len()
        || !report
            .items
            .iter()
            .all(|i| results.contains_key(&i.installation.id))
    {
        return Err("check: result ids do not match inventory".into());
    }
    for item in &mut report.items {
        let result = results.remove(&item.installation.id).expect("validated id");
        item.status = result.status;
        item.candidate = result.candidate;
        item.detail = result.detail;
        item.update_action = match result.update_action {
            Some(action @ UpdateAction::Run { .. })
                if can_update
                    && result.status == UpdateStatus::UpdateAvailable
                    && journal::known_version(&item.installation.installed)
                    && item.candidate.as_deref().is_some_and(|v| {
                        journal::known_version(v) && v != item.installation.installed
                    }) =>
            {
                Some(action)
            }
            Some(action @ UpdateAction::Blocked { .. }) => Some(action),
            _ => None,
        };
    }
    Ok(())
}
