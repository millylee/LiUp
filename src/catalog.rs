use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum PluginApi {
    #[serde(rename = "node-provider-v1")]
    NodeProviderV1,
    #[serde(rename = "node-provider-v2")]
    NodeProviderV2,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Plugin {
    pub id: String,
    pub kind: String,
    #[serde(serialize_with = "serialize_display_path")]
    pub entry: PathBuf,
    pub runtime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<PluginApi>,
    #[serde(serialize_with = "serialize_display_path")]
    pub directory: PathBuf,
}

// Machine clients address plugins by ID. Path fields in JSON are for display.
fn serialize_display_path<S: serde::Serializer>(
    path: &Path,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&path.to_string_lossy())
}

#[derive(serde::Deserialize)]
struct Manifest {
    id: String,
    kind: String,
    protocol: u32,
    entry: PathBuf,
    runtime: Option<String>,
    api: Option<PluginApi>,
}

/// Discover direct child packages of a user-selected plugin directory.
pub fn discover(root: &Path) -> Result<(Vec<Plugin>, Vec<String>), String> {
    let root = root
        .canonicalize()
        .map_err(|e| format!("{}: {e}", root.display()))?;
    let children = fs::read_dir(&root).map_err(|e| format!("{}: {e}", root.display()))?;
    let mut by_id = BTreeMap::<String, Vec<Plugin>>::new();
    let mut diagnostics = Vec::new();
    for child in children {
        let child = match child {
            Ok(child) => child.path(),
            Err(e) => {
                diagnostics.push(format!("{}: {e}", root.display()));
                continue;
            }
        };
        match read_package(&root, &child) {
            Ok(Some(plugin)) => by_id.entry(plugin.id.clone()).or_default().push(plugin),
            Ok(None) => {}
            Err(e) => diagnostics.push(format!("{}: {e}", child.display())),
        }
    }
    let mut plugins = Vec::new();
    for (id, mut matches) in by_id {
        if matches.len() == 1 {
            plugins.append(&mut matches);
        } else {
            for plugin in matches {
                diagnostics.push(format!(
                    "{}: duplicate plugin id '{id}'",
                    plugin.directory.display()
                ));
            }
        }
    }
    diagnostics.sort();
    Ok((plugins, diagnostics))
}

fn read_package(root: &Path, child: &Path) -> Result<Option<Plugin>, String> {
    if !fs::metadata(child).map_err(|e| e.to_string())?.is_dir() {
        return Ok(None);
    }
    let directory = child.canonicalize().map_err(|e| e.to_string())?;
    if directory.parent() != Some(root) {
        return Err(
            "package directory resolves outside plugin root or is not a direct child".into(),
        );
    }
    let manifest_path = directory.join("plugin.json");
    match fs::symlink_metadata(&manifest_path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(_) => {}
    }
    let manifest_path = contained_file(&directory, &manifest_path)?;
    let file = fs::File::open(manifest_path).map_err(|e| e.to_string())?;
    let manifest: Manifest = serde_json::from_reader(std::io::BufReader::new(file))
        .map_err(|e| format!("invalid plugin.json: {e}"))?;
    if manifest.protocol != 1 {
        return Err(format!("unsupported protocol {}", manifest.protocol));
    }
    let valid_id = manifest
        .id
        .starts_with(|ch: char| ch.is_ascii_alphanumeric())
        && manifest
            .id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"-._".contains(&ch));
    if !valid_id {
        return Err("invalid plugin id".into());
    }
    if !matches!(manifest.kind.as_str(), "provider" | "frontend") {
        return Err(format!("unsupported plugin kind '{}'", manifest.kind));
    }
    if let Some(runtime) = &manifest.runtime
        && runtime != "node"
    {
        return Err(format!("unsupported runtime '{runtime}'"));
    }
    if manifest.api.is_some()
        && (manifest.kind != "provider" || manifest.runtime.as_deref() != Some("node"))
    {
        return Err("a Node provider API requires kind 'provider' and runtime 'node'".into());
    }
    if manifest
        .entry
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err("plugin entry must be a relative path inside the package".into());
    }
    let entry = contained_file(&directory, &directory.join(manifest.entry))?;
    Ok(Some(Plugin {
        id: manifest.id,
        kind: manifest.kind,
        entry,
        runtime: manifest.runtime,
        api: manifest.api,
        directory,
    }))
}

fn contained_file(directory: &Path, path: &Path) -> Result<PathBuf, String> {
    let resolved = path
        .canonicalize()
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if !resolved.starts_with(directory) || !resolved.is_file() {
        return Err(format!(
            "{} must resolve to a file inside the package",
            path.display()
        ));
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::fs;
    use tempfile::tempdir;

    fn manifest(id: &str) -> Value {
        json!({"id":id, "protocol":1, "kind":"provider", "entry":"probe"})
    }

    fn install(root: &Path, name: &str, manifest: Value) -> PathBuf {
        let directory = root.join(name);
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("plugin.json"), manifest.to_string()).unwrap();
        fs::write(directory.join("probe"), []).unwrap();
        directory
    }

    #[test]
    fn reads_only_immediate_packages_and_orders_by_id() {
        let root = tempdir().unwrap();
        let dir = install(root.path(), "a", manifest("zz"));
        let mut frontend = manifest("aa");
        frontend["kind"] = json!("frontend");
        frontend["runtime"] = json!("node");
        install(root.path(), "z", frontend);
        install(&dir, "nested", manifest("ignored"));
        let (plugins, diagnostics) = discover(root.path()).unwrap();
        assert_eq!(diagnostics, Vec::<String>::new());
        assert_eq!(
            plugins.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["aa", "zz"]
        );
        assert_eq!(plugins[0].runtime.as_deref(), Some("node"));
        assert_eq!(plugins[1].entry, dir.join("probe").canonicalize().unwrap());
    }

    #[test]
    fn isolates_invalid_and_duplicate_packages() {
        let root = tempdir().unwrap();
        install(root.path(), "one", manifest("repeated"));
        install(root.path(), "two", manifest("repeated"));
        install(root.path(), "valid", manifest("valid"));
        for (field, value) in [
            ("id", json!("../bad")),
            ("entry", json!("../valid/probe")),
            ("kind", json!("other")),
            ("protocol", json!(2)),
            ("runtime", json!("other")),
        ] {
            let mut invalid = manifest("sample");
            invalid[field] = value;
            install(root.path(), field, invalid);
        }
        let (plugins, diagnostics) = discover(root.path()).unwrap();
        assert_eq!(plugins.len(), 1);
        assert_eq!(plugins[0].id, "valid");
        for folder in ["one", "two", "id", "entry", "kind", "protocol", "runtime"] {
            assert!(
                diagnostics.iter().any(|d| d.contains(folder)),
                "missing diagnostic for {folder}: {diagnostics:?}"
            );
        }
        assert_eq!(discover(root.path()).unwrap().1, diagnostics);
    }

    #[test]
    fn rejects_unsupported_or_incompatible_module_api_without_hiding_valid_plugins() {
        let root = tempdir().unwrap();
        install(root.path(), "legacy", manifest("legacy"));
        for (id, api, kind, runtime) in [
            ("newer", "node-provider-v3", "provider", Some("node")),
            ("frontend", "node-provider-v1", "frontend", Some("node")),
            ("native", "node-provider-v2", "provider", None),
        ] {
            let mut invalid = manifest(id);
            invalid["api"] = json!(api);
            invalid["kind"] = json!(kind);
            invalid["runtime"] = json!(runtime);
            install(root.path(), id, invalid);
        }
        let (plugins, diagnostics) = discover(root.path()).unwrap();
        assert_eq!(plugins.len(), 1);
        assert_eq!(plugins[0].id, "legacy");
        assert_eq!(diagnostics.len(), 3);
        for id in ["newer", "frontend", "native"] {
            assert!(diagnostics.iter().any(|message| message.contains(id)));
        }
    }

    #[test]
    fn missing_root_is_fatal_but_empty_root_is_valid() {
        let root = tempdir().unwrap();
        assert!(discover(&root.path().join("absent")).is_err());
        let (plugins, diagnostics) = discover(root.path()).unwrap();
        assert!(plugins.is_empty() && diagnostics.is_empty());
    }
}
