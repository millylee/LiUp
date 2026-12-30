import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {archive, inspect} from './check-release.mjs';

const [stub, bundle, output] = process.argv.slice(2);
const zip = readFileSync(bundle);
const size = Buffer.alloc(8);
size.writeBigUInt64LE(BigInt(zip.length));
const body = Buffer.concat([readFileSync(stub),zip,size]);
const checksum = bytes => createHash('sha256').update(bytes).digest();
writeFileSync(output, Buffer.concat([body,checksum(body)]), {flag:'wx'});
const actual = readFileSync(output);
const start = actual.length - 40 - Number(actual.readBigUInt64LE(actual.length-40));
if (!checksum(actual.subarray(0,-32)).equals(actual.subarray(-32)) ||
    !zip.equals(actual.subarray(start,-40))) throw Error('Setup overlay mismatch');
inspect(actual.subarray(0,start));
inspect(actual.subarray(-40));
console.log('Setup verified, %d portable files', archive(actual.subarray(start,-40)));
