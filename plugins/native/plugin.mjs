import {homedir} from 'node:os';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {detectCodex} from './codex.mjs';
import {detectClaude} from './claude.mjs';
import {detectAntigravity, latestAntigravity} from './antigravity.mjs';
import {detectConfigured} from './configured.mjs';
import {loadRules} from './settings.mjs';
import {compareVersions, extractVersion, validVersion} from './versions.mjs';
import {fetchMetadata, runInstaller} from './transport.mjs';

const detectors = new Map([['codex', detectCodex], ['claude', detectClaude], ['antigravity', detectAntigravity]]);

async function detect(ctx, rule) {
  const fn = detectors.get(rule.id) ?? detectConfigured;
  try {
    const record = await fn(ctx, rule.platforms[ctx.platform]);
    if (!record || !validVersion(record.installed)) return null;
    const {scope, installed} = record;
    const key = ctx.platform === 'win32' ? scope.toLowerCase() : scope;
    const identity = [rule.id, key];
    if (!detectors.has(rule.id)) {
      // Bind a pending selection to the recipe and resolved destination the user scanned.
      const recipe = [rule.platforms[ctx.platform], rule.release, record.installerEnv, record.installerArgs];
      identity.push(createHash('sha256').update(JSON.stringify(recipe)).digest('hex'));
    }
    const item = {id:JSON.stringify(identity), name:rule.name, scope, installed};
    return {record, item};
  } catch {
    // A missing file or unreadable installation cannot establish ownership.
    return null;
  }
}

function findRule(rules, item) {
  try { return rules.find(r => r.id === JSON.parse(item.id)[0]); }
  catch { return undefined; }
}

async function check(ctx, rule, local, fetchText) {
  const {item, record} = local;
  let candidate;
  try {
    if (rule.id === 'antigravity') {
      candidate = await latestAntigravity({...ctx, rule, record, fetchMetadata:fetchText});
    } else {
      const {release} = rule;
      let url = release.url;
      if (url.includes('{channel}')) {
        if (!record.channel) return {id:item.id, status:'unknown', detail:record.blocked || '无法确认更新渠道'};
        url = url.replace('{channel}', encodeURIComponent(record.channel));
      }
      const asset = release.asset?.replace('{target}', record.target);
      candidate = extractVersion(await fetchText(url), release, asset);
    }
    const cmp = compareVersions(item.installed, candidate);
    if (cmp === 0) return {id:item.id, status:'current', candidate};
    if (cmp > 0) return {id:item.id, status:'not_reported', candidate, detail:'本地版本高于该渠道版本'};
  } catch { return {id:item.id, status:'unknown', detail:'无法从发布渠道确认本平台的版本'}; }
  const blocked = record.blocked || (!rule.platforms[ctx.platform].installer && '规则仅跟踪版本');
  const updateAction = blocked ? {reason:blocked} : {mode:'latest'};
  return {id:item.id, status:'update_available', candidate, updateAction};
}

// Avoid spawning every user-configured version command or starting every network request at once.
async function mapLimited(items, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({length:Math.min(6, items.length)}, worker));
  return results;
}

/** @implements {import('../../sdk/node/provider.js').SoftwareProvider} */
export default class NativeProvider {
  #ctx;
  #fetch;
  #install;

  constructor({platform = process.platform, arch = process.arch, env = process.env, home = homedir(),
    fetchText = fetchMetadata, install = runInstaller} = {}) {
    this.#ctx = {platform, arch, env, home};
    this.#fetch = fetchText;
    this.#install = install;
  }

  async getAvailability() {
    const {rules, warnings} = await loadRules(this.#ctx);
    const detail = [rules.length + ' 条独立安装规则', ...warnings.slice(0, 5)].join('；');
    return {available:rules.length > 0, detail};
  }

  async listInstalledSoftware() {
    const {rules} = await loadRules(this.#ctx);
    const locals = await mapLimited(rules, r => detect(this.#ctx, r));
    return locals.filter(Boolean).map(entry => entry.item);
  }

  async checkForUpdates(items) {
    const {rules} = await loadRules(this.#ctx);
    return mapLimited(items, async item => {
      const rule = findRule(rules, item);
      const local = rule && await detect(this.#ctx, rule);
      if (!local || !sameItem(local.item, item)) {
        return {id:item.id, status:'unknown', detail:'本地安装或规则已变化，请重新扫描'};
      }
      return check(this.#ctx, rule, local, this.#fetch);
    });
  }

  async updateSoftware({item, expectedCandidate, mode}) {
    const stale = {status:'stale', detail:'安装、更新规则或候选版本已变化，请重新扫描'};
    if (mode !== 'latest' || !validVersion(expectedCandidate)) return stale;
    const {rules} = await loadRules(this.#ctx);
    const rule = findRule(rules, item);
    const local = rule && await detect(this.#ctx, rule);
    if (!local || local.item.id !== item.id || local.item.scope !== item.scope || local.item.name !== item.name) return stale;
    if (local.item.installed === expectedCandidate) return {status:'already_current'};
    if (local.item.installed !== item.installed) return stale;
    const result = await check(this.#ctx, rule, local, this.#fetch);
    if (result.updateAction?.mode !== 'latest' || result.candidate !== expectedCandidate) return stale;
    const reloaded = findRule((await loadRules(this.#ctx)).rules, item);
    if (!reloaded || !isDeepStrictEqual(rule, reloaded)) return stale;
    const fresh = await detect(this.#ctx, reloaded);
    if (!isDeepStrictEqual(local, fresh)) return stale;
    const installer = rule.platforms[this.#ctx.platform].installer;
    return this.#install({url:installer.url, runner:installer.runner, args:fresh.record.installerArgs ?? [],
      env:installerEnvironment(this.#ctx, fresh.record.installerEnv)});
  }
}

function sameItem(local, item) {
  return local.id === item.id && local.scope === item.scope && local.name === item.name && local.installed === item.installed;
}

function installerEnvironment({env, platform}, overrides = {}) {
  if (platform !== 'win32') return {...env, ...overrides};
  const replaced = new Set(Object.keys(overrides).map(key => key.toUpperCase()));
  const inherited = Object.entries(env).filter(([key]) => !replaced.has(key.toUpperCase()));
  return {...Object.fromEntries(inherited), ...overrides};
}
