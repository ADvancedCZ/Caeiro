import { mkdir, writeFile } from 'node:fs/promises';
import { createPackage } from './manifest.mjs';

const sample = process.argv.slice(2).includes('--sample');
const options = sample ? {
  origin:'https://caeiro.example.com', clientId:'11111111-2222-4333-8444-555555555555'
} : {
  origin:process.env.CAEIRO_PUBLIC_ORIGIN,
  clientId:process.env.CAEIRO_CLIENT_ID,
  appId:process.env.CAEIRO_TEAMS_APP_ID,
  version:process.env.CAEIRO_TAB_VERSION
};
const {files, archive} = createPackage(options);
const target = sample ? 'package/sample' : 'package/tenant';
await mkdir(target, {recursive:true});
for (const [name,data] of Object.entries(files)) await writeFile(target+'/'+name,data);
await writeFile(target+'/Caeiro.zip',archive);
console.log(target+'/Caeiro.zip'+(sample ? ' (example.com preview only)' : ''));
