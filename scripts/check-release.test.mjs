import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { inspect, archive } from './check-release.mjs';

test('reject fictional machine paths, private hosts, symbols and unaligned wide strings', () => {
  const samples = [
    ['Q:', 'Users','DemoAlias','work','sample.rs'].join('\\'),
    ['','home','sample-user','private'].join('/'),
    ['192','168','15','39'].join('.'),
    'https://build.' + 'internal/repo',
    'sample.' + 'pdb',
  ];
  for (const value of samples) {
    for (const bytes of [Buffer.from(value), Buffer.from(value,'utf16le')]) {
      for (const prefix of [Buffer.alloc(0),Buffer.of(255)]) {
        assert.throws(() => inspect(Buffer.concat([prefix,bytes])));
      }
    }
  }
  assert.doesNotThrow(() => inspect(Buffer.from('http://127.0.0.1:8765 https://example.org/download/')));
});

test('ZIP rejects unexpected trailing metadata and embedded machine strings', () => {
  // Minimal one-entry stored ZIP in the supported dialect.
  const zip = Buffer.alloc(30+1+16+46+1+22);
  zip.writeUInt32LE(0x04034b50);
  zip.writeUInt32LE(16,18);
  zip.writeUInt32LE(16,22);
  zip.writeUInt16LE(1,26);
  zip.write('a',30);
  zip.writeUInt32LE(0x02014b50,47);
  zip.writeUInt32LE(16,67);
  zip.writeUInt32LE(16,71);
  zip.writeUInt16LE(1,75);
  zip.write('a',93);
  zip.writeUInt32LE(0x06054b50,94);
  zip.writeUInt16LE(1,102);
  zip.writeUInt16LE(1,104);
  zip.writeUInt32LE(47,106);
  zip.writeUInt32LE(47,110);
  const crc = () => {
    const value = crc32(zip.subarray(31,47));
    zip.writeUInt32LE(value,14);
    zip.writeUInt32LE(value,63);
  };
  crc();
  assert.equal(archive(zip),1);
  assert.throws(() => archive(Buffer.concat([zip,Buffer.of(1)])));
  zip.write('demo.'+'pdb',31);
  assert.throws(() => archive(zip),/CRC mismatch/);
  crc();
  assert.throws(() => archive(zip),/debug data/);
});
