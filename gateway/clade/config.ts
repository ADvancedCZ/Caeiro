import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export interface CladeRef {
  tenant: string;
  owner: string;
  project: string;
  chat: string;
  ticket: string | number;
}
export interface Proposal { requestId: string; text: string }
export interface Binding {
  key: string[];
  executable: string;
  executableSha256: string;
  timeoutMs: number;
  workspace: string;
  run: string;
  repo: string;
  path: string;
  lease: number;
  expires: number;
  pipe: string;
  token: string;
  mandateVersion: number;
  allowOwnerApiProposal: boolean;
  section?: { id: string; rev: number; sid: number };
  approval?: unknown;
}
export type ObjectMap = Record<string, unknown>;
export const HASH = /^[0-9a-f]{64}$/;
export const NAME = /^[A-Za-z0-9][a-zA-Z0-9._-]{0,79}$/;

export class CladeError extends Error {}
export function check(condition: unknown, code = 'CLADE_INVALID_RESPONSE'): asserts condition {
  if (!condition) throw new CladeError(code);
}
export function object(v: unknown): v is ObjectMap {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
export function natural(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
export function hash(s: string) {
  return createHash('sha256').update(s).digest('hex');
}

function keyOf(ref: unknown): string[] {
  check(object(ref), 'CLADE_BINDING');
  const {tenant, owner, project, chat, ticket} = ref;
  const key = [tenant, owner, project, chat, natural(ticket) ? String(ticket) : ticket];
  check(key.every(s => typeof s === 'string' && s.length > 0 && s.length <= 512
      && s.trim() === s && !/[\0-\x1f]/.test(s)), 'CLADE_BINDING');
  return key as string[];
}

function localAbsolute(p: unknown): p is string {
  return typeof p === 'string' && isAbsolute(p) && !/^(\\\\|\/\/)/.test(p)
    && (process.platform !== 'win32' || /^[a-zA-Z]:[\\/]/.test(p));
}
async function readJson(file: unknown, limit: number): Promise<ObjectMap> {
  check(localAbsolute(file), 'CLADE_CONFIG');
  const st = await stat(file);
  check(st.isFile() && st.size <= limit, 'CLADE_CONFIG');
  const data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  check(object(data), 'CLADE_CONFIG');
  return data;
}

// Pin the installation rather than trusting a PATH lookup or repository contents.
let lastBinary: {stamp: string; sha256: string} | undefined;
async function pin(path: unknown, sha: unknown): Promise<string> {
  check(localAbsolute(path) && typeof sha === 'string' && HASH.test(sha), 'CLADE_EXECUTABLE');
  const exe = await realpath(path);
  check(localAbsolute(exe) && (process.platform !== 'win32' || /\.exe$/i.test(exe)), 'CLADE_EXECUTABLE');
  const st = await stat(exe, {bigint: true});
  check(st.isFile(), 'CLADE_EXECUTABLE');
  const stamp = [exe, st.ino, st.size, st.ctimeNs, st.mtimeNs].join('|');
  if (lastBinary?.stamp !== stamp) {
    const h = createHash('sha256');
    for await (const piece of createReadStream(exe)) h.update(piece);
    lastBinary = {stamp, sha256: h.digest('hex')};
  }
  check(lastBinary.sha256 === sha, 'CLADE_EXECUTABLE');
  return exe;
}

function validPath(p: unknown): p is string {
  return typeof p === 'string' && p.length <= 512 && p.normalize('NFC') === p
    && !p.startsWith('-') && !/[\\:*?"<>|{}[\]\x00-\x1F]/.test(p)
    && p.split('/').every(part => !!part && !/[ .]$/.test(part) && !/^\.(?:git|jj)$/i.test(part));
}

export async function binding(ref: CladeRef): Promise<Binding> {
  try {
    const key = keyOf(ref);
    const file = process.env.CAEIRO_CLADE_CONFIG;
    check(file, 'CLADE_UNBOUND');
    const cfg = await readJson(file, 256 * 1024);
    check(cfg.version === 1 && Array.isArray(cfg.bindings), 'CLADE_CONFIG');
    const matches = cfg.bindings.filter(row => keyOf(row).every((s,i) => s === key[i]));
    check(matches.length === 1, 'CLADE_UNBOUND');
    const b: ObjectMap = matches[0];
    const { workspace, run, repo, path, section, mandateVersion, grantFile, grantEnv } = b;
    check(typeof workspace === 'string' && /^[a-f0-9]{32}$/.test(workspace)
      && typeof run === 'string' && NAME.test(run) && typeof repo === 'string' && NAME.test(repo)
      && validPath(path) && natural(mandateVersion), 'CLADE_BINDING');
    let selected: Binding['section'];
    if (section !== undefined) {
      check(object(section) && typeof section.id === 'string' && /^[A-Z]+-[1-9]\d*$/.test(section.id)
        && natural(section.rev) && natural(section.sid), 'CLADE_BINDING');
      selected = {id: section.id, rev: section.rev, sid: section.sid};
    }
    const timeoutMs = cfg.timeoutMs ?? 10000;
    check(natural(timeoutMs) && timeoutMs <= 30000, 'CLADE_CONFIG');
    let grant: unknown;
    if (grantEnv !== undefined) {
      check(grantFile === undefined && typeof grantEnv === 'string'
        && /^CAEIRO_CLADE_GRANT_[A-Z0-9_]+$/.test(grantEnv), 'CLADE_CONFIG');
      const raw = process.env[grantEnv];
      check(raw && raw.length <= 8192, 'CLADE_GRANT');
      grant = JSON.parse(raw);
    } else {
      grant = await readJson(grantFile, 8192);
    }
    check(object(grant) && grant.id === run && grant.workspace === workspace
      && typeof grant.pipe === 'string' && /^[1-9][0-9]{0,9}-[a-f0-9]{32}$/.test(grant.pipe)
      && typeof grant.token === 'string' && HASH.test(grant.token)
      && natural(grant.expires) && grant.expires > Date.now()
      && grant.expires <= Date.now() + 3600000, 'CLADE_GRANT');
    const lease = typeof grant.lease === 'string' && /^[1-9]\d*$/.test(grant.lease)
      ? Number(grant.lease) : grant.lease;
    check(natural(lease), 'CLADE_GRANT');
    const executable = await pin(cfg.executable, cfg.executableSha256);
    return {
      key, executable, executableSha256: cfg.executableSha256 as string, timeoutMs,
      workspace, run, repo, path, section: selected, mandateVersion,
      lease, expires: grant.expires, pipe: grant.pipe, token: grant.token, approval: b.approval,
      allowOwnerApiProposal: b.allowOwnerApiProposal === true
    };
  } catch (err) {
    throw err instanceof CladeError ? err : new CladeError('CLADE_CONFIG');
  }
}
