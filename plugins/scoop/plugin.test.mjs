import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ScoopProvider from './plugin.mjs';

function put(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
}

function fixture(t) {
  const folder = mkdtempSync(path.join(tmpdir(), 'liup-scoop-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const user = path.join(folder, 'custom root');
  const global = path.join(folder, 'global');
  const env = { USERPROFILE: folder, XDG_CONFIG_HOME: path.join(folder, 'xdg'), ProgramData: folder, PATH: '' };
  put(path.join(env.XDG_CONFIG_HOME, 'scoop/config.json'), { root_path: user, global_path: global });
  put(path.join(user, 'apps/scoop/current/bin/scoop.ps1'), '');
  function install(root, name, version, receipt = {bucket:'main'}, dir = 'current') {
    put(path.join(root, 'apps', name, dir, 'manifest.json'), { version });
    put(path.join(root, 'apps', name, dir, 'install.json'), receipt);
  }
  function candidate(name, version) {
    put(path.join(user, 'buckets/main/bucket', name[0], name + '.json'), { version });
  }
  const provider = new ScoopProvider({env, platform:'win32'});
  return { user, global, env, install, candidate, provider };
}

function windowsEnv(f) {
  return {...process.env, ...f.env, SCOOP:f.user, SCOOP_GLOBAL:f.global,
    APPDATA:f.env.USERPROFILE, LOCALAPPDATA:f.env.USERPROFILE, TEMP:f.env.USERPROFILE, TMP:f.env.USERPROFILE,
    PSModuleAnalysisCachePath:path.join(f.env.USERPROFILE,'module-cache'), POWERSHELL_TELEMETRY_OPTOUT:'1'};
}

function hashFixture(t) {
  const f = fixture(t);
  f.install(f.user, 'jj', '1');
  f.candidate('jj', '2');
  const bytes = Buffer.from('temporary test archive');
  const archive = path.join(f.user, 'archive.zip');
  writeFileSync(archive, bytes);
  const env = {...windowsEnv(f), LIUP_TEST_HASH:createHash('sha256').update(bytes).digest('hex')};
  writeFileSync(path.join(f.user,'apps/scoop/current/bin/scoop.ps1'), [
    "[IO.File]::AppendAllText((Join-Path $env:SCOOP calls.txt), \"$($PSVersionTable.PSVersion.Major)`n\")",
    "[IO.File]::WriteAllText((Join-Path $env:SCOOP modules.txt), $env:PSModulePath)",
    "$actual = (Get-FileHash -Path (Join-Path $env:SCOOP archive.zip) -Algorithm SHA256).Hash",
    "[IO.File]::WriteAllText((Join-Path $env:SCOOP digest.txt), [string]$actual)",
    "if ($actual -ne $env:LIUP_TEST_HASH) { Write-Output 'Hash check failed!'; exit 1 }",
    "exit 0",
  ].join('\n'));
  async function update() {
    const provider = new ScoopProvider({env, platform:'win32'});
    const [item] = provider.listInstalledSoftware();
    return provider.updateSoftware({item, expectedCandidate:'2', mode:'latest'});
  }
  const calls = () => readFileSync(path.join(f.user,'calls.txt'),'utf8').trim().split(/\r?\n/);
  return {f, env, archive, calls, update};
}

test('prefers the pwsh on PATH and verifies downloaded bytes using its Get-FileHash', {skip:process.platform !== 'win32'}, async t => {
  const dir = (process.env.PATH || '').split(path.delimiter).map(p => p.replace(/^"|"$/g, ''))
    .find(p => {
      if (!path.isAbsolute(p)) return false;
      // Windows Store pwsh aliases can be launched even when stat of the target fails.
      try { return !lstatSync(path.join(p, 'pwsh.exe')).isDirectory(); } catch { return false; }
    });
  if (!dir) return t.skip('pwsh is not installed');
  const {env, update, calls} = hashFixture(t);
  env.PATH = dir;
  const result = await update();
  const hosts = calls();
  assert.equal(hosts.length, 1);
  assert.ok(Number(hosts[0]) >= 6, 'expected pwsh, got PowerShell ' + hosts[0]);
  assert.equal(result.status, 'completed', result.detail);
});

test('Windows PowerShell fallback can hash with incompatible inherited modules and retains custom module paths', {skip:process.platform !== 'win32'}, async t => {
  const {f, env, update, calls} = hashFixture(t);
  const custom = path.join(f.user,'custom-modules');
  const utility = path.join(custom,'Microsoft.PowerShell.Utility');
  mkdirSync(utility, {recursive:true});
  writeFileSync(path.join(utility,'Microsoft.PowerShell.Utility.psd1'),
    "@{ ModuleVersion='7.0'; RootModule='Microsoft.PowerShell.Utility.psm1'; FunctionsToExport=@('Get-FileHash') }");
  writeFileSync(path.join(utility,'Microsoft.PowerShell.Utility.psm1'),
    "function Get-FileHash { throw 'fixture module targets a different PowerShell host' }");
  env.PATH = '';
  env.PSModulePath = custom;
  const result = await update();
  assert.equal(result.status, 'completed', result.detail);
  assert.deepEqual(calls(), ['5']);
  assert.ok(readFileSync(path.join(f.user,'modules.txt'),'utf8').split(path.delimiter).includes(custom));
});

test('an actual checksum mismatch stops the update after one invocation', {skip:process.platform !== 'win32'}, async t => {
  const {f, archive, env, update, calls} = hashFixture(t);
  env.PATH = '';
  env.PSModulePath = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  writeFileSync(archive,'different bytes');
  const result = await update();
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /哈希校验失败/);
  assert.deepEqual(calls(), ['5']);
  assert.equal(readFileSync(path.join(f.user, 'digest.txt'), 'utf8').toLowerCase(),
    createHash('sha256').update('different bytes').digest('hex'));
});

test('configured scopes, local bucket, current versions and held copies', t => {
  const f = fixture(t);
  f.install(f.user, 'utility', '2.9');
  f.install(f.global, 'utility', '2.0', {bucket:'main', hold:true});
  f.install(f.user, 'other', '1.0');
  f.candidate('utility', '2.10');
  f.candidate('other', '1.0');
  assert.equal(f.provider.getAvailability().available, true);
  const items = f.provider.listInstalledSoftware();
  assert.equal(items.length, 3);
  assert.equal(new Set(items.map(item => item.id)).size, 3);
  const byId = new Map(f.provider.checkForUpdates(items).map(r => [r.id, r]));
  for (const item of items) {
    const result = byId.get(item.id);
    if (item.installed === '2.9') {
      assert.equal(result.candidate, '2.10');
      assert.equal(result.status, 'update_available');
    } else if (item.installed === '2.0') {
      assert.equal(result.status, 'not_reported');
      assert.match(result.detail, /held/i);
    } else assert.equal(result.status, 'current');
  }
});

test('keeps URL installs, absent buckets, stale requests and version ambiguity unknown', t => {
  const f = fixture(t);
  f.install(f.user, 'direct', '1', {url:'https://example.invalid/tool.json'});
  f.install(f.user, 'gone', '1');
  f.install(f.user, 'beta', '1-rc');
  f.candidate('beta', '1.0');
  f.install(f.user, 'newer', '3');
  f.candidate('newer', '2');
  f.install(f.user, 'swapped', '2');
  f.candidate('swapped', '2');
  const items = f.provider.listInstalledSoftware();
  f.install(f.user, 'swapped', '1');
  assert.deepEqual(f.provider.checkForUpdates(items).map(r => r.status), Array(5).fill('unknown'));
});

test('honours root overrides and only reports available for a Scoop installation', t => {
  const f = fixture(t);
  const alternate = path.join(f.user, 'override');
  f.env.SCOOP = alternate;
  assert.equal(f.provider.getAvailability().available, false);
  assert.equal(new ScoopProvider({env:f.env, platform:'linux'}).getAvailability().available, false);
});

test('reads version directory receipts for installs without current junction', t => {
  const f = fixture(t);
  put(path.join(f.env.XDG_CONFIG_HOME, 'scoop/config.json'), {root_path:f.user, global_path:f.global, no_junction:true});
  f.install(f.user, 'tool', '6.0', {bucket:'main'}, '6.0');
  f.candidate('tool', '7.0');
  assert.equal(f.provider.getAvailability().available, true);
  const items = f.provider.listInstalledSoftware();
  assert.equal(items[0].installed, '6.0');
  assert.equal(f.provider.checkForUpdates(items)[0].status, 'update_available');
});

test('recognizes modern metadata and the extra numeric component used by Scoop Compare-Version', t => {
  const f = fixture(t);
  const current = path.join(f.user, 'apps/tool/current');
  put(path.join(current, 'scoop-install.json'), {bucket:'main'});
  put(path.join(current, 'scoop-manifest.json'), {version:'1.2'});
  // A package itself may also ship a manifest.json with unrelated content.
  put(path.join(current, 'manifest.json'), {version:'12'});
  f.candidate('tool', '1.2.0');
  const items = f.provider.listInstalledSoftware();
  assert.equal(items[0].installed, '1.2');
  assert.equal(f.provider.checkForUpdates(items)[0].status, 'update_available');
});

test('updates a specific user Scoop app through its own script and user root', async t => {
  const f = fixture(t);
  f.install(f.user, 'tool', '1');
  f.candidate('tool', '2');
  const calls = [];
  const provider = new ScoopProvider({env:f.env, platform:'win32', run(script, name, roots) {
    calls.push([script, name, roots.user, roots.global]);
    return {status:0};
  }});
  const [item] = provider.listInstalledSoftware();
  assert.deepEqual(provider.checkForUpdates([item])[0].updateAction, {mode:'latest'});
  assert.equal((await provider.updateSoftware({item, mode:'latest', expectedCandidate:'2'})).status, 'completed');
  assert.deepEqual(calls, [[path.join(f.user,'apps/scoop/current/bin/scoop.ps1'), 'tool', f.user, f.global]]);
});

test('Scoop denies global, held, URL-based and option-like apps and changed installations', async t => {
  const f = fixture(t);
  for (const name of ['tool','held','direct','-a','changed']) {
    f.install(name === 'tool' ? f.global : f.user, name, '1',
      name === 'held' ? {bucket:'main',hold:true} : name === 'direct' ? {bucket:'main',url:'https://example.invalid/tool.json'} : {bucket:'main'});
    f.candidate(name, '2');
  }
  const provider = new ScoopProvider({env:f.env, platform:'win32', run() { assert.fail('unexpected mutation'); }});
  const items = provider.listInstalledSoftware();
  f.install(f.user,'changed','1.5');
  for (const item of items) {
    assert.ok(!provider.checkForUpdates([item])[0].updateAction?.mode);
    assert.equal((await provider.updateSoftware({item, mode:'latest', expectedCandidate:'2'})).status, 'stale');
  }
});

test('Windows PowerShell receives the literal arguments and roots for an isolated Scoop fixture', {skip:process.platform !== 'win32'}, async t => {
  const f = fixture(t);
  f.install(f.user, 'office-tool', '1');
  f.candidate('office-tool', '2');
  const receipt = path.join(f.user,'arguments.txt');
  // This stand-in only writes its invocation to the fixture. No package manager runs here.
  writeFileSync(path.join(f.user,'apps/scoop/current/bin/scoop.ps1'),
    '[IO.File]::WriteAllLines((Join-Path $env:SCOOP arguments.txt), [string[]]@($args[0], $args[1], $env:SCOOP, $env:SCOOP_GLOBAL))\n' +
    'Write-Output "Running process detected, skip updating."\n');
  const provider = new ScoopProvider({env:windowsEnv(f), platform:'win32'});
  const [item] = provider.listInstalledSoftware();
  const result = await provider.updateSoftware({item, expectedCandidate:'2', mode:'latest'});
  assert.equal(result.status,'failed');
  assert.match(result.detail,/正在运行/);
  assert.deepEqual(readFileSync(receipt,'utf8').trim().split(/\r?\n/), ['update','office-tool',f.user,f.global]);
});

test('propagates a nested Scoop command failure and returns a sanitized download reason', {skip:process.platform !== 'win32'}, async t => {
  const f = fixture(t);
  f.install(f.user, 'jj', '0.43.0');
  f.candidate('jj', '0.47.1');
  const bin = path.join(f.user,'apps/scoop/current/bin');
  // Scoop dispatches libexec/scoop-update.ps1 from its entry script. The outer
  // script returns normally even when the nested command exits nonzero.
  writeFileSync(path.join(bin,'scoop.ps1'), "function exec($command, $arguments) { & $command @arguments }\nexec (Join-Path $PSScriptRoot 'nested.ps1') $args");
  writeFileSync(path.join(bin,'nested.ps1'), "[Console]::Error.WriteLine('ERROR Download failed! (Error 22) https://example.invalid/?token=fixture-secret')\nexit 17");
  const provider = new ScoopProvider({env:windowsEnv(f), platform:'win32'});
  const [item] = provider.listInstalledSoftware();
  const result = await provider.updateSoftware({item, expectedCandidate:'0.47.1', mode:'latest'});
  assert.equal(result.status,'failed');
  assert.match(result.detail,/下载/);
  assert.match(result.detail,/17/);
  assert.doesNotMatch(result.detail,/token|fixture-secret|https:/);
});

test('reports skipped updates when Scoop discovers a hold or missing manifest after refreshing buckets', {skip:process.platform !== 'win32'}, async t => {
  const f = fixture(t);
  f.install(f.user, 'jj', '1');
  f.candidate('jj', '2');
  const provider = new ScoopProvider({env:windowsEnv(f), platform:'win32'});
  const [item] = provider.listInstalledSoftware();
  const script = path.join(f.user,'apps/scoop/current/bin/scoop.ps1');
  for (const [message, reason] of [
    ["WARN  'jj' is held to version 1", /锁定/],
    ["ERROR No manifest available for 'jj'.", /清单/],
  ]) {
    writeFileSync(script, 'Write-Output "' + message + '"\nexit 0');
    const result = await provider.updateSoftware({item, expectedCandidate:'2', mode:'latest'});
    assert.equal(result.status,'stale');
    assert.match(result.detail,reason);
  }
});
