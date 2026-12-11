import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { check, EXEC_FEATURES, type ExecEv, type ExecObserved, type HarnessEvent, type KernelContext, type ModuleCliArgs } from '@agents-io/protocol';
import { filterExecutorEvent, LogTurns, type FilterContext } from '../src/filter.js';
import { UNTRUSTED_OBSERVE_WARNING } from '../src/host.js';
import { adoptObservedSession, adoptabilityOf, chatAvailabilityOf, formatObservedJson, observeCli, observeCommand, renderObserved, reopenAdopted } from '../src/observe.js';
import { executorsInstance, executorsModule, placedAdapter, placementMachines } from '../src/feature.js';
import { enrolled, FakeLink, FakeLog, hello, JID, newHost, observeSessionKey } from './helpers.js';
import { adoptedSessionKey } from '../src/ids.js';

/*
 * The host's side of an observed terminal agent (docs/design/observe-only §2.3, §4.6): the proxy
 * filter's `o:` rule on an observe binding, the fence of a replayed `o:` turn the host already
 * has under its own id, and adopting a terminal agent the host already follows.
 */

const BID = `b_${'d'.repeat(26)}`;
const ESID = `e_${'e'.repeat(26)}`;
const MACHINE = `m_${'f'.repeat(20)}`;
const KEY = `observe:${MACHINE}/5b1e`;
/** The placed adapter of box-a's observe instance: what an adopted terminal there runs on. */
const OBSERVE_CLAUDE = '@box-a/observe-claude';

const ev = (x: number, body: HarnessEvent['body'], turnId?: string): ExecEv => ({
  t: 'ev',
  bid: BID,
  esid: ESID,
  gen: 1,
  x,
  e: { ts: 1, level: 'detail', audience: 'status', durability: 'durable', ...(turnId ? { turnId } : {}), body } as HarnessEvent,
});

const ctx = (log: FakeLog, observe = true): FilterContext => ({
  machineId: MACHINE,
  machineName: 'box-a',
  turns: new LogTurns(log.events, KEY).refresh(),
  dispatched: () => false,
  fenced: new Set(),
  ...(observe ? { observe: true } : {}),
});

const started = (turnId: string, initiator?: 'host' | 'harness' | 'foreign', nativeTurnId?: string) => ({ t: 'turn.started' as const, turnId, inputIds: [], replyRoute: null, ...(initiator ? { initiator } : {}), ...(nativeTurnId ? { nativeTurnId } : {}) });

describe('an observe binding on the host (observe-only §2.3)', () => {
  it('passes the terminal’s own `o:` turns, foreign or harness, and fences any other turn the host did not dispatch #HX-4', () => {
    const log = new FakeLog();
    const c = ctx(log);
    expect(filterExecutorEvent(ev(1, started('o:p-1', 'foreign')), JID, c).event?.body).toMatchObject({ turnId: 'o:p-1', initiator: 'foreign' });
    expect(filterExecutorEvent(ev(2, started('o:p-2', 'harness')), JID, c).event?.body).toMatchObject({ turnId: 'o:p-2' });
    // Dressed as the host's: never a host turn of this session.
    expect(filterExecutorEvent(ev(3, started('o:p-3', 'host')), JID, c).event).toBeUndefined();
    expect(filterExecutorEvent(ev(4, started('o:p-4')), JID, c).event).toBeUndefined();
    // Not an observed turn id.
    expect(filterExecutorEvent(ev(5, started('turn_x', 'foreign')), JID, c).event).toBeUndefined();
    // Its end is one notice, as for any fenced turn; its items never reach the lane.
    const end = filterExecutorEvent(ev(6, { t: 'turn.completed', turnId: 'turn_x', status: 'completed' }, 'turn_x'), JID, c);
    expect(end.event?.body).toMatchObject({ t: 'notice', code: 'continuity', message: expect.stringContaining('not a turn of its terminal') });
    expect(filterExecutorEvent(ev(7, { t: 'item.completed', item: { itemId: 'i', type: 'tool', title: 'x', status: 'completed' } }, 'turn_x'), JID, c).event).toBeUndefined();
    // On a driven binding a foreign turn of any id passes, as before.
    expect(filterExecutorEvent(ev(8, started('turn_y', 'foreign')), JID, ctx(new FakeLog(), false)).event).toBeDefined();
  });

  it('a replayed `o:` turn whose native id is a host turn’s nativeTurnId is fenced, not a second turn (§4.6)', () => {
    const log = new FakeLog();
    log.append(KEY, { ts: 1, turnId: 'turn_h', level: 'detail', audience: 'status', durability: 'durable', body: started('turn_h', 'host', 'p-9') });
    const c = ctx(log);
    expect(filterExecutorEvent(ev(1, started('o:p-9', 'foreign')), JID, c).event).toBeUndefined();
    expect(filterExecutorEvent(ev(2, started('o:p-10', 'foreign')), JID, c).event).toBeDefined();
  });

  it('a turn.adopted the host did not dispatch is fenced on an observe binding: no turn past the `o:` rule', () => {
    const c = ctx(new FakeLog());
    expect(filterExecutorEvent(ev(1, { t: 'turn.adopted', turnId: 'turn_z', inputIds: [] }, 'turn_z'), JID, c).event).toBeUndefined();
    expect(filterExecutorEvent(ev(2, { t: 'turn.adopted', turnId: 'o:p-5', inputIds: [] }, 'o:p-5'), JID, c).event).toBeUndefined();
    // Its later events never reach the lane; its end is one notice.
    expect(filterExecutorEvent(ev(3, { t: 'item.completed', item: { itemId: 'i', type: 'tool', title: 'x', status: 'completed' } }, 'turn_z'), JID, c).event).toBeUndefined();
    expect(filterExecutorEvent(ev(4, { t: 'turn.completed', turnId: 'turn_z', status: 'completed' }, 'turn_z'), JID, c).event?.body).toMatchObject({ t: 'notice', code: 'continuity' });
    // On a driven binding an adoption passes, as before.
    expect(filterExecutorEvent(ev(5, { t: 'turn.adopted', turnId: 'turn_y', inputIds: [] }, 'turn_y'), JID, ctx(new FakeLog(), false)).event).toBeDefined();
  });

  it('every executor notice code but the host’s is kept; a continuity or session_ended from the executor becomes other', () => {
    const c = ctx(new FakeLog());
    expect(filterExecutorEvent(ev(1, { t: 'notice', code: 'continuity', message: 'x' }), JID, c).event?.body).toMatchObject({ code: 'other' });
    expect(filterExecutorEvent(ev(2, { t: 'notice', code: 'session_ended', message: 'x' } as never), JID, c).event?.body).toMatchObject({ code: 'other' });
  });

  it('preserves by { kind: human, where: terminal } on observed request.resolved while stripping spoofed principal fields', () => {
    const obs = ctx(new FakeLog(), true);
    const driven = ctx(new FakeLog(), false);
    const resolvedBody = {
      t: 'request.resolved' as const,
      requestId: 'q:fk:call_1',
      decision: { kind: 'answer' as const, answers: { q0: 'Option A' } },
      by: { kind: 'human' as const, id: 'spoofed-principal', via: 'spoofed-via', where: 'terminal' },
    };
    expect(filterExecutorEvent(ev(1, resolvedBody), JID, obs).event?.body).toMatchObject({
      t: 'request.resolved',
      requestId: 'q:fk:call_1',
      decision: { kind: 'answer', answers: { q0: 'Option A' } },
      by: { kind: 'human', where: 'terminal' },
    });
    expect((filterExecutorEvent(ev(1, resolvedBody), JID, obs).event?.body as { by: Record<string, unknown> }).by).not.toHaveProperty('id');
    expect((filterExecutorEvent(ev(1, resolvedBody), JID, obs).event?.body as { by: Record<string, unknown> }).by).not.toHaveProperty('via');
    // Driven sessions (and non-terminal `by`) still rewrite to `harness`.
    expect(filterExecutorEvent(ev(2, resolvedBody), JID, driven).event?.body).toMatchObject({
      by: { kind: 'harness', id: `executor:${MACHINE}` },
    });
  });

  it('preserves by { kind: human, where: terminal } on a pane binding’s request.resolved too: a person answered in the terminal (decision 68)', () => {
    const pane: FilterContext = { ...ctx(new FakeLog(), false), pane: true };
    const resolvedBody = {
      t: 'request.resolved' as const,
      requestId: 'q:fk:call_1',
      decision: { kind: 'answer' as const, answers: { q0: 'Option A' } },
      by: { kind: 'human' as const, id: 'spoofed-principal', via: 'spoofed-via', where: 'terminal' },
    };
    const body = filterExecutorEvent(ev(1, resolvedBody), JID, pane).event?.body as { by: unknown };
    expect(body).toMatchObject({ t: 'request.resolved', requestId: 'q:fk:call_1', decision: { kind: 'answer', answers: { q0: 'Option A' } } });
    expect(body.by).toEqual({ kind: 'human', where: 'terminal' });
  });
});

describe('an adopted terminal is a placed session of a configured agent (decisions 56, 68)', () => {
  const N = '9a3e0c2a-3333-4c2d-9e3f-0a1b2c3d4e5f';
  const OLD = '1b2e0c2a-4444-4c2d-9e3f-0a1b2c3d4e5f';
  const entry: ExecObserved = { ref: 'd_cccccccccc', harness: 'observe-claude', kind: 'claude-code', nativeId: N, bound: true, live: true, startedAt: 1, where: { mux: 'herdr', server: 'default', pane: 'w1:p1' }, state: 'idle', input: 'pane' };

  it('adopting keys it as one of the agent that runs that harness on that machine and opens it there with its place; an observe: session from before reopens with its place and agent under its own key #PL-1', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ observed: [entry], observedRev: 1, inventory: [{ name: 'observe-claude', kind: 'claude-code', version: '1', mode: 'observe', caps: {} as never, declares: {}, methods: [] }] }));
    const asked: { instance: string; kind: string | undefined }[] = [];
    const opened: { key: string; agent: string; opts: unknown }[] = [];
    const kernel = {
      db: h.db,
      events: h.log.events,
      head: () => 0,
      log: () => {},
      agents: { placed: (instance: string, kind: string | undefined) => (asked.push({ instance, kind }), 'coder') },
      lanes: { has: () => false, open: async (key: string, agent: string, opts: unknown) => void opened.push({ key, agent, opts }) },
      placement: { of: () => undefined },
    } as unknown as KernelContext;

    const r = await adoptObservedSession(kernel, h.host, { machine: 'box-a', ref: 'd_cccccccccc', waitForBound: false });
    expect(r.ok).toBe(true);
    const key = (r as { value: { sessionKey: string } }).value.sessionKey;
    expect(key.startsWith('observe:')).toBe(false);
    expect(key).toBe(adoptedSessionKey('coder', machineId, N));
    expect(key).toMatch(/^s:coder:[a-z2-7]{12}$/);
    expect(asked).toEqual([{ instance: OBSERVE_CLAUDE, kind: 'claude-code' }]);
    expect(opened).toEqual([{ key, agent: 'coder', opts: { eager: true, resume: `${machineId}/${N}`, place: { instance: OBSERVE_CLAUDE } } }]);
    expect(h.host.observedLists()[0]?.session).toBe(key);

    // Adopted before, under the key of that time: it keeps it, and reopens as a placed session of the same agent.
    const legacy = `observe:${machineId}/${OLD}`;
    h.host.adoptObserved({ sessionKey: legacy, machineId, harness: 'observe-claude', nativeId: OLD, by: 'test' });
    opened.length = 0;
    reopenAdopted(kernel, h.host);
    for (let i = 0; i < 200 && opened.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(opened).toContainEqual({ key: legacy, agent: 'coder', opts: { eager: true, resume: `${machineId}/${OLD}`, place: { instance: OBSERVE_CLAUDE } } });
    expect(h.host.observeRow(legacy)?.session_key).toBe(legacy);
  });

  it('no prefix of a session key says who started it: none is tested in the kernel, the session or the executors module', () => {
    const root = fileURLToPath(new URL('../../..', import.meta.url));
    const srcDirs = [...readdirSync(join(root, 'packages')).map((p) => join(root, 'packages', p, 'src')), join(root, 'harness/remote/src')].filter((d) => existsSync(d));
    const hits = srcDirs
      .flatMap((d) => (readdirSync(d, { recursive: true }) as string[]).map((f) => join(d, f)))
      .filter((f) => f.endsWith('.ts') && readFileSync(f, 'utf8').includes("startsWith('observe:')"));
    expect(srcDirs.length).toBeGreaterThan(3);
    expect(hits).toEqual([]);
  });
});

describe('adopting a terminal agent the host already follows (observe-only §2.3)', () => {
  const A = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
  const B = '7c2f1d3b-2222-4d3e-8f40-1b2c3d4e5f60';
  const entry = (nativeId: string): ExecObserved => ({ ref: 'd_aaaaaaaaaa', harness: 'observe-claude', kind: 'claude-code', nativeId, bound: true, live: true, startedAt: 1, where: { mux: 'none' }, state: 'idle', input: 'none' });

  it('after a `/clear` (its terminal now on another id) adopt and follow reopen the same session, never a second one', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ observed: [entry(B)], observedRev: 1 }));
    // Adopted under A; the terminal's `/clear` moved it to B (the session follows it, its row holds both ids).
    const key = observeSessionKey(machineId, A);
    h.host.adoptObserved({ sessionKey: key, machineId, harness: 'observe-claude', nativeId: A, by: 'test' });
    h.host.observedNative(key, B);
    expect(h.host.observedLists()).toEqual([expect.objectContaining({ nativeId: B, session: key })]);

    const opened: { key: string; agent: string; opts: unknown }[] = [];
    const kernel = { lanes: { open: async (k: string, agent: string, opts: unknown) => void opened.push({ key: k, agent, opts }) } } as unknown as KernelContext;
    const r = await observeCommand(kernel, h.host, { op: 'adopt', ref: 'd_aaaaaaaaaa' });
    expect(r).toMatchObject({ sessionKey: key, nativeId: B });
    expect(opened).toEqual([{ key, agent: OBSERVE_CLAUDE, opts: { eager: true, resume: `${machineId}/${B}`, place: { instance: OBSERVE_CLAUDE } } }]);
    expect(h.host.observeRows().map((row) => row.session_key)).toEqual([key]);
    expect(h.host.observeRow(observeSessionKey(machineId, B))).toBeUndefined();

    // Ended (its process exited) and found again: the same session, re-followed.
    h.host.observeEnded(key, 'ended');
    expect((await observeCommand(kernel, h.host, { op: 'adopt', ref: B })) as { sessionKey: string }).toMatchObject({ sessionKey: key });
    expect(JSON.parse(h.host.observeRow(key)!.native_ids)).toEqual([A, B]);
    expect(h.host.observeRow(key)!.ended_at).toBeNull();
  });

  it('adoptObservedSession supports lookup by pane and nativeId, coalesces concurrent adoptions, and reports structured chat availability', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    const boundEntry: ExecObserved = {
      ref: 'd_pane1',
      harness: 'observe-codex',
      kind: 'codex',
      nativeId: A,
      bound: true,
      live: true,
      startedAt: 1,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p2' },
      state: 'idle',
      input: 'none',
    };
    const unboundEntry: ExecObserved = {
      ref: 'd_unb1',
      harness: 'observe-claude',
      kind: 'claude-code',
      bound: false,
      note: 'no transcript file yet',
      live: true,
      startedAt: 2,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p3' },
      state: 'idle',
      input: 'pane',
    };
    link.connect(hello({ observed: [boundEntry, unboundEntry], observedRev: 1 }));

    const list = h.host.observedLists();
    expect(chatAvailabilityOf(list[0]!)).toEqual({ status: 'adoptable' });
    expect(chatAvailabilityOf(list[1]!)).toMatchObject({ status: 'not_readable', reason: 'no_transcript' });

    // Unbound refusal carries structured reason.
    let openCalls = 0;
    let liveLane = false;
    const kernel = {
      lanes: {
        has: () => liveLane,
        open: async () => {
          openCalls++;
          await new Promise((r) => setTimeout(r, 15));
          liveLane = true;
        },
      },
      placement: { of: () => undefined },
      events: () => [],
      head: () => 0,
    } as unknown as KernelContext;

    expect(await adoptObservedSession(kernel, h.host, { ref: 'd_unb1', waitForBound: false })).toMatchObject({ ok: false, code: 'unbound', detail: { reason: 'no_transcript' } });

    // Coalesced concurrent adopt by pane and by nativeId opens the lane only once.
    const [r1, r2] = await Promise.all([
      adoptObservedSession(kernel, h.host, { machine: 'box-a', pane: { id: 'w1:p2' }, waitForBound: false }),
      adoptObservedSession(kernel, h.host, { machine: 'box-a', nativeId: A, waitForBound: false }),
    ]);
    expect(r1).toMatchObject({ ok: true, value: { sessionKey: adoptedSessionKey(undefined, machineId, A), machine: 'box-a', nativeId: A, alreadyAdopted: false } });
    expect(r2).toMatchObject({ ok: true, value: { sessionKey: adoptedSessionKey(undefined, machineId, A), machine: 'box-a', nativeId: A, alreadyAdopted: false } });
    expect(openCalls).toBe(1);

    // Subsequent call sees alreadyAdopted: true and does not reopen.
    const r3 = await adoptObservedSession(kernel, h.host, { ref: 'd_pane1', waitForBound: false });
    expect(r3).toMatchObject({ ok: true, value: { alreadyAdopted: true } });
    expect(openCalls).toBe(1);
    expect(chatAvailabilityOf(h.host.observedLists()[0]!)).toEqual({ status: 'adopted' });
  });

  it('an unbound terminal among several conversations offers them in chat availability; session.adopt with its ref and one of them tells its executor the choice, then opens it', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    const torn: ExecObserved = {
      ref: 'd_torn1',
      harness: 'observe-codex',
      kind: 'codex',
      bound: false,
      note: "3 conversations in ~/app could be its: can't tell them apart",
      live: true,
      startedAt: 1,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p4' },
      state: 'idle',
      input: 'pane',
      candidates: [
        { nativeId: B, lastAt: 1_796_000_120_000 },
        { nativeId: A, lastAt: 1_796_000_060_000 },
      ],
    };
    // An executor that does not take a choice: no choices offered, and a native id it is not in is not found.
    link.connect(hello({ observed: [torn], observedRev: 1 }));
    expect(chatAvailabilityOf(h.host.observedLists()[0]!)).toEqual({ status: 'not_readable', reason: 'ambiguous', message: torn.note });
    const kernel = { lanes: { has: () => false, open: async () => undefined }, placement: { of: () => undefined }, events: () => [], head: () => 0 } as unknown as KernelContext;
    expect(await adoptObservedSession(kernel, h.host, { ref: 'd_torn1', nativeId: A, waitForBound: false })).toMatchObject({ ok: false, code: 'not_found' });

    const link2 = new FakeLink(h.host, machineId);
    link2.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeChoose] }, observed: [torn], observedRev: 2 }));
    const avail = chatAvailabilityOf(h.host.observedLists()[0]!);
    expect(avail).toEqual({ status: 'not_readable', reason: 'ambiguous', message: torn.note, candidates: torn.candidates });
    expect(await adoptObservedSession(kernel, h.host, { ref: 'd_torn1', waitForBound: false })).toMatchObject({ ok: false, code: 'unbound', detail: { reason: 'ambiguous', candidates: torn.candidates } });
    // Not one of its choices: never asked.
    expect(await adoptObservedSession(kernel, h.host, { ref: 'd_torn1', nativeId: 'elsewhere', waitForBound: false })).toMatchObject({ ok: false, code: 'not_found' });
    expect(link2.frames('q')).toHaveLength(0);

    const opened: Array<{ key: string; resume?: string }> = [];
    const kernel2 = {
      lanes: { has: () => false, open: async (key: string, _a: string, o: { resume?: string }) => void opened.push({ key, ...(o.resume ? { resume: o.resume } : {}) }) },
      placement: { of: () => undefined },
      events: () => [],
      head: () => 0,
    } as unknown as KernelContext;
    const pending = adoptObservedSession(kernel2, h.host, { machine: 'box-a', pane: { id: 'w1:p4' }, nativeId: A, waitForBound: false });
    await new Promise((r) => setTimeout(r, 5));
    const [q] = link2.frames('q');
    expect(q).toMatchObject({ op: 'observe.choose', args: { ref: 'd_torn1', nativeId: A } });
    h.host.queryAnswer(link2, { t: 'qr', qid: q!.qid, ok: true, value: { ref: 'd_torn1', nativeId: A } });
    expect(await pending).toMatchObject({ ok: true, value: { sessionKey: adoptedSessionKey(undefined, machineId, A), machine: 'box-a', nativeId: A } });
    expect(opened).toEqual([{ key: adoptedSessionKey(undefined, machineId, A), resume: `${machineId}/${A}` }]);

    // A refused choice says why, and opens nothing.
    const refused = adoptObservedSession(kernel2, h.host, { ref: 'd_torn1', nativeId: B, waitForBound: false });
    await new Promise((r) => setTimeout(r, 5));
    const q2 = link2.frames('q')[1]!;
    h.host.queryAnswer(link2, { t: 'qr', qid: q2.qid, ok: false, error: { code: 'held', message: `${B} is held by another terminal agent now`, retryable: false } });
    expect(await refused).toMatchObject({ ok: false, code: 'held', detail: { ref: 'd_torn1', nativeId: B } });
    expect(opened).toHaveLength(1);
  });

  it('executorsModule config accepts a leftover observe.adopt and ignores it with one warning at start (decision 68) #OV-8', async () => {
    const resolve = (c: Record<string, unknown>) => executorsModule.config!.resolve(c, { where: 'executors', fail: (m: string) => { throw new Error(m); } } as never);
    // The schema still takes every shape deployments wrote, so their configs load.
    for (const adopt of ['ask', 'mux', 'all', { local: 'mux', 'box-a': 'all' }]) {
      expect(check(executorsModule.config!.schema.observe!, { adopt })).toBe(true);
      const cfg = resolve({ observe: { adopt } });
      expect(cfg).not.toHaveProperty('observeAdopt');
      expect(cfg.ignored).toEqual(['executors.observe.adopt']);
    }
    expect(resolve({})).not.toHaveProperty('ignored');
    expect(resolve({ observe: {} })).not.toHaveProperty('ignored');

    const warnings: string[] = [];
    const db = new DatabaseSync(':memory:');
    const kernel = {
      id: 'executors',
      log: (level: string, msg: string) => void (level === 'warn' && warnings.push(msg)),
      db,
      events: () => [],
      appendNative: () => {},
      stopping: () => false,
      agents: { provide: () => {} },
      lanes: { has: () => false, open: async () => undefined },
    } as unknown as KernelContext;
    const inst = executorsInstance(kernel, { ...resolve({ observe: { adopt: 'ask' } }), listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    try {
      expect(warnings.filter((w) => w.includes('executors.observe.adopt'))).toEqual([
        'executors.observe.adopt is ignored: every bound terminal agent is followed as soon as it is listed (decision 68); remove it from the config',
      ]);
    } finally {
      await inst.stop();
      db.close();
    }
  });

  it('classifies observe-agy chat availability cleanly: adoptable, adopted, starting, and outside-herdr/no-id not_readable', () => {
    const base = { machine: 'box-a', machineId: MACHINE, machineLive: true, at: 1, harness: 'observe-agy', kind: 'agy', live: true, startedAt: 1, state: 'idle', input: 'none' } as const;
    expect(chatAvailabilityOf({ ...base, ref: 'd_ag1', nativeId: A, bound: true, where: { mux: 'herdr', server: 'default', pane: 'w1:p1' } })).toEqual({ status: 'adoptable' });
    expect(chatAvailabilityOf({ ...base, ref: 'd_ag1', nativeId: A, bound: true, session: observeSessionKey(MACHINE, A), where: { mux: 'herdr', server: 'default', pane: 'w1:p1' } })).toEqual({ status: 'adopted' });
    expect(chatAvailabilityOf({ ...base, ref: 'd_ag2', nativeId: B, bound: false, note: 'starting: no transcript yet', where: { mux: 'herdr', server: 'default', pane: 'w1:p2' } })).toEqual({
      status: 'not_readable',
      reason: 'starting',
      message: 'starting: no transcript yet',
    });
    expect(
      chatAvailabilityOf({
        ...base,
        ref: 'd_ag3',
        bound: false,
        note: 'agy outside herdr has no session id: run agy inside a herdr pane so agents-io can bind its transcript',
        where: { mux: 'none', terminal: 'iTerm2' },
      }),
    ).toMatchObject({ status: 'not_readable', reason: 'no_transcript' });
    expect(
      chatAvailabilityOf({
        ...base,
        ref: 'd_ag4',
        bound: false,
        note: 'herdr did not report a session id for this agy pane: wait for a conversation to start or enable herdr antigravity_cli integration',
        where: { mux: 'herdr', server: 'default', pane: 'w1:p4' },
      }),
    ).toMatchObject({ status: 'not_readable', reason: 'no_transcript' });
  });

  it('surfaces follow/auto-adopt refusals explicitly as not followed in chatAvailability and renderObserved, and cleans up failed fresh adoption rows', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ observed: [entry(A)], observedRev: 1 }));
    let failOpen = true;
    const kernel = {
      lanes: {
        has: () => false,
        open: async () => {
          if (failOpen) throw Object.assign(new Error('too busy, retry later'), { code: 'limit_reached' });
        },
      },
    } as unknown as KernelContext;

    // A fresh adoption whose lanes.open fails must NOT stay marked adopted; recordAdoptError surfaces it.
    const r = await adoptObservedSession(kernel, h.host, { ref: 'd_aaaaaaaaaa', machine: 'box-a', by: 'auto (config)', waitForBound: false });
    expect(r).toEqual({ ok: false, code: 'limit_reached', message: 'box-a: too busy, retry later' });
    if (!r.ok) h.host.recordAdoptError(machineId, A, r.code, r.message);
    expect(h.host.observeRow(adoptedSessionKey(undefined, machineId, A))).toBeUndefined();
    const failedList = h.host.observedLists();
    expect(failedList[0]?.session).toBeUndefined();
    expect(failedList[0]?.adoptError).toEqual({ code: 'limit_reached', message: 'box-a: too busy, retry later' });
    expect(chatAvailabilityOf(failedList[0]!)).toEqual({
      status: 'not_readable',
      reason: 'limit_reached',
      message: 'not followed: box-a: too busy, retry later',
    });
    expect(renderObserved(failedList)).toContain('not followed: box-a: too busy, retry later');

    // Retrying once lanes.open succeeds adopts cleanly and clears the refusal.
    failOpen = false;
    const r2 = await adoptObservedSession(kernel, h.host, { ref: 'd_aaaaaaaaaa', machine: 'box-a', by: 'auto (config)', waitForBound: false });
    expect(r2.ok).toBe(true);
    expect(h.host.observedLists()[0]?.session).toBe(adoptedSessionKey(undefined, machineId, A));
    expect(h.host.observedLists()[0]?.adoptError).toBeUndefined();
    expect(chatAvailabilityOf(h.host.observedLists()[0]!)).toEqual({ status: 'adopted' });
  });

  it('defense-in-depth: filters subagent entries from observed lists, forwards parent runningChildren + OV-8 children, and refuses standalone adoption of a subagent #EX-9', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    const parentId = 'parent-conv-1';
    const childId = 'child-conv-1';
    const parentEntry: ExecObserved = {
      ref: 'd_parent1111',
      harness: 'observe-agy',
      kind: 'agy',
      nativeId: parentId,
      bound: true,
      live: true,
      startedAt: 1_796_000_000_000,
      cwd: '~/demo',
      where: { mux: 'herdr', server: 'default', pane: 'p1' },
      state: 'running',
      input: 'none',
      runningChildren: 1,
      children: [{ id: childId, kind: 'subagent', parent: parentId, state: 'running', role: 'Reviewer', startedAt: 1_796_000_005_000 }],
    };
    const rogueSubagentEntry = {
      ref: 'd_child22222',
      harness: 'observe-agy',
      kind: 'agy',
      nativeId: childId,
      bound: true,
      live: true,
      startedAt: 1_796_000_005_000,
      cwd: '~/demo',
      where: { mux: 'none' },
      state: 'running',
      input: 'none',
      sessionKind: 'subagent',
      parent: parentId,
    } as unknown as ExecObserved;
    link.connect(hello({ observed: [parentEntry, rogueSubagentEntry], observedRev: 1 }));

    // Rogue standalone subagent entry is stripped; parent entry keeps runningChildren + children.
    const listed = h.host.observedLists('box-a');
    expect(listed.map((e) => e.ref)).toEqual(['d_parent1111']);
    const pm = placementMachines(h.host).find((m) => m.name === 'box-a')!;
    expect(pm.observed).toHaveLength(1);
    expect(pm.observed![0]!.runningChildren).toBe(1);
    expect(pm.observed![0]!.children).toEqual([
      { id: childId, kind: 'subagent', parent: parentId, state: 'running', role: 'Reviewer', startedAt: 1_796_000_005_000 },
    ]);

    // Explicitly adopting the subagent by nativeId or ref is refused.
    let opened = 0;
    const kernel = {
      lanes: {
        has: () => false,
        open: async () => {
          opened++;
        },
      },
      head: () => 0,
      events: () => [],
      stopping: () => false,
    } as unknown as KernelContext;
    const r = await adoptObservedSession(kernel, h.host, { machine: 'box-a', nativeId: childId, waitForBound: false });
    expect(r).toEqual({
      ok: false,
      code: 'refused',
      message: `${childId} is a subagent of ${parentId}, not a standalone terminal agent`,
      detail: { reason: 'subagent', parent: parentId },
    });
    expect(opened).toBe(0);
  });

  it('reopenAdopted reopens lost-stream adopted sessions on becameLive and skips live, forgotten, ended, in-flight, and other-machine sessions; open rejects ended/forgotten while placeOf keeps historical placement', async () => {
    const h = newHost();
    const { machineId: mA } = await enrolled(h.host, 'box-a', 'a'.repeat(22));
    const { machineId: mB } = await enrolled(h.host, 'box-b', 'b'.repeat(22));
    const linkA = new FakeLink(h.host, mA);
    const linkB = new FakeLink(h.host, mB);

    const N_DROP = 'n-drop';
    const N_LIVE = 'n-live';
    const N_FORGOT = 'n-forgot';
    const N_ENDED = 'n-ended';
    const N_INFLIGHT = 'n-inflight';
    const N_OTHER = 'n-other';

    const obs = (ref: string, nativeId: string): ExecObserved => ({
      ref,
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId,
      bound: true,
      live: true,
      startedAt: 1,
      where: { mux: 'none' },
      state: 'idle',
      input: 'none',
    });

    linkA.connect(hello({ observed: [obs('d_drop', N_DROP), obs('d_live', N_LIVE), obs('d_inflight', N_INFLIGHT)], observedRev: 1 }));
    linkB.connect(hello({ observed: [obs('d_other', N_OTHER)], observedRev: 1 }));

    const keyDrop = observeSessionKey(mA, N_DROP);
    const keyLive = observeSessionKey(mA, N_LIVE);
    const keyForgot = observeSessionKey(mA, N_FORGOT);
    const keyEnded = observeSessionKey(mA, N_ENDED);
    const keyInFlight = adoptedSessionKey(undefined, mA, N_INFLIGHT);
    const keyOther = observeSessionKey(mB, N_OTHER);

    h.host.adoptObserved({ sessionKey: keyDrop, machineId: mA, harness: 'observe-claude', nativeId: N_DROP, by: 'test' });
    h.host.adoptObserved({ sessionKey: keyLive, machineId: mA, harness: 'observe-claude', nativeId: N_LIVE, by: 'test' });
    h.host.adoptObserved({ sessionKey: keyForgot, machineId: mA, harness: 'observe-claude', nativeId: N_FORGOT, by: 'test' });
    h.host.observeEnded(keyForgot, 'forgotten');
    h.host.adoptObserved({ sessionKey: keyEnded, machineId: mA, harness: 'observe-claude', nativeId: N_ENDED, by: 'test' });
    h.host.observeEnded(keyEnded, 'ended');
    h.host.adoptObserved({ sessionKey: keyOther, machineId: mB, harness: 'observe-claude', nativeId: N_OTHER, by: 'test' });

    // Simulate keyLive having an active stream attached on the host.
    const livePin = h.host.pin(keyLive, OBSERVE_CLAUDE, h.host.machine('box-a')!);
    h.host.attach(livePin.bid, { wake: () => {}, end: () => {}, lost: () => {} });
    expect(h.host.hasLiveBinding(keyLive)).toBe(true);
    expect(h.host.hasLiveBinding(keyDrop)).toBe(false);

    // Simulate keyInFlight currently inside adoptObservedSession's lanes.open.
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((r) => {
      releaseInFlight = r;
    });
    const reopenCalls: Array<{ key: string; agent: string; opts: unknown }> = [];
    const kernel = {
      db: h.db,
      events: h.log.events,
      head: () => 0,
      log: () => {},
      lanes: {
        has: () => false,
        open: async (key: string, agent: string, opts: unknown) => {
          if (key === keyInFlight) {
            await inFlightGate;
            return;
          }
          reopenCalls.push({ key, agent, opts });
        },
      },
    } as unknown as KernelContext;

    const inFlightAdopt = adoptObservedSession(kernel, h.host, { machine: 'box-a', nativeId: N_INFLIGHT, waitForBound: false });
    await Promise.resolve();

    // Wire onBecameLive just like executorsInstance does, then fire becameLive for box-a.
    h.host.setReachCallbacks({
      onBecameLive: (machineId) => reopenAdopted(kernel, h.host, machineId),
    });
    h.host.becameLive(linkA);
    await Promise.resolve();

    expect(reopenCalls).toEqual([
      { key: keyDrop, agent: OBSERVE_CLAUDE, opts: { eager: true, resume: `${mA}/${N_DROP}`, place: { instance: OBSERVE_CLAUDE } } },
    ]);

    // RemoteHarness.open rejects forgotten/ended sessions, while placeOf() preserves historical placement metadata.
    const adapter = placedAdapter(kernel, 'box-a', 'observe-claude', () => undefined);
    h.host.observeEnded(keyDrop, 'forgotten');
    expect(adapter.placeOf(keyDrop)).toMatchObject({ machine: 'box-a', machineId: mA, target: 'observe-claude' });
    expect(adapter.placeOf(keyEnded)).toMatchObject({ machine: 'box-a', machineId: mA, target: 'observe-claude' });
    await expect(adapter.open({ sessionKey: keyDrop, generation: 1, run: { harness: 'observe', model: 'm', profile: 'default' } })).rejects.toThrow(/forgotten/);
    await expect(adapter.open({ sessionKey: keyEnded, generation: 1, run: { harness: 'observe', model: 'm', profile: 'default' } })).rejects.toThrow(/conversation ended/);

    releaseInFlight();
    await inFlightAdopt;
  });

  it('ends old followed session without leaking foreign nativeId when session.bound targets another conversation (both known defined and undefined) and drops trailing events', async () => {
    const runCollision = async (withKnownNative: boolean) => {
      const h = newHost();
      const { machineId } = await enrolled(h.host, 'box-a');
      const link = new FakeLink(h.host, machineId);
      link.connect(hello());

      const N1 = 'native-1';
      const N2 = 'native-2';
      const keyA = observeSessionKey(machineId, N1);
      const keyB = observeSessionKey(machineId, N2);
      h.host.adoptObserved({ sessionKey: keyA, machineId, harness: 'observe-claude', nativeId: N1, by: 'test' });
      h.host.adoptObserved({ sessionKey: keyB, machineId, harness: 'observe-claude', nativeId: N2, by: 'test' });

      const harness = placedAdapter({ db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext, 'box-a', 'observe-claude', () => undefined);
      const openP = harness.open({ sessionKey: keyA, generation: 1, resume: `${machineId}/${N1}`, run: { harness: 'observe', model: 'm', profile: 'default' } });
      await Promise.resolve();
      const openCmd = link.frames('cmd').find((c) => c.op === 'open')!;
      h.host.answer(link, {
        t: 'res',
        cid: openCmd.cid,
        ok: true,
        value: { mode: 'opened', esid: ESID, ...(withKnownNative ? { nativeId: N1 } : {}) },
      });
      const sessionA = await openP;
      const routeA = h.host.route(h.host.bindingOf(keyA, OBSERVE_CLAUDE)!.bid)!;
      expect(routeA.nativeId).toBe(withKnownNative ? N1 : undefined);

      // Deliver session.bound(N2) followed by two trailing queued items for N2.
      const mkEv = (x: number, body: HarnessEvent['body']): ExecEv => ({
        t: 'ev',
        bid: routeA.bid,
        esid: ESID,
        gen: 1,
        x,
        e: { ts: x, level: 'primary', audience: 'status', durability: 'durable', body } as HarnessEvent,
      });
      h.host.event(link, mkEv(1, { t: 'session.bound', nativeId: N2, mode: 'observed' }));
      h.host.event(link, mkEv(2, { t: 'notice', code: 'other', message: 'trailing-1' }));
      h.host.event(link, mkEv(3, { t: 'notice', code: 'other', message: 'trailing-2' }));

      const yielded: HarnessEvent[] = [];
      for await (const item of sessionA.events) {
        yielded.push(item);
      }

      // Session A did NOT record N2, did NOT yield session.bound(N2) or continuity.
      expect(JSON.parse(h.host.observeRow(keyA)!.native_ids)).toEqual([N1]);
      expect(routeA.nativeId).toBe(withKnownNative ? N1 : undefined);
      expect(yielded.some((e) => e.body.t === 'session.bound')).toBe(false);
      expect(yielded.some((e) => e.body.t === 'notice' && e.body.code === 'continuity')).toBe(false);

      // Marked observeEnded, yielded session_ended, enqueued close, and advanced appliedX over all dropped items.
      expect(h.host.observeRow(keyA)!.ended_at).not.toBeNull();
      expect(yielded).toHaveLength(1);
      expect(yielded[0]!.body).toMatchObject({ t: 'notice', code: 'session_ended' });
      await Promise.resolve();
      expect(link.frames('cmd').some((c) => c.bid === routeA.bid && c.op === 'close')).toBe(true);
      h.host.flush();
      expect(routeA.appliedX).toBe(3);
      expect(routeA.queue).toEqual([]);
      expect(routeA.session).toBeUndefined();

      // Trailing events arriving after sessionA ended/detached (while close is in flight) must be dropped & acked immediately.
      h.host.event(link, mkEv(4, { t: 'notice', code: 'other', message: 'trailing-after-close' }));
      h.host.flush();
      expect(routeA.queue).toEqual([]);
      expect(routeA.appliedX).toBe(4);
    };

    await runCollision(true);
    await runCollision(false);

    // Case 3: Switching to a new conversation on a legacy executor also ends the old session cleanly (no native_ids merge).
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    link.connect(hello());
    const N1 = 'native-1';
    const N2 = 'native-unclaimed';
    const keyA = observeSessionKey(machineId, N1);
    h.host.adoptObserved({ sessionKey: keyA, machineId, harness: 'observe-claude', nativeId: N1, by: 'test' });
    const harness = placedAdapter({ db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext, 'box-a', 'observe-claude', () => undefined);
    const openP = harness.open({ sessionKey: keyA, generation: 1, resume: `${machineId}/${N1}`, run: { harness: 'observe', model: 'm', profile: 'default' } });
    await Promise.resolve();
    const openCmd = link.frames('cmd').find((c) => c.op === 'open')!;
    h.host.answer(link, { t: 'res', cid: openCmd.cid, ok: true, value: { mode: 'opened', esid: ESID, nativeId: N1 } });
    const sessionA = await openP;
    const routeA = h.host.route(h.host.bindingOf(keyA, OBSERVE_CLAUDE)!.bid)!;

    h.host.event(link, {
      t: 'ev',
      bid: routeA.bid,
      esid: ESID,
      gen: 1,
      x: 1,
      e: { ts: 1, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: N2, mode: 'observed' } } as HarnessEvent,
    });
    const out: HarnessEvent[] = [];
    for await (const item of sessionA.events) out.push(item);
    expect(out).toHaveLength(1);
    expect(out[0]!.body).toMatchObject({ t: 'notice', code: 'session_ended' });
    expect(JSON.parse(h.host.observeRow(keyA)!.native_ids)).toEqual([N1]);
    expect(h.host.observeRow(keyA)!.ended_at).not.toBeNull();
  });

  it('a terminal agent that exited leaves its observed session startable again: not ended, opened again on its executor (decision 68); one whose conversation is gone ends', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    link.connect(hello());
    const harness = placedAdapter({ db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext, 'box-a', 'observe-claude', () => undefined);
    const runSpec = { harness: 'observe', model: 'm', profile: 'default' };
    const follow = async (nativeId: string, gen: number) => {
      const sessionKey = observeSessionKey(machineId, nativeId);
      const p = harness.open({ sessionKey, generation: gen, resume: `${machineId}/${nativeId}`, run: runSpec });
      await Promise.resolve();
      const cmd = link.frames('cmd').filter((c) => c.op === 'open').at(-1)!;
      return { sessionKey, p, cmd };
    };
    const exitOf = async (nativeId: string, message: string) => {
      const sessionKey = observeSessionKey(machineId, nativeId);
      h.host.adoptObserved({ sessionKey, machineId, harness: 'observe-claude', nativeId, by: 'test' });
      const { p, cmd } = await follow(nativeId, 1);
      h.host.answer(link, { t: 'res', cid: cmd.cid, ok: true, value: { mode: 'opened', esid: ESID, nativeId } });
      const session = await p;
      const bid = h.host.bindingOf(sessionKey, OBSERVE_CLAUDE)!.bid;
      h.host.event(link, { t: 'ev', bid, esid: ESID, gen: 1, x: 1, e: { ts: 1, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } } as HarnessEvent, closed: { reason: message } });
      const out: HarnessEvent[] = [];
      for await (const e of session.events) out.push(e);
      return { sessionKey, out };
    };

    // It exited: the session is not ended (no session_ended), the executor's notice is kept, and the next open goes to its executor.
    const exited = await exitOf('native-exited', 'the terminal agent exited');
    expect(h.host.observeRow(exited.sessionKey)!.ended_at).toBeNull();
    expect(exited.out.some((e) => e.body.t === 'notice' && e.body.code === 'session_ended')).toBe(false);
    expect(exited.out).toContainEqual(expect.objectContaining({ body: expect.objectContaining({ t: 'notice', code: 'other', message: 'the terminal agent exited' }) }));
    const again = await follow('native-exited', 2);
    expect(again.cmd).toMatchObject({ op: 'open', harness: 'observe-claude', resume: 'native-exited' });
    h.host.answer(link, { t: 'res', cid: again.cmd.cid, ok: true, value: { mode: 'rebuilt', esid: ESID, nativeId: 'native-exited', hosting: 'pane', paneStart: { state: 'pending' } } });
    const reopened = await again.p;
    // Not running until its next message starts it again, as a pane session whose terminal UI exited.
    expect(reopened.processLive?.()).toBe(false);

    // Its conversation is gone: ended as before, and an open is refused.
    const gone = await exitOf('native-gone', 'the terminal agent exited and its conversation is gone from this machine');
    expect(h.host.observeRow(gone.sessionKey)!.ended_at).not.toBeNull();
    expect(gone.out.at(-1)!.body).toMatchObject({ t: 'notice', code: 'session_ended' });
    await expect(harness.open({ sessionKey: gone.sessionKey, generation: 2, resume: `${machineId}/native-gone`, run: runSpec })).rejects.toThrow(/conversation ended/);
  });

  it('re-adopting an ended observed session clears stale DB and in-memory binding esid/nativeId so RemoteSession stream does not falsely reject', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    link.connect(hello());
    const m = h.host.machine('box-a')!;
    const N1 = 'native-old';
    const N2 = 'native-new';
    const sessionKey = observeSessionKey(machineId, N1);
    h.host.adoptObserved({ sessionKey, machineId, harness: 'observe-claude', nativeId: N1, by: 'test' });
    const binding = h.host.pin(sessionKey, OBSERVE_CLAUDE, m);
    h.host.setBinding(binding.bid, { esid: `e_${'a'.repeat(26)}`, nativeId: N1 });
    const routeBefore = h.host.route(binding.bid)!;
    expect(routeBefore.esid).toBe(`e_${'a'.repeat(26)}`);
    expect(routeBefore.nativeId).toBe(N1);

    h.host.observeEnded(sessionKey, 'ended');
    // Re-adopt under N2 (mismatched with binding.native_id = N1) with stale esid in DB + Route.
    h.host.adoptObserved({ sessionKey, machineId, harness: 'observe-claude', nativeId: N2, by: 'test-readopt' });

    const bindingAfter = h.host.bindingOf(sessionKey, OBSERVE_CLAUDE)!;
    expect(bindingAfter.esid).toBeNull();
    expect(bindingAfter.native_id).toBeNull();
    expect(routeBefore.esid).toBeUndefined();
    expect(routeBefore.nativeId).toBeUndefined();
    expect(JSON.parse(h.host.observeRow(sessionKey)!.native_ids)).toEqual([N1, N2]);

    const harness = placedAdapter({ db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext, 'box-a', 'observe-claude', () => undefined);
    const openP = harness.open({ sessionKey, generation: 2, resume: `${machineId}/${N2}`, run: { harness: 'observe', model: 'm', profile: 'default' } });
    await Promise.resolve();
    const openCmd = link.frames('cmd').find((c) => c.op === 'open')!;
    expect((openCmd as { esid?: string }).esid).toBeUndefined();
    const newEsid = `e_${'b'.repeat(26)}`;
    h.host.answer(link, { t: 'res', cid: openCmd.cid, ok: true, value: { mode: 'opened', esid: newEsid, nativeId: N2 } });
    const session = await openP;
    const it = session.events[Symbol.asyncIterator]();
    h.host.event(link, {
      t: 'ev',
      bid: binding.bid,
      esid: newEsid,
      gen: 2,
      x: 1,
      e: { ts: 1, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: N2, mode: 'observed' } } as HarnessEvent,
    });
    const ev1 = await it.next();
    expect(ev1.value).toMatchObject({ body: { t: 'session.bound', nativeId: `${machineId}/${N2}` } });
    expect(h.host.observeRow(sessionKey)!.ended_at).toBeNull();
    session.end();
  });

  it('marks behind executors without observe.reliable as untrusted in PlacementMachine, ObservedView, renderObserved, and observed_warnings while keeping behind+observeReliable and unknown trusted #C9', async () => {
    const h = newHost();
    h.host.configureUpdate({ version: '0.2.0' });

    const { machineId: oldId } = await enrolled(h.host, 'box-old', 'm_old0000000000000000');
    const oldLink = new FakeLink(h.host, oldId);
    oldLink.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [] }, observed: [{ ...entry(A), ref: 'd_old1111111' }], observedRev: 1 }));

    const { machineId: emptyOldId } = await enrolled(h.host, 'box-empty-old', 'm_empty00000000000000');
    const emptyOldLink = new FakeLink(h.host, emptyOldId);
    emptyOldLink.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [] }, observed: [], observedRev: 1 }));

    const { machineId: reliableId } = await enrolled(h.host, 'box-reliable', 'm_reliab0000000000000');
    const reliableLink = new FakeLink(h.host, reliableId);
    reliableLink.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: [{ ...entry(B), ref: 'd_rel2222222' }], observedRev: 1 }));

    const { machineId: unknownId } = await enrolled(h.host, 'box-unknown', 'm_unknwn0000000000000');
    const unknownLink = new FakeLink(h.host, unknownId);
    unknownLink.connect(hello({ exec: { impl: 'aio-exec', features: [] }, observed: [{ ...entry(A), ref: 'd_unk3333333' }], observedRev: 1 }));

    expect(h.host.isObserveTrusted(oldId)).toBe(false);
    expect(h.host.isObserveTrusted(emptyOldId)).toBe(false);
    expect(h.host.isObserveTrusted(reliableId)).toBe(true);
    expect(h.host.isObserveTrusted(unknownId)).toBe(true);

    const machines = placementMachines(h.host);
    const mOld = machines.find((m) => m.name === 'box-old')!;
    const mReliable = machines.find((m) => m.name === 'box-reliable')!;
    const mUnknown = machines.find((m) => m.name === 'box-unknown')!;
    expect(mOld.observeTrusted).toBe(false);
    expect(mOld.observeWarning).toBe(UNTRUSTED_OBSERVE_WARNING);
    expect('observeTrusted' in mReliable).toBe(false);
    expect('observeWarning' in mReliable).toBe(false);
    expect('observeTrusted' in mUnknown).toBe(false);
    expect('observeWarning' in mUnknown).toBe(false);

    const observed = h.host.observedLists();
    expect(observed.find((e) => e.machine === 'box-old')?.observeWarning).toBe(UNTRUSTED_OBSERVE_WARNING);
    expect(observed.find((e) => e.machine === 'box-reliable')?.observeWarning).toBeUndefined();
    expect(observed.find((e) => e.machine === 'box-unknown')?.observeWarning).toBeUndefined();

    // renderObserved suppresses untrusted rows and shows trusted rows + honest warning.
    const rendered = renderObserved(observed);
    expect(rendered).toContain(`box-old: ${UNTRUSTED_OBSERVE_WARNING}`);
    expect(rendered).not.toContain('d_old1111111');
    expect(rendered).toContain('box-reliable');
    expect(rendered).toContain('d_rel2222222');
    expect(rendered).toContain('d_unk3333333');

    // observeCommand({ op: 'observed_warnings' }) reports untrusted live machines even with 0 observed entries.
    const kernel = { lanes: { has: () => false, open: async () => undefined } } as unknown as KernelContext;
    const warnings = (await observeCommand(kernel, h.host, { op: 'observed_warnings' })) as Array<{ machine: string; warning: string }>;
    expect(warnings).toEqual([
      { machine: 'box-empty-old', warning: UNTRUSTED_OBSERVE_WARNING },
      { machine: 'box-old', warning: UNTRUSTED_OBSERVE_WARNING },
    ]);
    expect(renderObserved([], warnings)).toBe(
      `box-empty-old: ${UNTRUSTED_OBSERVE_WARNING}\nbox-old: ${UNTRUSTED_OBSERVE_WARNING}\n`,
    );

    // observeCli handles both observed_warnings and older daemons returning unsupported for observed_warnings.
    let stdout = '';
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((stdout += String(s)), true));
    try {
      const cliArgs: ModuleCliArgs = { options: { machine: 'box-empty-old' }, positionals: [], env: {}, socket: () => '/tmp/fake.sock' };
      const code = await observeCli(cliArgs, async (_sock, cmd) => {
        if (cmd.op === 'observed') return { ok: true, value: [] };
        if (cmd.op === 'observed_warnings') return { ok: true, value: [{ machine: 'box-empty-old', warning: UNTRUSTED_OBSERVE_WARNING }] };
        return { ok: false, code: 'unsupported', message: 'unsupported' };
      });
      expect(code).toBe(0);
      expect(stdout).toBe(`box-empty-old: ${UNTRUSTED_OBSERVE_WARNING}\n`);

      stdout = '';
      const fallbackCode = await observeCli(
        { options: {}, positionals: [], env: {}, socket: () => '/tmp/fake.sock' },
        async (_sock, cmd) => {
          if (cmd.op === 'observed') return { ok: true, value: observed };
          return { ok: false, code: 'unsupported', message: 'unknown op' };
        },
      );
      expect(fallbackCode).toBe(0);
      expect(stdout).toContain(`box-old: ${UNTRUSTED_OBSERVE_WARNING}`);
      expect(stdout).not.toContain('d_old1111111');
      expect(stdout).toContain('box-reliable');
    } finally {
      spy.mockRestore();
    }

    // Away untrusted machine becomes trusted (no longer live).
    h.host.unregister(oldLink);
    expect(h.host.isObserveTrusted(oldId)).toBe(true);
  });

  it('adoptObserved checks nativeId ownership before wiping binding or clearing ended_at on conflict', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const m = h.host.machine('box-a')!;
    const key1 = observeSessionKey(machineId, 'nat-1');
    const key2 = observeSessionKey(machineId, 'nat-2');
    h.host.adoptObserved({ sessionKey: key1, machineId, harness: 'observe-claude', nativeId: 'nat-1', by: 'test' });
    const b1 = h.host.pin(key1, OBSERVE_CLAUDE, m);
    const staleEsid = `e_${'s'.repeat(26)}`;
    h.host.setBinding(b1.bid, { esid: staleEsid, nativeId: 'nat-1' });
    const route1 = h.host.route(b1.bid)!;
    h.host.observeEnded(key1, 'ended');

    // Another active row owns 'nat-2'.
    h.host.adoptObserved({ sessionKey: key2, machineId, harness: 'observe-claude', nativeId: 'nat-2', by: 'test' });

    // Attempting to re-adopt key1 onto 'nat-2' must abort before touching key1's ended_at or binding/route state.
    h.host.adoptObserved({ sessionKey: key1, machineId, harness: 'observe-claude', nativeId: 'nat-2', by: 'test' });
    expect(h.host.observeRow(key1)!.ended_at).not.toBeNull();
    expect(h.host.bindingOf(key1, OBSERVE_CLAUDE)!.esid).toBe(staleEsid);
    expect(h.host.bindingOf(key1, OBSERVE_CLAUDE)!.native_id).toBe('nat-1');
    expect(route1.esid).toBe(staleEsid);
    expect(route1.nativeId).toBe('nat-1');
  });

  it('unbound duplicate pane sharing a nativeId never inherits bound sibling adoptError or session, and bound/adopt use one predicate', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    const idDup = '99999999-1111-4111-8111-111111111111';
    const idDriven = '88888888-2222-4222-8222-222222222222';
    const boundPane: ExecObserved = {
      ref: 'd_pane_bound',
      harness: 'observe-agy',
      kind: 'agy',
      nativeId: idDup,
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000,
      cwd: '~/proj',
      where: { mux: 'herdr', server: 'default', pane: 'w1:p1' },
      state: 'idle',
      input: 'pane',
    };
    const dupPane: ExecObserved = {
      ref: 'd_pane_dup',
      harness: 'observe-agy',
      kind: 'agy',
      nativeId: idDup,
      bound: false,
      note: 'the same conversation is open in another terminal',
      live: true,
      startedAt: 1_700_000_010_000,
      cwd: '~/proj',
      where: { mux: 'herdr', server: 'default', pane: 'w1:p2' },
      state: 'idle',
      input: 'pane',
    };
    const drivenPane: ExecObserved = {
      ref: 'd_pane_drv',
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId: idDriven,
      bound: true,
      live: true,
      startedAt: 1_700_000_020_000,
      cwd: '~/proj',
      where: { mux: 'herdr', server: 'default', pane: 'w1:p3' },
      state: 'idle',
      input: 'pane',
    };
    // Pin a host-driven session owning idDriven (RS-10).
    const m = h.host.machine('box-a')!;
    const drvPin = h.host.pin('s:dev:driven1', 'claude', m);
    h.host.setBinding(drvPin.bid, { nativeId: idDriven });

    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: [boundPane, dupPane, drivenPane], observedRev: 1 }));

    // Record adoptError on idDup: MUST appear on boundPane ONLY, never on unbound dupPane!
    h.host.recordAdoptError(machineId, idDup, 'observe_gone', 'no terminal agent holds conversation');

    const views = h.host.observedLists('box-a');
    const vBound = views.find((v) => v.ref === 'd_pane_bound')!;
    const vDup = views.find((v) => v.ref === 'd_pane_dup')!;
    const vDriven = views.find((v) => v.ref === 'd_pane_drv')!;

    expect(vBound.adoptError).toEqual({ code: 'observe_gone', message: 'no terminal agent holds conversation' });
    expect(vDup.adoptError).toBeUndefined();
    expect(vDup.session).toBeUndefined();
    expect(vDup.note).toBe('the same conversation is open in another terminal');
    expect(vDriven.drivenSession).toBe('s:dev:driven1');

    // Single predicate: none of these 3 can be adopted right now, so NONE may show bound=true in placementMachines or "yes" in renderObserved,
    // except the one holding a driven session's conversation: that session's (decision 68), listed under its key, as an adopted one is.
    const pm = placementMachines(h.host).find((x) => x.name === 'box-a')!;
    for (const pObs of (pm.observed ?? []).filter((x) => x.ref !== 'd_pane_drv')) {
      expect(pObs.bound).toBe(false);
      expect(pObs.chat?.status).toBe('not_readable');
    }
    expect(pm.observed!.find((x) => x.ref === 'd_pane_dup')?.note).toBe('the same conversation is open in another terminal');
    expect(pm.observed!.find((x) => x.ref === 'd_pane_drv')).toMatchObject({ bound: true, sessionKey: 's:dev:driven1', nativeId: idDriven, chat: { status: 'adopted' }, hosting: 'pane' });

    const table = renderObserved(views);
    expect(table).not.toMatch(/d_pane_bound[^\n]*\byes\b/);
    expect(table).not.toMatch(/d_pane_dup[^\n]*\byes\b/);
    expect(table).not.toMatch(/d_pane_drv[^\n]*\byes\b/);
    expect(table).toContain('the same conversation is open in another terminal');
    expect(table).toContain('belongs to driven session s:dev:driven1');

    // Adopt refusal matches the exact same predicate for drivenPane and dupPane.
    const kernel = { lanes: { has: () => false, open: async () => undefined }, head: () => 0, events: () => [], stopping: () => false } as unknown as KernelContext;
    expect(await adoptObservedSession(kernel, h.host, { ref: 'd_pane_drv', machine: 'box-a', waitForBound: false })).toMatchObject({ ok: false, code: 'native_in_use' });
    expect(await adoptObservedSession(kernel, h.host, { ref: 'd_pane_dup', machine: 'box-a', waitForBound: false })).toMatchObject({ ok: false, code: 'unbound', detail: { reason: 'duplicate_session' } });

    // Adopting boundPane manually succeeds (clearing adoptError) and NEVER marks unbound dupPane as adopted!
    const okAdopt = await adoptObservedSession(kernel, h.host, { ref: 'd_pane_bound', machine: 'box-a', by: 'owner (cli)', waitForBound: false });
    expect(okAdopt.ok).toBe(true);
    const afterViews = h.host.observedLists('box-a');
    expect(afterViews.find((v) => v.ref === 'd_pane_bound')?.session).toBe(adoptedSessionKey(undefined, machineId, idDup));
    expect(afterViews.find((v) => v.ref === 'd_pane_dup')?.session).toBeUndefined();
    expect(adoptabilityOf(afterViews.find((v) => v.ref === 'd_pane_bound')!)).toEqual({ ok: true, status: 'adopted', session: adoptedSessionKey(undefined, machineId, idDup) });
    expect(adoptabilityOf(afterViews.find((v) => v.ref === 'd_pane_dup')!)).toMatchObject({ ok: false, code: 'unbound', reason: 'duplicate_session' });
  });

  it('aio observe --json prints full structured schema with every table field and adoptability predicate part, documented in --help', async () => {
    expect(executorsModule.cli!.observe!.options).toMatchObject({ machine: 'string', json: 'boolean' });
    expect(executorsModule.cli!.observe!.usage).toContain('--json');

    const h = newHost();
    h.host.configureUpdate({ version: '0.2.0' });
    const { machineId: mGood } = await enrolled(h.host, 'box-good', 'g'.repeat(22));
    const { machineId: mOld } = await enrolled(h.host, 'box-old', 'o'.repeat(22));
    const linkGood = new FakeLink(h.host, mGood);
    const linkOld = new FakeLink(h.host, mOld);

    const idAdopted = 'aaaaaaaa-1111-4111-8111-111111111111';
    const idAdoptable = 'bbbbbbbb-2222-4222-8222-222222222222';
    const idForgotten = 'cccccccc-3333-4333-8333-333333333333';
    const idOld = 'dddddddd-4444-4444-8444-444444444444';

    linkGood.connect(
      hello({
        exec: { impl: 'aio-exec', version: '0.2.0', features: [EXEC_FEATURES.observeReliable] },
        observed: [
          { ref: 'd_adopted1', harness: 'observe-claude', kind: 'claude-code', nativeId: idAdopted, bound: true, live: true, startedAt: 1000, cwd: '~/a', where: { mux: 'herdr', server: 'default', pane: 'w1:p1' }, state: 'idle', input: 'pane' },
          { ref: 'd_adoptable', harness: 'observe-claude', kind: 'claude-code', nativeId: idAdoptable, bound: true, live: true, startedAt: 2000, cwd: '~/b', where: { mux: 'tmux' }, state: 'idle', input: 'none' },
          { ref: 'd_forgot1', harness: 'observe-codex', kind: 'codex', nativeId: idForgotten, bound: true, live: true, startedAt: 3000, cwd: '~/c', where: { mux: 'tmux' }, state: 'idle', input: 'none' },
          { ref: 'd_unbound1', harness: 'observe-codex', kind: 'codex', bound: false, note: 'no conversation of its own yet', live: true, startedAt: 4000, cwd: '~/d', where: { mux: 'tmux' }, state: 'unknown', input: 'none' },
        ],
        observedRev: 5,
      }),
    );
    linkOld.connect(
      hello({
        exec: { impl: 'aio-exec', version: '0.1.0', features: [] },
        observed: [
          { ref: 'd_old1', harness: 'observe-claude', kind: 'claude-code', nativeId: idOld, bound: true, live: true, startedAt: 5000, cwd: '~/e', where: { mux: 'herdr', server: 'default', pane: 'w2:p1' }, state: 'idle', input: 'pane' },
        ],
        observedRev: 1,
      }),
    );

    h.host.adoptObserved({ sessionKey: observeSessionKey(mGood, idAdopted), machineId: mGood, harness: 'observe-claude', nativeId: idAdopted, by: 'test' });
    h.host.adoptObserved({ sessionKey: observeSessionKey(mGood, idForgotten), machineId: mGood, harness: 'observe-codex', nativeId: idForgotten, by: 'test' });
    h.host.observeEnded(observeSessionKey(mGood, idForgotten), 'forgotten');

    const observed = h.host.observedLists();
    const kernel = { lanes: { has: () => false, open: async () => undefined } } as unknown as KernelContext;
    const warnings = (await observeCommand(kernel, h.host, { op: 'observed_warnings' })) as Array<{ machine: string; warning: string }>;

    let stdout = '';
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((stdout += String(s)), true));
    try {
      const rc = await observeCli(
        { options: { json: true }, positionals: [], env: {}, socket: () => '/tmp/fake.sock' },
        async (_sock, cmd) => {
          if (cmd.op === 'observed') return { ok: true, value: observed };
          if (cmd.op === 'observed_warnings') return { ok: true, value: warnings };
          return { ok: false, code: 'unsupported', message: 'unsupported' };
        },
      );
      expect(rc).toBe(0);
    } finally {
      spy.mockRestore();
    }

    const parsed = JSON.parse(stdout) as ReturnType<typeof formatObservedJson>;
    expect(parsed.warnings).toEqual([{ machine: 'box-old', warning: UNTRUSTED_OBSERVE_WARNING }]);
    expect(parsed.entries).toHaveLength(5);

    const byRef = new Map(parsed.entries.map((e) => [e.ref, e]));
    expect(byRef.get('d_adopted1')).toMatchObject({
      machine: 'box-good',
      machineLive: true,
      ref: 'd_adopted1',
      harness: 'observe-claude',
      kind: 'claude-code',
      whereText: 'herdr default w1:p1',
      cwd: '~/a',
      state: 'idle',
      input: 'pane',
      bound: true,
      executorBound: true,
      adoptable: false,
      whyNot: null,
      whyNotMessage: null,
      session: observeSessionKey(mGood, idAdopted),
      hasNativeId: true,
      nativeId: idAdopted,
      trusted: true,
      forgotten: false,
      drivenSession: null,
      adoptError: null,
      observeWarning: null,
    });
    expect(byRef.get('d_adoptable')).toMatchObject({
      bound: true,
      adoptable: true,
      whyNot: null,
      session: null,
      hasNativeId: true,
      trusted: true,
      forgotten: false,
    });
    expect(byRef.get('d_forgot1')).toMatchObject({
      bound: true,
      adoptable: true,
      forgotten: true,
      hasNativeId: true,
    });
    expect(byRef.get('d_unbound1')).toMatchObject({
      bound: false,
      executorBound: false,
      adoptable: false,
      whyNot: 'unbound',
      whyNotMessage: 'no conversation of its own yet',
      hasNativeId: false,
      nativeId: null,
    });
    expect(byRef.get('d_old1')).toMatchObject({
      index: null,
      bound: false,
      executorBound: true,
      adoptable: false,
      whyNot: 'untrusted_executor',
      trusted: false,
      observeWarning: UNTRUSTED_OBSERVE_WARNING,
    });
    expect(byRef.get('d_adopted1')?.index).toBe(1);
    expect(byRef.get('d_adoptable')?.index).toBe(2);
    expect(byRef.get('d_forgot1')?.index).toBe(3);
    expect(byRef.get('d_unbound1')?.index).toBe(4);

    // Usage errors (like `follow --json`) exit 2 without touching the daemon socket.
    let stderr = '';
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((stderr += String(s)), true));
    try {
      const badRc = await observeCli(
        {
          options: { json: true },
          positionals: ['follow', '1'],
          env: {},
          socket: () => {
            throw new Error('socket must not be called on usage error');
          },
        },
        async () => ({ ok: true, value: null }),
      );
      expect(badRc).toBe(2);
      expect(stderr).toContain('--json');
    } finally {
      errSpy.mockRestore();
    }

    // Re-adopting an already-adopted entry when its machine is away refuses cleanly (`away`).
    linkGood.close(1000, 'away');
    const awayRetry = await adoptObservedSession(kernel, h.host, { ref: 'd_adopted1', machine: 'box-good', waitForBound: false });
    expect(awayRetry).toMatchObject({ ok: false, code: 'away' });
  });
});
