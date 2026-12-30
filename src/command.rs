fn shell_arg(value: &str) -> String {
    if value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
        && !value.is_empty()
    {
        return value.to_owned();
    }
    #[cfg(windows)]
    let escaped: String = value.chars().fold(String::new(), |mut out, c| {
        // PowerShell also treats typographic single quotes as string delimiters.
        if matches!(c, '\'' | '\u{2018}'..='\u{201b}') {
            out.push('\'');
        }
        out.push(c);
        out
    });
    #[cfg(not(windows))]
    let escaped = value.replace('\'', "'\\''");
    format!("'{escaped}'")
}

pub fn selection_command(provider: &str, value: &str, by_name: bool) -> String {
    if value.chars().any(char::is_control) {
        return "此实例标识含控制字符，可在 Web 面板中按安装位置选择。".into();
    }
    let args = |value: String| {
        if by_name {
            format!("update {value} --provider {provider}")
        } else {
            format!("update --provider {provider} --id {value}")
        }
    };
    // Windows PowerShell 5.1 drops embedded quotes when invoking native programs.
    // Passing one Windows command line to Start-Process works in both 5.1 and 7+.
    #[cfg(windows)]
    if value.contains('"') || (value.ends_with('\\') && value.contains(char::is_whitespace)) {
        let quoted = windows_arg(value);
        return format!(
            "Start-Process -Wait -NoNewWindow liup -ArgumentList {}",
            shell_arg(&args(quoted))
        );
    }
    format!("liup {}", args(shell_arg(value)))
}

#[cfg(windows)]
fn windows_arg(value: &str) -> String {
    let mut quoted = String::from("\"");
    let mut slashes = 0;
    for c in value.chars() {
        if c == '\\' {
            slashes += 1;
            continue;
        }
        let count = if c == '"' { 2 * slashes + 1 } else { slashes };
        quoted.extend(std::iter::repeat_n('\\', count));
        quoted.push(c);
        slashes = 0;
    }
    quoted.extend(std::iter::repeat_n('\\', 2 * slashes));
    quoted.push('"');
    quoted
}

/// Include the exact catalog and executable even when the shell has another
/// installation on PATH. Start-Process needs one native Windows argument line.
#[cfg(windows)]
pub fn powershell_update(
    binary: &std::path::Path,
    root: &std::path::Path,
    provider: &str,
    id: &str,
) -> Option<String> {
    let binary = binary.to_str()?;
    let root = root.to_str()?;
    if [binary, root, provider, id]
        .iter()
        .any(|v| v.chars().any(char::is_control))
    {
        return None;
    }
    let args = format!(
        "--plugin-dir {} update --provider {} --id {}",
        windows_arg(root),
        windows_arg(provider),
        windows_arg(id)
    );
    Some(format!(
        "Start-Process -Wait -NoNewWindow -FilePath {} -ArgumentList {}",
        shell_arg(binary),
        shell_arg(&args)
    ))
}
