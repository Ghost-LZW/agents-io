import { afterEach, describe, expect, it } from 'vitest';
import {
  EXEC_LIMITS,
  execCid,
  type ExecCmd,
  type ExecEv,
  type ExecExecutorFrame,
  type ExecRes,
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessSession,
  type RunSpec,
} from '@agents-io/protocol';
import { HostRuntime, type LinkPort } from '../src/bindings.js';
import type { ExecutorConfig, Instance } from '../src/config.js';
import { Journal } from '../src/journal.js';
import { HOST_ID, bid, quietLog, run, tmp } from './helpers.js';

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

function makeConfig(instances: Instance[]): ExecutorConfig {
  const work = tmp('aio-win-work-');
  return {
    path: `${work}/config.json`,
    hosts: new Map(),
    instances: new Map(instances.map((i) => [i.name, i])),
    cwdRoots: [work],
    defaultCwd: work,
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

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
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

const noticeEv = (msg: string): HarnessEvent => ({
  ts: Date.now(),
  level: 'detail',
  audience: 'status',
  durability: 'durable',
  body: { t: 'notice', code: 'other', message: msg },
});

const runtimes: HostRuntime[] = [];
afterEach(async () => {
  for (const r of runtimes.reverse()) {
    await r.stop().catch(() => undefined);
    r.journal.close();
  }
  runtimes.length = 0;
});

function makeRuntime(journalDir?: string) {
  const obs = new ControllableAdapter('observe-claude');
  const drive = new ControllableAdapter('drive-claude');
  const cfg = makeConfig([
    makeInstance('observe-claude', 'claude-code', obs, 'observe'),
    makeInstance('drive-claude', 'claude-code', drive, 'drive'),
  ]);
  const dir = journalDir ?? tmp('aio-win-journal-');
  const journal = Journal.open(dir);
  const logs: string[] = [];
  const rt = new HostRuntime({ hostId: HOST_ID, journal, config: cfg, log: quietLog(logs) });
  runtimes.push(rt);
  return { rt, journal, obs, drive };
}

async function connect(rt: HostRuntime, window: { events: number; bytes: number } = EXEC_LIMITS.window): Promise<MockLink> {
  const link = new MockLink();
  await rt.welcome(link, {
    t: 'welcome',
    v: 1,
    hostId: HOST_ID,
    hostEpoch: 1,
    linkEpoch: 1,
    limits: { maxFrame: EXEC_LIMITS.maxFrame, window },
    features: ['respond'],
  });
  await rt.resume({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  return link;
}

async function openBinding(rt: HostRuntime, link: MockLink, b: string, harness: string, adapter: ControllableAdapter, extra: Record<string, unknown> = {}) {
  const cmd = openCmd(b, 1, harness, extra);
  rt.command(cmd);
  const res = await waitFor(() => link.res(cmd.cid));
  expect(res.ok).toBe(true);
  rt.rack({ t: 'rack', r: { [b]: 1 } });
  return adapter.opened.get(b)!;
}

describe('HostRuntime per-binding fair send window #HX-6', () => {
  it('delivers events on a newly opened driven binding immediately even after an unpulled binding filled the entire window', async () => {
    const { rt, obs, drive } = makeRuntime();
    const link = await connect(rt, { events: 8, bytes: 1024 * 1024 });

    const bObs = bid('a');
    const sObs = await openBinding(rt, link, bObs, 'observe-claude', obs, { resume: 'nat-obs' });
    // Unpulled binding A fills the entire 8-event window alone and never acks.
    for (let i = 0; i < 16; i++) sObs.push(noticeEv(`obs-${i}`));
    await waitFor(() => link.evs(bObs).length === 8);

    // Now driven binding B opens and emits events: it must deliver immediately (Pass 1 anti-starvation).
    const bDrive = bid('b');
    const sDrive = await openBinding(rt, link, bDrive, 'drive-claude', drive);
    for (let i = 0; i < 4; i++) sDrive.push(noticeEv(`drv-${i}`));
    await waitFor(() => link.evs(bDrive).length === 4);

    // Binding A stayed at 8 (no extra unpulled events leaked), while B delivered its fair share (8 / 2 = 4).
    expect(link.evs(bObs)).toHaveLength(8);
    expect(link.evs(bDrive)).toHaveLength(4);
  });

  it('keeps delivering on an active driven binding across acks while a concurrent unpulled binding stays bounded', async () => {
    const { rt, obs, drive } = makeRuntime();
    const link = await connect(rt, { events: 8, bytes: 1024 * 1024 });

    const bObs = bid('c');
    const bDrive = bid('d');
    const sObs = await openBinding(rt, link, bObs, 'observe-claude', obs, { resume: 'nat-obs-2' });
    const sDrive = await openBinding(rt, link, bDrive, 'drive-claude', drive);

    // Emit bursts on both simultaneously; B acks while A never acks.
    for (let i = 0; i < 20; i++) sObs.push(noticeEv(`obs-${i}`));
    for (let i = 0; i < 20; i++) sDrive.push(noticeEv(`drv-${i}`));

    // Wait for both to start delivering, then ack B's events in batches while keeping B active.
    let acked = 0;
    while (acked < 20) {
      await waitFor(() => link.evs(bDrive).length > acked);
      const highest = link.evs(bDrive).at(-1)!.x;
      acked = highest;
      rt.ack({ t: 'ack', a: { [bDrive]: acked } });
    }

    expect(link.evs(bDrive)).toHaveLength(20);
    // Unpulled binding A never exceeds the 8-event link window even while B delivered 20 events.
    expect(link.evs(bObs).length).toBeLessThanOrEqual(8);
  });

  it('gives a single active binding the full window.events even with 100 retained ended bindings in the journal', async () => {
    const dir = tmp('aio-win-retained-');
    const prep = Journal.open(dir);
    for (let i = 0; i < 100; i++) {
      const b = `b_${String(i).padStart(26, '0')}`;
      prep.append({
        k: 'bind',
        bid: b,
        esid: `e_${String(i).padStart(26, '0')}`,
        gen: 1,
        he: 1,
        harness: 'drive-claude',
        open: { gen: 1, harness: 'drive-claude', run },
      });
      prep.append({ k: 'end', bid: b, reason: 'done' });
    }
    prep.sync();
    prep.close();

    const { rt, drive } = makeRuntime(dir);
    expect(rt.journal.bindings.size).toBe(100);
    const link = await connect(rt, { events: 64, bytes: 1024 * 1024 });

    const bActive = bid('e');
    const sActive = await openBinding(rt, link, bActive, 'drive-claude', drive);
    for (let i = 0; i < 64; i++) sActive.push(noticeEv(`act-${i}`));

    // Must receive all 64 events in one window, NOT floor(64 / 101) = 1.
    await waitFor(() => link.evs(bActive).length === 64);
    expect(link.evs(bActive)).toHaveLength(64);
  });

  it('caps Pass 1 global overshoot at 2 * window.bytes across many bindings with large frames', async () => {
    const { rt, drive } = makeRuntime();
    const link = await connect(rt, { events: 8, bytes: 1024 });

    const bids: string[] = [];
    const sessions: ControllableSession[] = [];
    for (let i = 0; i < 12; i++) {
      const b = `b_${String(i + 200).padStart(26, '0')}`;
      bids.push(b);
      sessions.push(await openBinding(rt, link, b, 'drive-claude', drive));
    }

    const payload = 'x'.repeat(450); // ~510-530 bytes serialized per event
    for (let i = 0; i < 12; i++) {
      sessions[i]!.push(noticeEv(payload));
    }

    await waitFor(() => link.frames.filter((f) => f.t === 'ev').length > 0);
    // Give flushNow a tick to settle all frames for this pump cycle.
    await new Promise((r) => setTimeout(r, 30));

    const sentEvs = link.frames.filter((f): f is ExecEv => f.t === 'ev');
    const totalSentBytes = sentEvs.reduce((sum, ev) => sum + JSON.stringify(ev.e).length, 0);
    expect(sentEvs.length).toBeLessThan(12);
    expect(totalSentBytes).toBeLessThanOrEqual(1024 * 2);
  });

  it('does not let idle unacked bindings with no unsent events dilute active binding fair share #HX-6', async () => {
    const { rt, drive } = makeRuntime();
    const link = await connect(rt, { events: 8, bytes: 1024 * 1024 });

    // Create 6 idle bindings that each hold 1 unacked event and have NO further unsent events.
    for (let i = 0; i < 6; i++) {
      const b = `b_${String(i + 300).padStart(26, '0')}`;
      const s = await openBinding(rt, link, b, 'drive-claude', drive);
      s.push(noticeEv(`idle-${i}`));
      await waitFor(() => link.evs(b).length === 1);
    }

    // Active binding opens and emits 8 events; idle bindings have no unsent events, so active
    // binding must not be starved to floor(8 / 7) = 1 — it gets the full fair share (within 2x overshoot).
    const bAct = bid('z');
    const sAct = await openBinding(rt, link, bAct, 'drive-claude', drive);
    for (let i = 0; i < 8; i++) sAct.push(noticeEv(`act-${i}`));

    await waitFor(() => link.evs(bAct).length === 8);
    expect(link.evs(bAct)).toHaveLength(8);
  });
});
