import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import NpmProvider from './plugin.mjs';

const scope = path.join(os.tmpdir(), 'example-global','lib','node_modules');
const toolName = '@org/tool';
const defaultListing = { dependencies: { [toolName]: { version: '1.9.0' } } };
const runner = fileURLToPath(new URL('../../sdk/node/runner.mjs', import.meta.url));
const entry = fileURLToPath(new URL('./plugin.mjs', import.meta.url));
const runnerArgs = [runner, '--api', 'node-provider-v2', entry];

function isolatedNpmEnv(root, inherited = process.env) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) =>
    !/^(npm_config_|(?:home|userprofile|localappdata|appdata|tmp|temp|tmpdir)$)/i.test(key)));
  return {...env, HOME:root, USERPROFILE:root, APPDATA:root, LOCALAPPDATA:root,
    TEMP:root, TMP:root, TMPDIR:root,
    npm_config_cache:path.join(root, 'cache'), npm_config_logs_dir:path.join(root, 'logs'),
    npm_config_userconfig:path.join(root, 'user.npmrc'), npm_config_globalconfig:path.join(root, 'global.npmrc'),
    npm_config_registry:'http://127.0.0.1:1/', npm_config_update_notifier:'false'};
}

test('real npm test processes confine inherited log and cache settings to the fixture', () => {
  const root = path.join(os.tmpdir(), 'example-fixture');
  const env = isolatedNpmEnv(root, {Path:'keep', NPM_CONFIG_LOGS_DIR:'outside', npm_config_logs_max:'0', Home:'outside'});
  assert.equal(env.Path, 'keep');
  assert.ok(!('NPM_CONFIG_LOGS_DIR' in env) && !('npm_config_logs_max' in env));
  assert.equal(env.npm_config_logs_dir, path.join(root, 'logs'));
  assert.equal(env.npm_config_cache, path.join(root, 'cache'));
  assert.equal(env.HOME, root);
});

function fixture({ root = scope, listing = defaultListing, outdated = {}, listExit = 0, checkExit = 0 } = {}) {
  return new NpmProvider(() => ([command]) => {
    if (command === 'root') return { stdout: root, status: 0 };
    if (command === 'ls') return { stdout: JSON.stringify(listing), status: listExit };
    if (command === 'outdated') return { stdout: JSON.stringify(outdated), status: checkExit };
    throw new Error('Unexpected npm command: ' + command);
  });
}

const inventory = fixture().listInstalledSoftware();
const [tool] = inventory;

test('package instances are scoped to the global root', () => {
  assert.equal(tool.name, toolName);
  assert.equal(tool.installed, '1.9.0');
  assert.equal(tool.scope, scope);
  const [other] = fixture({root: '/other'}).listInstalledSoftware();
  assert.notEqual(tool.id, other.id);
  assert.deepEqual(fixture({listing: {}}).listInstalledSoftware(), []);
});

function check(row, root = scope) {
  return fixture({ root, outdated: { [toolName]: row } }).checkForUpdates(inventory)[0];
}

test('prefer wanted over latest and compare numeric version parts', () => {
  const result = check({ current: '1.9.0', wanted: '1.10.0', latest: '2.0.0' });
  assert.equal(result.status, 'update_available');
  assert.equal(result.id, tool.id);
  assert.equal(result.candidate, '1.10.0');
  assert.match(result.detail, /2\.0\.0/);
});

test('omit an update when npm did not report a matching global package', () => {
  assert.equal(fixture().checkForUpdates(inventory)[0].status, 'not_reported');
});

test('avoid stale versions, downgraded tags, changed scopes and ambiguous results', () => {
  assert.equal(check({ current: '1.9.0', wanted: '1.0.0', latest: '1.0.0' }).status, 'unknown');
  assert.equal(check({ current: '1.9.1', wanted: '2.0.0', latest: '2.0.0' }).status, 'unknown');
  assert.equal(check({ current: '1.9.0', wanted: '2.0.0', latest: '2.0.0' }, '/other').status, 'unknown');
  assert.equal(check([{ current: '1.9.0', wanted: '2.0.0' }]).status, 'unknown');
});

test('npm outdated exit 1 accepts usable rows and rejects errors or empty output', () => {
  const outdated = { [toolName]: {current: '1.9.0', wanted: '2.0.0'} };
  assert.equal(fixture({ checkExit: 1, outdated }).checkForUpdates(inventory)[0].candidate, '2.0.0');
  assert.throws(() => fixture({ checkExit: 1, outdated: {error: {code: 'E403'}} }).checkForUpdates(inventory), /E403/);
  assert.throws(() => fixture({ checkExit: 1 }).checkForUpdates(inventory));
  assert.throws(() => fixture({ listExit: 1 }).listInstalledSoftware());
});

test('npm errors omit raw registry details', () => {
  const error = { code: 'E401', detail: 'private registry token' };
  assert.throws(() => fixture({checkExit: 1, outdated: {error}}).checkForUpdates(inventory),
    { name: 'ProviderError', message: 'npm outdated failed (E401)' });
});

async function updateFixture(t) {
  const prefix = await mkdtemp(path.join(os.tmpdir(), 'liup-npm-update-'));
  t.after(() => rm(prefix, {recursive:true, force:true}));
  const root = path.join(prefix, process.platform === 'win32' ? '' : 'lib', 'node_modules');
  const dir = path.join(root, toolName);
  await mkdir(dir, {recursive:true});
  const resolved = 'https://registry.example.test/@org/tool/-/tool-1.9.0.tgz';
  const manifest = {name:toolName, version:'1.9.0'};
  const manifestFile = path.join(dir, 'package.json');
  await writeFile(manifestFile, JSON.stringify(manifest));
  const commands = [];
  const state = {root, wanted:'1.10.0', resolved, present:true};
  const provider = new NpmProvider(() => (args) => {
    commands.push([...args]);
    switch (args[0]) {
      case 'root': return {status:0, stdout:state.root};
      case 'ls': return {status:0, stdout:JSON.stringify(state.present ? defaultListing : {})};
      case 'outdated': return {status:1, stdout:JSON.stringify({[toolName]:{current:'1.9.0',wanted:state.wanted}})};
      case 'view': return {status:0, stdout:JSON.stringify(state.resolved)};
      case 'install': return {status:0, stdout:''};
      default: throw new Error('Unexpected command ' + args[0]);
    }
  });
  const [item] = provider.listInstalledSoftware();
  const update = () => provider.updateSoftware({item, expectedCandidate:'1.10.0', mode:'exact'});
  const check = () => provider.checkForUpdates([item])[0].updateAction;
  const lockEntry = {version:manifest.version, resolved};
  const writeLock = (entry) => writeFile(path.join(root, '.package-lock.json'),
    JSON.stringify({lockfileVersion:3, packages:{['node_modules/' + toolName]:entry}}));
  return {prefix, root, provider, dir, item, update, check, state, commands, lockEntry, writeLock, manifestFile, manifest};
}

test('updates a scoped registry package to the exact checked version only', async (t) => {
  const f = await updateFixture(t);
  await f.writeLock(f.lockEntry);
  assert.deepEqual(f.check(), {mode:'exact'});
  assert.equal(f.update().status, 'completed');
  const [command] = f.commands.filter(args => args[0] === 'install');
  assert.deepEqual(command, ['install', '--global', '--prefix', f.prefix, '--', toolName + '@1.10.0']);
});

test('treats missing receipts, aliases, links and different sources as detection only', async (t) => {
  const f = await updateFixture(t);
  assert.ok(f.check().reason);
  await f.writeLock({...f.lockEntry, version:'1.8.0'});
  assert.ok(f.check().reason);
  await f.writeLock({...f.lockEntry, resolved:'git+https://git.local.invalid/repo.git'});
  assert.ok(f.check().reason);
  await f.writeLock(f.lockEntry);
  f.state.resolved += '?mirror=other';
  assert.ok(f.check().reason);
  f.state.resolved = f.lockEntry.resolved;
  await writeFile(f.manifestFile, JSON.stringify({...f.manifest, name:'another'}));
  assert.ok(f.check().reason);
  const outside = path.join(f.root, 'linked');
  await mkdir(outside);
  await writeFile(path.join(outside, 'package.json'), JSON.stringify(f.manifest));
  await rm(f.dir, {recursive:true});
  await symlink(outside, f.dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.ok(f.check().reason);
  assert.notEqual(f.update().status, 'completed');
  assert.equal(f.commands.filter(args => args[0] === 'install').length, 0);
});

test('rechecks the selected instance and candidate immediately before installation', async (t) => {
  const f = await updateFixture(t);
  await writeFile(f.manifestFile, JSON.stringify({...f.manifest, _resolved:f.lockEntry.resolved, _from:toolName + '@^1.9.0'}));
  assert.deepEqual(f.check(), {mode:'exact'});
  f.state.wanted = '1.11.0';
  assert.equal(f.update().status, 'stale');
  f.state.wanted = '1.10.0';
  f.state.present = false;
  assert.equal(f.update().status, 'stale');
  f.state.present = true;
  f.state.root = f.root + '-changed';
  assert.equal(f.update().status, 'stale');
  assert.equal(f.commands.filter(args => args[0] === 'install').length, 0);
});

test('probing a global npm install ignores the current project npm prefix', async (t) => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'liup-project-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await writeFile(path.join(project, 'package.json'), '{}');
  const prefix = path.join(project, 'other-prefix');
  await writeFile(path.join(project, '.npmrc'), 'prefix=' + prefix.replaceAll('\\', '/') + '\n');
  const cliDir = path.join(prefix, 'node_modules', 'npm', 'bin');
  await mkdir(cliDir, { recursive: true });
  await writeFile(path.join(cliDir, 'npm-cli.js'), "console.log('project-local-version')");
  const env = isolatedNpmEnv(project);
  const result = spawnSync(process.execPath, runnerArgs, {
    cwd: project, input: '{"protocol":1,"operation":"probe"}', encoding: 'utf8', env, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const probe = JSON.parse(result.stdout);
  assert.equal(probe.available, true);
  assert.match(probe.detail, /^npm \d/);
});

test('module runner detects a real temporary global install using a local npm registry', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'liup npm '));
  t.after(() => rm(base, { recursive: true, force: true }));
  const name = 'liup-test-tool';
  const packagePath = path.join(base, process.platform === 'win32' ? '' : 'lib', 'node_modules', name);
  await mkdir(packagePath, { recursive: true });
  await writeFile(path.join(packagePath, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));

  const server = http.createServer((req, res) => {
    if (req.url !== '/' + name) { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      name,
      'dist-tags': { latest: '1.2.0' },
      versions: { '1.2.0': { name, version: '1.2.0', dist: { tarball: 'http://127.0.0.1/unused' } } },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  async function call(operation, items) {
    const child = spawn(process.execPath, runnerArgs, {
      cwd: base,
      env: {
        ...isolatedNpmEnv(base), npm_config_prefix: base,
        npm_config_registry: 'http://127.0.0.1:' + server.address().port,
      },
      windowsHide: true,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const closed = once(child, 'close');
    child.stdin.end(JSON.stringify({ protocol: 1, operation, items }));
    assert.equal((await closed)[0], 0, stderr);
    return JSON.parse(stdout);
  }
  assert.equal((await call('probe')).available, true);
  const { items } = await call('inventory');
  assert.deepEqual(items.map((item) => item.name), [name]);
  const { results } = await call('check', items);
  assert.equal(results[0].id, items[0].id);
  assert.equal(results[0].status, 'update_available');
  assert.equal(results[0].candidate, '1.2.0');
});
