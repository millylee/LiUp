// Inspect the small, single-disk, metadata-free ZIP format produced by this project.
// Refuse unexpected metadata instead of silently ignoring names, comments or extras.
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';

const rules = [
  ['local path', /(?:(?<![a-z0-9])[a-z]:[\\/]+(?!(?:windows|programdata|program files)(?:[\\/'"]|$))[\w.\u4e00-\u9fff-]{2,}[\\/]|\/(?:users|home|private\/var|mnt\/[a-z]|root)\/[\w.-]+\/|(?<![\w\\])\\\\[\w.-]+\\[\w.-]+\\)/i],
  ['private address', /(?:^|[^\w.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.])|https?:\/\/[\w.-]+\.(?:internal|corp|local)(?=[:/\s]|$)/i],
  ['debug data', /[\w.-]+\.pdb\b|sourceMappingURL\s*=|(?:^|\n)\s*debugger\s*;/i],
  ['credentials', /-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----|(?:ghp_|github_pat_|sk-proj-)[\w-]{20,}/],
];
const markers = [process.cwd(), process.env.USERPROFILE, process.env.CARGO_HOME,
  process.env.COMPUTERNAME, process.env.USERNAME, ...(process.env.LIUP_PRIVATE_MARKERS || '').split('|')]
  .filter(v => v && v.length >= 4).map(v => v.replaceAll('\\','/').toLowerCase());
const repo = readFileSync(new URL('../windows/repository.txt',import.meta.url),'utf8');
if (createHash('sha256').update(repo).digest('hex') !== '2bf80f732127086cecb05fbf27e819e9e986d63da7ff00aed41517dcb0087409')
  throw Error('Unexpected public repository');
const repoPattern = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stableTag = 'v(?:0|[1-9]\\d{0,8})(?:\\.(?:0|[1-9]\\d{0,8})){2}';
const pinnedRef = '(?:' + stableTag + '|[a-f0-9]{40})';
const publicURLs = new RegExp(
  'https://(?:raw\\.githubusercontent\\.com/' + repoPattern + '/' + pinnedRef + '/install\\.ps1(?=[\'"\\s)]|$)' +
  '|api\\.github\\.com/repos/' + repoPattern + '/releases/tags/' + stableTag + '(?=[\'"\\s)]|$)' +
  '|github\\.com/' + repoPattern + '/releases/download/' + stableTag + '/)', 'g');

export function inspect(bytes) {
  for (const text of [bytes.toString(), new TextDecoder('utf-16le').decode(bytes), new TextDecoder('utf-16le').decode(bytes.subarray(1))]) {
    // Mask only the pinned owner in these exact public URLs. Continue scanning
    // the entire surrounding file, including URL suffixes and local paths.
    const normalized = text.replace(publicURLs, url => url.replace(repo,'<repo>'))
      .replaceAll('\\','/').toLowerCase();
    if (markers.some(m => normalized.includes(m))) {
      // Only the complete original LICENSE and the exact pinned public GitHub
      // owner/repository identifier may match the author's user name.
      if (!['d067f3c1d1d3214fdff697b521f7b311d57d241b75b404118ccb6f8597fcf4f1',
        '2bf80f732127086cecb05fbf27e819e9e986d63da7ff00aed41517dcb0087409']
        .includes(createHash('sha256').update(bytes).digest('hex'))) {
        throw Error('build environment marker');
      }
    }
    for (const [label, pattern] of rules) {
      const found = pattern.exec(text);
      if (found) throw Error(label + ' at character ' + found.index);
    }
  }
}

function checkName(name) {
  if (!name || name.startsWith('/') || name.includes('\\') || name.includes(':') ||
      name.split('/').some(s => !s || s === '..' || s === '.') ||
      /\.(?:pdb|log|map|dmp|ilk|env|pem|key|zip)$/i.test(name)) throw Error('unsafe file name');
  inspect(Buffer.from(name));
}

export function archive(zip, onEntry = () => {}) {
  const word = offset => zip.readUInt16LE(offset);
  const dword = offset => zip.readUInt32LE(offset);
  const end = zip.length - 22;
  const count = word(end+10);
  if (dword(end) !== 0x06054b50 || word(end+20) || !count || dword(end+4) || word(end+8)!==count) {
    throw Error('unexpected ZIP metadata');
  }
  let offset = dword(end+16), local = 0, expanded = 0;
  if (offset + dword(end+12) !== end) throw Error('ZIP directory mismatch');
  const seen = new Set();
  for (let i=0; i<count; i++) {
    const n = word(offset+28), size = dword(offset+20), method = word(offset+10);
    const length = dword(offset+24), crc = dword(offset+16);
    const raw = zip.subarray(offset+46,offset+46+n);
    const name = new TextDecoder('utf8',{fatal:true}).decode(raw);
    checkName(name);
    if (dword(offset)!==0x02014b50 || dword(offset+42)!==local || dword(local)!==0x04034b50 ||
        word(offset+30) || word(offset+32) || word(local+28) || word(local+26)!==n ||
        !raw.equals(zip.subarray(local+30,local+30+n)) || seen.has(name.toLowerCase()) ||
        ![0,8].includes(method) || word(local+8)!==method || dword(local+18)!==size ||
        dword(local+14)!==crc || dword(local+22)!==length) {
      throw Error('unexpected entry metadata');
    }
    expanded += length;
    if (length > 128 * 1024 * 1024 || expanded > 256 * 1024 * 1024) throw Error('ZIP size limit exceeded');
    seen.add(name.toLowerCase());
    local += 30+n;
    const compressed = zip.subarray(local,local+size);
    const bytes = method ? inflateRawSync(compressed, { maxOutputLength: Math.max(1, length) }) : compressed;
    if (bytes.length!==length || crc32(bytes)!==crc) throw Error('ZIP size or CRC mismatch');
    try { inspect(bytes); } catch (e) { throw Error('entry #' + (i+1) + ' ' + e.message); }
    onEntry(name, bytes);
    local += size;
    offset += 46+n;
  }
  if (offset!==end || local!==dword(end+16)) throw Error('unexpected ZIP data');
  return count;
}

function tree(root, dir=root) {
  let count = 0;
  for (const name of readdirSync(dir)) {
    if (dir===root && ['.git','target'].includes(name)) continue;
    const path = join(dir,name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) { count += tree(root,path); continue; }
    if (!stat.isFile()) throw Error('unexpected file type');
    checkName(relative(root,path).replaceAll('\\','/'));
    try { inspect(readFileSync(path)); } catch(e) { throw Error(name + ' ' + e.message); }
    count++;
  }
  return count;
}

if (import.meta.main === undefined) throw Error('Use Node 24.16 or later');
if (import.meta.main) {
  if (!process.argv[2]) throw Error('Pass a source directory or a ZIP');
  for (const path of process.argv.slice(2)) {
    const count = lstatSync(path).isDirectory() ? tree(path) : archive(readFileSync(path));
    console.log('Release check passed for %d files', count);
  }
}
