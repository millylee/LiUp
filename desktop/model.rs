use liup_core::{
    Batch, Finding, Installation, ProviderReport, ProviderStatus, ScanEvent, UpdateAction,
    UpdateRequest, UpdateStatus,
};
use std::collections::BTreeMap;

#[derive(Default, Clone, Copy, PartialEq)]
pub enum Phase {
    #[default]
    Idle,
    Queued,
    Reading,
    Checking,
    Ready,
    Error,
    Missing,
}

#[derive(Default)]
pub struct Channel {
    pub phase: Phase,
    pub old: bool,
    pub items: Vec<Finding>,
    pub detail: String,
    search: Vec<String>,
}

impl Channel {
    fn replace(&mut self, items: Vec<Finding>) {
        self.search = items
            .iter()
            .map(|f| {
                let i = &f.installation;
                format!(
                    "{} {} {} {} {}",
                    i.name,
                    i.scope,
                    i.id,
                    i.installed,
                    f.candidate.as_deref().unwrap_or_default()
                )
                .to_lowercase()
            })
            .collect();
        self.items = items;
        self.old = false;
    }

    fn inventory(&mut self, items: Vec<Installation>) {
        self.phase = Phase::Checking;
        self.replace(
            items
                .into_iter()
                .map(|installation| Finding {
                    ignored: false,
                    installation,
                    status: UpdateStatus::Unknown,
                    candidate: None,
                    detail: None,
                    update_action: None,
                })
                .collect(),
        );
    }

    fn finish(&mut self, report: ProviderReport) {
        self.phase = match report.status {
            ProviderStatus::Ok => Phase::Ready,
            ProviderStatus::Unavailable => Phase::Missing,
            ProviderStatus::Error => Phase::Error,
        };
        self.detail = report.detail;
        if self.phase == Phase::Ready || !report.items.is_empty() {
            self.replace(report.items);
        } else {
            self.old = !self.items.is_empty();
        }
    }

    pub fn label(&self) -> String {
        if self.old && matches!(self.phase, Phase::Missing | Phase::Error) {
            return "上次结果 · 重试".into();
        }
        match self.phase {
            Phase::Idle => "未扫描".into(),
            Phase::Queued => "等待中".into(),
            Phase::Reading => "读取清单".into(),
            Phase::Checking => format!("检查版本 · {}", self.items.len()),
            Phase::Ready => format!("{} 项安装", self.items.len()),
            Phase::Error => "检查失败".into(),
            Phase::Missing => "不可用".into(),
        }
    }
}

#[derive(Default, Clone, Copy, PartialEq)]
pub enum Filter {
    #[default]
    All,
    Updates,
    Issues,
}

#[derive(Default)]
pub struct Session {
    pub channels: BTreeMap<String, Channel>,
    pub diagnostics: Vec<String>,
    pub active: Option<String>,
    pub selected: Option<(String, String)>,
    pub query: String,
    pub filter: Filter,
    pub rows: Vec<(String, usize)>,
    pub busy: bool,
    pub progress: String,
    pub error: Option<String>,
    pub history: Vec<Batch>,
    pub generation: u64,
    scope: Option<String>,
    total: usize,
    finished: usize,
    failed: usize,
}

impl Session {
    pub fn filter_rows(&mut self) {
        self.rows.clear();
        for (id, c) in &self.channels {
            if self.active.as_ref().is_some_and(|a| a != id) {
                continue;
            }
            for (idx, item) in c.items.iter().enumerate() {
                if !c.search[idx].contains(&self.query) {
                    continue;
                }
                let include = match self.filter {
                    Filter::All => true,
                    Filter::Updates => {
                        !item.ignored && item.status == UpdateStatus::UpdateAvailable
                    }
                    Filter::Issues => {
                        c.old
                            || matches!(
                                item.status,
                                UpdateStatus::Unknown | UpdateStatus::NotReported
                            )
                            || matches!(item.update_action, Some(UpdateAction::Blocked { .. }))
                    }
                };
                if include {
                    self.rows.push((id.clone(), idx));
                }
            }
        }
    }

    pub fn clear_hidden_selection(&mut self) {
        if let Some((id, key)) = &self.selected
            && !self.rows.iter().any(|(provider, n)| {
                provider == id && &self.channels[provider].items[*n].installation.id == key
            })
        {
            self.selected = None;
        }
    }

    pub fn current(&self) -> Option<(&str, &Channel, &Finding)> {
        let (id, key) = self.selected.as_ref()?;
        let c = self.channels.get(id)?;
        let item = c.items.iter().find(|x| &x.installation.id == key)?;
        Some((id, c, item))
    }

    pub fn request(&self) -> Option<UpdateRequest> {
        let (id, c, f) = self.current()?;
        if self.busy
            || c.old
            || c.phase != Phase::Ready
            || f.status != UpdateStatus::UpdateAvailable
        {
            return None;
        }
        let Some(UpdateAction::Run { mode }) = f.update_action else {
            return None;
        };
        Some(UpdateRequest {
            provider: id.to_string(),
            name: f.installation.name.clone(),
            scope: f.installation.scope.clone(),
            id: f.installation.id.clone(),
            expected_installed: f.installation.installed.clone(),
            expected_candidate: f.candidate.clone()?,
            mode,
        })
    }

    pub fn begin(&mut self, scope: Option<String>) -> bool {
        if self.busy {
            return false;
        }
        self.busy = true;
        self.generation += 1;
        self.scope = scope;
        self.error = None;
        self.finished = 0;
        self.failed = 0;
        self.total = 0;
        self.progress = "正在读取插件…".into();
        for (id, c) in &mut self.channels {
            if self.scope.as_ref().is_none_or(|s| s == id) {
                c.phase = Phase::Queued;
                c.old = !c.items.is_empty();
            }
        }
        true
    }

    pub fn event(&mut self, event: ScanEvent) {
        match event {
            ScanEvent::ScanStarted {
                providers,
                diagnostics,
                ..
            } => {
                self.diagnostics = diagnostics;
                self.total = providers.len();
                if self.scope.is_none() {
                    self.channels.retain(|id, _| providers.contains(id));
                    if self.active.as_ref().is_some_and(|a| !providers.contains(a)) {
                        self.active = None
                    }
                }
                for id in providers {
                    self.channels.entry(id).or_default().phase = Phase::Queued;
                }
            }
            ScanEvent::ProviderStarted { provider } => {
                self.channels.entry(provider).or_default().phase = Phase::Reading
            }
            ScanEvent::ProviderInventory { provider, items } => {
                self.channels.entry(provider).or_default().inventory(items)
            }
            ScanEvent::ProviderFinished { provider } => {
                self.finished += 1;
                self.failed += usize::from(provider.status != ProviderStatus::Ok);
                self.channels
                    .entry(provider.provider.clone())
                    .or_default()
                    .finish(provider);
            }
            ScanEvent::ScanFinished => {}
        }
        self.progress = format!("本轮已检查 {} / {} 个渠道", self.finished, self.total);
    }

    pub fn end(&mut self, result: Result<(), String>) {
        self.busy = false;
        if let Err(err) = result {
            for (id, c) in &mut self.channels {
                if self.scope.as_ref().is_none_or(|s| s == id) {
                    c.phase = Phase::Error;
                    c.old = !c.items.is_empty();
                    c.detail = err.clone();
                }
            }
            self.progress = "刷新失败 · 请重新扫描".into();
            self.error = Some(err);
        } else if self.failed > 0 {
            self.progress = format!(
                "{} 个渠道异常或不可用 · 选择渠道查看详情并重试",
                self.failed
            );
        } else if self.total == 0 {
            self.progress = "未发现渠道 · 请检查插件目录".into();
        } else {
            self.progress = format!("已完成 · {} 个渠道", self.total);
        }
        if self.current().is_none() {
            self.selected = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use liup_core::UpdateMode;

    fn fixture() -> Session {
        let mut session = Session::default();
        assert!(session.begin(None));
        for provider in ["scoop", "winget"] {
            let mode = if provider == "scoop" {
                UpdateMode::Latest
            } else {
                UpdateMode::Exact
            };
            let items = ["user", "global"].map(|scope| Finding {
                ignored: false,
                installation: Installation {
                    id: scope.into(),
                    name: "jj".into(),
                    scope: scope.into(),
                    installed: "1".into(),
                },
                status: UpdateStatus::UpdateAvailable,
                candidate: Some("2".into()),
                detail: None,
                update_action: Some(if scope == "user" {
                    UpdateAction::Run { mode }
                } else {
                    UpdateAction::Blocked {
                        reason: "全局".into(),
                    }
                }),
            });
            session.event(ScanEvent::ProviderFinished {
                provider: ProviderReport {
                    provider: provider.into(),
                    items: items.into(),
                    status: ProviderStatus::Ok,
                    detail: "test".into(),
                },
            });
        }
        session.end(Ok(()));
        session.selected = Some(("scoop".into(), "user".into()));
        session
    }

    #[test]
    fn selection_is_by_provider_and_instance_not_display_name() {
        let mut s = fixture();
        assert_eq!(s.request().unwrap().mode, UpdateMode::Latest);
        s.selected = Some(("winget".into(), "user".into()));
        assert_eq!(s.request().unwrap().mode, UpdateMode::Exact);
        s.selected = Some(("winget".into(), "global".into()));
        assert!(s.request().is_none());
        s.query = "global".into();
        s.filter_rows();
        assert_eq!(s.rows.len(), 2);
        s.active = Some("scoop".into());
        s.filter_rows();
        assert_eq!(s.rows.len(), 1);
    }

    #[test]
    fn partial_retry_never_unlocks_another_failed_partition() {
        let mut s = fixture();
        assert!(s.begin(None));
        assert!(s.request().is_none());
        assert!(!s.begin(None));
        s.end(Err("offline".into()));
        assert!(s.current().is_some() && s.request().is_none());
        assert!(s.begin(Some("winget".into())));
        s.event(ScanEvent::ProviderFinished {
            provider: ProviderReport {
                provider: "winget".into(),
                status: ProviderStatus::Ok,
                items: vec![],
                detail: String::new(),
            },
        });
        s.end(Ok(()));
        assert!(s.current().is_some() && s.request().is_none());
        assert!(s.begin(Some("scoop".into())));
    }
}
