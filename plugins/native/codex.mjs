import {constants} from 'node:fs';
import {access, lstat, readFile, readlink, realpath} from 'node:fs/promises';
import path from 'node:path';
import {validVersion} from './versions.mjs';

const cpu = {x64: 'x86_64', arm64: 'aarch64'};
const osTarget = {win32: 'pc-windows-msvc', linux: 'unknown-linux-musl', darwin: 'apple-darwin'};
const missing = e => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code);

async function textFile(file, maxSize) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > maxSize) return null;
  return readFile(file, 'utf8');
}

async function pointsTo(link, expected) {
  if (!(await lstat(link)).isSymbolicLink()) return false;
  const target = path.resolve(path.dirname(link), await readlink(link));
  return path.relative(target, expected) === '';
}

export async function detectCodex({env, home, platform, arch}) {
  if (!Object.hasOwn(osTarget, platform)) return null;
  const windows = platform === 'win32';
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  let binDir = env.CODEX_INSTALL_DIR;
  if (!binDir) {
    if (windows && !env.LOCALAPPDATA) return null;
    binDir = windows ? path.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin') : path.join(home, '.local', 'bin');
  }
  if (!path.isAbsolute(codexHome) || !path.isAbsolute(binDir)) return null;
  const root = path.join(codexHome, 'packages', 'standalone');
  const current = path.join(root, 'current');
  const entry = windows ? 'bin/codex.exe' : 'bin/codex';
  try {
    if (!(await lstat(current)).isSymbolicLink()) return null;
    const scope = await realpath(root);
    const releases = path.join(scope, 'releases');
    if (!(await lstat(releases)).isDirectory()) return null;
    const release = await realpath(current);
    if (path.relative(path.dirname(release), releases) !== '') return null;
    const manifest = JSON.parse(await textFile(path.join(release, 'codex-package.json'), 64 * 1024));
    const target = manifest?.target;
    if (manifest?.layoutVersion !== 1 || manifest.variant !== 'codex' ||
        manifest.entrypoint !== entry || !Object.values(cpu).some(c => target === c + '-' + osTarget[platform]) ||
        !validVersion(manifest.version)) return null;
    const installed = manifest.version;
    const releaseName = installed + '-' + target;
    if (path.basename(release) !== releaseName || !(await lstat(path.join(release, 'bin'))).isDirectory()) return null;
    const binary = path.join(release, entry);
    const info = await lstat(binary);
    if (!info.isFile() || !info.size) return null;
    await access(binary, constants.X_OK);
    // A link straight into releases/ would keep running the old binary after current changes.
    const launcher = windows ? binDir : path.join(binDir, 'codex');
    const selected = path.join(current, windows ? 'bin' : entry);
    if (!await pointsTo(launcher, selected)) return null;
    const item = {scope, installed, target};
    const hostCpu = windows && (env.PROCESSOR_ARCHITEW6432 || env.PROCESSOR_ARCHITECTURE);
    const nativeCpu = hostCpu && {AMD64: 'x86_64', ARM64: 'aarch64'}[hostCpu.toUpperCase()];
    if (target !== cpu[arch] + '-' + osTarget[platform] || (hostCpu && nativeCpu !== cpu[arch])) {
      return {...item, blocked: '无法确认安装器与当前 Codex 使用相同的处理器架构'};
    }
    if (env.CODEX_RELEASE && env.CODEX_RELEASE !== 'latest') return {...item, blocked: 'CODEX_RELEASE 已指定版本'};
    if (env.CODEX_INSTALLER_USE_RELEASES_OPENAI_COM && !/^(1|yes|true)$/i.test(env.CODEX_INSTALLER_USE_RELEASES_OPENAI_COM)) {
      return {...item, blocked: 'Codex 安装器已配置其他发布源'};
    }
    if (platform === 'darwin') {
      try {
        if (!await pointsTo(path.join(binDir, 'codex-code-mode-host'), path.join(current, 'bin', 'codex-code-mode-host'))) {
          return {...item, blocked: 'Codex 的辅助启动器已被替换'};
        }
      } catch (e) { if (!missing(e)) throw e; }
    }
    let marker;
    try { marker = await textFile(path.join(root, 'auto-update-version'), 512); }
    catch (e) { if (!missing(e)) return {...item, blocked: '无法读取 Codex 渠道记录'}; }
    if (marker !== releaseName) return {...item, blocked: 'Codex 已固定版本或渠道记录与当前版本不符'};
    // Both official bootstraps recheck these guards under their installation lock.
    return {...item, installerEnv: {
      CODEX_HOME: path.resolve(codexHome), CODEX_INSTALL_DIR: path.resolve(binDir),
      CODEX_RELEASE: 'latest', CODEX_NON_INTERACTIVE: '1', CODEX_INSTALLER_USE_RELEASES_OPENAI_COM: '1',
      CODEX_INSTALL_IF_LATEST: '1', CODEX_INSTALL_IF_CURRENT: '0', CODEX_UPDATE_FROM_RELEASE: releaseName,
      CODEX_INSTALL_DAEMON_ONLY: '0', CODEX_INSTALL_DEFER_SELECTION: '0',
    }};
  } catch (e) {
    if (missing(e) || e instanceof SyntaxError) return null;
    throw e;
  }
}
