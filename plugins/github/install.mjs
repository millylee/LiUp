import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, rmdir, writeFile} from 'node:fs/promises';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('./archive.ps1', import.meta.url));
const receiptFile = '.liup-release.json';
const backupName = '.liup-previous';
const sizes = {x64:0x8664, arm64:0xaa64, ia32:0x14c};
export const sha256 = data => createHash('sha256').update(data).digest('hex');

class InstallError extends Error {}

async function shell(action, file, archive, member) {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe');
  try {
    await run(executable, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', helper, action, file, ...[archive, member].filter(value => value !== undefined)],
    {windowsHide:true, timeout:action === 'extract' ? 30000 : 12000, maxBuffer:16384});
  } catch {
    const reasons = {extract:'ZIP 不安全、无有效程序或超过资源限制', guard:'路径不是无重解析点的本地路径',
      move:'目录被占用或无法安全移入目标路径', occupancy:'程序文件仍被占用'};
    throw new InstallError(reasons[action]);
  }
}

async function exists(file) {
  try { return await lstat(file); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

async function ordinaryFile(file, limit) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new InstallError('安装文件类型或大小异常');
  return readFile(file);
}

function assertMachine(bytes, arch) {
  if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) throw new InstallError('ZIP 成员不是 Windows 程序');
  const offset = bytes.readUInt32LE(60);
  if (offset < 64 || offset + 24 > bytes.length || bytes.readUInt32LE(offset) !== 0x4550 ||
      bytes.readUInt16LE(offset + 4) !== sizes[arch] || bytes.readUInt16LE(offset + 22) & 0x2000) {
    throw new InstallError('程序架构不匹配或成员是 DLL');
  }
}

async function readApp(rule, app, guard = true) {
  const exe = path.join(app, rule.executable);
  const metadata = path.join(app, receiptFile);
  if (guard) await shell('guard', app, exe, metadata);
  else if ((await realpath(app)).toLowerCase() !== app.toLowerCase()) {
    throw new InstallError('程序目录经过链接或重定向');
  }
  const files = await readdir(app);
  if (files.length !== 2 || !files.includes(rule.executable) || !files.includes(receiptFile)) {
    throw new InstallError('程序目录含有额外文件或缺少纳管记录');
  }
  const record = JSON.parse(await ordinaryFile(metadata, 2048));
  const bytes = await ordinaryFile(exe, 64 * 1024 * 1024);
  if (record?.owner !== rule.owner || typeof record.version !== 'string' ||
      !/^(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})$/.test(record.version) ||
      record.hash !== sha256(bytes)) throw new InstallError('安装记录或程序摘要变化');
  assertMachine(bytes, rule.arch);
  return record;
}

export async function inspect(rule) {
  try {
    if (!await exists(rule.root)) {
      const parent = path.dirname(rule.root);
      return (await realpath(parent)).toLowerCase() === parent.toLowerCase() ? null : undefined;
    }
    if (await exists(path.join(rule.root, backupName))) return undefined;
    return await readApp(rule, path.join(rule.root, 'app'), false);
  } catch { return undefined; }
}

async function observeVersion(rule, app, version) {
  const exe = path.join(app, rule.executable);
  try {
    const {stdout} = await run(exe, ['--version'], {
      cwd:app, windowsHide:true, timeout:4000, maxBuffer:16384, shell:false,
    });
    const firstLine = stdout.split(/\r?\n/, 1)[0].trimEnd();
    if (firstLine.replace(/ \(rev [a-f0-9]{7,40}\)$/i, '') === rule.versionPrefix + version) return;
  } catch { /* A failed or interrupted version probe cannot confirm the release. */ }
  throw new InstallError('程序实际版本与发布标签不一致，或版本命令失败');
}

async function removeApp(rule, app) {
  await readApp(rule, app);
  await rm(path.join(app, rule.executable));
  await rm(path.join(app, receiptFile));
  await rmdir(app);
}

// App contains only the verified binary and its receipt. User data stays in the parent.
export async function install(rule, previous, version, bytes, {
  observe = observeVersion, move = (source, destination) => shell('move', source, destination),
} = {}) {
  const parent = path.dirname(rule.root);
  const lock = path.join(parent, '.liup-lock-' + sha256(rule.root.toLowerCase()).slice(0, 24));
  const app = path.join(rule.root, 'app');
  const backup = path.join(rule.root, backupName);
  let work, staged, freshRoot;
  let locked = false, movedOld = false, movedNew = false, keepRecovery = false;
  try {
    await shell('guard', parent);
    await mkdir(lock);
    locked = true;
    const current = await inspect(rule);
    if (current?.version !== previous && !(current === null && previous === '未安装')) {
      return {status:'stale', detail:'安装状态变化或目录尚待恢复'};
    }
    if (current !== null) await readApp(rule, app);
    work = await mkdtemp(path.join(parent, '.liup-stage-'));
    freshRoot = path.join(work, 'destination');
    staged = path.join(freshRoot, 'app');
    await mkdir(freshRoot);
    await mkdir(staged);
    const archive = path.join(work, 'release.zip');
    const exe = path.join(staged, rule.executable);
    await writeFile(archive, bytes, {flag:'wx'});
    await shell('extract', exe, archive, rule.member.replaceAll('{version}', version));
    const binary = await ordinaryFile(exe, 64 * 1024 * 1024);
    assertMachine(binary, rule.arch);
    const hash = sha256(binary);
    await observe(rule, staged, version);
    const receipt = await open(path.join(staged, receiptFile), 'wx');
    try {
      await receipt.writeFile(JSON.stringify({owner:rule.owner, version, hash}));
      await receipt.sync();
    } finally { await receipt.close(); }
    await readApp(rule, staged);

    if (current === null) {
      if (await inspect(rule) !== null) throw new InstallError('安装目录已被占用');
      await move(freshRoot, rule.root);
    } else {
      const fresh = await inspect(rule);
      if (fresh?.hash !== current.hash || fresh?.version !== current.version || await exists(backup)) {
        throw new InstallError('安装状态已变化或仍有备份待恢复');
      }
      await shell('occupancy', path.join(app, rule.executable));
      await move(app, backup);
      movedOld = true;
      await move(staged, app);
    }
    movedNew = true;
    await readApp(rule, app);
    await observe(rule, app, version);
    if ((await readApp(rule, app)).hash !== hash) throw new InstallError('写入后的程序摘要不一致');

    if (movedOld) {
      // A cleanup failure retains the backup and requires inspection before another update.
      try { await removeApp(rule, backup); }
      catch {
        keepRecovery = true;
        return {status:'unverified', detail:'新版已读回，清理上一版本备份失败，请检查恢复目录'};
      }
    }
    return {status:'completed'};
  } catch (error) {
    if (movedNew || movedOld) {
      try {
        await shell('guard', rule.root);
        if (movedNew) {
          await shell('guard', app);
          if (movedOld) await move(app, staged);
          else await move(rule.root, freshRoot);
        }
        if (movedOld) {
          await readApp(rule, backup);
          await move(backup, app);
          await readApp(rule, app);
        }
      } catch {
        keepRecovery = true;
        return {status:'unverified', detail:'更新及自动恢复均失败，请保留程序、备份、暂存目录和锁并人工检查'};
      }
    }
    return {status:'failed', detail:(error instanceof InstallError ? error.message : '安装目录被占用或无法写入') +
      (movedOld || movedNew ? '；已恢复更新前状态' : '')};
  } finally {
    if (!keepRecovery && work) {
      // Only known entries are removed. Unknown entries are retained for inspection.
      try {
        await shell('guard', work);
        if (await exists(staged)) {
          await shell('guard', staged);
          for (const name of [rule.executable, receiptFile]) await rm(path.join(staged, name), {force:true});
          await rmdir(staged);
        }
        if (await exists(freshRoot)) await rmdir(freshRoot);
        await rm(path.join(work, 'release.zip'), {force:true});
        await rmdir(work);
      } catch { /* Preserve staging when cleanup cannot be done safely. */ }
    }
    if (locked && !keepRecovery) await rmdir(lock).catch(() => {});
  }
}
