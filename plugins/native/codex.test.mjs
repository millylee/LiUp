import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectCodex } from './codex.mjs';

async function fixture(t, platform, arch, target) {
  const home = await mkdtemp(path.join(tmpdir(), 'liup-codex-'));
  t.after(() => rm(home, {force: true, recursive: true}));
  const pkgHome = path.join(home, 'custom codex home');
  const visible = path.join(home, 'commands');
  const root = path.join(pkgHome, 'packages', 'standalone');
  const releaseName = '0.171.0-' + target;
  const release = path.join(root, 'releases', releaseName);
  const current = path.join(root, 'current');
  const exe = platform === 'win32' ? 'codex.exe' : 'codex';
  const entrypoint = 'bin/' + exe;
  const manifest = {layoutVersion: 1, variant: 'codex', version: '0.171.0', target, entrypoint};
  await mkdir(path.join(release, 'bin'), {recursive: true});
  await writeFile(path.join(release, entrypoint), 'test executable', {mode: 0o755});
  await writeFile(path.join(release, 'codex-package.json'), JSON.stringify(manifest));
  await writeFile(path.join(root, 'auto-update-version'), releaseName);
  await symlink(release, current, platform === 'win32' ? 'junction' : 'dir');
  if (platform === 'win32') {
    await symlink(path.join(current, 'bin'), visible, 'junction');
  } else {
    await mkdir(visible);
    await symlink(path.join(current, entrypoint), path.join(visible, exe), 'file');
  }
  const env = {CODEX_HOME: pkgHome, CODEX_INSTALL_DIR: visible};
  return {root, current, release, releaseName, manifest, visible, env, home,
    detect: () => detectCodex({home, env, platform, arch})};
}

for (const [platform, arch, target] of [
  ['win32', 'x64', 'x86_64-pc-windows-msvc'],
  ['linux', 'arm64', 'aarch64-unknown-linux-musl'],
  ['darwin', 'x64', 'x86_64-apple-darwin'],
]) {
  test(platform + ' binds guarded standalone updates to the original release, home and command directory', async t => {
    const f = await fixture(t, platform, arch, target);
    const item = await f.detect();
    assert.equal(item.installed, f.manifest.version);
    assert.equal(item.target, target);
    assert.equal(item.scope, f.root);
    assert.equal(item.blocked, undefined);
    assert.deepEqual(item.installerEnv, {
      CODEX_HOME: f.env.CODEX_HOME, CODEX_INSTALL_DIR: f.visible,
      CODEX_RELEASE: 'latest', CODEX_NON_INTERACTIVE: '1', CODEX_INSTALLER_USE_RELEASES_OPENAI_COM: '1',
      CODEX_INSTALL_IF_LATEST: '1', CODEX_INSTALL_IF_CURRENT: '0',
      CODEX_UPDATE_FROM_RELEASE: f.releaseName, CODEX_INSTALL_DAEMON_ONLY: '0', CODEX_INSTALL_DEFER_SELECTION: '0',
    });
  });
}

test('a pinned or mismatched selection stays read-only', async t => {
  const f = await fixture(t, 'linux', 'x64', 'x86_64-unknown-linux-musl');
  f.env.CODEX_RELEASE = f.manifest.version;
  assert.ok((await f.detect()).blocked);
  delete f.env.CODEX_RELEASE;
  const marker = path.join(f.root, 'auto-update-version');
  await rm(marker);
  assert.ok((await f.detect()).blocked);
  await writeFile(marker, '0.170.0-' + f.manifest.target);
  assert.ok((await f.detect()).blocked);
});

test('x64 Node detects an ARM64 Windows package and reports it read-only', async t => {
  const f = await fixture(t, 'win32', 'x64', 'aarch64-pc-windows-msvc');
  const found = await f.detect();
  assert.equal(found.target, 'aarch64-pc-windows-msvc');
  assert.equal(found.installed, f.manifest.version);
  assert.ok(found.blocked);
  assert.equal(found.installerEnv, undefined);
});

test('an emulated x64 Node and package on ARM Windows cannot silently switch to the ARM build', async t => {
  const f = await fixture(t, 'win32', 'x64', 'x86_64-pc-windows-msvc');
  f.env.PROCESSOR_ARCHITEW6432 = 'ARM64';
  assert.ok((await f.detect()).blocked);
  assert.equal((await f.detect()).installerEnv, undefined);
});

test('ignores wrong package identity or a detached visible command that would be overwritten', async t => {
  const f = await fixture(t, 'linux', 'x64', 'x86_64-unknown-linux-musl');
  const file = path.join(f.release, 'codex-package.json');
  await writeFile(file, JSON.stringify({...f.manifest, variant: 'other'}));
  assert.equal(await f.detect(), null);
  await writeFile(file, JSON.stringify(f.manifest));
  const launcher = path.join(f.visible, 'codex');
  await rm(launcher);
  await symlink(path.join(f.release, f.manifest.entrypoint), launcher, 'file');
  assert.equal(await f.detect(), null);
});
