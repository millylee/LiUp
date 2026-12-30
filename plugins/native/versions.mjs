const semver = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parts(version) {
  if (typeof version !== 'string' || version.length > 200) return null;
  const match = semver.exec(version);
  if (!match) return null;
  const pre = match[4]?.split('.');
  if (pre?.some(id => /^0[0-9]+$/.test(id))) return null;
  return {core:match.slice(1, 4), pre};
}

function comparePart(a, b) {
  if (a === b) return 0;
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA && numericB) return BigInt(a) < BigInt(b) ? -1 : 1;
  if (numericA !== numericB) return numericA ? -1 : 1;
  return a < b ? -1 : 1;
}

export function validVersion(version) { return !!parts(version); }

export function compareVersions(left, right) {
  const a = parts(left);
  const b = parts(right);
  if (!a || !b) throw new Error('需要语义版本号');
  for (let i = 0; i < 3; i++) {
    const cmp = comparePart(a.core[i], b.core[i]);
    if (cmp) return cmp;
  }
  if (!a.pre || !b.pre) return Number(!a.pre) - Number(!b.pre);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const cmp = comparePart(a.pre[i], b.pre[i]);
    if (cmp) return cmp;
  }
  return Math.sign(a.pre.length - b.pre.length);
}

export function extractVersion(text, {field, prefix}, asset) {
  let version = text.trim();
  if (field || asset) {
    const data = JSON.parse(version);
    if (asset && !data.assets?.some(entry => entry.name === asset)) throw new Error('渠道缺少本平台安装包');
    let value = data;
    for (const key of field.split('.')) {
      if (!value || !Object.hasOwn(value, key)) throw new Error('版本字段缺失');
      value = value[key];
    }
    version = typeof value === 'string' ? value.trim() : '';
  }
  if (prefix) {
    if (!version.startsWith(prefix)) throw new Error('版本前缀不匹配');
    version = version.slice(prefix.length);
  }
  if (!validVersion(version)) throw new Error('无法识别版本号');
  return version;
}
