import { checkCompactedBody, checkLaunchRecord, execSrc, type BodyOf, type Decision, type ExecEph, type ExecEv, type HarnessEvent, type SessionEvent } from '@agents-io/protocol';
import type { WorkflowFence } from './workflow.js';

/*
 * The proxy filter (docs/design/host-executor §6.7): an executor's events are untrusted input. The
 * session layer trusts harness events (a `request.resolved` keeps its `by`, a `turn.completed` of
 * a turn that is not current is appended), so before the lane sees one the proxy rebuilds its
 * provenance and fences it against what the log already says about its turn.
 *
 * After a host restart the proxy writes its own `turn.adopted` (`ExecutorHost.adoptOpenTurn`), and
 * the executor's for the same turn is dropped here (the log has the turn open). A re-offered
 * `request.opened` whose `requestId` the log already shows resolved is dropped and its logged
 * decision resent through `respond` (RQ-1, HX-11); a duplicate `request.resolved` is dropped.
 */

/** Content fingerprint of a `request.opened` body used to confirm a re-offer is the very same request (RQ-1, RS-7). */
export interface RequestFingerprint {
  kind: BodyOf<'request.opened'>['kind'];
  title: string;
  inputPreview?: string;
  questionsJson?: string;
  allowedDecisionsJson: string;
  allowAlways: boolean;
  requireHuman?: true;
  itemId?: string;
}

function fingerprintOf(b: BodyOf<'request.opened'>, itemId?: string): RequestFingerprint {
  return {
    kind: b.kind,
    title: b.title,
    ...(b.inputPreview !== undefined ? { inputPreview: b.inputPreview } : {}),
    ...(b.questions !== undefined ? { questionsJson: JSON.stringify(b.questions) } : {}),
    allowedDecisionsJson: JSON.stringify(b.allowedDecisions),
    allowAlways: b.allowAlways === true,
    ...(b.requireHuman === true ? { requireHuman: true as const } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
  };
}

function sameRequestFingerprint(a: RequestFingerprint, b: RequestFingerprint): boolean {
  if (a.kind !== b.kind || a.title !== b.title || a.allowAlways !== b.allowAlways || a.requireHuman !== b.requireHuman) return false;
  if (a.allowedDecisionsJson !== b.allowedDecisionsJson) return false;
  if (a.questionsJson !== b.questionsJson) return false;
  if (a.itemId !== undefined && b.itemId !== undefined && a.itemId !== b.itemId) return false;
  if (a.kind === 'file_change' && a.itemId !== undefined && b.itemId !== undefined) return true;
  return a.inputPreview === b.inputPreview;
}

export function turnReqKey(turnId: string | undefined, requestId: string): string {
  return `${turnId ?? ''}\u0000${requestId}`;
}

/** What the session's log says about turns and requests, read incrementally (`LogTurns.refresh`). */
export interface TurnView {
  /** The log holds this turn's `turn.started` or `turn.adopted`. */
  opened(turnId: string): boolean;
  /** The status of this turn's `turn.completed` in the log, if it has one. */
  settled(turnId: string): string | undefined;
  /** A host turn of the log carries this `nativeTurnId` (an observed delivery's turn, observe-only §4.6). */
  nativeTurn?(nativeTurnId: string): boolean;
  /** The currently active unsettled turn in the log, if any (used to align omitted `turnId` on request events). */
  activeTurn?(): string | undefined;
  /** The currently open turn (`turnId` and `inputIds`) in the log, if any. */
  openTurn?(): { turnId: string; inputIds: string[] } | undefined;
  /** The logged resolution of `(turnId, requestId)`, if `request.resolved` already exists for that turn in the log (RQ-1). */
  resolvedRequest?(requestId: string, turnId?: string): { decision: Decision | null; fingerprint?: RequestFingerprint } | undefined;
  /** Requests opened in the log with no `request.resolved` yet (and whose turn is not settled). */
  openRequests?(): Array<{ requestId: string; turnId?: string; audience?: HarnessEvent['audience']; seq?: number; requireHuman?: true }>;
}

export interface FilterContext {
  workflows?: WorkflowFence;
  machineId: string;
  /** The owner's name for the machine, for messages. */
  machineName: string;
  turns: TurnView;
  /** The proxy dispatched this turn on this binding (an outbox `startTurn` row). */
  dispatched(turnId: string): boolean;
  /** Turns already fenced with their one notice. */
  fenced: Set<string>;
  /**
   * Expected compute-binding `esid` for `(turnId, requestId)` when checking whether a re-offered
   * `request.opened` comes from the same harness process (RQ-1, RS-7). When defined and different
   * from `ev.esid`, `resendRespond` is suppressed so a restarted harness process is never answered
   * from an earlier process's log.
   */
  resolvedEsid?(turnId: string | undefined, requestId: string): string | undefined;
  /**
   * The binding adopts a terminal agent (an observe instance, observe-only §2.3): a turn the host did
   * not dispatch must be `o:<native turn id>`, started `foreign` or `harness`.
   */
  observe?: boolean;
  /** The binding runs a terminal UI in a herdr pane (session-placement §5, OV-5): not driven headless. */
  pane?: boolean;
}

/** What the proxy does with one executor event besides passing (a rebuilt copy of) it on. */
export interface FilterEffects {
  /** A `session.bound`: the binding's compute binding is now this `esid`, its native session this (machine-local) id. */
  esid?: string;
  nativeId?: string;
  /** A `turn.completed` passed on: its outbox row is done. */
  turnDone?: string;
  /** A `request.opened` of a fenced turn: answer it `deny` so the harness does not wait (feature `respond.driven`). */
  deny?: string;
  /** A re-offered `request.opened` whose `requestId` is already resolved in the log: resend its decision via `respond` (RQ-1, HX-11). */
  resendRespond?: { requestId: string; decision: Decision | null };
}

export interface FilterResult {
  /** The event for the lane; undefined: dropped (its `x` still counts as applied). */
  event?: HarnessEvent;
  effects: FilterEffects;
}

/**
 * The bodies a harness itself emits. Anything else in an executor's stream (`input.admitted`,
 * `input.rejected`, `turn.delivery_added`, `delivery.settled`, `live.*`, `topic.changed`,
 * `session.snapshot`, `headline`, …) is the session layer's or another component's to write: it is
 * dropped, its `x` still counted as applied, so an executor can never put a person's input, a
 * route or a delivery into the log.
 */
const HARNESS_BODIES = new Set([
  'session.state',
  'session.bound',
  'session.ready',
  'turn.started',
  'turn.adopted',
  'turn.completed',
  'input.consumed',
  'text.delta',
  'text.snapshot',
  'item.started',
  'item.completed',
  'item.progress',
  'plan.updated',
  'diff.updated',
  'model.fallback',
  'permission.mode',
  'request.opened',
  'request.resolved',
  'usage',
  'notice',
  // The hook point before a pane-hosted agent is ended and its tab closed (session-placement §5.7).
  'session.closing',
  // What the owner's launch material gave a launch there (docs/design/launch-material, PL-12): every field checked again below.
  'launch.material',
  // Durable typed compaction boundary (INVARIANTS HC-10): rebuilt field by field below.
  'session.compacted',
]);

const FILE_OPS = new Set(['create', 'edit', 'delete', 'move']);
const READ_OPS = new Set(['read', 'list', 'search']);
const DETAIL_MAX_FILES = 100;
const DIFF_MAX_FILES = 500;
const PATH_MAX_CHARS = 1024;
const MAX_LINE_DELTA = 10_000_000;

function clipPath(s: string): string {
  return s.length > PATH_MAX_CHARS ? s.slice(0, PATH_MAX_CHARS) : s;
}

function nonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(MAX_LINE_DELTA, Math.floor(v)) : undefined;
}

const activityId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(id);
const figure = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Only typed run metadata crosses here. No prompt, report, command, environment or nested payload. */
function activityDetail(d: Record<string, unknown>): Record<string, unknown> | undefined {
  if (d.agentType === 'workflow' && d.background === true) return undefined; // dedicated settlement path
  const out: Record<string, unknown> = { kind: 'subagent' };
  if (activityId(d.agentId)) out.agentId = d.agentId;
  for (const key of ['agentType', 'model']) {
    const value = d[key];
    if (typeof value === 'string' && value.trim()) out[key] = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);
  }
  if (d.background === true) out.background = true;
  if (d.run === 'running' || d.run === 'completed' || d.run === 'failed' || d.run === 'killed') out.run = d.run;
  if (Array.isArray(d.updates)) {
    out.updates = d.updates.slice(0, 64).flatMap(u => {
      if (!u || !activityId(u.agentId) || !['running', 'failed', 'killed', 'exited'].includes(u.state)) return [];
      return [{ agentId: u.agentId, state: u.state }];
    });
  }
  if (d.stats && typeof d.stats === 'object') {
    const stats = d.stats as Record<string, unknown>;
    out.stats = Object.fromEntries(['durationMs', 'tokens', 'toolUses'].filter(k => figure(stats[k])).map(k => [k, stats[k]]));
  }
  return out;
}

function sanitizeExecution(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return;
  const x = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (Number.isSafeInteger(x.exitCode)) out.exitCode = x.exitCode;
  if (figure(x.durationMs)) out.durationMs = x.durationMs;
  if (x.background === true && activityId(x.jobId) && x.jobId.length <= 128 &&
      (x.run === 'running' || x.run === 'completed' || x.run === 'failed' || x.run === 'killed')) {
    Object.assign(out, { jobId: x.jobId, background: true, run: x.run });
  }
  return Object.keys(out).length ? out : undefined;
}

function sanitizeItemDetail(raw: unknown, type: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const d = raw as Record<string, unknown>;
  if (d.kind === 'subagent' && type === 'subagent') return activityDetail(d);
  if (d.kind === 'file' && Array.isArray(d.files)) {
    const files: Record<string, unknown>[] = [];
    for (const entry of d.files) {
      if (files.length >= DETAIL_MAX_FILES) break;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const f = entry as Record<string, unknown>;
      if (typeof f.path !== 'string' || !f.path || typeof f.op !== 'string' || !FILE_OPS.has(f.op)) continue;
      const added = nonNegInt(f.added);
      const removed = nonNegInt(f.removed);
      const to = typeof f.to === 'string' && f.to ? clipPath(f.to) : undefined;
      files.push({
        path: clipPath(f.path),
        op: f.op,
        ...(to !== undefined ? { to } : {}),
        ...(added !== undefined ? { added } : {}),
        ...(removed !== undefined ? { removed } : {}),
      });
    }
    if (!files.length) return undefined;
    const cut = d.cut === true || d.files.length > DETAIL_MAX_FILES;
    return { kind: 'file', files, ...(cut ? { cut: true } : {}) };
  }
  if (d.kind === 'read' && Array.isArray(d.files)) {
    const files: Record<string, unknown>[] = [];
    for (const entry of d.files) {
      if (files.length >= DETAIL_MAX_FILES) break;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const f = entry as Record<string, unknown>;
      if (typeof f.path !== 'string' || !f.path || typeof f.op !== 'string' || !READ_OPS.has(f.op)) continue;
      files.push({ path: clipPath(f.path), op: f.op });
    }
    if (!files.length) return undefined;
    const cut = d.cut === true || d.files.length > DETAIL_MAX_FILES;
    return { kind: 'read', files, ...(cut ? { cut: true } : {}) };
  }
  return undefined;
}

function sanitizeDiffFiles(raw: unknown): Array<{ path: string; added: number; removed: number }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ path: string; added: number; removed: number }> = [];
  for (const entry of raw) {
    if (out.length >= DIFF_MAX_FILES) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const f = entry as Record<string, unknown>;
    if (typeof f.path !== 'string' || !f.path) continue;
    const added = nonNegInt(f.added);
    const removed = nonNegInt(f.removed);
    if (added === undefined || removed === undefined) continue;
    out.push({ path: clipPath(f.path), added, removed });
  }
  return out;
}

/** Notice codes only the host writes about executors (and, observe-only §2.5, about an observed session's end); an executor's are rewritten to `other` (§6.7). */
const RESERVED_NOTICE = /^(continuity|session_ended|executor_away|machine_.*)$/;

/** Rebuild, fence and deduplicate one executor event (`jid` is the link's journal). */
export function filterExecutorEvent(ev: ExecEv, jid: string, ctx: FilterContext): FilterResult {
  const effects: FilterEffects = {};
  const body = ev.e.body;
  if (body.t === 'item.completed' && body.item?.type === 'subagent' && ev.e.parentItemId === undefined) {
    const detail = body.item.detail;
    if (detail?.kind === 'subagent' && detail.agentType === 'workflow' && detail.background === true) {
      const event = ctx.workflows?.admit(ev, jid, ctx.turns);
      return event ? { event, effects } : { effects };
    }
  }
  // Record ordinary launches on the open turn. A delayed end can only carry the
  // metadata reconstructed from the exact journal, process, generation and run.
  if (body.t === 'item.completed' && ev.e.turnId && ev.e.parentItemId === undefined &&
      ((body.item?.type === 'subagent' && body.item.detail?.kind === 'subagent' && body.item.detail.background) ||
       (body.item?.type === 'command' && body.item.execution?.background))) {
    const event = ctx.workflows?.admit(ev, jid, ctx.turns);
    if (ctx.turns.settled(ev.e.turnId) !== undefined) return event ? { event, effects } : { effects };
  }
  // The cursor is the frame's, whatever `e` carried; `native` is not taken (the `native` feature is not offered).
  const { native: _native, src: _src, ...rest } = ev.e;
  const src = execSrc(jid, ev.bid, ev.x);
  const e = { ...structuredClone(rest), src } as HarnessEvent;
  const b = e.body as Record<string, unknown> & { t: string };
  if (!HARNESS_BODIES.has(b.t)) return { effects };
  switch (b.t) {
    case 'turn.started':
    case 'turn.adopted':
      // Who owns a turn, where it answers and whether it was checked are the host's to say, never the executor's.
      delete b.owner;
      delete b.checked;
      if (b.t === 'turn.started') b.replyRoute = null;
      break;
    case 'request.opened':
      delete b.resolver;
      break;
    case 'request.resolved': {
      if (b.reason !== undefined) {
        if (typeof b.reason === 'string' && b.reason.trim().length > 0) b.reason = b.reason.trim().slice(0, 64);
        else delete b.reason;
      }
      const rawBy = b.by as { kind?: unknown; where?: unknown } | string | null | undefined;
      if ((ctx.observe || ctx.pane) && rawBy && typeof rawBy === 'object' && rawBy.kind === 'human' && rawBy.where === 'terminal') {
        // An observed or pane-hosted binding reads a terminal transcript, which recorded a person answering a question/approval
        // in the terminal: preserve `{ kind: 'human', where: 'terminal' }`, stripping any `id` or `via` so executors cannot spoof principals.
        b.by = { kind: 'human', where: 'terminal' };
      } else if (b.decision === null && (rawBy === 'runtime_cancelled' || rawBy === 'timeout')) {
        // Withdrawn / expired without a decision: preserve the non-principal literal so it resolves as withdrawn, never as answered (HX-11).
        b.by = rawBy;
      } else if (!ctx.observe && !ctx.pane && b.decision === null) {
        // Driven headless binding resolved without a decision: always withdrawn (`runtime_cancelled`), never attributed to a harness answer.
        b.by = 'runtime_cancelled';
      } else {
        b.by = { kind: 'harness', id: `executor:${ctx.machineId}` };
      }
      break;
    }
    case 'notice':
      // Whom a notice is sent to is the host's to say, never the executor's.
      delete b.replyRoute;
      if (typeof b.code === 'string' && RESERVED_NOTICE.test(b.code)) {
        b.code = 'other';
        b.message = `${ctx.machineName}: ${String(b.message)}`;
      }
      break;
    case 'usage': {
      const u = b.usage;
      b.usage = u !== null && typeof u === 'object' && !Array.isArray(u) ? { ...u, reportedBy: `executor:${ctx.machineId}` } : { value: u, reportedBy: `executor:${ctx.machineId}` };
      if (b.context !== undefined) {
        const c = b.context as { used?: unknown; limit?: unknown; limitSource?: unknown; updatedAt?: unknown } | null;
        if (c && typeof c === 'object' && !Array.isArray(c) && typeof c.used === 'number' && Number.isInteger(c.used) && c.used >= 0) {
          const validSrc = c.limitSource === 'harness' || c.limitSource === 'model' || c.limitSource === 'config';
          // Only allow explicit `'harness' | 'model' | 'config'` (or omitted `limitSource` for legacy executors).
          // A forged or unrecognized `limitSource` (including `'learned'`, which is host-derived only) drops `limit` too so it cannot be promoted to `'harness'`.
          const srcAllowed = c.limitSource === undefined || validSrc;
          const limit = srcAllowed && typeof c.limit === 'number' && Number.isInteger(c.limit) && c.limit >= 1 ? c.limit : undefined;
          const limitSource = limit !== undefined && validSrc ? c.limitSource : undefined;
          const updatedAt = typeof c.updatedAt === 'number' && Number.isFinite(c.updatedAt) ? c.updatedAt : undefined;
          b.context = { used: c.used, ...(limit !== undefined ? { limit, ...(limitSource !== undefined ? { limitSource } : {}) } : {}), ...(updatedAt !== undefined ? { updatedAt } : {}) };
        } else {
          delete b.context;
        }
      }
      break;
    }
    case 'session.bound': {
      effects.esid = ev.esid;
      const rawNativeId = String(b.nativeId);
      if (!rawNativeId.startsWith('pending:')) {
        effects.nativeId = rawNativeId;
        b.nativeId = `${ctx.machineId}/${rawNativeId}`;
      }
      break;
    }
    case 'session.ready':
      if (typeof b.nativeId === 'string') b.nativeId = `${ctx.machineId}/${b.nativeId}`;
      break;
    case 'launch.material': {
      // Rebuilt from the fields this version knows, each checked (a rev's charset, at most 16 names of 64 characters, a known reason, one redacted line); unknown state: dropped.
      const r = checkLaunchRecord(b);
      if (!r) return { effects };
      // Of the session, never of a turn.
      const { turnId: _turn, ...of } = e;
      return { event: { ...of, body: r } as HarnessEvent, effects };
    }
    case 'session.compacted': {
      const r = checkCompactedBody(b);
      if (!r) return { effects };
      e.level = 'primary';
      e.audience = 'status';
      e.durability = 'durable';
      e.body = r;
      break;
    }
    case 'session.closing': {
      // The hook point before a close (session-placement §5.7): the machine as this host names it, beside the executor's instance and native id (names only).
      const t = b.transcript !== null && typeof b.transcript === 'object' && !Array.isArray(b.transcript) ? (b.transcript as Record<string, unknown>) : {};
      b.transcript = { ...(typeof t.instance === 'string' ? { instance: t.instance } : {}), ...(typeof t.nativeId === 'string' ? { nativeId: t.nativeId } : {}), machine: ctx.machineName };
      break;
    }
    case 'item.started':
    case 'item.completed': {
      if (b.item && typeof b.item === 'object' && !Array.isArray(b.item)) {
        const item = b.item as Record<string, unknown>;
        if ('detail' in item) {
          const clean = sanitizeItemDetail(item.detail, item.type);
          if (clean) item.detail = clean;
          else delete item.detail;
        }
        if ('execution' in item) {
          const execution = item.type === 'command' ? sanitizeExecution(item.execution) : undefined;
          if (execution) item.execution = execution;
          else delete item.execution;
        }
        // A prompt's images (HX-13): only `image` blocks naming a stored blob by its sha256, at most 16.
        if ('content' in item) {
          const blocks = Array.isArray(item.content)
            ? (item.content as unknown[])
                .filter((c): c is { type: 'image'; ref: string; mime: string; name?: unknown } => {
                  const o = c as Record<string, unknown> | null;
                  return !!o && o.type === 'image' && typeof o.ref === 'string' && /^sha256:[0-9a-f]{64}$/.test(o.ref) && typeof o.mime === 'string' && /^image\/[\w.+-]{1,100}$/.test(o.mime);
                })
                .slice(0, 16)
                .map((c) => ({ type: 'image' as const, ref: c.ref, mime: c.mime, ...(typeof c.name === 'string' && c.name && c.name.length <= 255 && !/[\/\\\x00-\x1f]/.test(c.name) ? { name: c.name } : {}) }))
            : [];
          if (item.type === 'user_message' && blocks.length) item.content = blocks;
          else delete item.content;
        }
      }
      break;
    }
    case 'diff.updated': {
      const files = sanitizeDiffFiles(b.files);
      if (!files) return { effects };
      b.files = files;
      break;
    }
  }
  // A terminal confirmation is never a new ask or a reason to resend/deny a decision.
  // Look up its original turn even when the current projection is idle or on another turn.
  if (e.confirmOnly) {
    if (!(ctx.observe || ctx.pane) || b.t !== 'request.opened' || b.kind !== 'question' ||
        typeof b.requestId !== 'string' || !/^m:[^:]+:question:v2:[a-f0-9]{16}$/.test(b.requestId) || !e.turnId ||
        b.turnId !== undefined || b.requireHuman || !ctx.turns.opened(e.turnId) ||
        ctx.turns.settled(e.turnId) !== undefined || ctx.turns.resolvedRequest?.(b.requestId, e.turnId) ||
        !ctx.turns.openRequests?.().some(r => r.requestId === b.requestId && r.turnId === e.turnId)) return { effects };
    return { event: e, effects };
  }
  const rawTurnId = typeof b.turnId === 'string' ? b.turnId : e.turnId;
  const turnId = rawTurnId ?? (b.t === 'request.opened' || b.t === 'request.resolved' ? ctx.turns.activeTurn?.() : undefined);
  if (turnId === undefined) {
    if (b.t === 'request.resolved' && typeof b.requestId === 'string' && ctx.turns.resolvedRequest?.(b.requestId, undefined) !== undefined) {
      return { effects };
    }
    return { event: e, effects };
  }

  const settled = ctx.turns.settled(turnId);
  if (b.t === 'turn.started') {
    // The lane wrote it (durable dispatch, §6.2): the executor's copy is dropped.
    if (ctx.turns.opened(turnId) && settled === undefined) return { effects };
    if (settled === undefined) {
      const host = b.initiator === undefined || b.initiator === 'host';
      if (ctx.observe && !ctx.dispatched(turnId)) {
        // The `o:` rule: an observed terminal's own turns only, never one dressed as the host's.
        if (host || !turnId.startsWith('o:')) return fence(e, b, turnId, 'not_observed', ctx, effects);
        // A replay of a turn the host delivered there and already has under its own id.
        if (ctx.turns.nativeTurn?.(turnId.slice(2))) return fence(e, b, turnId, 'delivered', ctx, effects);
        return { event: e, effects };
      }
      // A host turn the proxy never dispatched: the host lost it (restored from a backup).
      if (!host || ctx.dispatched(turnId)) return { event: e, effects };
      return fence(e, b, turnId, 'backup', ctx, effects);
    }
    return fence(e, b, turnId, settled, ctx, effects);
  }
  if (settled !== undefined) return fence(e, b, turnId, settled, ctx, effects);
  if (b.t === 'turn.adopted') {
    if (ctx.turns.opened(turnId)) return { effects };
    // An observe binding's terminal turns arrive as `o:` `turn.started` only: an adoption the host did not dispatch would open a turn past the `o:` rule.
    if (ctx.observe && !ctx.dispatched(turnId)) return fence(e, b, turnId, 'not_observed', ctx, effects);
    return { event: e, effects };
  }
  // A message typed into a terminal while another turn ran there (IN-11) is dispatched without a turn of the log's
  // own (the lane records it in the running turn): its delivery's events go to the lane, which settles them.
  if (!ctx.turns.opened(turnId) && !((ctx.observe || ctx.pane) && ctx.dispatched(turnId))) return fence(e, b, turnId, ctx.observe && !ctx.dispatched(turnId) ? 'not_observed' : 'backup', ctx, effects);
  // Drop duplicate `request.resolved` only for the same `(turnId, requestId)` (RQ-1).
  if (b.t === 'request.resolved' && typeof b.requestId === 'string' && ctx.turns.resolvedRequest?.(b.requestId, turnId) !== undefined) {
    return { effects };
  }
  // Check already-resolved `request.opened` only after the turn fence so a late request on a settled turn always gets `deny`,
  // and only replay when `(turnId, requestId)`, the request fingerprint, and the harness process (`esid`) all match (RQ-1, RS-7).
  if (b.t === 'request.opened' && typeof b.requestId === 'string') {
    const resolved = ctx.turns.resolvedRequest?.(b.requestId, turnId);
    if (resolved !== undefined) {
      const expectedEsid = ctx.resolvedEsid?.(turnId, b.requestId);
      const sameProcess = expectedEsid === undefined || expectedEsid === ev.esid;
      const sameReq =
        resolved.fingerprint === undefined ||
        sameRequestFingerprint(resolved.fingerprint, fingerprintOf(b as unknown as BodyOf<'request.opened'>, e.itemId));
      if (sameProcess && sameReq) {
        effects.resendRespond = { requestId: b.requestId, decision: resolved.decision };
        return { effects };
      }
    }
  }
  if (b.t === 'turn.completed') {
    effects.turnDone = turnId;
    ctx.workflows?.ending(ev, jid);
  }
  return { event: e, effects };
}

/**
 * One passing event of an executor (§5.4 `eph`), rebuilt for the lane, or undefined: dropped. Only
 * what the session layer keeps passing (`text.delta`, `item.progress`, a non-final `text.snapshot`:
 * `isEphemeral`) is taken, since anything else would be logged as durable without a cursor; it
 * carries no `native` and no `src`, and a turn's must be of a turn the log has open (as a durable
 * event's, without the fence's notice: nothing ends here).
 */
export function filterExecutorEph(f: ExecEph, ctx: Pick<FilterContext, 'turns' | 'dispatched' | 'observe' | 'pane'>): HarnessEvent | undefined {
  const { native: _native, src: _src, ...e } = f.e;
  const b = e.body;
  if (b.t !== 'text.delta' && b.t !== 'item.progress' && !(b.t === 'text.snapshot' && !b.final)) return undefined;
  if (e.turnId !== undefined) {
    if (ctx.turns.settled(e.turnId) !== undefined) return undefined;
    if (!ctx.turns.opened(e.turnId) && !((ctx.observe || ctx.pane) && ctx.dispatched(e.turnId))) return undefined;
  }
  return { ...structuredClone(e), durability: 'ephemeral' };
}

/** What a passing event says the latest of, for coalescing (latest wins); undefined for a `text.delta`, which only adds. */
export function ephKey(e: HarnessEvent): string | undefined {
  const b = e.body;
  if (b.t === 'text.delta') return undefined;
  return `${b.t}\u0000${b.t === 'item.progress' ? b.itemId : (e.itemId ?? '')}`;
}

/**
 * An event of a turn the log has settled (or never opened): not passed on. Its `turn.completed`
 * becomes one `continuity` notice without a `turnId`, still carrying `src` so the cursor moves on;
 * a `request.opened` is to be answered `deny`. HC-1: a turn ends once.
 */
function fence(e: HarnessEvent, b: Record<string, unknown> & { t: string }, turnId: string, why: string, ctx: FilterContext, effects: FilterEffects): FilterResult {
  if (b.t === 'request.opened' && typeof b.requestId === 'string') effects.deny = b.requestId;
  if (b.t !== 'turn.completed' || ctx.fenced.has(turnId)) return { effects };
  ctx.fenced.add(turnId);
  const status = String(b.status);
  const message =
    why === 'backup'
      ? `${turnId} ran on ${ctx.machineName} after the host's last backup: ${status}`
      : why === 'not_observed'
        ? `${turnId} on ${ctx.machineName} is not a turn of its terminal: ${status}`
        : why === 'delivered'
          ? `${turnId} on ${ctx.machineName} is a turn the host already has: ${status}`
          : `${turnId} finished on ${ctx.machineName} after it was settled: ${status}`;
  return {
    event: { ts: e.ts, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'continuity', message }, ...(e.src ? { src: e.src } : {}) },
    effects,
  };
}

/** A session's log read incrementally for the turn fence and request deduplication: which turns and requests it opened and settled. */
export class LogTurns implements TurnView {
  private seq = 0;
  private readonly open = new Set<string>();
  private readonly done = new Map<string, string>();
  private readonly natives = new Set<string>();
  private readonly resolvedReqs = new Map<string, { decision: Decision | null; fingerprint?: RequestFingerprint }>();
  private readonly openReqs = new Map<string, { requestId: string; turnId?: string; audience?: HarnessEvent['audience']; allowSessionAs?: 'allow_once'; requireHuman?: true; fingerprint: RequestFingerprint; seq: number }>();
  private currentTurn: string | undefined;
  private currentTurnInputIds: string[] | undefined;

  constructor(
    private readonly read: (sessionKey: string, fromSeq: number) => SessionEvent[],
    private readonly sessionKey: string,
  ) {}

  /** Read what the log appended since the last call (synchronous). */
  refresh(): this {
    for (const e of this.read(this.sessionKey, this.seq)) {
      this.seq = Math.max(this.seq, e.seq);
      const b = e.body;
      if (b.t === 'turn.started' || b.t === 'turn.adopted') {
        this.open.add(b.turnId);
        if (!this.done.has(b.turnId) && (this.currentTurn === undefined || this.currentTurn === b.turnId)) {
          this.currentTurn = b.turnId;
          this.currentTurnInputIds = [...b.inputIds];
        }
        if (b.nativeTurnId !== undefined && !b.turnId.startsWith('o:')) this.natives.add(b.nativeTurnId);
      } else if (b.t === 'session.state' && b.state === 'idle' && (e.turnId === undefined || e.turnId === this.currentTurn)) {
        this.currentTurn = undefined;
        this.currentTurnInputIds = undefined;
      } else if (b.t === 'turn.completed') {
        this.done.set(b.turnId, b.status);
        if (this.currentTurn === b.turnId) {
          this.currentTurn = undefined;
          this.currentTurnInputIds = undefined;
        }
        for (const [k, r] of [...this.openReqs]) if (r.turnId === b.turnId) this.openReqs.delete(k);
      } else if (b.t === 'request.opened') {
        const turnId = e.turnId ?? this.currentTurn;
        const k = turnReqKey(turnId, b.requestId);
        const allowSessionAs = b.resolver?.kind === 'human' && b.resolver.allowSessionAs === 'allow_once' ? ('allow_once' as const) : undefined;
        this.resolvedReqs.delete(k);
        this.openReqs.set(k, {
          requestId: b.requestId,
          ...(turnId !== undefined ? { turnId } : {}),
          ...(e.audience !== undefined ? { audience: e.audience } : {}),
          ...(allowSessionAs ? { allowSessionAs } : {}),
          ...(b.requireHuman === true ? { requireHuman: true as const } : {}),
          fingerprint: fingerprintOf(b, e.itemId),
          seq: e.seq,
        });
      } else if (b.t === 'request.resolved') {
        const turnId = e.turnId ?? this.currentTurn;
        const k = turnReqKey(turnId, b.requestId);
        const openReq = this.openReqs.get(k);
        if (openReq || !this.resolvedReqs.has(k)) {
          const decision: Decision | null =
            b.decision?.kind === 'allow_session' && openReq?.allowSessionAs === 'allow_once'
              ? { kind: 'allow_once' }
              : b.decision;
          this.resolvedReqs.set(k, {
            decision,
            ...(openReq ? { fingerprint: openReq.fingerprint } : {}),
          });
        }
        this.openReqs.delete(k);
      }
    }
    return this;
  }

  opened(turnId: string): boolean {
    return this.open.has(turnId);
  }

  settled(turnId: string): string | undefined {
    return this.done.get(turnId);
  }

  activeTurn(): string | undefined {
    return this.currentTurn;
  }

  openTurn(): { turnId: string; inputIds: string[] } | undefined {
    return this.currentTurn !== undefined ? { turnId: this.currentTurn, inputIds: [...(this.currentTurnInputIds ?? [])] } : undefined;
  }

  nativeTurn(nativeTurnId: string): boolean {
    return this.natives.has(nativeTurnId);
  }

  resolvedRequest(requestId: string, turnId?: string): { decision: Decision | null; fingerprint?: RequestFingerprint } | undefined {
    return this.resolvedReqs.get(turnReqKey(turnId, requestId));
  }

  openRequests(): Array<{ requestId: string; turnId?: string; audience?: HarnessEvent['audience']; seq?: number; requireHuman?: true }> {
    return [...this.openReqs.values()].map(({ requestId, turnId, audience, seq, requireHuman }) => ({
      requestId,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(audience !== undefined ? { audience } : {}),
      ...(requireHuman === true ? { requireHuman: true as const } : {}),
      seq,
    }));
  }
}

/** Refresh a `TurnView` if it is a stateful `LogTurns` scanner; live indexed views are already current. */
export function refreshTurnView(view: TurnView): TurnView {
  return view instanceof LogTurns ? view.refresh() : view;
}
