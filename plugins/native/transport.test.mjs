import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fetchMetadata, runInstaller} from './transport.mjs';

const initial = 'https://vendor.example/install';
const cdn = 'https://cdn.example/files/script';
const runner = process.platform === 'win32' ? 'powershell' : 'sh';
const scriptResponse = body => async () => new Response(body, {headers:{'Content-Type':'text/plain'}});

test('fetches text or JSON across relative and cross-origin HTTPS redirects', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(String(url));
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal instanceof AbortSignal);
    if (calls.length === 1) return new Response(null, {status:302, headers:{location:'/release'}});
    if (calls.length === 2) return new Response(null, {status:307, headers:{location:cdn}});
    return new Response('{"tag":"1.2.3"}');
  };
  assert.equal(await fetchMetadata(initial, {fetchImpl}), '{"tag":"1.2.3"}');
  assert.deepEqual(calls, [initial, 'https://vendor.example/release', cdn]);
});

test('rejects insecure destinations including redirects, partial bodies and excessive data', async () => {
  for (const url of ['http://example.invalid/', 'https://user:secret@example.invalid/']) {
    await assert.rejects(fetchMetadata(url, {fetchImpl:() => assert.fail('must reject before connecting')}), /HTTPS/);
  }
  let redirects = 0;
  await assert.rejects(fetchMetadata(initial, {fetchImpl:async () => {
    redirects++;
    return new Response(null, {status:301, headers:{location:'http://bad.example/'}});
  }}), /HTTPS/);
  assert.equal(redirects, 1);
  await assert.rejects(fetchMetadata(initial, {fetchImpl:async () => new Response('partial', {status:206})}), /206/);
  await assert.rejects(fetchMetadata(initial, {fetchImpl:scriptResponse(new Uint8Array(5 * 1024 * 1024))}), /过大/);
  await assert.rejects(fetchMetadata(initial, {fetchImpl:async () => {throw Error('private fixture token');}}), err =>
    !err.message.includes('private fixture token'));
});

test('runs the complete downloaded script once with literal arguments and removes its directory', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'liup-installer-test-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const log = path.join(root, 'calls');
  const env = {...process.env, LIUP_NATIVE_TEST_LOG:log,
    PSModuleAnalysisCachePath:path.join(root, 'ps-cache'), POWERSHELL_TELEMETRY_OPTOUT:'1'};
  const arg = "hello 'scope' & $(literal) ; next";
  const body = process.platform === 'win32'
    ? "[IO.File]::AppendAllLines($env:LIUP_NATIVE_TEST_LOG, [string[]]@($PSCommandPath, $args[0], (Get-FileHash -LiteralPath $PSCommandPath).Algorithm))"
    : 'printf "%s\\n" "$0" "$1" SHA256 >> "$LIUP_NATIVE_TEST_LOG"';
  const result = await runInstaller({url:initial, runner, args:[arg], env}, {fetchImpl:scriptResponse(body)});
  assert.equal(result.status, 'completed', result.detail);
  const [file, received, digest, end] = (await readFile(log, 'utf8')).split(/\r?\n/);
  assert.equal(received, arg);
  assert.equal(digest, 'SHA256');
  assert.equal(end, '');
  assert.equal(existsSync(path.dirname(file)), false);
});

test('reports the script exit code without exposing its output', async () => {
  const body = process.platform === 'win32'
    ? "[Console]::Error.WriteLine('secret fixture'); exit 7"
    : "echo 'secret fixture' >&2; exit 7";
  const result = await runInstaller({url:initial, runner}, {fetchImpl:scriptResponse(body)});
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /7/);
  assert.doesNotMatch(result.detail, /secret fixture/);
});

test('never starts a partial installation and rejects repeated redirects', async () => {
  const body = process.platform === 'win32' ? 'exit 0' : 'exit 0\n';
  const result = await runInstaller({url:initial, runner}, {
    fetchImpl:async () => new Response(body, {headers:{'content-length':'128'}})
  });
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /不完整/);
  let calls = 0;
  await assert.rejects(fetchMetadata(initial, {fetchImpl:async () => {
    calls++;
    return new Response(null, {status:302, headers:{location:initial}});
  }}), /重定向次数/);
  assert.equal(calls, 6);
});
