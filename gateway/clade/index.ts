import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { binding, check, CladeError, HASH, hash, NAME, natural, object } from './config.ts';
import type { Binding, CladeRef, ObjectMap, Proposal } from './config.ts';

export type { CladeRef, Proposal } from './config.ts';
export { CladeError } from './config.ts';

export interface CladeResult {
  digest: string;
  run: string;
  level: 2;
  summary: string;
  generation: number;
  lease: number;
  snapshot: string;
  section?: {id: string; rev: number; sid: number; digest: string; contentSha256: string};
}

const errors: Record<string,string> = {
  FORBIDDEN: 'CLADE_DENIED',
  GATE_REQUIRED: 'CLADE_GATE',
  STALE: 'CLADE_STALE',
  EVIDENCE_INVALID: 'CLADE_STALE',
  REV_CONFLICT: 'CLADE_REQUEST_CONFLICT',
  BUDGET: 'CLADE_BUDGET',
  NOT_FOUND: 'CLADE_NOT_FOUND',
  VALIDATION: 'CLADE_INVALID_INPUT'
};

// No inherited CLADE_HOME, owner credentials, Graph tokens, PATH or proxy settings.
// The CLI performs the Windows named-pipe server PID check.
async function request(b: Binding, args: string[], input?: string): Promise<ObjectMap> {
  check(Date.now() < b.expires, 'CLADE_GRANT');
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    CLADE_AGENT_PIPE: b.pipe,
    CLADE_AGENT_TOKEN: b.token
  };
  const uncertain = input !== undefined ? 'CLADE_WRITE_UNKNOWN' : 'CLADE_INVALID_RESPONSE';
  return new Promise((resolve,reject) => {
    try {
      const proc = execFile(b.executable, [...args, '--json'], {
        env, cwd: dirname(b.executable), shell: false, windowsHide: true,
        timeout: Math.min(b.timeoutMs, Math.max(1,b.expires - Date.now())),
        encoding: 'utf8', maxBuffer: 512 * 1024
      }, (err, stdout) => {
        try {
          if (err?.killed) throw new CladeError(input === undefined ? 'CLADE_TIMEOUT' : uncertain);
          if (err && typeof err.code !== 'number') throw new CladeError(
            input === undefined ? 'CLADE_UNAVAILABLE' : uncertain
          );
          const result = JSON.parse(stdout);
          check(object(result) && result.version === 1, uncertain);
          if (err || result.error !== null) {
            const code = object(result.error) && result.error.code;
            throw new CladeError(typeof code === 'string' && Object.hasOwn(errors,code)
              ? errors[code] : uncertain);
          }
          check(Array.isArray(result.warnings) && result.warnings.length === 0 && object(result.data), uncertain);
          check(Date.now() < b.expires, input === undefined ? 'CLADE_GRANT' : uncertain);
          resolve(result.data);
        } catch (error) {
          reject(error instanceof CladeError ? error : new CladeError(uncertain));
        }
      });
      proc.stdin?.on('error', () => reject(new CladeError(uncertain)));
      proc.stdin?.end(input ?? '', 'utf8');
    } catch {
      reject(new CladeError('CLADE_UNAVAILABLE'));
    }
  });
}

async function status(b: Binding) {
  const s = await request(b,['status',b.run]);
  check(s.id === b.run && s.repo === b.repo && s.lease === b.lease, 'CLADE_BINDING');
  check(s.stale === false && s.phase === 'active', 'CLADE_STALE');
  check(natural(s.generation) && typeof s.snapshot === 'string' && HASH.test(s.snapshot)
    && typeof s.receipt_valid === 'boolean' && typeof s.step === 'string');
  return {generation:s.generation, snapshot:s.snapshot, receiptValid:s.receipt_valid, step:s.step};
}

const scope = (b: Binding) => ['--repo',b.repo,'--run-id',b.run,'--for-path',b.path];

async function pack(b: Binding) {
  const p = await request(b,['memory','pack',...scope(b),'--tool','caeiro','--budget','4000']);
  check(p.repo === b.repo && p.run_id === b.run && p.path === b.path && p.tool === 'caeiro', 'CLADE_BINDING');
  check(Array.isArray(p.conflicts) && p.conflicts.length === 0 && p.ready === true
    && p.overflow === false, 'CLADE_PACK_BLOCKED');
  check(Array.isArray(p.entries) && Array.isArray(p.omitted) && p.budget === 4000
    && natural(p.estimated_tokens) && p.estimated_tokens <= p.budget
    && p.count_method === 'entries-json-utf8-bytes');
  check(p.entries.every(e => object(e) && typeof e.id === 'string' && natural(e.version)
      && typeof e.kind === 'string' && typeof e.required === 'boolean')
    && p.omitted.every(e => object(e) && e.required !== true && typeof e.reason === 'string'));
  // 'access' is a fresh audit event on each request and cannot be part of the basis.
  return {entries:p.entries as ObjectMap[], omitted:p.omitted};
}

async function section(b: Binding, entries: ObjectMap[]): Promise<CladeResult['section']> {
  if (!b.section) return;
  const {id, rev, sid} = b.section;
  const entry = entries.find(e => e.kind === 'document' && e.id === id && e.version === rev);
  check(entry && entry.required === true && typeof entry.source === 'string' && HASH.test(entry.source), 'CLADE_STALE');
  const args = [id,'--current','--rev', String(rev)];
  function validate(r: ObjectMap) {
    check(object(r.doc) && r.doc.id === id && r.doc.repo === b.repo
      && r.rev === rev && r.current === true && r.digest === entry?.source, 'CLADE_STALE');
  }
  const outline = await request(b,['outline', ...args]);
  validate(outline);
  check(Array.isArray(outline.sections));
  const selected = outline.sections.find(s => object(s) && s.sid === sid);
  check(selected && natural(selected.bytes) && selected.bytes <= 2048, 'CLADE_SECTION');
  const r = await request(b,['read', ...args, '--section', 's'+sid, '--budget', '2048']);
  validate(r);
  check(r.sid === sid && r.bytes === selected.bytes && typeof r.markdown === 'string'
    && Buffer.byteLength(r.markdown,'utf8') === r.bytes);
  return {id,rev,sid,digest:entry.source,contentSha256:hash(r.markdown)};
}

function identity(b: Binding) {
  return hash(JSON.stringify([
    b.key, b.executableSha256, b.workspace, b.run, b.repo, b.path, b.mandateVersion,
    b.lease, b.pipe, b.section, b.allowOwnerApiProposal
  ]));
}

// Only an authenticated owner may configure bindings. No free-form chat data is
// accepted. Return an L2 status claim, never CLI output, hidden rules or markdown.
async function inspect(b: Binding): Promise<CladeResult> {
  const first = await status(b);
  const memory = await pack(b);
  const excerpt = await section(b, memory.entries);
  // Optional memories and handoffs can change without a new run generation.
  check(JSON.stringify(memory) === JSON.stringify(await pack(b)), 'CLADE_STALE');
  const second = await status(b);
  check(JSON.stringify(first) === JSON.stringify(second), 'CLADE_STALE');
  const digest = hash(JSON.stringify([identity(b),first,memory,excerpt]));
  const summary = '已核对项目运行 ' + b.run + '，当前处于活动状态，绑定版本为第 '
    + first.generation + ' 代。' + (excerpt ? '已校验 ' + excerpt.id + ' 第 ' + excerpt.rev
    + ' 版的 s' + excerpt.sid + ' 节。' : '') + '尚未核实测试或部署结果。';
  return {digest, summary, run:b.run, level:2, generation:first.generation, lease:b.lease,
    snapshot:first.snapshot, section:excerpt};
}

export async function readClade(ref: CladeRef): Promise<CladeResult> {
  const b = await binding(ref);
  const result = await inspect(b);
  check(identity(await binding(ref)) === identity(b), 'CLADE_STALE');
  return result;
}

export async function verifyClade(ref: CladeRef, digest: string): Promise<boolean> {
  if (typeof digest !== 'string' || !HASH.test(digest)) return false;
  try {
    return (await readClade(ref)).digest === digest;
  } catch {
    return false;
  }
}

function validateInput(digest: string, proposal: Proposal) {
  check(typeof digest === 'string' && HASH.test(digest) && object(proposal)
    && typeof proposal.requestId === 'string' && NAME.test(proposal.requestId)
    && typeof proposal.text === 'string' && proposal.text.trim() === proposal.text
    && proposal.text.length > 0 && Buffer.byteLength(proposal.text,'utf8') <= 2048
    && !/[\0-\x08\x0b-\x1f\x7f]/.test(proposal.text), 'CLADE_INVALID_INPUT');
}

function approved(b: Binding, digest: string, input: Proposal, viaOwnerApi: boolean) {
  if (viaOwnerApi) {
    check(b.allowOwnerApiProposal && input.requestId === 'caeiro-propose-'+b.key[4], 'CLADE_APPROVAL_REQUIRED');
    return;
  }
  const a = b.approval;
  check(object(a) && natural(a.expires) && a.expires > Date.now() && a.expires <= b.expires
    && a.digest === digest && a.requestId === input.requestId && a.textSha256 === hash(input.text),
    'CLADE_APPROVAL_REQUIRED');
}

// The optional fourth argument must be created only at the authenticated owner
// endpoint after checking the selected ticket and exact text, never via JSON spread.
export async function proposeClade(ref: CladeRef, digest: string, input: Proposal,
  authorization?: {ownerApproved: true}): Promise<{requestId: string; candidateId: string}> {
  const proposal = {requestId:input?.requestId, text:input?.text};
  validateInput(digest, proposal);
  const b = await binding(ref);
  const viaApi = authorization?.ownerApproved === true;
  approved(b, digest, proposal, viaApi);
  check((await inspect(b)).digest === digest, 'CLADE_STALE');
  const now = await binding(ref);
  check(identity(now) === identity(b), 'CLADE_STALE');
  approved(now, digest, proposal, viaApi);
  const {requestId,text} = proposal;
  const candidateId = 'caeiro-' + hash(JSON.stringify([b.key,requestId])).slice(0,40);
  const r = await request(now, [
    'memory','propose',candidateId, ...scope(b), '--request-id',requestId,
    '--type','handoff','--source','caeiro-owner','-m','Owner reviewed handoff'
  ], text);
  if (r.state === 'suppressed') throw new CladeError('CLADE_SUPPRESSED');
  check(r.id === candidateId && r.state === 'candidate' && r.version === 1
    && r.request_id === requestId && typeof r.digest === 'string' && HASH.test(r.digest),
    'CLADE_WRITE_UNKNOWN');
  return {requestId, candidateId};
}
