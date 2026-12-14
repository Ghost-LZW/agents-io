import { backgroundRun, parseExecSrc, type AgyContinuation } from '@agents-io/protocol';
import type { SessionLog } from '@agents-io/session';
import { launchedHere } from './session-caps.js';
import { clientKeyIdOfOrigin } from './client-keys.js';

/** Recheck committed history at append, after any asynchronous run planning.
 * The proxy has already verified the live process and both receipt cursors. */
export function matchesAgyLaunch(log: SessionLog, p: AgyContinuation, client: string, instance: string): boolean {
  const key = p.sessionKey;
  const launch = parseExecSrc(p.launch);
  if (!launch || log.floor(key) !== 0 || !p.current()) return false;
  const rows = log.read(key, 0);
  const receipt = rows.at(-1);
  if (rows.length !== log.head(key) || rows.some((r, i) => r.seq !== i + 1 || r.sessionKey !== key || r.body.t === 'session.role') ||
      receipt?.harness !== instance || receipt.src !== p.receipt || receipt.generation !== p.gen || receipt.turnId !== undefined ||
      receipt.visibility !== 'participants' || receipt.itemId !== p.itemId) return false;
  const result = backgroundRun({ ...receipt, turnId: p.turnId });
  if (result?.kind !== 'command' || result.run !== 'completed' || result.agentId !== p.jobId) return false;

  const opening = rows.findLast(r => r.body.t === 'turn.started');
  const start = opening?.body;
  if (!opening || opening.src !== undefined || opening.parentItemId !== undefined || opening.turnId !== p.turnId ||
      start?.t !== 'turn.started' || start.initiator !== 'host' || start.turnId !== p.turnId ||
      start.owner !== 'client:' + client || start.inputIds.length !== 1) return false;
  // Any later admission (including a steer without input.consumed) invalidates this link.
  const input = rows.findLast(r => r.body.t === 'input.admitted');
  const admission = input?.body;
  if (!input || input.src !== undefined || input.seq >= opening.seq || admission?.t !== 'input.admitted' ||
      admission.input?.inputId !== admission.inputId || admission.inputId !== start.inputIds[0] || admission.principalId !== start.owner ||
      clientKeyIdOfOrigin(admission.input?.origin) !== client) return false;
  const bound = rows.findLast(r => r.body.t === 'session.bound');
  const binding = bound?.body;
  const bindingSrc = bound?.src && parseExecSrc(bound.src);
  if (!bound || bound.harness !== instance || !bindingSrc || bindingSrc.bid !== launch.bid || bindingSrc.jid !== launch.jid ||
      bindingSrc.x >= launch.x || bound.generation !== p.gen || binding?.t !== 'session.bound' || binding.nativeId !== p.nativeId ||
      !launchedHere(binding.observe) || binding.observe?.sessionKind !== undefined || binding.observe?.parent !== undefined || binding.observe?.pane?.mux !== 'herdr') return false;

  let consumed = false, prompt = false, tool = false, launched = false, ended = false;
  let lastX = 0;
  for (const row of rows) {
    if (row === receipt) break;
    const b = row.body;
    if (b.t === 'item.started' && b.item.itemId === p.itemId) {
      if (!prompt || tool || row.itemId !== p.itemId || row.turnId !== p.turnId || b.item.type !== 'command' || !row.src) return false;
      tool = true;
    }
    if (b.t === 'item.completed' && (b.item.itemId === p.itemId || b.item.execution?.jobId === p.jobId)) {
      const run = backgroundRun(row);
      if (launched || !tool || row.src !== p.launch || run?.kind !== 'command' || run.run !== 'running' ||
          run.itemId !== p.itemId || run.agentId !== p.jobId || run.turnId !== p.turnId || row.seq <= bound.seq) return false;
      launched = true;
    }
    if (row.seq < opening.seq) {
      if (row.seq > input.seq && (b.t.startsWith('turn.') || b.t.startsWith('input.'))) return false;
      continue;
    }
    if (row.harness !== instance || row.generation !== p.gen || row.parentItemId !== undefined || (row.turnId !== undefined && row.turnId !== p.turnId)) return false;
    if (ended) {
      if (row.src || b.t !== 'session.state' || b.state !== 'idle') return false;
      continue;
    }
    if (row.src) {
      const cursor = parseExecSrc(row.src);
      if (!cursor || cursor.jid !== launch.jid || cursor.bid !== launch.bid || cursor.x <= lastX) return false;
      lastX = cursor.x;
    }
    if (b.t === 'input.consumed') {
      if (consumed || !row.src || b.turnId !== p.turnId || b.inputIds.length !== 1 || b.inputIds[0] !== admission.inputId) return false;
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
  return ended;
}
