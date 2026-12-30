use liup_core::{Finding, UpdateStatus};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::ErrorKind,
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::Duration,
};

pub const INTERVALS: [u16; 5] = [1, 15, 30, 60, 240];

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(default)]
pub struct Settings {
    pub resident: bool,
    pub checks: bool,
    pub minutes: u16,
    pub notifications: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            resident: false,
            checks: false,
            minutes: 30,
            notifications: false,
        }
    }
}

impl Settings {
    pub fn interval(self) -> Duration {
        Duration::from_secs(u64::from(self.minutes) * 60)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub struct Target {
    pub provider: String,
    pub id: String,
    pub scope: String,
    pub version: String,
}

impl Target {
    pub fn from_finding(provider: &str, finding: &Finding) -> Option<Self> {
        if finding.ignored || finding.status != UpdateStatus::UpdateAvailable {
            return None;
        }
        Some(Self {
            provider: provider.into(),
            id: finding.installation.id.clone(),
            scope: finding.installation.scope.clone(),
            version: finding.candidate.clone()?,
        })
    }

    pub fn matches(&self, finding: &Finding) -> bool {
        !finding.ignored
            && finding.status == UpdateStatus::UpdateAvailable
            && self.id == finding.installation.id
            && self.scope == finding.installation.scope
            && finding.candidate.as_deref() == Some(&self.version)
    }
}

pub struct Profile {
    root: PathBuf,
    _lock: File,
    pub settings: Settings,
    pub sent: BTreeSet<Target>,
    pub warning: Option<String>,
    settings_readable: bool,
    pub notifications_readable: bool,
}

impl Profile {
    pub fn open() -> Result<Option<Self>, String> {
        let root = liup_core::state_dir().ok_or("无法确定 LiUp 状态目录")?;
        Self::open_in(root).map_err(|error| format!("无法打开 LiUp 桌面状态目录：{error}"))
    }

    fn open_in(root: PathBuf) -> std::io::Result<Option<Self>> {
        fs::create_dir_all(&root)?;
        let lock = match File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .share_mode(0)
            .open(root.join("desktop.lock"))
        {
            Ok(file) => file,
            Err(error) if matches!(error.raw_os_error(), Some(32 | 33)) => return Ok(None),
            Err(error) => return Err(error),
        };
        let settings = read::<Settings>(&root.join("desktop-v1.json")).and_then(|settings| {
            if INTERVALS.contains(&settings.minutes) {
                Ok(settings)
            } else {
                Err("后台检查周期无效".into())
            }
        });
        let sent = read(&root.join("desktop-notifications-v1.json"));
        let warning = settings
            .as_ref()
            .err()
            .map(|_| "后台设置无法读取，已使用默认设置".into())
            .or_else(|| {
                sent.as_ref()
                    .err()
                    .map(|_| "通知记录无法读取，通知已停用".into())
            });
        Ok(Some(Self {
            root,
            _lock: lock,
            settings_readable: settings.is_ok(),
            notifications_readable: sent.is_ok(),
            settings: settings.unwrap_or_default(),
            sent: sent.unwrap_or_default(),
            warning,
        }))
    }

    pub fn configure(&mut self, settings: Settings) -> Result<(), String> {
        if !self.settings_readable {
            return Err("后台设置文件无法读取，请先检查状态目录中的 desktop-v1.json".into());
        }
        save(&self.root, "desktop-v1.json", &settings)
            .map_err(|error| format!("无法保存后台设置：{error}"))?;
        self.settings = settings;
        Ok(())
    }

    pub fn record(&mut self, target: Target) -> Result<(), String> {
        self.sent.insert(target);
        save(&self.root, "desktop-notifications-v1.json", &self.sent).map_err(|error| {
            self.notifications_readable = false;
            format!("无法保存通知记录，已暂停发出通知：{error}")
        })
    }
}

fn read<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn save(root: &Path, name: &str, value: &impl Serialize) -> std::io::Result<()> {
    // The desktop lock makes this temporary path exclusive to the current process.
    let temporary = root.join("desktop-state.tmp");
    let mut file = File::create(&temporary)?;
    serde_json::to_writer(&mut file, value)?;
    file.sync_all()?;
    drop(file);
    fs::rename(temporary, root.join(name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use liup_core::Installation;

    #[test]
    fn default_opt_in_and_restart_persistence_with_exclusive_profile() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().to_owned();
        let mut owner = Profile::open_in(root.clone()).unwrap().unwrap();
        assert!(
            !owner.settings.resident && !owner.settings.checks && !owner.settings.notifications
        );
        assert!(Profile::open_in(root.clone()).unwrap().is_none());
        let mut settings = owner.settings;
        settings.resident = true;
        settings.checks = true;
        settings.notifications = true;
        settings.minutes = 15;
        owner.configure(settings).unwrap();
        settings.checks = false;
        owner.configure(settings).unwrap();
        let target = Target {
            provider: "sample".into(),
            id: "one".into(),
            scope: "user".into(),
            version: "2".into(),
        };
        owner.record(target.clone()).unwrap();
        drop(owner);
        let reopened = Profile::open_in(root).unwrap().unwrap();
        assert!(
            reopened.settings.resident
                && !reopened.settings.checks
                && reopened.settings.notifications
        );
        assert_eq!(reopened.settings.interval(), Duration::from_secs(900));
        assert!(reopened.sent.contains(&target));
        assert!(!reopened.sent.contains(&Target {
            version: "3".into(),
            ..target
        }));
    }

    #[test]
    fn notification_target_matches_current_instance_scope_and_version_only() {
        let mut finding = Finding {
            installation: Installation {
                id: "one".into(),
                name: "sample".into(),
                scope: "user".into(),
                installed: "1".into(),
            },
            status: UpdateStatus::UpdateAvailable,
            candidate: Some("2".into()),
            detail: None,
            update_action: None,
            ignored: false,
        };
        let target = Target::from_finding("fixture", &finding).unwrap();
        assert!(target.matches(&finding));
        finding.ignored = true;
        assert!(Target::from_finding("fixture", &finding).is_none());
        assert!(!target.matches(&finding));
        finding.ignored = false;
        finding.installation.scope = "global".into();
        assert!(!target.matches(&finding));
        finding.installation.scope = "user".into();
        finding.candidate = Some("3".into());
        assert!(!target.matches(&finding));
    }
}
