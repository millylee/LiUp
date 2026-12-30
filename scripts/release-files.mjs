import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { archive, inspect } from './check-release.mjs';
import { checkPackage, metadata } from '../windows/self-update.mjs';

export const repository = readFileSync(new URL('../windows/repository.txt', import.meta.url), 'utf8');
export const stable = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
export const commitId = /^[a-f0-9]{40}$/;
export const setupName = 'liup-windows-x64-setup.exe';
const portableName = 'liup-windows.zip';
const checksumName = 'SHA256SUMS.txt';
const signedName = 'liup-windows-x64.json';
export const inputName = 'draft-input.json';
const payloadName = 'update-payload.json';
const sourceName = version => 'liup-' + version + '-source.zip';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const rootFiles = new Set(['.gitattributes', '.gitignore', 'Cargo.lock', 'Cargo.toml',
  'INSTALL.md', 'LICENSE', 'README.md', 'RELEASE.md', 'THIRD-PARTY.md', 'build.rs', 'install.ps1']);
const sourcePath = /^(?:\.github\/workflows\/[^/]+\.yml|assets\/.+\.(?:ico|svg)|docs\/.+\.(?:md|png)|desktop\/.+\.(?:rs|json)|plugins\/.+\.(?:css|html|js|json|mjs|ps1|svg)|scripts\/(?:licenses\/\.gitattributes|.+\.(?:json|mjs|ps1|txt))|sdk\/node\/.+\.(?:mjs|ts)|(?:src|tests)\/[^/]+\.rs|windows\/[^/]+\.(?:rs|mjs|txt))$/;
const portablePaths = readFileSync(new URL('../windows/files.txt', import.meta.url), 'utf8').trim().split(/\r?\n/);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const utf8 = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const json = value => JSON.stringify(value, null, 2) + '\n';
const file = (dir, name) => {
  const path = join(dir, name);
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.size > 0 && stat.size <= 128 * 1024 * 1024, 'Invalid file ' + name);
  return readFileSync(path);
};

export function assetNames(version) {
  assert(stable.test(version), 'Invalid stable version');
  return [setupName, portableName, sourceName(version), 'manifest.csv', 'windows-manifest.csv', checksumName];
}

export function packageVersion(cargo, lock) {
  const pkg = cargo.match(/^\[package\]\r?\n([^\[]+)/m)?.[1];
  const version = pkg?.match(/^version = "([^"]+)"\r?$/m)?.[1];
  const matches = [...lock.matchAll(/^\[\[package\]\]\r?\nname = "liup"\r?\nversion = "([^"]+)"\r?$/gm)];
  assert(pkg && /^name = "liup"\r?$/m.test(pkg) && version && stable.test(version) &&
    matches.length === 1 && matches[0][1] === version, 'Cargo package and lock versions must agree');
  return version;
}

function entries(zip, allowed) {
  const files = new Map();
  archive(zip, (name, bytes) => {
    assert(/^[\w./-]+$/.test(name) && allowed(name), 'Unexpected archive path ' + name);
    files.set(name, bytes);
  });
  return files;
}

function manifest(files) {
  return 'path,sha256\n' + [...files.keys()].sort(compare)
    .map(path => path + ',' + sha(files.get(path)) + '\n').join('');
}

export function bootstrapPins(files, version, size, digest) {
  const script = utf8(files.get('install.ps1'));
  const doc = utf8(files.get('INSTALL.md'));
  const raw = 'https://raw.githubusercontent.com/' + repository + '/v' + version + '/install.ps1';
  assert(script.includes("$api = 'https://api.github.com/repos/" + repository + '/releases/tags/v' + version + "'") &&
    script.includes("$assets = 'https://github.com/" + repository + '/releases/download/v' + version + "/'") &&
    new RegExp('^\\$size = ' + size + '\\r?$', 'm').test(script) &&
    new RegExp("^\\$sha = '" + digest + "'\\r?$", 'm').test(script), 'Installer script pins differ');
  assert(doc.split(/\r?\n/).some(line => line.startsWith("& { $s = irm '" + raw + "' ") &&
    line.includes("-ne '" + sha(Buffer.from(script)).toUpperCase() + "'")) &&
    doc.includes(String(size)) && doc.includes(digest), 'Install documentation pins differ');
}

function packageDetails(dir, version) {
  const setup = file(dir, setupName);
  const portable = file(dir, portableName);
  const source = entries(file(dir, sourceName(version)), name => rootFiles.has(name) || sourcePath.test(name));
  for (const name of [...rootFiles, 'windows/files.txt', 'windows/repository.txt', 'scripts/licenses/index.json']) {
    assert(source.has(name), 'Missing source file ' + name);
  }
  assert.equal(packageVersion(utf8(source.get('Cargo.toml')), utf8(source.get('Cargo.lock'))), version);
  assert.equal(utf8(source.get('windows/repository.txt')), repository);
  // Take the portable inventory from the candidate source, including changes since the validator was shipped.
  const listed = utf8(source.get('windows/files.txt')).trim().split(/\r?\n/);
  const bundle = entries(portable, name => listed.includes(name));
  assert.deepEqual([...bundle.keys()].sort(compare), listed.sort(compare));
  for (const name of ['LICENSE', 'THIRD-PARTY.md', 'THIRD-PARTY.txt', 'liup.exe',
    'maintenance/launcher.exe', 'plugins/desktop/desktop.exe']) {
    assert(bundle.has(name) && bundle.get(name).length, 'Missing portable file ' + name);
  }
  for (const name of portablePaths.filter(name => name.endsWith('.exe'))) {
    const bytes = bundle.get(name);
    assert(bytes, 'Missing executable ' + name);
    checkPackage(bytes, { size: bytes.length, sha256: sha(bytes) });
  }
  assert.equal(utf8(bundle.get('maintenance/repository.txt')), repository);
  assert(bundle.get('LICENSE').equals(source.get('LICENSE')), 'License differs from source');
  const prefixEnd = setup.length - 40 - portable.length;
  assert(prefixEnd >= 64 && setup.readBigUInt64LE(setup.length - 40) === BigInt(portable.length) &&
    setup.subarray(prefixEnd, setup.length - 40).equals(portable) &&
    sha(setup.subarray(0, -32)) === setup.subarray(-32).toString('hex'), 'Installer envelope differs from the portable ZIP');
  inspect(setup.subarray(0, prefixEnd));
  const payload = { schema: 1, repository, platform: 'windows-x64', version,
    asset: setupName, size: setup.length, sha256: sha(setup) };
  checkPackage(setup, payload);
  return { source, bundle, payload };
}

function sums(dir, names) {
  return [...names].sort(compare).map(name => sha(file(dir, name)) + '  ' + name + '\n').join('');
}

function assertProvenance(input) {
  const { mode, commit, refTip, runId, runAttempt, version } = input;
  assert(stable.test(version) && commitId.test(commit) && commitId.test(refTip) &&
    Number.isSafeInteger(runId) && Number.isSafeInteger(runAttempt), 'Invalid release provenance');
  assert(mode === 'local' ? runId === 0 && runAttempt === 0 :
    (mode === 'tag' || mode === 'rehearsal') && runId > 0 && runAttempt > 0, 'Invalid release mode');
  assert(mode === 'tag' || refTip === commit, 'Unexpected ref object');
}

export function assemble(dir, provenance) {
  assertProvenance(provenance);
  const { version } = provenance;
  const assets = assetNames(version);
  const { source, bundle, payload } = packageDetails(dir, version);
  if (provenance.mode === 'tag') bootstrapPins(source, version, payload.size, payload.sha256);
  writeFileSync(join(dir, 'manifest.csv'), manifest(source), { flag: 'wx' });
  writeFileSync(join(dir, 'windows-manifest.csv'), manifest(bundle), { flag: 'wx' });
  writeFileSync(join(dir, checksumName), sums(dir, assets.filter(n => n !== checksumName)), { flag: 'wx' });
  writeFileSync(join(dir, payloadName), json(payload), { flag: 'wx' });
  const input = {
    mode: provenance.mode, version, commit: provenance.commit, refTip: provenance.refTip,
    runId: provenance.runId, runAttempt: provenance.runAttempt, repository, tag: 'v' + version,
    assets: assets.map(name => ({ name, sha256: sha(file(dir, name)) })),
    draft: true, prerelease: false,
  };
  writeFileSync(join(dir, inputName), json(input), { flag: 'wx' });
  return verifyArtifacts(dir, provenance);
}

export function verifyArtifacts(dir, expected = {}, phase = 'unsigned') {
  const input = JSON.parse(utf8(file(dir, inputName)));
  assertProvenance(input);
  for (const [field, value] of Object.entries(expected)) assert.equal(input[field], value, field + ' differs');
  const { version } = input;
  const names = assetNames(version);
  assert(input.repository === repository && input.tag === 'v' + version &&
    input.draft === true && input.prerelease === false, 'Invalid draft input');
  const artifacts = [...names, inputName, payloadName];
  if (phase !== 'unsigned') artifacts.push(signedName);
  assert.deepEqual(readdirSync(dir).sort(compare), artifacts.sort(compare), 'Artifact allowlist differs');
  const { source, bundle, payload } = packageDetails(dir, version);
  if (input.mode === 'tag') bootstrapPins(source, version, payload.size, payload.sha256);
  assert.equal(utf8(file(dir, 'manifest.csv')), manifest(source));
  assert.equal(utf8(file(dir, 'windows-manifest.csv')), manifest(bundle));
  assert.deepEqual(JSON.parse(utf8(file(dir, payloadName))), payload);
  const checksumInputs = names.filter(n => n !== checksumName);
  if (phase !== 'unsigned') verifySignature(dir, version, payload);
  const checksums = sums(dir, phase === 'final' ? [...checksumInputs, signedName] : checksumInputs);
  assert.equal(utf8(file(dir, checksumName)), checksums);
  const unsignedChecksumHash = sha(sums(dir, checksumInputs));
  assert.deepEqual(input.assets, names.map(name =>
    ({ name, sha256: name === checksumName ? unsignedChecksumHash : sha(file(dir, name)) })));
  return input;
}

function verifySignature(dir, version, payload) {
  const pin = readFileSync(new URL('../windows/self-update.mjs', import.meta.url), 'utf8')
    .match(/^const PIN = '([A-Za-z0-9+/=]+)';$/m)?.[1];
  const key = createPublicKey({ key: Buffer.from(pin, 'base64'), type: 'spki', format: 'der' });
  const signed = metadata(JSON.parse(utf8(file(dir, signedName))), key, version, Date.now());
  const { expires, ...actual } = signed;
  assert.deepEqual(actual, payload, 'Signed payload differs');
}

export function seal(dir) {
  const input = verifyArtifacts(dir, { mode: 'tag' }, 'ready-to-seal');
  const newSums = sums(dir, [...assetNames(input.version).filter(n => n !== checksumName), signedName]);
  const pending = join(dir, checksumName + '.pending');
  writeFileSync(pending, newSums, { flag: 'wx' });
  try {
    renameSync(pending, join(dir, checksumName));
  } catch (error) {
    unlinkSync(pending);
    throw error;
  }
}

if (import.meta.main) {
  const [command, dir, provenance] = process.argv.slice(2);
  if (command === 'version') {
    console.log(packageVersion(readFileSync('Cargo.toml', 'utf8'), readFileSync('Cargo.lock', 'utf8')));
  } else if (command === 'assemble') {
    console.log(json(assemble(dir, JSON.parse(readFileSync(provenance, 'utf8')))));
  } else if (command === 'verify') {
    console.log(json(verifyArtifacts(dir)));
  } else if (command === 'verify-final') {
    console.log(json(verifyArtifacts(dir, { mode: 'tag' }, 'final')));
  } else if (command === 'seal') {
    seal(dir);
  } else {
    throw Error('Use version, assemble, verify or seal');
  }
}
