use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};
use tempfile::tempdir;

fn plugin(root: &Path, id: &str, kind: &str, script: &str) {
    let dir = root.join(id);
    fs::create_dir(&dir).unwrap();
    fs::write(
        dir.join("plugin.json"),
        json!({
            "protocol": 1, "id": id, "kind": kind, "runtime": "node", "entry": "entry.cjs"
        })
        .to_string(),
    )
    .unwrap();
    fs::write(dir.join("entry.cjs"), script).unwrap();
}

fn run(root: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_liup"))
        .arg("--plugin-dir")
        .arg(root)
        .args(args)
        .output()
        .unwrap()
}

const PROVIDER: &str = r#"
const req = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const item = {id:'global:demo', name:'demo', installed:'1.0', scope:'global'};
const reply = {probe:{available:true,detail:'ready'},inventory:{items:[item]},
    check:{results:[{id:item.id,status:'update_available',candidate:'2.0'}]}};
console.log(JSON.stringify(reply[req.operation]));
"#;

fn module_plugin(root: &Path, id: &str, api: &str, source: &str) {
    let dir = root.join(format!("{id} 模块 #1"));
    fs::create_dir(&dir).unwrap();
    fs::write(
        dir.join("plugin.json"),
        json!({
            "protocol": 1, "id":id, "kind":"provider", "runtime":"node",
            "entry":"entry.mjs", "api":api
        })
        .to_string(),
    )
    .unwrap();
    fs::write(dir.join("entry.mjs"), source).unwrap();
}

#[test]
fn stdio_v1_object_and_v2_class_share_one_scan() {
    let root = tempdir().unwrap();
    plugin(root.path(), "legacy", "provider", PROVIDER);
    module_plugin(
        root.path(),
        "object",
        "node-provider-v1",
        r#"
export default {
    async probe() { return {available:true, detail:'ready'}; },
    async inventory() { return [{id:'test', name:'modern', installed:'1', scope:'local'}]; },
    async check(items) { return items.map(({id}) => ({id, status:'update_available', candidate:'2'})); }
};
"#,
    );
    module_plugin(
        root.path(),
        "version-two",
        "node-provider-v2",
        r#"
export default class ToolProvider {
    #scope = 'global';
    getAvailability() { return {available:true, detail:'ready'}; }
    async listInstalledSoftware() { return [{id:'two', name:'tool', installed:'2', scope:this.#scope}]; }
    async checkForUpdates(items) { return items.map(({id}) => ({id, status:'update_available', candidate:'3'})); }
}
"#,
    );
    let catalog = run(root.path(), &["plugin", "list", "--json"]);
    let data: Value = serde_json::from_slice(&catalog.stdout).unwrap();
    assert!(data["plugins"][0].get("api").is_none());
    assert_eq!(data["plugins"][1]["api"], "node-provider-v1");
    assert_eq!(data["plugins"][2]["api"], "node-provider-v2");
    let scan = run(root.path(), &["scan"]);
    assert!(scan.status.success(), "{scan:?}");
    let data: Value = serde_json::from_slice(&scan.stdout).unwrap();
    assert_eq!(data["providers"][0]["items"][0]["candidate"], "2.0");
    assert_eq!(data["providers"][1]["items"][0]["candidate"], "2");
    assert_eq!(data["providers"][2]["items"][0]["candidate"], "3");
}

#[test]
fn inventory_only_class_and_failed_class_are_reported_independently() {
    let root = tempdir().unwrap();
    let inventory = r#"
class InventoryProvider {
    getAvailability() { return {available:true, detail:'local software records'}; }
    listInstalledSoftware() { return [{id:'x', name:'x', installed:'1', scope:'local'}]; }
}
"#;
    let failing = r#"
export default class OfflineProvider extends InventoryProvider {
    checkForUpdates() { throw Object.assign(new Error('source offline'), {name:'ProviderError'}); }
}
"#;
    module_plugin(
        root.path(),
        "inventory",
        "node-provider-v2",
        &format!("{inventory}\nexport default InventoryProvider;"),
    );
    module_plugin(
        root.path(),
        "broken",
        "node-provider-v2",
        &format!("{inventory}\n{failing}"),
    );
    let out = run(root.path(), &["scan"]);
    assert_eq!(out.status.code(), Some(2), "{out:?}");
    let report: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(report["providers"][0]["status"], "error");
    assert_eq!(report["providers"][0]["detail"], "check: source offline");
    assert_eq!(report["providers"][0]["items"][0]["status"], "unknown");
    assert_eq!(report["providers"][1]["status"], "ok");
    assert_eq!(report["providers"][1]["items"][0]["status"], "unknown");
    assert_eq!(
        report["providers"][1]["items"][0]["detail"],
        "local software records"
    );
}

#[test]
fn scan_keeps_healthy_results_and_bad_provider_inventory() {
    let root = tempdir().unwrap();
    plugin(root.path(), "ok", "provider", PROVIDER);
    plugin(
        root.path(),
        "broken",
        "provider",
        &PROVIDER.replace("id:item.id", "id:'extra'"),
    );
    let out = run(root.path(), &["scan"]);
    assert_eq!(out.status.code(), Some(2), "{out:?}");
    let report: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(report["protocol"], 1);
    assert_eq!(report["providers"][0]["status"], "error");
    assert_eq!(report["providers"][0]["items"][0]["status"], "unknown");
    assert_eq!(report["providers"][1]["items"][0]["candidate"], "2.0");
    assert!(
        run(root.path(), &["scan", "--provider", "ok"])
            .status
            .success()
    );
    assert!(
        !run(root.path(), &["scan", "--provider", "missing"])
            .status
            .success()
    );
}

#[test]
fn streaming_scan_flushes_inventory_and_other_results_while_a_check_is_pending() {
    use std::{
        io::{BufRead, BufReader},
        process::Stdio,
    };
    let root = tempdir().unwrap();
    let slow = PROVIDER.replace(
        "console.log(JSON.stringify(reply[req.operation]));",
        r#"
const fs = require('node:fs');
const gate = require('node:path').join(__dirname, 'release');
function send() { console.log(JSON.stringify(reply[req.operation])); }
if (req.operation !== 'check' || fs.existsSync(gate)) send();
else {
  const watcher = fs.watch(__dirname, () => { if (fs.existsSync(gate)) finish(); });
  const timeout = setTimeout(() => { watcher.close(); process.exitCode = 1; }, 10000);
  function finish() { clearTimeout(timeout); watcher.close(); send(); }
  if (fs.existsSync(gate)) finish();
}"#,
    );
    plugin(root.path(), "a-slow", "provider", &slow);
    plugin(root.path(), "b-fast", "provider", PROVIDER);
    plugin(
        root.path(),
        "c-broken",
        "provider",
        &PROVIDER.replace("id:item.id", "id:'unrecognized'"),
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_liup"))
        .arg("--plugin-dir")
        .arg(root.path())
        .args(["scan", "--stream"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut events = vec![];
    let mut reports = vec![];
    let mut slow_inventory = false;
    let mut fast_finished = false;
    let release = root.path().join("a-slow/release");
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let event: Value = serde_json::from_str(&line.unwrap()).unwrap();
        match event["type"].as_str() {
            Some("provider_inventory") if event["provider"] == "a-slow" => {
                assert_eq!(event["items"][0]["installed"], "1.0");
                assert!(event["items"][0].get("status").is_none());
                slow_inventory = true;
            }
            Some("provider_finished") => {
                let result = &event["provider"];
                if result["provider"] == "b-fast" {
                    fast_finished = true;
                }
                if result["provider"] == "a-slow" {
                    assert!(
                        release.exists(),
                        "slow check finished before gate release: {result}"
                    );
                }
                reports.push(result.clone());
            }
            _ => {}
        }
        if slow_inventory && fast_finished && !release.exists() {
            fs::write(&release, b"").unwrap();
        }
        events.push(event);
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(2), "{output:?}");
    assert_eq!(
        events.first().unwrap(),
        &json!({"type":"scan_started","providers":["a-slow","b-fast","c-broken"],"protocol":1,"diagnostics":[]})
    );
    assert_eq!(events.last().unwrap(), &json!({"type":"scan_finished"}));
    reports.sort_by_key(|report| report["provider"].as_str().unwrap().to_owned());
    let normal = run(root.path(), &["scan"]);
    assert_eq!(normal.status.code(), output.status.code());
    assert_eq!(
        json!(reports),
        serde_json::from_slice::<Value>(&normal.stdout).unwrap()["providers"]
    );
    assert!(
        run(root.path(), &["scan", "--stream", "--provider", "b-fast"])
            .status
            .success()
    );
}

#[test]
fn inventory_only_provider_skips_check_and_explains_unknown_version_status() {
    let root = tempdir().unwrap();
    plugin(
        root.path(),
        "older",
        "provider",
        &PROVIDER
            .replace(
                "available:true,detail:'ready'",
                "available:true,can_check:false,detail:'inventory only'",
            )
            .replace(
                "console.log(JSON.stringify",
                "if (req.operation === 'check') process.exit(5); console.log(JSON.stringify",
            ),
    );
    let out = run(root.path(), &["scan"]);
    assert!(out.status.success(), "{out:?}");
    let data: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(data["providers"][0]["items"][0]["status"], "unknown");
    assert_eq!(data["providers"][0]["items"][0]["detail"], "inventory only");
}

#[test]
fn independent_frontend_reads_same_catalog_through_host() {
    let root = tempdir().unwrap();
    plugin(root.path(), "ok", "provider", PROVIDER);
    plugin(
        root.path(),
        "shell",
        "frontend",
        r#"
const cp = require('child_process');
if (!process.env.LIUP_BIN || !process.env.LIUP_PLUGIN_DIR) throw Error('frontend environment mismatch');
const data = cp.execFileSync(process.env.LIUP_BIN, ['plugin','list','--json'], {encoding:'utf8'});
const scan = cp.execFileSync(process.env.LIUP_BIN, ['scan','--provider','ok','--json'], {encoding:'utf8'});
console.log(JSON.stringify({catalog:JSON.parse(data),report:JSON.parse(scan),arg:process.argv[2]}));
"#,
    );
    let out = run(root.path(), &["open", "shell", "--", "a b"]);
    assert!(out.status.success(), "{out:?}");
    let value: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(value["arg"], "a b");
    assert_eq!(
        value["report"]["providers"][0]["items"][0]["status"],
        "update_available"
    );
    assert_eq!(value["catalog"]["plugins"].as_array().unwrap().len(), 2);
}

#[test]
fn single_update_revalidates_and_verifies_the_selected_instance() {
    use std::{io::Write, process::Stdio};
    let root = tempdir().unwrap();
    let plugins = root.path().join("plugins");
    fs::create_dir(&plugins).unwrap();
    module_plugin(
        &plugins,
        "example",
        "node-provider-v2",
        r#"
import fs from 'node:fs';
const file = new URL('version', import.meta.url);
const flag = new URL('skip-write', import.meta.url);
export default class {
  getAvailability() { return {available:true,detail:'test'}; }
  listInstalledSoftware() { return [{id:'id', name:fs.existsSync(file)?'renamed demo':'demo', scope:'local', installed:fs.existsSync(file)?fs.readFileSync(file,'utf8'):'1'}]; }
  checkForUpdates(items) { return items.map(({id})=>({id,status:'update_available',candidate:'2',updateAction:{mode:'exact'}})); }
  updateSoftware({item,expectedCandidate,mode}) {
    if (item.installed!=='1'||expectedCandidate!=='2'||mode!=='exact') throw Error('bad request');
    if (!fs.existsSync(flag)) fs.writeFileSync(file, expectedCandidate);
    return {status:'completed'};
  }
}
"#,
    );
    let scan = run(&plugins, &["scan"]);
    let report: Value = serde_json::from_slice(&scan.stdout).unwrap();
    assert_eq!(
        report["providers"][0]["items"][0]["updateAction"]["mode"],
        "exact"
    );
    let update = |expected: &str, mode: &str| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_liup"));
        command
            .arg("--plugin-dir")
            .arg(&plugins)
            .arg("update")
            .arg("--stdin")
            .env("LIUP_STATE_DIR", root.path().join("state"));
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let request = json!({"provider":"example","id":"id","expectedInstalled":"1","expectedCandidate":expected,"mode":mode});
        child
            .stdin
            .take()
            .unwrap()
            .write_all(request.to_string().as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        let prefix = "liup-phase:";
        assert!(
            String::from_utf8_lossy(&output.stderr)
                .lines()
                .any(|line| line == format!("{prefix}checking")),
            "{output:?}"
        );
        serde_json::from_slice::<Value>(&output.stdout)
            .unwrap_or_else(|err| panic!("{err}: {output:?}"))
    };
    assert_eq!(update("9", "exact")["status"], "stale");
    assert_eq!(update("2", "latest")["status"], "stale");
    let flag = plugins.join("example 模块 #1/skip-write");
    fs::write(&flag, b"").unwrap();
    assert_eq!(update("2", "exact")["status"], "unverified");
    fs::remove_file(flag).unwrap();
    let done = update("2", "exact");
    assert_eq!(done["status"], "updated", "{done}");
    assert_eq!(done["installed"], "2");
    assert_eq!(update("2", "exact")["status"], "already_current");
    let output = Command::new(env!("CARGO_BIN_EXE_liup"))
        .arg("--plugin-dir")
        .arg(&plugins)
        .arg("history")
        .env("LIUP_STATE_DIR", root.path().join("state"))
        .output()
        .unwrap();
    let rows: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 5);
    assert_eq!(rows[1]["records"][0]["result"]["installed"], "2");
    assert_eq!(rows[2]["records"][0]["result"]["status"], "unverified");
}

#[test]
fn command_help_and_version_do_not_require_installed_plugins() {
    let root = tempdir().unwrap();
    let missing = root.path().join("no-plugins");
    for args in [
        &["--help"][..],
        &["--version"],
        &["plugin", "list", "--help"],
        &["update", "--help"],
        &["web", "--help"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_liup"))
            .env("LIUP_PLUGIN_DIR", &missing)
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{args:?}: {output:?}");
        let help = String::from_utf8(output.stdout).unwrap();
        assert!(help.contains("liup"), "{args:?}: {help}");
        if args == ["--help"] {
            assert!(help.contains("LiUp（鲤跃）"), "{help}");
        }
        if args == ["--version"] {
            assert!(help.contains(env!("CARGO_PKG_VERSION")), "{help}");
        }
    }
}

#[test]
fn named_updates_require_one_matching_installation_and_verify_its_version() {
    let root = tempdir().unwrap();
    let plugins = root.path().join("plugins");
    fs::create_dir(&plugins).unwrap();
    let source = r#"
const fs = require('node:fs');
const file = require('node:path').join(__dirname, 'items.json');
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
const items = JSON.parse(fs.readFileSync(file, 'utf8'));
let reply;
switch (request.operation) {
    case 'probe': reply = {available:true, can_update:true, detail:'temporary fixture'}; break;
    case 'inventory': reply = {items}; break;
    case 'check':
        reply = {results:items.map(({id, installed}) => installed === '2'
            ? {id, status:'current', candidate:'2'}
            : {id, status:'update_available', candidate:'2', updateAction:{mode:'exact'}})};
        break;
    case 'update':
        const item = items.find(item => item.id === request.item.id);
        if (item.installed !== '1') throw Error('already updated');
        item.installed = request.expectedCandidate;
        fs.writeFileSync(file, JSON.stringify(items));
        reply = {status:'completed'};
        break;
}
console.log(JSON.stringify(reply));
"#;
    let item =
        |id, name, installed| json!({"id":id, "name":name, "scope":id, "installed":installed});
    for (id, items) in [
        (
            "first",
            vec![
                item("user", "jj", "1"),
                item("system", "jj", "2"),
                item("unique", "solo", "1"),
                item("local", "other-tool", "1"),
            ],
        ),
        ("second", vec![item("other", "jj", "2")]),
    ] {
        plugin(&plugins, id, "provider", source);
        fs::write(
            plugins.join(id).join("items.json"),
            serde_json::to_vec(&items).unwrap(),
        )
        .unwrap();
    }
    let run_update = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_liup"))
            .arg("update")
            .args(args)
            .arg("--plugin-dir")
            .arg(&plugins)
            .env("LIUP_STATE_DIR", root.path().join("state"))
            .output()
            .unwrap()
    };
    let result = |out: Output| {
        assert!(out.status.success(), "{out:?}");
        serde_json::from_slice::<Value>(&out.stdout).unwrap()
    };
    for (args, expected) in [
        (&["jj"][..], &["first", "second"][..]),
        (&["jj", "--provider", "first"], &["user", "system"]),
    ] {
        let out = run_update(args);
        assert!(!out.status.success(), "{out:?}");
        let explanation = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        for target in expected {
            assert!(explanation.contains(target), "{explanation}");
        }
    }
    let rows: Value =
        serde_json::from_slice(&fs::read(plugins.join("first/items.json")).unwrap()).unwrap();
    assert_eq!(
        rows[0]["installed"], "1",
        "ambiguous name must not start an update"
    );
    let chosen = result(run_update(&[
        "--provider",
        "first",
        "--id",
        "user",
        "--json",
    ]));
    assert_eq!(chosen["status"], "updated");
    assert_eq!(chosen["installed"], "2");
    let current = result(run_update(&["jj", "--provider", "second"]));
    assert_eq!(current["status"], "already_current");
    assert_eq!(current["installed"], "2");
    assert_eq!(result(run_update(&["solo"]))["status"], "updated");

    plugin(&plugins, "broken", "provider", "process.exit(1);");
    let partial = run_update(&["other-tool"]);
    assert!(!partial.status.success(), "{partial:?}");
    assert!(String::from_utf8_lossy(&partial.stderr).contains("--provider"));
    let selected = result(run_update(&["other-tool", "--provider", "first"]));
    assert_eq!(selected["status"], "updated");
}

#[cfg(windows)]
#[test]
fn powershell_copy_uses_selected_catalog_and_exact_id() {
    use liup_core::command::powershell_update;
    let root = tempdir().unwrap();
    let plugins = root.path().join("测试 插件 ‘A’");
    fs::create_dir(&plugins).unwrap();
    let instance = r#"["c:\\示例 Scoop\\apps","o'brien"]"#;
    plugin(
        &plugins,
        "sample",
        "provider",
        r#"
const fs = require('fs'), path = require('path');
const file = path.join(__dirname,'written');
const req = JSON.parse(fs.readFileSync(0,'utf8'));
const id = JSON.stringify(['c:\\示例 Scoop\\apps',"o'brien"]);
const item = {id,name:'jj',installed:fs.existsSync(file)?'2':'1',scope:'user'};
const reply={probe:{available:true,can_update:true,detail:'test'}, inventory:{items:[item]},
  check:{results:[{id,status:'update_available',candidate:'2',updateAction:{mode:'exact'}}]},
  update:{status:'completed'}};
if(req.operation==='update') fs.writeFileSync(file,req.item.id);
console.log(JSON.stringify(reply[req.operation]));
"#,
    );
    let binary = Path::new(env!("CARGO_BIN_EXE_liup"));
    assert!(powershell_update(binary, &plugins, "sample", "bad\nid").is_none());
    let line =
        powershell_update(binary, &plugins.canonicalize().unwrap(), "sample", instance).unwrap();
    for shell in ["powershell.exe", "pwsh.exe"] {
        let result = Command::new(shell)
            .args(["-NoProfile", "-NonInteractive", "-Command", &line])
            .env("LIUP_STATE_DIR", root.path().join("state"))
            .env("LIUP_PLUGIN_DIR", root.path().join("missing"))
            .output();
        if shell == "pwsh.exe"
            && matches!(&result, Err(e) if e.kind()==std::io::ErrorKind::NotFound)
        {
            continue;
        }
        let result = result.unwrap();
        let written = plugins.join("sample/written");
        assert!(
            result.status.success() && written.exists(),
            "{shell}: {result:?}"
        );
        assert_eq!(fs::read_to_string(&written).unwrap(), instance);
        fs::remove_file(written).unwrap();
    }
}
