import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';

class ProviderError extends Error {
  name = 'ProviderError';
}

function execute(file, args) {
  const executable = (process.env.PATH || '').split(path.delimiter)
    .map(dir => dir.replace(/^"|"$/g, ''))
    .filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, file))
    // WindowsApps execution aliases are reparse points. stat/existsSync can
    // fail on their target even though CreateProcess can launch the alias.
    .find(candidate => {
      try { return !lstatSync(candidate).isDirectory(); } catch { return false; }
    });
  if (!executable) return { status: null, stdout: '', error: { code: 'ENOENT' } };
  if (args[0] === 'upgrade') {
    return spawnSync(executable, args, {windowsHide:true, stdio:'ignore'});
  }
  return spawnSync(executable, args, {
    encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// AvailableVersions is unordered. Ask WinGet to verify a newer candidate.
const moduleQuery = `
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  if (-not (Get-Module -ListAvailable Microsoft.WinGet.Client)) { exit 3 }
  $rows = @(Microsoft.WinGet.Client\\Get-WinGetPackage | ForEach-Object {
    $candidate = ''
    if ($_.IsUpdateAvailable) {
      foreach ($version in $_.AvailableVersions) {
        if ($_.CompareToVersion($version) -eq 'Lesser') { $candidate = $version; break }
      }
    }
    [pscustomobject]@{ key = $_.Id; name = $_.Name; installed = $_.InstalledVersion
      source = [string]$_.Source; candidate = $candidate; hasUpdate = $_.IsUpdateAvailable }
  })
  ConvertTo-Json -InputObject $rows -Compress
`;

// The CLI pads by terminal display columns. Reject rows whose boundaries
// cannot be identified, instead of shifting an id or version into another cell.
function width(ch) {
  if (/\p{Mark}/u.test(ch)) return 0;
  return /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3ffff}]/u.test(ch) ? 2 : 1;
}

function fields(line, starts) {
  const cells = [];
  let column = 0, content = '';
  for (const ch of line) {
    const next = starts[cells.length + 1];
    if (column >= next) {
      if (column !== next || !content.endsWith(' ')) throw new ProviderError('Cannot align WinGet output columns');
      cells.push(content.trim());
      content = '';
    }
    content += ch;
    column += width(ch);
  }
  cells.push(content.trim());
  return cells;
}

function parseTable(output, forcedSource = '') {
  const lines = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r\n|\n|\r/);
  const separator = lines.findIndex(line => /^-{5,}\s*$/.test(line));
  if (separator < 1) throw new ProviderError('No recognizable WinGet package table');
  const header = lines[separator - 1].trimEnd();
  // Known headings can be only one space apart in narrow tables.
  const known = [...header.matchAll(/(?:^| +)(Name|Id|Version|Available|Source|名称|名稱|識別碼|标识符|版本|可用版本|可用|來源|来源|源)(?= |$)/giu)];
  const labels = known.length >= 3 && known.map(m => m[0]).join('') === header
    ? known.map(m => ({label:m[1], index:m.index + m[0].length - m[1].length}))
    : [...header.matchAll(/\S+(?: \S+)*(?= {2,}|$)/gu)].map(m => ({label:m[0], index:m.index}));
  const starts = labels.map(x => [...header.slice(0, x.index)].reduce((sum, ch) => sum + width(ch), 0));
  let candidateColumn = -1, sourceColumn = -1;
  if (labels.length === 5) { candidateColumn = 3; sourceColumn = 4; }
  else if (labels.length === 4 && /^(source|源|来源|來源)$/iu.test(labels[3].label)) sourceColumn = 3;
  else if (labels.length === 4 && (forcedSource || /^(available|可用|可用版本)$/iu.test(labels[3].label))) candidateColumn = 3;
  else if (labels.length !== 3) throw new ProviderError('Unsupported WinGet table header');

  const rows = [];
  const hasNotice = lines.slice(0, separator - 1).some(line => /[\p{Letter}]{3}/u.test(line));
  for (const line of lines.slice(separator + 1)) {
    if (!line.trim()) continue;
    const cells = fields(line, starts);
    if (!cells[0] || !cells[1] || !cells[2]) throw new ProviderError('Incomplete WinGet table row');
    rows.push({name:cells[0], key:cells[1], installed:cells[2],
      candidate:cells[candidateColumn] || '', source:cells[sourceColumn] || forcedSource,
      detail:hasNotice ? 'WinGet reported a notice before the table; catalog freshness is unconfirmed' : undefined});
  }
  return rows;
}

function readCatalog(run) {
  const shellArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', moduleQuery];
  let module = run('pwsh.exe', shellArgs);
  if (module.error?.code === 'ENOENT') module = run('powershell.exe', shellArgs);
  if (module.status === 0 && !module.error) {
    let rows;
    try { rows = JSON.parse(module.stdout.replace(/^\uFEFF/, '')); } catch {}
    if (Array.isArray(rows) && rows.every(row => row?.key && row.name && typeof row.installed === 'string')) return rows;
  }
  const args = ['list', '--disable-interactivity'];
  const result = run('winget.exe', args);
  if (result.error) throw new ProviderError('Could not query WinGet: ' + result.error.code);
  if (result.status === 0) return parseTable(result.stdout);
  // Another source might require interactive agreements. Retry only the
  // community source without opting users into those agreements.
  const fallback = run('winget.exe', [...args, '--source', 'winget']);
  if (!fallback.error && fallback.status === 0) {
    return parseTable(fallback.stdout, 'winget').map(row => ({
      ...row, detail:['Only the winget source could be queried', row.detail].filter(Boolean).join('. '),
    }));
  }
  throw new ProviderError('WinGet could not query its sources non-interactively (exit ' + result.status + ')');
}

function indexRows(rows) {
  const byId = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.source, row.key]);
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(row);
  }
  const indexed = new Map(), counts = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.source, row.key]);
    const siblings = byId.get(key);
    let id = key, ambiguous = false;
    if (siblings.length > 1) {
      id = JSON.stringify([row.source, row.key, row.name]);
      if (siblings.filter(s => s.name === row.name).length > 1) {
        ambiguous = true;
        const n = counts.get(id) || 0;
        counts.set(id, n + 1);
        id = JSON.stringify([row.source, row.key, row.name, n]);
      }
    }
    indexed.set(id, {...row, ambiguous, uniqueSelector:siblings.length === 1});
  }
  return indexed;
}

function installations(rows) {
  return [...indexRows(rows)].map(([id, row]) => ({
    id, name:row.name, installed:row.installed || 'Unknown', scope:row.source || 'unmatched',
  }));
}

// Ordinary WinGet pins may still allow an explicit single-package upgrade.
// Read them once per source, preserving scan results on unsupported clients/locales.
function readPins(run, source, catalog) {
  const result = run('winget.exe', ['pin', 'list', '--source', source, '--disable-interactivity']);
  if (result.status !== 0 || result.error || !result.stdout) return null;
  const lines = result.stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/).filter(line => line.trim());
  const ids = new Set();
  if (['There are no pins configured.', '没有已配置包钉。', '沒有經過設定的釘選。'].includes(lines.at(-1)?.trim())) return ids;
  const separator = lines.findIndex(line => /^-{5,}\s*$/.test(line));
  if (separator < 1 || separator === lines.length - 1) return null;
  const header = lines[separator - 1];
  const labels = [...header.matchAll(/(?:^| +)(Name|Id|Version|Source|Pin type|Pinned version|名称|名稱|識別碼|版本|来源|來源|源|包钉类型|釘選類型|固定版本|已釘選的版本)(?= |$)/giu)];
  if (labels.length < 5 || labels.map(m => m[0]).join('') !== header.trimEnd()) return null;
  const starts = labels.map(m => [...header.slice(0,m.index + m[0].length - m[1].length)].reduce((sum,ch) => sum + width(ch),0));
  for (const line of lines.slice(separator + 1)) {
    let cells;
    try { cells = fields(line, starts); } catch { return null; }
    const [name, id, version, pinSource] = cells;
    if (!id || !pinSource || /…|\.\.\./.test(id + pinSource)) return null;
    if (/^(?:Installed|已安装|已安裝)$/iu.test(pinSource)) {
      // These pin keys are product codes rather than catalog IDs.
      const matches = catalog.filter(row => row.name === name && row.installed === version);
      if (matches.length === 0 || /…|\.\.\./.test(name)) return null;
      for (const match of matches) ids.add(match.key.toLowerCase());
    } else {
      ids.add(id.toLowerCase());
    }
  }
  return ids;
}

function checkInstallations(items, rows, run) {
  const indexed = indexRows(rows);
  const pins = new Map();
  return items.map(item => {
    const row = indexed.get(item.id);
    if (!row || row.installed !== item.installed || row.ambiguous || !row.source ||
        /…|\.\.\./.test(row.key) || /…|\.\.\./.test(row.installed) ||
        /^(?:unknown|未知)$/iu.test(row.installed)) {
      return {id:item.id,status:'unknown',detail:'No unambiguous versioned WinGet source match'};
    }
    if (row.candidate && !/…|\.\.\./.test(row.candidate)) {
      let updateAction;
      if (/^(?:latest|unknown|最新|未知)$/iu.test(row.candidate)) {
        updateAction = {reason:'WinGet 未提供可指定的目标版本'};
      } else if (!row.uniqueSelector || [row.key, row.source, row.candidate].some(value =>
        !/^[\p{L}\p{N}]/u.test(value) || /[\x00-\x1f\x7f]|…|\.\.\./u.test(value))) {
        updateAction = {reason:'WinGet 无法用完整包 ID 和来源唯一指定此安装'};
      } else {
        if (!pins.has(row.source)) pins.set(row.source, readPins(run, row.source, rows));
        const pinned = pins.get(row.source);
        if (!pinned) updateAction = {reason:'无法核实 WinGet 的版本锁定设置'};
        else if (pinned.has(row.key.toLowerCase())) updateAction = {reason:'此软件在 WinGet 中已锁定'};
        else updateAction = {mode:'exact'};
      }
      return {id:item.id,status:'update_available',candidate:row.candidate,
        updateAction, detail:row.detail};
    }
    if (row.hasUpdate || row.candidate) return {id:item.id,status:'unknown',detail:'WinGet did not supply a complete candidate version'};
    return {id:item.id,status:'not_reported',detail:row.detail};
  });
}

/** @typedef {import('../../sdk/node/provider.js').SoftwareProvider} SoftwareProvider */

/** @implements {SoftwareProvider} */
export default class WinGetProvider {
  #platform;
  #run;

  constructor({platform = process.platform, run = execute} = {}) {
    this.#platform = platform;
    this.#run = run;
  }

  getAvailability() {
    if (this.#platform !== 'win32') return {available:false, detail:'WinGet requires Windows'};
    const result = this.#run('winget.exe', ['--version']);
    if (result.error || result.status !== 0) return {available:false, detail:'winget.exe unavailable'};
    return {available:true, detail:'WinGet ' + result.stdout.trim()};
  }

  listInstalledSoftware() {
    return installations(this.#catalog());
  }

  /** @param {import('../../sdk/node/provider.js').Installation[]} items */
  checkForUpdates(items) {
    return checkInstallations(items, this.#catalog(), this.#run);
  }

  updateSoftware({item, expectedCandidate, mode}) {
    const rows = this.#catalog();
    const row = indexRows(rows).get(item.id);
    const [outcome] = checkInstallations([item], rows, this.#run);
    if (!row || mode !== 'exact' || outcome.updateAction?.mode !== mode ||
        outcome.candidate !== expectedCandidate || row.source !== item.scope) {
      return {status:'stale', detail:outcome.updateAction?.reason || 'WinGet 安装或候选版本已变化，请重新扫描'};
    }
    const result = this.#run('winget.exe', ['upgrade', '--id', row.key, '--exact', '--source', row.source,
      '--version', row.candidate, '--disable-interactivity']);
    if (result.error || result.signal) return {status:'unverified', detail:'WinGet 未正常结束，请重新扫描以确认版本'};
    // WinGet may return either a signed HRESULT or an unsigned process exit code.
    const code = result.status >>> 0;
    switch (code) {
      case 0: return {status:'completed'};
      case 3010: case 0x8A150109: return {status:'restart_required', detail:'需要重启系统才能完成升级'};
      case 1641: case 0x8A15010B: return {status:'restart_required', detail:'安装器已启动系统重启'};
      case 0x8A15010A: return {status:'failed', detail:'需要先重启系统，再运行升级'};
      case 0x8A150102: return {status:'failed', detail:'另一个安装程序正在运行，请稍后重试'};
      case 0x8A150101: case 0x8A150103: case 0x8A150111:
        return {status:'failed', detail:'软件或文件正在使用，请关闭相关程序后重试'};
      case 0x8A150041: case 0x8A150046:
        return {status:'failed', detail:'升级需要接受软件包或来源条款，请在 WinGet 终端查看'};
      default: return {status:'failed', detail:'WinGet 升级失败，退出码 0x' + code.toString(16).toUpperCase()};
    }
  }

  #catalog() {
    if (this.#platform !== 'win32') throw new ProviderError('WinGet requires Windows');
    return readCatalog(this.#run);
  }
}
