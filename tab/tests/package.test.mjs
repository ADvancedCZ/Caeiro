import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { inflateSync } from 'node:zlib';
import { createPackage } from '../scripts/manifest.mjs';

const config = {origin:'https://private.example.com', clientId:'11111111-2222-4333-8444-555555555555'};
test('personal app package is self-contained and SSO targets exactly the deployed API',()=>{
  const files=unzipSync(createPackage(config).archive);
  assert.deepEqual(Object.keys(files).sort(),['color.png','manifest.json','outline.png']);
  const manifest=JSON.parse(Buffer.from(files['manifest.json']).toString());
  assert.deepEqual(manifest.validDomains,['private.example.com']);
  assert.equal(manifest.webApplicationInfo.resource,'api://private.example.com/'+config.clientId);
  assert.equal(manifest.staticTabs.length,1);
  assert.deepEqual(manifest.staticTabs[0].scopes,['personal']);
  assert.equal(manifest.staticTabs[0].contentUrl,config.origin+'/?teams=1');
  assert.equal(manifest.bots,undefined);
  assert.equal(manifest.authorization,undefined);
  for (const [name,size] of [['outline.png',32],['color.png',192]]) {
    const png=Buffer.from(files[name]);
    assert.equal(png.readUInt32BE(16),size);
    assert.equal(png.readUInt32BE(20),size);
    assert.equal(png.readUInt8(25),6);
    const raw=inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
    assert.equal(raw.length,(size*4+1)*size);
    assert.equal(raw[4],size===32?0:255);
  }
});
test('invalid domains and IDs never silently select demo values',()=>{
  for(const origin of ['http://private.example.com','https://user:s@private.example.com',
    'https://private.example.com/other','https://private.example.com/?token=1','https://127.0.0.1','https://localhost'])
    assert.throws(()=>createPackage({...config,origin}));
  assert.throws(()=>createPackage({...config,clientId:undefined}));
  assert.throws(()=>createPackage({...config,version:'x'}));
});
