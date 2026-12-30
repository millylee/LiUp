import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {detectAntigravity, latestAntigravity} from './antigravity.mjs';

const marker = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';
const updaterStrings = Buffer.from(marker + '\0AGY_CLI_DISABLE_AUTO_UPDATE');
const rule = JSON.parse(await readFile(new URL('./rules/antigravity.json', import.meta.url), 'utf8'));

async function fixture(t, platform) {
  const home = await mkdtemp(path.join(tmpdir(), 'liup-agy-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const env = {LOCALAPPDATA: path.join(home, 'Local'), PATH: home};
  const scope = platform === 'win32'
    ? path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : path.join(home, '.local', 'bin', 'agy');
  await mkdir(path.dirname(scope), {recursive: true});
  return {env, home, platform, arch: 'x64', scope};
}

test('probes a native installation with auto-update disabled only in the child', async t => {
  const config = await fixture(t, 'linux');
  const elf = Buffer.alloc(120);
  elf.write('\x7fELF\x02\x01');
  elf.writeUInt16LE(183, 18); // AArch64 static musl build, observed from an x64 Node process.
  elf.writeBigUInt64LE(64n, 32);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(1, 56);
  elf.writeUInt32LE(1, 64);
  await writeFile(config.scope, Buffer.concat([elf, updaterStrings]));
  const item = await detectAntigravity({...config, execFile: async (file, args, options) => {
    assert.equal(file, config.scope);
    assert.deepEqual(args, ['--version']);
    assert.equal(options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    return {stdout: '1.4.3\n'};
  }});
  assert.equal(item.installed, '1.4.3');
  assert.equal(item.scope, config.scope);
  assert.equal(item.target, 'linux_arm64_musl');
  assert.match(item.blocked, /agy update/);
  assert.equal(config.env.AGY_CLI_DISABLE_AUTO_UPDATE, undefined);
});

test('reads PE, Mach-O and dynamically linked ELF architectures from the installed file', async t => {
  const pe = Buffer.alloc(512);
  pe.write('MZ');
  pe.writeUInt32LE(128, 60);
  pe.write('PE\0\0', 128);
  pe.writeUInt16LE(0xaa64, 132);
  const macho = Buffer.alloc(64);
  macho.writeUInt32LE(0xfeedfacf);
  macho.writeUInt32LE(0x01000007, 4);
  const elf = Buffer.alloc(160);
  elf.write('\x7fELF\x02\x01');
  elf.writeUInt16LE(62, 18);
  elf.writeBigUInt64LE(64n, 32);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(1, 56);
  elf.writeUInt32LE(3, 64); // PT_INTERP.
  const loader = '/lib64/ld-linux-x86-64.so.2\0';
  elf.writeBigUInt64LE(120n, 72);
  elf.writeBigUInt64LE(BigInt(loader.length), 96);
  elf.write(loader, 120);
  for (const [platform, header, target] of [
    ['win32', pe, 'windows_arm64'], ['darwin', macho, 'darwin_amd64'], ['linux', elf, 'linux_amd64'],
  ]) {
    const config = await fixture(t, platform);
    await writeFile(config.scope, Buffer.concat([header, updaterStrings]));
    const item = await detectAntigravity({...config, execFile: async () => ({stdout:'1.2.0'})});
    assert.equal(item.target, target);
  }
});

test('ignores PATH matches, shell wrappers and unrelated native executables before probing', async t => {
  const config = await fixture(t, 'linux');
  config.execFile = () => assert.fail('unexpected version probe');
  await writeFile(path.join(config.home, 'agy'), 'anything');
  assert.equal(await detectAntigravity(config), null);
  await writeFile(config.scope, '#!/bin/sh\n' + marker + ' AGY_CLI_DISABLE_AUTO_UPDATE');
  assert.equal(await detectAntigravity(config), null);
  await writeFile(config.scope, Buffer.from('\x7fELF\x02\x01 unrelated application'));
  assert.equal(await detectAntigravity(config), null);
});

test('reads only the selected platform manifest and validates the reported version', async () => {
  const check = (target, body) => latestAntigravity({rule, record: {target},
    fetchMetadata: async url => {
      assert.equal(url, marker + '/manifests/' + target + '.json');
      return JSON.stringify(body);
    },
  });
  assert.equal(await check('windows_amd64', {version:'1.4.0'}), '1.4.0');
  assert.equal(await check('darwin_arm64', {version:'1.4.0'}), '1.4.0');
  await assert.rejects(check('windows_amd64', {version:'version missing'}));
  await assert.rejects(check('darwin_x86', {version:'1.4.0'}));
});
