use liup_core::Plugin;
use std::{ffi::OsString, path::PathBuf};

fn non_unicode() -> OsString {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        OsString::from_vec(vec![b'p', 0xff])
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStringExt;
        OsString::from_wide(&[b'p' as u16, 0xd800])
    }
}

#[test]
fn catalog_serializes_paths_as_display_strings() {
    let directory = PathBuf::from(non_unicode());
    let plugin = Plugin {
        id: "native".into(),
        kind: "provider".into(),
        entry: directory.join("entry"),
        runtime: None,
        api: None,
        directory,
    };
    let json = serde_json::to_value(&plugin).unwrap();
    assert_eq!(json["entry"], plugin.entry.to_string_lossy().as_ref());
    assert_eq!(
        json["directory"],
        plugin.directory.to_string_lossy().as_ref()
    );
}

#[cfg(unix)]
#[test]
fn cli_lists_plugins_under_non_unicode_root() {
    use std::{fs, process::Command};
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join(non_unicode());
    let dir = root.join("native");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("entry"), b"").unwrap();
    fs::write(
        dir.join("plugin.json"),
        br#"{"protocol":1,"id":"native","kind":"provider","entry":"entry"}"#,
    )
    .unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_liup"))
        .arg("--plugin-dir")
        .arg(root)
        .args(["plugin", "list", "--json"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let data: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(data["plugins"][0]["id"], "native");
}
