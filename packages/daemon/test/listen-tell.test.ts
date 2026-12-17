import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeHarness } from '@agents-io/testkit';
import { FEATURES, Gateway, LocalClient, resolveConfig } from '@agents-io/kernel';
import type { Origin } from '@agents-io/protocol';
import { cli } from './cli-helpers.js';
import { builtinHarnesses, builtinModules } from '../src/bundle.js';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'aio-wake-daemon-'));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The origin of session `sessionKey`'s own agent, as the host or executor witnessed it. */
function sessionAgentOrigin(sessionKey: string): Origin {
  return { kind: 'agent', principal: null, evidence: 'daemon', declared: `session:${sessionKey}`, via: 'agent:chat', adapter: 'agent' };
}

async function runCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const r = await cli(argv);
  return { code: r.code, out: r.out, err: r.err };
}

async function startWorld(opts: {
  dir?: string;
  reachListen?: Parameters<typeof Gateway.start>[0]['reachListen'];
  harness?: FakeHarness;
  allowSharedReach?: boolean;
} = {}) {
  const dir = opts.dir ?? tmpDir();
  const harness =
    opts.harness ??
    new FakeHarness(async (t) => {
      const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
      t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
    });
  const socketPath = join(dir, 'aio.sock');
  const config = resolveConfig(
    {
      dataDir: dir,
      socketPath,
      harness: { use: 'claude-code' },
      agents: {
        main: { harness: 'claude-code', mode: 'interactive' },
        exec: { harness: 'claude-code', mode: 'task' },
      },
      policy: {
        owners: ['local:me'],
        ...(opts.allowSharedReach ? { reach: { allowShared: true } } : {}),
      },
      local: { principal: 'me', session: 'main' },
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
  cleanups.push(() => gw.stop());
  const connect = async () => {
    const c = await LocalClient.connect(socketPath);
    cleanups.push(() => c.close());
    return c;
  };
  return { dir, socketPath, gw, harness, connect };
}

describe('Wake, listen, timers, tell, ask, and pane consent (RF-16, RF-17, WN-9)', () => {
  it('advertises reach.tell, reach.listen, reach.listen.line and delivers tell/ask honestly (delivered, queued, unknown_recipient, no_waiter) #RF-16', async () => {
    expect(FEATURES).toContain('reach.tell');
    expect(FEATURES).toContain('reach.listen');
    expect(FEATURES).toContain('reach.listen.line');

    const w = await startWorld();
    const c = await w.connect();
    const feats = await c.features();
    expect(feats).toEqual(expect.arrayContaining(['reach.tell', 'reach.listen', 'reach.listen.line']));

    // Seed a known target session `s:worker`; it holds what is sent to it for a pull (RF-24: else it is woken with it).
    await c.input('s:worker', 'hello');
    expect(await c.listenHold({ target: 's:worker', hold: true })).toMatchObject({ target: 's:worker', hold: true, pending: 0 });

    // Unknown recipient -> honest `unknown_recipient` (CLI exits 65).
    const unk = await c.tell({ target: 's:nobody', line: 'ping' });
    expect(unk).toMatchObject({ delivery: 'unknown_recipient' });
    const cliUnk = await runCli(['tell', '--socket', w.socketPath, 's:nobody', 'ping', '--json']);
    expect(cliUnk.code).toBe(65);
    expect(JSON.parse(cliUnk.out)).toMatchObject({ delivery: 'unknown_recipient' });

    // `session.tell` is a notice (`expect: none`), never needs a waiter -> queued when no listener and held.
    const queued = await c.tell({ target: 's:worker', line: 'build green', from: 's:coord' });
    expect(queued).toMatchObject({ delivery: 'queued', queued: 1, reason: 'held_for_pull' });

    // `session.ask` without waiter and without active listener on `from` -> refused `no_waiter` (CLI exits 65).
    await expect(c.ask({ target: 's:worker', line: 'need approval?' })).rejects.toMatchObject({ code: 'no_waiter' });
    const cliNoWaiter = await runCli(['ask', '--socket', w.socketPath, 's:worker', 'need approval?']);
    expect(cliNoWaiter.code).toBe(65);

    // `session.ask` WITH waiter -> accepted and queued alongside the notice!
    const result = await runCli(['ask', '--socket', w.socketPath, 's:worker', 'please review PR', '--topic', 'PR 1', '--from', 's:coord', '--waiter', 'person:me', '--json']);
    expect(result.code).toBe(0);
    const asked = JSON.parse(result.out);
    expect(asked).toMatchObject({ delivery: 'queued' });
    expect(asked.requestId).toMatch(/^ask_/);
    expect(asked.waitId).toBeTruthy();

    // Pull via `aio listen --once --json` claims both items in one batch.
    const pulled = await runCli(['listen', '--socket', w.socketPath, '--once', '--target', 's:worker', '--json']);
    expect(pulled.code).toBe(0);
    const batch = JSON.parse(pulled.out) as { items: { kind: string; expect: string; summary: string }[]; remaining: number };
    expect(batch.items[1]).toMatchObject({ topic: 'PR 1' });
    expect(batch.items.map((i) => [i.kind, i.expect, i.summary])).toEqual([
      ['tell', 'none', 'build green'],
      ['ask', 'reply', 'please review PR'],
    ]);
    expect(batch.remaining).toBe(0);

    // Pull with `--timeout 150ms` when empty -> exits 124 (timeout).
    const to = await runCli(['listen', '--socket', w.socketPath, '--once', '--timeout', '150ms', '--target', 's:worker', '--json']);
    expect(to.code).toBe(124);
    expect(JSON.parse(to.out)).toMatchObject({ timedOut: true, items: [] });
  });

  it('delivers batched wake via hosted input channel (inbox_wake source + hop), supports pull-based exit channel, and refuses real codex exit #RF-16', async () => {
    const dir = tmpDir();
    const harness = new FakeHarness(async (t) => {
      const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
      t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
    });
    const socketPath = join(dir, 'aio.sock');
    const config = resolveConfig(
      {
        dataDir: dir,
        socketPath,
        harnesses: {
          cc: { use: 'claude-code' },
          cx: { use: 'codex' },
        },
        agents: {
          main: { harness: 'cc', mode: 'interactive' },
          cxagent: { harness: 'cx', mode: 'interactive' },
        },
        policy: { owners: ['local:me'] },
        local: { principal: 'me', session: 'main' },
      },
      { env: {}, baseDir: dir, cwd: dir, harnessRegistry: builtinHarnesses, moduleRegistry: builtinModules },
    );
    const gw = await Gateway.start({
      config,
      harness,
      harnessRegistry: builtinHarnesses,
      moduleRegistry: builtinModules,
      logger: () => {},
    });
    cleanups.push(() => gw.stop());
    const c = await LocalClient.connect(socketPath);
    cleanups.push(() => c.close());

    await c.input('s:hosted', 'init');
    // Create a real Codex-backed session (no targetInfo mock!): real HarnessModule.listenExit === false refuses `exit` with `not_yet`.
    const createdCx = await c.createSession({ agent: 'cxagent', opId: 'op_cx_1' });
    await expect(c.listenAdd({ target: createdCx.sessionKey, channel: { via: 'exit' } })).rejects.toMatchObject({ code: 'not_yet' });

    // Attach hosted `input` listener on `s:hosted`.
    const listener = await c.listenAdd({ target: 's:hosted', channel: { via: 'input' }, kinds: ['tell', 'timer'] });
    expect(listener).toMatchObject({ target: 's:hosted', channel: { via: 'input' }, state: 'active' });

    // Tell `s:hosted` -> delivered immediately as a queued `system` input with `inbox_wake` provenance & hop!
    const res = await c.tell({ target: 's:hosted', line: 'tests passed', body: 'all 42 green', from: 's:ci', hop: 2 });
    expect(res).toMatchObject({ delivery: 'delivered', listenerId: listener.id, channel: 'input' });

    const admitted = gw.hub.log.read('s:hosted', 0).filter((e) => e.body.t === 'input.admitted');
    const lastInput = admitted.at(-1)!.body as {
      t: 'input.admitted';
      input: { origin: { kind: string }; source?: { kind: string; hop?: number }; content: { type: string; text?: string }[] };
    };
    expect(lastInput.input.origin.kind).toBe('system');
    expect(lastInput.input.source).toMatchObject({ kind: 'inbox_wake', hop: 3 });
    expect(lastInput.input.content[0]?.text).toContain('[NOTICE (tell, expect=none)] from=s:ci: tests passed');
    expect(lastInput.input.content[0]?.text).toContain('| all 42 green');

    // Attach `exit` listener on `s:hosted` (real Claude Code module -> listenExit: true): pull-based, does NOT swallow items!
    await c.listenStop({ listenerId: listener.id });
    const exitListener = await c.listenAdd({ target: 's:hosted', channel: { via: 'exit' }, kinds: ['tell'] });
    expect(exitListener.channel.via).toBe('exit');
    const waiting = c.listenNext({ target: 's:hosted', waitMs: 5000, once: true });
    const exitRes = await c.tell({ target: 's:hosted', line: 'wake via exit', from: 's:ci' });
    expect(exitRes).toMatchObject({ delivery: 'delivered', channel: 'exit' });
    const claimed = await waiting;
    expect(claimed.items.map((i) => i.summary)).toEqual(['wake via exit']);
  });

  it('refuses shared_session tells, asks, and auto-wake listeners (including past 100 log events & unmapped humans) #RF-16', async () => {
    const w = await startWorld();
    const c = await w.connect();
    await c.input('chat:group:team', 'hello');
    await expect(c.tell({ target: 'chat:group:team', line: 'hi' })).rejects.toMatchObject({ code: 'shared_session' });
    await expect(c.ask({ target: 'chat:group:team', line: 'q?', waiter: { person: 'me', route: 'none' } })).rejects.toMatchObject({ code: 'shared_session' });
    await expect(c.listenAdd({ target: 'chat:group:team', channel: { via: 'input' } })).rejects.toMatchObject({ code: 'shared_session' });
    await expect(c.listenAdd({ target: 'chat:group:team', channel: { via: 'line' } })).rejects.toMatchObject({ code: 'shared_session' });
    await expect(c.listenAdd({ target: 'chat:group:team', channel: { via: 'exit' } })).rejects.toMatchObject({ code: 'shared_session' });

    // Session with > 100 prior events followed by an unmapped external human (principal: null) -> still detected as shared_session!
    for (let i = 0; i < 110; i++) {
      w.gw.hub.append('s:late-shared', {
        ts: Date.now(),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        visibility: 'operators',
        body: { t: 'notice', code: 'other', message: `filler ${i}` },
      });
    }
    w.gw.hub.append('s:late-shared', {
      ts: Date.now(),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: {
        t: 'input.admitted',
        input: {
          inputId: 'in_stranger',
          origin: { kind: 'human', principal: null, evidence: 'none', via: 'chat', adapter: 'chat' },
          content: [{ type: 'text', text: 'hello from stranger' }],
        },
        mode: 'queue',
      },
    });
    await expect(c.tell({ target: 's:late-shared', line: 'should refuse' })).rejects.toMatchObject({ code: 'shared_session' });
  });

  it('does not falsely flag an owner session as shared_session when an agent channel (e.g. mailbox) sends to it without senderIsBot #RF-16', async () => {
    const w = await startWorld();
    const c = await w.connect();
    await c.input('s:lead', 'hello from owner');
    const lane = (w.gw as unknown as { lanes: Map<string, { observe: (input: unknown) => Promise<unknown> }> }).lanes.get('s:lead');
    expect(lane).toBeDefined();
    await lane!.observe({
      inputId: 'in_mailbox_agent',
      origin: {
        kind: 'agent',
        principal: { id: 'mailbox:p_peer1', labels: ['agent'] },
        evidence: 'platform_signed',
        via: 'mailbox:me:g1',
        adapter: 'mailbox',
      },
      content: [{ type: 'text', text: 'agent notice from mailbox' }],
      replyRoute: { channel: 'local', account: 'local', conversationId: 's:lead' },
      channelContext: { conversationId: 'g1', senderId: 'p_peer1' },
    });
    const res = await c.tell({ target: 's:lead', line: 'still reachable after mailbox agent input' });
    expect(['delivered', 'queued']).toContain(res.delivery);
  });

  it('allows tell, ask, auto-wake listeners, timers, agents listing, and session.read on shared sessions when policy.reach.allowShared is true #RF-16', async () => {
    const w = await startWorld({ allowSharedReach: true });
    const c = await w.connect();
    await c.input('chat:group:team', 'hello group');
    await c.input('s:peer', 'hello peer');

    const tellRes = await c.tell({ target: 'chat:group:team', line: 'group update' });
    expect(['delivered', 'queued']).toContain(tellRes.delivery);

    const askRes = await c.ask({ target: 'chat:group:team', line: 'group question?', waiter: { person: 'me', route: 'none' } });
    expect(['delivered', 'queued']).toContain(askRes.delivery);

    const listener = await c.listenAdd({ target: 'chat:group:team', channel: { via: 'input' } });
    expect(listener.id).toBeTruthy();

    const timer = await c.listenTimerAdd({ target: 'chat:group:team', delayMs: 60_000, note: 'follow up' });
    expect(timer.id).toBeTruthy();

    // Agent RPCs from a shared session are not isolated, can list peers, tell/ask, and read peer sessions.
    const { token: groupToken } = w.gw.sessionTokens.mint({
      hostId: 'h_abcdefgh23456723',
      sessionKey: 'chat:group:team',
      agent: 'main',
      machineId: null,
      bid: 'b_group',
    });
    const { token: peerToken } = w.gw.sessionTokens.mint({
      hostId: 'h_abcdefgh23456723',
      sessionKey: 's:peer',
      agent: 'main',
      machineId: null,
      bid: 'b_peer',
    });
    const groupClient = await LocalClient.connect(w.socketPath, { token: groupToken });
    cleanups.push(() => groupClient.close());
    const peerClient = await LocalClient.connect(w.socketPath, { token: peerToken });
    cleanups.push(() => peerClient.close());

    const whoami = await groupClient.whoami();
    expect(whoami.isolated).toBe(false);

    const listed = await peerClient.agentsList();
    const groupRow = listed.agents.find((a) => a.session === 'chat:group:team');
    expect(groupRow?.can).toContain('tell');

    const groupTell = await groupClient.tell({ target: 's:peer', line: 'from shared group to peer' });
    expect(['delivered', 'queued']).toContain(groupTell.delivery);

    const readShared = await peerClient.sessionRead({ target: { session: 'chat:group:team' } });
    expect(readShared.mode).toBe('brief');

    const readFromShared = await groupClient.sessionRead({ target: { session: 's:peer' } });
    expect(readFromShared.mode).toBe('brief');
  });

  it('supports --for session listeners, deduplicates session.ask retries, and marks listeners dead on session_ended #RF-16', async () => {
    const w = await startWorld();
    const c = await w.connect();
    await c.input('s:parent', 'start');
    await c.input('s:child', 'work');

    const listener = await c.listenAdd({
      target: 's:parent',
      channel: { via: 'queue' },
      kinds: ['session'],
      children: ['s:child'],
    });
    expect(listener.waitIds).toHaveLength(1);

    // Emit a failed turn on s:child -> s:parent receives a `session` listen item!
    w.gw.hub.append('s:child', {
      ts: Date.now(),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      turnId: 't_fail',
      body: { t: 'turn.completed', turnId: 't_fail', status: 'failed', error: { code: 'err', message: 'compile error' } },
    });
    w.gw.waits.dispatcher.pumpChild('s:child');

    const next = await c.listenNext({ target: 's:parent', once: true });
    expect(next.items).toHaveLength(1);
    expect(next.items[0]).toMatchObject({ kind: 'session', child: 's:child', event: 'failed' });

    // `session.ask` clientId retry must NOT leak a second wait!
    const beforeWaits = w.gw.waits.dispatcher.list().length;
    const ask1 = await c.ask({ target: 's:child', line: 'status?', from: 's:parent', clientId: 'dup-ask-1', waiter: { person: 'me', route: 'none' } });
    const ask2 = await c.ask({ target: 's:child', line: 'status?', from: 's:parent', clientId: 'dup-ask-1', waiter: { person: 'me', route: 'none' } });
    expect(ask1.itemId).toBe(ask2.itemId);
    expect(w.gw.waits.dispatcher.list().length).toBe(beforeWaits + 1);

    // When `s:parent` ends (`session_ended`), its active listener is marked `dead` and its backing wait is stopped!
    w.gw.hub.append('s:parent', {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'session_ended', message: 'closed' },
    });
    const endedListener = w.gw.listen.manager.getListener(listener.id);
    expect(endedListener?.state).toBe('dead');
    const wait = w.gw.waits.dispatcher.registry.get(listener.waitIds![0]!);
    expect(wait?.state).toBe('stopped');
  });

  it('persists durable follow-up timers across daemon restart: hosted target auto-wakes without a listener, while an observed target with no open lane keeps item pullable via listenNext #RF-16 #RF-17 #WN-3', async () => {
    const dir = tmpDir();
    let clock = 500_000;
    const targetInfo = (target: string) =>
      target === 'observe:later'
        ? { observed: true, pane: { mux: 'herdr', server: 'default', id: 'p-later' }, machine: 'local', harnessKind: 'claude-code' }
        : { observed: false, harnessKind: 'claude-code' };
    const w1 = await startWorld({ dir, reachListen: { now: () => clock, targetInfo } });
    const c1 = await w1.connect();
    await c1.input('s:later', 'init');
    // Seed session log so `observe:later` is a known observed target whose lane is not open (not projected).
    w1.gw.hub.append('observe:later', {
      ts: clock,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'other', message: 'adopted pane' },
    });
    const hostedTimer = await c1.listenTimerAdd({ target: 's:later', delayMs: 60_000, note: 'follow up on deploy' });
    const obsTimer = await c1.listenTimerAdd({ target: 'observe:later', delayMs: 60_000, note: 'observed follow up' });
    expect(hostedTimer).toMatchObject({ target: 's:later', state: 'armed', fireAt: 560_000 });
    expect(obsTimer).toMatchObject({ target: 'observe:later', state: 'armed', fireAt: 560_000 });
    c1.close();
    await w1.gw.stop();

    // Restart daemon after fireAt:
    // (a) Hosted `s:later` auto-wakes directly without any active listener!
    // (b) Observed `observe:later` with no open lane keeps timer item pending for pull via `listenNext`!
    clock = 600_000;
    const w2 = await startWorld({ dir, reachListen: { now: () => clock, targetInfo } });
    await w2.gw.listen.idle();
    const wakeEv = w2.gw.hub.log.read('s:later', 0).find((e) => e.body.t === 'input.admitted' && e.body.inputId === `wake:timer:${hostedTimer.id}`);
    expect(wakeEv?.body).toMatchObject({
      t: 'input.admitted',
      inputId: `wake:timer:${hostedTimer.id}`,
      input: {
        source: { kind: 'timer' },
        content: [{ type: 'text', text: expect.stringContaining(`[timer ${hostedTimer.id}] follow up on deploy`) }],
      },
    });
    expect(w2.gw.listen.manager.getTimer(hostedTimer.id)).toMatchObject({ state: 'fired', deliveredAt: expect.any(Number) });

    const c2 = await w2.connect();
    const timerDestination = async (id: string) => (await c2.itemsList({ kind: 'timer', since: 0 })).items.find((r) => r.id === 'lt:' + id)?.destinations[0];
    expect(await timerDestination(hostedTimer.id)).toMatchObject({ outcome: 'delivered', mode: 'wake' });
    expect(await timerDestination(obsTimer.id)).toMatchObject({ outcome: 'queued' });
    expect(await timerDestination(obsTimer.id)).not.toHaveProperty('mode');
    const pulled = await c2.listenNext({ target: 'observe:later', once: true });
    expect(pulled.items).toHaveLength(1);
    expect(pulled.items[0]).toMatchObject({ kind: 'timer', timerId: obsTimer.id, summary: 'observed follow up' });
    expect(await timerDestination(obsTimer.id)).toMatchObject({ outcome: 'delivered', mode: 'pull' });
  });

  it('types into an observed pane without consent, does not burn linePerHour on deferral, retries on idle, logs observe.typed; the compatibility echo consent still verifies, writes a wait-free owner feed row, and its revoke stops pane listeners #RF-17 #WN-9', async () => {
    const dir = tmpDir();
    const screenContents = new Map<string, string>();
    const typedLines: { target: string; line: string }[] = [];
    let paneBusy = false;
    let currentPaneId = 'p1';
    let echoChecks = 0;

    const makeWorld = () =>
      startWorld({
        dir,
        reachListen: {
          targetInfo: (target) =>
            target === 'observe:p1'
              ? { observed: true, pane: { mux: 'herdr', server: 'default', id: currentPaneId }, machine: 'local', harnessKind: 'claude-code' }
              : { observed: false, harnessKind: 'claude-code' },
          checkPaneEcho: async (target, code) => {
            echoChecks++;
            return (screenContents.get(target) ?? '').includes(code);
          },
          deliverPaneLine: async (target, line) => {
            if (paneBusy) return 'deferred';
            typedLines.push({ target, line });
            return 'delivered';
          },
        },
      });

    const w = await makeWorld();
    const c = await w.connect();
    // Seed session log so `observe:p1` is a known target.
    w.gw.hub.append('observe:p1', {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'other', message: 'adopted pane' },
    });

    // Verifying with no pending challenge must NOT call checkPaneEcho!
    await expect(c.listenConsent({ target: 'observe:p1', op: 'verify', code: 'aio-consent-aaaaaaaaaaaa' })).rejects.toMatchObject({ code: 'consent_invalid' });
    expect(echoChecks).toBe(0);

    // Tells queue cleanly with no listener, when it holds them (RF-24), so `aio listen --once --json` can pull them.
    await c.listenHold({ target: 'observe:p1', hold: true });
    const q = await c.tell({ target: 'observe:p1', line: 'queued before a listener', from: 's:coord' });
    expect(q).toMatchObject({ delivery: 'queued' });
    const pulled = await c.listenNext({ target: 'observe:p1', once: true });
    expect(pulled.items.map((i) => i.summary)).toEqual(['queued before a listener']);

    // Request echo challenge (kept for compatibility; it gates nothing since decision 85).
    const req = await c.listenConsent({ target: 'observe:p1', op: 'request' });
    expect(req.state).toBe('pending');
    expect(req.code).toMatch(/^aio-consent-/);

    // Verify before code appears on pane screen -> refused `consent_not_echoed`.
    await expect(c.listenConsent({ target: 'observe:p1', op: 'verify', code: req.code! })).rejects.toMatchObject({ code: 'consent_not_echoed' });
    expect(echoChecks).toBe(1);

    // Echo code inside pane -> verify succeeds (`evidence: 'echo'`) and writes a wait-free owner feed row (WN-9).
    screenContents.set('observe:p1', `$ echo ${req.code}\n${req.code}\n`);
    const granted = await c.listenConsent({ target: 'observe:p1', op: 'verify', code: req.code! });
    expect(granted).toMatchObject({ state: 'granted', evidence: 'echo' });

    const feed = await c.noticesRead();
    expect(feed.notices.some((n) => n.wait === null && n.source === 'notice' && n.block.event === 'notice' && n.block.code === 'listen.consent.granted')).toBe(true);

    // Now `line` listener attaches and types a framed <=200-char line (no body) and records `observe.typed`.
    const lineListener = await c.listenAdd({ target: 'observe:p1', channel: { via: 'line' }, kinds: ['tell'] });
    const t1 = await c.tell({ target: 'observe:p1', line: 'ci passed', body: 'SECRET_BODY_MUST_NOT_BE_TYPED', from: 's:ci' });
    expect(t1).toMatchObject({ delivery: 'delivered', channel: 'line', listenerId: lineListener.id });
    expect(typedLines).toHaveLength(1);
    expect(typedLines[0]!.line.length).toBeLessThanOrEqual(200);
    expect(typedLines[0]!.line).toContain('ci passed');
    expect(typedLines[0]!.line).not.toContain('SECRET_BODY_MUST_NOT_BE_TYPED');

    const typedEvents = w.gw.hub.log.read('observe:p1', 0).filter((e) => e.body.t === 'observe.typed');
    expect(typedEvents).toHaveLength(1);
    expect(typedEvents[0]!.body).toMatchObject({ t: 'observe.typed', reason: 'listen.line', chars: typedLines[0]!.line.length, pane: { mux: 'herdr', server: 'default', id: 'p1' } });

    // OV-4 busy deferral: when pane is busy, nothing is typed, linePerHour is NOT burned, and going idle retries delivery!
    paneBusy = true;
    const t2 = await c.tell({ target: 'observe:p1', line: 'while busy', from: 's:ci' });
    expect(t2).toMatchObject({ delivery: 'queued', queued: 1 });
    expect(typedLines).toHaveLength(1);
    paneBusy = false;
    // Session emits `session.state idle` -> deferred item auto-delivers!
    w.gw.hub.append('observe:p1', {
      ts: Date.now(),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: { t: 'session.state', state: 'idle' },
    });
    await w.gw.listen.idle();
    expect(typedLines).toHaveLength(2);
    expect(typedLines[1]!.line).toContain('while busy');

    // The terminal moved to another pane: typed into the pane it is in now, no new consent.
    currentPaneId = 'p2-moved';
    const tMoved = await c.tell({ target: 'observe:p1', line: 'pane moved', from: 's:ci' });
    expect(tMoved).toMatchObject({ delivery: 'delivered' });
    expect(typedLines).toHaveLength(3);
    currentPaneId = 'p1';

    // Revoking the compatibility consent stops the pane listeners; adding one again needs no consent.
    const revoked = await c.listenConsent({ target: 'observe:p1', op: 'revoke' });
    expect(revoked.state).toBe('revoked');
    const t3 = await c.tell({ target: 'observe:p1', line: 'after revoke', from: 's:ci' });
    expect(t3).toMatchObject({ delivery: 'queued' });
    expect(typedLines).toHaveLength(3);
    await expect(c.listenAdd({ target: 'observe:p1', channel: { via: 'line' } })).resolves.toMatchObject({ channel: { via: 'line' } });
  });

  it("types another owner session's tell into an idle hand-opened terminal with no consent, as one framed line within the line quota, and the owner's observe rule items too (decision 85) #RF-17 #OV-4", async () => {
    const typedLines: { target: string; line: string }[] = [];
    let paneBusy = false;
    const pane = { mux: 'herdr' as const, server: 'default', id: 'p-hand' };
    const w = await startWorld({
      reachListen: {
        targetInfo: (target) =>
          target === 'observe:hand'
            ? { observed: true, projected: true, pane, machine: 'local', harnessKind: 'claude-code' }
            : { observed: false, harnessKind: 'claude-code' },
        deliverPaneLine: async (target, line, _items, markDelivered) => {
          if (paneBusy) return 'deferred';
          typedLines.push({ target, line });
          markDelivered?.();
          return 'delivered';
        },
      },
    });
    const c = await w.connect();
    w.gw.hub.append('observe:hand', {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'other', message: 'terminal followed' },
    });

    // The owner adds the typing listeners on the hand-opened terminal: no echo consent is asked of it.
    const own = await w.gw.listen.add(sessionAgentOrigin('observe:hand'), { target: 'observe:hand', channel: { via: 'line' }, kinds: ['ask'] });
    expect(own).toMatchObject({ ok: true });
    const byOwner = await c.listenAdd({ target: 'observe:hand', channel: { via: 'input' }, kinds: ['tell'] });
    expect(byOwner).toMatchObject({ channel: { via: 'input' } });
    await expect(c.listenAdd({ target: 'observe:hand', channel: { via: 'line' }, kinds: ['session'] })).resolves.toMatchObject({ channel: { via: 'line' } });
    expect(w.gw.listen.manager.getConsent('observe:hand').state).toBe('none');

    // Another of the owner's sessions tells it: typed in as one framed line, no body.
    const t1 = await w.gw.listen.tell(sessionAgentOrigin('s:coord'), { target: 'observe:hand', line: 'ci passed', body: 'BODY_NOT_TYPED' });
    expect(t1).toMatchObject({ ok: true, value: { delivery: 'delivered' } });
    expect(typedLines).toHaveLength(1);
    expect(typedLines[0]!.line.length).toBeLessThanOrEqual(200);
    expect(typedLines[0]!.line).toContain('ci passed');
    expect(typedLines[0]!.line).toContain('s:coord');
    expect(typedLines[0]!.line).not.toContain('BODY_NOT_TYPED');
    expect(w.gw.hub.log.read('observe:hand', 0).filter((e) => e.body.t === 'observe.typed')).toHaveLength(1);

    // While the terminal is busy nothing is typed; going idle types it.
    paneBusy = true;
    const t2 = await w.gw.listen.tell(sessionAgentOrigin('s:coord'), { target: 'observe:hand', line: 'while busy' });
    expect(t2).toMatchObject({ ok: true, value: { delivery: 'queued' } });
    expect(typedLines).toHaveLength(1);
    paneBusy = false;
    w.gw.hub.append('observe:hand', {
      ts: Date.now(),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: { t: 'session.state', state: 'idle' },
    });
    await w.gw.listen.idle();
    expect(typedLines).toHaveLength(2);
    expect(typedLines[1]!.line).toContain('while busy');

    // An owner's rule item with observe standing is typed in directly, with no listener for its kind.
    const observeItem = w.gw.listen.enqueueRuleItem({
      target: 'observe:hand',
      expect: 'none',
      from: 'rule:watch',
      summary: 'build failed on main',
      clientId: 'rule:watch:0',
      meta: { ruleId: 'watch', stepIndex: 0, inputId: 'rule-in-observe', standing: 'observe' },
    });
    expect(observeItem).toMatchObject({ ok: true });
    await w.gw.listen.idle();
    expect(typedLines).toHaveLength(3);
    expect(typedLines[2]!.line).toContain('build failed on main');

    // One granting answer standing needs its whole prompt: it waits for pull.
    const answerItem = w.gw.listen.enqueueRuleItem({
      target: 'observe:hand',
      expect: 'reply',
      from: 'rule:review',
      summary: 'approve the deploy?',
      requestId: 'req-answer-1',
      clientId: 'rule:review:0',
      meta: { ruleId: 'review', stepIndex: 0, inputId: 'rule-in-answer', standing: 'answer' },
    });
    expect(answerItem).toMatchObject({ ok: true });
    await w.gw.listen.idle();
    expect(typedLines).toHaveLength(3);
    // The pull returns what was typed and not read yet (a line carries no body), then the pending item.
    const pulled = await c.listenNext({ target: 'observe:hand', once: true });
    expect(pulled.items.map((i) => i.summary)).toEqual(['ci passed', 'while busy', 'build failed on main', 'approve the deploy?']);

    // The line quota still holds (linePerHour: 4): the fifth line waits.
    await w.gw.listen.tell(sessionAgentOrigin('s:coord'), { target: 'observe:hand', line: 'fourth' });
    const t5 = await w.gw.listen.tell(sessionAgentOrigin('s:coord'), { target: 'observe:hand', line: 'fifth' });
    expect(t5).toMatchObject({ ok: true, value: { delivery: 'queued' } });
    expect(typedLines).toHaveLength(4);
  });

  it('a pane pointer needs a read before an explicit answer, which goes to the named waiter even when from differs #RF-16 #RF-17', async () => {
    const target = 'observe:example';
    const typed: string[] = [];
    const w = await startWorld({ reachListen: {
      targetInfo: (key) => key === target
        ? { observed: true, projected: true, pane: { mux: 'herdr', server: 'default', id: 'pane-example' }, machine: 'local' }
        : { observed: false },
      deliverPaneLine: async (_target, line, _items, mark) => {
        typed.push(line);
        mark?.();
        return 'delivered';
      },
    } });
    const owner = await w.connect();
    for (const sessionKey of ['s:sender', 's:receiver']) {
      await owner.createSession({ sessionKey });
      await owner.listenHold({ target: sessionKey, hold: true });
    }
    await owner.listenAdd({ target, channel: { via: 'line' }, kinds: ['ask'] });
    const ask = await owner.ask({ target, line: 'Ready?', from: 's:sender', waiter: { session: 's:receiver' } });
    expect(typed).toEqual([expect.stringContaining(`aio listen --once --item ${ask.itemId}`)]);
    const replyTo = `reply:${ask.itemId}`;
    expect(await w.gw.listen.tell(sessionAgentOrigin(target), { target: replyTo, line: 'early' })).toMatchObject({ ok: false });
    const read = await runCli(['listen', '--socket', w.socketPath, '--once', '--target', target, '--item', ask.itemId!]);
    expect(read.code).toBe(0);
    expect(read.out).toContain(ask.requestId);
    expect(read.out).toContain(`aio tell ${replyTo} "<answer>"`);
    const answer = await runCli(['tell', '--socket', w.socketPath, replyTo, 'ready']);
    expect(answer.code).toBe(0);
    expect((await owner.listenNext({ target: 's:sender', once: true })).items).toEqual([]);
    expect((await owner.listenNext({ target: 's:receiver', once: true })).items).toMatchObject([
      { requestId: ask.requestId, kind: 'session', child: target, summary: expect.stringContaining('ready') },
    ]);
  });

  it('a tell typed into a hand-opened terminal names the command that returns its body, and that command does (by id, or every typed item not yet read) #RF-17', async () => {
    const typedLines: string[] = [];
    const pane = { mux: 'herdr' as const, server: 'default', id: 'p-hand' };
    const w = await startWorld({
      reachListen: {
        targetInfo: (target) =>
          target === 'observe:hand'
            ? { observed: true, projected: true, pane, machine: 'local', harnessKind: 'claude-code' }
            : { observed: false, harnessKind: 'claude-code' },
        deliverPaneLine: async (_target, line, _items, markDelivered) => {
          typedLines.push(line);
          markDelivered?.();
          return 'delivered';
        },
      },
    });
    const c = await w.connect();
    await c.listenAdd({ target: 'observe:hand', channel: { via: 'input' }, kinds: ['tell'] });
    const self = sessionAgentOrigin('observe:hand');
    const commandIn = (line: string) => /— run (aio listen --once(?: --item (\S+))?)$/.exec(line);

    const t1 = await w.gw.listen.tell(sessionAgentOrigin('s:coord'), { target: 'observe:hand', line: 'review the plan', body: 'Step one: read docs/plan.md\nStep two: answer with a verdict' });
    expect(t1).toMatchObject({ ok: true, value: { delivery: 'delivered' } });
    const id = (t1 as { value: { itemId: string } }).value.itemId;
    expect(typedLines).toHaveLength(1);
    expect(typedLines[0]).not.toContain('Step one');
    const cmd = commandIn(typedLines[0]!);
    expect(cmd?.[2]).toBe(id);

    // The command the line names, run as the agent in that terminal, returns the body.
    const byId = await w.gw.listen.next(self, { target: 'observe:hand', once: true, item: id });
    expect(byId).toMatchObject({ ok: true, value: { items: [{ id, summary: 'review the plan', body: 'Step one: read docs/plan.md\nStep two: answer with a verdict' }] } });
    // Read again by id: still there; the plain pull has nothing left, it was read.
    expect(await w.gw.listen.next(self, { target: 'observe:hand', once: true, item: id })).toMatchObject({ ok: true, value: { items: [{ id }] } });
    expect(await w.gw.listen.next(self, { target: 'observe:hand', once: true })).toMatchObject({ ok: true, value: { items: [] } });
    // Not an item of this session: refused, not empty.
    expect(await w.gw.listen.next(self, { target: 'observe:hand', once: true, item: 'li_nosuchitem' })).toMatchObject({ ok: false, code: 'not_found' });

    // Not read yet: `aio listen --once` with no id returns it, body and all, once; the CLI prints the body.
    const t2 = await w.gw.listen.tell(sessionAgentOrigin('s:coord'), { target: 'observe:hand', line: 'second', body: 'BODY TWO' });
    const id2 = (t2 as { value: { itemId: string } }).value.itemId;
    expect(commandIn(typedLines[1]!)?.[2]).toBe(id2);
    const plain = await runCli(['listen', '--socket', w.socketPath, '--once', '--target', 'observe:hand']);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain(`${id2}\ttell\ts:coord\tsecond`);
    expect(plain.out).toContain('  | BODY TWO');
    const again = await runCli(['listen', '--socket', w.socketPath, '--once', '--target', 'observe:hand', '--json']);
    expect(JSON.parse(again.out).items).toEqual([]);
    const byCliId = await runCli(['listen', '--socket', w.socketPath, '--once', '--item', id2, '--target', 'observe:hand', '--json']);
    expect(JSON.parse(byCliId.out).items).toMatchObject([{ id: id2, body: 'BODY TWO' }]);
  });
});

it('inspects a single original by ledger id without draining its recipient or including bodies in a page', async () => {
  const w = await startWorld();
  const c = await w.connect();
  const target = 's:recipient';
  await c.input(target, 'hello');
  await c.listenHold({ target, hold: true });
  const text = 'phase one\nphase two';
  const first = await c.tell({ target, line: 'status', body: text, from: 's:writer' });
  const other = await c.tell({ target, line: 'another', body: 'unrelated body\nBearer synthetic-test-value' });
  const originalId = `li:${first.itemId}`;
  const page = await c.itemsList({ kind: 'tell', sessionKey: target });
  expect(page.items.find(i => i.id === originalId)).toMatchObject({ hasBody: true });
  expect(page.items.every(i => !('body' in i))).toBe(true);
  const r = await c.itemsList({ originalId });
  expect(r).toMatchObject({ items: [{ id: originalId, body: text, summary: 'status' }], hasMore: false });
  expect(JSON.stringify(r)).not.toContain('unrelated body');
  expect((await c.itemsList({ originalId: `li:${other.itemId}` })).items[0]?.body).toBe('unrelated body\nBearer [redacted]');
  expect(await c.itemsList({ originalId, kind: 'ask' })).toEqual({ items: [], hasMore: false, accounts: [], places: [] });
  expect(await c.itemsList({ originalId: 'li:absent' })).toEqual({ items: [], hasMore: false, accounts: [], places: [] });
  await expect(c.itemsList({ originalId: 'req:other' })).rejects.toMatchObject({ code: 'bad_request' });
  expect(w.gw.ioItems.listOfSession('s:third', { originalId })).toEqual({ ok: true, value: { items: [], hasMore: false } });
  expect(w.gw.ioItems.listOfSession(target, { originalId })).toMatchObject({ ok: true, value: { items: [{ body: text }] } });
  expect(w.gw.ioItems.list(sessionAgentOrigin('s:third'), { originalId })).toMatchObject({ ok: false });
  const cliResult = await runCli(['items', '--socket', w.socketPath, '--original', originalId, '--json']);
  expect(cliResult.code, cliResult.err).toBe(0);
  expect(JSON.parse(cliResult.out)).toMatchObject({ items: [{ id: originalId, body: text }] });
  expect(w.gw.listen.manager.pendingCount(target)).toBe(2);
  expect((await c.listenNext({ target, once: true, kinds: ['tell'] })).items.map(i => i.id)).toEqual([first.itemId, other.itemId]);
  expect((await c.itemsList({ originalId })).items[0]?.body).toBe(text);
  expect(w.gw.listen.manager.pendingCount(target)).toBe(0);
});

it('streams committed metadata once per id on send, transfer and collection without leaking a body', async () => {
  const w = await startWorld();
  const c = await w.connect();
  const target = 's:recipient';
  const next = 's:next-recipient';
  await c.input(target, 'hello');
  await c.input(next, 'hello');
  await c.listenHold({ target, hold: true });
  await c.listenHold({ target: next, hold: true });
  const changes: unknown[] = [];
  const other: unknown[] = [];
  const off = w.gw.ioItems.onChange(w.gw.localOrigin(''), (event) => {
    if (event.kind === 'tell') changes.push(event);
  });
  const stopOther = w.gw.ioItems.onChange(sessionAgentOrigin('s:other'), (event) => other.push(event));
  const sent = await c.tell({ target, line: 'status', from: 's:worker', body: 'full text', clientId: 'progress-1' });
  const id = `li:${sent.itemId}`;
  await c.tell({ target, line: 'status', from: 's:worker', body: 'full text', clientId: 'progress-1' });
  expect(changes).toMatchObject([{ id, sessionKey: target, hasBody: true, destinations: [{ outcome: 'queued' }] }]);
  w.gw.listen.manager.retarget(target, next, { kick: false });
  await Promise.resolve();
  expect(changes.at(-1)).toMatchObject({ id, sessionKey: next });
  await c.listenNext({ target: next, once: true, kinds: ['tell'] });
  expect(changes.at(-1)).toMatchObject({ id, sessionKey: next, destinations: [{ outcome: 'delivered' }] });
  expect(changes).toHaveLength(3);
  expect(JSON.stringify(changes)).not.toContain('full text');
  expect(other).toEqual([]);
  off();
  stopOther();
  await c.tell({ target, line: 'after unsubscribe' });
  expect(changes).toHaveLength(3);
});
