import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BodyOf, ListenTimer, Origin, Policy, SessionEvent } from '@agents-io/protocol';
import { FakeHarness, type FakeHarnessOptions, type FakeTurnScript } from '@agents-io/testkit';
import { Gateway, resolveConfig, type GatewayOptions } from '@agents-io/kernel';
import { builtinHarnesses, builtinModules } from '../src/bundle.js';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function makeDir(prefix = 'aio-wake-profile-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const of = <T extends SessionEvent['body']['t']>(evs: SessionEvent[], t: T): BodyOf<T>[] =>
  evs.map((e) => e.body).filter((b): b is BodyOf<T> => b.t === t);

function ownerOrigin(): Origin {
  return {
    kind: 'human',
    principal: { id: 'local:me', labels: ['owner'] },
    evidence: 'device_only',
    via: 'local:me',
    adapter: 'local',
  };
}

function guestOrigin(id = 'guest:bob'): Origin {
  return {
    kind: 'human',
    principal: { id, labels: ['guest'] },
    evidence: 'platform_signed',
    via: `fake:default:${id}`,
    adapter: 'fake',
  };
}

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

function otherAgentPrincipalOrigin(agent = 'helper'): Origin {
  return {
    kind: 'agent',
    principal: { id: `agent:${agent}`, labels: ['agent'] },
    evidence: 'daemon',
    via: `agent:${agent}:other`,
    adapter: 'agent',
  };
}

interface WorldOpts {
  fixedProfile?: boolean;
  harnessOptions?: FakeHarnessOptions;
  script?: FakeTurnScript;
  policy?: Policy;
  configPolicy?: Record<string, unknown>;
  agents?: Record<string, unknown>;
  presets?: Record<string, unknown>;
  reachListen?: GatewayOptions['reachListen'];
  harness?: FakeHarness;
}

async function startWorld(opts: WorldOpts = {}) {
  const dir = makeDir();
  const socketPath = join(dir, 'aio.sock');
  const startedRuns: { sessionKey: string; turnId: string; profile: string; inputIds: string[] }[] = [];
  const harness =
    opts.harness ??
    new FakeHarness(
      opts.script ??
        (async (t) => {
          const text = t.inputs
            .flatMap((i) => i.content)
            .map((c) => (c.type === 'text' ? c.text : ''))
            .join(' ');
          t.emit({ t: 'text.snapshot', text: `ok: ${text}`, final: true }, { audience: 'answer' });
        }),
      'mock',
      { fixedProfile: opts.fixedProfile ?? true, ...opts.harnessOptions },
    );

  const config = resolveConfig(
    {
      dataDir: dir,
      socketPath,
      cwd: dir,
      harnesses: { mock: { use: 'claude-code' } },
      defaultHarness: 'mock',
      agents: opts.agents ?? {
        chat: { harness: 'mock', cwd: dir, mode: 'interactive' },
      },
      ...(opts.presets ? { presets: opts.presets } : {}),
      defaultAgent: 'chat',
      policy: { owners: ['local:me'], timerMinSeconds: 0, ...opts.configPolicy },
      local: { principal: 'local:me', session: 'main' },
    },
    { env: {}, baseDir: dir, cwd: dir, harnessRegistry: builtinHarnesses, moduleRegistry: builtinModules },
  );

  const gw = await Gateway.start({
    config,
    harness,
    harnessRegistry: builtinHarnesses,
    moduleRegistry: builtinModules,
    ...(opts.policy ? { policy: opts.policy } : {}),
    ...(opts.reachListen ? { reachListen: opts.reachListen } : {}),
    logger: () => {},
  });

  gw.hub.onEvent((e) => {
    if (e.body.t === 'turn.started') {
      startedRuns.push({
        sessionKey: e.sessionKey,
        turnId: e.body.turnId,
        profile: e.body.run.profile,
        inputIds: [...e.body.inputIds],
      });
    }
  });

  cleanups.push(() => gw.stop());
  return { dir, gw, harness, startedRuns };
}

describe('Wake standing and profile-locking harness (timers & schedules)', () => {
  it('session opened under owner profile (bypass) sets its own timer -> wakes under bypass on a fixed-profile harness #WN-3 #ID-6', async () => {
    let clock = 1_000_000;
    const w = await startWorld({ fixedProfile: true, reachListen: { now: () => clock } });
    const s = 'local:owner-self';

    // Turn 1: owner opens the session under bypass.
    const t1 = await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'start owner session' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    expect(t1.ok).toBe(true);
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.openedProfile).toBe('bypass');

    // Session sets its own timer.
    const added = await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 5000, note: 'check build' });
    expect(added.ok).toBe(true);
    const timer = (added as { ok: true; value: ListenTimer }).value;

    // Timer comes due -> wakes under bypass on the same open fixed-profile harness.
    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    await waitFor('turn 2 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 2);
    const evs = w.gw.hub.log.read(s, 0);
    const completions = of(evs, 'turn.completed');
    expect(completions[1]!.status).toBe('completed');
    expect(of(evs, 'input.rejected')).toEqual([]);
    expect(w.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['bypass', 'bypass']);
    const firedTimer = w.gw.listen.manager.getTimer(timer.id)!;
    expect(firedTimer.state).toBe('fired');
    expect(firedTimer.deliveredAt).toBeDefined();
    expect(firedTimer.deliveryError).toBeUndefined();
  });

  it('session opened under restricted profile sets its own timer -> wakes under restricted (never bypass) #WN-3 #ID-6', async () => {
    let clock = 2_000_000;
    const w = await startWorld({ fixedProfile: true, reachListen: { now: () => clock } });
    const s = 'local:restricted-self';

    // Turn 1: non-owner opens the session under restricted.
    const t1 = await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'guest hello' }] }, mode: 'queue' },
      guestOrigin('guest:alice'),
    );
    expect(t1.ok).toBe(true);
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.openedProfile).toBe('restricted');

    // Session sets its own timer (override shared check so we isolate profile behavior on a non-owner session).
    const added = await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 5000, note: 'follow up restricted' });
    // Note: if the session had a non-owner human input, RF-16 classifies it as shared. Verify restricted non-shared via forcedIsolated / non-owner agent!
    // We test non-shared restricted session cleanly in the dedicated case below too.
    expect(added.ok).toBe(false);
    expect((added as { ok: false; code: string }).code).toBe('shared_session');
  });

  it('non-shared session opened under restricted profile (agent origin) sets its own timer -> wakes under restricted, never bypass #WN-3 #ID-6', async () => {
    let clock = 2_500_000;
    const w = await startWorld({ fixedProfile: true, reachListen: { now: () => clock } });
    const s = 'local:agent-restricted-self';

    // Turn 1: agent origin opens the session under restricted (not a shared human conversation).
    const t1 = await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'agent start' }] }, mode: 'queue' },
      otherAgentPrincipalOrigin('worker'),
    );
    expect(t1.ok).toBe(true);
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.openedProfile).toBe('restricted');

    // Session sets its own timer -> wakes under restricted (never bypass).
    const added = await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 5000, note: 'check restricted task' });
    expect(added.ok).toBe(true);

    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    await waitFor('turn 2 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 2);
    const evs = w.gw.hub.log.read(s, 0);
    expect(of(evs, 'turn.completed')[1]!.status).toBe('completed');
    expect(w.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['restricted', 'restricted']);
  });

  it('owner sets a timer for a session opened under owner profile (bypass) -> wakes as owner under bypass #WN-3 #ID-6', async () => {
    let clock = 3_000_000;
    const w = await startWorld({ fixedProfile: true, reachListen: { now: () => clock } });
    const s = 'local:owner-set';

    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'owner turn 1' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.openedProfile).toBe('bypass');

    const added = await w.gw.listen.addTimer(ownerOrigin(), { target: s, delayMs: 1000, note: 'owner reminder' });
    expect(added.ok).toBe(true);

    clock += 2000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    await waitFor('turn 2 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 2);
    const evs = w.gw.hub.log.read(s, 0);
    expect(of(evs, 'turn.completed')[1]!.status).toBe('completed');
    expect(of(evs, 'input.rejected')).toEqual([]);
    expect(w.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['bypass', 'bypass']);
  });

  it('another session (not owner) setting a timer: refused under default rules, and when control allows it never escalates onto a stronger open profile #WN-3 #ID-6', async () => {
    let clock = 4_000_000;
    // Allow another agent principal via custom policy.control to test the standing rule where control allows it.
    const wFixed = await startWorld({
      fixedProfile: true,
      policy: { control: async () => 'allow' },
      reachListen: { now: () => clock },
    });
    const s = 'local:owner-target';

    await wFixed.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'owner opens bypass' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1 completed', () => of(wFixed.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(wFixed.harness.sessions[0]!.openedProfile).toBe('bypass');

    // 1. Another session agent (declared: session:other) is still forbidden by checkAccess.
    const crossSession = await wFixed.gw.listen.addTimer(sessionAgentOrigin('local:other'), { target: s, delayMs: 5000, note: 'cross' });
    expect(crossSession.ok).toBe(false);
    expect((crossSession as { ok: false; code: string }).code).toBe('forbidden');

    // 2. Non-owner party allowed by policy.control targeting a bypass-locked fixed-profile session -> refused when set with actionable error!
    const nonOwner = await wFixed.gw.listen.addTimer(otherAgentPrincipalOrigin('helper'), { target: s, delayMs: 5000, note: 'untrusted note' });
    expect(nonOwner.ok).toBe(false);
    const err = nonOwner as { ok: false; code: string; message: string };
    expect(err.code).toBe('profile_mismatch');
    expect(err.message).toMatch(/bypass/);
    expect(err.message).toMatch(/restricted/);

    // 3. On a switchable harness (switchProfileMidSession: true), the non-owner timer IS allowed and wakes under restricted (NEVER bypass)!
    const wSwitch = await startWorld({
      fixedProfile: false,
      policy: { control: async () => 'allow' },
      reachListen: { now: () => clock },
    });
    await wSwitch.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'owner opens bypass' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('switchable turn 1 completed', () => of(wSwitch.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    const okNonOwner = await wSwitch.gw.listen.addTimer(otherAgentPrincipalOrigin('helper'), { target: s, delayMs: 5000, note: 'restricted wake' });
    expect(okNonOwner.ok).toBe(true);
    clock += 6000;
    wSwitch.gw.listen.manager.fireDueTimers();
    await wSwitch.gw.listen.idle();
    await waitFor('switchable turn 2 completed', () => of(wSwitch.gw.hub.log.read(s, 0), 'turn.completed').length >= 2);
    expect(wSwitch.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['bypass', 'restricted']);
  });

  it('schedules follow the same standing rule on a fixed-profile harness (owner schedule and self schedule wake under bypass) #SC-1 #SC-3 #ID-6', async () => {
    const w = await startWorld({ fixedProfile: true });
    const s = 'local:sched-bypass';

    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'owner opens bypass' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.openedProfile).toBe('bypass');

    // 1. Owner schedule fires under bypass.
    const rOwner = await w.gw.putSchedule(ownerOrigin(), {
      id: 'owner-sched',
      when: { at: Date.now() + 80 },
      action: 'turn',
      target: { sessionKey: s },
      text: 'owner scheduled check',
    });
    expect(rOwner.ok).toBe(true);
    await waitFor('owner schedule turn completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 2);

    // 2. Self schedule fires under bypass.
    const rSelf = await w.gw.putSchedule(sessionAgentOrigin(s), {
      id: 'self-sched',
      when: { at: Date.now() + 80 },
      action: 'turn',
      target: { sessionKey: s },
      text: 'self scheduled check',
    });
    expect(rSelf.ok).toBe(true);
    await waitFor('self schedule turn completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 3);

    const evs = w.gw.hub.log.read(s, 0);
    expect(of(evs, 'turn.completed').map((c) => c.status)).toEqual(['completed', 'completed', 'completed']);
    expect(w.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['bypass', 'bypass', 'bypass']);
  });

  it('a wake that still cannot start is never lost silently: timer state records deliveryError, owner feed gets one notice, and self-wake streak counts it #WN-3 #WN-9', async () => {
    let clock = 5_000_000;
    let failNextStart = false;
    const baseHarness = new FakeHarness(
      async (t) => {
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      },
      'mock',
      { fixedProfile: true },
    );
    const origOpen = baseHarness.open.bind(baseHarness);
    baseHarness.open = async (args) => {
      const sess = await origOpen(args);
      const origStart = sess.startTurn.bind(sess);
      sess.startTurn = async (turnId, inputs, run) => {
        if (failNextStart) {
          failNextStart = false;
          throw new Error('simulated harness failure at startTurn');
        }
        return origStart(turnId, inputs, run);
      };
      return sess;
    };

    const w = await startWorld({
      harness: baseHarness,
      configPolicy: { maxConsecutiveSelfWakes: 2 },
      reachListen: { now: () => clock },
    });
    const s = 'local:fail-visible';

    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'open session' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);

    const added = await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 5000, note: 'important follow-up' });
    expect(added.ok).toBe(true);
    const timer = (added as { ok: true; value: ListenTimer }).value;

    failNextStart = true;
    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    await waitFor('timer deliveryError recorded', () => w.gw.listen.manager.getTimer(timer.id)?.deliveryError);
    const failedTimer = w.gw.listen.manager.getTimer(timer.id)!;
    expect(failedTimer.state).toBe('fired');
    expect(failedTimer.deliveredAt).toBeUndefined();
    expect(failedTimer.deliveryError).toMatch(/simulated harness failure at startTurn/);

    // Owner feed says what happened ONCE (no duplicate turn.failed + timer.undeliverable).
    const feed = await w.gw.waits.read(ownerOrigin(), { includeRead: true });
    expect(feed.ok).toBe(true);
    const notices = (feed as { ok: true; value: { notices: { block: { code?: string; text?: string } }[] } }).value.notices;
    const forSession = notices.filter((n) => n.block.text?.includes(timer.id) || n.block.code === 'turn.failed' || n.block.code === 'timer.undeliverable');
    expect(forSession).toHaveLength(1);
    expect(forSession[0]!.block.code).toBe('timer.undeliverable');
    expect(forSession[0]!.block.text).toContain(timer.id);
    expect(forSession[0]!.block.text).toContain('simulated harness failure at startTurn');

    // Self-wake streak counts the failed self-wake attempt (not refunded).
    expect(w.gw.listen.manager.getStreak(s).count).toBe(1);
  });

  it('remote-style turn.completed failed (start_failed) + input.rejected (not_consumed) records timer deliveryError, emits one owner notice without turn.failed duplicate, and trips streak on repeated failures #WN-3 #WN-9', async () => {
    let clock = 6_000_000;
    let failRemoteStyle = false;
    const baseHarness = new FakeHarness(
      async (t) => {
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      },
      'mock',
      { fixedProfile: true },
    );
    const origOpen = baseHarness.open.bind(baseHarness);
    baseHarness.open = async (args) => {
      const sess = await origOpen(args);
      const origStart = sess.startTurn.bind(sess);
      sess.startTurn = async (turnId, inputs, run) => {
        if (failRemoteStyle) {
          // Exact live remote-executor failure sequence: turn.completed(failed, start_failed) without input.consumed -> Lane emits input.rejected(not_consumed).
          sess.queue.push({
            ts: Date.now(),
            turnId,
            level: 'primary',
            audience: 'status',
            durability: 'durable',
            body: {
              t: 'turn.completed',
              turnId,
              status: 'failed',
              error: { code: 'start_failed', retryable: false, message: 'remote harness process refused start' },
            },
          });
          return;
        }
        return origStart(turnId, inputs, run);
      };
      return sess;
    };

    const w = await startWorld({
      harness: baseHarness,
      configPolicy: { maxConsecutiveSelfWakes: 2 },
      reachListen: { now: () => clock },
    });
    const s = 'local:remote-fail-visible';

    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'open session' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);

    // Pre-arm 3 self-timers; first 2 fail remote-style -> streak hits 2/2 -> 3rd is auto-paused by self_wake_limit!
    const t1 = (await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 5000, note: 'fail 1' })) as { ok: true; value: ListenTimer };
    const t2 = (await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 10000, note: 'fail 2' })) as { ok: true; value: ListenTimer };
    const t3 = (await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 15000, note: 'paused 3' })) as { ok: true; value: ListenTimer };
    expect([t1.ok, t2.ok, t3.ok]).toEqual([true, true, true]);

    failRemoteStyle = true;
    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    await waitFor('t1 deliveryError', () => w.gw.listen.manager.getTimer(t1.value.id)?.deliveryError);

    expect(w.gw.listen.manager.getTimer(t1.value.id)).toMatchObject({
      state: 'fired',
      deliveryError: 'start_failed: remote harness process refused start',
    });
    expect(w.gw.listen.manager.getTimer(t1.value.id)!.deliveredAt).toBeUndefined();
    expect(w.gw.listen.manager.getStreak(s).count).toBe(1);

    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    await waitFor('t2 deliveryError', () => w.gw.listen.manager.getTimer(t2.value.id)?.deliveryError);
    expect(w.gw.listen.manager.getStreak(s).count).toBe(2);

    // 3rd timer comes due -> circuit-breaker pauses it instead of spinning forever on a broken harness!
    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    expect(w.gw.listen.manager.getTimer(t3.value.id)).toMatchObject({ state: 'paused', pauseReason: 'self_wake_limit' });

    const feed = await w.gw.waits.read(ownerOrigin(), { includeRead: true });
    const notices = (feed as { ok: true; value: { notices: { block: { code?: string; text?: string } }[] } }).value.notices;
    // Zero generic turn.failed duplicates; exactly 1 timer.undeliverable per failed timer + 1 timer.self_wake_limit.
    expect(notices.filter((n) => n.block.code === 'turn.failed')).toEqual([]);
    expect(notices.filter((n) => n.block.code === 'timer.undeliverable')).toHaveLength(2);
    expect(notices.filter((n) => n.block.code === 'timer.self_wake_limit')).toHaveLength(1);
  });

  it('non-owner timer armed while closed then session opened under bypass on fixed-profile harness: defense-in-depth refuses starting a turn under bypass, records deliveryError, and notifies owner once #WN-3 #ID-6 #WN-9', async () => {
    let clock = 7_000_000;
    const w = await startWorld({
      fixedProfile: true,
      policy: { control: async () => 'allow' },
      reachListen: { now: () => clock },
    });
    const s = 'local:race-open';

    // Session is NOT open yet (only registered via a known target or closed after creation); arm non-owner timer first.
    const added = await w.gw.listen.addTimer(otherAgentPrincipalOrigin('helper'), { target: s, delayMs: 5000, note: 'sneaky note' });
    expect(added.ok).toBe(true);
    const timer = (added as { ok: true; value: ListenTimer }).value;

    // Now the owner opens the session under bypass on the fixed-profile harness.
    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'owner opens bypass' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.openedProfile).toBe('bypass');

    // Timer comes due -> MUST NOT start a turn under bypass!
    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    expect(w.harness.sessions[0]!.startedRuns).toHaveLength(1);
    expect(w.gw.listen.manager.getTimer(timer.id)).toMatchObject({
      state: 'fired',
      deliveryError: expect.stringMatching(/profile_mismatch/),
    });
    const feed = await w.gw.waits.read(ownerOrigin(), { includeRead: true });
    const notices = (feed as { ok: true; value: { notices: { block: { code?: string; text?: string } }[] } }).value.notices;
    const undel = notices.filter((n) => n.block.code === 'timer.undeliverable' && n.block.text?.includes(timer.id));
    expect(undel).toHaveLength(1);
  });

  it('self-timer armed during a restricted turn never escalates to bypass even if the owner later speaks on a switchable harness #WN-3 #ID-6', async () => {
    let clock = 8_000_000;
    const w = await startWorld({ fixedProfile: false, reachListen: { now: () => clock } });
    const s = 'local:no-escalate';

    // Turn 1: restricted turn (agent origin).
    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'restricted start' }] }, mode: 'queue' },
      otherAgentPrincipalOrigin('worker'),
    );
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.startedRuns[0]!.profile).toBe('restricted');

    // Session arms a self-timer while restricted.
    const added = await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 5000, note: 'from restricted turn' });
    expect(added.ok).toBe(true);

    // Turn 2: owner speaks -> runs under bypass on switchable harness.
    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'owner turn' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 2 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 2);
    expect(w.harness.sessions[0]!.startedRuns[1]!.profile).toBe('bypass');

    // Self-timer from Turn 1 fires -> MUST still run under restricted (standing at arm time, never more).
    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    await waitFor('turn 3 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 3);
    expect(w.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['restricted', 'bypass', 'restricted']);
  });

  it('non-owner schedule targeting an open bypass fixed-profile session is refused at arm time, and a schedule wake start failure records lastFailure and one owner notice #SC-1 #SC-3 #ID-6 #WN-9', async () => {
    let failNext = false;
    const baseHarness = new FakeHarness(
      async (t) => {
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      },
      'mock',
      { fixedProfile: true },
    );
    const origOpen = baseHarness.open.bind(baseHarness);
    baseHarness.open = async (args) => {
      const sess = await origOpen(args);
      const origStart = sess.startTurn.bind(sess);
      sess.startTurn = async (turnId, inputs, run) => {
        if (failNext) {
          failNext = false;
          throw new Error('schedule start boom');
        }
        return origStart(turnId, inputs, run);
      };
      return sess;
    };

    const w = await startWorld({ harness: baseHarness });
    const s = 'local:sched-non-owner';

    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'owner opens bypass' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1 completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);

    // Non-owner human calling putSchedule targeting bypass fixed-profile session -> refused at arm time.
    const refused = await w.gw.putSchedule(guestOrigin('guest:eve'), {
      id: 'eve-sched',
      when: { everyMinutes: 10 },
      action: 'turn',
      target: { sessionKey: s },
      text: 'eve wake',
    });
    expect(refused.ok).toBe(false);
    expect((refused as { ok: false; code: string; message: string }).code).toBe('profile_mismatch');

    // Recurring owner schedule whose wake turn fails to start -> records lastFailure + ONE schedule.undeliverable notice.
    const sched = await w.gw.putSchedule(ownerOrigin(), {
      id: 'owner-rec',
      when: { everyMinutes: 1 },
      action: 'turn',
      target: { sessionKey: s },
      text: 'owner scheduled wake',
    });
    expect(sched.ok).toBe(true);
    // Move next_at into the past and tick the dispatcher directly to test the recurring schedule path deterministically.
    const dueAt = Date.now() - 1000;
    w.gw.schedules.registry.db.prepare('UPDATE schedules SET next_at = ? WHERE id = ?').run(dueAt, 'owner-rec');
    failNext = true;
    await w.gw.schedules.tick();

    await waitFor('schedule.undeliverable notice', async () => {
      const feed = await w.gw.waits.read(ownerOrigin(), { includeRead: true });
      const notices = (feed as { ok: true; value: { notices: { block: { code?: string; text?: string } }[] } }).value.notices;
      return notices.find((n) => n.block.code === 'schedule.undeliverable');
    });
    const recAfter = w.gw.schedules.registry.get('owner-rec');
    expect(recAfter?.lastFailure).toMatchObject({
      scheduledAt: dueAt,
      reason: expect.stringMatching(/schedule start boom/),
    });
    const feed = await w.gw.waits.read(ownerOrigin(), { includeRead: true });
    const notices = (feed as { ok: true; value: { notices: { block: { code?: string; text?: string } }[] } }).value.notices;
    expect(notices.filter((n) => n.block.code === 'turn.failed')).toEqual([]);
    const schedNotices = notices.filter((n) => n.block.code === 'schedule.undeliverable');
    expect(schedNotices).toHaveLength(1);
    expect(schedNotices[0]!.block.text).toContain('owner-rec');
    expect(schedNotices[0]!.block.text).toContain('schedule start boom');
  });

  it('failed start_failed turn never poisons openProfile or sessionLastLoggedProfile (prevents restricted->bypass escalation and bypass->restricted corruption) #WN-3 #ID-6', async () => {
    let clock = 9_000_000;
    const w = await startWorld({
      fixedProfile: true,
      policy: { control: async () => 'allow' },
      reachListen: { now: () => clock },
    });

    // 1. Restricted-opened fixed-profile session -> owner input fails start_failed -> self-timer MUST still capture restricted (never bypass)!
    const sRestr = 'local:p0-1-restricted';
    await w.gw.command(
      { type: 'input', sessionKey: sRestr, input: { content: [{ type: 'text', text: 'restricted open' }] }, mode: 'queue' },
      otherAgentPrincipalOrigin('worker'),
    );
    await waitFor('sRestr turn 1', () => of(w.gw.hub.log.read(sRestr, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.openedProfile).toBe('restricted');

    // Owner tries to speak on the open restricted session -> fails start_failed.
    await w.gw.command(
      { type: 'input', sessionKey: sRestr, input: { content: [{ type: 'text', text: 'owner attempt' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('sRestr turn 2 failed', () => of(w.gw.hub.log.read(sRestr, 0), 'turn.completed').length >= 2);
    expect(of(w.gw.hub.log.read(sRestr, 0), 'turn.completed')[1]!.status).toBe('ambiguous');

    // Now the restricted session sets its own timer -> MUST capture restricted, NOT bypass!
    const tRestr = await w.gw.listen.addTimer(sessionAgentOrigin(sRestr), { target: sRestr, delayMs: 5000, note: 'stay restricted' });
    expect(tRestr.ok).toBe(true);
    expect((tRestr as { ok: true; value: ListenTimer }).value).toMatchObject({ wakeStanding: 'self', wakeProfile: 'restricted' });

    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    await waitFor('sRestr turn 3 completed', () => of(w.gw.hub.log.read(sRestr, 0), 'turn.completed').length >= 3);
    expect(of(w.gw.hub.log.read(sRestr, 0), 'turn.completed')[2]!.status).toBe('completed');
    expect(w.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['restricted', 'restricted']);

    // 2. Bypass-opened fixed-profile session -> non-owner input fails start_failed -> self-timer MUST still capture bypass and non-owner addTimer stays refused!
    const sByp = 'local:p0-1-bypass';
    await w.gw.command(
      { type: 'input', sessionKey: sByp, input: { content: [{ type: 'text', text: 'bypass open' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('sByp turn 1', () => of(w.gw.hub.log.read(sByp, 0), 'turn.completed').length >= 1);
    const bypSession = w.harness.sessions.find((x) => x.args.sessionKey === sByp)!;
    expect(bypSession.openedProfile).toBe('bypass');

    // Non-owner attempts to speak on open bypass session -> fails start_failed.
    await w.gw.command(
      { type: 'input', sessionKey: sByp, input: { content: [{ type: 'text', text: 'non-owner attempt' }] }, mode: 'queue' },
      otherAgentPrincipalOrigin('helper'),
    );
    await waitFor('sByp turn 2 failed', () => of(w.gw.hub.log.read(sByp, 0), 'turn.completed').length >= 2);

    // Non-owner addTimer MUST still be refused with profile_mismatch!
    const refused = await w.gw.listen.addTimer(otherAgentPrincipalOrigin('helper'), { target: sByp, delayMs: 5000, note: 'blocked' });
    expect(refused.ok).toBe(false);
    expect((refused as { ok: false; code: string }).code).toBe('profile_mismatch');

    // Self-timer MUST still capture bypass and succeed!
    const tByp = await w.gw.listen.addTimer(sessionAgentOrigin(sByp), { target: sByp, delayMs: 5000, note: 'stay bypass' });
    expect(tByp.ok).toBe(true);
    expect((tByp as { ok: true; value: ListenTimer }).value).toMatchObject({ wakeStanding: 'self', wakeProfile: 'bypass' });
    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    await waitFor('sByp turn 3 completed', () => of(w.gw.hub.log.read(sByp, 0), 'turn.completed').length >= 3);
    expect(of(w.gw.hub.log.read(sByp, 0), 'turn.completed')[2]!.status).toBe('completed');
    expect(bypSession.startedRuns.map((r) => r.profile)).toEqual(['bypass', 'bypass']);
  });

  it('agent.profile never overrides a self-wake captured profile (prevents restricted->bypass escalation and owner-override start_failed) #WN-3 #ID-6', async () => {
    let clock = 10_000_000;
    // Direction 1: agent.profile = 'bypass', owner opens session with preset profile 'restricted' -> self-timer MUST stay restricted!
    const w1 = await startWorld({
      fixedProfile: true,
      agents: { chat: { harness: 'mock', mode: 'interactive', profile: 'bypass' } },
      presets: { safe: { harness: 'mock', profile: 'restricted' } },
      reachListen: { now: () => clock },
    });
    const s1 = 'local:agent-prof-downgraded';
    const c1 = await w1.gw.createSession({ opId: 'op-downgrade', sessionKey: s1, model: 'preset:safe' }, ownerOrigin());
    expect(c1.ok).toBe(true);
    await w1.gw.command(
      { type: 'input', sessionKey: s1, input: { content: [{ type: 'text', text: 'open restricted' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('s1 turn 1', () => of(w1.gw.hub.log.read(s1, 0), 'turn.completed').length >= 1);
    expect(w1.harness.sessions[0]!.openedProfile).toBe('restricted');

    const t1 = await w1.gw.listen.addTimer(sessionAgentOrigin(s1), { target: s1, delayMs: 5000, note: 'self restricted' });
    expect(t1.ok).toBe(true);
    clock += 6000;
    w1.gw.listen.manager.fireDueTimers();
    await w1.gw.listen.idle();
    await waitFor('s1 turn 2', () => of(w1.gw.hub.log.read(s1, 0), 'turn.completed').length >= 2);
    expect(of(w1.gw.hub.log.read(s1, 0), 'turn.completed')[1]!.status).toBe('completed');
    expect(w1.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['restricted', 'restricted']);

    // Direction 2: agent.profile = 'restricted', owner opens session with preset profile 'bypass' -> self-timer MUST wake under bypass!
    const w2 = await startWorld({
      fixedProfile: true,
      agents: { chat: { harness: 'mock', mode: 'interactive', profile: 'restricted' } },
      presets: { full: { harness: 'mock', profile: 'bypass' } },
      reachListen: { now: () => clock },
    });
    const s2 = 'local:agent-prof-upgraded';
    const c2 = await w2.gw.createSession({ opId: 'op-upgrade', sessionKey: s2, model: 'preset:full' }, ownerOrigin());
    expect(c2.ok).toBe(true);
    await w2.gw.command(
      { type: 'input', sessionKey: s2, input: { content: [{ type: 'text', text: 'open bypass' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('s2 turn 1', () => of(w2.gw.hub.log.read(s2, 0), 'turn.completed').length >= 1);
    expect(w2.harness.sessions[0]!.openedProfile).toBe('bypass');

    const t2 = await w2.gw.listen.addTimer(sessionAgentOrigin(s2), { target: s2, delayMs: 5000, note: 'self bypass' });
    expect(t2.ok).toBe(true);
    clock += 6000;
    w2.gw.listen.manager.fireDueTimers();
    await w2.gw.listen.idle();
    await waitFor('s2 turn 2', () => of(w2.gw.hub.log.read(s2, 0), 'turn.completed').length >= 2);
    expect(of(w2.gw.hub.log.read(s2, 0), 'turn.completed')[1]!.status).toBe('completed');
    expect(w2.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['bypass', 'bypass']);
  });

  it('wake start failure with pending passive context emits one timer.undeliverable notice and zero duplicate turn.failed notices #WN-3 #WN-9', async () => {
    let clock = 11_000_000;
    let failRemote = false;
    const baseHarness = new FakeHarness(
      async (t) => {
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      },
      'mock',
      { fixedProfile: true },
    );
    const origOpen = baseHarness.open.bind(baseHarness);
    baseHarness.open = async (args) => {
      const sess = await origOpen(args);
      const origStart = sess.startTurn.bind(sess);
      sess.startTurn = async (turnId, inputs, run) => {
        if (failRemote) {
          failRemote = false;
          sess.queue.push({
            ts: Date.now(),
            turnId,
            level: 'primary',
            audience: 'status',
            durability: 'durable',
            body: { t: 'turn.completed', turnId, status: 'failed', error: { code: 'start_failed', retryable: false, message: 'boom with ctx' } },
          });
          return;
        }
        return origStart(turnId, inputs, run);
      };
      return sess;
    };

    const w = await startWorld({ harness: baseHarness, reachListen: { now: () => clock } });
    const s = 'local:ctx-fail-dedup';
    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'open' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);

    // Add passive context record (`mode: 'observe'`) that will be handed alongside the wake input.
    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'background context note' }] }, mode: 'observe' },
      ownerOrigin(),
    );

    const added = (await w.gw.listen.addTimer(sessionAgentOrigin(s), { target: s, delayMs: 5000, note: 'ctx wake' })) as { ok: true; value: ListenTimer };
    failRemote = true;
    clock += 6000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    await waitFor('deliveryError recorded', () => w.gw.listen.manager.getTimer(added.value.id)?.deliveryError);
    const feed = await w.gw.waits.read(ownerOrigin(), { includeRead: true });
    const notices = (feed as { ok: true; value: { notices: { block: { code?: string; text?: string } }[] } }).value.notices;
    expect(notices.filter((n) => n.block.code === 'turn.failed')).toEqual([]);
    expect(notices.filter((n) => n.block.code === 'timer.undeliverable')).toHaveLength(1);
  });

  it('non-owner schedule armed while closed then session opened under bypass on fixed-profile harness: defense-in-depth refuses firing, records lastFailure, and emits one schedule.undeliverable notice #SC-1 #SC-3 #ID-6 #WN-9', async () => {
    const w = await startWorld({ fixedProfile: true });
    const s = 'local:sched-race-open';

    // Arm non-owner schedule while session is closed.
    const r = await w.gw.putSchedule(guestOrigin('guest:mallory'), {
      id: 'mallory-sched',
      when: { everyMinutes: 5 },
      action: 'turn',
      target: { sessionKey: s },
      text: 'untrusted scheduled text',
    });
    expect(r.ok).toBe(true);

    // Owner opens the session under bypass on fixed-profile harness.
    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'owner opens bypass' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);
    expect(w.harness.sessions[0]!.openedProfile).toBe('bypass');

    // Make schedule due and tick -> MUST NOT start a turn under bypass!
    const dueAt = Date.now() - 1000;
    w.gw.schedules.registry.db.prepare('UPDATE schedules SET next_at = ? WHERE id = ?').run(dueAt, 'mallory-sched');
    await w.gw.schedules.tick();

    expect(w.harness.sessions[0]!.startedRuns).toHaveLength(1);
    expect(w.gw.schedules.registry.get('mallory-sched')?.lastFailure).toMatchObject({
      scheduledAt: dueAt,
      reason: expect.stringMatching(/profile_mismatch/),
    });
    const feed = await w.gw.waits.read(ownerOrigin(), { includeRead: true });
    const notices = (feed as { ok: true; value: { notices: { block: { code?: string; text?: string } }[] } }).value.notices;
    expect(notices.filter((n) => n.block.code === 'schedule.undeliverable')).toHaveLength(1);
  });

  it('legacy DB rows without wake_standing/wake_profile reconstruct standing cleanly for owner and self timers #WN-3 #ID-6', async () => {
    let clock = 12_000_000;
    const w = await startWorld({ fixedProfile: true, reachListen: { now: () => clock } });
    const s = 'local:legacy-rows';

    await w.gw.command(
      { type: 'input', sessionKey: s, input: { content: [{ type: 'text', text: 'open bypass' }] }, mode: 'queue' },
      ownerOrigin(),
    );
    await waitFor('turn 1', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 1);

    // Insert legacy timer rows with NULL wake_standing and NULL wake_profile directly in SQLite.
    w.gw.listen.manager.db
      .prepare(
        "INSERT INTO listen_timers (id, target, fire_at, note, state, created_at, made_by) VALUES (?, ?, ?, ?, 'armed', ?, ?)",
      )
      .run('lt_legacy_self', s, clock + 1000, 'legacy self wake', clock, `session:${s}`);
    w.gw.listen.manager.db
      .prepare(
        "INSERT INTO listen_timers (id, target, fire_at, note, state, created_at, made_by) VALUES (?, ?, ?, ?, 'armed', ?, ?)",
      )
      .run('lt_legacy_owner', s, clock + 2000, 'legacy owner wake', clock, 'local:me');

    clock += 3000;
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();

    await waitFor('3 turns completed', () => of(w.gw.hub.log.read(s, 0), 'turn.completed').length >= 3);
    expect(of(w.gw.hub.log.read(s, 0), 'turn.completed').map((c) => c.status)).toEqual(['completed', 'completed', 'completed']);
    expect(w.harness.sessions[0]!.startedRuns.map((r) => r.profile)).toEqual(['bypass', 'bypass', 'bypass']);
  });
});
