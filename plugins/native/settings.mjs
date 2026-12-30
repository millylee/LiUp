import path from 'node:path';
import {readdir, readFile, stat} from 'node:fs/promises';

const builtinIds = ['codex', 'claude', 'antigravity'];
const builtinDirectory = new URL('./rules/', import.meta.url);
const validField = value => typeof value === 'string' && /^[\w-]+(?:\.[\w-]+)*$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const literal = value => typeof value === 'string' && !value.includes('\0');
const relativeFile = value => literal(value) && value.length > 0 && !path.win32.isAbsolute(value) &&
  !path.posix.isAbsolute(value) && !value.includes(':') && !value.split(/[\\/]/).some(part => part === '..' || part === '.');

export function absoluteDirectory(value) {
  if (!path.isAbsolute(value)) return false;
  return process.platform !== 'win32' || /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(value);
}

function validUrl(text) {
  if (!literal(text)) return false;
  try {
    const u = new URL(text);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch { return false; }
}

function validInstaller(value, platform) {
  if (platform === 'win32' && object(value?.env)) {
    const names = Object.keys(value.env);
    if (new Set(names.map(key => key.toUpperCase())).size !== names.length) return false;
  }
  return object(value) && validUrl(value.url) &&
    (platform === 'win32' ? value.runner === 'powershell' : ['sh','bash'].includes(value.runner)) &&
    (value.args === undefined || (Array.isArray(value.args) && value.args.every(literal))) &&
    (value.env === undefined || (object(value.env) && Object.entries(value.env).every(([key,v]) =>
      /^[A-Za-z_]\w*$/.test(key) && literal(v))));
}

function validRule(rule, builtin) {
  if (!object(rule) || rule.schema !== 1 || !/^[a-z][a-z0-9-]{0,63}$/.test(rule.id ?? '') ||
      typeof rule.id !== 'string' || !literal(rule.name) || !rule.name.trim() || !object(rule.platforms)) return false;
  const r = rule.release;
  if (!object(r) || !validUrl(r.url) || (r.field !== undefined && !validField(r.field)) ||
      (r.prefix !== undefined && !literal(r.prefix)) || (r.asset !== undefined && (!builtin || !r.field))) return false;
  const platforms = Object.entries(rule.platforms);
  return platforms.length > 0 && platforms.every(([os, spec]) => {
    if (!['win32','linux','darwin'].includes(os) || !object(spec) ||
        (spec.installer !== undefined && !validInstaller(spec.installer, os))) return false;
    if (builtin) return true;
    const fromFile = relativeFile(spec.versionFile);
    const fromCommand = Array.isArray(spec.versionArgs) && spec.versionArgs.length === 1 &&
      ['--version','-V'].includes(spec.versionArgs[0]) && Array.isArray(spec.markers) && spec.markers.length > 0;
    return literal(spec.root) && spec.root.length > 0 && relativeFile(spec.executable) &&
      (spec.markers === undefined || (Array.isArray(spec.markers) && spec.markers.every(relativeFile))) &&
      (spec.versionPrefix === undefined || literal(spec.versionPrefix)) &&
      (spec.versionField === undefined || (fromFile && validField(spec.versionField))) &&
      (fromFile ? spec.versionArgs === undefined : (spec.versionFile === undefined && fromCommand));
  });
}

export function userDirectory({env, home, platform}) {
  if (env.LIUP_NATIVE_RULES_DIR) return path.resolve(env.LIUP_NATIVE_RULES_DIR);
  const base = (platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME) || '';
  const config = absoluteDirectory(base) ? base : path.join(home, platform === 'win32' ? 'AppData/Roaming' : '.config');
  return path.join(config, 'liup', 'rules.d');
}

async function readRule(file, builtin) {
  if ((await stat(file)).size > 128 * 1024) throw new Error('规则文件过大');
  const rule = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!validRule(rule, builtin)) throw new Error('无效规则');
  return rule;
}

export async function loadRules(ctx) {
  const rules = new Map();
  const warnings = [];
  for (const id of builtinIds) {
    const rule = await readRule(new URL(id + '.json', builtinDirectory), true);
    if (rule.id !== id) throw new Error('内置规则 ID 不匹配');
    rules.set(id, rule);
  }
  const seen = new Set(builtinIds);
  const dir = userDirectory(ctx);
  let entries = [];
  try { entries = await readdir(dir, {withFileTypes:true}); }
  catch (e) { if (e.code !== 'ENOENT') warnings.push('无法读取用户规则目录'); }
  for (const file of entries.filter(e => e.isFile() && e.name.endsWith('.json')).sort((a,b) => a.name.localeCompare(b.name))) {
    try {
      const rule = await readRule(path.join(dir, file.name), false);
      if (seen.has(rule.id)) {
        if (!builtinIds.includes(rule.id)) rules.delete(rule.id);
        warnings.push(rule.id + ' 的规则 ID 冲突');
        continue;
      }
      seen.add(rule.id);
      rules.set(rule.id, rule);
    } catch { warnings.push(file.name + ' 规则无效'); }
  }
  return {rules:[...rules.values()].filter(r => r.platforms[ctx.platform]), warnings};
}
