import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { backgroundRun, parseExecSrc, type AgyContinuation } from '@agents-io/protocol';
import type { SessionLog } from '@agents-io/session';
import { launchedHere } from './session-caps.js';
import { clientKeyIdOfOrigin } from './client-keys.js';

// A verified prefix is usable only by the very next committed start on this
// live dispatch. Retain no events or text.
interface Prefix {
  seq: number;
  turnId: string;
  src: string;
  nativeId: string;
  owner: string;
  ids: IdIndex;
}
const prefixes = new WeakMap<AgyContinuation['dispatch'], Prefix>();
// Index only numeric fingerprints and committed positions for this dispatch.
// A collision costs a point read. Keep every candidate across all
// bindings in this log and never infer equality from the fingerprint.
type IdIndex = Map<number, number | number[]>;
function fingerprint(id: string): number {
  return createHash('sha256').update(id).digest().readUIntBE(0, 6);
}

function record(ids: IdIndex, id: string, seq: number): void {
  const hash = fingerprint(id);
  const hits = ids.get(hash);
  if (Array.isArray(hits)) hits.push(seq);
  else ids.set(hash, hits === undefined ? seq : [hits, seq]);
}

function fresh(log: SessionLog, key: string, ids: IdIndex, id: string, kind: 'item' | 'job'): boolean {
  const hits = ids.get(fingerprint(id));
  if (hits === undefined) return true;
  for (const seq of typeof hits === 'number' ? [hits] : hits) {
    const [row] = log.read(key, seq - 1, 1);
    if (!row || row.sessionKey !== key || row.seq !== seq) return false;
    const b = row.body;
    if (b.t !== 'item.started' && b.t !== 'item.completed') return false;
    if ((kind === 'item' ? b.item.itemId : b.item.execution?.jobId) === id) return false;
  }
  return true;
}

/** Recheck committed history at append, after any asynchronous run planning.
 * The proxy has already verified the live process and both receipt cursors. */
export function matchesAgyLaunch(log: SessionLog, p: AgyContinuation, client: string, instance: string): boolean {
  const key = p.sessionKey;
  const launch = parseExecSrc(p.launch);
  if (!launch || log.floor(key) !== 0 || !p.current()) return false;
  const prior = prefixes.get(p.dispatch);
  prefixes.delete(p.dispatch);
  const from = prior?.seq ?? 0;
  const rows = log.read(key, from);
  const receipt = rows.at(-1);
  if (from + rows.length !== log.head(key) || rows.some((r, i) => r.seq !== from + i + 1 || r.sessionKey !== key || r.body.t === 'session.role') ||
      receipt?.harness !== instance || receipt.src !== p.receipt || receipt.generation !== p.gen || receipt.turnId !== undefined ||
      receipt.visibility !== 'participants' || receipt.itemId !== p.itemId) return false;
  const result = backgroundRun({ ...receipt, turnId: p.turnId });
  if (result?.kind !== 'command' || result.run !== 'completed' || result.agentId !== p.jobId) return false;

  const opening = rows.findLast(r => r.body.t === 'turn.started');
  const start = opening?.body;
  const owner = 'client:' + client;
  if (!opening || opening.parentItemId !== undefined || opening.turnId !== p.turnId ||
      start?.t !== 'turn.started' || start.turnId !== p.turnId || start.owner !== owner) return false;
  const { inputId } = p.dispatch;
  let boundSeq = 0, initialSeq = 0;
  if (prior) {
    // The receipt must be immediately followed by the exact start the proxy
    // proved and the lane attributed. An owner in history alone proves nothing.
    const planner = /^o:([a-z2-7]{8}):s(\d+)$/.exec(prior.turnId);
    const tool = /^ag:([a-z2-7]{8}):s(\d+):/.exec(p.itemId);
    if (opening !== rows[0] || opening.src !== prior.src || p.turnId !== prior.turnId ||
        prior.owner !== owner || prior.nativeId !== p.nativeId || start.initiator !== 'harness' ||
        start.inputIds.length || start.replyRoute !== null || !planner || !tool ||
        planner[1] !== tool[1] || Number(tool[2]) < Number(planner[2])) return false;
  } else {
    if (opening.src !== undefined || start.initiator !== 'host' || p.turnId !== p.dispatch.turnId ||
        start.inputIds.length !== 1 || start.inputIds[0] !== inputId) return false;
    const input = rows.findLast(r => r.body.t === 'input.admitted');
    const admission = input?.body;
    if (!input || input.src !== undefined || input.seq >= opening.seq || admission?.t !== 'input.admitted' ||
        admission.input?.inputId !== admission.inputId || admission.inputId !== inputId || admission.principalId !== owner ||
        clientKeyIdOfOrigin(admission.input?.origin) !== client ||
        rows.some(r => r.seq > input.seq && r.seq < opening.seq && (r.body.t.startsWith('turn.') || r.body.t.startsWith('input.')))) return false;
    const bound = rows.findLast(r => r.body.t === 'session.bound');
    const binding = bound?.body;
    const bindingSrc = bound?.src && parseExecSrc(bound.src);
    if (!bound || bound.harness !== instance || !bindingSrc || bindingSrc.bid !== launch.bid || bindingSrc.jid !== launch.jid ||
        bindingSrc.x >= launch.x || bound.generation !== p.gen || binding?.t !== 'session.bound' || binding.nativeId !== p.nativeId ||
        !launchedHere(binding.observe) || binding.observe?.sessionKind !== undefined || binding.observe?.parent !== undefined || binding.observe?.pane?.mux !== 'herdr') return false;
    // PaneSession.followMove can rediscover labels on the same terminal.
    // Only the display strings may differ from the original declaration.
    const initial = rows.find(r => r.seq >= opening.seq && r.body.t === 'session.bound' && !r.body.nativeId.startsWith('pending:'));
    if (initial && initial !== bound) {
      const first = initial.body;
      const { where, note, ...stable } = binding.observe;
      if (first.t !== 'session.bound' || !first.observe || first.nativeId !== p.nativeId || !initial.src ||
          !stable.pane?.server || !stable.pane.id || initial.turnId !== undefined || bound.turnId !== undefined) return false;
      const { where: oldWhere, note: oldNote, ...original } = first.observe;
      if (!where || !note || !oldWhere || !oldNote || where === oldWhere || note === oldNote ||
          !isDeepStrictEqual(original, stable)) return false;
      initialSeq = initial.seq;
    }
    boundSeq = bound.seq;
  }

  const ids: IdIndex = prior?.ids ?? new Map();
  if (!fresh(log, key, ids, p.jobId, 'job') || !fresh(log, key, ids, p.itemId, 'item')) return false;
  let consumed = !!prior, prompt = !!prior, tool = false, launched = false, ended = false;
  let lastX = 0;
  for (const row of rows) {
    if (row === receipt) break;
    const b = row.body;
    if (b.t === 'item.started' || b.t === 'item.completed') {
      if (b.item.itemId.startsWith('ag:')) record(ids, b.item.itemId, row.seq);
      if (b.t === 'item.started' && b.item.execution?.jobId === p.jobId) return false;
      if (b.item.execution?.jobId) record(ids, b.item.execution.jobId, row.seq);
    }
    if (b.t === 'item.started' && b.item.itemId === p.itemId) {
      if (!prompt || tool || row.itemId !== p.itemId || row.turnId !== p.turnId || b.item.type !== 'command' || !row.src) return false;
      tool = true;
    }
    if (b.t === 'item.completed' && (b.item.itemId === p.itemId || b.item.execution?.jobId === p.jobId)) {
      const run = backgroundRun(row);
      if (row.seq <= boundSeq || launched || !tool || row.src !== p.launch || run?.kind !== 'command' || run.run !== 'running' ||
          run.itemId !== p.itemId || run.agentId !== p.jobId || run.turnId !== p.turnId) return false;
      launched = true;
    }
    if (row.seq < opening.seq) continue;
    if (b.t === 'input.admitted' || (prior && b.t === 'session.bound')) return false;
    if (row.harness !== instance || row.generation !== p.gen || row.parentItemId !== undefined || (row.turnId !== undefined && row.turnId !== p.turnId)) return false;
    if (ended) {
      if (row.src || b.t !== 'session.state' || b.state !== 'idle') return false;
      continue;
    }
    if (initialSeq) {
      if (b.t === 'session.bound' && row.seq >= initialSeq && row.seq !== initialSeq && row.seq !== boundSeq) return false;
      if (row.seq === initialSeq && consumed) return false;
      if (row.seq === boundSeq && !prompt) return false;
      if (row.seq < boundSeq && b.t !== 'session.bound' && b.t !== 'session.state' && b.t !== 'input.consumed' &&
          !(b.t === 'item.completed' && b.item.type === 'user_message') && row !== opening) return false;
      if (b.t === 'session.ready' && b.nativeId !== undefined && b.nativeId !== p.nativeId) return false;
    }
    if (row.src) {
      const cursor = parseExecSrc(row.src);
      if (!cursor || cursor.jid !== launch.jid || cursor.bid !== launch.bid || cursor.x <= lastX) return false;
      // The executor's host turn.started is folded into the existing host start.
      const handshake = !prior && !consumed && b.t === 'input.consumed' && cursor.x === lastX + 2;
      if (lastX && cursor.x !== lastX + 1 && !handshake) return false;
      lastX = cursor.x;
    }
    if (b.t === 'input.consumed') {
      if (consumed || !row.src || b.turnId !== p.turnId || b.inputIds.length !== 1 || b.inputIds[0] !== inputId) return false;
      consumed = true;
    } else if (b.t === 'item.completed' && b.item.type === 'user_message') {
      if (prompt || !consumed || !row.src || row.turnId !== p.turnId || b.item.from ||
          !b.item.itemId.startsWith('user:' + p.itemId.split(':')[1] + ':s')) return false;
      prompt = true;
    } else if (b.t === 'turn.completed') {
      if (!launched || row.src !== p.end || b.turnId !== p.turnId || b.status !== 'completed' || b.error || b.end?.reason !== 'finished') return false;
      ended = true;
    } else if (b.t === 'input.cancelled' || b.t === 'input.rejected' || b.t === 'turn.adopted' || b.t === 'turn.delivery_added' || b.t === 'session.closing' ||
               b.t === 'session.compacted' || b.t === 'session.started' || b.t === 'session.placed' ||
               (b.t === 'notice' && (b.code === 'session_ended' || b.code === 'continuity'))) return false;
  }
  if (!ended) return false;
  prefixes.set(p.dispatch, {
    seq: receipt.seq, turnId: p.nextTurnId, src: p.nextSrc, nativeId: p.nativeId, owner, ids,
  });
  return true;
}
