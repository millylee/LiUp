import {execFile as exec} from 'node:child_process';
import {lstat, open, realpath} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {extractVersion, validVersion} from './versions.mjs';

const execFileAsync = promisify(exec);
const updaterOrigin = Buffer.from('https://antigravity-cli-auto-updater-974169037036.us-central1.run.app');
const updateSwitch = Buffer.from('AGY_CLI_DISABLE_AUTO_UPDATE');

// Google's glibc builds have a PT_INTERP entry. The current musl builds are static.
async function linuxTarget(bytes, file) {
  if (bytes.readUInt32BE() !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1) return null;
  const arch = {62: 'amd64', 183: 'arm64'}[bytes.readUInt16LE(18)];
  if (!arch) return null;
  const table = Number(bytes.readBigUInt64LE(32));
  const stride = bytes.readUInt16LE(54);
  const count = bytes.readUInt16LE(56);
  if (!count || stride < 56 || table + stride * count > bytes.length) return null;
  for (let offset = table; offset < table + stride * count; offset += stride) {
    if (bytes.readUInt32LE(offset) !== 3) continue;
    const start = Number(bytes.readBigUInt64LE(offset + 8));
    const size = Number(bytes.readBigUInt64LE(offset + 32));
    if (!Number.isSafeInteger(start) || !size || size > 4096) return null;
    const interpreter = Buffer.alloc(size);
    if ((await file.read(interpreter, 0, size, start)).bytesRead !== size) return null;
    const loader = interpreter.toString('ascii');
    if (loader.includes('ld-musl')) return 'linux_' + arch + '_musl';
    return loader.includes('ld-linux') ? 'linux_' + arch : null;
  }
  return 'linux_' + arch + '_musl';
}

async function nativeTarget(bytes, file, platform) {
  if (bytes.length < 64) return null;
  if (platform === 'linux') return linuxTarget(bytes, file);
  if (platform === 'darwin') {
    if (bytes.readUInt32LE() !== 0xfeedfacf) return null;
    return {0x01000007: 'darwin_amd64', 0x0100000c: 'darwin_arm64'}[bytes.readUInt32LE(4)];
  }
  if (bytes.readUInt16LE() !== 0x5a4d) return null;
  const pe = bytes.readUInt32LE(60);
  if (pe + 6 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550) return null;
  return {0x8664: 'windows_amd64', 0xaa64: 'windows_arm64'}[bytes.readUInt16LE(pe + 4)];
}

// The bootstrapper leaves a single native executable, without an install receipt.
// Identify its embedded Google updater and opt-out switch before probing its version.
async function installationTarget(file, platform) {
  const buffer = Buffer.alloc(1024 * 1024);
  const overlap = updaterOrigin.length - 1;
  let tail = 0;
  let position = 0;
  let target;
  let seenOrigin = false;
  let seenSwitch = false;
  while (true) {
    const {bytesRead} = await file.read(buffer, tail, buffer.length - tail, position);
    if (!bytesRead) return null;
    const bytes = buffer.subarray(0, tail + bytesRead);
    if (!position) {
      target = await nativeTarget(bytes, file, platform);
      if (!target) return null;
    }
    seenOrigin ||= bytes.includes(updaterOrigin);
    seenSwitch ||= bytes.includes(updateSwitch);
    if (seenOrigin && seenSwitch) return target;
    tail = Math.min(bytes.length, overlap);
    bytes.copy(buffer, 0, bytes.length - tail);
    position += bytesRead;
  }
}

export async function detectAntigravity({env, home, platform, execFile = execFileAsync}) {
  if (!['win32', 'darwin', 'linux'].includes(platform)) return null;
  const root = platform === 'win32' ? env.LOCALAPPDATA : home;
  if (!root || !path.isAbsolute(root)) return null;
  const location = platform === 'win32' ? ['agy', 'bin', 'agy.exe'] : ['.local', 'bin', 'agy'];
  const scope = path.join(root, ...location);
  let target;
  try {
    if (!(await lstat(scope)).isFile()) return null;
    const expected = path.join(await realpath(root), ...location);
    if (path.relative(expected, await realpath(scope)) !== '') return null;
    const file = await open(scope, 'r');
    try {
      target = await installationTarget(file, platform);
    } finally {
      await file.close();
    }
    if (!target) return null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
  const {stdout} = await execFile(scope, ['--version'], {
    env: {...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true'}, cwd: path.dirname(scope),
    windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024, encoding: 'utf8',
  });
  const match = /^(?:(?:Antigravity(?: CLI)?|agy)(?: version)?[: ]+)?v?(\S+)$/i.exec(stdout.trim());
  if (!validVersion(match?.[1])) throw new Error('无法读取 Antigravity CLI 的版本号');
  return {scope, installed: match[1], target,
    blocked: 'Google 的安装脚本会跳过已安装的 agy。可运行 agy update，或等待 CLI 自动更新。'};
}

export async function latestAntigravity({rule, record, fetchMetadata}) {
  if (!/^(?:(?:windows|darwin)_(?:amd64|arm64)|linux_(?:amd64|arm64)(?:_musl)?)$/.test(record.target)) {
    throw new Error('Antigravity CLI 没有适用此平台的发布清单');
  }
  const url = rule.release.url.replace('{target}', record.target);
  return extractVersion(await fetchMetadata(url), rule.release);
}
