import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ChocolateyProvider from './plugin.mjs';

const executable = 'C:\\ProgramData\\chocolatey\\bin\\choco.exe';
const reply = (stdout, status = 0) => ({ status, stdout, stderr: '' });

function fixture(major, inventory, outdated, upgrade) {
  const commands = [];
  const provider = new ChocolateyProvider({
    platform: 'win32', executable,
    execute(file, args) {
      assert.equal(file, executable);
      commands.push(args);
      if (args[0] === '--version') return reply(major + '.3.0');
      if (args[0] === 'list') return inventory;
      if (args[0] === 'outdated') return outdated;
      if (args[0] === 'upgrade' && upgrade) return upgrade;
      throw new Error('unexpected command');
    },
  });
  return {provider, commands};
}

test('lists the active local Chocolatey packages with version-appropriate arguments', () => {
  for (const major of [1, 2]) {
    const {provider, commands} = fixture(major, reply('git|2.42.0\r\n'), null);
    const items = provider.listInstalledSoftware();
    assert.equal(items[0].name, 'git');
    assert.equal(items[0].installed, '2.42.0');
    const list = commands.find(args => args[0] === 'list');
    assert.ok(list.includes('--limit-output'));
    assert.equal(list.includes('--local-only'), major === 1);
  }
});

test('upgrades exactly one existing Chocolatey package at the scanned version', () => {
  for (const [exit, status] of [[0,'completed'], [3010,'restart_required'], [1641,'restart_required'], [2,'unverified'], [1,'failed']]) {
    const {provider, commands} = fixture(2, reply('Git|1.0'), reply('git|1.0|2.0|false'), reply('', exit));
    const [item] = provider.listInstalledSoftware();
    assert.deepEqual(provider.checkForUpdates([item])[0].updateAction, {mode:'exact'});
    assert.equal(provider.updateSoftware({item, expectedCandidate:'2.0', mode:'exact'}).status, status);
    assert.deepEqual(commands.at(-1), ['upgrade', 'Git', '--version=2.0', '--fail-on-not-installed', '--yes']);
  }
});

test('refuses Chocolatey reserved names, duplicates, pins and stale targets', () => {
  for (const [name, listing, pinned, target] of [
    ['all','all|1.0',false,'2.0'], ['--force','--force|1.0',false,'2.0'],
    ['git','git|1.0\ngit|1.1',false,'2.0'], ['git','git|1.0',true,'2.0'], ['git','git|1.0',false,'3.0'],
  ]) {
    const {provider, commands} = fixture(2, reply(listing), reply(name+'|1.0|2.0|'+pinned));
    const [item] = provider.listInstalledSoftware();
    assert.equal(provider.updateSoftware({item, expectedCandidate:target, mode:'exact'}).status, 'stale');
    assert.ok(!commands.some(args => args[0] === 'upgrade'));
  }
});

test('outdated rows handle pins, unavailable source entries, omissions and stale inventory', () => {
  const names = ['Git', 'pinned', 'unfound', 'omitted', 'changed'];
  const listing = names.map(name => name + '|1.0').join('\n');
  const {provider} = fixture(2, reply(listing), reply('git|1.0|2.0|false\npinned|1.0|1.1|true\nunfound|1.0|1.0|false\nchanged|1.1|2.0|false', 2));
  const items = provider.listInstalledSoftware();
  const results = provider.checkForUpdates(items);
  assert.deepEqual(results.map(row => row.id), items.map(item => item.id));
  assert.deepEqual(results.map(row => row.status), ['update_available','unknown','unknown','not_reported','unknown']);
  assert.equal(results[0].candidate, '2.0');
  assert.match(results[1].detail, /pin/i);
});

test('empty enhanced list result and empty outdated result are valid', () => {
  assert.deepEqual(fixture(2, reply('', 2)).provider.listInstalledSoftware(), []);
  const {provider} = fixture(2, reply('git|1.0'), reply(''));
  assert.equal(provider.checkForUpdates(provider.listInstalledSoftware())[0].status, 'not_reported');
});

test('unexpected exit codes and malformed rows report sanitized errors', () => {
  for (const result of [reply('secret output', 1), reply('incomplete'), reply('git|1.0|1.1|false\ngit|1.0|1.2|false'), reply('', 2)]) {
    const {provider} = fixture(2, reply('git|1.0'), result);
    assert.throws(() => provider.checkForUpdates(provider.listInstalledSoftware()), err => {
      assert.equal(err.name, 'ProviderError');
      assert.doesNotMatch(err.message, /secret output/);
      return true;
    });
  }
});

test('module runner reports missing Chocolatey', () => {
  const env = { ...process.env, ChocolateyInstall: '', ProgramData: '' };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') env[key] = '';
  const entry = fileURLToPath(new URL('./plugin.mjs', import.meta.url));
  const runner = fileURLToPath(new URL('../../sdk/node/runner.mjs', import.meta.url));
  const {status, stdout} = spawnSync(process.execPath, [runner, '--api', 'node-provider-v2', entry], {
    env, input: JSON.stringify({protocol: 1, operation: 'probe'}), encoding: 'utf8',
  });
  assert.equal(status, 0);
  assert.equal(JSON.parse(stdout).available, false);
});
