// Local operator utility. No endpoint may forward a raw user message here.
import { readClade, proposeClade } from './index.ts';
import { binding, check, CladeError, NAME, object, hash } from './config.ts';
import type { CladeRef } from './index.ts';

async function run() {
  const command = process.argv[2];
  check(process.argv.length === 3 && ['snapshot', 'review', 'propose'].includes(command),
    'CLADE_USAGE');
  const bytes: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= 16 * 1024, 'CLADE_INVALID_INPUT');
    bytes.push(chunk);
  }
  const input = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(bytes)));
  check(object(input) && object(input.ref), 'CLADE_INVALID_INPUT');
  const ref = input.ref as unknown as CladeRef;
  if (command === 'snapshot') return readClade(ref);
  const {requestId, text, digest} = input;
  check(typeof requestId === 'string' && NAME.test(requestId)
    && typeof text === 'string' && text.trim() === text && text.length > 0
    && Buffer.byteLength(text) <= 2048 && !/[\0-\x08\x0b-\x1f\x7f]/.test(text),
    'CLADE_INVALID_INPUT');
  if (command === 'review') {
    const evidence = await readClade(ref);
    const {expires} = await binding(ref);
    return {approval: { requestId, textSha256:hash(text), digest:evidence.digest,
      expires:Math.min(expires,Date.now()+5*60000) }};
  }
  check(typeof digest === 'string', 'CLADE_INVALID_INPUT');
  return proposeClade(ref,digest,{requestId,text});
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  console.error(error instanceof CladeError ? error.message : 'CLADE_INVALID_INPUT');
  process.exitCode = 1;
}
