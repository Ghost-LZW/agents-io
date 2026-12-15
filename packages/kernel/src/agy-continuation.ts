import { backgroundRun, parseExecSrc, type AgyContinuation } from '@agents-io/protocol';
import type { SessionLog } from '@agents-io/session';
import { launchedHere } from './session-caps.js';
import { clientKeyIdOfOrigin } from './client-keys.js';

// A verified prefix is usable only by the very next committed start on this
// live dispatch. Retain no events or text. Fail closed if the ID budget fills.
interface Prefix {
  seq: number;
  turnId: string;
  src: string;
  nativeId: string;
  owner: string;
  jobs: Set<string>;
  items: Set<string>;
}
const prefixes = new WeakMap<AgyContinuation['dispatch'], Prefix>();
const MAX_IDS = 1024;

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
        !launchedHere(binding.observe) || binding.observe?.sessionKind !== undefined || binding.observe?.parent !== undefined || binding.observe?.pane?.mux !== 'herdr' ||
        rows.some(r => r.seq >= opening.seq && r.body.t === 'session.bound' && r !== bound && !r.body.nativeId.startsWith('pending:'))) return false;
  }

  const jobs = prior?.jobs ?? new Set<string>();
  const items = prior?.items ?? new Set<string>();
  if (jobs.has(p.jobId) || items.has(p.itemId)) return false;
  let consumed = !!prior, prompt = !!prior, tool = false, launched = false, ended = false;
  let lastX = 0;
  for (const row of rows) {
    if (row === receipt) break;
    const b = row.body;
    if (b.t === 'item.started' || b.t === 'item.completed') {
      if (b.item.itemId.startsWith('ag:')) items.add(b.item.itemId);
      if (b.t === 'item.started' && b.item.execution?.jobId === p.jobId) return false;
      if (b.item.execution?.jobId) jobs.add(b.item.execution.jobId);
      if (items.size > MAX_IDS || jobs.size > MAX_IDS) return false;
    }
    if (b.t === 'item.started' && b.item.itemId === p.itemId) {
      if (!prompt || tool || row.itemId !== p.itemId || row.turnId !== p.turnId || b.item.type !== 'command' || !row.src) return false;
      tool = true;
    }
    if (b.t === 'item.completed' && (b.item.itemId === p.itemId || b.item.execution?.jobId === p.jobId)) {
      const run = backgroundRun(row);
      if (launched || !tool || row.src !== p.launch || run?.kind !== 'command' || run.run !== 'running' ||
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
    if (row.src) {
      const cursor = parseExecSrc(row.src);
      if (!cursor || cursor.jid !== launch.jid || cursor.bid !== launch.bid || cursor.x <= lastX ||
          (prior && lastX && cursor.x !== lastX + 1)) return false;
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
    seq: receipt.seq, turnId: p.nextTurnId, src: p.nextSrc, nativeId: p.nativeId, owner, jobs, items,
  });
  return true;
}
