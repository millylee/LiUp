use liup_core::{Host, ProviderStatus, ScanReport, UpdateResult, UpdateResultStatus, UpdateStatus};
use serde::Serialize;
use std::io::{self, IsTerminal, Write};
use unicode_width::UnicodeWidthStr;

pub fn wants_json(requested: bool) -> bool {
    requested || !io::stdout().is_terminal()
}

pub fn json(value: &impl Serialize) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, value)?;
    writeln!(out)
}

// Plugin names and other fields can contain CJK characters or terminal controls.
fn cell(value: &str) -> String {
    value
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

fn table<const N: usize>(headers: [&str; N], rows: Vec<[String; N]>) -> io::Result<()> {
    let mut widths = headers.map(UnicodeWidthStr::width);
    for row in &rows {
        for (width, value) in widths.iter_mut().zip(row) {
            *width = (*width).max(value.width());
        }
    }
    let mut out = io::stdout().lock();
    for row in std::iter::once(headers.map(String::from)).chain(rows) {
        for (i, value) in row.iter().enumerate() {
            write!(out, "{value}")?;
            if i + 1 < N {
                let pad = widths[i] - value.width() + 2;
                write!(out, "{:pad$}", "")?;
            }
        }
        writeln!(out)?;
    }
    Ok(())
}

pub fn plugins(host: &Host) -> io::Result<()> {
    for diagnostic in host.diagnostics() {
        eprintln!("{}", cell(diagnostic));
    }
    if host.plugins().is_empty() {
        return writeln!(io::stdout().lock(), "未发现插件");
    }
    table(
        ["插件 ID", "类型"],
        host.plugins()
            .iter()
            .map(|p| [cell(&p.id), cell(&p.kind)])
            .collect(),
    )
}

pub fn scan(report: &ScanReport) -> io::Result<()> {
    for diagnostic in &report.diagnostics {
        eprintln!("{}", cell(diagnostic));
    }
    let mut rows = Vec::new();
    for provider in &report.providers {
        if provider.status != ProviderStatus::Ok {
            eprintln!("{}: {}", cell(&provider.provider), cell(&provider.detail));
        }
        for item in &provider.items {
            let status = if item.ignored {
                "已忽略"
            } else {
                match item.status {
                    UpdateStatus::UpdateAvailable => "可更新",
                    UpdateStatus::Current => "已是最新",
                    UpdateStatus::NotReported => "渠道未报告",
                    UpdateStatus::Unknown => "未知",
                }
            };
            rows.push([
                cell(&item.installation.name),
                cell(&provider.provider),
                cell(&item.installation.id),
                cell(&item.installation.scope),
                cell(&item.installation.installed),
                cell(item.candidate.as_deref().unwrap_or("—")),
                status.to_owned(),
            ]);
        }
    }
    if rows.is_empty() {
        return writeln!(io::stdout().lock(), "没有检测到软件");
    }
    table(
        [
            "软件",
            "渠道",
            "实例 ID",
            "范围",
            "已装版本",
            "候选版本",
            "状态",
        ],
        rows,
    )
}

pub fn update(result: &UpdateResult) -> io::Result<()> {
    let status = match result.status {
        UpdateResultStatus::Updated => "已更新",
        UpdateResultStatus::AlreadyCurrent => "已是最新",
        UpdateResultStatus::RestartRequired => "需要重启",
        UpdateResultStatus::Stale => "安装信息已变化",
        UpdateResultStatus::Failed => "更新失败",
        UpdateResultStatus::Unverified => "更新结果待核实",
        UpdateResultStatus::Busy => "正在进行其他更新",
    };
    let mut out = io::stdout().lock();
    write!(out, "{status}")?;
    if let Some(version) = &result.installed {
        write!(out, "  {}", cell(version))?;
    }
    writeln!(out, "  {}", cell(&result.detail))
}
