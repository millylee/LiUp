import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

const maxBytes = 4 * 1024 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);
const maxRedirects = 5;

class DownloadError extends Error {}

function httpsUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch {
    // Drop parser errors which can include the supplied URL or its credentials.
  }
  throw new DownloadError('需要不含凭据的 HTTPS 地址。');
}

export async function download(url, fetchImpl, timeoutMs, {limit = maxBytes, allowRedirect = () => true} = {}) {
  let address = httpsUrl(url);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    for (let count = 0; count <= maxRedirects; count++) {
      const response = await fetchImpl(address, {redirect:'manual', signal});
      if (redirects.has(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) throw new DownloadError('下载重定向缺少目标地址。');
        address = httpsUrl(location, address);
        if (!allowRedirect(address)) throw new DownloadError('下载重定向的来源不受信任。');
        continue;
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new DownloadError(`下载失败，HTTP ${response.status}。`);
      }
      const length = response.headers.get('content-length');
      if (Number(length) > limit) {
        await response.body?.cancel();
        throw new DownloadError('下载内容过大。');
      }
      if (response.headers.get('content-type')?.toLowerCase().startsWith('text/html')) {
        await response.body?.cancel();
        throw new DownloadError('服务器返回了 HTML 页面。');
      }
      const chunks = [];
      let size = 0;
      if (response.body) {
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > limit) throw new DownloadError('下载内容过大。');
          chunks.push(chunk);
        }
      }
      if (!size) throw new DownloadError('下载结果为空。');
      // fetch exposes decoded bytes, while Content-Length describes the encoded body.
      const encoding = response.headers.get('content-encoding')?.toLowerCase();
      if (length !== null && (!encoding || encoding === 'identity') && size !== Number(length)) {
        throw new DownloadError('下载内容不完整。');
      }
      return Buffer.concat(chunks, size);
    }
    throw new DownloadError('下载重定向次数过多。');
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    throw new DownloadError(signal.aborted ? '下载超时。' : '下载失败，请检查网络连接。');
  }
}

export async function fetchMetadata(url, {fetchImpl = globalThis.fetch} = {}) {
  const bytes = await download(url, fetchImpl, 12_000);
  try {
    return new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  } catch {
    throw new DownloadError('版本信息不是有效的 UTF-8 文本。');
  }
}

function interpreter(runner, env) {
  if (process.platform === 'win32' && runner === 'powershell') {
    const psHome = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
    // Windows PowerShell may inherit a PowerShell 7 module path that hides its own built-ins.
    const key = Object.keys(env).find(name => name.toLowerCase() === 'psmodulepath') ?? 'PSModulePath';
    return {
      command:path.join(psHome, 'powershell.exe'),
      args:['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'],
      env:{...env, [key]:[path.join(psHome, 'Modules'), env[key]].filter(Boolean).join(path.delimiter)},
      filename:'install.ps1'
    };
  }
  if (process.platform !== 'win32' && (runner === 'sh' || runner === 'bash')) {
    return {command:`/bin/${runner}`, args:[], env, filename:'install.sh'};
  }
  throw new Error('unsupported interpreter');
}

export async function runInstaller({url, runner, args = [], env = process.env}, {fetchImpl = globalThis.fetch} = {}) {
  let directory;
  let result;
  try {
    const shell = interpreter(runner, env);
    const bytes = await download(url, fetchImpl, 30_000);
    directory = await mkdtemp(path.join(tmpdir(), 'liup-installer-'));
    const file = path.join(directory, shell.filename);
    await writeFile(file, bytes, {flag:'wx', mode:0o600});
    const child = spawn(shell.command, [...shell.args, file, ...args], {
      env:shell.env, cwd:directory, stdio:'ignore', shell:false, windowsHide:true
    });
    // Vendors may download large binaries. Timing out a running installer can leave a partial update.
    const [code] = await once(child, 'close');
    if (code === 0) result = {status:'completed'};
    else if (code === null) result = {status:'unverified', detail:'安装进程被中断，请重新检测版本。'};
    else result = {status:'failed', detail:`安装脚本退出码 ${code}。`};
  } catch (error) {
    result = {status:'failed', detail:error instanceof DownloadError ? error.message : '无法准备或启动安装脚本。'};
  } finally {
    if (directory) {
      try {
        await rm(directory, {recursive:true, force:true, maxRetries:3, retryDelay:100});
      } catch {
        result.detail = [result.detail, '清理临时安装目录失败。'].filter(Boolean).join(' ');
      }
    }
  }
  return result;
}
