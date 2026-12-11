import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BodyOf, ListenTimer, Origin, ScheduleView, SessionEvent } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { Gateway, LocalClient, readTokenFile, resolveConfig, tokenPath, type GatewayOptions, type Outcome } from '@agents-io/kernel';
import { builtinHarnesses, builtinModules } from '../src/bundle.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const worker = join(here, 'fixtures', 'restart-input-worker.ts');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];

interface WorkerProc {
  child: ChildProcess;
  out: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const dirs: string[] = [];
const procs: WorkerProc[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function makeDir(prefix = 'aio-self-wake-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const p of procs.splice(0)) {
    if (p.child.exitCode === null && p.child.signalCode === null) {
      try {
        p.child.kill('SIGKILL');
      } catch {
        // already exited
      }
      await p.exited;
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function spawnWorker(env: Record<string, string>): Promise<WorkerProc> {
  let out = '';
  const child = spawn(process.execPath, [...loader, worker], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AIO_CONFIG: '', AIO_SOCKET: '', ...env },
  });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (out += String(d)));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const p: WorkerProc = { child, out: () => out, exited };
  procs.push(p);
  await waitFor(`worker READY (${out})`, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`worker exited early:\n${out}`);
    return out.includes('READY');
  });
  return p;
}

async function connectClient(socketPath: string): Promise<LocalClient> {
  const c = await LocalClient.connect(socketPath);
  const tok = readTokenFile(tokenPath(socketPath));
  await c.hello({ token: tok, name: 'self-wake-test' });
  cleanups.push(() => c.close());
  return c;
}

function readDbEvents(dataDir: string, sessionKey: string): SessionEvent[] {
  const dbPath = join(dataDir, 'log.sqlite');
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    const rows = db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq ASC').all(sessionKey) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as SessionEvent);
  } finally {
    db.close();
  }
}

function readWorkerLog(logFile: string): Record<string, unknown>[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const of = <T extends SessionEvent['body']['t']>(evs: SessionEvent[], t: T): BodyOf<T>[] =>
  evs.map((e) => e.body).filter((b): b is BodyOf<T> => b.t === t);

function sessionAgentOrigin(sessionKey: string, agent = 'chat'): Origin {
  return {
    kind: 'agent',
    principal: null,
    evidence: 'daemon',
    declared: `session:${sessionKey}`,
    via: `agent:${agent}`,
    adapter: 'agent',
  };
}

function ownerOrigin(): Origin {
  return {
    kind: 'human',
    principal: { id: 'local:me', labels: ['owner'] },
    evidence: 'device_only',
    via: 'local:me',
    adapter: 'local',
  };
}

interface StartWorldOpts {
  dir?: string;
  policy?: Record<string, unknown>;
  agents?: Record<string, unknown>;
  reachListen?: GatewayOptions['reachListen'];
  harness?: FakeHarness;
}

async function startWorld(opts: StartWorldOpts = {}) {
  const dir = opts.dir ?? makeDir();
  const socketPath = join(dir, 'aio.sock');
  const seenTurns: { sessionKey: string; inputIds: string[]; texts: string[] }[] = [];
  const harness =
    opts.harness ??
    new FakeHarness(async (t) => {
      const texts = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : ''));
      t.emit({ t: 'text.snapshot', text: `ok: ${texts.join(' | ')}`, final: true }, { audience: 'answer' });
    });
  const config = resolveConfig(
    {
      dataDir: dir,
      socketPath,
      cwd: dir,
      harnesses: { mock: { use: 'claude-code' } },
      defaultHarness: 'mock',
      agents: opts.agents ?? {
        chat: { harness: 'mock', cwd: dir, mode: 'interactive' },
        runner: { harness: 'mock', cwd: dir, mode: 'task' },
      },
      defaultAgent: 'chat',
      policy: { owners: ['local:me'], ...opts.policy },
      local: { principal: 'local:me', session: 'main' },
    },
    { env: {}, baseDir: dir, cwd: dir, harnessRegistry: builtinHarnesses, moduleRegistry: builtinModules },
  );
  const gw = await Gateway.start({
    config,
    harness,
    harnessRegistry: builtinHarnesses,
    moduleRegistry: builtinModules,
    ...(opts.reachListen ? { reachListen: opts.reachListen } : {}),
    logger: () => {},
  });
  gw.hub.onEvent((e) => {
    if (e.body.t !== 'turn.started') return;
    const admitted = gw.hub.log.read(e.sessionKey, 0).filter((ev) => ev.body.t === 'input.admitted');
    const texts: string[] = [];
    for (const id of e.body.inputIds) {
      const a = admitted.find((ev) => ev.body.t === 'input.admitted' && ev.body.inputId === id);
      if (a && a.body.t === 'input.admitted' && a.body.input) {
        for (const c of a.body.input.content) if (c.type === 'text') texts.push(c.text);
      }
    }
    seenTurns.push({ sessionKey: e.sessionKey, inputIds: [...e.body.inputIds], texts });
  });
  cleanups.push(() => gw.stop());
  const connect = async () => {
    const c = await LocalClient.connect(socketPath);
    cleanups.push(() => c.close());
    return c;
  };
  return { dir, socketPath, gw, harness, seenTurns, connect };
}

describe('Self-Wake Timers E2E (Part A)', () => {
  it('auto-wakes hosted headless and hosted pane (origin: "pane") sessions without any active listener, including schedules on hosted panes #WN-3 #RF-16 #SC-1', async () => {
    let clock = 1_000_000;
    const w = await startWorld({
      policy: { timerMinSeconds: 0 },
      reachListen: { now: () => clock },
    });
    const c = await w.connect();

    // 1. Local headless session: no listener attached at all.
    await c.input('s:headless', 'boot');
    await waitFor('boot turn', () => w.seenTurns.some((t) => t.sessionKey === 's:headless'));

    // Self-set timer by agent.
    const selfRes = await w.gw.listen.addTimer(sessionAgentOrigin('s:headless'), {
      target: 's:headless',
      delayMs: 5_000,
      note: 'check CI build',
    });
    expect(selfRes.ok).toBe(true);
    const selfTimer = (selfRes as { ok: true; value: ListenTimer }).value;

    // Owner-set timer for the same session -> includes `set by: local:me`.
    const ownerTimer = await c.listenTimerAdd({ target: 's:headless', delayMs: 5_000, note: 'owner nudge' });

    // 2. Hosted pane session (`observe.origin === 'pane'`, `input: 'pane'`): previously failed `observedRefusal`.
    // Seed a real `place:` record with `pane` AND `session.bound` (`origin: 'pane'`) BEFORE opening the lane
    // so `Gateway.lane('s:pane')` constructs `Lane` with `observable: true` and reads `observeDecl` from the log!
    w.gw.records.setFlag(
      'place:s:pane',
      JSON.stringify({
        machine: 'local',
        instance: 'mock',
        cwd: w.dir,
        shown: w.dir,
        pane: { mux: 'herdr', server: 'default', id: 'p-hosted' },
      }),
    );
    w.gw.hub.append('s:pane', {
      ts: clock,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: {
        t: 'session.bound',
        nativeId: 'pane-native-1',
        observe: {
          input: 'pane',
          answers: 'screen',
          interrupt: 'keys',
          fidelity: 'transcript',
          where: 'herdr',
          origin: 'pane',
          pane: { mux: 'herdr', server: 'default', id: 'p-hosted' },
        },
      },
    });
    // Boot once as owner so `s:pane` is a live hosted-pane lane with `observable: true` and `observeDecl.origin === 'pane'`.
    await c.input('s:pane', 'boot pane');
    await waitFor('pane boot turn', () => w.seenTurns.some((t) => t.sessionKey === 's:pane'));

    const paneTimer = await c.listenTimerAdd({ target: 's:pane', delayMs: 5_000, note: 'pane follow-up' });
    // Also add a schedule targeting the hosted pane.
    const sched = await w.gw.putSchedule(ownerOrigin(), {
      id: 'pane-sched',
      when: { at: Date.now() + 80 },
      action: 'turn',
      target: { sessionKey: 's:pane' },
      text: 'pane schedule ping',
    });
    expect(sched.ok).toBe(true);

    // Advance timer clock and fire due timers.
    clock += 10_000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    await waitFor('all 3 timer wakes + schedule ran', () => {
      const hTexts = w.seenTurns.filter((t) => t.sessionKey === 's:headless').flatMap((t) => t.texts);
      const pTexts = w.seenTurns.filter((t) => t.sessionKey === 's:pane').flatMap((t) => t.texts);
      return (
        hTexts.some((x) => x.includes(`[timer ${selfTimer.id}] check CI build`)) &&
        hTexts.some((x) => x.includes(`[timer ${ownerTimer.id}] owner nudge`) && x.includes('set by: local:me')) &&
        pTexts.some((x) => x.includes(`[timer ${paneTimer.id}] pane follow-up`)) &&
        pTexts.some((x) => x.includes('[schedule pane-sched] pane schedule ping'))
      );
    });

    // Zero `input.rejected` events for the trusted system wakes on the hosted pane!
    expect(of(w.gw.hub.log.read('s:pane', 0), 'input.rejected')).toEqual([]);
    // A terminal that takes input admits what `policy.admit` admits, host-started or hand-opened alike (decision 68).
    const guestRes = await w.gw.command(
      { type: 'input', sessionKey: 's:pane', mode: 'queue', input: { content: [{ type: 'text', text: 'admitted guest' }] } },
      { kind: 'human', principal: { id: 'fake:guest', labels: [] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
    );
    expect(guestRes).toMatchObject({ ok: true });
    expect(w.gw.listen.manager.getTimer(selfTimer.id)).toMatchObject({ state: 'fired', deliveredAt: expect.any(Number) });
    expect(w.gw.listen.manager.getTimer(paneTimer.id)).toMatchObject({ state: 'fired', deliveredAt: expect.any(Number) });
  });

  it('survives real child-process SIGKILL across Crash Points A, B, D, and duplicate retry E with exactly-once delivery and crash-invariant inputId #WN-3 #RS-6 #RF-16', async () => {
    const dir = makeDir('aio-selfwake-sigkill-');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const sessionKey = 's:crash';

    // Start Worker 1 blocking on "block-turn-1".
    const w1 = await spawnWorker({ WORKER_DIR: dir, WORKER_MODE: 'plain', WORKER_BLOCK_TEXT: 'block-turn-1', WORKER_LOG: logFile });
    const c1 = await connectClient(socketPath);

    await c1.input(sessionKey, 'init');
    await waitFor('init turn complete', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);

    // Start blocking Turn 1.
    await c1.input(sessionKey, 'block-turn-1');
    await waitFor('Turn 1 started', () => of(readDbEvents(dir, sessionKey), 'turn.started').length === 2);

    // Crash Point D: fire a timer while Turn 1 is busy -> commits Phase 2 (`input.admitted` queued) BEFORE SIGKILL!
    const timerD = await c1.listenTimerAdd({ target: sessionKey, delayMs: 0, note: 'crash-point-D wake' });
    const inputIdD = `wake:timer:${timerD.id}`;
    await waitFor('timer D admitted while Turn 1 busy', () =>
      of(readDbEvents(dir, sessionKey), 'input.admitted').some((b) => b.inputId === inputIdD),
    );

    // Crash Point A: arm a timer that becomes due AFTER Worker 1 is killed.
    const timerA = await c1.listenTimerAdd({ target: sessionKey, delayMs: 400, note: 'crash-point-A wake' });

    // Attach an expiring `input` listener to verify listener expiry across crash never changes `inputId`.
    await c1.listenAdd({ target: sessionKey, channel: { via: 'input' }, kinds: ['timer'], ttlMinutes: 1 });

    // Hard SIGKILL Worker 1!
    c1.close();
    w1.child.kill('SIGKILL');
    const sig = await w1.exited;
    expect(sig.signal).toBe('SIGKILL');

    // Inject Crash Point B (Phase 1 committed, Phase 2 not committed) & Crash Point E (duplicate retry after commit) directly in SQLite while daemon is dead!
    const db = new DatabaseSync(join(dir, 'log.sqlite'));
    try {
      const now = Date.now();
      // Crash Point B: timer fired in Phase 1, pending item in `listen_items`, NO `input.admitted` yet.
      db.prepare(
        "INSERT INTO listen_timers (id, target, fire_at, note, state, created_at, fired_at, made_by) VALUES ('lt_crashB', ?, ?, 'crash-point-B wake', 'fired', ?, ?, 'local:me')",
      ).run(sessionKey, now - 1000, now - 2000, now - 1000);
      db.prepare(
        "INSERT INTO listen_items (id, target, kind, expect, from_id, summary, event, timer_id, client_id, hop, created_at, state) VALUES ('li_crashB', ?, 'timer', 'none', 'timer:lt_crashB', 'crash-point-B wake', 'timer', 'lt_crashB', 'timer:lt_crashB', 0, ?, 'pending')",
      ).run(sessionKey, now - 1000);

      // Crash Point E: reset timer D's `listen_items.state` back to `'pending'` while `wake:timer:<timerD.id>` IS already in `events`!
      // On restart, `retryDeferred` retries Phase 2 -> `Lane.known` returns `duplicate` -> marks delivered without starting a 2nd turn!
      db.prepare("UPDATE listen_items SET state = 'pending', delivered_at = NULL WHERE timer_id = ?").run(timerD.id);

      // Expire the listener so it transitions to expired at startup.
      db.prepare('UPDATE listeners SET expires_at = ? WHERE target = ?').run(now - 5000, sessionKey);
    } finally {
      db.close();
    }

    // Wait so timerA is past due too.
    await new Promise((r) => setTimeout(r, 500));

    // Restart Worker 2 (unblocked): recovers Crash Point D (from RS-6), A (Phase 1+2), B (Phase 2), and deduplicates E!
    const w2 = await spawnWorker({ WORKER_DIR: dir, WORKER_MODE: 'plain', WORKER_LOG: logFile });

    await waitFor('all 3 unique timer wakes executed', () => {
      const runs = readWorkerLog(logFile).filter((e) => e.kind === 'turn_run');
      const allIds = runs.flatMap((r) => r.inputIds as string[]);
      return allIds.includes(inputIdD) && allIds.includes(`wake:timer:${timerA.id}`) && allIds.includes('wake:timer:lt_crashB');
    });

    // Give a brief settle window to ensure NO duplicate turn runs.
    await new Promise((r) => setTimeout(r, 250));

    const runs = readWorkerLog(logFile).filter((e) => e.kind === 'turn_run');
    const countRuns = (id: string) => runs.filter((r) => (r.inputIds as string[]).includes(id)).length;
    expect(countRuns(inputIdD)).toBe(1);
    expect(countRuns(`wake:timer:${timerA.id}`)).toBe(1);
    expect(countRuns('wake:timer:lt_crashB')).toBe(1);

    // Every listen_item is settled `'delivered'` (including Crash Point E!).
    const dbCheck = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });
    try {
      const pending = dbCheck.prepare("SELECT COUNT(*) AS n FROM listen_items WHERE target = ? AND state = 'pending'").get(sessionKey) as { n: number };
      expect(pending.n).toBe(0);
    } finally {
      dbCheck.close();
    }

    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 30_000);

  it('queues behind busy turns (never steers), auto-resumes exited hosted sessions, and settles non-resumable targets (ended, run:*, archived, revoked machine, removed agent, shared) with one WN-9 notice #WN-3 #WN-9 #RF-16', async () => {
    let clock = 2_000_000;
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((r) => {
      releaseBusy = r;
    });
    const harness = new FakeHarness(async (t) => {
      const texts = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : ''));
      if (texts.some((x) => x.includes('hold-busy'))) {
        await busyGate;
      }
      t.emit({ t: 'text.snapshot', text: `ok: ${texts.join(' | ')}`, final: true }, { audience: 'answer' });
    });

    const dir = makeDir();
    const w = await startWorld({ dir, harness, policy: { timerMinSeconds: 0 }, reachListen: { now: () => clock } });
    const busyTurns = w.seenTurns;
    const c = await w.connect();

    // 1. Busy session: timer queues behind running turn (disposition 'queued', never steers), runs once after completion.
    await c.input('s:busy', 'hold-busy');
    await waitFor('busy turn started', () => busyTurns.some((t) => t.sessionKey === 's:busy'));
    const busyTimer = await c.listenTimerAdd({ target: 's:busy', delayMs: 0, note: 'wait for busy' });
    await w.gw.listen.idle();
    const busyAdmitted = of(w.gw.hub.log.read('s:busy', 0), 'input.admitted').find((b) => b.inputId === `wake:timer:${busyTimer.id}`);
    expect(busyAdmitted?.disposition).toBe('queued');
    expect(busyTurns.filter((t) => t.sessionKey === 's:busy')).toHaveLength(1);
    releaseBusy();
    await waitFor('busy timer ran after turn', () => busyTurns.some((t) => t.inputIds.includes(`wake:timer:${busyTimer.id}`)));

    // 2. Resumable exited hosted session (in-memory lane closed, endedAt undefined): auto-resumes!
    await c.input('s:resume', 'first turn');
    await waitFor('resume first turn', () => busyTurns.some((t) => t.sessionKey === 's:resume'));
    const kb = (
      Gateway as unknown as {
        kernelBackend(ref: { gw?: Gateway }, log: () => void): { closeLane(k: string, reason?: string): Promise<void>; hasLane(k: string): boolean };
      }
    ).kernelBackend({ gw: w.gw }, () => {});
    await kb.closeLane('s:resume', 'harness_exited');
    expect(kb.hasLane('s:resume')).toBe(false);
    const resumeTimer = await c.listenTimerAdd({ target: 's:resume', delayMs: 0, note: 'wake resumed session' });
    await w.gw.listen.idle();
    await waitFor('resumed session woke', () => busyTurns.some((t) => t.inputIds.includes(`wake:timer:${resumeTimer.id}`)));
    expect(kb.hasLane('s:resume')).toBe(true);

    // 3. Shared session (RF-16): refused at addTimer (`shared_session`), and if a session becomes shared later, settles dropped + WN-9 notice!
    const sharedRefused = await w.gw.listen.addTimer(ownerOrigin(), { target: 'fake:acct:group:g1', delayMs: 1000, note: 'no group timer' });
    expect(sharedRefused).toMatchObject({ ok: false, code: 'shared_session' });

    await c.input('s:later-shared', 'seed');
    await waitFor('later-shared seed', () => busyTurns.some((t) => t.sessionKey === 's:later-shared'));
    const sharedTimer = await c.listenTimerAdd({ target: 's:later-shared', delayMs: 5_000, note: 'became shared' });
    // Admit a non-owner human input so `isSharedListenSession('s:later-shared')` becomes true.
    w.gw.hub.append('s:later-shared', {
      ts: clock,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'input.admitted',
        inputId: 'stranger-1',
        disposition: 'queued',
        input: {
          inputId: 'stranger-1',
          origin: { kind: 'human', principal: { id: 'fake:stranger', labels: [] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
          content: [{ type: 'text', text: 'hi' }],
          replyRoute: null,
          channelContext: {},
        },
      },
    });

    // 4. Ended session (`endedAt` set)
    await c.input('s:ended', 'seed');
    await waitFor('ended seed', () => busyTurns.some((t) => t.sessionKey === 's:ended'));
    const endedTimer = await c.listenTimerAdd({ target: 's:ended', delayMs: 5_000, note: 'after end' });
    w.gw.hub.append('s:ended', {
      ts: clock,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'session_ended', message: 'ended' },
    });

    // 5. Closed `run:*` task session
    w.gw.hub.append('run:task1', {
      ts: clock,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'other', message: 'task finished' },
    });
    const runTimer = await c.listenTimerAdd({ target: 'run:task1', delayMs: 5_000, note: 'run ended' });

    // 6. Archived session -> MUST settle dropped and MUST NOT silently unarchive!
    await c.input('s:archived', 'seed');
    await waitFor('archived seed', () => busyTurns.some((t) => t.sessionKey === 's:archived'));
    const archTimer = await c.listenTimerAdd({ target: 's:archived', delayMs: 5_000, note: 'while archived' });
    await c.archive('s:archived', true);

    // 7. Revoked/missing remote machine
    await c.input('s:revoked-box', 'seed');
    await waitFor('revoked-box seed', () => busyTurns.some((t) => t.sessionKey === 's:revoked-box'));
    const revokedTimer = await c.listenTimerAdd({ target: 's:revoked-box', delayMs: 5_000, note: 'box revoked' });
    w.gw.hub.append('s:revoked-box', {
      ts: clock,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.placed', machine: 'revoked-box', hosting: 'headless', cwd: '/tmp' },
    });

    // 8. Removed agent (`agent_unavailable`)
    await c.input('s:gone-agent', 'seed');
    await waitFor('gone-agent seed', () => busyTurns.some((t) => t.sessionKey === 's:gone-agent'));
    const goneAgentTimer = await c.listenTimerAdd({ target: 's:gone-agent', delayMs: 5_000, note: 'agent gone' });
    // Re-pin `s:gone-agent` to a non-existent configured agent in `records`.
    w.gw.records.deleteAgent('s:gone-agent');
    w.gw.records.setAgent('s:gone-agent', 'deleted_agent');

    // Fire all 6 non-resumable timers!
    clock += 10_000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    expect(w.gw.listen.manager.getTimer(sharedTimer.id)?.deliveryError).toBe('shared_session');
    expect(w.gw.listen.manager.getTimer(endedTimer.id)?.deliveryError).toBe('session_ended');
    expect(w.gw.listen.manager.getTimer(runTimer.id)?.deliveryError).toBe('session_ended');
    expect(w.gw.listen.manager.getTimer(archTimer.id)?.deliveryError).toBe('session_archived');
    expect(w.gw.listen.manager.getTimer(revokedTimer.id)?.deliveryError).toBe('machine_revoked');
    expect(w.gw.listen.manager.getTimer(goneAgentTimer.id)?.deliveryError).toBe('agent_unavailable');

    // Archived session stayed archived!
    const archInfo = await c.sessions({ archived: 'only' });
    expect(archInfo.map((s) => s.sessionKey)).toContain('s:archived');

    // One WN-9 `timer.undeliverable` owner feed notice per non-resumable timer!
    const feed = await c.noticesRead({ limit: 50 });
    const undeliverable = feed.notices.filter((n) => n.source === 'notice' && n.block.code === 'timer.undeliverable');
    const eventIds = undeliverable.map((n) => n.eventId);
    for (const id of [sharedTimer.id, endedTimer.id, runTimer.id, archTimer.id, revokedTimer.id, goneAgentTimer.id]) {
      expect(eventIds.filter((e) => e === `timer_undeliverable:${id}`)).toHaveLength(1);
    }
  });

  it('protects observed hand-opened sessions: never types into one whose lane is not open (quiet owner feed), delivers a pane line listener without resetting streak, defers offline, and notifies on ended observed #OV-4 #RF-17 #WN-9', async () => {
    let clock = 3_000_000;
    let machineOnline = false;
    const screen = new Map<string, string>();
    const obsPane = { mux: 'herdr' as const, server: 'default', id: 'p-hand' };
    const endedObsTargets = new Set<string>();

    const w = await startWorld({
      policy: { timerMinSeconds: 0, maxConsecutiveSelfWakes: 5 },
      reachListen: {
        now: () => clock,
        isMachineLive: (m) => (m === 'remote-obs' ? machineOnline : true),
        targetInfo: (target) => {
          if (target === 'observe:unconsented') {
            return { observed: true, pane: obsPane, machine: 'local', harnessKind: 'claude-code', ended: endedObsTargets.has(target) };
          }
          if (target === 'observe:consented') {
            return { observed: true, pane: obsPane, machine: 'remote-obs', harnessKind: 'claude-code', ended: false };
          }
          return { observed: false, harnessKind: 'claude-code' };
        },
        checkPaneEcho: async (target, code) => (screen.get(target) ?? '').includes(code),
      },
    });
    const c = await w.connect();

    // Seed both observed sessions in log (no `origin: 'pane'` -> hand-opened observed).
    for (const key of ['observe:unconsented', 'observe:consented']) {
      w.gw.hub.append(key, {
        ts: clock,
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: { t: 'notice', code: 'other', message: 'hand-opened terminal' },
      });
    }

    // 1. Observed with no open lane (not projected): timer comes due -> NEVER types, stays pending for pull, owner feed stays QUIET!
    const tUnconsented = await c.listenTimerAdd({ target: 'observe:unconsented', delayMs: 1000, note: 'pull me' });
    clock += 2000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    expect(w.seenTurns.filter((t) => t.sessionKey === 'observe:unconsented')).toEqual([]);
    const quietFeed = await c.noticesRead({ limit: 50 });
    expect(quietFeed.notices.filter((n) => n.block.code === 'timer.undeliverable')).toEqual([]);
    const pulled = await c.listenNext({ target: 'observe:unconsented', once: true });
    expect(pulled.items).toHaveLength(1);
    expect(pulled.items[0]).toMatchObject({ kind: 'timer', timerId: tUnconsented.id, summary: 'pull me' });

    // 2. Echo-consented observed on remote machine: defers while offline, delivers framed line with `listenPaneLine: true` when online WITHOUT resetting streak!
    const ch = await c.listenConsent({ target: 'observe:consented', op: 'request' });
    screen.set('observe:consented', `echo ${ch.code}`);
    await c.listenConsent({ target: 'observe:consented', op: 'verify', code: ch.code! });
    await c.listenAdd({ target: 'observe:consented', channel: { via: 'line' }, kinds: ['timer'] });

    // Seed streak=2 on `observe:consented` and arm a self-set timer.
    w.gw.listen.manager.recordSelfWake('observe:consented');
    w.gw.listen.manager.recordSelfWake('observe:consented');
    expect(w.gw.listen.manager.getStreak('observe:consented').count).toBe(2);

    const tConsented = await w.gw.listen.addTimer(sessionAgentOrigin('observe:consented'), {
      target: 'observe:consented',
      delayMs: 1000,
      note: 'consented check',
    });
    expect(tConsented.ok).toBe(true);
    clock += 2000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    // Machine is offline -> deferred, nothing typed yet!
    expect(w.seenTurns.filter((t) => t.sessionKey === 'observe:consented')).toEqual([]);
    expect(w.gw.listen.manager.pendingCount('observe:consented')).toBe(1);

    // Bring machine online and retry -> delivers single framed line AND increments streak to 3 (never resets)!
    machineOnline = true;
    w.gw.listen.manager.retryDeferred();
    await w.gw.listen.idle();
    await waitFor('consented pane line delivered', () => w.seenTurns.some((t) => t.sessionKey === 'observe:consented'));
    const obsAdmitted = of(w.gw.hub.log.read('observe:consented', 0), 'input.admitted')[0]!;
    expect(obsAdmitted.input?.channelContext?.listenPaneLine).toBe(true);
    expect(w.gw.listen.manager.getStreak('observe:consented').count).toBe(3);

    // 3. Permanently ended observed session -> settles dropped + ONE WN-9 `timer.undeliverable` notice!
    endedObsTargets.add('observe:unconsented');
    const tEndedObs = await c.listenTimerAdd({ target: 'observe:unconsented', delayMs: 1000, note: 'after obs exit' });
    clock += 2000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    expect(w.gw.listen.manager.getTimer(tEndedObs.id)?.deliveryError).toBe('session_ended');
    const feedAfter = await c.noticesRead({ limit: 50 });
    expect(feedAfter.notices.filter((n) => n.eventId === `timer_undeliverable:${tEndedObs.id}`)).toHaveLength(1);
  });

  it('wakes a hand-opened terminal with a timer it armed for itself, through the hosted timer path and the self-wake cap, and with a timer the owner armed for it as one typed pane line, no consent asked (decisions 68, 85) #OV-4 #RF-17 #WN-3', async () => {
    let clock = 3_500_000;
    const obsPane = { mux: 'herdr' as const, server: 'default', id: 'p-self' };
    const self = 'obs:m_x/self';
    const other = 'obs:m_x/other';
    const w = await startWorld({
      policy: { timerMinSeconds: 0, maxConsecutiveSelfWakes: 5 },
      reachListen: {
        now: () => clock,
        targetInfo: (target) => {
          if (target === self || target === other) {
            return { observed: true, projected: true, pane: obsPane, machine: 'local', harnessKind: 'claude-code', ended: false };
          }
          return { observed: false, harnessKind: 'claude-code' };
        },
      },
    });
    // A terminal a person opened by hand: a module's agent, bound with an observe declaration that is not a host-opened pane.
    w.gw.provideAgent('obs', { id: 'obs-hand', probe: async () => w.harness.probe(), open: async (args) => w.harness.open(args) });
    for (const key of [self, other]) {
      w.gw.hub.append(key, {
        ts: clock,
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: { t: 'session.bound', nativeId: key.slice('obs:'.length), observe: { input: 'pane', answers: 'none', interrupt: 'none', fidelity: 'transcript' } },
      });
    }
    const c = await w.connect();

    // Self-armed: no consent, no listener, yet it is typed in when due, exactly as for a hosted session.
    const before = w.gw.listen.manager.getStreak(self).count;
    const armed = await w.gw.listen.addTimer(sessionAgentOrigin(self, 'obs'), { target: self, delayMs: 1000, note: 'self check' });
    expect(armed.ok).toBe(true);
    const timerId = armed.ok ? (armed.value as ListenTimer).id : '';
    // Armed by the owner for another hand-opened terminal: typed in as one framed line, no consent asked (decision 85).
    const otherStreak = w.gw.listen.manager.getStreak(other).count;
    const others = await c.listenTimerAdd({ target: other, delayMs: 1000, note: 'owner check' });
    clock += 2000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    await waitFor('self timer typed in', () => w.seenTurns.some((t) => t.sessionKey === self));
    await waitFor('owner timer typed in', () => w.seenTurns.some((t) => t.sessionKey === other));

    const selfTurns = w.seenTurns.filter((t) => t.sessionKey === self);
    expect(selfTurns).toHaveLength(1);
    expect(selfTurns[0]!.texts.join('\n')).toContain(`[timer ${timerId}]`);
    expect(selfTurns[0]!.texts.join('\n')).toContain('self check');
    expect(of(w.gw.hub.log.read(self, 0), 'input.rejected')).toEqual([]);
    const admitted = of(w.gw.hub.log.read(self, 0), 'input.admitted')[0]!;
    expect(admitted.inputId).toBe(`wake:timer:${timerId}`);
    expect(admitted.input?.channelContext?.listenPaneLine).toBeUndefined();
    expect(w.gw.listen.manager.getStreak(self).count).toBe(before + 1);
    expect(w.gw.listen.manager.getTimer(timerId)).toMatchObject({ state: 'fired', deliveredAt: expect.any(Number) });
    expect(w.gw.listen.manager.pendingCount(self)).toBe(0);

    const otherTurns = w.seenTurns.filter((t) => t.sessionKey === other);
    expect(otherTurns).toHaveLength(1);
    const otherText = otherTurns[0]!.texts.join('\n');
    expect(otherText).toContain('[aio timer]');
    expect(otherText).toContain('owner check');
    expect(otherText).not.toContain('\n');
    expect(otherText.length).toBeLessThanOrEqual(200);
    const otherAdmitted = of(w.gw.hub.log.read(other, 0), 'input.admitted')[0]!;
    expect(otherAdmitted.input?.channelContext?.listenPaneLine).toBe(true);
    expect(w.gw.hub.log.read(other, 0).filter((e) => e.body.t === 'observe.typed')).toHaveLength(1);
    expect(w.gw.listen.manager.getStreak(other).count).toBe(otherStreak);
    expect(w.gw.listen.manager.getTimer(others.id)).toMatchObject({ state: 'fired', deliveredAt: expect.any(Number) });
    expect(w.gw.listen.manager.getConsent(other).state).toBe('none');
    const feed = await c.noticesRead({ limit: 50 });
    expect(feed.notices.filter((n) => n.block.code === 'timer.undeliverable')).toEqual([]);
    expect(w.gw.listen.manager.pendingCount(other)).toBe(0);

    // Anyone `policy.admit` lets through types into it, as into any session (decision 68).
    const guest = await w.gw.command(
      { type: 'input', sessionKey: self, mode: 'queue', input: { content: [{ type: 'text', text: 'guest' }] } },
      { kind: 'human', principal: { id: 'fake:guest', labels: [] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
    );
    expect(guest).toMatchObject({ ok: true });
    expect(of(w.gw.hub.log.read(self, 0), 'input.rejected')).toEqual([]);
  });

  it('enforces runaway-loop limits (timerLimit=16, timerMinSeconds=60, maxConsecutiveSelfWakes=5 across simultaneous batch, restart, agent schedules, no reset on agent tell/ask, reset on human/owner resume) #RF-16 #SC-3 #WN-9', async () => {
    const dir = makeDir();
    let clock = 4_000_000;
    const w1 = await startWorld({
      dir,
      policy: { timerLimit: 16, timerMinSeconds: 60, maxConsecutiveSelfWakes: 5 },
      reachListen: { now: () => clock },
    });
    const c1 = await w1.connect();
    await c1.input('s:loop', 'boot');
    await c1.input('s:peer', 'boot peer');
    await waitFor('booted', () => w1.seenTurns.length >= 2);

    const agentOrg = sessionAgentOrigin('s:loop');

    // 1. `timerMinSeconds=60`: agent timer < 60s refused; agent `{ at }` self-turn schedule < 60s refused; owner bypasses!
    expect(await w1.gw.listen.addTimer(agentOrg, { target: 's:loop', delayMs: 30_000, note: 'too soon' })).toMatchObject({
      ok: false,
      code: 'bad_request',
      detail: { minDelayMs: 60_000 },
    });
    expect(
      await w1.gw.putSchedule(agentOrg, {
        id: 'fast-at',
        when: { at: Date.now() + 10_000 },
        action: 'turn',
        target: { sessionKey: 's:loop' },
        text: 'bypass attempt',
      }),
    ).toMatchObject({ ok: false, code: 'invalid' });
    // Owner bypasses minDelay (e.g. 5s).
    const ownerShort = await c1.listenTimerAdd({ target: 's:loop', delayMs: 5_000, note: 'owner short' });
    expect(ownerShort.state).toBe('armed');
    await c1.listenTimerCancel({ timerId: ownerShort.id });

    // 2. `timerLimit=16` (armed + paused), plus simultaneous pre-armed batch vs `maxConsecutiveSelfWakes=5`.
    const armedIds: string[] = [];
    for (let i = 0; i < 16; i++) {
      const r = await w1.gw.listen.addTimer(agentOrg, { target: 's:loop', delayMs: 60_000, note: `batch-${i}`, clientId: `cid-${i}` });
      expect(r.ok).toBe(true);
      armedIds.push((r as { ok: true; value: ListenTimer }).value.id);
    }
    // Pause one -> still counts toward cap=16!
    const paused0 = await w1.gw.listen.pauseTimer(agentOrg, { timerId: armedIds[0]! });
    expect(paused0).toMatchObject({ ok: true, value: { state: 'paused', pauseReason: 'owner' } });
    // 17th refused with `limit`.
    expect(await w1.gw.listen.addTimer(agentOrg, { target: 's:loop', delayMs: 60_000, note: '17th' })).toMatchObject({ ok: false, code: 'limit' });
    // Cancel 8 so 7 remain armed (plus 1 paused = 8), plus add an agent self-turn schedule so circuit-breaker pauses it too.
    for (let i = 8; i < 16; i++) await w1.gw.listen.cancelTimer(agentOrg, { timerId: armedIds[i]! });
    const agentSched = await w1.gw.putSchedule(agentOrg, {
      id: 'agent-self-sched',
      when: { everyMinutes: 10 },
      action: 'turn',
      target: { sessionKey: 's:loop' },
      text: 'agent loop',
    });
    expect(agentSched.ok).toBe(true);

    // Advance past 60s so all 7 armed self-set timers come due simultaneously -> only 5 deliver, rest auto-paused!
    clock += 70_000;
    w1.gw.listen.manager.fireDueTimers();
    await w1.gw.listen.idle();
    await waitFor(
      '5 self-wakes ran',
      () => w1.seenTurns.filter((t) => t.sessionKey === 's:loop').flatMap((t) => t.texts).filter((x) => x.includes('[timer ')).length === 5,
    );

    // 5th wake carried the self-wake warning footer!
    const loopTimerTexts = w1.seenTurns.filter((t) => t.sessionKey === 's:loop').flatMap((t) => t.texts).filter((x) => x.includes('[timer '));
    expect(loopTimerTexts.some((x) => x.includes('[self-wake 5/5: further self-wakes are blocked until a person or outside event arrives]'))).toBe(true);

    // Remaining armed self-set timers AND agent self-turn schedule are auto-paused with `self_wake_limit`!
    const pausedByLimit = w1.gw.listen.manager.listTimers({ target: 's:loop' }).filter((t) => t.pauseReason === 'self_wake_limit');
    expect(pausedByLimit.length).toBeGreaterThanOrEqual(2);
    expect(w1.gw.schedules.registry.get('agent-self-sched')).toMatchObject({ paused: true, pauseReason: 'self_wake_limit' });

    // One WN-9 `timer.self_wake_limit` owner feed notice emitted with exact paused count (2 excess timers + 1 agent self-turn schedule = 3)!
    const notices1 = (await c1.noticesRead({ limit: 50 })).notices.filter((n) => n.block.code === 'timer.self_wake_limit');
    expect(notices1).toHaveLength(1);
    expect(notices1[0]!.block.text).toContain('paused 3 self-wake item(s)');

    // Agent refused arming new timer OR agent self-turn schedule (`self_wake_limit`), refused resuming
    // limit-paused timer (`forbidden`), AND refused resuming even its owner-paused timer while at cap (`self_wake_limit`)!
    expect(await w1.gw.listen.addTimer(agentOrg, { target: 's:loop', delayMs: 60_000, note: 'more' })).toMatchObject({ ok: false, code: 'self_wake_limit' });
    expect(
      await w1.gw.putSchedule(agentOrg, {
        id: 'blocked-sched',
        when: { everyMinutes: 10 },
        action: 'turn',
        target: { sessionKey: 's:loop' },
        text: 'more',
      }),
    ).toMatchObject({ ok: false, code: 'self_wake_limit' });
    expect(await w1.gw.listen.resumeTimer(agentOrg, { timerId: pausedByLimit[0]!.id })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await w1.gw.listen.resumeTimer(agentOrg, { timerId: armedIds[0]! })).toMatchObject({ ok: false, code: 'self_wake_limit' });
    // Non-owner human caller is also refused resuming a `self_wake_limit`-paused timer or schedule!
    const nonOwnerHuman: Origin = { kind: 'human', principal: { id: 'fake:guest', labels: [] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' };
    expect(await w1.gw.listen.resumeTimer(nonOwnerHuman, { timerId: pausedByLimit[0]!.id })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await w1.gw.resumeSchedule(nonOwnerHuman, 'agent-self-sched')).toMatchObject({ ok: false, code: 'forbidden' });

    // 3. Agent-to-agent `session.tell` MUST NOT reset the self-wake streak!
    await c1.listenAdd({ target: 's:loop', channel: { via: 'input' }, kinds: ['tell'] });
    await w1.gw.listen.tell(sessionAgentOrigin('s:peer'), { target: 's:loop', line: 'ping from peer' });
    await w1.gw.listen.idle();
    expect(w1.gw.listen.manager.getStreak('s:loop').count).toBe(5);

    // 4. Streak survives daemon restart!
    c1.close();
    await w1.gw.stop();
    const w2 = await startWorld({
      dir,
      policy: { timerLimit: 16, timerMinSeconds: 60, maxConsecutiveSelfWakes: 5 },
      reachListen: { now: () => clock },
    });
    const c2 = await w2.connect();
    expect(w2.gw.listen.manager.getStreak('s:loop')).toMatchObject({ count: 5, pausedByLimit: true });
    expect(await w2.gw.listen.addTimer(agentOrg, { target: 's:loop', delayMs: 60_000, note: 'after restart' })).toMatchObject({ ok: false, code: 'self_wake_limit' });

    // 5. Owner resume resets streak AND immediately delivers the past-due paused timer!
    const resumedByOwner = await w2.gw.listen.resumeTimer(ownerOrigin(), { timerId: pausedByLimit[0]!.id });
    expect(resumedByOwner.ok).toBe(true);
    await w2.gw.listen.idle();
    await waitFor('owner-resumed timer delivered', () => w2.seenTurns.some((t) => t.inputIds.includes(`wake:timer:${pausedByLimit[0]!.id}`)));
    expect(w2.gw.listen.manager.getStreak('s:loop').count).toBe(1);

    // 6. Human input resets streak to 0!
    await c2.input('s:loop', 'human checking in');
    await waitFor('human input admitted', () => w2.gw.listen.manager.getStreak('s:loop').count === 0);
    expect(w2.gw.listen.manager.getStreak('s:loop').count).toBe(0);
  });

  it('wires Stage 0.5 Gateway contract hooks: HostService timers.*/schedule.{pause,resume}, handleSessionRpc listen.timer.{pause,resume}, KernelBackend.timers (including ambiguous tie-breaking), and kept().timers #RF-16 #SC-1 #SC-3', async () => {
    let clock = 5_000_000;
    const w = await startWorld({
      policy: { timerMinSeconds: 0 },
      reachListen: { now: () => clock },
    });
    const c = await w.connect();
    await c.input('s:ops', 'seed');
    await waitFor('seed ran', () => w.seenTurns.some((t) => t.sessionKey === 's:ops'));

    // 1. Session RPC (`handleSessionRpc`) for `listen.timer.pause` & `listen.timer.resume`.
    const minted = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 's:ops', agent: 'chat', machineId: null, bid: null });
    const addRpc = await w.gw.handleSessionRpc(minted.token, 'listen.timer.add', { delayMs: 60_000, note: 'rpc timer' }, { machineId: null });
    expect(addRpc.ok).toBe(true);
    const rpcTimer = (addRpc as { ok: true; value: ListenTimer }).value;
    expect((w.gw as unknown as { kept(k: string): { timers: number } }).kept('s:ops').timers).toBe(1);

    const pauseRpc = await w.gw.handleSessionRpc(minted.token, 'listen.timer.pause', { timerId: rpcTimer.id }, { machineId: null });
    expect(pauseRpc).toMatchObject({ ok: true, value: { id: rpcTimer.id, state: 'paused', pauseReason: 'owner' } });
    const resumeRpc = await w.gw.handleSessionRpc(minted.token, 'listen.timer.resume', { timerId: rpcTimer.id }, { machineId: null });
    expect(resumeRpc).toMatchObject({ ok: true, value: { id: rpcTimer.id, state: 'armed' } });

    // 2. HostService frames (`timers.list`, `timer.pause`, `timer.resume`, `timer.cancel`, `schedule.pause`, `schedule.resume`).
    const hostPeer = await LocalClient.connect(w.socketPath);
    cleanups.push(() => hostPeer.close());
    await hostPeer.hello({ token: w.gw.token, name: 'relay-host' });
    const hostReq = async (frame: Record<string, unknown>) =>
      (hostPeer as unknown as { request(f: Record<string, unknown>): Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string } }> }).request(frame);

    const schedPut = await hostReq({
      type: 'schedule.put',
      schedule: { id: 'sc-host-1', when: { everyMinutes: 15 }, action: 'turn', target: { sessionKey: 's:ops' }, text: 'periodic' },
    });
    expect(schedPut).toMatchObject({ ok: true, value: { schedule: { id: 'sc-host-1' } } });

    const listed = await hostReq({ type: 'timers.list', sessionKey: 's:ops' });
    expect(listed.ok).toBe(true);
    const listedVal = listed.value as { timers: ListenTimer[]; schedules: ScheduleView[] };
    expect(listedVal.timers.map((t) => t.id)).toContain(rpcTimer.id);
    expect(listedVal.schedules.map((s) => s.id)).toContain('sc-host-1');

    const hPausedT = await hostReq({ type: 'timer.pause', timerId: rpcTimer.id });
    expect(hPausedT).toMatchObject({ ok: true, value: { timer: { id: rpcTimer.id, state: 'paused' } } });
    const hResumedT = await hostReq({ type: 'timer.resume', timerId: rpcTimer.id });
    expect(hResumedT).toMatchObject({ ok: true, value: { timer: { id: rpcTimer.id, state: 'armed' } } });

    const hPausedS = await hostReq({ type: 'schedule.pause', scheduleId: 'sc-host-1' });
    expect(hPausedS).toMatchObject({ ok: true, value: { schedule: { id: 'sc-host-1', paused: true, pauseReason: 'owner' } } });
    const hResumedS = await hostReq({ type: 'schedule.resume', scheduleId: 'sc-host-1' });
    expect(hResumedS.ok).toBe(true);
    expect((hResumedS.value as { schedule: ScheduleView }).schedule.paused).toBeUndefined();

    // Expired one-shot schedule returns `code: 'expired'` via host `schedule.resume`.
    const oneShot = await w.gw.putSchedule(ownerOrigin(), {
      id: 'sc-exp',
      when: { at: Date.now() + 200 },
      action: 'turn',
      target: { sessionKey: 's:ops' },
      text: 'one shot',
    });
    expect(oneShot.ok).toBe(true);
    expect((await hostReq({ type: 'schedule.pause', scheduleId: 'sc-exp' })).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
    expect(await hostReq({ type: 'schedule.resume', scheduleId: 'sc-exp' })).toMatchObject({
      ok: false,
      error: { code: 'expired' },
    });

    // 3. `KernelBackend.timers` ambiguous ID collision tie-breaking when `kind` is omitted.
    // Put a schedule with the exact same ID as `rpcTimer.id`!
    const colliding = await w.gw.putSchedule(ownerOrigin(), {
      id: rpcTimer.id,
      when: { everyMinutes: 30 },
      action: 'turn',
      target: { sessionKey: 's:ops' },
      text: 'colliding id',
    });
    expect(colliding.ok).toBe(true);

    // Invoke Gateway's `kernelBackend` `timers` directly to verify the Stage 0.5 contract & `ambiguous` tie-breaking.
    const backend = (
      Gateway as unknown as {
        kernelBackend(ref: { gw?: Gateway }, log: () => void): { timers: NonNullable<import('@agents-io/protocol').KernelTimers> };
      }
    ).kernelBackend({ gw: w.gw }, () => {});
    await expect(backend.timers.pause(ownerOrigin(), rpcTimer.id)).rejects.toMatchObject({ code: 'ambiguous' });
    const pausedWithKind = await backend.timers.pause(ownerOrigin(), rpcTimer.id, 'timer');
    expect(pausedWithKind).toMatchObject({ kind: 'timer', timer: { id: rpcTimer.id, state: 'paused' } });

    const cancelledHost = await hostReq({ type: 'timer.cancel', timerId: rpcTimer.id });
    expect(cancelledHost).toMatchObject({ ok: true, value: { timer: { id: rpcTimer.id, state: 'cancelled' } } });
    expect((w.gw as unknown as { kept(k: string): { timers: number } }).kept('s:ops').timers).toBe(0);
    // Clean up colliding schedule.
    const removedSched = await backend.timers.cancelAs(ownerOrigin(), rpcTimer.id, 'schedule');
    expect(removedSched).toMatchObject({ kind: 'schedule', scheduleId: rpcTimer.id, removed: true });
  });

  it('enforces shared streak across agent self-turn schedules (5/5 footer, circuit-breaker even when alreadyTripped with zero busy-loop or leaked schedule_firing, resumeSchedule guards) and blocks streak-reset bypasses (origin.self, observe_only, internal digest watches) #SC-1 #SC-3 #RF-16 #WN-9', async () => {
    let clock = 6_000_000;
    const w = await startWorld({
      policy: { timerMinSeconds: 0, maxConsecutiveSelfWakes: 3 },
      reachListen: { now: () => clock },
    });
    const c = await w.connect();
    await c.input('s:sched-loop', 'boot');
    await waitFor('booted', () => w.seenTurns.some((t) => t.sessionKey === 's:sched-loop'));

    const agentOrg = sessionAgentOrigin('s:sched-loop');

    // 1. Seed streak = 2 via self-set timers, then fire an agent self-turn schedule as wake 3/3!
    w.gw.listen.manager.recordSelfWake('s:sched-loop');
    w.gw.listen.manager.recordSelfWake('s:sched-loop');
    expect(w.gw.listen.manager.getStreak('s:sched-loop').count).toBe(2);

    const sc3 = await w.gw.putSchedule(agentOrg, {
      id: 'agent-wake-3',
      when: { at: Date.now() + 80 },
      action: 'turn',
      target: { sessionKey: 's:sched-loop' },
      text: 'final allowed schedule wake',
    });
    expect(sc3.ok).toBe(true);

    // Wait for schedule 3/3 to fire through ScheduleDispatcher and verify `[self-wake 3/3: ...]` footer & streak === 3!
    await waitFor('schedule wake 3/3 ran', () =>
      w.seenTurns
        .filter((t) => t.sessionKey === 's:sched-loop')
        .flatMap((t) => t.texts)
        .some((x) => x.includes('[schedule agent-wake-3] final allowed schedule wake') && x.includes('[self-wake 3/3: further self-wakes are blocked until a person or outside event arrives]')),
    );
    expect(w.gw.listen.manager.getStreak('s:sched-loop').count).toBe(3);

    // 2. P1 #2 streak-reset bypasses MUST NOT reset the streak!
    // (a) `origin.self === true` (own outgoing message echoed on a watched channel)
    w.gw.hub.append('s:sched-loop', {
      ts: clock,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'input.admitted',
        inputId: 'self-echo-1',
        disposition: 'queued',
        input: {
          inputId: 'self-echo-1',
          origin: { kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake', self: true },
          content: [{ type: 'text', text: 'own echo' }],
          replyRoute: null,
          source: { kind: 'channel' },
          channelContext: {},
        },
      },
    });
    // (b) `disposition === 'observe_only'`
    w.gw.hub.append('s:sched-loop', {
      ts: clock,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'input.admitted',
        inputId: 'obs-only-1',
        disposition: 'observe_only',
        input: {
          inputId: 'obs-only-1',
          origin: { kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
          content: [{ type: 'text', text: 'observed context' }],
          replyRoute: null,
          source: { kind: 'channel' },
          channelContext: {},
        },
      },
    });
    // (c) Digest watch (`origin.adapter === 'watch'`) on internal `agentEvent` / `schedule` sources!
    await w.gw.addWatch(ownerOrigin(), {
      id: 'w-internal-ev',
      source: { agentEvent: { event: 'turn.completed' } },
      target: { sessionKey: 's:sched-loop' },
      mode: 'digest',
      digest: { everyMs: 60_000 },
    });
    w.gw.hub.append('s:sched-loop', {
      ts: clock,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'input.admitted',
        inputId: 'digest-internal-1',
        disposition: 'queued',
        input: {
          inputId: 'digest-internal-1',
          origin: { kind: 'system', principal: null, evidence: 'none', via: 'watch:w-internal-ev', adapter: 'watch' },
          content: [{ type: 'text', text: 'internal digest' }],
          replyRoute: null,
          channelContext: { watch: 'w-internal-ev', watchMode: 'digest', watchSource: 'agentEvent:turn.completed' },
        },
      },
    });
    expect(w.gw.listen.manager.getStreak('s:sched-loop').count).toBe(3);

    // 3. P0 regression: `paused_by_limit = 1` ALREADY tripped; a due agent self-turn schedule fires ->
    // MUST pause unconditionally, clear `schedule_firing` (zero leaked rows, zero 0ms busy-loop)!
    w.gw.listen.manager.tripSelfWakeLimit('s:sched-loop');
    expect(w.gw.listen.manager.getStreak('s:sched-loop').pausedByLimit).toBe(true);

    // Agent cannot resume an owner-paused self-turn schedule while at streak cap (`self_wake_limit`).
    w.gw.schedules.registry.put(
      { id: 'agent-paused-own', when: { everyMinutes: 10 }, action: 'turn', target: { sessionKey: 's:sched-loop' }, text: 'paused by self' },
      'session:s:sched-loop',
    );
    await w.gw.pauseSchedule(agentOrg, 'agent-paused-own');
    expect(await w.gw.resumeSchedule(agentOrg, 'agent-paused-own')).toMatchObject({ ok: false, code: 'self_wake_limit' });

    // Even if an unpaused due agent self-turn schedule enters `ScheduleDispatcher.tick()` while alreadyTripped,
    // `beforeTurnFire` unconditionally pauses it and leaves `schedule_firing` empty (zero 0ms busy loop)!
    w.gw.schedules.registry.put(
      { id: 'agent-after-trip', when: { at: Date.now() + 50 }, action: 'turn', target: { sessionKey: 's:sched-loop' }, text: 'must pause cleanly' },
      'session:s:sched-loop',
    );
    w.gw.schedules.changed();
    await waitFor('agent-after-trip paused by circuit-breaker', () => w.gw.schedules.registry.get('agent-after-trip')?.paused === true);
    expect(w.gw.schedules.registry.get('agent-after-trip')).toMatchObject({ paused: true, pauseReason: 'self_wake_limit' });
    expect(w.gw.schedules.registry.pending()).toEqual([]);

    // 4. External webhook digest watch DOES reset the streak, and owner `resumeSchedule` also resets the streak!
    await w.gw.addWatch(ownerOrigin(), {
      id: 'w-ext-hook',
      source: { webhook: 'ci-hook' },
      target: { sessionKey: 's:sched-loop' },
      mode: 'digest',
      digest: { everyMs: 60_000 },
    });
    w.gw.hub.append('s:sched-loop', {
      ts: clock,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'input.admitted',
        inputId: 'digest-ext-1',
        disposition: 'queued',
        input: {
          inputId: 'digest-ext-1',
          origin: { kind: 'system', principal: null, evidence: 'none', via: 'watch:w-ext-hook', adapter: 'watch' },
          content: [{ type: 'text', text: 'external webhook digest' }],
          replyRoute: null,
          channelContext: { watch: 'w-ext-hook', watchMode: 'digest', watchSource: 'webhook:ci-hook' },
        },
      },
    });
    expect(w.gw.listen.manager.getStreak('s:sched-loop').count).toBe(0);

    // Owner `resumeSchedule` resets streak too.
    w.gw.listen.manager.recordSelfWake('s:sched-loop');
    expect(w.gw.listen.manager.getStreak('s:sched-loop').count).toBe(1);
    const ownerResumed = await w.gw.resumeSchedule(ownerOrigin(), 'agent-paused-own');
    expect(ownerResumed.ok).toBe(true);
    expect(w.gw.listen.manager.getStreak('s:sched-loop').count).toBe(0);
  });
});
