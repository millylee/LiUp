import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

// Only messages constructed here can become a public diagnostic. npm output
// may include private registry URLs, credentials, or local paths.
class ProviderError extends Error {
  name = 'ProviderError';
}

function execute(command, args, installing = false) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: installing ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: installing ? undefined : 15000,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      // This also scopes npm-prefix.js and --version to the global environment.
      npm_config_global: 'true',
      npm_config_color: 'false',
      npm_config_update_notifier: 'false',
      ...(installing ? {} : {npm_config_fetch_retries:'0', npm_config_fetch_timeout:'8000'}),
    },
  });
  const errorCode = result.error && 'code' in result.error ? result.error.code : undefined;
  if (errorCode === 'ETIMEDOUT') throw new ProviderError('npm command timed out');
  if (errorCode === 'ENOBUFS') throw new ProviderError('npm output exceeded 4 MiB');
  if (result.error || result.signal) throw new ProviderError('Could not run npm command');
  return result;
}

function findNpm() {
  if (process.platform !== 'win32') return (args) => execute('npm', args, args[0] === 'install');

  // Mirror the standard npm.cmd launcher without invoking cmd.exe.
  const dir = (process.env.PATH ?? '').split(path.delimiter)
    .map((entry) => entry.replace(/^"|"$/g, ''))
    .find((entry) => path.isAbsolute(entry) && existsSync(path.join(entry, 'npm.cmd')));
  if (!dir) throw new ProviderError('npm.cmd was not found on PATH');
  const localNode = path.join(dir, 'node.exe');
  const node = existsSync(localNode) ? localNode : process.execPath;
  const npmBin = path.join('node_modules', 'npm', 'bin');
  let cli = path.join(dir, npmBin, 'npm-cli.js');
  const helper = path.join(dir, npmBin, 'npm-prefix.js');
  if (existsSync(helper)) {
    const prefix = execute(node, [helper]);
    const location = prefix.stdout.trim();
    if (prefix.status === 0 && path.isAbsolute(location)) {
      const globalCli = path.join(location, npmBin, 'npm-cli.js');
      if (existsSync(globalCli)) cli = globalCli;
    }
  }
  if (!existsSync(cli)) throw new ProviderError('Unsupported npm launcher layout');
  return (args) => execute(node, [cli, ...args], args[0] === 'install');
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readReport(command, { stdout, status }) {
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new ProviderError('npm ' + command + ' returned invalid JSON');
  }
  if (!plainObject(report) || (report.error && !report.error.current && report.error.code)) {
    const code = report?.error?.code;
    const commonCodes = ['E401', 'E403', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'ELSPROBLEMS'];
    throw new ProviderError('npm ' + command + ' failed' + (commonCodes.includes(code) ? ' (' + code + ')' : ''));
  }
  // npm outdated returns 1 both for errors and for successful non-empty reports.
  const rows = Object.values(report);
  if (status === 1 && command === 'outdated' && rows.length > 0
      && rows.every((row) => (Array.isArray(row) ? row : [row])
        .every((entry) => plainObject(entry) && typeof entry.wanted === 'string'))) return report;
  if (status !== 0) throw new ProviderError('npm ' + command + ' exited with status ' + status);
  return report;
}

function installedItems(scope, report) {
  return Object.entries(report.dependencies ?? {}).map(([name, pkg]) => ({
    id: JSON.stringify([scope, name]),
    scope,
    name,
    installed: typeof pkg.version === 'string' ? pkg.version : 'unknown',
  }));
}

// Only stable SemVer releases are ordered. Other versions still appear in the inventory.
function stableParts(version) {
  if (typeof version !== 'string') return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  return match && match.slice(1, 4).map(BigInt);
}

function checkResults(scope, items, report) {
  return items.map(({ id, name, installed, scope: originalScope }) => {
    if (scope !== originalScope) return { id, status: 'unknown', detail: 'npm global root changed' };
    if (!Object.hasOwn(report, name)) return { id, status: 'not_reported' };
    const row = report[name];
    if (!plainObject(row) || row.current !== installed) {
      return { id, status: 'unknown', detail: 'npm inventory and update report do not match' };
    }
    const before = stableParts(installed);
    const wanted = stableParts(row.wanted);
    if (!before || !wanted) return { id, status: 'unknown', detail: 'Requires stable SemVer versions' };
    const difference = before.findIndex((part, index) => part !== wanted[index]);
    const detail = 'npm wanted ' + row.wanted + ', latest ' + (row.latest ?? 'unknown');
    if (difference === -1) return { id, status: 'current', candidate: row.wanted, detail };
    if (wanted[difference] < before[difference]) return { id, status: 'unknown', detail };
    return { id, status: 'update_available', candidate: row.wanted, detail };
  });
}

function globalRoot(npm) {
  const root = npm(['root', '--global']);
  const scope = root.stdout.trim();
  if (root.status !== 0 || !path.isAbsolute(scope)) throw new ProviderError('Cannot determine npm global root');
  return scope;
}

// npm stores a registry tarball URL in older installation metadata or in an
// Arborist lockfile. Modern global installs sometimes retain neither.
function updateAction(npm, item, lockPackages) {
  const {scope, name, installed} = item;
  const missing = {reason:'npm 未保留可核对的 registry 安装来源'};
  if (typeof name !== 'string' || name.length > 214 ||
      !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) ||
      item.id !== JSON.stringify([scope, name]) || !stableParts(installed)) return missing;
  try {
    const location = path.join(realpathSync.native(scope), name);
    if (path.relative(location, realpathSync.native(location)) !== '') {
      return {reason:'此 npm 包链接到其他目录'};
    }
    const manifest = JSON.parse(readFileSync(path.join(location, 'package.json'), 'utf8'));
    if (manifest.name !== name || manifest.version !== installed) return {reason:'npm 包名或本地版本与安装记录不符'};
    const receipt = lockPackages?.['node_modules/' + name];
    if (receipt && (receipt.link || receipt.version !== installed || (receipt.name && receipt.name !== name))) return missing;
    if (manifest._requested && !['tag', 'version', 'range'].includes(manifest._requested.type)) return missing;
    if (manifest._from && manifest._from !== name &&
        !(typeof manifest._from === 'string' && manifest._from.startsWith(name + '@') &&
          !/[:/#@\\]/.test(manifest._from.slice(name.length + 1)))) return missing;
    const resolved = receipt?.resolved ?? manifest._resolved;
    if (!/^https?:\/\//i.test(resolved) || (manifest._resolved && manifest._resolved !== resolved)) return missing;
    const result = npm(['view', name + '@' + installed, 'dist.tarball', '--json']);
    if (result.status !== 0 || JSON.parse(result.stdout) !== resolved) {
      return {reason:'当前 registry 与 npm 记录的安装来源不匹配或无法访问'};
    }
    return {mode:'exact'};
  } catch {
    return missing;
  }
}

function checkPackages(npm, scope, items) {
  const report = readReport('outdated', npm(['outdated', '--global', '--json']));
  const results = checkResults(scope, items, report);
  if (!results.some(result => result.status === 'update_available')) return results;
  let lockPackages;
  const lockPath = path.join(scope, '.package-lock.json');
  if (existsSync(lockPath)) {
    try { lockPackages = JSON.parse(readFileSync(lockPath, 'utf8')).packages; } catch { /* Other receipts can still be used. */ }
  }
  for (const [index, result] of results.entries()) {
    if (result.status === 'update_available') result.updateAction = updateAction(npm, items[index], lockPackages);
  }
  return results;
}

/** @typedef {import('../../sdk/node/provider.js').SoftwareProvider} SoftwareProvider */
/** @implements {SoftwareProvider} */
export default class NpmProvider {
  #locateNpm;

  constructor(locateNpm = findNpm) {
    this.#locateNpm = locateNpm;
  }

  getAvailability() {
    try {
      const version = this.#locateNpm()(['--version']);
      if (version.status !== 0) throw new ProviderError('npm --version failed');
      return { available: true, detail: 'npm ' + version.stdout.trim() };
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      return { available: false, detail: err.message };
    }
  }

  listInstalledSoftware() {
    const npm = this.#locateNpm();
    const scope = globalRoot(npm);
    const report = readReport('ls', npm(['ls', '--global', '--depth=0', '--json']));
    return installedItems(scope, report);
  }

  /** @param {import('../../sdk/node/provider.js').Installation[]} items */
  checkForUpdates(items) {
    const npm = this.#locateNpm();
    const scope = globalRoot(npm);
    if (!items.length) return [];
    return checkPackages(npm, scope, items);
  }

  updateSoftware({item, expectedCandidate, mode}) {
    const stale = {status:'stale', detail:'npm 安装目录、来源或候选版本已变化，请重新扫描'};
    const npm = this.#locateNpm();
    const scope = globalRoot(npm);
    if (mode !== 'exact' || scope !== item.scope || item.id !== JSON.stringify([scope, item.name]) ||
        !stableParts(expectedCandidate)) return stale;
    const prefix = process.platform === 'win32' ? path.dirname(scope) : path.dirname(path.dirname(scope));
    if (path.join(prefix, process.platform === 'win32' ? '' : 'lib', 'node_modules') !== scope) return stale;
    const listing = readReport('ls', npm(['ls', '--global', '--depth=0', '--json']));
    const local = installedItems(scope, listing).find(record => record.id === item.id);
    if (!local) return stale;
    if (local.installed === expectedCandidate) return {status:'already_current'};
    if (local.installed !== item.installed) return stale;
    const [outcome] = checkPackages(npm, scope, [local]);
    if (outcome.status !== 'update_available' || outcome.candidate !== expectedCandidate ||
        outcome.updateAction?.mode !== 'exact') return stale;
    try {
      const result = npm(['install', '--global', '--prefix', prefix, '--', local.name + '@' + expectedCandidate]);
      if (result.status !== 0) return {status:'failed', detail:'npm install 执行失败（退出码 ' + result.status + '）'};
      return {status:'completed'};
    } catch {
      return {status:'unverified', detail:'无法取得 npm 安装结果，请重新检查本地版本'};
    }
  }
}
