import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXEC_HOST_FEATURES,
  EXEC_LIMITS,
  EXEC_OBSERVED_LEGACY_MAX_ENTRIES,
  execCid,
  type ExecCmd,
  type ExecEv,
  type ExecExecutorFrame,
  type ExecHello,
  type ExecRes,
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessSession,
  type RunSpec,
} from '@agents-io/protocol';
import { HostRuntime, type LinkPort } from '../src/bindings.js';
import type { ExecutorConfig, Instance } from '../src/config.js';
import { type RunningExecutor } from '../src/executor.js';
import { Journal } from '../src/journal.js';
import { conversationEndNotice } from '../src/observe/conversation.js';
import { Observer } from '../src/observe/observer.js';
import { claudeDir, psText } from './observe/helpers.js';
import { FakeHost, startExecutor, HOST_ID, bid, quietLog, run, setup, tmp } from './helpers.js';

/** Minimal in-process harness session whose exit can be triggered synchronously by a test. */
class ControllableSession implements HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>;
  private readonly queue: HarnessEvent[] = [];
  private waiter: (() => void) | undefined;
  private done = false;

  constructor(private readonly native?: string) {
    this.events = this.stream();
  }

  nativeId(): string | undefined {
    return this.native;
  }

  push(ev: HarnessEvent): void {
    if (this.done) return;
    this.queue.push(ev);
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  exit(): void {
    if (this.done) return;
    this.done = true;
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  async startTurn(): Promise<void> {}
  async steer() {
    return { applied: false as const };
  }
  async interrupt(): Promise<void> {}
  async respond(): Promise<void> {}
  /** How often its binding asked it to re-offer its own questions (a host rebind). */
  reoffers = 0;
  reofferQuestions(): void {
    this.reoffers++;
  }
  async close(): Promise<void> {
    this.exit();
  }

  private async *stream(): AsyncGenerator<HarnessEvent> {
    for (;;) {
      const e = this.queue.shift();
      if (e) {
        yield e;
        continue;
      }
      if (this.done) return;
      await new Promise<void>((r) => (this.waiter = r));
    }
  }
}

class ControllableAdapter implements HarnessAdapter {
  readonly opened = new Map<string, ControllableSession>();
  failOpen = false;

  constructor(readonly id: string) {}

  async probe() {
    return {
      version: '1.0.0',
      caps: {
        steer: 'none' as const,
        interrupt: false,
        approvals: false,
        questions: false,
        tokenDeltas: false,
        cancelQueued: false,
        injectWithoutTurn: false,
        resume: false,
        switchModelMidSession: false,
        switchProfileMidSession: false,
        switchEffortMidSession: false,
      },
    };
  }

  async open(args: { sessionKey: string; resume?: string }): Promise<HarnessSession> {
    if (this.failOpen) throw Object.assign(new Error('terminal agent gone'), { code: 'observe_gone' });
    const s = new ControllableSession(args.resume ?? `nat_${args.sessionKey}`);
    this.opened.set(args.sessionKey, s);
    return s;
  }
}

function makeInstance(name: string, kind: string, adapter: ControllableAdapter, mode: 'drive' | 'observe'): Instance {
  return {
    name,
    kind,
    mode,
    launch: {},
    run: { harness: name, model: 'test-model', profile: 'default' } as RunSpec,
    options: {},
    module: { id: kind, kind: 'harness', setup: () => ({}) } as unknown as Instance['module'],
    adapter: () => adapter,
  };
}

function makeConfig(instances: Instance[], maxBindings?: number, maxConcurrentHarnesses?: number): ExecutorConfig {
  const work = tmp('aio-bind-work-');
  return {
    path: `${work}/config.json`,
    hosts: new Map(),
    instances: new Map(instances.map((i) => [i.name, i])),
    cwdRoots: [work],
    defaultCwd: work,
    ...(maxBindings !== undefined ? { maxBindings } : {}),
    ...(maxConcurrentHarnesses !== undefined ? { maxConcurrentHarnesses } : {}),
    observe: { enabled: true, input: 'none' },
  };
}

class MockLink implements LinkPort {
  readonly frames: ExecExecutorFrame[] = [];
  closed = false;
  send(f: ExecExecutorFrame): void {
    this.frames.push(f);
  }
  close(): void {
    this.closed = true;
  }
  res(cid: string): ExecRes | undefined {
    return this.frames.find((f): f is ExecRes => f.t === 'res' && f.cid === cid);
  }
  evs(b: string): ExecEv[] {
    return this.frames.filter((f): f is ExecEv => f.t === 'ev' && f.bid === b);
  }
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const openCmd = (b: string, n: number, harness: string, extra: Record<string, unknown> = {}): ExecCmd => ({
  t: 'cmd',
  cid: execCid.open(b, 1, 1),
  n,
  op: 'open',
  bid: b,
  gen: 1,
  he: 1,
  harness,
  run,
  ...extra,
});

async function connect(rt: HostRuntime): Promise<MockLink> {
  const link = new MockLink();
  await rt.welcome(link, {
    t: 'welcome',
    v: 1,
    hostId: HOST_ID,
    hostEpoch: 1,
    linkEpoch: 1,
    limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window },
    features: ['respond'],
  });
  await rt.resume({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  return link;
}

const runtimes: HostRuntime[] = [];
afterEach(async () => {
  for (const r of runtimes.reverse()) {
    await r.stop().catch(() => undefined);
    r.journal.close();
  }
  runtimes.length = 0;
});

function makeRuntime(opts: { journalDir?: string; maxBindings?: number; maxConcurrentHarnesses?: number; observer?: Observer } = {}) {
  const obsClaude = new ControllableAdapter('observe-claude');
  const obsCodex = new ControllableAdapter('observe-codex');
  const obsAgy = new ControllableAdapter('observe-agy');
  const drive = new ControllableAdapter('drive-claude');
  const cfg = makeConfig(
    [
      makeInstance('observe-claude', 'claude-code', obsClaude, 'observe'),
      makeInstance('observe-codex', 'codex', obsCodex, 'observe'),
      makeInstance('observe-agy', 'agy', obsAgy, 'observe'),
      makeInstance('drive-claude', 'claude-code', drive, 'drive'),
    ],
    opts.maxBindings,
    opts.maxConcurrentHarnesses,
  );
  const dir = opts.journalDir ?? tmp('aio-bind-journal-');
  const journal = Journal.open(dir);
  const logs: string[] = [];
  const rt = new HostRuntime({ hostId: HOST_ID, journal, config: cfg, log: quietLog(logs), ...(opts.observer ? { observer: opts.observer } : {}) });
  runtimes.push(rt);
  return { rt, journal, dir, cfg, obsClaude, obsCodex, obsAgy, drive, logs };
}

describe('exited bindings release and live-only maxBindings limit', () => {
  it('releases ended observe bindings on exit after ack across claude-code, codex, and agy while preserving obsCursors #OV-6', async () => {
    const empty = tmp('aio-bind-empty-');
    const observer = new Observer({ claudeConfigDirs: [empty], codexHomes: [empty], agyHomes: [empty], ps: () => psText([]), herdr: 'off' });
    const { rt, obsClaude, obsCodex, obsAgy } = makeRuntime({ maxBindings: 3, observer });
    const link = await connect(rt);

    const cases = [
      { b: bid('a'), harness: 'observe-claude', adapter: obsClaude, nativeId: 'nat-claude-1' },
      { b: bid('b'), harness: 'observe-codex', adapter: obsCodex, nativeId: '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f' },
      { b: bid('c'), harness: 'observe-agy', adapter: obsAgy, nativeId: '5b1e0c2a-2222-4c2d-9e3f-0a1b2c3d4e5f' },
    ];

    for (const c of cases) {
      const cmd = openCmd(c.b, 1, c.harness, { resume: c.nativeId });
      rt.command(cmd);
      const res = await waitFor(() => link.res(cmd.cid));
      expect(res.ok).toBe(true);
      rt.rack({ t: 'rack', r: { [c.b]: 1 } });

      // Emit an event carrying an observe cursor, then exit the terminal agent.
      const s = c.adapter.opened.get(c.b)!;
      s.push({
        ts: Date.now(),
        level: 'debug',
        audience: 'internal',
        durability: 'durable',
        body: { t: 'session.bound', nativeId: c.nativeId },
        native: { obs: { nativeId: c.nativeId, fileKey: 'fk1', turnStart: 128, n: 1 } },
      });
      const left = c.adapter === obsClaude ? conversationEndNotice({ kind: 'unbound', note: 'no active conversation proved' }) : undefined;
      const reason = left ?? 'the terminal agent exited and its conversation is gone from this machine';
      const exit = (session: ControllableSession) => {
        if (left) session.push({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: left } });
        session.exit();
      };
      exit(s);

      const closedEv = await waitFor(() => link.evs(c.b).find((e) => e.closed));
      expect(closedEv.closed?.reason).toBe(reason);
      // Still retained until host acks the closed event so nothing is lost.
      expect(rt.journal.bindings.has(c.b)).toBe(true);
      expect(rt.journal.bindings.get(c.b)!.ended).toBe(true);

      // Once host acks, the ended observe binding is forgotten immediately, while its cursor stays.
      rt.ack({ t: 'ack', a: { [c.b]: closedEv.x } });
      expect(rt.journal.bindings.has(c.b)).toBe(false);
      expect(rt.journal.obsCursors.get(`${c.harness}:${c.nativeId}`)).toMatchObject({ nativeId: c.nativeId, turnStart: 128, n: 1 });

      // Re-following the same pinned `bid` later keeps event numbering strictly monotonic above the forgotten `lastX` (never restarts at 1).
      const reopenCmd: ExecCmd = { t: 'cmd', cid: execCid.open(c.b, 1, 2), n: 2, op: 'open', bid: c.b, gen: 2, he: 1, harness: c.harness, run, resume: c.nativeId };
      rt.command(reopenCmd);
      expect((await waitFor(() => link.res(reopenCmd.cid))).ok).toBe(true);
      const s2 = c.adapter.opened.get(c.b)!;
      s2.push({ ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable', body: { t: 'session.bound', nativeId: c.nativeId } });
      const nextEv = await waitFor(() => link.evs(c.b).find((e) => e.gen === 2));
      expect(nextEv.x).toBe(closedEv.x + 1);
      exit(s2);
      const closedEv2 = await waitFor(() => link.evs(c.b).find((e) => e.gen === 2 && e.closed));
      expect(closedEv2.closed?.reason).toBe(reason);
      rt.rack({ t: 'rack', r: { [c.b]: 2 } });
      rt.ack({ t: 'ack', a: { [c.b]: closedEv2.x } });
      expect(rt.journal.bindings.has(c.b)).toBe(false);
    }
  });

  it('has no default binding or harness cap: opens 40+ live bindings without limit_reached', async () => {
    const { rt } = makeRuntime(); // both maxBindings and maxConcurrentHarnesses default to unlimited
    const link = await connect(rt);
    for (let i = 0; i < 40; i++) {
      const b = `b_unlim${String(i).padStart(21, '0')}`;
      const harness = i % 2 === 0 ? 'observe-claude' : 'drive-claude';
      const cmd = openCmd(b, 1, harness, harness.startsWith('observe-') ? { resume: `nat-u-${i}` } : {});
      rt.command(cmd);
      expect((await waitFor(() => link.res(cmd.cid))).ok).toBe(true);
    }
    expect(rt.journal.bindings.size).toBe(40);
  });

  it('never refuses observe bindings even when an opt-in maxBindings or maxConcurrentHarnesses is set; enforces opt-in cap for live non-observe bindings with actionable message', async () => {
    const { rt, drive } = makeRuntime({ maxBindings: 2, maxConcurrentHarnesses: 2 });
    const link = await connect(rt);

    // Open 4 observe bindings: observe bindings never consume or hit maxBindings / maxConcurrentHarnesses.
    for (let i = 0; i < 4; i++) {
      const ob = `b_obsx${String(i).padStart(22, '0')}`;
      const oc = openCmd(ob, 1, 'observe-claude', { resume: `nat-obs-${i}` });
      rt.command(oc);
      expect((await waitFor(() => link.res(oc.cid))).ok).toBe(true);
    }

    // Open two live non-observe bindings (reaching opt-in maxBindings = 2).
    const b1 = bid('1');
    const b2 = bid('2');
    const b3 = bid('3');
    const b4 = bid('4');
    const b5 = bid('5');

    const c1 = openCmd(b1, 1, 'drive-claude');
    const c2 = openCmd(b2, 1, 'drive-claude');
    rt.command(c1);
    rt.command(c2);
    expect((await waitFor(() => link.res(c1.cid))).ok).toBe(true);
    expect((await waitFor(() => link.res(c2.cid))).ok).toBe(true);

    // While both non-observe bindings are live, a third non-observe binding is refused with an actionable message; an observe binding still succeeds.
    const c3Refused = openCmd(b3, 1, 'drive-claude');
    rt.command(c3Refused);
    const res3 = await waitFor(() => link.res(c3Refused.cid));
    expect(res3).toMatchObject({ ok: false, error: { code: 'limit_reached' } });
    expect(res3.error?.message).toContain('limits.maxBindings');

    const obsExtra = bid('o');
    const cObsExtra = openCmd(obsExtra, 1, 'observe-agy', { resume: 'nat-obs-extra' });
    rt.command(cObsExtra);
    expect((await waitFor(() => link.res(cObsExtra.cid))).ok).toBe(true);

    // Both b1 and b2 exit — even BEFORE host acks them, they are ended and stop counting.
    drive.opened.get(b1)!.exit();
    drive.opened.get(b2)!.exit();
    await waitFor(() => link.evs(b1).find((e) => e.closed));
    await waitFor(() => link.evs(b2).find((e) => e.closed));
    expect(rt.journal.bindings.get(b1)?.ended).toBe(true);
    expect(rt.journal.bindings.get(b2)?.ended).toBe(true);

    // Two new live non-observe bindings open without limit_reached.
    const c4 = openCmd(b4, 1, 'drive-claude');
    const c5 = openCmd(b5, 1, 'drive-claude');
    rt.command(c4);
    rt.command(c5);
    expect((await waitFor(() => link.res(c4.cid))).ok).toBe(true);
    expect((await waitFor(() => link.res(c5.cid))).ok).toBe(true);

    // Reviving ended b2 while 2 live non-observe bindings are already held is refused with limit_reached.
    const c2Revive: ExecCmd = { t: 'cmd', cid: execCid.open(b2, 1, 2), n: 2, op: 'open', bid: b2, gen: 2, he: 1, harness: 'drive-claude', run };
    rt.command(c2Revive);
    expect(await waitFor(() => link.res(c2Revive.cid))).toMatchObject({ ok: false, error: { code: 'limit_reached' } });

    // Explicitly closing a live headless binding (`op: 'close'`) frees its live slot immediately.
    const close5: ExecCmd = { t: 'cmd', cid: execCid.close(b5, 1, 1), n: 2, op: 'close', bid: b5, gen: 1, he: 1, reason: 'idle' };
    rt.command(close5);
    expect((await waitFor(() => link.res(close5.cid))).ok).toBe(true);
    expect(rt.journal.bindings.get(b5)?.ended).toBe(true);

    // With 1 slot free, two concurrent opens for different bids cannot both succeed: exactly one opens, the other gets limit_reached.
    const b6 = bid('6');
    const b7 = bid('7');
    const c6 = openCmd(b6, 1, 'drive-claude');
    const c7 = openCmd(b7, 1, 'drive-claude');
    rt.command(c6);
    rt.command(c7);
    const r6 = await waitFor(() => link.res(c6.cid));
    const r7 = await waitFor(() => link.res(c7.cid));
    expect([r6.ok, r7.ok].sort()).toEqual([false, true]);
    expect((r6.ok ? r7 : r6).error?.code).toBe('limit_reached');
  });

  it('heals already-stuck ended observe bindings at startup (reopenObserved / hello) and closes dead un-ended ones', async () => {
    const dir = tmp('aio-bind-heal-');
    // Seed a journal on disk mimicking the stuck 32-binding state: 3 ended+acked observe bindings and 1 un-ended observe binding whose agent is gone.
    const j0 = Journal.open(dir);
    for (const [ch, harness] of [
      ['a', 'observe-claude'],
      ['b', 'observe-codex'],
      ['c', 'observe-agy'],
    ] as const) {
      const id = bid(ch);
      j0.append({ k: 'bind', bid: id, esid: `e_${ch.repeat(26)}`, gen: 1, he: 1, harness, open: { harness, run, resume: `nat-${ch}` }, nativeId: `nat-${ch}` });
      j0.append({ k: 'res', bid: id, cid: execCid.open(id, 1, 1), n: 1, ok: true });
      j0.append({ k: 'rack', bid: id, n: 1 });
      j0.append({
        k: 'ev',
        bid: id,
        esid: `e_${ch.repeat(26)}`,
        gen: 1,
        x: 1,
        cls: 'A',
        e: { ts: 1, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'the terminal agent exited' } },
        closed: { reason: 'the terminal agent exited' },
      });
      j0.append({ k: 'ack', bid: id, x: 1 });
    }
    const deadBid = bid('d');
    j0.append({ k: 'bind', bid: deadBid, esid: `e_${'d'.repeat(26)}`, gen: 1, he: 1, harness: 'observe-agy', open: { harness: 'observe-agy', run, resume: 'nat-dead' }, nativeId: 'nat-dead' });
    j0.append({ k: 'res', bid: deadBid, cid: execCid.open(deadBid, 1, 1), n: 1, ok: true });
    j0.append({ k: 'rack', bid: deadBid, n: 1 });
    j0.close();

    // Start a fresh HostRuntime on that journal with observe adapters reporting the dead agent gone.
    const { rt, obsAgy } = makeRuntime({ journalDir: dir, maxBindings: 2 });
    obsAgy.failOpen = true;
    expect(rt.journal.bindings.size).toBe(4);

    await rt.reopenObserved();
    // All 3 ended+acked observe bindings were healed immediately; deadBid could not reopen and is now ended.
    expect(rt.journal.bindings.has(bid('a'))).toBe(false);
    expect(rt.journal.bindings.has(bid('b'))).toBe(false);
    expect(rt.journal.bindings.has(bid('c'))).toBe(false);
    expect(rt.journal.bindings.get(deadBid)?.ended).toBe(true);

    // Connect and verify hello omits the 3 healed bindings and only replays deadBid's closed event.
    const link = await connect(rt);
    const hello = link.frames.find((f) => f.t === 'hello')!;
    expect(hello.t === 'hello' ? hello.bindings.map((x) => x.bid) : []).toEqual([deadBid]);

    const closedEv = await waitFor(() => link.evs(deadBid).find((e) => e.closed));
    rt.ack({ t: 'ack', a: { [deadBid]: closedEv.x } });
    expect(rt.journal.bindings.size).toBe(0);
  });

  it('answers an open that follows an observe binding\'s terminal again `rebound` and `followed`, holding no requests, as a pane followed again; a driven binding not live is rebuilt (decision 68)', async () => {
    const dir = tmp('aio-bind-refollow-');
    const ob = bid('r');
    const db = bid('s');
    const j0 = Journal.open(dir);
    for (const [id, harness, nativeId] of [
      [ob, 'observe-claude', 'nat-r'],
      [db, 'drive-claude', 'nat-s'],
    ] as const) {
      j0.append({ k: 'bind', bid: id, esid: `e_${id.slice(-1).repeat(26)}`, gen: 1, he: 1, harness, open: { harness, run, resume: nativeId }, nativeId });
      j0.append({ k: 'res', bid: id, cid: execCid.open(id, 1, 1), n: 1, ok: true });
      j0.append({ k: 'rack', bid: id, n: 1 });
    }
    j0.close();
    // A new executor process on that journal: neither binding is live here.
    const { rt } = makeRuntime({ journalDir: dir });
    const link = await connect(rt);

    const again: ExecCmd = { ...openCmd(ob, 2, 'observe-claude', { resume: 'nat-r' }), cid: execCid.open(ob, 1, 2), gen: 2 };
    rt.command(again);
    const res = await waitFor(() => link.res(again.cid));
    expect(res).toMatchObject({ ok: true, value: { mode: 'rebound', nativeId: 'nat-r', openRequests: [], followed: true } });

    // Live now: a rebind of it says the same.
    const esid = (res.value as { esid: string }).esid;
    const rebind: ExecCmd = { ...openCmd(ob, 3, 'observe-claude', { resume: 'nat-r', esid }), cid: execCid.open(ob, 1, 3), gen: 3 };
    rt.command(rebind);
    expect(await waitFor(() => link.res(rebind.cid))).toMatchObject({ ok: true, value: { mode: 'rebound', esid, openRequests: [], followed: true } });

    // A driven binding has no terminal of its own to follow: rebuilt, its requests gone with its process.
    const driven: ExecCmd = { ...openCmd(db, 2, 'drive-claude', { resume: 'nat-s' }), cid: execCid.open(db, 1, 2), gen: 2 };
    rt.command(driven);
    const dres = await waitFor(() => link.res(driven.cid));
    expect(dres).toMatchObject({ ok: true, value: { mode: 'rebuilt' } });
    expect((dres.value as { followed?: unknown }).followed).toBeUndefined();
  });

  it('asks a live followed terminal session, and no driven one, to re-offer its own questions on each host rebind (RS-7)', async () => {
    const { rt, obsCodex, drive } = makeRuntime();
    const link = await connect(rt);
    const rebindTwice = async (b: string, harness: string, extra: Record<string, unknown>) => {
      const first = openCmd(b, 1, harness, extra);
      rt.command(first);
      const esid = ((await waitFor(() => link.res(first.cid))).value as { esid: string }).esid;
      for (const n of [2, 3]) {
        const again: ExecCmd = { ...openCmd(b, n, harness, { ...extra, esid }), cid: execCid.open(b, 1, n), gen: n };
        rt.command(again);
        expect(await waitFor(() => link.res(again.cid))).toMatchObject({ ok: true, value: { mode: 'rebound', esid } });
      }
    };
    await rebindTwice(bid('q'), 'observe-codex', { resume: 'nat-q' });
    expect(obsCodex.opened.get(bid('q'))!.reoffers).toBe(2);
    await rebindTwice(bid('t'), 'drive-claude', {});
    expect(drive.opened.get(bid('t'))!.reoffers).toBe(0);
  });

  it('never discards unacked offline ended observe bindings, and bounds settled ended non-observe bindings to max((maxBindings ?? 64) * 2, 128)', async () => {
    const dir = tmp('aio-bind-cap-');
    const j0 = Journal.open(dir);
    // 135 settled ended non-observe bindings + 3 unacked offline ended observe bindings.
    for (let i = 0; i < 135; i++) {
      const id = `b_${String(i).padStart(26, '0')}`;
      j0.append({ k: 'bind', bid: id, esid: `e_${String(i).padStart(26, '0')}`, gen: 1, he: 1, harness: 'drive-claude', open: { harness: 'drive-claude', run }, nativeId: `nat-d-${i}` });
      j0.append({ k: 'res', bid: id, cid: execCid.open(id, 1, 1), n: 1, ok: true });
      j0.append({ k: 'rack', bid: id, n: 1 });
      j0.append({ k: 'end', bid: id });
    }
    for (let i = 0; i < 3; i++) {
      const id = `b_obs${String(i).padStart(23, '0')}`;
      j0.append({ k: 'bind', bid: id, esid: `e_obs${String(i).padStart(23, '0')}`, gen: 1, he: 1, harness: 'observe-claude', open: { harness: 'observe-claude', run, resume: `nat-o-${i}` }, nativeId: `nat-o-${i}` });
      j0.append({
        k: 'ev',
        bid: id,
        esid: `e_obs${String(i).padStart(23, '0')}`,
        gen: 1,
        x: 1,
        cls: 'A',
        e: { ts: 1, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'exited' } },
        closed: { reason: 'the terminal agent exited' },
      });
    }
    j0.close();

    const { rt } = makeRuntime({ journalDir: dir });
    expect(rt.journal.bindings.size).toBe(138);
    await rt.hello();
    // Settled non-observe cap is 128 (7 oldest evicted); all 3 unacked observe bindings are preserved intact.
    expect(rt.journal.bindings.size).toBe(131);
    expect(rt.journal.bindings.has(`b_${'0'.repeat(26)}`)).toBe(false);
    expect(rt.journal.bindings.has(`b_${'134'.padStart(26, '0')}`)).toBe(true);
    expect(rt.journal.bindings.has(`b_obs${'0'.padStart(23, '0')}`)).toBe(true);
    expect(rt.journal.bindings.has(`b_obs${'2'.padStart(23, '0')}`)).toBe(true);
  });

  it('an unknown hello leaves the first good pane list due immediately, then updates are throttled #RS-10 #OV-9', async () => {
    const observer = new Observer({ claudeConfigDirs: [], codexHomes: [], agyHomes: [] });
    const nativeId = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
    let present = true;
    observer.discovery.scan = async () => present ? [{
      owner: 'pid:101:1000', pid: 101, startSec: 1000,
      entry: {
        ref: 'd_aaaaaaaaaa', harness: 'observe-claude', kind: 'claude-code', nativeId, bound: true, live: true,
        startedAt: 1_000_000, where: { mux: 'herdr', server: 'default', pane: 'w1:p9' }, state: 'idle', input: 'pane',
      },
    }] : [];
    const { rt } = makeRuntime({ observer });
    const link = await connect(rt);
    expect(link.frames.find((f) => f.t === 'hello')).toMatchObject({ observedState: 'unknown' });
    const lists = () => link.frames.filter((f) => f.t === 'observed');
    await observer.scan();
    expect(lists()).toMatchObject([{ rev: 1, list: [{ nativeId, bound: true, where: { pane: 'w1:p9' } }] }]);
    present = false;
    await observer.scan();
    expect(lists()).toHaveLength(1);
    expect(rt.flushObservedIfNeeded()).toBe(true);
    expect(lists()[1]).toMatchObject({ rev: 2, list: [] });
  });

  it('caps hello.observed at 64 for older hosts without observed.512, sends up to 512 with observed.512, and enforces frame byte budget', async () => {
    const fakeEntries = Array.from({ length: 80 }, (_, i) => ({
      ownerKey: `claude:p${i}`,
      pid: 1000 + i,
      entry: {
        ref: `d_${String(i).padStart(8, '0')}`,
        harness: 'observe-claude',
        kind: 'claude-code',
        nativeId: `nat-${i}`,
        bound: true,
        live: true,
        startedAt: 1000 + i,
        cwd: `~/work/project-${i}`,
        where: { mux: 'herdr', server: 'default', pane: `w1:p${i}` },
        state: 'idle',
        input: 'none',
      },
    }));
    const observer = new Observer();
    observer.discovery.scan = async () => fakeEntries;
    await observer.scan();

    // Byte budget trims cleanly when serialized entries exceed maxBytes.
    const small = observer.entries({ maxEntries: 512, maxBytes: 1500 });
    expect(small.length).toBeGreaterThan(0);
    expect(small.length).toBeLessThan(80);
    expect(Buffer.byteLength(JSON.stringify(small), 'utf8')).toBeLessThanOrEqual(1500);

    const dir = tmp('aio-obs512-');
    const j = Journal.open(dir);
    const rt = new HostRuntime({ hostId: HOST_ID, journal: j, config: makeConfig([]), log: quietLog(), observer });
    runtimes.push(rt);

    // Older host (no observed.512): hello.observed capped at 64.
    const oldLink = new MockLink();
    await rt.welcome(oldLink, { t: 'welcome', v: 1, hostId: HOST_ID, hostEpoch: 1, linkEpoch: 1, limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window }, features: [] });
    const oldHello = oldLink.frames.find((f): f is ExecHello => f.t === 'hello');
    expect(oldHello?.observed).toHaveLength(EXEC_OBSERVED_LEGACY_MAX_ENTRIES);

    // Modern host advertising observed.512: hello.observed carries all 80 entries.
    const newLink = new MockLink();
    await rt.welcome(newLink, { t: 'welcome', v: 1, hostId: HOST_ID, hostEpoch: 1, linkEpoch: 2, limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window }, features: [EXEC_HOST_FEATURES.observed512] });
    const newHello = newLink.frames.find((f): f is ExecHello => f.t === 'hello');
    expect(newHello?.observed).toHaveLength(80);
  });

  it('defers onClosed while opening so held observe close notice sets closed.reason in strict order (P1-5)', async () => {
    const { rt, obsClaude } = makeRuntime();
    const link = await connect(rt);
    const oldId = 'nat-claude-open-race-1';
    const newId = 'nat-claude-open-race-2';
    const switchMsg = `switched to conversation ${newId}: this session ended and its history is kept`;

    // Adapter emits the switch notice and exits immediately on open (triggering closed between live.set and opened()).
    obsClaude.open = async (args) => {
      const s = new ControllableSession(args.resume ?? oldId);
      obsClaude.opened.set(args.sessionKey, s);
      s.push({
        ts: Date.now(),
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'notice', code: 'other', message: switchMsg },
      });
      s.exit();
      return s;
    };

    const b = bid('r');
    const cmd = openCmd(b, 1, 'observe-claude', { resume: oldId });
    rt.command(cmd);
    const res = await waitFor(() => link.res(cmd.cid));
    expect(res.ok).toBe(true);

    const closedEv = await waitFor(() => link.evs(b).find((e) => e.closed));
    expect(closedEv.closed).toEqual({ reason: switchMsg });
  });

  it('tracks hasLiveBinding, keeps observe bindings alive when reopenObserved hits observe_unavailable, and recovers on unchanged scan + resume', async () => {
    const dir = tmp('aio-reopen-unavail-');
    let psFails = false;
    const T = 1_796_000_000;
    const base = tmp('aio-reopen-claude-');
    const c = claudeDir(base);
    const nativeId = '5b1e0c2a-9999-4c2d-9e3f-0a1b2c3d4e5f';
    const cwd = join(base, 'work', 'proj');
    mkdirSync(cwd, { recursive: true });
    c.transcript(cwd, nativeId, [{ type: 'user', message: { content: 'hi' } }]);
    c.registry(8801, { sessionId: nativeId, cwd, procStartSec: T, status: 'idle' });
    const observer = new Observer({
      claudeConfigDirs: [c.dir],
      ps: () => {
        if (psFails) throw new Error('ps unavailable');
        return psText([
          { pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
          { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
          { pid: 8801, ppid: 200, startSec: T, command: 'claude' },
        ]);
      },
      herdr: 'off',
      scanMs: 25,
    });
    const j0 = Journal.open(dir);
    const bObs = bid('o');
    j0.append({ k: 'bind', bid: bObs, esid: 'e_aaaaaaaaaaaaaaaaaaaaaaaaaa', gen: 1, he: 1, harness: 'observe-claude', open: { harness: 'observe-claude', run, resume: nativeId }, nativeId }, true);
    j0.close();

    // Prime initial scan so observer already holds the entry before failing.
    await observer.scan();
    const prevWire = JSON.stringify(observer.entries());
    const prevRev = observer.rev;

    const { rt, obsClaude } = makeRuntime({ journalDir: dir, observer });
    expect(rt.hasLiveBinding(bObs)).toBe(false);
    obsClaude.open = async (args) => {
      if (psFails) throw Object.assign(new Error('could not verify terminal agents right now (scan failed)'), { code: 'observe_unavailable' });
      const s = new ControllableSession(args.resume ?? nativeId);
      obsClaude.opened.set(args.sessionKey, s);
      return s;
    };

    psFails = true;
    await observer.scan();
    expect(observer.failed).toBe(true);
    await rt.reopenObserved();
    // Binding was NOT marked ended with 'the terminal agent exited'; remains unended for retry.
    expect(rt.journal.bindings.get(bObs)?.ended).toBeFalsy();
    expect(rt.hasLiveBinding(bObs)).toBe(false);

    // Recovering with an unchanged entries() list (wire === prevWire, rev unchanged) still notifies HostRuntime and reopens bObs!
    psFails = false;
    await observer.scan();
    expect(observer.failed).toBe(false);
    expect(observer.rev).toBe(prevRev);
    expect(JSON.stringify(observer.entries())).toBe(prevWire);
    await waitFor(() => rt.hasLiveBinding(bObs));
    expect(rt.journal.bindings.get(bObs)?.ended).toBeFalsy();

    // Also verify resume() runs snapshot(0) before reopenObserved() and opens unended bindings.
    const bObs2 = bid('n');
    rt.journal.append({ k: 'bind', bid: bObs2, esid: 'e_bbbbbbbbbbbbbbbbbbbbbbbbbb', gen: 1, he: 1, harness: 'observe-claude', open: { harness: 'observe-claude', run, resume: nativeId }, nativeId }, true);
    const link = new MockLink();
    await rt.welcome(link, { t: 'welcome', v: 1, hostId: HOST_ID, hostEpoch: 1, linkEpoch: 1, limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window }, features: [] });
    await rt.resume({ t: 'resume', acks: {}, racks: {}, bindings: { [bObs]: 'keep', [bObs2]: 'keep' }, jidKnown: true, syncN: 1 });
    await waitFor(() => rt.hasLiveBinding(bObs2));
    expect(rt.journal.bindings.get(bObs2)?.ended).toBeFalsy();
  });

  it('driven() and launched() exclude only live bindings so interactive /resume of ended driven or closed pane sessions is observed', async () => {
    const host = new FakeHost();
    const url = await host.ready();
    const base = tmp('aio-excl-live-');
    const c = claudeDir(base);
    mkdirSync(join(base, 'bin'), { recursive: true });
    const fakeClaudeBin = join(base, 'bin', 'claude');
    writeFileSync(fakeClaudeBin, '#!/bin/sh\ncase "$*" in *--version*) echo "2.1.322 (Claude Code)"; exit 0 ;; esac\nexec sleep 60\n');
    chmodSync(fakeClaudeBin, 0o755);
    const s = setup(url, {
      harnesses: {
        claude: { use: 'claude-code', executable: fakeClaudeBin, configDir: c.dir },
      },
      observe: { claudeConfigDirs: [c.dir], harnesses: ['claude-code'], herdr: 'off' },
    });
    const T = 1_796_000_000;
    const liveDrivenId = '5b1e0c2a-1001-4c2d-9e3f-0a1b2c3d4e5f';
    const endedDrivenId = '5b1e0c2a-1002-4c2d-9e3f-0a1b2c3d4e5f';
    const closedPaneId = '5b1e0c2a-1003-4c2d-9e3f-0a1b2c3d4e5f';
    const activePaneId = '5b1e0c2a-1004-4c2d-9e3f-0a1b2c3d4e5f';
    for (const id of [liveDrivenId, endedDrivenId, closedPaneId, activePaneId]) {
      c.transcript(s.work, id, [{ type: 'user', message: { content: 'hi' } }]);
    }

    // Seed journal with an ended driven binding, a closed pane launch, and an active (unended) pane launch.
    const jDir = join(s.stateDir, 'hosts', HOST_ID, 'journal');
    const j0 = Journal.open(jDir);
    const bEnded = bid('d');
    const bPaneClosed = bid('p');
    const bPaneActive = bid('a');
    j0.append({ k: 'bind', bid: bEnded, esid: 'e_dddddddddddddddddddddddddd', gen: 1, he: 1, harness: 'claude', open: { harness: 'claude', run }, nativeId: endedDrivenId }, true);
    j0.append({ k: 'end', bid: bEnded }, true);
    j0.append({ k: 'bind', bid: bPaneClosed, esid: 'e_pppppppppppppppppppppppppp', gen: 1, he: 1, harness: 'claude', open: { harness: 'claude', run, pane: { start: 'turn' } }, nativeId: closedPaneId }, true);
    j0.append({ k: 'launch', bid: bPaneClosed, cid: 'o:1', server: 'default', pane: 'w1:p2', pid: 9090, start: T - 500, uuid: closedPaneId, launchId: 'l_1', kind: 'claude-code' }, true);
    j0.append({ k: 'end', bid: bPaneClosed }, true);
    j0.append({ k: 'bind', bid: bPaneActive, esid: 'e_aaaaaaaaaaaaaaaaaaaaaaaaaa', gen: 1, he: 1, harness: 'claude', open: { harness: 'claude', run, pane: { start: 'turn' } }, nativeId: activePaneId }, true);
    j0.append({ k: 'launch', bid: bPaneActive, cid: 'o:2', server: 'default', pane: 'w1:p3', pid: 9091, start: T - 400, uuid: activePaneId, launchId: 'l_2', kind: 'claude-code' }, true);
    j0.close();

    // Hand-opened `claude` processes (no `--resume` in argv):
    // 9101 holds liveDrivenId (excluded only while bLive is live),
    // 9102 holds endedDrivenId (interactive /resume -> MUST be observed),
    // 9103 holds closedPaneId (interactive /resume -> MUST be observed),
    // 9104 holds activePaneId (excluded while active pane launch exists in journal).
    c.registry(9101, { sessionId: liveDrivenId, cwd: s.work, procStartSec: T, status: 'idle' });
    c.registry(9102, { sessionId: endedDrivenId, cwd: s.work, procStartSec: T + 1, status: 'idle' });
    c.registry(9103, { sessionId: closedPaneId, cwd: s.work, procStartSec: T + 2, status: 'idle' });
    c.registry(9104, { sessionId: activePaneId, cwd: s.work, procStartSec: T + 3, status: 'idle' });

    const exec: RunningExecutor = await startExecutor({
      stateDir: s.stateDir,
      configPath: s.configPath,
      log: quietLog(),
      timers: { backoffMinMs: 20, backoffMaxMs: 50, refusedMs: 200 },
      pane: { execve: false },
      observe: {
        ps: () =>
          psText([
            { pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
            { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
            { pid: 9101, ppid: 200, startSec: T, command: 'claude' },
            { pid: 9102, ppid: 200, startSec: T + 1, command: 'claude' },
            { pid: 9103, ppid: 200, startSec: T + 2, command: 'claude' },
            { pid: 9104, ppid: 200, startSec: T + 3, command: 'claude' },
          ]),
        scanMs: 30,
      },
    });
    try {
      await host.hello();
      host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
      const rt = exec.runtimes.get(HOST_ID)!;
      expect(rt.journal.panes.has(bPaneClosed)).toBe(true);
      expect(rt.journal.panes.has(bPaneActive)).toBe(true);

      const beforeIds = new Set((await exec.observer!.scan()).map((e) => e.entry.nativeId));
      expect(beforeIds.has(endedDrivenId)).toBe(true);
      expect(beforeIds.has(closedPaneId)).toBe(true);
      expect(beforeIds.has(activePaneId)).toBe(false);

      // Open a live driven binding (`bLive`) on `claude` with `resume: liveDrivenId`: excluded while live, observed again once closed.
      const bLive = bid('l');
      const openRes = await host.cmd({ cid: execCid.open(bLive, 1, 1), n: 1, op: 'open', bid: bLive, gen: 1, he: 1, harness: 'claude', cwd: s.work, run, resume: liveDrivenId });
      expect(openRes.ok).toBe(true);
      expect(rt.hasLiveBinding(bLive)).toBe(true);
      const whileLiveIds = new Set((await exec.observer!.scan()).map((e) => e.entry.nativeId));
      expect(whileLiveIds.has(liveDrivenId)).toBe(false);
      expect(whileLiveIds.has(endedDrivenId)).toBe(true);
      expect(whileLiveIds.has(closedPaneId)).toBe(true);
      expect(whileLiveIds.has(activePaneId)).toBe(false);

      const closeRes = await host.cmd({ cid: execCid.close(bLive, 1, 1), n: 2, op: 'close', bid: bLive, gen: 1, he: 1, reason: 'test' });
      expect(closeRes.ok).toBe(true);
      expect(rt.hasLiveBinding(bLive)).toBe(false);
      const afterCloseIds = new Set((await exec.observer!.scan()).map((e) => e.entry.nativeId));
      expect(afterCloseIds.has(liveDrivenId)).toBe(true);
    } finally {
      await exec.stop();
      await host.close();
    }
  }, 15_000);
});
