import test from 'node:test';
import assert from 'node:assert/strict';
import WinGetProvider from './plugin.mjs';

const table = [
  'Name        Id             Version  Available  Source',
  '-----------------------------------------------------',
  'Demo        Vendor.Demo    1.0      2.0        winget',
  '飞书        Vendor.Chat    3.0                 winget',
  'Local       ARP\\User\\A     4.0',
].join('\r\n');

function fromTable(stdout) {
  return new WinGetProvider({platform:'win32', run: file => file === 'winget.exe'
    ? {status:0, stdout}
    : {status:3}});
}

test('read WinGet candidates, CJK names and unmatched local software', () => {
  const provider = fromTable(table);
  const items = provider.listInstalledSoftware();
  assert.equal(items.length, 3);
  assert.equal(items[1].name, '飞书');
  assert.deepEqual(provider.checkForUpdates(items).map(({ status }) => status),
    ['update_available', 'not_reported', 'unknown']);
  assert.equal(provider.checkForUpdates(items)[0].candidate, '2.0');
});

test('accept localized headers and no update column', () => {
  const provider = fromTable('名称        ID             版本     源\n----------------------------------------\n飞书        Vendor.Chat    1.0      winget');
  const items = provider.listInstalledSoftware();
  assert.equal(items[0].id, JSON.stringify(['winget', 'Vendor.Chat']));
  assert.equal(items[0].scope, 'winget');
  assert.equal(provider.checkForUpdates(items)[0].status, 'not_reported');
});

test('reject malformed output and refuse uncertain or stale matches', () => {
  assert.throws(() => fromTable('source unreachable').listInstalledSoftware(), {name:'ProviderError'});
  const rows = [
    {key:'Vendor.Demo', name:'Demo', installed:'1.0', candidate:'2.0', source:'winget'},
    {key:'Vendor.Chat', name:'飞书', installed:'3.0', source:'winget'},
    {key:'local', name:'Local', installed:'4.0', source:''},
  ];
  const provider = new WinGetProvider({platform:'win32', run: () => ({status:0, stdout:JSON.stringify(rows)})});
  const items = provider.listInstalledSoftware();
  rows[0].installed = '1.1';
  assert.equal(provider.checkForUpdates(items)[0].status, 'unknown');
  rows[0].key = 'Vendor…';
  assert.equal(provider.checkForUpdates(provider.listInstalledSoftware())[0].status, 'unknown');
  rows.push({...rows[1]});
  const findings = provider.checkForUpdates(provider.listInstalledSoftware());
  assert.equal(new Set(findings.map(x => x.id)).size, 4);
  assert.equal(findings[1].status, 'unknown');
  assert.equal(findings[3].status, 'unknown');
});

test('unavailable platform and missing winget probe are explicit', () => {
  const noCommand = () => ({ error: { code: 'ENOENT' }, status: null });
  assert.equal(new WinGetProvider({platform:'linux', run:noCommand}).getAvailability().available, false);
  assert.equal(new WinGetProvider({platform:'win32', run:noCommand}).getAvailability().available, false);
});

test('prefer structured WinGet records and preserve an unavailable candidate as unknown', () => {
  const run = file => {
    assert.equal(file, 'pwsh.exe');
    return {status:0, stdout:JSON.stringify([
      {key:'a',name:'A',installed:'1',source:'winget',hasUpdate:true,candidate:''},
    ])};
  };
  const provider = new WinGetProvider({platform:'win32', run});
  const items = provider.listInstalledSoftware();
  const results = provider.checkForUpdates(items);
  assert.equal(results[0].status, 'unknown');
});

test('a failed all-source query falls back without accepting agreements', () => {
  const run = (file, args) => {
    if (file === 'pwsh.exe') return {status:3};
    assert.equal(file, 'winget.exe');
    if (args[0] === 'pin') return {status:1,stdout:''};
    assert.equal(args[0], 'list');
    assert.ok(args.includes('--disable-interactivity'));
    assert.ok(!args.includes('--accept-source-agreements'));
    if (!args.includes('--source')) return {status:1};
    return {status:0,stdout:'Name        Id             Version  Available\n----------------------------------------------\nDemo        Vendor.Demo    1.0      2.0'};
  };
  const provider = new WinGetProvider({platform:'win32', run});
  const items = provider.listInstalledSoftware();
  assert.equal(items[0].scope, 'winget');
  const results = provider.checkForUpdates(items);
  assert.match(results[0].detail, /Only the winget source/);
});

function upgradeFixture(rows, pins = 'There are no pins configured.', status = 0) {
  const upgrades = [];
  const provider = new WinGetProvider({platform:'win32', run(file, args) {
    if (file === 'pwsh.exe') return {status:0, stdout:JSON.stringify(rows)};
    if (args[0] === 'pin') {
      assert.equal(args[1], 'list');
      return {status:0, stdout:pins};
    }
    assert.equal(file, 'winget.exe');
    assert.equal(args[0], 'upgrade');
    upgrades.push(args);
    return {status};
  }});
  return {provider, upgrades};
}

const demoRow = {key:'Vendor.Demo', name:'Demo', source:'winget', installed:'1.0', candidate:'2.0'};
test('WinGet uses a unique exact selector and reports a restart', () => {
  const {provider, upgrades} = upgradeFixture([demoRow], '没有已配置包钉。', 0x8A150109);
  const [item] = provider.listInstalledSoftware();
  assert.deepEqual(provider.checkForUpdates([item])[0].updateAction, {mode:'exact'});
  assert.equal(provider.updateSoftware({item, expectedCandidate:'2.0', mode:'exact'}).status, 'restart_required');
  assert.deepEqual(upgrades, [['upgrade', '--id', 'Vendor.Demo', '--exact', '--source', 'winget', '--version', '2.0', '--disable-interactivity']]);
});

test('WinGet blocks duplicate selectors, stale targets, unsafe arguments and uncertain pins', () => {
  const pinned = 'Name  Id           Version  Source  Pin type  Pinned version\n' +
    '------------------------------------------------------------\nDemo  Vendor.Demo  1.0      winget  Pinning';
  for (const [rows, pins, target] of [
    [[demoRow, {...demoRow, name:'Other'}], undefined, '2.0'],
    [[demoRow], pinned, '2.0'], [[demoRow], 'pin source unavailable', '2.0'],
    [[demoRow], undefined, '3.0'], [[{...demoRow,key:'--all'}], undefined, '2.0'],
    [[{...demoRow,candidate:'Latest'}], undefined, 'Latest'],
  ]) {
    const {provider, upgrades} = upgradeFixture(rows, pins);
    const [item] = provider.listInstalledSoftware();
    assert.equal(provider.updateSoftware({item, expectedCandidate:target, mode:'exact'}).status, 'stale');
    assert.deepEqual(upgrades, []);
  }
});

test('WinGet keeps unrelated updates available in the presence of an ordinary pin', () => {
  const pins = 'Name  Id           Version  Source  Pin type  Pinned version\n' +
    '------------------------------------------------------------\nMore  Vendor.More  3.0      winget  Pinning';
  const {provider} = upgradeFixture([demoRow, {...demoRow, name:'More',key:'Vendor.More',installed:'3.0',candidate:'4.0'}], pins);
  const outcomes = provider.checkForUpdates(provider.listInstalledSoftware());
  assert.deepEqual(outcomes[0].updateAction, {mode:'exact'});
  assert.match(outcomes[1].updateAction.reason, /锁定/);
});
