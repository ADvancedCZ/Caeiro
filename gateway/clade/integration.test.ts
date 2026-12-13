import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { readClade, verifyClade, proposeClade } from './index.ts';
import { hash } from './config.ts';

const exe = process.env.CAEIRO_TEST_CLADE_EXE;
test('M5 • real restricted Windows CLI and synthetic SQLite workspace', {
  skip: process.platform !== 'win32' || !exe,
  timeout: 180_000
}, async t => {
  assert.ok(exe && isAbsolute(exe));
  const { DatabaseSync } = await import('node:sqlite');
  const temp = mkdtempDisposableSync(join(import.meta.dirname,'.m5-'));
  let daemon: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon,'exit');
      daemon.kill();
      await exited;
    }
    temp.remove();
  });
  const repo = join(temp.path,'repo');
  const home = join(temp.path,'home');
  mkdirSync(join(repo,'src'),{recursive:true});
  writeFileSync(join(repo,'src','auth.rs'),'fn main() {}\n');
  const env: NodeJS.ProcessEnv = {
    SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, TEMP:temp.path, TMP:temp.path,
    HOME:temp.path, USERPROFILE:temp.path, APPDATA:temp.path, LOCALAPPDATA:temp.path,
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'NUL', CLADE_HOME:home
  };
  if (process.env.CAEIRO_TEST_JJ_EXE) env.CLADE_JJ = process.env.CAEIRO_TEST_JJ_EXE;
  const opts = {cwd:repo,env,windowsHide:true,timeout:30_000,encoding:'utf8' as const};
  const git = (...args:string[]) => execFileSync('git',[
    '-c','user.name=Synthetic','-c','user.email=fixture@local.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=', ...args
  ],opts);
  git('init','-q');
  git('add','src/auth.rs');
  git('commit','-q','-m','fixture');

  function owner(args: string[], input='') {
    const raw = execFileSync(exe!,[...args,'--json'], {...opts,input});
    const { data, error } = JSON.parse(raw);
    assert.equal(error,null);
    return data;
  }
  const workspace = owner(['init','--backend','sqlite','--root', repo]).id;
  owner(['new','design'],'# Synthetic\n## Scope\nInternal only\n');
  // Isolated fixture, consistent with Clade/tests/m3_work.py. No real approvals.
  const file = join(home,'state.sqlite3');
  const db = new DatabaseSync(file);
  try {
    db.exec("INSERT INTO approval SELECT doc,rev,digest,'fixture' FROM revision; UPDATE document SET approved=head, phase='approved'");
  } finally {
    db.close();
  }

  owner(['run','demo','--from','DES-1','--for-path','src/auth.rs']);
  daemon = spawn(exe,['daemon'],{cwd:repo,env,windowsHide:true,stdio:['ignore','pipe','ignore']});
  const rl = createInterface({input:daemon.stdout!});
  const line = await once(rl,'line',{signal:AbortSignal.timeout(20000)});
  const origin = JSON.parse(line[0]).data;
  assert.equal(origin.workspace,workspace);
  const grantFile = join(temp.path,'grant.json');
  function grant() {
    const token = owner(['grant-agent','demo','--ttl','600']);
    writeFileSync(grantFile,JSON.stringify({...token,workspace,pipe:origin.pipe}));
    return Number(token.lease);
  }
  const initialLease = grant();
  const testGrant = JSON.parse(readFileSync(grantFile,'utf8'));
  try {
    execFileSync(exe,['status','demo','--json'],{
      ...opts,env:{ SystemRoot:process.env.SystemRoot,CLADE_AGENT_PIPE:testGrant.pipe,CLADE_AGENT_TOKEN:testGrant.token }
    });
  } catch (e) {
    const detail = JSON.parse((e as { stdout:string }).stdout);
    throw Error('Fixture startup failed: '+detail.error.message);
  }
  const ref = {tenant:'t',owner:'o',chat:'chat',project:'pr',ticket:4};
  const task = {...ref,run:'demo',repo:'main',path:'src/auth.rs',mandateVersion:1,
    workspace,grantFile, section:{id:'DES-1',rev:1,sid:2}, allowOwnerApiProposal:true};
  const cfg = {version:1,executable:exe,
    executableSha256:createHash('sha256').update(readFileSync(exe)).digest('hex'),bindings:[task]};
  const path = join(temp.path,'config.json');
  const previous = process.env.CAEIRO_CLADE_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.CAEIRO_CLADE_CONFIG;
    else process.env.CAEIRO_CLADE_CONFIG = previous;
  });
  process.env.CAEIRO_CLADE_CONFIG = path;
  const save = (data:unknown) => writeFileSync(path,JSON.stringify(data));
  save(cfg);
  const result = await readClade(ref);
  assert.equal(result.level,2);
  assert.equal(result.lease,initialLease);
  assert.equal(result.section?.sid,2);
  assert.doesNotMatch(JSON.stringify(result),/Internal only|owner.key|auth\.rs/);
  assert.ok(await verifyClade(ref,result.digest), 'audit id must not alter digest');
  assert.equal(await verifyClade({...ref,chat:'other'},result.digest),false);
  save({...cfg,bindings:[{...task,path:'src/other.rs'}]});
  assert.equal(await verifyClade(ref,result.digest),false);
  save({...cfg,bindings:[{...task,run:'other'}]});
  assert.equal(await verifyClade(ref,result.digest),false);
  save(cfg);
  const proposal = {requestId:'caeiro-propose-4',text:'Synthetic handoff'};
  await assert.rejects(proposeClade(ref,result.digest,proposal),/CLADE_APPROVAL_REQUIRED/);
  const received = await proposeClade(ref,result.digest,proposal,{ownerApproved:true});
  assert.deepEqual(await proposeClade(ref,result.digest,proposal,{ownerApproved:true}),received);
  await assert.rejects(proposeClade(ref,result.digest,{...proposal,text:'changed'},{ownerApproved:true}),/CLADE_REQUEST_CONFLICT/);
  const standalone = {requestId:'owner-4',text:'Another approved handoff'};
  const approval = {digest:result.digest,requestId:standalone.requestId,
    textSha256:hash(standalone.text),expires:Date.now()+60000};
  save({...cfg,bindings:[{...task,approval}]});
  await assert.rejects(proposeClade(ref,result.digest,{...standalone,text:'modified'}),/CLADE_APPROVAL_REQUIRED/);
  await proposeClade(ref,result.digest,standalone);
  const check = new DatabaseSync(file,{readOnly:true});
  try {
    const counts = check.prepare("SELECT count(*) AS n FROM memory_item WHERE state='candidate'").get();
    assert.equal(counts?.n,2);
  } finally { check.close(); }

  owner(['memory','confirm',received.candidateId,'--base-rev','1']);
  assert.equal(await verifyClade(ref,result.digest),false, 'memory update retires old result');
  const current = await readClade(ref);
  assert.equal(current.snapshot, result.snapshot);
  assert.doesNotMatch(JSON.stringify(current),/Synthetic handoff/);
  grant();
  assert.equal(await verifyClade(ref,current.digest),false, 'old lease');
  const renewed = await readClade(ref);
  owner(['revoke-agent','demo']);
  assert.equal(await verifyClade(ref,renewed.digest),false, 'revoked');
  grant();
  const beforeEdit = await readClade(ref);
  writeFileSync(join(repo,'src','auth.rs'),'fn main() { println!("fixture"); }\n');
  assert.equal(await verifyClade(ref,beforeEdit.digest),false,'working tree changed');
});
