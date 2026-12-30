import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./runner.mjs', import.meta.url));

function moduleFixture(t, source, api) {
  const dir = mkdtempSync(path.join(tmpdir(), 'liup provider '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'plugin.mjs');
  writeFileSync(entry, source);
  return request => {
    const args = api ? [runner, '--api', api, entry] : [runner, entry];
    const child = spawnSync(process.execPath, args, {
      input: JSON.stringify({ protocol: 1, ...request }), encoding: 'utf8', windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
}

test('the full interface is checked before any method runs', t => {
  const call = moduleFixture(t, "export default {probe() { throw new Error('should not run'); }}");
  assert.match(call({operation:'probe'}).error, /missing.*inventory/i);
});

test('unexpected exceptions stay private and intentional provider errors are visible', t => {
  const call = moduleFixture(t, `
    export default {
      probe() { throw new Error('sensitive details'); },
      async inventory() { throw Object.assign(new Error('source unavailable'), {name:'ProviderError'}); },
      check() { return {}; }
    };`);
  assert.deepEqual(call({operation:'probe'}), {error:'Provider operation failed'});
  assert.deepEqual(call({operation:'inventory'}), {error:'source unavailable'});
  assert.match(call({operation:'check', items:[]}).error, /array/i);
  assert.match(call({operation:'constructor'}).error, /unknown operation/i);
});

const v2 = 'node-provider-v2';

test('v2 dispatches only declared operations and binds the class instance', t => {
  const call = moduleFixture(t, `
    export default class Example {
      #version = "2";
      getAvailability() { return { available:true, detail:"ready" }; }
      async listInstalledSoftware() { return []; }
      checkForUpdates(items) { return items.map(({id}) => ({id,status:"update_available",candidate:this.#version})); }
      internalHelper() { throw new Error("internal"); }
    }`, v2);
  assert.deepEqual(call({operation:'check', items:[{id:'a'}]}), {results:[{id:'a',status:'update_available',candidate:'2'}]});
  for (const operation of ['internalHelper','constructor','toString','checkForUpdates','__proto__']) {
    assert.match(call({operation}).error, /unknown operation/i);
  }
});

test('v2 infers inventory-only and preserves disabled checks on older tools', t => {
  const simple = 'listInstalledSoftware() { return []; }';
  const make = (availability, method = '') => moduleFixture(t,
    `export default class { getAvailability(){ return ${availability}; } ${simple} ${method} }`, v2);
  const onlyList = make('{available:true,detail:"local only"}');
  assert.deepEqual(onlyList({operation:'probe'}), {available:true,detail:'local only',can_check:false});
  assert.match(onlyList({operation:'check',items:[]}).error, /checkForUpdates/);
  const limited = make('{available:true,detail:"old tool",canCheckForUpdates:false}', 'checkForUpdates(){return [];}');
  assert.equal(limited({operation:'probe'}).can_check, false);
  assert.match(make('{available:true,detail:"wrong",canCheckForUpdates:true}')({operation:'probe'}).error, /checkForUpdates/);
});

test('v2 rejects invalid class exports and missing required methods', t => {
  for (const [source, message] of [
    ['export default {}', /class|constructor/i],
    ['export default class { getAvailability() {} }', /listInstalledSoftware/],
    ['export default class { getAvailability() {} listInstalledSoftware(){} checkForUpdates=1 }', /checkForUpdates/],
  ]) assert.match(moduleFixture(t, source, v2)({operation:'probe'}).error, message);
});

test('execution is an optional v2 capability with a fixed operation and a typed request', t => {
  const call = moduleFixture(t, `export default class {
    getAvailability(){return {available:true, detail:'demo'}}
    listInstalledSoftware(){return []}
    checkForUpdates(){return []}
    updateSoftware({item,expectedCandidate,mode}){return {status:'completed',detail:item.name+expectedCandidate+mode}}
  }`, v2);
  assert.equal(call({operation:'probe'}).can_update, true);
  const request = {item:{name:'sample',id:'a',installed:'1',scope:'local'},expectedCandidate:'2',mode:'exact'};
  assert.deepEqual(call({operation:'update', ...request}),{status:'completed',detail:'sample2exact'});
  assert.ok(call({operation:'updateSoftware', ...request}).error);
  assert.ok(call({operation:'update', ...request, mode:'custom'}).error);
});

test('official Node modules export just the provider class with the four public hooks', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const id of ['choco', 'native', 'npm', 'scoop', 'winget']) {
    const manifestUrl = new URL(`../../plugins/${id}/plugin.json`, import.meta.url);
    const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
    assert.equal(manifest.api, v2, id);
    const module = await import(new URL(manifest.entry, manifestUrl));
    assert.deepEqual(Object.keys(module), ['default'], id);
    const instance = new module.default();
    const hooks = ['checkForUpdates', 'getAvailability', 'listInstalledSoftware', 'updateSoftware'];
    assert.deepEqual(Object.getOwnPropertyNames(module.default.prototype).filter(k => k !== 'constructor').sort(), hooks, id);
    assert.deepEqual(Object.keys(instance), [], id);
  }
});
