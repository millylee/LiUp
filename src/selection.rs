use liup_core::command::selection_command;
use liup_core::{
    Host, ProviderStatus, UpdateAction, UpdateRequest, UpdateResult, UpdateResultStatus,
    UpdateStatus,
};
use std::time::Duration;

pub enum Selection {
    Request(UpdateRequest),
    Finished(UpdateResult),
}

pub fn resolve(
    host: &Host,
    name: Option<&str>,
    provider: Option<&str>,
    id: Option<&str>,
    timeout: Duration,
) -> Result<Selection, String> {
    if name.is_none() && id.is_none() {
        return Err("请指定软件名称，或使用 --provider 和 --id 选择安装实例。".into());
    }
    if id.is_some() && provider.is_none() {
        return Err("安装 ID 只在所属渠道内唯一，请同时指定 --provider。".into());
    }

    let report = host.scan(provider, timeout).map_err(|e| printable(&e))?;
    if provider.is_none() && report.has_errors() {
        let mut problems = report.diagnostics.clone();
        problems.extend(
            report
                .providers
                .iter()
                .filter(|p| p.status == ProviderStatus::Error)
                .map(|p| format!("{}: {}", p.provider, p.detail)),
        );
        return Err(format!(
            "未能检查所有渠道，无法确认唯一安装。请用 --provider 指定渠道。\n{}",
            problems
                .iter()
                .map(|p| printable(p))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    let mut matches = Vec::new();
    for channel in &report.providers {
        if channel.status != ProviderStatus::Ok {
            if provider.is_some() {
                return Err(format!(
                    "无法检查 {}：{}",
                    channel.provider,
                    printable(&channel.detail)
                ));
            }
            continue;
        }
        for finding in &channel.items {
            let item = &finding.installation;
            if name.is_none_or(|n| item.name.eq_ignore_ascii_case(n))
                && id.is_none_or(|i| i == item.id)
            {
                matches.push((&channel.provider, finding));
            }
        }
    }
    let (source, finding) = match matches.as_slice() {
        [] => {
            return Err(format!(
                "未找到匹配的安装实例：{}",
                printable(id.or(name).unwrap_or_default())
            ));
        }
        [single] => *single,
        _ => {
            let mut message = "找到多个安装实例，请按渠道和安装位置选择：".to_string();
            // Matches are grouped by provider in the scan report.
            for group in matches.chunk_by(|a, b| a.0 == b.0) {
                for (source, finding) in group {
                    let item = &finding.installation;
                    let by_name = group.len() == 1
                        && !item.name.starts_with('-')
                        && !item.name.chars().any(char::is_control);
                    let command = selection_command(
                        source,
                        if by_name { &item.name } else { &item.id },
                        by_name,
                    );
                    message.push_str(&format!(
                        "\n  {} · {} {} ({})\n    {command}",
                        source,
                        printable(&item.name),
                        printable(&item.installed),
                        printable(&item.scope)
                    ));
                }
            }
            return Err(message);
        }
    };
    let item = &finding.installation;
    if let (UpdateStatus::UpdateAvailable, Some(UpdateAction::Run { mode }), Some(candidate)) =
        (finding.status, &finding.update_action, &finding.candidate)
    {
        return Ok(Selection::Request(UpdateRequest {
            provider: source.clone(),
            name: item.name.clone(),
            scope: item.scope.clone(),
            id: item.id.clone(),
            expected_installed: item.installed.clone(),
            expected_candidate: candidate.clone(),
            mode: *mode,
        }));
    }
    let (status, detail) = match (&finding.status, &finding.update_action) {
        (UpdateStatus::Current, _) => (UpdateResultStatus::AlreadyCurrent, "已是渠道最新版"),
        (_, Some(UpdateAction::Blocked { reason })) => {
            (UpdateResultStatus::Failed, reason.as_str())
        }
        (UpdateStatus::UpdateAvailable, _) => {
            (UpdateResultStatus::Failed, "该渠道仅提供此软件的版本检测")
        }
        _ => (
            UpdateResultStatus::Unverified,
            finding
                .detail
                .as_deref()
                .unwrap_or("该渠道未能确认可更新版本"),
        ),
    };
    Ok(Selection::Finished(UpdateResult {
        status,
        detail: format!("{} ({source})：{detail}", item.name),
        installed: Some(item.installed.clone()),
    }))
}

fn printable(text: &str) -> String {
    text.replace(char::is_control, "�")
}
