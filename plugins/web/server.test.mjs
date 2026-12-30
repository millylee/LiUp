import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { get } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseWebOptions, readScanStream, matchesLoopbackAuthority, startServer } from './server.mjs';
import { resultPage, rowUpdate } from './app.js';

const partial = { protocol: 1, providers: [{ provider: 'test', status: 'error', detail: 'offline', items: [] }], diagnostics: [] };

async function fixture(t, scan, update) {
  const service = await startServer({ port:0, scan, update });
  t.after(service.close);
  const state = () => fetch(service.url + 'api/state').then(r => r.json());
  const post = (headers = {}) => fetch(service.url + 'api/scan', {
    method: 'POST', headers: { Origin: new URL(service.url).origin, ...headers },
  });
  const submit = (selection, headers = {}) => fetch(service.url + 'api/updates', {
    method: 'POST', headers: {'Content-Type':'application/json', Origin:new URL(service.url).origin, ...headers},
    body:JSON.stringify(selection),
  });
  return { ...service, state, post, submit };
}

const started = ids => ({type:'scan_started', protocol:1, providers:ids, diagnostics:[]});
const begin = provider => ({type:'provider_started', provider});
const done = provider => ({type:'provider_finished', provider});
const end = {type:'scan_finished'};
const wire = e => JSON.stringify(e) + '\n';

test('Web uses a fixed default and accepts explicit ports including an ephemeral port', () => {
  assert.deepEqual(parseWebOptions([]), {port:8765, open:true, help:false});
  for (const args of [['--port','9000'], ['--port=9000'], ['-p','9000']]) {
    assert.deepEqual(parseWebOptions([...args,'--no-open']), {port:9000, open:false, help:false});
  }
  assert.equal(parseWebOptions(['--port','0']).port, 0);
  for (const args of [['--port'], ['--port','65536'], ['--port='], ['--port=3.1'], ['--other']]) {
    assert.throws(() => parseWebOptions(args));
  }
});

test('Web reports an occupied port on stderr and exits without advertising a different URL', async t => {
  const service = await startServer({port:0});
  t.after(service.close);
  const {host,port} = new URL(service.url);
  const cli = fileURLToPath(new URL('./server.mjs', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [cli,'--no-open','-p',port], {
    env:{...process.env, LIUP_BIN:process.execPath}, windowsHide:true, timeout:5000,
  }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.ok(error.stderr.includes(host));
    assert.match(error.stderr, /liup web --port \d+/);
    return true;
  });
});

test('streamed UTF-8 events yield inventory before results and retain catalog order', async () => {
  const slow = {provider:'slow', status:'error', detail:'offline', items:[]};
  const fast = {provider:'fast', status:'ok', detail:'ok', items:[available]};
  const bytes = Buffer.from([started(['slow','fast']),begin('slow'),begin('fast'),
    {type:'provider_inventory',provider:'fast',items:[{...available,name:'软件'}]},done(fast),done(slow),end].map(wire).join(''));
  const split = bytes.indexOf(Buffer.from('软')) + 1;
  const changes = [];
  const report = await readScanStream(Readable.from([bytes.subarray(0,split),bytes.subarray(split)]), e => changes.push(e));
  assert.deepEqual(report.providers,[slow,fast]);
  assert.equal(changes[3].provider.items[0].name, '软件');
  assert.deepEqual(changes.slice(-2).map(e=>e.provider.report.provider),['fast','slow']);
});

test('invalid, truncated or uncommitted CLI streams cannot replace a report', async () => {
  const initial = [started(['test']),begin('test')];
  for (const input of ['nonsense\n',wire(end),initial.map(wire).join(''),[...initial,end].map(wire).join(''),
    [...initial,done({...partial.providers[0],items:[null]}),end].map(wire).join(''),
    [...initial,{type:'provider_inventory',provider:'test',items:[{name:'missing id'}]},done(partial.providers[0]),end].map(wire).join(''),
    [...initial,done(partial.providers[0]),end,end].map(wire).join('')]) {
    await assert.rejects(readScanStream(Readable.from([input]),()=>{}));
  }
});

test('HTTP default port has equivalent explicit and implicit authorities', () => {
  assert.equal(matchesLoopbackAuthority('127.0.0.1', 80), true);
  assert.equal(matchesLoopbackAuthority('127.0.0.1:80', 80), true);
  assert.equal(matchesLoopbackAuthority('127.0.0.1', 8080), false);
  assert.equal(matchesLoopbackAuthority('127.0.0.1:80', 8080), false);
  assert.equal(matchesLoopbackAuthority('example.test', 80), false);
});

async function subscribe(t, url) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const response = await fetch(url + 'api/events', {signal:abort.signal});
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    close: () => abort.abort(),
    async next() {
      while (!buffer.includes('\n\n')) {
        const {done,value} = await reader.read();
        assert.ok(!done,'unexpected end of event stream');
        buffer += value;
      }
      const end = buffer.indexOf('\n\n');
      const lines = buffer.slice(0,end).split('\n');
      buffer = buffer.slice(end + 2);
      return {event:lines.find(s => s.startsWith('event:')).slice(6).trim(), data:JSON.parse(lines.find(s => s.startsWith('data:')).slice(5))};
    },
  };
}

test('SSE delivers early inventory, checked channels and a resumable snapshot before the final report', {timeout:6000}, async t => {
  const slow = {provider:'slow',status:'unavailable',detail:'missing',items:[]};
  const fast = {provider:'fast',status:'ok',items:[available]};
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  let scans = 0;
  const f = await fixture(t, (signal,publish) => {
    if (++scans === 1) return partial;
    async function* events() {
      for (const ev of [started(['slow','fast']),begin('slow'),begin('fast'),
        {type:'provider_inventory',provider:'fast',items:[available]},done(fast)]) yield wire(ev);
      await gate.promise;
      yield wire(done(slow)); yield wire(end);
    }
    return readScanStream(Readable.from(events()),publish);
  });
  const baseline = await (await f.post()).json();
  const stream = await subscribe(t,f.url);
  assert.deepEqual(await stream.next(),{event:'state',data:baseline});
  const launched = await f.post({Prefer:'respond-async'});
  assert.equal(launched.status,202);
  const runId = (await launched.json()).progress.runId;
  let priorRevision = baseline.revision, items = 0;
  for (;;) {
    const {event,data} = await stream.next();
    assert.ok(data.revision > priorRevision);
    priorRevision = data.revision;
    if (event === 'progress') {
      assert.equal(data.runId,runId);
      if (data.provider?.phase === 'checking') items = data.provider.items.length;
      if (data.provider?.phase === 'finished') break;
    }
  }
  assert.equal(items,1);
  stream.close();
  const resumed = await subscribe(t,f.url);
  const snapshot = (await resumed.next()).data;
  assert.equal(snapshot.scanId,baseline.scanId);
  assert.deepEqual(snapshot.report,baseline.report);
  assert.deepEqual(snapshot.progress.providers.map(p=>p.phase),['running','finished']);
  assert.equal((await (await f.post({Prefer:'respond-async'})).json()).progress.runId,runId);
  assert.equal(scans,2);
  gate.resolve();
  let final;
  do { final = await resumed.next(); } while(final.event !== 'state' || final.data.scanning);
  assert.deepEqual(final.data.report.providers,[slow,fast]);
  assert.equal(final.data.scanId,runId);
  assert.equal(final.data.progress,null);
  resumed.close();
});

test('batch requires confirmation and rejects stale scans, duplicate or ignored targets',async t => {
  const f = await fixture(t, () => inventory([available,{...available,id:'held',ignored:true}]));
  const {scanId} = await (await f.post()).json();
  const item = {provider:'test',id:available.id};
  const post = body => fetch(f.url+'api/batch',{method:'POST',
    headers:{Origin:new URL(f.url).origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await post({scanId,items:[item]})).status,400);
  for (const body of [{scanId:'stale',items:[item]},{scanId,items:[item,item]},{scanId,items:[{...item,id:'held'}]}]) {
    assert.equal((await post({...body,confirmed:true})).status,409);
  }
  assert.deepEqual((await f.state()).jobs,[]);
});

test('parallel requests share the scan and a failed refresh retains the last report', async t => {
  let calls = 0;
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async () => {
    if (++calls > 1) throw new Error('scanner offline');
    await waiting;
    return partial;
  });
  assert.equal((await f.state()).report, null);
  const started = channel('http.server.request.start');
  const receivedBoth = Promise.withResolvers();
  let arrivals = 0;
  const listener = ({request}) => {
    if (request.socket.localPort === Number(new URL(f.url).port) && request.url === '/api/scan' && ++arrivals === 2) {
      receivedBoth.resolve();
    }
  };
  started.subscribe(listener);
  t.after(() => started.unsubscribe(listener));
  const first = f.post();
  const second = f.post();
  await receivedBoth.promise;
  release();
  const responses = await Promise.all([first, second]);
  for (const r of responses) assert.equal(r.status, 200);
  const results = await Promise.all(responses.map(r => r.json()));
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0].report, partial);
  assert.equal(results[0].scanning, false);
  assert.ok(Date.parse(results[0].checkedAt));
  assert.equal(calls, 1);
  const stream = await subscribe(t,f.url);
  assert.equal((await stream.next()).data.scanId,results[0].scanId);
  assert.equal((await f.post()).status, 502);
  const failed = await f.state();
  assert.equal(failed.scanId, results[0].scanId);
  assert.equal(failed.checkedAt, results[0].checkedAt);
  assert.deepEqual(failed.report, results[0].report);
  assert.match(failed.scanError, /scanner offline/);
  assert.equal((await stream.next()).data.scanning, true);
  assert.deepEqual((await stream.next()).data, failed);
  stream.close();
});

const available = {id:'["scope","tool"]', name:'tool', scope:'scope', installed:'1.0.0', candidate:'1.1.0',
  status:'update_available', updateAction:{mode:'exact'}};

test('a rolling update that leaves the same installation unchanged stays visible after a fresh scan', () => {
  const item = {...available, provider:'scoop', providerOk:true, updateAction:{mode:'latest'}, candidate:'1.2.0'};
  const job = {scanId:'before', mode:'latest', provider:'scoop', itemId:item.id, expectedInstalled:'1.0.0',
    expectedCandidate:'1.1.0', result:{status:'unverified', installed:'1.0.0', detail:'下载未完成'}};
  const retry = rowUpdate(item, [job], 'after', false);
  assert.match(retry.feedback, /复查仍为 1\.0\.0/);
  assert.match(retry.feedback, /下载未完成/);
  assert.deepEqual(retry.action, {label:'重试更新', disabled:false});
  assert.equal(rowUpdate(item, [job], 'before', false).action.disabled, true);
  assert.equal(rowUpdate(item, [job], 'after', true).action.disabled, true);
  for (const other of [{...item, provider:'another'}, {...item, id:'other scope'}, {...item, installed:'1.1.0'}]) {
    assert.equal(rowUpdate(other, [job], 'after', false).feedback, '');
  }
  const exact = {...item, updateAction:{mode:'exact'}};
  assert.deepEqual(rowUpdate(exact, [{...job, mode:'exact'}], 'after', false),
    {action:{label:'更新到 1.2.0', disabled:false}, feedback:''});
  const reboot = {...job, result:{status:'restart_required', detail:'待重启'}};
  assert.deepEqual(rowUpdate(item, [reboot], 'after', false).action, {label:'需要重启', disabled:true});
});
const inventory = items => ({protocol:1, diagnostics:[], providers:[{provider:'test', status:'ok', items}]});

test('large results render a bounded page, including the tail after a filter or rescan', () => {
  const items = Array.from({length:3512}, (_, id) => ({id}));
  const first = resultPage(items, 0);
  assert.equal(first.rows.length, 50);
  assert.equal(first.pages, 71);
  const all = Array.from({length:first.pages}, (_, i) => resultPage(items, i).rows).flat();
  assert.deepEqual(all, items);
  assert.deepEqual(resultPage(items.slice(-2), 70), {index:0, pages:1, rows:items.slice(-2)});
  assert.deepEqual(resultPage([], 1), {index:0, pages:0, rows:[]});
});

test('failed scan leaves prior inventory read-only, releases the scan and ignores late progress', async t => {
  const failure = Promise.withResolvers();
  let scans = 0, writes = 0, late;
  const f = await fixture(t, (_, publish) => {
    if (++scans !== 2) return inventory([available]);
    late = publish;
    return failure.promise;
  }, () => { writes++; return {status:'failed', detail:'fixture'}; });
  const {scanId} = await (await f.post()).json();
  const selection = {scanId, provider:'test', id:available.id};
  const start = () => f.post({Prefer:'respond-async'}).then(r => r.json());
  const active = await start();
  assert.equal((await start()).progress.runId, active.progress.runId);
  assert.equal((await f.submit(selection)).status, 409);
  failure.reject(new Error('scanner interrupted'));
  await t.waitFor(async () => !(await f.state()).scanning);
  const failed = await f.state();
  assert.equal(failed.scanId, scanId);
  assert.deepEqual(failed.report, inventory([available]));
  assert.equal((await f.submit(selection)).status, 409);
  assert.equal(writes, 0);
  const fresh = await (await f.post()).json();
  assert.equal(scans, 3);
  assert.equal(fresh.scanError, null);
  assert.notEqual(fresh.scanId, scanId);
  late({providers:[]});
  assert.deepEqual(await f.state(), fresh);
  assert.equal((await f.submit(selection)).status, 409);
  assert.equal((await f.submit({...selection, scanId:fresh.scanId})).status, 202);
  await t.waitFor(async () => !(await f.state()).scanning && scans === 4);
  assert.equal(writes, 1);
});

test('a snapshot selection runs once, remains visible to reopened pages and refreshes its result', async t => {
  const finish = Promise.withResolvers();
  const requests = [];
  let items = [available];
  const f = await fixture(t, () => inventory(items), async (request, phase) => {
    requests.push(request);
    phase('updating');
    await finish.promise;
    items = [{...available, installed:'1.1.0', status:'not_reported'}];
    return {status:'updated', installed:'1.1.0', detail:'verified'};
  });
  const {scanId} = await (await f.post()).json();
  const select = {provider:'test', id:available.id, scanId};
  const first = await f.submit(select);
  assert.equal(first.status, 202);
  const job = await first.json();
  const again = await f.submit(select);
  assert.equal((await again.json()).jobId, job.jobId);
  assert.deepEqual(requests, [{provider:'test', id:available.id, name:available.name, scope:available.scope, expectedInstalled:'1.0.0', expectedCandidate:'1.1.0', mode:'exact'}]);
  const progress = await (await fetch(f.url + 'api/updates/' + job.jobId)).json();
  assert.equal(progress.phase, 'updating');
  assert.equal((await f.state()).jobs[0].jobId, job.jobId);
  finish.resolve();
  await t.waitFor(async () => (await f.state()).report.providers[0].items[0].installed === '1.1.0');
  const done = await f.state();
  assert.equal(done.jobs[0].result.status, 'updated');
  assert.notEqual(done.scanId, scanId);
  assert.equal((await (await f.submit(select)).json()).jobId, job.jobId);
  assert.equal(requests.length, 1);
});

test('update requests accept only an actionable item in the chosen scan from the local page', async t => {
  const f = await fixture(t, () => inventory([available, {...available, id:'held', updateAction:{reason:'Held'}}]),
    () => { assert.fail('unexpected mutation'); });
  const {scanId} = await (await f.post()).json();
  const selection = {provider:'test', id:available.id, scanId};
  assert.equal((await f.submit(selection, {Origin:'http://foreign.test'})).status, 403);
  assert.equal((await f.submit(selection, {'Content-Type':'text/plain'})).status, 415);
  assert.equal((await f.submit({...selection, command:'anything'})).status, 400);
  assert.equal((await f.submit({...selection, id:'held'})).status, 409);
  assert.equal((await f.submit({...selection, scanId:'older'})).status, 409);
  assert.equal((await f.submit({...selection, provider:'other'})).status, 409);
  assert.equal((await f.submit({...selection, id:'z'.repeat(70000)})).status, 413);
});

test('an interrupted latest-mode update preserves history and exposes a failed rescan for manual retry', async t => {
  let scans = 0;
  const release = Promise.withResolvers();
  const second = {...available, id:'another'};
  const f = await fixture(t, () => {
    if (++scans === 2) throw new Error('temporary scan error');
    return inventory([{...available, updateAction:{mode:'latest'}}, second]);
  }, async request => {
    assert.equal(request.mode, 'latest');
    await release.promise;
    throw new Error('no outcome');
  });
  const {scanId} = await (await f.post()).json();
  const select = {provider:'test', id:available.id, scanId};
  const job = await (await f.submit(select)).json();
  assert.equal((await f.post()).status, 409);
  assert.equal((await f.submit({...select, id:second.id})).status, 409);
  release.resolve();
  await t.waitFor(async () => Boolean((await f.state()).jobs[0].refreshError));
  const failed = (await f.state()).jobs[0];
  assert.equal(failed.jobId, job.jobId);
  assert.equal(failed.result.status, 'unverified');
  assert.equal((await f.submit(select)).status, 202);
  const retried = await (await f.post()).json();
  assert.notEqual(retried.scanId, scanId);
  assert.equal(retried.jobs[0].result.status, 'unverified');
});

test('terminating the service cancels an active scan', async () => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const service = await startServer({port:0, scan: signal => {
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => {
      aborted.resolve();
      reject(signal.reason);
    }, {once:true}));
  }});
  try {
    const done = fetch(service.url + 'api/scan', {
      method: 'POST', headers: {Origin: new URL(service.url).origin},
    }).catch(() => {});
    await started.promise;
    await Promise.all([service.close(), aborted.promise, done]);
  } finally { await service.close(); }
});

test('local API rejects foreign hosts/origins and serves only its public files', async t => {
  const f = await fixture(t, () => { throw new Error('unexpected scan'); });
  assert.equal((await f.post({ Origin: 'http://example.test' })).status, 403);
  assert.equal((await fetch(f.url + 'api/scan', {method:'POST'})).status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    get(f.url + 'api/state', {headers:{Host:'example.test'}}, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await fetch(f.url + 'api/scan')).status, 405);
  assert.equal((await fetch(f.url + 'server.mjs')).status, 404);
});
