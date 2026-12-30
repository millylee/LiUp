const byId = id => document.getElementById(id);
const number = new Intl.NumberFormat('zh-CN');
const providers = { winget: 'WinGet', scoop: 'Scoop', npm: 'npm', choco: 'Chocolatey', native: '脚本安装', github: 'GitHub Releases' };

const providerStates = { ok: '可用', unavailable: '不可用', error: '检查失败' };
const scanPhases = {queued:'等待检测', running:'读取安装清单', checking:'检查版本'};
const filters = [
  ['update_available', '可更新'], ['all', '全部'], ['current', '已是最新'],
  ['not_reported', '未报告更新'], ['unknown', '无法判断'],
];
const statusNames = Object.fromEntries(filters);
statusNames.pending = '待核查';
const collator = new Intl.Collator('zh-CN', { sensitivity: 'base', numeric: true });
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const phaseNames = {queued:'等待中',checking:'正在核对安装', updating:'正在更新', verifying:'正在验证本地版本'};
const resultNames = {updated:'已更新', already_current:'已是目标版本', stale:'安装或候选版本已变化',
  failed:'更新失败', unverified:'更新结果待核实', restart_required:'需要重启', busy:'已有更新正在运行'};

let report = null;
let checkedAt = null;
let items = [];
let channels = [];
let progress = null;
const chosen = new Map();
const rowCache = new Map();
const expandedRows = new Set();
const rowKey = item => JSON.stringify([item.provider, item.id]);
const pageSize = 50;
let page = 0;
let progressFrame = null;
let channel = null;
let status = 'update_available';
let busy = false;
let starting = false;
let initialized = false;
let scanError = '';
let error = '';
let disconnected = false;
let scanId = null;
let jobs = [];
let submitting = false;
let timer;
let events;
let live = false;
let epoch = 0;
let revision = -1;
let initialScanChecked = false;
const updating = () => jobs.some(job => !job.result);
const locked = () => busy || starting || submitting || updating() || disconnected || !initialized;

function element(tag, css, text) {
  const node = document.createElement(tag);
  if (css) node.className = css;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name, css) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  if (css) svg.setAttribute('class', css);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(namespace, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function providerName(id) {
  return Object.hasOwn(providers, id) ? providers[id] : id;
}

function renderStatus() {
  const stamp = checkedAt && new Date(checkedAt);
  const hasStamp = stamp && Number.isFinite(stamp.getTime());
  const checking = busy || starting;
  const total = progress?.providers.length;
  const done = progress?.providers.filter(p => p.phase === 'finished').length;
  const phase = total ? '已检查 ' + done + ' / ' + total + ' 个渠道' : '正在准备扫描…';
  const stampText = hasStamp ? '上次扫描 ' + timeFormat.format(stamp) : '';
  byId('timestamp').textContent = checking ? [phase, stampText].filter(Boolean).join(' · ')
    : stampText || (initialized ? '尚无扫描结果' : '正在连接本机服务');
  byId('scan').disabled = locked();
  byId('scan').querySelector('span').textContent = checking ? '扫描中…' : '扫描更新';
  document.body.classList.toggle('scanning', checking);
  const messages = [disconnected && '暂时无法连接本机服务，正在尝试重新连接。', error, scanError, ...(report?.diagnostics || [])].filter(Boolean);
  byId('feedback').textContent = messages.join('\n');
  byId('feedback').hidden = !messages.length;
  byId('feedback').classList.toggle('failure', Boolean(error || scanError));
  const statusText = checking ? phase : error || scanError || (report ? '扫描完成' : '尚无扫描结果');
  if (byId('scan-status').textContent !== statusText) byId('scan-status').textContent = statusText;
}

function renderJobs() {
  const panel = byId('jobs');
  panel.hidden = !jobs.length;
  const list = byId('job-list');
  const fragment = document.createDocumentFragment();
  for (const job of jobs) {
    const row = element('li', 'job');
    const identity = element('span', 'job-name', job.name);
    identity.append(element('small', '', [providerName(job.provider),job.scope,job.itemId].filter(Boolean).join(' · ')));
    const result = job.result;
    row.dataset.state = result?.status || 'active';
    let label = result ? resultNames[result.status] : phaseNames[job.phase];
    if (result?.status === 'updated' && result.installed) label = '已更新至 ' + result.installed;
    const detail = element('span', 'job-detail');
    detail.append(element('strong', '', label || '等待结果'));
    if (result?.detail) detail.append(element('span', '', result.detail));
    if (job.refreshError && job.scanId === scanId) detail.append(element('span', '', job.refreshError));
    row.append(identity, detail);
    fragment.append(row);
  }
  list.replaceChildren(fragment);
}

// Keep nodes already in the right order so streams leave focus and scroll anchoring intact.
function reconcile(list, children) {
  const wanted = new Set(children);
  for (const child of [...list.children]) if (!wanted.has(child)) child.remove();
  let next = list.firstElementChild;
  for (const child of children) {
    if (child === next) next = child.nextElementSibling;
    else list.insertBefore(child, next);
  }
}

function buildChannels() {
  const list = byId('channel-list');
  if (!channels.length && !report) {
    list.replaceChildren(element('p', 'channel-empty', busy || !initialized ? '正在检测渠道…' : '尚无渠道结果'));
    return;
  }
  if (channel && !channels.some(p => p.provider === channel)) channel = null;
  const existing = new Map([...list.querySelectorAll('button')].map(b => [b.dataset.provider,b]));
  const buttons = [];
  for (const p of [{provider:null,items}, ...channels]) {
    const id = p.provider;
    let button = existing.get(id ?? '');
    if (!button) {
      button = element('button', 'channel-button');
      button.type = 'button';
      button.dataset.provider = id ?? '';
      const text = element('span', 'channel-text');
      text.append(element('span', 'channel-name', id ? providerName(id) : '全部渠道'), element('span','channel-state'));
      button.append(text, element('span','channel-tally'));
      button.addEventListener('click', () => { channel = id; resetPage(); });
    }
    const label = button.querySelector('.channel-state');
    label.className = 'channel-state ' + (p.phase || p.status || 'total');
    label.textContent = id ? scanPhases[p.phase] || providerStates[p.status] : number.format(channels.length) + ' 个渠道';
    const tally = button.querySelector('.channel-tally');
    const waiting = p.phase === 'running' || p.phase === 'queued';
    tally.textContent = waiting && !p.items.length ? '—' : number.format(p.items.length);
    tally.setAttribute('aria-label', (waiting ? '上次记录 ' : '') + tally.textContent + ' 个安装实例');
    buttons.push(button);
  }
  reconcile(list, buttons);
}

function infoRow(list, label, value) {
  list.append(element('dt', '', label), element('dd', '', value || '—'));
}

function resultRow(item, action, feedback, expanded) {
  const wrapper = element('div', 'result-entry row-grid');
  const row = element('details', 'result');
  const summary = element('summary', 'row-grid');
  const identity = element('span', 'app-identity');
  const name = String(item.name);
  const copy = element('span', 'app-copy');
  const title = element('span', 'app-name', name);
  title.title = name;
  const source = element('span', 'app-source', providerName(item.provider) + (item.previous ? ' · 上次结果' : ''));
  const versions = item.candidate && item.candidate !== item.installed
    ? item.installed + ' → ' + item.candidate : item.installed;
  source.append(element('span', 'compact-versions', ' · ' + versions));
  copy.append(title, source);
  if (action) {
    const check = element('input', 'choose');
    check.type = 'checkbox';
    check.setAttribute('aria-label','选择 ' + item.name + ' · ' + item.scope);
    check.addEventListener('click', e => e.stopPropagation());
    check.addEventListener('change', () => {
      if (check.checked) chosen.set(rowKey(item),item);
      else chosen.delete(rowKey(item));
      renderResults();
    });
    identity.append(check);
  }
  identity.append(copy);
  const candidate = element('span', 'version candidate', item.candidate || '—');
  const installed = element('span', 'version', item.installed);
  installed.title = item.installed;
  candidate.title = item.candidate || '';
  const known = Object.hasOwn(statusNames, item.status);
  const state = element('span', 'pill ' + (known ? item.status : ''), known ? statusNames[item.status] : '无法判断');
  const statusCell = element('span');
  if (action) state.classList.add('sr-only');
  statusCell.append(state);
  const scope = element('span', 'scope', item.scope);
  scope.title = item.scope;
  if (!action && item.status === 'update_available') {
    state.textContent = item.ignored ? '已忽略' : '仅检测';
    state.className = 'pill blocked';
  }
  summary.append(identity, scope, installed, candidate, statusCell, icon('arrow', 'chevron'));
  // Many channels expose long paths or IDs. Construct detail fields only on demand.
  function fillDetails() {
    if (!row.open || row.childElementCount > 1) return;
    const fields = element('dl', 'details');
    fields.append(element('div', 'detail-title', '安装详情'));
    infoRow(fields, '软件名称', name);
    infoRow(fields, '检测渠道', providerName(item.provider));
    infoRow(fields, '本地版本', item.installed);
    infoRow(fields, '候选版本', item.candidate);
    infoRow(fields, '安装范围', item.scope);
    if (item.sourceDetail) infoRow(fields, '渠道信息', item.sourceDetail);
    if (item.detail) infoRow(fields, '判断依据', item.detail);
    if (item.updateAction?.reason) infoRow(fields, '更新说明', item.updateAction.reason);
    else if (!item.ignored && item.status === 'update_available' && !action) infoRow(fields, '更新说明', '该渠道仅提供此项的版本检测。');
    infoRow(fields, '安装 ID', item.id);
    if (action) infoRow(fields, '更新策略', item.updateAction.mode === 'latest' ? '跟随执行时的渠道最新版，实际版本可能变化。' : '锁定本次所见版本，候选变化时停止更新。');
    if (action || item.ignored) {
      const button = element('button','ignore',item.ignored ? '取消忽略' : '忽略此版本');
      button.disabled = locked() || Boolean(scanError) || item.previous;
      button.onclick = () => submitItems([item],scanId,null,true);
      fields.append(button);
    }
    row.append(fields);
  }
  row.addEventListener('toggle', fillDetails);
  row.append(summary);
  if (expanded) {
    row.open = true;
    fillDetails();
  }
  wrapper.append(row);
  if (action) {
    const button = element('button', 'update-button', action.label);
    button.type = 'button';
    button.title = action.label + ' · ' + name;
    button.disabled = action.disabled;
    button.addEventListener('click', () => preview([item]));
    wrapper.append(button);
  }
  if (feedback) wrapper.append(element('p', 'row-feedback', feedback));
  return wrapper;
}

export function rowUpdate(item, jobs, scanId, locked) {
  const mode = item.updateAction?.mode;
  const job = jobs.find(j => j.provider === item.provider && j.itemId === item.id);
  const sameScan = job && job.scanId === scanId;
  // A rolling channel can refresh its catalog while the installed version stays put.
  const sameAttempt = sameScan || (job && job.expectedInstalled === item.installed &&
    (!mode || job.mode === mode) && (job.mode === 'latest' || job.expectedCandidate === item.candidate));
  const result = sameAttempt && job.result;
  const retry = result && ['failed', 'unverified', 'busy', 'stale'].includes(result.status);
  let feedback = '';
  if (retry || result?.status === 'restart_required') {
    const observed = result.installed === job.expectedInstalled ? '，复查仍为 ' + result.installed
      : result.installed ? '，复查版本为 ' + result.installed : '';
    feedback = (resultNames[result.status] + observed + '。' + (result.detail || '')).trim();
  }
  let action = null;
  if (!item.ignored && item.providerOk && item.status === 'update_available' && item.candidate && ['exact','latest'].includes(mode)) {
    let label = mode === 'exact' ? '更新到 ' + item.candidate : '更新到渠道最新版';
    if (sameScan) label = resultNames[result?.status] || phaseNames[job.phase] || label;
    else if (retry) label = '重试更新';
    else if (result?.status === 'restart_required') label = '需要重启';
    action = {label, disabled:Boolean(sameScan || locked || item.previous || result?.status === 'restart_required')};
  }
  return {action, feedback};
}

// Filter the full inventory, but bound both the attached DOM and the detached row cache.
export function resultPage(matches, requested) {
  const pages = Math.ceil(matches.length / pageSize);
  const index = Math.max(0, Math.min(requested, pages - 1));
  const start = index * pageSize;
  return {index, pages, rows:matches.slice(start, start + pageSize)};
}

function resetPage() {
  page = 0;
  renderResults();
}

function createPager(position) {
  const nav = element('nav', 'pager');
  nav.setAttribute('aria-label', '软件清单翻页');
  const step = (delta, label) => {
    const button = element('button', 'filter', label);
    button.type = 'button';
    button.addEventListener('click', () => {
      page += delta;
      renderResults();
      if (position === 'after') {
        const first = byId('results').querySelector('summary');
        first?.focus({preventScroll:true});
        byId('results').scrollIntoView({block:'start'});
      }
    });
    return button;
  };
  nav.append(step(-1, '上一页'), element('span'), step(1, '下一页'));
  if (position === 'before') document.querySelector('.column-labels').before(nav);
  else byId('results').after(nav);
}

function renderResults() {
  byId('preview').textContent = '预览批次 · ' + chosen.size;
  byId('preview').disabled = !chosen.size || locked() || Boolean(scanError);
  const selected = channels.find(p => p.provider === channel);
  const note = byId('provider-note');
  note.hidden = !selected?.detail;
  note.textContent = selected?.detail || '';
  for (const button of byId('channel-list').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.provider === (channel ?? '')));
  }
  for (const button of byId('status-filters').children) button.setAttribute('aria-pressed', String(status === button.dataset.status));

  const query = byId('search').value.trim().toLocaleLowerCase();
  const matches = items.filter(item =>
    (!channel || item.provider === channel) && (status === 'all' || (!item.ignored && status === item.status)) &&
    (!query || [item.name, providerName(item.provider), item.installed, item.candidate, item.scope, item.id]
      .join(' ').toLocaleLowerCase().includes(query)));
  byId('match-count').textContent = report || progress ? number.format(matches.length) + ' 项' : '';
  const visible = resultPage(matches, page);
  page = visible.index;
  for (const nav of document.querySelectorAll('.pager')) {
    nav.hidden = visible.pages <= 1;
    nav.firstElementChild.disabled = page === 0;
    nav.lastElementChild.disabled = page + 1 >= visible.pages;
    nav.querySelector('span').textContent = (page + 1) + ' / ' + visible.pages;
  }
  const keys = new Set(visible.rows.map(rowKey));
  for (const [key, entry] of rowCache) {
    if (entry.node.querySelector('details').open) expandedRows.add(key);
    else expandedRows.delete(key);
    if (!keys.has(key)) rowCache.delete(key);
  }
  const rows = [];
  let focus;
  for (const item of visible.rows) {
    const key = rowKey(item);
    const {action, feedback} = rowUpdate(item, jobs, scanId, locked() || scanError);
    const signature = JSON.stringify([item,action?.label,feedback]);
    let entry = rowCache.get(key);
    if (entry?.signature !== signature) {
      const node = resultRow(item, action, feedback, expandedRows.has(key));
      if (entry?.node.contains(document.activeElement)) {
        focus = node.querySelector(document.activeElement.tagName === 'BUTTON' ? 'button:not(:disabled)' : 'summary') || node.querySelector('summary');
      }
      entry = {signature,node};
      rowCache.set(key,entry);
    }
    if (action) {
      entry.node.querySelector('.update-button').disabled = action.disabled;
      const check = entry.node.querySelector('.choose');
      check.checked = chosen.has(key);
      check.disabled = action.disabled;
    }
    const ignore = entry.node.querySelector('.ignore');
    if (ignore) ignore.disabled = locked() || Boolean(scanError) || item.previous;
    rows.push(entry.node);
  }
  if (!matches.length) {
    let text = '当前筛选条件下没有匹配的软件。';
    if ((busy || starting || !initialized) && (!selected || selected.phase)) {
      text = '正在扫描，匹配的' + (status === 'update_available' ? '更新' : '软件') + '会逐步显示。';
    }
    else if (!report) text = '请点击「扫描更新」检查本机软件。';
    else if (selected && selected.status !== 'ok' && !selected.items.length) text = '该渠道本次没有提供安装清单。';
    else if (!query && status === 'update_available') text = '本次扫描未在所选范围内报告可用更新。';
    rows.push(element('div', 'empty', text));
  }
  reconcile(byId('results'), rows);
  focus?.focus({preventScroll:true});
}

function renderReport() {
  const last = report?.providers || [];
  if (!busy) channels = last;
  else {
    const prior = new Map(last.map(p => [p.provider,p]));
    const phases = progress?.providers.length ? progress.providers : last.map(p => ({provider:p.provider,phase:'queued'}));
    channels = phases.map(p => {
      if (p.phase === 'finished') return p.report;
      const previous = prior.get(p.provider);
      let rows;
      if (p.phase === 'checking') {
        const old = new Map(previous?.items.map(i => [i.id,i]));
        rows = p.items.map(i => {
          const earlier = old.get(i.id);
          return earlier?.installed === i.installed ? {...earlier, ...i, previous:true} : {...i, status:'pending'};
        });
      } else rows = (previous?.items || []).map(i => ({...i, previous:true}));
      return {provider:p.provider,phase:p.phase,status:previous?.status,items:rows};
    });
  }
  items = channels.flatMap(p => p.items.map(item => ({ ...item, provider:p.provider, providerOk:p.status === 'ok', sourceDetail:p.detail })));
  items.sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.provider, b.provider));
  const finished = channels.filter(p => !p.phase);
  const inventoried = channels.filter(p => !p.phase || p.phase === 'checking');
  const hasCounts = !busy && report;
  byId('update-label').textContent = busy ? '本轮已发现更新' : '可用更新';
  byId('install-label').textContent = busy ? '已读取安装' : '安装实例';
  byId('channel-label').textContent = busy ? '已检查渠道' : '可用渠道';
  byId('update-count').textContent = hasCounts || finished.length
    ? number.format(items.filter(i => i.status === 'update_available' && !i.ignored && !i.previous).length) : '—';
  byId('install-count').textContent = hasCounts || inventoried.length
    ? number.format(inventoried.reduce((sum,p) => sum + p.items.length,0)) : '—';
  byId('channel-count').textContent = channels.length || report
    ? (busy ? finished.length : channels.filter(p => p.status === 'ok').length) + ' / ' + channels.length : '—';
  buildChannels();
  renderResults();
  if (!busy && expandedRows.size) {
    const present = new Set(items.map(rowKey));
    for (const key of expandedRows) if (!present.has(key)) expandedRows.delete(key);
  }
  renderStatus();
}

async function request(path, method = 'GET', body) {
  const options = {method, cache:'no-store'};
  if (path === '/api/scan' && method === 'POST') options.headers = {Prefer:'respond-async'};
  if (body) {
    options.headers = {'Content-Type':'application/json'};
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '本机服务返回错误 ' + response.status);
  return data;
}

function applyState(state, reset = false) {
  if (!reset && state.revision <= revision) return;
  if (progressFrame !== null) cancelAnimationFrame(progressFrame);
  progressFrame = null;
  const jobsChanged = scanId !== state.scanId || JSON.stringify(jobs) !== JSON.stringify(state.jobs);
  revision = state.revision;
  initialized = true;
  disconnected = false;
  report = state.report;
  checkedAt = state.checkedAt;
  if (scanId !== state.scanId) chosen.clear();
  scanId = state.scanId;
  busy = state.scanning;
  progress = state.progress;
  scanError = state.scanError || '';
  jobs = state.jobs;
  renderReport();
  if (jobsChanged) renderJobs();
  if (!initialScanChecked) {
    initialScanChecked = true;
    if (!report && !busy && !scanError && !updating()) void refresh();
  }
}

function applyProgress(change) {
  if (change.revision <= revision) return;
  if (!initialized || change.revision !== revision + 1 || (!change.providers && change.runId !== progress?.runId)) {
    void fetchState();
    return;
  }
  if (change.providers) progress = {runId:change.runId, providers:change.providers};
  else {
    const index = progress.providers.findIndex(p => p.provider === change.provider.provider);
    if (index === -1) { void fetchState(); return; }
    progress.providers[index] = change.provider;
  }
  revision = change.revision;
  busy = true;
  // Consume every delta in order, paint only the latest model once per frame.
  progressFrame ??= requestAnimationFrame(() => {
    progressFrame = null;
    renderReport();
  });
}

async function fetchState() {
  const ticket = epoch;
  try {
    const state = await request('/api/state');
    if (ticket !== epoch) return;
    if (disconnected) {
      disconnected = false;
      renderResults();
      renderStatus();
    }
    applyState(state);
  } catch {
    if (ticket !== epoch || live) return;
    disconnected = true;
    renderResults();
    renderStatus();
  }
}

function scheduleFallback(delay) {
  clearTimeout(timer);
  if (!live) timer = setTimeout(async () => {
    await fetchState();
    if (!live) scheduleFallback(busy || updating() ? 1000 : 3500);
  }, delay);
}

function connect() {
  if (typeof EventSource === 'undefined') { scheduleFallback(0); return; }
  events = new EventSource('/api/events');
  let first = true;
  let revisionAtOpen = revision;
  events.onopen = () => {
    ++epoch;
    first = true;
    revisionAtOpen = revision;
  };
  events.addEventListener('state', event => {
    clearTimeout(timer);
    live = true;
    applyState(JSON.parse(event.data), first && revision === revisionAtOpen);
    first = false;
  });
  events.addEventListener('activity', event => {
    const change = JSON.parse(event.data);
    if (change.revision !== revision + 1) { void fetchState(); return; }
    revision = change.revision;
    jobs = change.jobs;
    renderJobs();
    renderStatus();
    renderResults();
  });
  events.addEventListener('progress', event => applyProgress(JSON.parse(event.data)));
  events.onerror = () => {
    live = false;
    disconnected = true;
    renderResults();
    renderStatus();
    scheduleFallback(0);
  };
  scheduleFallback(1500);
}

function describe(item) {
  const mode = item.mode ?? item.updateAction?.mode;
  return [item.name, item.provider, item.scope, item.id].join(' · ') + '\n' +
    (item.expectedInstalled ?? item.installed) + ' → ' + (item.expectedCandidate ?? item.candidate) +
    (mode === 'latest' ? ' · 执行时最新版，可能变化' : ' · 锁定目标版本');
}

function dialog(title, reviewing) {
  byId('review-title').textContent = title;
  byId('commit').hidden = !reviewing;
  byId('clear').hidden = !reviewing || !chosen.size;
  const list = byId('review-list');
  list.replaceChildren();
  if (!byId('review').open) byId('review').showModal();
  list.scrollTop = 0;
  return list;
}

function preview(rows, retry = null) {
  if (locked() || scanError || !scanId || !rows.length) return;
  const token = scanId;
  const list = dialog((retry ? '仅重试失败项' : '确认更新') + ' · ' + rows.length, true);
  for (const item of rows) list.append(element('p','record',describe(item)));
  byId('commit').onclick = () => {
    byId('review').close();
    void submitItems(rows,token,retry);
  };
}

async function showHistory() {
  const list = dialog('更新历史',false);
  list.textContent = '读取中…';
  try {
    const batches = await request('/api/history');
    if (!byId('commit').hidden) return;
    list.textContent = batches.length ? '' : '还没有更新任务';
    for (const batch of batches) {
      list.append(element('h3','', '批次 ' + batch.id + (batch.retry_of ? ' · 重试自 ' + batch.retry_of : '')));
      const failed = batch.records.filter(r => r.result.status === 'failed');
      if (failed.length) {
        const button = element('button','retry','仅重试失败项');
        button.disabled = locked() || Boolean(scanError);
        button.onclick = () => preview(failed.map(r => r.request),batch.id);
        list.append(button);
      }
      for (const {time,request:r,result} of batch.records) {
        list.append(element('p','record',new Date(time).toLocaleString() + '\n' + describe(r) +
          '\n' + resultNames[result.status] + ' · 实装 ' + (result.installed || '未知') + ' · ' + result.detail));
      }
    }
  } catch (cause) { if (byId('commit').hidden) list.textContent = cause.message; }
}

async function submitItems(rows, token, retry, ignore = false) {
  if (locked() || scanError || token !== scanId || !token || rows.some(i => i.previous)) {
    error = '扫描已变化，请重新选择。';
    renderStatus();
    return;
  }
  submitting = true;
  error = '';
  renderResults();
  renderStatus();
  try {
    await request(ignore ? '/api/ignore' : '/api/batch', 'POST', {
      scanId:token, confirmed:true, retry_of:retry, remove:Boolean(rows[0].ignored),
      items:rows.map(({provider,id}) => ({provider,id})),
    });
  } catch (cause) { error = cause.message; }
  finally {
    await fetchState();
    submitting = false;
    renderResults();
    renderStatus();
  }
}

async function refresh() {
  if (locked()) return;
  const ticket = epoch;
  starting = true;
  error = '';
  renderResults();
  renderStatus();
  try {
    const state = await request('/api/scan', 'POST');
    if (ticket === epoch) applyState(state);
  } catch (cause) {
    error = '本次检查失败。' + (cause.message || '请确认 LiUp 本机服务仍在运行。');
  } finally {
    starting = false;
    renderResults();
    renderStatus();
  }
}

if (typeof document !== 'undefined') {
  byId('preview').onclick = () => preview([...chosen.values()]);
  byId('history').onclick = showHistory;
  byId('cancel').onclick = () => byId('review').close();
  byId('clear').onclick = () => { chosen.clear(); byId('review').close(); renderResults(); };
  createPager('before');
  createPager('after');
  for (const [value, label] of filters) {
    const button = element('button', 'filter', label);
    button.type = 'button';
    button.dataset.status = value;
    button.addEventListener('click', () => { status = value; resetPage(); });
    byId('status-filters').append(button);
  }
  byId('search').addEventListener('input', resetPage);
  byId('scan').addEventListener('click', refresh);
  renderReport();
  connect();
}
