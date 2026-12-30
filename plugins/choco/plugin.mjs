import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';

class ProviderError extends Error {
  name = 'ProviderError';
}

function findChocolatey() {
  const directories = (process.env.PATH ?? '').split(';').map(entry => entry.replace(/^"|"$/g, ''));
  const root = process.env.ChocolateyInstall;
  if (root) directories.push(path.win32.join(root, 'bin'));
  else if (process.env.ProgramData) directories.push(path.win32.join(process.env.ProgramData, 'chocolatey', 'bin'));
  for (const directory of directories.filter(dir => path.win32.isAbsolute(dir))) {
    const executable = path.win32.join(directory, 'choco.exe');
    if (statSync(executable, {throwIfNoEntry: false})?.isFile()) return executable;
  }
}

function execute(file, args) {
  if (args[0] === 'upgrade') {
    return spawnSync(file, args, {stdio:'ignore', windowsHide:true});
  }
  return spawnSync(file, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    timeout: args[0] === 'outdated' ? 70000 : 12000,
    killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
  });
}

function checkedRun(run, file, args) {
  const result = run(file, args);
  if (result.error?.code === 'ETIMEDOUT') throw new ProviderError('Chocolatey command timed out');
  if (result.error || result.signal) throw new ProviderError('Could not run Chocolatey command');
  if (result.status !== 0 && !(result.status === 2 && ['list', 'outdated'].includes(args[0]))) {
    throw new ProviderError('Chocolatey ' + args[0] + ' exited with status ' + result.status);
  }
  return result;
}

function readVersion(run, file) {
  const {stdout} = checkedRun(run, file, ['--version']);
  const match = /^\s*(\d+\.\d+(?:\.\d+){0,2}(?:[-+][\w.+-]+)?)(?:\s+(?:Business|Pro|Professional|Licensed))?\s*$/i.exec(stdout);
  if (!match) throw new ProviderError('Could not determine Chocolatey CLI version');
  return match[1];
}

// The --limit-output formats are name|version and name|installed|available|pinned.
// Keep warnings from filtered or unreachable sources from becoming an empty clean report.
function readRows(run, file, command, flags = []) {
  const {stdout, stderr, status} = checkedRun(run, file, [command, ...flags, '--limit-output', '--no-color']);
  const rows = (stdout + '\n' + (stderr ?? '')).trim().split(/\r?\n/).filter(line => line.trim())
    .map(line => line.trim().split('|'));
  const version = /^\d[0-9A-Za-z.+-]*$/;
  const valid = rows.every(([name, installed, candidate, pinned, ...extra]) =>
    /^[A-Za-z0-9_.-]+$/.test(name) && version.test(installed ?? '') &&
    (command === 'list' ? candidate === undefined :
      version.test(candidate ?? '') && /^(true|false)$/i.test(pinned ?? '') && extra.length === 0));
  if (!valid) throw new ProviderError('Unexpected output from Chocolatey ' + command + '; check the configured sources and CLI output');
  if (status === 2 && ((command === 'list') !== (rows.length === 0))) {
    throw new ProviderError('Unexpected result count for Chocolatey ' + command + ' exit code 2');
  }
  return rows;
}

function packageId(scope, name, version) {
  const key = [scope.toLowerCase(), name.toLowerCase()];
  if (version !== undefined) key.push(version);
  return JSON.stringify(key);
}

function listPackages(run, file) {
  const scope = path.win32.dirname(file);
  const major = Number(readVersion(run, file).split('.')[0]);
  const rows = readRows(run, file, 'list', major < 2 ? ['--local-only'] : []);
  const counts = new Map();
  for (const [name] of rows) {
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return rows.map(([name, installed]) => ({
    id: packageId(scope, name, counts.get(name.toLowerCase()) > 1 ? installed : undefined),
    name, installed, scope,
  }));
}

function outdatedPackages(run, file, items) {
  const scope = path.win32.dirname(file);
  if (!items.length) return [];
  const rows = readRows(run, file, 'outdated');
  const byInstance = new Map();
  const reportedNames = new Set();
  for (const [name, installed, candidate, pinned] of rows) {
    const key = packageId(scope, name, installed);
    if (byInstance.has(key)) throw new ProviderError('Chocolatey returned duplicate outdated rows');
    byInstance.set(key, {candidate, pinned: pinned.toLowerCase() === 'true'});
    reportedNames.add(name.toLowerCase());
  }
  return items.map(({id, scope: originalScope, name, installed}) => {
    if (scope !== originalScope) return {id, status: 'unknown', detail: 'Chocolatey installation path changed'};
    const row = byInstance.get(packageId(scope, name, installed));
    if (!row && reportedNames.has(name.toLowerCase())) {
      return {id, status: 'unknown', detail: 'Installed version differs from the Chocolatey update report'};
    }
    if (!row) return {id, status: 'not_reported'};
    // Chocolatey can repeat the installed version for a package missing from its sources.
    if (row.candidate === installed) return {id, status: 'unknown', detail: 'No newer version identified in configured sources'};
    if (row.pinned) return {id, status: 'unknown', candidate: row.candidate, detail: 'Package is pinned in Chocolatey'};
    let updateAction = {mode:'exact'};
    if (id !== packageId(scope, name)) {
      updateAction = {reason:'此包有多个本地版本，Chocolatey 无法指定要更新的安装实例'};
    } else if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) || /^all$/i.test(name) || /\.config$/i.test(name)) {
      updateAction = {reason:'此名称无法作为单个 Chocolatey 软件包执行升级'};
    }
    return {id, status: 'update_available', candidate: row.candidate, updateAction};
  });
}

/** @typedef {import('../../sdk/node/provider.js').SoftwareProvider} SoftwareProvider */
/** @implements {SoftwareProvider} */
export default class ChocolateyProvider {
  #platform;
  #executable;
  #run;

  /** @param {{ platform?: NodeJS.Platform, executable?: string, execute?: typeof execute }} [options] */
  constructor({ platform = process.platform, executable, execute: run = execute } = {}) {
    this.#platform = platform;
    this.#executable = executable;
    this.#run = run;
  }

  #resolveExecutable() {
    if (this.#platform !== 'win32') throw new ProviderError('Chocolatey is available on Windows');
    const file = this.#executable ?? findChocolatey();
    if (!file) throw new ProviderError('Chocolatey CLI (choco.exe) was not found');
    return file;
  }

  getAvailability() {
    let file;
    try {
      file = this.#resolveExecutable();
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      return { available: false, detail: err.message };
    }
    return { available: true, detail: 'Chocolatey ' + readVersion(this.#run, file) };
  }

  listInstalledSoftware() {
    return listPackages(this.#run, this.#resolveExecutable());
  }

  /** @param {import('../../sdk/node/provider.js').Installation[]} items */
  checkForUpdates(items) {
    return outdatedPackages(this.#run, this.#resolveExecutable(), items);
  }

  updateSoftware({item, expectedCandidate, mode}) {
    const file = this.#resolveExecutable();
    const fresh = listPackages(this.#run, file).find(entry => entry.id === item.id);
    if (!fresh || fresh.installed !== item.installed || fresh.scope !== item.scope) {
      return {status:'stale', detail:'Chocolatey 安装记录已变化，请重新扫描'};
    }
    const [outcome] = outdatedPackages(this.#run, file, [fresh]);
    if (mode !== 'exact' || outcome.updateAction?.mode !== mode || outcome.candidate !== expectedCandidate) {
      return {status:'stale', detail:outcome.updateAction?.reason || outcome.detail || 'Chocolatey 候选版本已变化，请重新扫描'};
    }
    const result = this.#run(file, ['upgrade', fresh.name, '--version=' + outcome.candidate, '--fail-on-not-installed', '--yes']);
    if (result.error || result.signal) return {status:'unverified', detail:'Chocolatey 未正常结束，请重新扫描以确认安装版本'};
    switch (result.status) {
      case 0: return {status:'completed'};
      case 2: return {status:'unverified', detail:'Chocolatey 报告无需执行升级，请核对本地版本'};
      case 3010: return {status:'restart_required', detail:'Chocolatey 报告升级完成，需要重启系统'};
      case 1641: return {status:'restart_required', detail:'安装器已启动系统重启'};
      case 350: return {status:'failed', detail:'系统等待重启，Chocolatey 尚未执行升级'};
      case 1604: return {status:'unverified', detail:'安装已暂停，请在重启后重新扫描'};
      default: return {status:'failed', detail:'Chocolatey 升级失败，退出码 ' + result.status};
    }
  }
}
