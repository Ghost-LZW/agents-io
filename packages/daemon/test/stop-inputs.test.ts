import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BodyOf, SessionEvent } from '@agents-io/protocol';
import { SqliteSessionLog, rejectionNotice } from '@agents-io/session';
import { CodexHarness } from '@agents-io/harness-codex';
import { FakeChannel, FakeHarness, fakeEnvelope } from '@agents-io/testkit';
import { FakeAppServer } from '../../../harness/codex/test/fake-app-server.js';
import { Gateway, InstanceHarness, resolveConfig } from '../src/defaults.js';
import { cleanups, daemon, tmp, until } from './helpers.js';

const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const of = (evs: SessionEvent[], t: string) => evs.map((e) => e.body).filter((b) => b.t === t);
const latestText = (s: { msg: { text: string }; edits: { text: string }[] }) => (s.edits.at(-1) ?? s.msg).text;

/** The session log a stopped daemon left in `dir`. */
const readLog = (dir: string) => new SqliteSessionLog({ path: join(dir, 'log.sqlite') });

describe('inputs left when the daemon stops or crashes (INVARIANTS IN-1, RS-6, WN-3)', () => {
  it('stop with queued inputs: interactive queues survive graceful stop without lane_closed rejection and run once on restart #IN-1 #RS-6', async () => {
    const dir = tmp();
    // The turn runs until the daemon stops it.
    const w = await daemon({ dir, script: (t) => new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    await w.chat.inject({ sender: alice, text: 'long job' });
    await until(() => w.chat.sent.length === 1);
    await w.chat.inject({ sender: alice, text: 'then this' });
    const key = await until(() => w.gw.hub.log.sessions().find((k) => w.gw.hub.snapshot(k).queued.length === 1));
    const queuedId = w.gw.hub.snapshot(key).queued[0]!;
    await w.stop();

    // No lane_closed rejection notice sent to chat; queued input remains durable in log for the next host.
    expect(w.chat.sent.some((s) => s.msg.text === rejectionNotice('lane_closed: gateway stopping'))).toBe(false);
    const log = readLog(dir);
    expect(
      (of(log.read(key, 0), 'input.rejected') as BodyOf<'input.rejected'>[]).some((r) => r.inputIds.includes(queuedId)),
    ).toBe(false);
    expect(log.snapshot(key).queued).toEqual([queuedId]);
    log.close();

    // Restart on the same dataDir: the preserved queued input runs once automatically without any new message.
    const ran: string[] = [];
    const w2 = await daemon({
      dir,
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
        ran.push(text);
        t.emit({ t: 'text.snapshot', text: `ran: ${text}`, final: true }, { audience: 'answer' });
      },
    });
    await until(() => w2.gw.hub.snapshot(key).queued.length === 0 && ran.length === 1);
    await until(() => w2.chat.sent.some((s) => latestText(s).includes('ran: then this')));
    expect(ran).toEqual(['then this']);
    expect(
      (of(w2.gw.hub.log.read(key, 0), 'input.rejected') as BodyOf<'input.rejected'>[]).some((r) => r.inputIds.includes(queuedId)),
    ).toBe(false);
    expect(
      (of(w2.gw.hub.log.read(key, 0), 'input.consumed') as BodyOf<'input.consumed'>[]).flatMap((c) => c.inputIds).filter((id) => id === queuedId),
    ).toEqual([queuedId]);
  });

  it('a permanent close rejects queued inputs (lane_closed) and notifies the sender even when the channel cannot send once aborted #IN-1 #RS-6', async () => {
    const w = await daemon({ script: (t) => new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    // Like a bridge: once the channel's start() is aborted, sending fails.
    const send = w.chat.send.bind(w.chat);
    let aborted = false;
    w.chat.send = async (...a) => {
      if (aborted) throw Object.assign(new Error('peer closed'), { code: 'unavailable' });
      return send(...a);
    };
    await w.chat.inject({ sender: alice, text: 'long job' });
    await until(() => w.chat.sent.length === 1);
    await w.chat.inject({ sender: alice, text: 'then this' });
    const key = await until(() => w.gw.hub.log.sessions().find((k) => w.gw.hub.snapshot(k).queued.length === 1));
    const ctrl = (w.gw as unknown as { channels: { adapter: unknown; ac: AbortController }[] }).channels.find((c) => c.adapter === w.chat)!.ac;
    ctrl.signal.addEventListener('abort', () => (aborted = true));
    // Permanent lane close (e.g. reset / permanent close, preserveQueue omitted) rejects queued inputs with lane_closed and sends the notice.
    const lane = (w.gw as unknown as { lanes: Map<string, { close(r: string): Promise<void> }> }).lanes.get(key)!;
    await (w.gw as unknown as { closeLane(k: string, l: unknown, r: string): Promise<void> }).closeLane(key, lane, 'reset');
    await until(() => w.chat.sent.some((s) => s.msg.text === rejectionNotice('lane_closed: reset')));
    expect(w.gw.hub.snapshot(key).queued).toEqual([]);
    await w.stop();
  });

  it('a channel message arriving while the daemon stops is answered accepted:false, not permanent, so the channel does not confirm it #IN-7', async () => {
    const w = await daemon({ script: (t) => new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    await w.chat.inject({ sender: alice, text: 'long job' });
    await until(() => w.chat.sent.length === 1);
    // The channel's emit as the gateway gave it (the fake forgets it once closed).
    const ctx = (w.chat as unknown as { ctx: { emit: (e: unknown) => Promise<unknown> } }).ctx;
    const stopping = w.stop();
    await until(() => (w.gw as unknown as { refusingInbound: boolean }).refusingInbound);
    expect(await ctx.emit(fakeEnvelope({ channel: 'fake', id: 'late', sender: alice, text: 'late' }))).toEqual({ accepted: false, error: 'gateway stopping' });
    await stopping;
  });

  it('a channel message arriving while the daemon starts up is answered accepted:false (gateway starting), not permanent, so the channel does not confirm it #IN-7', async () => {
    const dir = tmp();
    const raw = { dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir };
    const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
    let duringStartResult: unknown;
    const chat = new FakeChannel('fake');
    const origStart = chat.start.bind(chat);
    chat.start = async (ctx) => {
      // Emit immediately as soon as startChannels initializes the channel, before recovery completes.
      duringStartResult = await ctx.emit(fakeEnvelope({ channel: 'fake', id: 'early', sender: alice, text: 'too early' }));
      return origStart(ctx);
    };
    const gw = await Gateway.start({ config, harness: new FakeHarness(), channels: [{ adapter: chat }], logger: () => {} });
    cleanups.push(() => gw.stop());
    expect(duringStartResult).toEqual({ accepted: false, error: 'gateway starting' });
    // After startup completes, inbound is accepted normally.
    const afterStart = await chat.inject({ id: 'early', sender: alice, text: 'too early' });
    expect(afterStart.accepted).toBe(true);
  });

  it('crash leftovers: legacy payload-less input.admitted records are rejected (host_restarted) at startup, while full records survive and run once #IN-1 #RS-6', async () => {
    const dir = tmp();
    // Legacy pre-upgrade admissions without `input` payload cannot be replayed -> rejected host_restarted.
    const log = readLog(dir);
    const ev = { ts: 1, level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const };
    log.append('fake:default:c9', { ...ev, body: { t: 'input.admitted', inputId: 'lost1', disposition: 'new_turn' } });
    log.append('fake:default:c9', { ...ev, body: { t: 'input.admitted', inputId: 'lost2', disposition: 'queued' } });
    // Full InputRecord left queued on crash -> survives and runs once on restart.
    log.append('fake:default:c10', {
      ...ev,
      body: {
        t: 'input.admitted',
        inputId: 'surv1',
        disposition: 'queued',
        principalId: 'fake:alice',
        input: {
          inputId: 'surv1',
          origin: { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake:default:c10', adapter: 'fake' },
          content: [{ type: 'text', text: 'survived crash' }],
          replyRoute: { channel: 'fake', account: 'default', conversationId: 'c10' },
          channelContext: {},
        },
      },
    });
    log.close();

    const ran: string[] = [];
    const w = await daemon({
      dir,
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
        ran.push(text);
        t.emit({ t: 'text.snapshot', text: `ok: ${text}`, final: true }, { audience: 'answer' });
      },
    });
    expect(w.gw.hub.snapshot('fake:default:c9').queued).toEqual([]);
    expect(of(w.gw.hub.log.read('fake:default:c9', 0), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: ['lost1', 'lost2'], reason: 'host_restarted' }]);
    const c = await w.client();
    expect((await c.sessions()).find((s) => s.sessionKey === 'fake:default:c9')).toMatchObject({ queued: 0 });
    // Full record ran once on c10 and sent its reply there; nothing sent to c9.
    await until(() => ran.length === 1 && w.gw.hub.snapshot('fake:default:c10').queued.length === 0);
    expect(ran).toEqual(['survived crash']);
    expect(w.chat.sent.filter((s) => s.route.conversationId === 'c9')).toEqual([]);
    await until(() => w.chat.sent.some((s) => s.route.conversationId === 'c10' && latestText(s).includes('ok: survived crash')));
  });

  it('Claude Code mid-turn at stop: the turn is interrupted, the queued input survives stop and runs automatically after restart resuming the same native session #RS-3 #IN-1 #RS-6', async () => {
    const dir = tmp();
    // Kind claude-code (not Codex): the gateway closes the lane at stop instead of detaching it.
    const raw = { harnesses: { claude: { use: 'claude-code' } }, defaultHarness: 'claude' };
    const w = await daemon({
      dir,
      raw,
      script: (t) => {
        t.emit({ t: 'session.bound', nativeId: 'native-1' });
        return new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    });
    await w.chat.inject({ sender: alice, text: 'long job' });
    await until(() => w.chat.sent.length === 1);
    await w.chat.inject({ sender: alice, text: 'then this' });
    const key = await until(() => w.gw.hub.log.sessions().find((k) => w.gw.hub.snapshot(k).queued.length === 1));
    const queued = w.gw.hub.snapshot(key).queued[0]!;
    // Like the real adapter (harness/claude-code session.ts close): interrupt the running turn and wait for it to end, then end the stream.
    const s = w.harness.sessions[0]!;
    const close = s.close.bind(s);
    s.close = async () => {
      await s.interrupt(w.gw.hub.snapshot(key).turn!.turnId);
      await until(() => (s as unknown as { active?: unknown }).active === undefined);
      return close();
    };
    await w.stop();

    const log = readLog(dir);
    expect(of(log.read(key, 0), 'turn.completed')).toEqual([expect.objectContaining({ status: 'interrupted' })]);
    // Queued input is NOT rejected on stop; it survives in snapshot.queued.
    expect((of(log.read(key, 0), 'input.rejected') as BodyOf<'input.rejected'>[]).some((r) => r.inputIds.includes(queued))).toBe(false);
    expect(log.snapshot(key).queued).toEqual([queued]);
    expect(log.snapshot(key).turn).toBeFalsy();
    log.close();

    // Restart with no new message: queued input runs automatically on the resumed native session.
    const ran: string[] = [];
    const w2 = await daemon({
      dir,
      raw,
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
        ran.push(text);
        t.emit({ t: 'text.snapshot', text: `resumed: ${text}`, final: true }, { audience: 'answer' });
      },
    });
    await until(() => w2.harness.sessions.length === 1 && ran.length === 1);
    expect(w2.harness.sessions[0]!.args.resume).toBe('native-1');
    expect(ran).toEqual(['then this']);
    expect(w2.gw.hub.snapshot(key).queued).toEqual([]);
  });

  it('ended sessions and removed agents settle leftover queued inputs explicitly (session_ended / agent_unavailable) with zero ghost IDs #RS-6 #FC-1 #IN-1', async () => {
    const dir = tmp();
    const raw1 = {
      harnesses: { h1: { use: 'claude-code' } },
      defaultHarness: 'h1',
      agents: {
        main: { harness: 'h1', mode: 'interactive' },
        gone: { harness: 'h1', mode: 'interactive' },
      },
      defaultAgent: 'main',
    };
    const w1 = await daemon({ dir, raw: raw1 });
    const c1 = await w1.client();
    // Seed a session pinned to `gone` and another session that ends cleanly.
    await c1.input('gone:s1', 'seed gone');
    await c1.input('main:ended', 'seed ended');
    await until(() => !w1.gw.hub.snapshot('gone:s1').turn && !w1.gw.hub.snapshot('main:ended').turn);
    // Append synthetic queued inputs (as if left by a crash) plus session_ended on main:ended.
    const mkInput = (id: string, text: string) => ({
      inputId: id,
      origin: { kind: 'human' as const, principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed' as const, via: 'fake:default:c1', adapter: 'fake' },
      content: [{ type: 'text' as const, text }],
      replyRoute: { channel: 'fake', account: 'default', conversationId: 'c1' },
      channelContext: {},
    });
    const ev = { ts: Date.now(), level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const };
    w1.gw.hub.append('gone:s1', { ...ev, body: { t: 'input.admitted', inputId: 'q_gone', disposition: 'queued', input: mkInput('q_gone', 'orphaned') } });
    w1.gw.hub.append('main:ended', { ...ev, body: { t: 'input.admitted', inputId: 'q_ended', disposition: 'queued', input: mkInput('q_ended', 'after end') } });
    w1.gw.hub.append('main:ended', { ...ev, level: 'detail', visibility: 'operators', body: { t: 'notice', code: 'session_ended', message: 'closed' } });
    await w1.stop();

    // Restart with `gone` removed from config: both leftovers settle explicitly without running.
    const raw2 = {
      harnesses: { h1: { use: 'claude-code' } },
      defaultHarness: 'h1',
      agents: { main: { harness: 'h1', mode: 'interactive' } },
      defaultAgent: 'main',
    };
    const ran: string[] = [];
    const w2 = await daemon({
      dir,
      raw: raw2,
      script: async (t) => {
        ran.push(...t.inputs.map((i) => i.inputId));
      },
    });
    expect(w2.gw.hub.snapshot('gone:s1').queued).toEqual([]);
    expect(w2.gw.hub.snapshot('main:ended').queued).toEqual([]);
    expect(of(w2.gw.hub.log.read('gone:s1', 0), 'input.rejected')).toContainEqual({ t: 'input.rejected', inputIds: ['q_gone'], reason: 'agent_unavailable' });
    expect(of(w2.gw.hub.log.read('main:ended', 0), 'input.rejected')).toContainEqual({ t: 'input.rejected', inputIds: ['q_ended'], reason: 'session_ended' });
    expect(ran).toEqual([]);
  });

  it('durable listen wake commits input.admitted and listen_items.state = delivered atomically with deterministic inputId, survives stop/restart, and runs once #WN-3 #RS-6 #IN-1', async () => {
    const dir = tmp();
    const w1 = await daemon({
      dir,
      script: (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
        if (text.includes('block me')) return new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted'))));
        t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
        return Promise.resolve();
      },
    });
    const c1 = await w1.client();
    // Seed session and register hosted `input` listener.
    await c1.input('s:wake', 'init');
    await until(() => !w1.gw.hub.snapshot('s:wake').turn);
    const listener = await c1.listenAdd({ target: 's:wake', channel: { via: 'input' }, kinds: ['tell'] });
    expect(listener.state).toBe('active');

    // Start a blocking turn on s:wake, then send a tell wake behind it.
    await c1.input('s:wake', 'block me');
    await until(() => Boolean(w1.gw.hub.snapshot('s:wake').turn));
    const tell = await c1.tell({ target: 's:wake', line: 'build ready', from: 's:ci' });
    expect(tell).toMatchObject({ delivery: 'delivered', channel: 'input' });
    const itemId = tell.itemId!;
    const expectedWakeInputId = `wake:${itemId}`;

    // Verify deterministic wake inputId admitted in session log AND listen_items.state === 'delivered'.
    expect(w1.gw.hub.snapshot('s:wake').queued).toEqual([expectedWakeInputId]);
    const row = w1.gw.listen.manager.db.prepare('SELECT state FROM listen_items WHERE id = ?').get(itemId) as { state: string } | undefined;
    expect(row?.state).toBe('delivered');

    await w1.stop();

    // Restart daemon: wake runs ONCE from restored queue, no duplicate wake emitted by ListenManager.
    const ran: { ids: string[]; text: string }[] = [];
    const w2 = await daemon({
      dir,
      script: async (t) => {
        ran.push({
          ids: t.inputs.map((i) => i.inputId),
          text: t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' '),
        });
        t.emit({ t: 'text.snapshot', text: 'wake handled', final: true }, { audience: 'answer' });
      },
    });
    await until(() => ran.length === 1 && w2.gw.hub.snapshot('s:wake').queued.length === 0);
    await new Promise((r) => setTimeout(r, 80));
    expect(ran).toHaveLength(1);
    expect(ran[0]!.ids).toEqual([expectedWakeInputId]);
    expect(ran[0]!.text).toContain('build ready');
    expect(
      (of(w2.gw.hub.log.read('s:wake', 0), 'input.admitted') as BodyOf<'input.admitted'>[]).filter((b) => b.inputId.startsWith('wake:')),
    ).toHaveLength(1);
    expect(
      (of(w2.gw.hub.log.read('s:wake', 0), 'input.consumed') as BodyOf<'input.consumed'>[]).flatMap((c) => c.inputIds).filter((id) => id === expectedWakeInputId),
    ).toEqual([expectedWakeInputId]);
  });

  it('a pending listen wake does not jump ahead of restored queued user inputs during settleLeftover before listen.start() #WN-3 #RS-6', async () => {
    const dir = tmp();
    const w1 = await daemon({
      dir,
      script: (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
        if (text.includes('block-1')) return new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted'))));
        t.emit({ t: 'text.snapshot', text: `ok: ${text}`, final: true }, { audience: 'answer' });
        return Promise.resolve();
      },
    });
    const c1 = await w1.client();
    await c1.input('s:order', 'init');
    await until(() => !w1.gw.hub.snapshot('s:order').turn);
    await c1.listenAdd({ target: 's:order', channel: { via: 'input' }, kinds: ['tell'] });

    // Start blocking Turn 1 and queue User Input B behind it.
    await c1.input('s:order', 'block-1');
    await until(() => Boolean(w1.gw.hub.snapshot('s:order').turn));
    const rB = await c1.input('s:order', 'restored user input B');
    expect(rB).toMatchObject({ disposition: 'queued' });
    const inputBId = rB.inputId;

    // Simulate a crash where Turn 1 stayed open AND a listen item W remained `pending` on disk.
    const t1 = w1.gw.hub.snapshot('s:order').turn!;
    w1.gw.listen.stop();
    const enq = w1.gw.listen.manager.enqueue({ target: 's:order', kind: 'tell', expect: 'none', from: 's:ci', summary: 'pending wake W' });
    expect(enq.ok).toBe(true);
    const wakeItemId = enq.ok ? enq.item.id : '';
    // Detach the lane so Turn 1 stays open on disk as an unadopted dangling turn, then stop gateway.
    const lane1 = (w1.gw as unknown as { lanes: Map<string, { detach(r: string, o?: { preserveQueue?: boolean }): void }> }).lanes.get('s:order')!;
    lane1.detach('crash', { preserveQueue: true });
    await w1.stop();
    const preLog = readLog(dir);
    expect(preLog.snapshot('s:order').turn?.turnId).toBe(t1.turnId);
    expect(preLog.snapshot('s:order').queued).toEqual([inputBId]);
    preLog.close();

    // Restart: Step 6 settles Turn 1 and restores Input B BEFORE Step 10 listen.start() delivers pending wake W!
    const ran: { ids: string[]; text: string }[] = [];
    const w2 = await daemon({
      dir,
      script: async (t) => {
        ran.push({
          ids: t.inputs.map((i) => i.inputId),
          text: t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' '),
        });
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
      },
    });
    await until(() => ran.length === 2 && w2.gw.hub.snapshot('s:order').queued.length === 0);
    expect(ran[0]!.ids).toEqual([inputBId]);
    expect(ran[0]!.text).toContain('restored user input B');
    expect(ran[1]!.ids).toEqual([`wake:${wakeItemId}`]);
    expect(ran[1]!.text).toContain('pending wake W');
  });

  it('transient open failure on an adopting session still loads queued inputs onto the lane without settling dangling, preventing ghost IDs on recovery #RS-6 #RS-2 #IN-1', async () => {
    const dir = tmp();
    const raw = {
      dataDir: dir,
      policy: { owners: ['fake:alice', 'local:me'] },
      local: { principal: 'me' },
      cwd: dir,
      harnesses: { cx: { use: 'codex', transport: { kind: 'stdio' } } },
      defaultHarness: 'cx',
    };
    const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
    // Seed an open turn + a queued input on disk for an adopting harness.
    const log = readLog(dir);
    const ev = { ts: 1, level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const, harness: 'cx', generation: 1 };
    log.append('s:flaky', { ...ev, body: { t: 'input.admitted', inputId: 'in_t1', disposition: 'new_turn' } });
    log.append('s:flaky', { ...ev, turnId: 'turn_t1', body: { t: 'turn.started', turnId: 'turn_t1', inputIds: ['in_t1'], replyRoute: null, initiator: 'host' } });
    log.append('s:flaky', {
      ...ev,
      body: {
        t: 'input.admitted',
        inputId: 'in_q1',
        disposition: 'queued',
        principalId: 'local:me',
        input: {
          inputId: 'in_q1',
          origin: { kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'device_only', via: 'local', adapter: 'local' },
          content: [{ type: 'text', text: 'queued before outage' }],
          replyRoute: null,
          channelContext: {},
        },
      },
    });
    log.close();

    // Adopting adapter whose first open() fails transiently, then succeeds on subsequent opens.
    let failOpens = 1;
    const ran: string[] = [];
    const baseHarness = (await import('@agents-io/testkit')).FakeHarness;
    const inner = new baseHarness(async (t) => {
      ran.push(...t.inputs.map((i) => i.inputId));
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    });
    const flakyAdapter = Object.assign(Object.create(inner), {
      id: 'cx',
      adopts: true,
      probe: () => inner.probe(),
      open: async (args: Parameters<typeof inner.open>[0]) => {
        if (failOpens > 0) {
          failOpens--;
          throw new Error('transient socket ECONNREFUSED');
        }
        return inner.open(args);
      },
    });
    const gw = await Gateway.start({ config, harness: flakyAdapter, channels: [{ adapter: new FakeChannel('fake') }], logger: () => {} });
    cleanups.push(() => gw.stop());

    // Dangling turn stays open (RS-2), AND in_q1 was loaded onto the existing lane (no permanent ghost ID).
    expect(gw.hub.snapshot('s:flaky').turn?.turnId).toBe('turn_t1');
    const lane = (gw as unknown as { lanes: Map<string, { queued(): string[] }> }).lanes.get('s:flaky')!;
    expect(lane.queued()).toEqual(['in_q1']);

    // Once the harness recovers and a new input arrives, in_q1 runs first (ahead of the new input) and settles cleanly.
    const c = await (await import('@agents-io/kernel')).LocalClient.connect(config.socketPath);
    cleanups.push(() => c.close());
    await c.hello({ token: gw.token, name: 'test' });
    await c.input('s:flaky', 'fresh input after recovery');
    await until(() => ran.includes('in_q1') && gw.hub.snapshot('s:flaky').queued.length === 0 && !gw.hub.snapshot('s:flaky').turn);
    expect(ran[0]).toBe('in_q1');
  });

  it('Codex over stdio mid-turn at stop: after the next start, with no new input, the turn is settled (ambiguous host_restarted) and the snapshot no longer shows it running #RS-4 #RS-5', async () => {
    const dir = tmp();
    const raw = {
      dataDir: dir,
      policy: { owners: ['fake:alice'] },
      local: { principal: 'me' },
      cwd: dir,
      harnesses: { cx: { use: 'codex', transport: { kind: 'stdio' } } },
      defaultHarness: 'cx',
    };
    const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
    const start = async (fake: FakeAppServer) => {
      const chat = new FakeChannel('fake');
      const gw = await Gateway.start({
        config,
        // Over stdio the app-server is the daemon's child: a new FakeAppServer per start is a new process.
        buildHarness: (i) => new InstanceHarness(i, new CodexHarness({ transport: fake.transport })),
        channels: [{ adapter: chat }],
        logger: () => {},
      });
      let stopped = false;
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        await gw.stop();
      };
      cleanups.push(stop);
      return { gw, chat, stop };
    };
    const fake1 = new FakeAppServer();
    const a = await start(fake1);
    await a.chat.inject({ sender: alice, text: 'long job' });
    const key = await until(() => a.gw.hub.log.sessions().find((k) => a.gw.hub.snapshot(k).turn));
    await until(() => fake1.activeTurn.size === 1);
    await a.stop();

    const b = await start(new FakeAppServer());
    await new Promise((r) => setTimeout(r, 200));
    expect(b.gw.hub.snapshot(key).turn).toBeFalsy();
    expect(of(b.gw.hub.log.read(key, 0), 'turn.completed')).toEqual([expect.objectContaining({ status: 'ambiguous' })]);
  });
});
