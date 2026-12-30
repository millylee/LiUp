import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile, realpath, stat} from 'node:fs/promises';
import {extractVersion} from './versions.mjs';
import {absoluteDirectory} from './settings.mjs';

const run = promisify(execFile);

function expand(value, {env, home}, root) {
  const text = value.replace(/\$\{([A-Za-z_]\w*)\}/g, (_, key) => {
    const v = key === 'HOME' ? home : env[key];
    if (!v) throw new Error('路径环境变量未设置');
    return v;
  });
  if (root) return text.replaceAll('{root}', () => root);
  return /^~[\\/]/.test(text) ? path.join(home, text.slice(2)) : text;
}

async function ownedFile(root, relative) {
  const file = await realpath(path.join(root, relative));
  const toFile = path.relative(root, file);
  if (!toFile || toFile === '..' || toFile.startsWith('..' + path.sep) || path.isAbsolute(toFile)) return null;
  const info = await stat(file);
  return info.isFile() ? {file, info} : null;
}

export async function detectConfigured(ctx, spec) {
  const configured = expand(spec.root, ctx);
  if (!absoluteDirectory(configured)) return null;
  const root = await realpath(configured);
  const binary = await ownedFile(root, spec.executable);
  if (!binary) return null;
  for (const marker of spec.markers ?? []) {
    if (!await ownedFile(root, marker)) return null;
  }
  let text;
  if (spec.versionFile) {
    const source = await ownedFile(root, spec.versionFile);
    if (!source || source.info.size > 128 * 1024) return null;
    text = (await readFile(source.file, 'utf8')).replace(/^\uFEFF/, '');
  } else {
    const result = await run(binary.file, spec.versionArgs, {cwd:root, env:ctx.env, timeout:4000,
      maxBuffer:16 * 1024, windowsHide:true, shell:false});
    text = result.stdout.trim() || result.stderr;
  }
  const installed = extractVersion(text, {field:spec.versionField, prefix:spec.versionPrefix});
  const record = {scope:root, installed};
  if (spec.installer) {
    try {
      record.installerEnv = Object.fromEntries(Object.entries(spec.installer.env ?? {})
        .map(([k,v]) => [k, expand(v, ctx, root)]));
      record.installerArgs = (spec.installer.args ?? []).map(v => expand(v, ctx, root));
    } catch { record.blocked = '安装目标所需的环境变量未设置'; }
  }
  return record;
}
