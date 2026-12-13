import test from 'node:test';
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readClade, verifyClade, proposeClade } from './index.ts';
import { hash } from './config.ts';

const ref = {tenant:'t',owner:'o',chat:'client',project:'project',ticket:10};
const grant = {
  workspace:'a'.repeat(32),pipe:'230-'+'c'.repeat(32),token:'b'.repeat(64),
  id:'bound-task',lease:'2',expires:Date.now()+600_000
};
const task = {
  ...ref,workspace:grant.workspace,run:grant.id,repo:'main',path:'src/auth.rs',
  grantEnv:'CAEIRO_CLADE_GRANT_TEST',mandateVersion:1, section:{id:'DES-1',rev:2,sid:2}
};
const cfg = {version:1, executable:process.execPath,
  executableSha256:createHash('sha256').update(readFileSync(process.execPath)).digest('hex'),
  bindings:[task]};
const signature = hash('section');
const inside = '仅供内部核验';
type RecordLike = Record<string,unknown>;

test('M5 • provider contract, scope, lease, disclosure and proposal safeguards', async t => {
  const tmp = mkdtempDisposableSync(join(import.meta.dirname,'.fixture-'));
  const path = join(tmp.path,'config.json');
  const old = process.env.CAEIRO_CLADE_CONFIG;
  const oldGrant = process.env[task.grantEnv];
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (old === undefined) delete process.env.CAEIRO_CLADE_CONFIG;
    else process.env.CAEIRO_CLADE_CONFIG = old;
    if (oldGrant === undefined) delete process.env[task.grantEnv];
    else process.env[task.grantEnv] = oldGrant;
    tmp.remove();
  });
  process.env.CAEIRO_CLADE_CONFIG = path;
  process.env[task.grantEnv] = JSON.stringify(grant);
  const save = (data:unknown = cfg) => writeFileSync(path,JSON.stringify(data));
  save();

  let calls = 0;
  let writes = 0;
  let captured = '';
  let changeDuringRead = false;
  let changePackDuringRead = false;
  let timeout = '';
  let invalid = false;
  let s:RecordLike = {};
  let p:RecordLike = {};
  let section:RecordLike = {};
  const launch = (exe:string, args:string[], opts:child.ExecFileOptions, done:Function) => {
    calls++;
    assert.equal(exe,process.execPath);
    assert.equal(opts.shell,false);
    assert.equal(opts.cwd,join(process.execPath,'..'));
    assert.deepEqual(Object.keys(opts.env!).sort(),['CLADE_AGENT_PIPE','CLADE_AGENT_TOKEN','SystemRoot']);
    assert.equal(opts.env!.CLADE_AGENT_TOKEN, grant.token);
    assert.equal(args.at(-1),'--json');
    assert.equal(args.some(a=>[inside,grant.token,ref.chat,ref.project].includes(a)),false);
    const [op,sub] = args;
    const kind = op === 'memory' ? sub : op;
    let data:RecordLike;
    const doc = {doc:{id:'DES-1',repo:'main'},current:true,digest:signature,rev:2};
    if (kind === 'status') {
      data = {id:grant.id,repo:'main',phase:'active',stale:false,step:'manual',generation:1,
        lease:2,receipt_valid:false,snapshot:hash('snapshot'),...s};
    } else if (kind === 'pack') {
      data = {repo:'main',path:task.path,run_id:grant.id,tool:'caeiro',overflow:false,
        count_method:'entries-json-utf8-bytes',estimated_tokens:234,budget:4000,
        entries:[{kind:'document',id:'DES-1',version:2,source:signature,required:true,text:inside}],
        conflicts:[],omitted:[],ready:true,access:String(calls),...p};
    } else if (kind === 'outline') {
      data = {...doc,sections:[{sid:2,bytes:Buffer.byteLength(inside)}]};
    } else if (kind === 'read') {
      data = {...doc,sid:2,markdown:inside,bytes:Buffer.byteLength(inside),...section};
      if (changeDuringRead) s = {generation:2};
      if (changePackDuringRead) p = {omitted:[{id:'other',reason:'stale'}]};
    } else if (kind === 'propose') {
      writes++;
      assert.ok(args.includes('--request-id') && args.includes('handoff'));
      data = {state:'candidate',id:args[2],version:1,
        request_id:args[args.indexOf('--request-id')+1],digest:hash('candidate')};
    } else assert.fail('unexpected CLI operation');
    queueMicrotask(() => {
      if (timeout === kind) done({killed:true,code:null},inside);
      else if (invalid) done(null,JSON.stringify({version:2,error:{message:inside}}));
      else done(null,JSON.stringify({version:1,warnings:[],error:null,data}));
    });
    return {stdin:{on(){},end(text:string){ captured = text; }}};
  };
  t.mock.method(child,'execFile',launch);
  syncBuiltinESMExports();

  await t.test('unknown, ambiguous or invalid binding never spawns CLI',async () => {
    for (const key of Object.keys(ref)) {
      await assert.rejects(readClade({...ref,[key]:'other'}),/CLADE_UNBOUND/);
    }
    save({...cfg,bindings:[task,task]});
    await assert.rejects(readClade(ref),/CLADE_UNBOUND/);
    for (const path of ['../src/auth.rs','C:/src','src/*','src/[a]','.git/index','--evil','src\\a']) {
      save({...cfg,bindings:[{...task,path}]});
      await assert.rejects(readClade(ref),/CLADE_BINDING/);
    }
    save({...cfg,executableSha256:hash('wrong')});
    await assert.rejects(readClade(ref),/CLADE_EXECUTABLE/);
    save();
    for (const invalid of [{expires:1},{workspace:'changed'},{id:'other'},{pipe:'wrong'},{token:''}]) {
      process.env[task.grantEnv] = JSON.stringify({...grant,...invalid});
      await assert.rejects(readClade(ref),/CLADE_GRANT/);
    }
    process.env[task.grantEnv] = JSON.stringify(grant);
    assert.equal(calls,0);
  });
  const result = await readClade(ref);
  const digest = result.digest;
  await t.test('stable audited reads, no document body or credentials', async () => {
    assert.equal(result.level,2);
    assert.equal(result.section?.contentSha256,hash(inside));
    assert.ok(!JSON.stringify(result).includes(inside));
    assert.ok(!JSON.stringify(result).includes(grant.token));
    assert.ok(await verifyClade(ref,digest));
    save({...cfg,bindings:[{...task,mandateVersion:2}]});
    assert.equal(await verifyClade(ref,digest),false);
    save();
  });
  await t.test('blocked package, stale bindings, changed document and malformed response fail closed', async () => {
    for (p of [{ready:false},{overflow:true},{conflicts:['rule']},{omitted:[{required:true}]},
      {path:'src/other.rs'},{entries:[]},{budget:5000}]) assert.equal(await verifyClade(ref,digest),false);
    p = {};
    for (s of [{id:'other'},{stale:true},{phase:'finished'},{lease:3},{snapshot:hash('change')}])
      assert.equal(await verifyClade(ref,digest),false);
    s = {};
    for (section of [{rev:3},{current:false},{sid:1},{digest:hash('other')},{bytes:10}])
      assert.equal(await verifyClade(ref,digest),false);
    section = {};
    changeDuringRead = true;
    await assert.rejects(readClade(ref),/CLADE_STALE/);
    changeDuringRead = false;
    s = {};
    changePackDuringRead = true;
    await assert.rejects(readClade(ref),/CLADE_STALE/);
    changePackDuringRead = false;
    p = {};
    invalid = true;
    await assert.rejects(readClade(ref),/^Error: CLADE_INVALID_RESPONSE$/);
    invalid = false;
    timeout = 'status';
    await assert.rejects(readClade(ref),/CLADE_TIMEOUT/);
    timeout = '';
  });
  await t.test('explicit owner approval, stdin only, guarded write on stale or incomplete evidence',async () => {
    const proposal = {requestId:'caeiro-propose-10',text:inside};
    const api = {ownerApproved:true} as const;
    await assert.rejects(proposeClade(ref,digest,proposal,api),/CLADE_APPROVAL_REQUIRED/);
    await assert.rejects(proposeClade(ref,digest,proposal),/CLADE_APPROVAL_REQUIRED/);
    const approval = {...proposal,digest,textSha256:hash(inside),expires:Date.now()+300000};
    save({...cfg,bindings:[{...task,approval}]});
    await assert.rejects(proposeClade(ref,digest,{...proposal,text:'bad'}),/CLADE_APPROVAL_REQUIRED/);
    await assert.rejects(proposeClade(ref,digest,{...proposal,requestId:'--file'}),/CLADE_INVALID_INPUT/);
    assert.equal(writes,0);
    const r = await proposeClade(ref,digest,proposal);
    assert.equal(r.requestId,proposal.requestId);
    assert.equal(captured,inside);
    save({...cfg,bindings:[{...task,allowOwnerApiProposal:true}]});
    await assert.rejects(proposeClade(ref,digest,proposal,api),/CLADE_STALE/);
    const second = await readClade(ref);
    await assert.rejects(proposeClade(ref,second.digest,{...proposal,requestId:'other'},api),/CLADE_APPROVAL_REQUIRED/);
    assert.equal(writes,1);
    timeout = 'propose';
    await assert.rejects(proposeClade(ref,second.digest,proposal,api),/CLADE_WRITE_UNKNOWN/);
    assert.equal(writes,2);
  });
});
