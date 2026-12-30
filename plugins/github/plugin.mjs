import path from 'node:path';
import {homedir} from 'node:os';
import {readFile, lstat} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {compareVersions} from '../native/versions.mjs';
import {download} from '../native/transport.mjs';
import {sha256, inspect, install} from './install.mjs';

const stable = value => typeof value === 'string' && /^(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})$/.test(value);
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const component = value => typeof value === 'string' && /^[A-Za-z0-9._ -]+$/.test(value) &&
  !/[. ]$/.test(value) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(value);
const platforms = {
  x64: /(?:^|[-_.])(?:x86_64|amd64|x64)(?=[-_.]|$)/i,
  arm64: /(?:^|[-_.])(?:aarch64|arm64)(?=[-_.]|$)/i,
  ia32: /(?:^|[-_.])(?:i[3-6]86|x86|ia32|win32)(?=[-_.]|$)/i,
};
const maxZip = 64 * 1024 * 1024;
const absent = '未安装';
const blocked = '目录未纳管、被修改或存在待恢复的更新';
const templates = (value, version) => value.replaceAll('{version}', version);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);

function makeRule(input, arch) {
  if (!plain(input)) return null;
  const {name, repo, root, asset, member, versionPrefix, bootstrap, pins = {}, tagPrefix = ''} = input;
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\x00-\x1f]/.test(name) ||
      typeof repo !== 'string' || !/^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d_.-]{1,100}$/i.test(repo) ||
      ['.', '..'].includes(repo.split('/')[1]) ||
      typeof root !== 'string' || !/^[a-z]:\\[^\\]+\\[^\\]+/i.test(root) ||
      root.length > 180 || root.split('\\').slice(1).some(part => !part || /[<>:"/|?*\x00-\x1f]/.test(part) ||
        /[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(part)) ||
      typeof asset !== 'string' || !component(templates(asset, '1.0.0')) || !/\.zip$/i.test(asset) ||
      typeof member !== 'string' || member.length > 200 || !member.split('/').every(part => component(templates(part, '1.0.0'))) ||
      !/\.exe$/i.test(member) || path.posix.basename(member).includes('{version}') ||
      typeof versionPrefix !== 'string' || !/^[a-z\d][a-z\d ._-]{0,59} $/i.test(versionPrefix) ||
      !['', 'v'].includes(tagPrefix) || (bootstrap !== undefined && !stable(bootstrap)) ||
      !plain(pins) || Object.entries(pins).some(([key, value]) => !stable(key) || !digest(value))) return null;
  const executable = path.posix.basename(member);
  const owner = sha256(JSON.stringify([repo.toLowerCase(), root.toLowerCase(), executable.toLowerCase(), arch]));
  const id = sha256(JSON.stringify([owner, name, asset, member, versionPrefix, bootstrap, tagPrefix, Object.entries(pins).sort()]));
  return {name, repo, root, asset, member, executable, owner, id, arch, versionPrefix, bootstrap, pins, tagPrefix};
}

async function rulesFor({arch, env}) {
  try {
    const config = env.LIUP_GITHUB_CONFIG || path.join(env.APPDATA || homedir(), 'liup', 'github-releases.json');
    const info = await lstat(config);
    if (!info.isFile() || info.size > 128 * 1024) throw new Error();
    const data = JSON.parse((await readFile(config, 'utf8')).replace(/^\uFEFF/, ''));
    if (!Array.isArray(data) || data.length > 32) throw new Error();
    const rules = data.map(input => makeRule(input, arch));
    if (rules.includes(null)) throw new Error();
    const roots = rules.map(rule => rule.root.toLowerCase());
    if (roots.some((root, i) => roots.some((other, j) => i !== j && (other === root || other.startsWith(root + '\\'))))) {
      return {rules:[], detail:'GitHub Releases 安装目录重复或嵌套'};
    }
    return {rules, detail:rules.length + ' 条 GitHub Releases 规则'};
  } catch (e) {
    return {rules:[], detail:e.code === 'ENOENT' ? '尚未配置 GitHub Releases' : 'GitHub Releases 配置无效或不可读'};
  }
}

function chooseAsset(rule, release, local) {
  const {tag_name:tag, assets} = release;
  const version = typeof tag === 'string' && tag.startsWith(rule.tagPrefix) ? tag.slice(rule.tagPrefix.length) : '';
  if (release.draft !== false || release.prerelease !== false || !stable(version) ||
      (local.installed === absent && rule.bootstrap && rule.bootstrap !== version) ||
      !Array.isArray(assets)) return {status:'unknown', detail:'无法确认稳定版和标签'};
  const cmp = local.installed === absent ? -1 : compareVersions(local.installed, version);
  if (cmp >= 0) return {status:cmp === 0 ? 'current' : 'not_reported', candidate:version};
  const hint = reason => ({status:'update_available', candidate:version, updateAction:{reason}});
  const name = templates(rule.asset, version);
  const matches = assets.filter(asset => typeof asset?.name === 'string' && asset.name.toLowerCase() === name.toLowerCase());
  const tokens = name.replace(/x86_64/ig, 'amd64');
  const windows = /(?:^|[-_.])(?:windows|win|win32|win64)(?=[-_.]|$)/i;
  const excluded = /(?:^|[-_.])(?:src|source|sources|setup|installer|install|linux|android|darwin|macos|osx|freebsd|msi)(?=[-_.]|$)/i;
  if (matches.length !== 1 || matches[0].name !== name || !windows.test(name) || excluded.test(name) ||
      !platforms[rule.arch].test(tokens) || Object.entries(platforms)
        .some(([arch, check]) => arch !== rule.arch && check.test(tokens))) {
    return hint('无法唯一匹配本机 Windows 架构的绿色 ZIP');
  }
  const asset = matches[0];
  const expected = 'https://github.com/' + rule.repo + '/releases/download/' + tag + '/' + name;
  const hash = Object.hasOwn(rule.pins, version) ? rule.pins[version] : undefined;
  if (asset.state !== 'uploaded' || asset.browser_download_url !== expected || !Number.isSafeInteger(asset.size) ||
      asset.size < 1 || asset.size > maxZip || !hash || asset.digest !== 'sha256:' + hash) {
    return hint('资产来源、大小或已固定的 SHA-256 缺少可信依据');
  }
  return {status:'update_available', candidate:version, updateAction:{mode:'exact'},
    detail:rule.repo + ' · ' + name, asset:{url:expected, size:asset.size, hash}};
}

function downloadHost(url) {
  return ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.host);
}

export default class GitHubProvider {
  constructor({platform = process.platform, arch = process.arch, env = process.env, fetchImpl = globalThis.fetch,
    inspectLocal = inspect, replace = install} = {}) {
    Object.assign(this, {platform, arch, env, fetchImpl, inspectLocal, replace});
  }

  async rules() {
    if (this.platform !== 'win32' || !Object.hasOwn(platforms, this.arch)) {
      return {rules:[], detail:'GitHub ZIP 仅支持 Windows x64、ARM64 和 x86'};
    }
    return rulesFor(this);
  }

  async getAvailability() {
    const {rules, detail} = await this.rules();
    return {available:rules.length > 0, detail};
  }

  async local(rule) {
    const state = await this.inspectLocal(rule);
    return {id:rule.id, name:rule.name, scope:rule.root, installed:state?.version ?? (state === null ? absent : '无法确认')};
  }

  async listInstalledSoftware() {
    const {rules} = await this.rules();
    return inGroups(rules, rule => this.local(rule));
  }

  async check(rule, item) {
    if (item.installed === '无法确认') return {status:'unknown', detail:blocked};
    const endpoint = item.installed === absent && rule.bootstrap ? 'tags/' + rule.tagPrefix + rule.bootstrap : 'latest';
    const url = 'https://api.github.com/repos/' + rule.repo + '/releases/' + endpoint;
    try {
      const body = await download(url, this.fetchImpl, 6500, {allowRedirect:() => false});
      return chooseAsset(rule, JSON.parse(body.toString('utf8')), item);
    } catch (e) {
      return {status:'unknown', detail:'无法读取 GitHub 发布信息。' + (e instanceof SyntaxError ? '' : e.message)};
    }
  }

  async checkForUpdates(items) {
    const {rules} = await this.rules();
    return inGroups(items, async item => {
      const rule = rules.find(rule => rule.id === item.id);
      if (!rule || !isDeepStrictEqual(item, await this.local(rule))) {
        return {id:item.id, status:'unknown', detail:'配置或安装已变化，请重新扫描'};
      }
      const {asset, ...finding} = await this.check(rule, item);
      return {id:item.id, ...finding};
    });
  }

  async updateSoftware({item, expectedCandidate, mode}) {
    const stale = {status:'stale', detail:'配置、安装或已确认的候选已变化，请重新扫描'};
    const rule = (await this.rules()).rules.find(rule => rule.id === item.id);
    if (mode !== 'exact' || !rule || !isDeepStrictEqual(item, await this.local(rule))) return stale;
    const candidate = await this.check(rule, item);
    if (candidate.candidate !== expectedCandidate || !candidate.asset) return stale;
    try {
      const {url, size, hash} = candidate.asset;
      const zip = await download(url, this.fetchImpl, 30_000, {limit:size, allowRedirect:downloadHost});
      if (zip.length !== size || sha256(zip) !== hash) return {status:'failed', detail:'下载大小或 SHA-256 校验失败'};
      if (!(await this.rules()).rules.some(other => isDeepStrictEqual(other, rule)) ||
          !isDeepStrictEqual(item, await this.local(rule))) return stale;
      return await this.replace(rule, item.installed, expectedCandidate, zip);
    } catch (e) {
      return {status:'failed', detail:'GitHub ZIP 更新失败。' + e.message};
    }
  }
}

async function inGroups(items, read) {
  const results = [];
  for (let start = 0; start < items.length; start += 4) {
    results.push(...await Promise.all(items.slice(start, start + 4).map(read)));
  }
  return results;
}
