import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_PORT = 8765;
const hostBinary = process.env.LIUP_BIN;

const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ...['liup-light.svg', 'app-icon.svg'].map(file => ['/' + file, [file, 'image/svg+xml']]),
  ['/palette.css', ['palette.css', 'text/css; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

async function* scanEvents(output) {
  let parts = [], bytes = 0;
  for await (const chunk of output.setEncoding('utf8')) {
    const lines = chunk.split('\n');
    for (const [index, text] of lines.entries()) {
      bytes += Buffer.byteLength(text);
      if (bytes > 32 * 1024 * 1024) throw new Error('LiUp 扫描事件过大');
      if (text) parts.push(text);
      if (index === lines.length - 1) break;
      let event;
      try { event = JSON.parse(parts.join('')); } catch { throw new Error('无法读取 LiUp 扫描事件'); }
      parts = [];
      bytes = 0;
      yield event;
    }
  }
  if (bytes) throw new Error('LiUp 扫描事件被中断');
}

const hasInstallation = item => item && ['id','name','scope','installed'].every(key => typeof item[key] === 'string' && item[key]);
const hasFinding = item => hasInstallation(item) && ['update_available','current','unknown','not_reported'].includes(item.status)
  && (item.status !== 'update_available' || (typeof item.candidate === 'string' && item.candidate));

export async function readScanStream(output, publish) {
  let providers, diagnostics, finished = false;
  const invalid = () => new Error('LiUp 扫描事件不完整或顺序异常');
  for await (const event of scanEvents(output)) {
    if (!event || finished) throw invalid();
    if (event.type === 'scan_started') {
      if (providers || event.protocol !== 1 || !Array.isArray(event.providers) || !Array.isArray(event.diagnostics) ||
          !event.diagnostics.every(diagnostic => typeof diagnostic === 'string') ||
          !event.providers.every(id => typeof id === 'string' && id) ||
          new Set(event.providers).size !== event.providers.length) throw invalid();
      diagnostics = event.diagnostics;
      providers = new Map(event.providers.map(provider => [provider, {provider, phase:'queued'}]));
      publish({providers:[...providers.values()]});
      continue;
    }
    if (!providers) throw invalid();
    if (event.type === 'scan_finished') {
      if ([...providers.values()].some(entry => entry.phase !== 'finished')) throw invalid();
      finished = true;
      continue;
    }
    const id = event.type === 'provider_finished' ? event.provider?.provider : event.provider;
    const entry = providers.get(id);
    if (!entry) throw invalid();
    let next;
    if (event.type === 'provider_started' && entry.phase === 'queued') {
      next = {provider:id, phase:'running'};
    } else if (event.type === 'provider_inventory' && entry.phase === 'running' &&
        Array.isArray(event.items) && event.items.every(hasInstallation)) {
      next = {provider:id, phase:'checking', items:event.items};
    } else if (event.type === 'provider_finished' && ['running','checking'].includes(entry.phase) &&
        ['ok','unavailable','error'].includes(event.provider.status) && Array.isArray(event.provider.items) && event.provider.items.every(hasFinding)) {
      next = {provider:id, phase:'finished', report:event.provider};
    } else throw invalid();
    providers.set(id, next);
    publish({provider:next});
  }
  if (!finished) throw invalid();
  return {protocol:1, diagnostics, providers:[...providers.values()].map(entry => entry.report)};
}

async function scanLiUp(signal, publish) {
  const child = spawn(hostBinary, ['scan','--stream'], {signal, windowsHide:true, stdio:['ignore','pipe','pipe']});
  let detail = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { detail = (detail + chunk).slice(-512); });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    const [report, code] = await Promise.all([readScanStream(child.stdout, publish), exited]);
    if (code !== 0 && code !== 2) throw new Error('LiUp 扫描失败：' + (detail.trim() || code));
    return report;
  } catch (error) {
    if (child.exitCode === null && !child.killed) child.kill();
    throw error;
  }
}

const terminalStates = new Set(['updated', 'already_current', 'stale', 'failed', 'unverified', 'restart_required', 'busy']);
const phases = new Set(['checking', 'updating', 'verifying']);

function updateLiUp(request, onPhase) {
  return new Promise((resolve, reject) => {
    const args = ['update','--stdin'];
    const child = spawn(hostBinary, args, {windowsHide:true, stdio:'pipe'});
    let output = '', remainder = '', overflow = false;
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (output.length + chunk.length > 64 * 1024) overflow = true;
      if (!overflow) output += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      const lines = (remainder + chunk).split('\n');
      remainder = lines.pop();
      if (remainder.length > 128) remainder = '';
      for (const line of lines) {
        const phase = /^liup-phase:(checking|updating|verifying)\r?$/.exec(line);
        if (phase) onPhase(phase[1]);
      }
    });
    child.once('error', () => reject(new Error('无法启动 LiUp 更新进程。')));
    child.once('close', code => {
      try {
        const result = !overflow && (code === 0 || code === 2) && JSON.parse(output);
        if (!terminalStates.has(result?.status) || typeof result.detail !== 'string') throw new Error();
        resolve(result);
      } catch { reject(new Error('未收到完整的更新结果，请重新扫描以核实本地版本。')); }
    });
    // EPIPE is possible when the host rejects the request before reading stdin.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

function core(args, body, progress) {
  return new Promise((resolve, reject) => {
    const child = spawn(hostBinary, args, {windowsHide:true, stdio:'pipe'});
    let out = '', pending = '', diagnostic = '';
    child.stdout.setEncoding('utf8').on('data', data => { out += data; });
    child.stderr.setEncoding('utf8').on('data', data => {
      const lines = (pending + data).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('liup-progress:')) diagnostic = line;
        else {
          try { progress?.(JSON.parse(line.slice(14))); } catch {}
        }
      }
    });
    child.on('error', reject);
    child.on('close', code => {
      try {
        if (code !== 0 && code !== 2) throw new Error();
        resolve(JSON.parse(out));
      } catch { reject(new Error(diagnostic || '无法确认操作结果，请重新扫描。')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(body && JSON.stringify(body));
  });
}

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function readSelection(req, multi = false) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, '更新请求需要 JSON 正文。');
  }
  const limit = multi ? 4 * 1024 * 1024 : 64 * 1024;
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new RequestError(413, '更新请求过大。');
    }
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
  if (multi) {
    if (!value || typeof value.scanId !== 'string' || value.confirmed !== true ||
        !Array.isArray(value.items) || !value.items.length ||
        !value.items.every(i => typeof i?.provider === 'string' && typeof i.id === 'string') ||
        (value.retry_of != null && !Number.isSafeInteger(value.retry_of))) {
      throw new RequestError(400, '请先确认批次。');
    }
    return value;
  }
  const keys = ['scanId', 'provider', 'id'];
  if (!value || !keys.every(k => typeof value[k] === 'string' && value[k].length > 0) ||
      Object.keys(value).length !== keys.length) throw new RequestError(400, '请选择一次扫描中的软件实例。');
  return value;
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function matchesLoopbackAuthority(authority, port) {
  return authority === '127.0.0.1:' + port || (port === 80 && authority === '127.0.0.1');
}

export async function startServer({ port = DEFAULT_PORT, scan = scanLiUp, update = updateLiUp } = {}) {
  let report = null;
  let checkedAt = null;
  let scanId = null;
  let revision = 0;
  let progress = null;
  let scanError = null;
  let active = null;
  let mutation = null;
  const jobs = [];
  const subscribers = new Set();
  const lifetime = new AbortController();
  const activity = () => ({revision, scanId, scanning:active !== null, jobs});
  const state = () => ({report, checkedAt, progress, scanError, ...activity()});

  function frame(event, data) {
    return 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  }

  function publish(event = 'state', change) {
    revision++;
    let message;
    for (const client of subscribers) {
      if (client.blocked) {
        client.needsSnapshot = true;
        continue;
      }
      message ??= frame(event, change ? {revision, ...change} : state());
      client.blocked = !client.response.write(message);
    }
  }

  function subscribe(response) {
    response.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8'});
    const client = {response, blocked:!response.write(frame('state', state())), needsSnapshot:false};
    subscribers.add(client);
    response.on('close', () => subscribers.delete(client));
    response.on('drain', () => {
      client.blocked = false;
      // Coalesce missed deltas into the current state instead of queuing previous inventories.
      if (client.needsSnapshot) {
        client.needsSnapshot = false;
        client.blocked = !response.write(frame('state', state()));
      }
    });
  }

  function refresh() {
    if (!active) {
      const runId = randomUUID();
      scanError = null;
      progress = {runId, providers:[]};
      function receive(change) {
        if (progress?.runId !== runId || lifetime.signal.aborted) return;
        if (change.providers) progress.providers = change.providers;
        else {
          const i = progress.providers.findIndex(entry => entry.provider === change.provider.provider);
          progress.providers[i] = change.provider;
        }
        publish('progress', {runId, ...change});
      }
      active = Promise.resolve().then(() => scan(lifetime.signal, receive)).then(result => {
        report = result;
        scanId = runId;
        checkedAt = new Date().toISOString();
      }, error => {
        scanError = error.message || '扫描未完成，请重试';
        throw error;
      }).finally(() => {
        active = null;
        progress = null;
        publish();
      });
      publish();
    }
    return active;
  }

  function submit(selection) {
    const existing = jobs.find(j => j.scanId === selection.scanId && j.provider === selection.provider && j.itemId === selection.id);
    if (existing) return existing;
    if (active || mutation) throw new RequestError(409, '正在扫描或更新，请稍后重试。');
    if (scanError) throw new RequestError(409, '上次扫描未完成，请重新扫描后再更新。');
    if (selection.scanId !== scanId) throw new RequestError(409, '扫描结果已更新，请查看最新结果。');
    const provider = report?.providers.find(p => p.provider === selection.provider && p.status === 'ok');
    const item = provider?.items.find(i => i.id === selection.id);
    const mode = item?.updateAction?.mode;
    if (item?.ignored || item?.status !== 'update_available' || !item.candidate || !['exact', 'latest'].includes(mode)) {
      throw new RequestError(409, '此安装实例当前无法通过 LiUp 更新。');
    }
    const job = {jobId:randomUUID(), scanId, itemId:item.id, provider:provider.provider, name:item.name,
      expectedInstalled:item.installed, expectedCandidate:item.candidate, mode, phase:'checking', result:null};
    jobs.unshift(job);
    if (jobs.length > 24) jobs.pop();
    const request = {provider:job.provider, id:item.id, scope:item.scope, name:item.name, expectedInstalled:item.installed, expectedCandidate:item.candidate, mode};
    mutation = Promise.resolve().then(() => update(request, phase => {
      if (phases.has(phase) && job.phase !== phase) { job.phase = phase; publish(); }
    })).then(result => { job.result = result; }, error => {
      job.result = {status:'unverified', detail:error.message || '请重新扫描以核实本地版本。'};
    }).finally(async () => {
      job.phase = null;
      if (!lifetime.signal.aborted) {
        try { await refresh(); } catch { job.refreshError = '更新后的扫描未完成，请点击「扫描更新」重试。'; }
      }
      mutation = null;
      publish();
    });
    publish();
    return job;
  }

  async function submitPlan(value, ignore) {
    if (active || mutation || scanError || !scanId || value.scanId !== scanId) {
      throw new RequestError(409, '扫描已失效或有任务在运行，请刷新后重试。');
    }
    const seen = new Set();
    const items = value.items.map(({provider, id}) => {
      const key = JSON.stringify([provider,id]);
      const channel = report.providers.find(p => p.provider === provider && p.status === 'ok');
      const row = channel?.items.find(i => i.id === id);
      const mode = row?.updateAction?.mode;
      if (seen.has(key) || row?.status !== 'update_available' || !row.candidate ||
          (!ignore && row.ignored) || !['latest','exact'].includes(mode)) {
        throw new RequestError(409, '实例不可更新、已忽略或选择重复。');
      }
      seen.add(key);
      return {provider, id, name:row.name, scope:row.scope, expectedInstalled:row.installed, expectedCandidate:row.candidate, mode};
    });
    if (ignore) {
      if (items.length !== 1 || typeof value.remove !== 'boolean') throw new RequestError(400, '请选择单个版本。');
      mutation = core(['ignore','--stdin',...(value.remove ? ['--remove'] : [])],items[0]);
      try {
        await mutation;
        await refresh();
        return {ok:true};
      } finally { mutation = null; }
    }
    const group = items.map(r => ({...r, scanId, jobId:randomUUID(), itemId:r.id, phase:'queued', result:null}));
    jobs.unshift(...group);
    jobs.length = Math.min(jobs.length, Math.max(24,group.length));
    mutation = core(['batch','--stdin','--confirm'],{items,retry_of:value.retry_of ?? null}, event => {
      const job = group[event.index];
      if (!job) return;
      job.phase = event.result ? null : event.phase;
      job.result = event.result;
      publish('activity', {jobs});
    }).then(batch => {
      for (const [index,job] of group.entries()) {
        job.phase = null;
        job.result = batch.records?.[index]?.result ?? job.result ?? batch;
      }
    }).catch(error => {
      for (const job of group) job.result ??= {status:'unverified',detail:error.message};
    }).finally(async () => {
      if (!lifetime.signal.aborted) {
        try { await refresh(); } catch { group[0].refreshError = '更新后的扫描未完成'; }
      }
      mutation = null;
      publish();
    });
    publish();
    return {count:group.length};
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const port = req.socket.localPort;
    if (!matchesLoopbackAuthority(req.headers.host, port)) return json(res, 403, { error: '仅允许从本机访问' });
    const route = req.url.split('?', 1)[0];
    if (['/api/scan','/api/batch','/api/ignore'].includes(route) || (route === '/api/updates' && req.method === 'POST')) {
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return json(res, 405, { error: '需要 POST 请求' }); }
      const origin = req.headers.origin ?? '';
      if (!origin.startsWith('http://') || !matchesLoopbackAuthority(origin.slice(7), port)) {
        return json(res, 403, { error: '请求来源不匹配' });
      }
      if (route === '/api/batch' || route === '/api/ignore') {
        try { return json(res, 202, await submitPlan(await readSelection(req,true), route === '/api/ignore')); }
        catch (error) { return json(res,error.status || 409,{error:error.message}); }
      }
      if (route === '/api/updates') {
        try { return json(res, 202, submit(await readSelection(req))); }
        catch (error) { return json(res, error.status || 400, {error:error.message}); }
      }
      if (mutation && !active) return json(res, 409, {error:'软件正在更新，完成后将自动扫描。'});
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
        return json(res, 400, { error: '扫描请求应使用空正文' });
      }
      try {
        const running = refresh();
        if (req.headers.prefer?.split(',').some(value => value.trim().toLowerCase() === 'respond-async')) {
          running.catch(() => {}); // The state endpoint and SSE publish scanError.
          res.setHeader('Preference-Applied', 'respond-async');
          return json(res, 202, state());
        }
        await running;
        return json(res, 200, state());
      } catch (error) {
        return json(res, 502, { error: error.message });
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return json(res, 405, { error: '请求方法不受支持' });
    }
    if (route === '/api/events') {
      if (req.method === 'HEAD') { res.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8'}); return res.end(); }
      return subscribe(res);
    }
    if (route === '/api/history') {
      try { return json(res,200,await core(['history','--json'])); }
      catch(error) { return json(res,500,{error:error.message}); }
    }
    if (route === '/api/state') return json(res, 200, state());
    if (route === '/api/updates') return json(res, 200, activity());
    if (route.startsWith('/api/updates/')) {
      const job = jobs.find(j => route === '/api/updates/' + j.jobId);
      return job ? json(res, 200, job) : json(res, 404, {error:'未找到此更新任务。'});
    }
    const file = files.get(route);
    if (!file) return json(res, 404, { error: '页面不存在' });
    try {
      const content = await readFile(new URL(file[0], import.meta.url));
      res.writeHead(200, { 'Content-Type': file[1] });
      res.end(content);
    } catch {
      json(res, 500, { error: '无法读取 Web 插件资源 ' + file[0] });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  return {
    url,
    close() {
      lifetime.abort();
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      return stopped;
    },
  };
}

function openBrowser(url) {
  let tool = 'xdg-open';
  let args = [url];
  if (process.platform === 'darwin') tool = '/usr/bin/open';
  if (process.platform === 'win32') {
    tool = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
    args = ['url.dll,FileProtocolHandler', url];
  }
  const child = spawn(tool, args, { stdio: 'ignore', windowsHide: true, detached: true });
  const warn = () => console.error(`请在浏览器中打开 ${url}`);
  child.on('error', warn);
  child.on('exit', code => { if (code !== 0) warn(); });
  child.unref();
}

export function parseWebOptions(args) {
  const {values} = parseArgs({args, options:{
    port:{type:'string', short:'p', default:String(DEFAULT_PORT)},
    'no-open':{type:'boolean', default:false},
    help:{type:'boolean', short:'h', default:false},
  }});
  if (!/^\d{1,5}$/.test(values.port) || Number(values.port) > 65535) {
    throw new Error('--port 需要 0 到 65535 的整数。');
  }
  return {port:Number(values.port), open:!values['no-open'], help:values.help};
}

async function main(args) {
  const {port, open, help} = parseWebOptions(args);
  if (help) {
    console.log(`LiUp（鲤跃） (liup)

用法  liup web [选项]

  -p, --port <端口>  本地端口，默认为 ${DEFAULT_PORT}，0 表示自动分配
      --no-open      仅启动服务，由用户打开浏览器
  -h, --help         显示帮助`);
    return;
  }
  if (!isAbsolute(hostBinary || '')) throw new Error('请使用 liup web 启动此插件。');
  const service = await startServer({ port }).catch(error => {
    if (error.code !== 'EADDRINUSE') throw error;
    const alternative = port < 65535 ? port + 1 : 65534;
    throw new Error(`127.0.0.1:${port} 已被占用。请指定其他端口，例如 liup web --port ${alternative}`);
  });
  console.log(service.url);
  process.once('SIGINT', service.close);
  process.once('SIGTERM', service.close);
  if (open) openBrowser(service.url);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
