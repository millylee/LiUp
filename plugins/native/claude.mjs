import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { compareVersions } from './versions.mjs';

const versionName = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const missing = e => e.code === 'ENOENT' || e.code === 'ENOTDIR';
const absoluteRoot = (value, platform) => path.isAbsolute(value) &&
  (platform !== 'win32' || path.sep !== '\\' || path.parse(value).root.length > 1);

async function checksum(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, {highWaterMark: 1024 * 1024})) hash.update(chunk);
  return hash.digest('hex');
}

async function activeVersion(launcher, versions, platform) {
  const entry = await lstat(launcher);
  if (platform !== 'win32') {
    if (!entry.isSymbolicLink()) return null;
    const target = path.resolve(path.dirname(launcher), await readlink(launcher));
    const version = path.basename(target);
    if (!versionName.test(version) || await realpath(path.dirname(target)) !== await realpath(versions)) return null;
    const binary = await lstat(target);
    return binary.isFile() && binary.size > 0 ? version : null;
  }
  // Native Windows installations copy the active version to the launcher.
  if (!entry.isFile() || entry.size === 0) return null;
  let launcherHash;
  let match;
  for (const candidate of await readdir(versions, {withFileTypes: true})) {
    if (!candidate.isFile() || !versionName.test(candidate.name)) continue;
    const file = path.join(versions, candidate.name);
    const info = await lstat(file);
    if (!info.isFile() || info.size !== entry.size) continue;
    launcherHash ??= await checksum(launcher);
    if (await checksum(file) !== launcherHash) continue;
    if (match) return null;
    match = candidate.name;
  }
  return match ?? null;
}

async function readSettings(file) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Invalid settings file');
    const value = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid settings');
    return value;
  } catch (e) {
    if (missing(e)) return {};
    throw e;
  }
}

async function managedUpdatePolicy(platform, env) {
  const base = {
    win32: path.join(env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode'),
    darwin: '/Library/Application Support/ClaudeCode',
    linux: '/etc/claude-code',
  }[platform];
  const directory = path.join(base, 'managed-settings.d');
  let entries;
  try {
    entries = await readdir(directory);
  } catch (e) {
    if (!missing(e)) throw e;
    entries = [];
  }
  const files = [path.join(base, 'managed-settings.json'),
    ...entries.filter(s => !s.startsWith('.') && s.endsWith('.json')).map(s => path.join(directory, s))];
  for (const file of files) {
    const config = await readSettings(file);
    if (['autoUpdatesChannel', 'minimumVersion', 'requiredMinimumVersion', 'requiredMaximumVersion'].some(k => Object.hasOwn(config, k)) ||
        Object.hasOwn(config.env ?? {}, 'DISABLE_UPDATES')) return true;
  }
  return false;
}

export async function detectClaude({env, home, platform, arch}) {
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) return null;
  const dataHome = env.XDG_DATA_HOME ?? path.join(home, '.local', 'share');
  if (!absoluteRoot(dataHome, platform)) return null;
  const scope = path.join(home, '.local', 'bin', platform === 'win32' ? 'claude.exe' : 'claude');
  let installed;
  try {
    const versions = path.join(dataHome, 'claude', 'versions');
    const expectedVersions = path.join(await realpath(dataHome), 'claude', 'versions');
    const expectedBin = path.join(await realpath(home), '.local', 'bin');
    if (path.relative(expectedVersions, await realpath(versions)) ||
        path.relative(expectedBin, await realpath(path.dirname(scope)))) return null;
    installed = await activeVersion(scope, versions, platform);
  } catch (e) {
    if (!missing(e) && e.code !== 'ELOOP') throw e;
  }
  if (!installed) return null;
  const configRoot = env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude');
  const item = {installed, scope};
  if (!absoluteRoot(configRoot, platform)) return {...item, blocked: 'Claude 配置目录不是完整绝对路径'};
  try {
    const config = await readSettings(path.join(configRoot, 'settings.json'));
    const channel = config.autoUpdatesChannel ?? 'latest';
    if (!['stable', 'latest'].includes(channel)) return {...item, blocked: '无法确认 Claude 更新渠道'};
    item.channel = channel;
    if (['1', 'true'].includes(String(env.DISABLE_UPDATES).toLowerCase()) ||
        ['1', 'true'].includes(String(config.env?.DISABLE_UPDATES).toLowerCase())) {
      return {...item, blocked: 'Claude 设置已禁用手动更新'};
    }
    if (await managedUpdatePolicy(platform, env)) return {...item, blocked: 'Claude 更新由组织策略管理'};
    if (config.minimumVersion !== undefined &&
        (!versionName.test(config.minimumVersion) || compareVersions(installed, config.minimumVersion) < 0)) {
      return {...item, blocked: '无法保证安装器满足 Claude minimumVersion 设置'};
    }
    if (platform === 'win32' && env.HOME && env.USERPROFILE &&
        path.relative(env.HOME, env.USERPROFILE) !== '') {
      return {...item, blocked: 'Claude 安装器的 HOME 与 USERPROFILE 指向不同目录'};
    }
    return {...item, installerArgs: [channel]};
  } catch {
    return {...item, blocked: '无法读取 Claude 更新设置'};
  }
}
