import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

function jsonFile(filename) {
  return JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
}

// Support the current and legacy Scoop receipt names. A missing or unreadable
// per-app record makes that instance unknown while other apps remain usable.
function recordPath(dir, kind) {
  for (const prefix of ['scoop-', '']) {
    const file = path.join(dir, prefix + kind + '.json');
    if (existsSync(file)) return file;
  }
}

function optionalJson(file) {
  try { return file ? jsonFile(file) : null; } catch { return null; }
}

function locate(env) {
  const home = env.USERPROFILE;
  const shim = (env.PATH ?? '').split(path.delimiter)
    .map(dir => dir.replace(/^"|"$/g, ''))
    .find(dir => path.isAbsolute(dir) && path.basename(dir).toLowerCase() === 'shims' &&
      existsSync(path.join(dir, 'scoop.ps1')));
  const inferred = shim && path.dirname(shim);
  const portable = path.join(env.SCOOP || inferred || path.join(home, 'scoop'), 'config.json');
  const standard = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'scoop', 'config.json');
  const file = existsSync(portable) ? portable : standard;
  const settings = existsSync(file) ? jsonFile(file) : {};
  const options = Object.fromEntries(Object.entries(settings).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    user: path.resolve(env.SCOOP || options.root_path || inferred || path.join(home, 'scoop')),
    global: path.resolve(env.SCOOP_GLOBAL || options.global_path || path.join(env.ProgramData || 'C:\\ProgramData', 'scoop')),
    noJunction: options.no_junction === true,
  };
}

function installedRecord(appDir, noJunction) {
  let active = path.join(appDir, 'current');
  if (noJunction) {
    // Scoop picks the version with the newest install receipt.
    let newest = -1;
    active = null;
    for (const dir of readdirSync(appDir, { withFileTypes: true })) {
      if (!dir.isDirectory() || dir.name === 'current' || /^_.*\.old/i.test(dir.name)) continue;
      const location = path.join(appDir, dir.name);
      const receipt = recordPath(location, 'install');
      if (!receipt) continue;
      const modified = statSync(receipt).mtimeMs;
      if (modified > newest) { active = location; newest = modified; }
    }
  }
  if (!active) return {};
  const manifest = optionalJson(recordPath(active, 'manifest'));
  const receipt = optionalJson(recordPath(active, 'install'));
  return { version: manifest?.version, receipt };
}

function snapshot(roots) {
  const records = new Map();
  const directories = new Set([roots.user, roots.global]);
  for (const root of directories) {
    const scope = path.join(root, 'apps');
    if (!existsSync(scope)) continue;
    for (const dir of readdirSync(scope, { withFileTypes: true })) {
      if (!dir.isDirectory() || dir.name.toLowerCase() === 'scoop') continue;
      const record = installedRecord(path.join(scope, dir.name), roots.noJunction);
      const id = JSON.stringify([scope.toLowerCase(), dir.name.toLowerCase()]);
      const installed = typeof record.version === 'string' && record.version.trim() || 'unknown';
      records.set(id, { item: {id, name:dir.name, installed, scope}, receipt:record.receipt });
    }
  }
  return records;
}

function indexBucket(root, bucket) {
  const repository = path.join(root, 'buckets', bucket);
  const files = new Map();
  if (!existsSync(repository)) return files;
  const manifests = path.join(repository, 'bucket');
  const dirs = [existsSync(manifests) ? manifests : repository];
  while (dirs.length) {
    const dir = dirs.pop();
    for (const entry of readdirSync(dir, {withFileTypes:true})) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('.')) dirs.push(file);
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
      const name = entry.name.slice(0, -5).toLowerCase();
      files.set(name, files.has(name) ? null : file);
    }
  }
  return files;
}

function checkInstallation(requested, records, roots, buckets) {
  const id = requested.id;
  const record = records.get(id);
  const unknown = detail => ({id, status:'unknown', detail});
  if (!record || requested.installed !== record.item.installed) return unknown('Scoop installation changed during scan');
  const {item, receipt} = record;
  if (!receipt || item.installed === 'unknown') return unknown('Incomplete Scoop installation record');
  if (receipt.hold === true) return {id, status:'not_reported', detail:'Held by Scoop'};
  const bucket = receipt.bucket;
  if (typeof bucket !== 'string' || !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(bucket)) {
    return unknown('No recorded local Scoop bucket for this installation');
  }
  if (!buckets.has(bucket)) buckets.set(bucket, indexBucket(roots.user, bucket));
  const source = buckets.get(bucket).get(item.name.toLowerCase());
  const candidate = optionalJson(source)?.version;
  if (typeof candidate !== 'string' || !candidate.trim()) return unknown('Local bucket manifest missing, ambiguous or unreadable');
  const detail = 'Local Scoop bucket: ' + bucket;
  if (/^nightly/i.test(candidate)) return unknown('Nightly builds require a dated Scoop check');
  if (candidate === item.installed) return {id, status:'current', candidate, detail};
  // Limit ordering to dotted numeric releases. Scoop also accepts nightly,
  // prerelease and vendor formats, whose ordering is channel-specific.
  if (![candidate, item.installed].every(v => /^\d+(?:\.\d+)*$/.test(v))) return unknown('Cannot order these Scoop versions');
  const before = item.installed.split('.').map(BigInt);
  const after = candidate.split('.').map(BigInt);
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const a = after[i] ?? -1n, b = before[i] ?? -1n;
    if (a > b) {
      let updateAction = {mode:'latest'};
      if (item.scope.toLowerCase() !== path.join(roots.user, 'apps').toLowerCase() ||
          roots.user.toLowerCase() === roots.global.toLowerCase()) {
        updateAction = {reason:'Scoop 全局安装需要管理员权限，请在终端更新'};
      } else if (receipt.url || !/^[a-z0-9][a-z0-9._-]*$/i.test(item.name)) {
        updateAction = {reason:'此安装无法通过已记录的 Scoop bucket 指定单个软件'};
      }
      return {id, status:'update_available', candidate, detail, updateAction};
    }
    if (a < b) return unknown('Installed version exceeds local bucket version');
  }
  return {id, status:'current', candidate, detail};
}

function powerShellExecutable(env) {
  // Match Scoop's Windows launcher, including Microsoft Store execution aliases.
  for (const entry of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'pwsh.exe');
    try {
      if (!lstatSync(candidate).isDirectory()) return candidate;
    } catch { /* absent or inaccessible PATH entry */ }
  }
  return path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function runUpdate(script, name, roots, env) {
  const shell = powerShellExecutable(env);
  // Node can pass a different PowerShell edition's modules to the child.
  // Test the hash command before Scoop touches its cache or installation.
  // Like Scoop's shim, explicitly forward the exit code of its nested command.
  const command = [
    '$env:PSModulePath = "$PSHOME\\Modules;$env:PSModulePath"',
    'try {',
    '  $digest = Get-FileHash -LiteralPath $env:LIUP_SCOOP_SCRIPT -Algorithm SHA256 -ErrorAction Stop',
    '  if (!$digest.Hash) { throw "No digest" }',
    '} catch { [Console]::Error.WriteLine("LIUP_SCOOP_HASH_UNAVAILABLE"); exit 1 }',
    '& $env:LIUP_SCOOP_SCRIPT update $env:LIUP_SCOOP_PACKAGE',
    'if (!$? -and !$LASTEXITCODE) { exit 1 }',
    'exit $LASTEXITCODE',
  ].join('\n');
  return new Promise(resolve => {
    const child = spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide:true, stdio:['ignore','pipe','pipe'],
      env:{...env, SCOOP:roots.user, SCOOP_GLOBAL:roots.global, LIUP_SCOOP_SCRIPT:script, LIUP_SCOOP_PACKAGE:name},
    });
    let running = false, failureReason, staleReason;
    for (const stream of [child.stdout, child.stderr]) {
      let tail = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        const text = tail + chunk;
        running ||= text.includes('Running process detected, skip updating.');
        if (text.includes("'" + name + "' is held to version ")) staleReason = 'Scoop 已锁定此软件版本，已跳过升级';
        if (text.includes("No manifest available for '" + name + "'.")) staleReason = 'Scoop 找不到此软件的安装清单，已跳过升级';
        if (text.includes('ERROR Download failed!')) failureReason = 'Scoop 下载失败';
        if (text.includes('Hash check failed!')) failureReason = 'Scoop 文件哈希校验失败';
        if (text.includes('LIUP_SCOOP_HASH_UNAVAILABLE')) failureReason = 'PowerShell 无法使用 Get-FileHash，未启动 Scoop 更新';
        tail = text.slice(-(64 + name.length));
      });
    }
    child.on('error', error => resolve({error}));
    child.on('close', (status, signal) => resolve({status, signal, running, failureReason, staleReason}));
  });
}

/** @typedef {import('../../sdk/node/provider.js').SoftwareProvider} SoftwareProvider */

/** @implements {SoftwareProvider} */
export default class ScoopProvider {
  #env;
  #platform;
  #run;

  constructor({env = process.env, platform = process.platform, run = runUpdate} = {}) {
    this.#env = env;
    this.#platform = platform;
    this.#run = run;
  }

  getAvailability() {
    if (this.#platform !== 'win32') return {available:false, detail:'Scoop requires Windows'};
    return this.#readLocal(roots => {
      const available = existsSync(path.join(roots.user, 'apps/scoop/current/bin/scoop.ps1'));
      return {available, detail:available ? 'Scoop (local bucket snapshot; no remote refresh)' : 'Scoop installation not found'};
    });
  }

  listInstalledSoftware() {
    return this.#readLocal(roots => Array.from(snapshot(roots).values(), record => record.item));
  }

  /** @param {import('../../sdk/node/provider.js').Installation[]} items */
  checkForUpdates(items) {
    return this.#readLocal(roots => {
      const records = snapshot(roots);
      const buckets = new Map();
      return items.map(item => checkInstallation(item, records, roots, buckets));
    });
  }

  async updateSoftware({item, expectedCandidate, mode}) {
    const target = this.#readLocal(roots => {
      const records = snapshot(roots);
      const outcome = checkInstallation(item, records, roots, new Map());
      const fresh = records.get(item.id)?.item;
      const script = path.join(roots.user, 'apps/scoop/current/bin/scoop.ps1');
      if (mode !== 'latest' || outcome.updateAction?.mode !== mode || outcome.candidate !== expectedCandidate ||
          fresh?.scope !== item.scope || !existsSync(script)) {
        return {status:'stale', detail:outcome.updateAction?.reason || 'Scoop 安装或 bucket 已变化，请重新扫描'};
      }
      return {script, name:fresh.name, roots};
    });
    if (target.status) return target;
    const result = await this.#run(target.script, target.name, target.roots, this.#env);
    if (result.error || result.signal) return {status:'unverified', detail:'Scoop 未正常结束，请重新扫描以确认版本'};
    if (result.running) return {status:'failed', detail:'软件正在运行，Scoop 已跳过升级。请关闭软件后重试'};
    if (result.status !== 0) return {status:'failed', detail:(result.failureReason || 'Scoop 升级失败') + '，退出码 ' + result.status};
    if (result.staleReason) return {status:'stale', detail:result.staleReason};
    return {status:'completed'};
  }

  #readLocal(read) {
    if (this.#platform !== 'win32') {
      const error = new Error('Scoop requires Windows');
      error.name = 'ProviderError';
      throw error;
    }
    try {
      return read(locate(this.#env));
    } catch {
      const error = new Error('Could not read Scoop configuration, local inventory, or bucket files');
      error.name = 'ProviderError';
      throw error;
    }
  }

}
