import {
  REQUEST_HISTORY_LIMIT,
  redactLine,
  type RequestHistory,
  type RequestHistoryEntry,
  type RequestPassUp,
  type RequestWaitState,
  type ResolvedBy,
} from '@agents-io/protocol';

const kinds = new Set<RequestHistoryEntry['kind']>([
  'opened', 'assigned', 'transferred', 'passed_up', 'answered', 'cancelled', 'expired',
]);

/** No decision payloads, previews, credentials, or principal ids in responsibility metadata. */
export function requestNote(value: unknown, limit = 1000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = redactLine(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
    .replace(/\b((?:[\w.-]+[_-])?(?:token|password|passwd|secret|session[_-]pass|api[_-]?key|authorization|cookie))["']?\s*[:=]\s*(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1=[redacted]')
    .replace(/\b(?:rv_|aioc_|aios_)[\w.-]+/gi, '[redacted]'));
  if (!text) return undefined;
  return text.length > limit ? text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '') + '…' : text;
}

function clean(e: RequestHistoryEntry): RequestHistoryEntry {
  const by = requestNote(e.by, 128);
  const to = requestNote(e.to, 128);
  const reason = requestNote(e.reason, 128);
  const note = requestNote(e.note);
  return {
    at: Math.max(0, Math.min(Math.trunc(e.at), 253_402_300_799_999)),
    kind: e.kind,
    ...(by ? { by } : {}),
    ...(to ? { to } : {}),
    ...(reason ? { reason } : {}),
    ...(note ? { note } : {}),
  };
}

/** Keep the opening and the most recent changes. Repeated snapshots and reminders add nothing. */
export function appendHistory(previous: RequestHistory, entry: RequestHistoryEntry): RequestHistory {
  const e = clean(entry);
  const tail = previous.at(-1);
  if (tail && (tail.kind === 'answered' || tail.kind === 'expired' || tail.kind === 'cancelled')) return previous;
  if (tail?.kind === e.kind && tail.by === e.by && tail.to === e.to && tail.reason === e.reason) return previous;
  const history = [...previous, e];
  return history.length <= REQUEST_HISTORY_LIMIT ? history : [history[0]!, ...history.slice(1 - REQUEST_HISTORY_LIMIT)];
}

export function openedHistory(sessionKey: string, at: number): RequestHistory {
  return [clean({ kind: 'opened', at, by: sessionKey })];
}

export function readHistory(raw: string | null): RequestHistory | undefined {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed[0]?.kind !== 'opened') return;
    const rows = parsed.length > REQUEST_HISTORY_LIMIT ? [parsed[0], ...parsed.slice(1 - REQUEST_HISTORY_LIMIT)] : parsed;
    const valid = rows.filter((e) => e && Number.isFinite(e.at) && kinds.has(e.kind)).map(clean);
    return valid[0]?.kind === 'opened' ? valid : undefined;
  } catch {
    return;
  }
}

/** A revoked grant records its own findings before asynchronous cleanup. On reopen
 * fill in the actual destination, without copying the combined notes of earlier steps. */
export function passHistory(history: RequestHistory, pass: RequestPassUp, to?: string): RequestHistory {
  const tail = history.at(-1);
  if (tail?.kind === 'passed_up' && tail.by === requestNote(pass.by, 128) && tail.reason === pass.reason) {
    if (!tail.to && to) return [...history.slice(0, -1), clean({ ...tail, to })];
    return history;
  }
  return appendHistory(history, { ...pass, kind: 'passed_up', to });
}

export function finalHistory(history: RequestHistory, outcome: {
  state: RequestWaitState;
  settledAt: number;
  settledReason?: string;
  by?: ResolvedBy;
  decisionKind?: string;
  note?: string;
}): RequestHistory {
  const { state, settledAt: at, by, settledReason, decisionKind, note } = outcome;
  const kind = state === 'expired_parked' || by === 'timeout'
    ? 'expired' : state === 'withdrawn' ? 'cancelled' : 'answered';
  const actor = typeof by === 'object'
    ? by.kind === 'agent' ? by.session ?? 'agent' : by.kind
    : by ?? (state === 'default_assumed' ? 'default' : kind === 'expired' ? 'timeout' : undefined);
  // Agent attribution already lives in `by`. Keep the decision kind so even a
  // disconnected receipt distinguishes a deliberate decline from withdrawal.
  const reason = settledReason === 'appointed_agent' && decisionKind
    ? decisionKind : settledReason ?? (state === 'default_assumed' ? state : decisionKind);
  return appendHistory(history, { at, kind, by: actor, reason, note });
}
