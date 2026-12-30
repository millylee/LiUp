import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import NativeProvider from './plugin.mjs';
import {compareVersions} from './versions.mjs';
import {userDirectory} from './settings.mjs';

async function setup(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'liup-native-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  const rules = path.join(home, 'rules');
  const root = path.join(home, 'fixture');
  await mkdir(root);
  await mkdir(rules);
  await writeFile(path.join(root, 'app'), 'isolated fixture');
  await writeFile(path.join(root, 'receipt'), 'vendor');
  const ver = path.join(root, 'version.json');
  const setVersion = v => writeFile(ver, JSON.stringify({pkg:{version:v}}));
  await setVersion('1.2.0');
  const os = process.platform;
  const p = {root:'~/fixture', executable:'app', markers:['receipt'], versionFile:'version.json', versionField:'pkg.version',
    installer:{runner:os === 'win32' ? 'powershell' : 'sh', url:'https://example.invalid/install',
      env:{TOOL_HOME:'{root}'}, args:['--dest', '{root}']}};
  const rule = {schema:1, id:'demo', name:'my-demo', platforms:{[os]:p},
    release:{url:'https://example.invalid/latest', field:'data.tag', prefix:'v'}};
  const save = (ruleValue = rule, file = 'demo.json') => writeFile(path.join(rules, file), JSON.stringify(ruleValue));
  let remote = 'v1.3.0';
  const installs = [];
  const env = {LIUP_NATIVE_RULES_DIR:rules, LOCALAPPDATA:home, ProgramFiles:home};
  const fetchText = async url => {
    assert.equal(url, rule.release.url);
    return JSON.stringify({data:{tag:remote}});
  };
  const install = async opts => {
    installs.push(opts);
    await setVersion(remote.slice(1));
    return {status:'completed'};
  };
  const provider = new NativeProvider({home, env, fetchText, install});
  return {provider, home, root, rules, rule, p, setVersion, save, installs, env, install,
    remote:v => {remote = v;}};
}

test('adding a JSON rule to a running provider enables isolated discovery, check and same-target update', async t => {
  const f = await setup(t);
  assert.deepEqual(await f.provider.listInstalledSoftware(), []);
  await f.save();
  const [item] = await f.provider.listInstalledSoftware();
  assert.equal(item.scope, f.root);
  assert.equal(item.name, 'my-demo');
  const [out] = await f.provider.checkForUpdates([item]);
  assert.deepEqual(out, {id:item.id, status:'update_available', candidate:'1.3.0', updateAction:{mode:'latest'}});
  assert.equal(f.installs.length, 0);
  const req = {item, expectedCandidate:'1.3.0', mode:'latest'};
  assert.deepEqual(await f.provider.updateSoftware(req), {status:'completed'});
  assert.equal(f.installs.length, 1);
  assert.equal(f.installs[0].env.TOOL_HOME, f.root);
  assert.deepEqual(f.installs[0].args, ['--dest', f.root]);
  assert.equal(f.installs[0].url, f.p.installer.url);
  const [verified] = await f.provider.listInstalledSoftware();
  assert.equal(verified.id, item.id);
  assert.equal(verified.installed, '1.3.0');
  const [current] = await f.provider.checkForUpdates([verified]);
  assert.equal(current.status, 'current');
  assert.equal((await f.provider.updateSoftware(req)).status, 'already_current');
  assert.equal(f.installs.length, 1);
});

test('changed source, missing receipts and malformed candidate never start an update', async t => {
  const f = await setup(t);
  await f.save();
  const [item] = await f.provider.listInstalledSoftware();
  const req = {item, expectedCandidate:'1.3.0', mode:'latest'};
  f.remote('v1.4.0');
  assert.equal((await f.provider.updateSoftware(req)).status, 'stale');
  f.remote('v1.0.0');
  assert.equal((await f.provider.checkForUpdates([item]))[0].status, 'not_reported');
  f.remote('wrong');
  assert.equal((await f.provider.checkForUpdates([item]))[0].status, 'unknown');
  f.remote('v1.3.0');
  delete f.p.installer;
  await f.save();
  assert.equal((await f.provider.checkForUpdates([item]))[0].status, 'unknown');
  const [readOnly] = await f.provider.listInstalledSoftware();
  assert.equal((await f.provider.checkForUpdates([readOnly]))[0].updateAction.reason, '规则仅跟踪版本');
  assert.equal((await f.provider.updateSoftware({...req, item:readOnly})).status, 'stale');
  assert.equal((await f.provider.updateSoftware(req)).status, 'stale');
  await rm(path.join(f.root, 'receipt'));
  assert.deepEqual(await f.provider.listInstalledSoftware(), []);
  assert.equal((await f.provider.updateSoftware(req)).status, 'stale');
  assert.equal(f.installs.length, 0);
});

test('malformed or duplicate user rules do not shadow builtins or dependent rules', async t => {
  const f = await setup(t);
  await f.save();
  await f.save({...f.rule, id:'codex'}, 'overwrite.json');
  await f.save({...f.rule, id:'good'}, 'good.json');
  await writeFile(path.join(f.rules, 'bad.json'), '{');
  await f.save(f.rule, 'duplicate.json');
  const probe = await f.provider.getAvailability();
  assert.match(probe.detail, /codex.*冲突/);
  assert.match(probe.detail, /demo.*冲突/);
  assert.match(probe.detail, /bad.json/);
  const items = await f.provider.listInstalledSoftware();
  assert.deepEqual(items.map(i => JSON.parse(i.id)[0]), ['good']);
});

test('an external directory junction cannot be used to claim a managed executable', async t => {
  const f = await setup(t);
  const foreign = path.join(f.home, 'elsewhere');
  await mkdir(foreign);
  await writeFile(path.join(foreign, 'app'), 'another installation');
  await symlink(foreign, path.join(f.root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  f.p.executable = 'link/app';
  await f.save();
  assert.deepEqual(await f.provider.listInstalledSoftware(), []);
});

test('a post-check ownership change prevents script execution', async t => {
  const f = await setup(t);
  await f.save();
  const [item] = await f.provider.listInstalledSoftware();
  const provider = new NativeProvider({env:f.env, home:f.home, install:f.install, fetchText:async () => {
    await rm(path.join(f.root, 'receipt'));
    return '{"data":{"tag":"v1.3.0"}}';
  }});
  assert.equal((await provider.updateSoftware({item, expectedCandidate:'1.3.0', mode:'latest'})).status, 'stale');
  assert.equal(f.installs.length, 0);
});

test('requests from before a rule edit cannot execute the replacement script', async t => {
  const f = await setup(t);
  await f.save();
  const [item] = await f.provider.listInstalledSoftware();
  const req = {item, expectedCandidate:'1.3.0', mode:'latest'};
  f.p.installer.url = 'https://replacement.invalid/run';
  await f.save();
  assert.equal((await f.provider.updateSoftware(req)).status, 'stale');
  const [replacement] = await f.provider.listInstalledSoftware();
  assert.notEqual(item.id, replacement.id);
  const provider = new NativeProvider({env:f.env, home:f.home, install:f.install, fetchText:async () => {
    f.p.installer.args = ['--changed'];
    await f.save();
    return '{"data":{"tag":"v1.3.0"}}';
  }});
  assert.equal((await provider.updateSoftware({...req, item:replacement})).status, 'stale');
  assert.equal(f.installs.length, 0);
});

test('Windows overrides an inherited environment key regardless of its spelling', {skip:process.platform !== 'win32'}, async t => {
  const f = await setup(t);
  f.env.TOOL_HOME = 'an unrelated installation';
  f.p.installer.env = {tool_home:'{root}'};
  await f.save();
  const [item] = await f.provider.listInstalledSoftware();
  await f.provider.updateSoftware({item, expectedCandidate:'1.3.0', mode:'latest'});
  assert.equal(f.installs[0].env.tool_home, f.root);
  assert.ok(!Object.hasOwn(f.installs[0].env, 'TOOL_HOME'));
  f.p.installer.env.TOOL_HOME = 'another target';
  await f.save();
  assert.match((await f.provider.getAvailability()).detail, /demo.json/);
});

test('relative system config locations cannot load rules from the working directory', () => {
  const home = path.resolve('fixture-home');
  assert.equal(userDirectory({env:{XDG_CONFIG_HOME:'.'}, home, platform:'linux'}),
    path.join(home, '.config/liup/rules.d'));
  assert.equal(userDirectory({env:{APPDATA:'.'}, home, platform:'win32'}),
    path.join(home, 'AppData/Roaming/liup/rules.d'));
});

test('a version-only probe uses exact flags and requires an ownership marker', async t => {
  const f = await setup(t);
  const {copyFile} = await import('node:fs/promises');
  const name = path.basename(process.execPath);
  await copyFile(process.execPath, path.join(f.root, name));
  Object.assign(f.p, {executable:name, versionArgs:['--version'], versionPrefix:'v'});
  delete f.p.versionFile;
  delete f.p.versionField;
  await f.save();
  const [item] = await f.provider.listInstalledSoftware();
  assert.equal(item.installed, process.versions.node);
  delete f.p.markers;
  await f.save();
  assert.deepEqual(await f.provider.listInstalledSoftware(), []);
  assert.match((await f.provider.getAvailability()).detail, /demo.json/);
});

test('SemVer comparison respects prereleases, large numeric identifiers and build metadata', () => {
  assert.equal(compareVersions('2.0.0-rc.9', '2.0.0-rc.10'), -1);
  assert.equal(compareVersions('2.0.0+win', '2.0.0+linux'), 0);
  assert.equal(compareVersions('2.0.0', '2.0.0-rc.10'), 1);
  assert.equal(compareVersions('2.0.0-20000000000000000', '2.0.0-20000000000000001'), -1);
  assert.throws(() => compareVersions('1.0.0-01', '1.0.0'));
});
