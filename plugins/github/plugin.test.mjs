import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {crc32} from 'node:zlib';
import GitHubProvider from './plugin.mjs';
import {inspect, install, sha256} from './install.mjs';

const goodZip = Buffer.from('controlled archive');
const repo = 'example/portable';
const name = 'portable-2.0.0-windows-x64.zip';
const url = 'https://github.com/' + repo + '/releases/download/v2.0.0/' + name;
const asset = {name, browser_download_url:url, state:'uploaded', size:goodZip.length, digest:'sha256:' + sha256(goodZip)};
const release = {tag_name:'v2.0.0', draft:false, prerelease:false, assets:[asset]};

async function folder(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'liup-gh-test-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}

test('GitHub release matching and authorization fail closed', {skip:process.platform !== 'win32'}, async t => {
  const dir = await folder(t);
  const config = path.join(dir, 'github.json');
  const recipe = {name:'portable', repo, root:path.join(dir, 'portable'), asset:'portable-{version}-windows-x64.zip',
    member:'portable.exe', versionPrefix:'portable ', tagPrefix:'v', pins:{'2.0.0':sha256(goodZip)}};
  await writeFile(config, JSON.stringify([recipe]));
  let metadata = release;
  let payload = goodZip;
  let mode;
  let writes = 0;
  const provider = new GitHubProvider({
    arch:'x64', env:{LIUP_GITHUB_CONFIG:config}, inspectLocal:async () => ({version:'1.0.0'}),
    fetchImpl:async (address, options) => {
      assert.equal(options.redirect, 'manual');
      if (mode === 'disconnect') throw new Error('ECONNRESET');
      if (mode === 'timeout') { assert.ok(options.signal); throw new DOMException('timeout', 'TimeoutError'); }
      if (address.host === 'api.github.com') {
        assert.equal(address.pathname, '/repos/example/portable/releases/latest');
        return Response.json(metadata);
      }
      assert.equal(address.href, url);
      if (mode === 'redirect') return Response.redirect('https://example.org/download');
      return new Response(payload);
    },
    replace:async () => { writes++; return {status:'completed'}; },
  });
  const [item] = await provider.listInstalledSoftware();
  const check = async () => (await provider.checkForUpdates([item]))[0];
  const update = () => provider.updateSoftware({item, expectedCandidate:'2.0.0', mode:'exact'});
  assert.equal((await check()).updateAction.mode, 'exact');
  assert.equal(writes, 0);
  for (const assets of [[], [asset, {...asset, name:name.toUpperCase()}],
    [{...asset, digest:null}], [{...asset, browser_download_url:'https://example.org/wrong'}]]) {
    metadata = {...release, assets};
    assert.ok((await check()).updateAction.reason);
    assert.equal((await update()).status, 'stale');
  }
  for (const change of [{prerelease:true}, {draft:true}, {tag_name:'v2.0'}, {tag_name:'2.0.0'}]) {
    metadata = {...release, ...change};
    assert.equal((await check()).status, 'unknown');
  }
  metadata = release;
  for (mode of ['timeout', 'disconnect']) assert.equal((await check()).status, 'unknown');
  mode = 'redirect';
  assert.equal((await update()).status, 'failed');
  mode = undefined;
  payload = Buffer.alloc(goodZip.length);
  assert.match((await update()).detail, /SHA-256/);
  assert.equal(writes, 0);
  payload = goodZip;
  assert.equal((await update()).status, 'completed');
  assert.equal(writes, 1);
  await writeFile(config, JSON.stringify([recipe, {...recipe, root:path.join(recipe.root, 'inner')}]));
  assert.equal((await provider.getAvailability()).available, false);
});

function zip(entries) {
  const locals = [], index = [];
  let offset = 0, centralLength = 0;
  for (const [name, bytes, attrs = 0, declared = bytes.length] of entries) {
    const filename = Buffer.from(name);
    const local = Buffer.alloc(30);
    const central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(attrs, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, filename, bytes);
    index.push(central, filename);
    offset += local.length + filename.length + bytes.length;
    centralLength += central.length + filename.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...index, end]);
}

function pe(versionByte) {
  // Minimal PE header for arch checking. Tests inject the observer and never run this fixture.
  const bytes = Buffer.alloc(128);
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(64, 60);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes[100] = versionByte;
  return bytes;
}

test('ZIP isolation, occupancy and staged rollback', {skip:process.platform !== 'win32'}, async t => {
  const dir = await folder(t);
  const root = path.join(dir, 'managed');
  const rule = {root, owner:sha256('test-owner'), arch:'x64', member:'portable.exe', executable:'portable.exe'};
  const before = pe(1);
  const after = pe(2);
  const initial = zip([['portable.exe', before]]);
  const upgrade = zip([['portable.exe', after]]);
  const observe = async () => {};
  const fresh = bytes => install(rule, '未安装', '1.0.0', bytes, {observe});
  for (const invalid of [
    ['../escape.exe', before], ['nested\\escape.exe', before], ['nested/file:ads', before],
    ['NUL.txt', before], ['PORTABLE.EXE', before], ['symlink', before, 0xa0000000],
    ['reparse', before, 0x400], ['large', before, 0, 67108865],
  ]) {
    assert.equal((await fresh(zip([['portable.exe', before], invalid]))).status, 'failed');
    assert.equal(await inspect(rule), null);
  }
  await mkdir(root);
  assert.equal((await fresh(initial)).status, 'stale');
  await rm(root, {recursive:true});
  await symlink(dir, root, 'junction');
  assert.equal((await fresh(initial)).status, 'stale');
  await rm(root);
  assert.equal((await fresh(initial)).status, 'completed');

  const userFile = path.join(root, 'user.conf');
  await writeFile(userFile, 'keep');
  const lock = path.join(dir, '.liup-lock-' + sha256(root.toLowerCase()).slice(0, 24));
  await mkdir(lock);
  assert.equal((await install(rule, '1.0.0', '2.0.0', upgrade, {observe})).status, 'failed');
  await rm(lock, {recursive:true});

  let calls = 0;
  const occupancy = await install(rule, '1.0.0', '2.0.0', upgrade, {observe, move:async (from, to) => {
    if (++calls === 2) throw Object.assign(Error('simulated sharing violation'), {code:'EPERM'});
    await rename(from, to);
  }});
  assert.equal(occupancy.status, 'failed');
  assert.match(occupancy.detail, /已恢复/);
  assert.equal((await inspect(rule)).version, '1.0.0');

  calls = 0;
  const verification = await install(rule, '1.0.0', '2.0.0', upgrade, {observe:async () => {
    if (++calls === 2) throw Error('simulated final verification error');
  }});
  assert.equal(verification.status, 'failed');
  assert.equal((await inspect(rule)).hash, sha256(before));
  assert.equal((await install(rule, '1.0.0', '2.0.0', upgrade, {observe})).status, 'completed');
  assert.equal((await inspect(rule)).hash, sha256(after));
  assert.equal(await readFile(userFile, 'utf8'), 'keep');
});
