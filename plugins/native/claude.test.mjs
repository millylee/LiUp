import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectClaude } from './claude.mjs';

async function fixture(t, platform = 'win32') {
  const home = await mkdtemp(path.join(tmpdir(), 'liup-claude-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const versions = path.join(home, '.local', 'share', 'claude', 'versions');
  const bin = path.join(home, '.local', 'bin');
  const launcher = path.join(bin, platform === 'win32' ? 'claude.exe' : 'claude');
  const settings = path.join(home, '.claude', 'settings.json');
  const env = {ProgramFiles: path.join(home, 'Program Files')};
  await Promise.all([versions, bin, path.dirname(settings)].map(dir => mkdir(dir, {recursive: true})));
  const current = path.join(versions, '2.1.7');
  await writeFile(current, 'active binary', {mode: 0o755});
  await writeFile(path.join(versions, '2.1.8'), 'newest binary', {mode: 0o755});
  return {versions, current, home, launcher, settings, env,
    detect: () => detectClaude({home, platform, env, arch: 'x64'})};
}

test('Windows identifies the launcher by content even with a newer retained version of the same size', async t => {
  const f = await fixture(t);
  await copyFile(f.current, f.launcher);
  assert.deepEqual(await f.detect(), {
    installed: '2.1.7', scope: f.launcher, channel: 'latest', installerArgs: ['latest'],
  });
  await writeFile(f.launcher, 'custom binary');
  assert.equal(await f.detect(), null);
});

test('Unix accepts only the vendor-managed version symlink and reads the configured release channel', async t => {
  const f = await fixture(t, 'linux');
  await symlink(path.relative(path.dirname(f.launcher), f.current), f.launcher, 'file');
  await writeFile(f.settings, JSON.stringify({autoUpdatesChannel: 'stable', minimumVersion: '2.1.7'}));
  assert.deepEqual(await f.detect(), {
    installed: '2.1.7', scope: f.launcher, channel: 'stable', installerArgs: ['stable'],
  });
  await rm(f.launcher);
  await copyFile(f.current, f.launcher);
  assert.equal(await f.detect(), null);
  await rm(f.launcher);
  const otherPackage = path.join(f.home, '2.1.7');
  await writeFile(otherPackage, 'npm-managed binary');
  await symlink(otherPackage, f.launcher, 'file');
  assert.equal(await f.detect(), null);
});

test('policy and unreadable or unrecognized settings keep an installation read-only', async t => {
  const f = await fixture(t);
  await copyFile(f.current, f.launcher);
  for (const value of ['{', '{"autoUpdatesChannel":"beta"}', '{"env":{"DISABLE_UPDATES":"1"}}']) {
    await writeFile(f.settings, value);
    assert.ok((await f.detect()).blocked);
  }
  const custom = path.join(f.home, 'custom-config');
  await mkdir(custom);
  f.env.CLAUDE_CONFIG_DIR = custom;
  await writeFile(path.join(custom, 'settings.json'), '{"autoUpdatesChannel":"stable"}');
  assert.equal((await f.detect()).channel, 'stable');
  f.env.DISABLE_UPDATES = '1';
  assert.ok((await f.detect()).blocked);
  delete f.env.DISABLE_UPDATES;
  const policies = path.join(f.env.ProgramFiles, 'ClaudeCode', 'managed-settings.d');
  await mkdir(policies, {recursive: true});
  await writeFile(path.join(policies, '10-version.json'), '{"autoUpdatesChannel":"latest"}');
  assert.ok((await f.detect()).blocked);
  await writeFile(path.join(policies, '10-version.json'), '{"requiredMaximumVersion":"2.1.8"}');
  assert.ok((await f.detect()).blocked);
});

test('a redirected versions directory cannot establish Claude installer ownership', async t => {
  const f = await fixture(t);
  await copyFile(f.current, f.launcher);
  const other = path.join(f.home, 'foreign');
  await mkdir(other);
  await copyFile(f.launcher, path.join(other, '2.1.7'));
  await rm(f.versions, {recursive: true});
  await symlink(other, f.versions, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await f.detect(), null);
});
