// Stable release metadata is signed offline. There is no environment,
// plugin or command-line override for the DER SPKI trust anchor.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { get } from 'node:https';
import { mkdtempSync, writeFileSync, readFileSync, unlinkSync, rmdirSync, realpathSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { resolve, join } from 'node:path';

const PIN = 'MCowBQYDK2VwAyEA2L7/zPptPBY057xiPWtRWKDOBz81wNQZvKwlrOFR0uA=';
const repo = readFileSync(new URL('./repository.txt', import.meta.url), 'utf8');
if (createHash('sha256').update(repo).digest('hex') !== '2bf80f732127086cecb05fbf27e819e9e986d63da7ff00aed41517dcb0087409') {
  throw Error('发行仓库标识不匹配');
}
const setup = 'liup-windows-x64-setup.exe';
const manifest = 'liup-windows-x64.json';
const latest = 'https://api.github.com/repos/' + repo + '/releases/latest';
const max = 128 * 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const assetURL = (tag, name) => 'https://github.com/' + repo + '/releases/download/' + tag + '/' + name;
function requireThat(ok, reason) { if (!ok) throw Error(reason); }
function version(s) {
  requireThat(typeof s === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(s), '需要稳定版号');
  return s.split('.').map(Number);
}
export function newer(target, current) {
  const a = version(target), b = version(current);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function redirect(location) {
  const u = new URL(location);
  requireThat(u.origin === 'https://release-assets.githubusercontent.com' &&
    !u.username && !u.password && !u.hash && /^\/github-production-release-asset\/\d+\/[\da-f-]+$/i.test(u.pathname),
    '拒绝非 GitHub Release 资产重定向');
  return u.href;
}

async function download(url, limit, allowRedirect = false) {
  const signal = AbortSignal.timeout(60000);
  for (;;) {
    const res = await new Promise((accept, reject) => {
      get(url, {signal, rejectUnauthorized:true, headers:{'User-Agent':'LiUp', 'Accept-Encoding':'identity'}}, accept)
        .once('error', reject);
    });
    if (allowRedirect && [301,302,303,307,308].includes(res.statusCode)) {
      res.destroy();
      url = redirect(res.headers.location);
      allowRedirect = false;
      continue;
    }
    try {
      requireThat(res.statusCode === 200 && !res.headers['content-encoding'], '下载失败或发生意外重定向');
      return await readDownload(res, limit);
    } finally { res.destroy(); }
  }
}

// Each attempt owns its chunks. No path is created until completion,
// signature, digest and machine checks have all succeeded.
export async function readDownload(res, limit) {
  const parts = [];
  let size = 0;
  for await (const bytes of res) {
    size += bytes.length;
    requireThat(size <= limit, '下载超限');
    parts.push(bytes);
  }
  requireThat(res.complete, '下载中断');
  return Buffer.concat(parts);
}

export function candidate(release) {
  const tag = release.tag_name;
  requireThat(typeof tag === 'string' && tag.startsWith('v') && release.draft === false &&
    release.prerelease === false && Array.isArray(release.assets), '仅支持正式稳定版');
  version(tag.slice(1));
  for (const name of [setup, manifest]) {
    const matches = release.assets.filter(a => a.name === name);
    requireThat(matches.length === 1 && matches[0].state === 'uploaded' &&
      matches[0].browser_download_url === assetURL(tag, name), '资产缺失、重复或地址不可信');
  }
  return tag.slice(1);
}

export function metadata(envelope, key, target, now) {
  requireThat(key?.asymmetricKeyType === 'ed25519', '缺少可信 Ed25519 公钥');
  const data = Buffer.from(envelope.payload, 'base64');
  const sig = Buffer.from(envelope.signature, 'base64');
  requireThat(data.toString('base64') === envelope.payload && sig.toString('base64') === envelope.signature &&
    verify(null, data, key, sig), '清单签名无效');
  const m = JSON.parse(data);
  requireThat(m.schema === 1 && m.repository === repo && m.platform === 'windows-x64' &&
    m.version === target && m.asset === setup && Number.isSafeInteger(m.size) && m.size > 0 && m.size <= max &&
    typeof m.sha256 === 'string' && /^[a-f0-9]{64}$/.test(m.sha256) &&
    Number.isSafeInteger(m.expires) && m.expires > now, '清单已过期或与目标不符');
  return m;
}

export function checkPackage(bytes, m) {
  requireThat(bytes.length === m.size && sha(bytes) === m.sha256, '安装器摘要或长度错误');
  const p = bytes.readUInt32LE(60);
  requireThat(bytes.readUInt16LE() === 0x5a4d && p >= 64 && bytes.readUInt32LE(p) === 0x4550 &&
    bytes.readUInt16LE(p+4) === 0x8664 && !(bytes.readUInt16LE(p+22) & 0x2000), '需要 Windows x64 安装器');
}

function installed(root) {
  const out = execFileSync(join(root, 'app', 'liup.exe'), ['--version'], {encoding:'utf8', timeout:10000, windowsHide:true}).trim();
  requireThat(out.startsWith('liup '), '无法读取 LiUp 版本');
  version(out.slice(5));
  return out.slice(5);
}

async function main(args) {
  const background = args.length === 1 && args[0] === '--background';
  requireThat(!args.length || background || (args.length === 1 && args[0] === '--check'), '用法 liup self-update [--check]');
  requireThat(process.platform === 'win32' && process.arch === 'x64', '需要 Windows x64 与 x64 Node');
  requireThat(!newer('24.2.0', process.versions.node), '自更新需要 Node.js 24.2.0 或更高版本');
  const root = join(process.env.LOCALAPPDATA, 'Programs', 'LiUp');
  requireThat(resolve(import.meta.dirname, '../..') === root && realpathSync.native(root) === root, '仅支持当前用户安装版');
  if (background && !PIN) {
    process.exitCode = 4; // Desktop can stop scheduling for this build.
    return;
  }
  const current = installed(root);
  if (!background) console.log('LiUp ' + current + ' · Windows x64');
  requireThat(PIN, '未配置正式发行公钥，拒绝联网和安装。请从可信来源手动取得并核对安装器。');
  const key = createPublicKey({key:Buffer.from(PIN, 'base64'), format:'der', type:'spki'});
  const target = candidate(JSON.parse(await download(latest, 1024 * 1024)));
  if (!newer(target, current)) {
    if (!background) console.log('没有更高稳定版');
    return;
  }
  const envelope = JSON.parse(await download(assetURL('v'+target, manifest), 16384, true));
  const m = metadata(envelope, key, target, Date.now());
  if (background) return console.log(target);
  console.log('稳定版 ' + current + ' → ' + target + '\n' + setup + ' · SHA256 ' + m.sha256);
  if (args.length) return;
  const rl = createInterface({input:process.stdin, output:process.stdout});
  try {
    const answer = await rl.question('请退出桌面、托盘和 Web。输入目标版号确认下载和安装，其他输入取消。 ');
    if (answer.trim() !== target) return console.log('已取消');
  } finally { rl.close(); }
  const bytes = await download(assetURL('v'+target, setup), m.size, true);
  checkPackage(bytes, m);
  metadata(envelope, key, target, Date.now());
  const tmp = mkdtempSync(join(root, '.download-'));
  const path = join(tmp, setup);
  let created = false;
  try {
    writeFileSync(path, bytes, {flag:'wx'});
    created = true;
    checkPackage(readFileSync(path), m);
    const result = spawnSync(path, ['--silent','--from',current,'--to',target], {cwd:tmp, stdio:'inherit'});
    requireThat(result.status === 0 && installed(root) === target, '未确认升级，请检查安装器输出');
    console.log('已实装 LiUp ' + target);
  } finally {
    if (created) unlinkSync(path);
    rmdirSync(tmp);
  }
}

if (import.meta.main === undefined) throw Error('需要 Node.js 24.2.0 或更高版本');
if (import.meta.main) main(process.argv.slice(2)).catch(e => {
  console.error('LiUp 自更新失败。' + e.message);
  process.exitCode = 1;
});
