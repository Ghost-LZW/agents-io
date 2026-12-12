import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChannelContext, HarnessEvent, InboundEnvelope, InboundItem, InputRecord, KernelContext, ReplyRoute, SessionEvent } from '@agents-io/protocol';
import { MailboxAdapter, resolveMailbox, type MailboxChannelEntry } from '../src/channel.js';
import { Mailbox } from '../src/mailbox.js';

/*
 * A mailbox over a fake kernel: an in-memory database, a session log the test writes turns into,
 * and an ingress that hands every emitted letter to the module's `onUndispatched` as the gateway
 * would (no default rule dispatches another party's DM). `redispatch` answers the deterministic
 * `<input>~r0` and records where it placed what.
 */

export const cleanups: (() => Promise<unknown> | unknown)[] = [];

export async function runCleanups(): Promise<void> {
  for (const c of cleanups.splice(0).reverse()) await c();
}

export const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'aio-mailbox-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

export async function until<T>(get: () => T | undefined | false | Promise<T | undefined | false>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

export interface Placed {
  env: InboundEnvelope;
  input: InputRecord;
  sessionKey: string;
  on: 'dispatch' | 'context';
  inputId: string;
}

/** One side: its mailbox, the fake kernel's records, and a turn the test plays in a session. */
export interface Side {
  box: Mailbox;
  adapter: MailboxAdapter;
  db: DatabaseSync;
  dir: string;
  placed: Placed[];
  emitted: InboundEnvelope[];
  logs: string[];
  /** Play a turn in `sessionKey` over `inputIds`: its events, then the module's `onTurnCompleted`. */
  turn(sessionKey: string, inputIds: string[], o?: { text?: string; status?: 'completed' | 'failed' | 'interrupted'; hop?: number }): string;
  /** A send on a mailbox route as the outbox would make it (`as` set: an agent's; `operationId` as the compositor names it). */
  send(route: ReplyRoute, text: string, o?: { as?: string | null; cause?: { hop: number; chain: string }; operationId?: string }): Promise<unknown>;
  /** How the fake kernel's `redispatch` answers: refuse the next `refuse` placings. */
  refuse: { next: number; tries: number };
  /** What `explain` answers for an input id (a deployment rule that took the letter); unset: no record. */
  explained: Map<string, { matched: { bindingId: string; source: string; on: string; sessionKey?: string }[] }>;
  /** Whether the ingress leaves emitted letters to `onUndispatched` (default true); false: a deployment rule took them. */
  undispatch: { on: boolean };
  /** How the fake kernel's outbound check answers (DL-6); default `allow`. */
  verdict: { next: 'allow' | 'deny' | { hold: true; reason?: string } };
  /** The sends the fake kernel's `hold` settled. */
  holds: { route: ReplyRoute; operationId: string; sessionKey: string; reason?: string }[];
  /** The URL of its listener. */
  url(): string;
  stop(): Promise<void>;
}

/** The token `s` presents to its pal `pal` (`<stateDir>/tokens.json`). */
export const tokenOf = (s: Side, pal: string): string => (JSON.parse(readFileSync(join(s.dir, 'state', 'tokens.json'), 'utf8')) as Record<string, string>)[pal]!;

export async function push(s: Side, token: string, events: unknown[]) {
  const r = await fetch(`${s.url()}/mailbox/v1/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ events }) });
  return { status: r.status, body: (await r.json()) as { results?: { state?: string; error?: { code: string; status: number } }[]; error?: { code: string } } };
}

let n = 0;

export async function side(entry: Partial<MailboxChannelEntry> = {}, o: { dir?: string; db?: DatabaseSync; ownerRoute?: ReplyRoute | null; owners?: string[]; ownerSession?: string; now?: () => number; holders?: Map<string, string> } = {}): Promise<Side> {
  const refuse = { next: 0, tries: 0 };
  const explained: Side['explained'] = new Map();
  const undispatch = { on: true };
  const verdict: Side['verdict'] = { next: 'allow' };
  const holds: Side['holds'] = [];
  const dir = o.dir ?? tmp();
  const db = o.db ?? new DatabaseSync(':memory:');
  const settings = resolveMailbox({ type: 'mailbox', listen: { host: '127.0.0.1', port: 0 }, ...entry });
  const logs: string[] = [];
  const adapter = new MailboxAdapter('me', settings, join(dir, 'state'), () => undefined);
  const rows = new Map<string, SessionEvent[]>();
  const append = (sessionKey: string, e: Partial<HarnessEvent> & { body: HarnessEvent['body'] }) => {
    const list = rows.get(sessionKey) ?? [];
    rows.set(sessionKey, list);
    list.push({ v: 1, ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', harness: 'fake', generation: 1, visibility: 'operators', sessionKey, seq: list.length + 1, ...e } as SessionEvent);
  };
  const placed: Placed[] = [];
  const emitted: InboundEnvelope[] = [];
  const hops = new Map<string, number>();
  let box: Mailbox;
  const kernel = {
    id: 'mailbox',
    db,
    log: (_l: string, m: string) => void logs.push(m),
    events: (k: string, from = 0) => (rows.get(k) ?? []).filter((e) => e.seq > from),
    head: (k: string) => rows.get(k)?.length ?? 0,
    owner: () => ({ principals: o.owners ?? ['fake:alice'], ...(o.ownerSession ? { sessionKey: o.ownerSession } : {}) }),
    ownerRoute: () => o.ownerRoute ?? null,
    sessions: {
      agentOf: () => 'default',
      roles: () => Array.from(o.holders?.keys() ?? [], label => ({ label, machine: 'local' })),
      roleHolder: (label: string) => o.holders?.get(label),
    },
    agents: { names: () => ['default', 'helper'] },
    stopping: () => false,
    outbound: async () => verdict.next,
    hold: (route: ReplyRoute, a: { operationId: string; sessionKey: string; reason?: string }) => {
      holds.push({ route, ...a });
      return { status: 'held' as const };
    },
    causeOf: (k: string, turnId: string) => (hops.has(`${k}/${turnId}`) ? { hop: hops.get(`${k}/${turnId}`)! + 1, chain: `chain-${turnId}` } : undefined),
    explain: (inputId: string) => (explained.has(inputId) ? { ok: true, value: { inputId, tableVersions: [], ...explained.get(inputId)! } } : { ok: false, code: 'unknown_input', message: 'no record' }),
    redispatch: async (item: InboundItem, r: { session?: { key: string } | { role: string } | string; on?: 'dispatch' | 'context' }) => {
      refuse.tries++;
      if (refuse.next > 0) {
        refuse.next--;
        return { ok: false as const, code: 'refused', message: 'agent_unavailable: the harness did not start' };
      }
      const sessionKey = typeof r.session !== 'object' ? 'x' : 'key' in r.session ? r.session.key : o.holders!.get(r.session.role)!;
      const inputId = `${item.input.inputId}~r${item.cursor}`;
      const dup = placed.some((p) => p.inputId === inputId);
      if (!dup) {
        placed.push({ env: item.envelope, input: item.input, sessionKey, on: r.on ?? 'dispatch', inputId });
        append(sessionKey, { body: { t: 'input.admitted', inputId, disposition: r.on === 'context' ? 'observe_only' : 'new_turn' } });
      }
      return { ok: true as const, sessionKey, inputId };
    },
  } as unknown as KernelContext;
  // The ingress, as far as the mailbox sees it: every letter left undispatched, handed to the hook.
  const ctx = {
    account: 'me',
    config: undefined,
    signal: new AbortController().signal,
    log: () => undefined,
    emit: async (env: InboundEnvelope) => {
      emitted.push(env);
      const input: InputRecord = {
        inputId: `in_${env.id}`,
        origin: { kind: 'agent', principal: { id: env.sender.declared!, labels: ['agent'] }, evidence: 'platform_signed', declared: env.sender.declared!, via: `mailbox:me:${env.conversation.id}`, adapter: 'mailbox' },
        content: env.content,
        replyRoute: env.replyRoute,
        channelRef: `channel:mailbox/${env.id}`,
        channelContext: { ...env.context, senderId: env.sender.channelUserId },
      };
      if (undispatch.on) await box.undispatched({ env, origin: input.origin, input });
      return { accepted: true, inputId: input.inputId };
    },
  } as unknown as ChannelContext;
  void adapter.start(ctx);
  box = new Mailbox(kernel, adapter, { now: o.now ?? Date.now, backoff: { firstMs: 30, maxMs: 200 }, pollWaitS: 1, wrongCodeDelayMs: 10 });
  await box.start();
  const turn: Side['turn'] = (sessionKey, inputIds, t = {}) => {
    const turnId = `turn_${++n}`;
    hops.set(`${sessionKey}/${turnId}`, t.hop ?? 1);
    append(sessionKey, { turnId, body: { t: 'turn.started', turnId, inputIds, replyRoute: null } });
    if (t.text !== undefined) append(sessionKey, { turnId, body: { t: 'text.snapshot', text: t.text, final: true } });
    append(sessionKey, { turnId, body: { t: 'turn.completed', turnId, status: t.status ?? 'completed' } });
    box.turnCompleted({ sessionKey, turnId, status: t.status ?? 'completed' });
    return turnId;
  };
  let stopped = false;
  const s: Side = {
    box,
    adapter,
    db,
    dir,
    placed,
    emitted,
    logs,
    turn,
    refuse,
    explained,
    undispatch,
    verdict,
    holds,
    send: (route, text, x = {}) => adapter.send(route, { text }, { operationId: x.operationId ?? `op_${++n}`, ...(x.as === null ? {} : { as: x.as ?? 'session:mailbox:x' }), ...(x.cause ? { cause: x.cause } : {}) }),
    url: () => (box.status() as { url: string }).url,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await box.stop();
    },
  };
  cleanups.push(() => s.stop());
  return s;
}

/** Pair two sides: `a` invites, `b` joins, `a` approves. Answers the pal ids each side gave the other. */
export async function paired(a: Side, b: Side, mode?: string): Promise<{ aSeesB: string; bSeesA: string }> {
  a.box.name('Alice', 'Release manager');
  b.box.name('Bob', 'Docs');
  const { link } = await a.box.invite(false);
  const j = await b.box.join(link);
  const r = await a.box.approve(j.request, mode ? { mode } : {});
  await until(() => b.box.pals().pals.find((p) => p.id === j.pal.id && p.state === 'approved'));
  return { aSeesB: r.pal.id, bSeesA: j.pal.id };
}
