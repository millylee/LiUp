import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {candidate,checkPackage,metadata,newer,redirect,readDownload} from './self-update.mjs';

const repository=readFileSync(new URL('./repository.txt',import.meta.url),'utf8');
test('aborted response, early EOF and excess data cannot contaminate a retry', async()=>{
  const partial = async function*(){yield Buffer.from('half');throw Error('aborted')};
  await assert.rejects(readDownload(partial(),10),/aborted/);
  await assert.rejects(readDownload([Buffer.from('half')],10),/下载中断/);
  const retry=Object.assign([Buffer.from('full')],{complete:true});
  await assert.rejects(readDownload(retry,3),/超限/);
  assert.equal((await readDownload(retry,4)).toString(),'full');
});
const asset='liup-windows-x64-setup.exe';
const target='1.10.0';
const bytes=Buffer.alloc(128);
bytes.write('MZ');
bytes.writeUInt32LE(64,60);
bytes.writeUInt32LE(0x4550,64);
bytes.writeUInt16LE(0x8664,68);
const sha256=createHash('sha256').update(bytes).digest('hex');
const m={schema:1,repository,version:target,platform:'windows-x64',asset,sha256,size:128,expires:5000};
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
function signed(fields) {
  const data=Buffer.from(JSON.stringify({...m,...fields}));
  return {payload:data.toString('base64'),signature:sign(null,data,privateKey).toString('base64')};
}

test('stable versions use numeric components and never downgrade',()=>{
  assert.equal(newer(target,'1.9.9'),true);
  for (const value of [target,'2.0.0']) assert.equal(newer('1.9.9',value),false);
  assert.equal(newer(target,target),false);
  for (const value of ['1.0.1-beta','v1.2.3','01.0.0','1.0.0+dev','../x',null]) assert.throws(()=>newer(value,target));
});

test('stable GitHub release must have unique assets with exact official URLs',()=>{
  const assets=[asset,'liup-windows-x64.json'].map(name=>({name,state:'uploaded',
    browser_download_url:'https://github.com/'+repository+'/releases/download/v'+target+'/'+name}));
  const release={draft:false,prerelease:false,tag_name:'v'+target,assets};
  assert.equal(candidate(release),target);
  for (const bad of [{draft:true},{prerelease:true},{assets:[...assets,...assets]},
    {assets:[]},{tag_name:'v1.0.0-rc'},{assets:[assets[0],{...assets[1],browser_download_url:'https://example.org'}]}])
    assert.throws(()=>candidate({...release,...bad}));
});

test('only release CDN paths and HTTPS pass redirect checks',()=>{
  const url='https://release-assets.githubusercontent.com/github-production-release-asset/123/ab-cd?sig=sample';
  assert.equal(redirect(url),url);
  for (const bad of [url.replace('https','http'),url.replace('.com/','.com.evil/'),url.replace('.com/','.com:8080/'),
    url.replace('https://','https://demo@'),url.replace('123/','../'),url+'#fragment']) assert.throws(()=>redirect(bad));
});

test('metadata is bound to key, asset, repository, version, platform and expiry',()=>{
  assert.deepEqual(metadata(signed(),publicKey,target,1),m);
  for (const bad of [{version:'9.9.9'},{size:-1},{asset:'../bad.exe'},{platform:'windows-arm64'},
    {repository:'example/app'},{expires:1},{sha256:'0'},{schema:2}])
    assert.throws(()=>metadata(signed(bad),publicKey,target,1));
  assert.throws(()=>metadata(signed(),null,target,1));
  assert.throws(()=>metadata(signed(),generateKeyPairSync('ed25519').publicKey,target,1));
  assert.throws(()=>metadata({...signed(),payload:signed({expires:2}).payload},publicKey,target,1));
});

test('payload length, digest and PE machine must match',()=>{
  checkPackage(bytes,m);
  assert.throws(()=>checkPackage(bytes.subarray(1),m));
  const bad=Buffer.from(bytes);
  bad.writeUInt16LE(0xaa64,68);
  assert.throws(()=>checkPackage(bad,m));
  assert.throws(()=>checkPackage(bad,{...m,sha256:createHash('sha256').update(bad).digest('hex')}));
});
