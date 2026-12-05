import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FakeTurnScript } from '@agents-io/testkit';
import { CommandError, FEATURES, LocalClient, Runs, type AgentConfig, type Peer, type RunDeps } from '@agents-io/kernel';
import { Hub, MemorySessionLog, SqliteSessionLog, type Lane } from '@agents-io/session';
import { runAttach, parseAttachLine } from '../src/attach.js';
import { exitCodeFor } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon, tmp, until } from './helpers.js';

/*
 * Waits, increment 1 (docs/design/waited-on §14): terminal-only. A person waiter's feed, the
 * run.start registration, and the CLI: aio run (blocking, --detach), aio wait, aio notify,
 * aio wait list|remove|resume, aio input --notify, /waits in aio attach.
 */

const AGENTS = { exec: { harness: 'claude-code', mode: 'task' }, chat: { harness: 'claude-code' } };

/** Echoes; fails on `fail`; on `hold` waits for an interrupt. */
const echo: FakeTurnScript = async (t) => {
  const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  if (text.includes('fail')) throw new Error('boom');
  if (text.includes('hold')) await new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }));
  t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
};

const world = (o: { dir?: string; script?: FakeTurnScript } = {}) => daemon({ raw: { agents: AGENTS }, script: o.script ?? echo, ...(o.dir ? { dir: o.dir } : {}) });

describe('run.start registers the waiter with the run (WN-1)', () => {
  it('upstream {person}: wait wt_run_<runId> is active before the run\'s turn; the answer names it; a re-sent run.start makes no second wait; the end is one row in the person\'s feed #WN-1 #WN-2', async () => {
    const seen: (string | undefined)[] = [];
    let gw: Awaited<ReturnType<typeof world>>['gw'] | undefined;
    const w = await world({
      script: async (t) => {
        seen.push(gw?.waits.dispatcher.registry.get('wt_run_r1')?.state);
        await echo(t);
      },
    });
    gw = w.gw;
    expect(FEATURES).toContain('waits');
    const h = await w.host();
    const r = await h.runStart({ runId: 'r1', agent: 'exec', input: [{ type: 'text', text: 'fix it' }], upstream: { person: 'me', route: 'none' } });
    expect(r).toMatchObject({ state: 'started', wait: 'wt_run_r1' });
    await h.runEndedOf('r1');
    expect(seen).toEqual(['active']);
    expect(await h.runStart({ runId: 'r1', agent: 'exec', input: [{ type: 'text', text: 'again' }], upstream: { person: 'someone' } })).toMatchObject({ state: 'ended', wait: 'wt_run_r1' });
    expect(w.gw.waits.dispatcher.list({ child: 'run:r1' })).toEqual([expect.objectContaining({ id: 'wt_run_r1', waiter: { person: 'me', route: 'none' }, until: 'end', madeBy: 'run.start', state: 'done' })]);
    // The run's log ends with session_ended; the local person (a plain connection) reads one row.
    expect(w.gw.hub.log.read('run:r1', 0).at(-1)!.body).toMatchObject({ t: 'notice', code: 'session_ended' });
    const me = await w.client();
    const feed = await me.noticesRead();
    expect(feed).toMatchObject({ person: 'me', unread: 1 });
    expect(feed.notices).toEqual([expect.objectContaining({ wait: 'wt_run_r1', event: 'finished', final: true, block: expect.objectContaining({ event: 'agent.finished', status: 'completed', exitCode: 0, lastText: 'echo: fix it' }) })]);
  });

  it('refused with no run at all: a session waiter (not yet), a waiter that is not a Waiter ("me" on the wire) #WN-1', async () => {
    const w = await world();
    const h = await w.host();
    await expect(h.runStart({ runId: 'r2', agent: 'exec', input: [{ type: 'text', text: 'x' }], upstream: { session: 'main' } })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(h.call('run.start', { runId: 'r3', agent: 'exec', input: [{ type: 'text', text: 'x' }], upstream: 'me' })).rejects.toMatchObject({ code: 'invalid_frame' });
    expect(w.gw.hub.log.head('run:r2')).toBe(0);
    expect(w.gw.hub.log.head('run:r3')).toBe(0);
    expect(w.harness.sessions).toHaveLength(0);
    expect(w.gw.waits.dispatcher.list()).toEqual([]);
  });

  it('a run whose lane does not open leaves no wait behind #WN-1', async () => {
    const hub = new Hub(new MemorySessionLog());
    const calls: string[] = [];
    const deps: RunDeps = {
      hub,
      agents: () => ({ exec: { name: 'exec', harness: 'fake', mode: 'task', tools: false, configured: true } as AgentConfig }),
      agentCwd: () => tmp(),
      runSpec: () => ({ ok: true, spec: { harness: 'fake', model: 'm', profile: 'restricted' } }),
      openRunLane: () => {
        calls.push('open');
        throw new Error('no harness');
      },
      registerWait: (o) => (calls.push(`register ${o.runId}`), { ok: true, id: `wt_run_${o.runId}`, created: true }),
      dropWait: (id) => void calls.push(`drop ${id}`),
      explained: () => undefined,
      recordRunInput: () => {},
      hostPeer: () => undefined,
      log: () => {},
    };
    const peer = { id: 'p', signal: new AbortController().signal, send: () => true } as unknown as Peer;
    const origin = { kind: 'system' as const, principal: null, evidence: 'daemon' as const, via: 'host', adapter: 'host' };
    const r = await new Runs(deps).start(peer, { v: 1, type: 'run.start', id: '1', runId: 'x', agent: 'exec', input: [{ type: 'text', text: 'x' }], upstream: { person: 'me' } }, origin);
    expect(r).toMatchObject({ ok: false, code: 'harness_unavailable' });
    expect(calls).toEqual(['register x', 'open', 'drop wt_run_x']);
    // Without the waits seam, upstream is refused, not ignored.
    const { registerWait: _r, dropWait: _d, ...old } = deps;
    expect(await new Runs(old).start(peer, { v: 1, type: 'run.start', id: '2', runId: 'y', agent: 'exec', input: [{ type: 'text', text: 'x' }], upstream: { person: 'me' } }, origin)).toMatchObject({ ok: false, code: 'unsupported' });
  });
});

describe('the terminal: aio run, aio wait, aio notify (WN-1 CLI paths, WN-8)', () => {
  it('aio run --detach returns at once; aio wait <run id> prints how it ended (exit 0) and marks it read; aio notify then has nothing #WN-1 #WN-8', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const d = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'r42', '--detach', '--', 'fix the flaky test']);
    expect(d).toMatchObject({ code: 0, out: 'r42 started; waiting: you (aio notify, aio wait r42)\n' });
    expect(w.gw.waits.dispatcher.list({ child: 'run:r42' })).toEqual([expect.objectContaining({ id: 'wt_run_r42', waiter: { person: 'me' } })]);
    const waited = await cli(['wait', ...s, 'r42', '--timeout', '20s']);
    expect(waited.code).toBe(0);
    expect(waited.out).toBe('run:r42 (exec) finished: completed. echo: fix the flaky test\n');
    const n = await cli(['notify', ...s]);
    expect(n).toMatchObject({ code: 0, out: '' });
    expect(n.err).toContain('no unread notices');
    // --all shows it again, read.
    expect((await cli(['notify', ...s, '--all'])).out).toContain('run:r42 (exec) finished: completed.');
  });

  it('blocking aio run registers a feed-only wait and marks its row read when it prints the end; a run that failed exits 1 and so does aio wait on it #WN-1 #WN-2', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const ok = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'b1', '--', 'reply', 'pong']);
    expect(ok).toMatchObject({ code: 0, out: 'echo: reply pong\n' });
    // The end is said once: the run's session_ended notice is not a progress line too.
    expect(ok.err.match(/b1 completed/g)).toHaveLength(1);
    expect(w.gw.waits.dispatcher.list({ child: 'run:b1' })).toEqual([expect.objectContaining({ waiter: { person: 'me', route: 'none' }, state: 'done' })]);
    const me = await w.client();
    expect((await me.noticesRead()).unread).toBe(0);
    expect((await me.noticesRead({ all: true })).notices).toHaveLength(1);

    expect((await cli(['run', ...s, '--agent', 'exec', '--run-id', 'b2', '-q', '--', 'please fail'])).code).toBe(1);
    // aio wait on a run that ended (its own wait is done): a new feed-only wait reads its log from the start.
    const waited = await cli(['wait', ...s, 'b2']);
    expect(waited.code).toBe(1);
    expect(waited.out).toMatch(/^run:b2 \(exec\) finished: failed \(exit 1\)/);
    expect(w.gw.waits.dispatcher.list({ child: 'run:b2' }).map((x) => (x.waiter as { route?: unknown }).route)).toEqual(['none', 'none']);
  });

  it('aio wait on a session: until its next turn (exit 0); --timeout exits 124 and keeps the wait; --route owner is the only way it is not feed-only; an unknown child is a usage error #WN-8', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const c = await w.client();
    await c.input('s', 'warm up');
    await until(() => w.gw.hub.log.read('s', 0).some((e) => e.body.t === 'turn.completed'));
    const timedOut = await cli(['wait', ...s, 's', '--timeout', '50ms']);
    expect(timedOut.code).toBe(124);
    // --json always answers with an object, as aio input --wait does on its own timeout.
    const timedOutJson = await cli(['wait', ...s, 's', '--timeout', '50ms', '--json']);
    expect(timedOutJson.code).toBe(124);
    expect(JSON.parse(timedOutJson.out)).toMatchObject({ child: 's', wait: expect.any(String), status: 'timeout' });
    const [kept] = w.gw.waits.dispatcher.list({ child: 's' });
    expect(kept).toMatchObject({ state: 'active', until: 'turn', events: ['needs_you', 'turn'], waiter: { person: 'me', route: 'none' } });
    const waiting = cli(['wait', ...s, 's', '--timeout', '20s']);
    await new Promise((r) => setTimeout(r, 50));
    await c.input('s', 'hello');
    const done = await waiting;
    expect(done.code).toBe(0);
    expect(done.out).toBe('s (chat) turn completed. echo: hello\n');
    // The same wait was used (it existed), and is done.
    expect(w.gw.waits.dispatcher.list({ child: 's' })).toEqual([expect.objectContaining({ id: kept!.id, state: 'done' })]);

    const owner = cli(['wait', ...s, 's', '--route', 'owner', '--timeout', '20s']);
    await until(() => w.gw.waits.dispatcher.list({ child: 's', state: 'active' }).length > 0);
    expect(w.gw.waits.dispatcher.list({ child: 's', state: 'active' })[0]!.waiter).toEqual({ person: 'me', route: 'owner' });
    await c.input('s', 'again');
    expect((await owner).code).toBe(0);
    await expect(cli(['wait', ...s, 'nope'])).rejects.toThrow(/no session or run "nope"/);
  });

  it('aio input --notify: the wait is registered before the input is sent, on the input\'s own id; its turn is one notice; aio notify prints it once #WN-1 #WN-8', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const r = await cli(['input', ...s, '--session', 's', '--notify', 'ping']);
    expect(r.code).toBe(0);
    const inputId = r.out.split(' ')[0]!;
    expect(inputId).toMatch(/^in_cli_/);
    expect(r.err).toContain('waiting: you (aio notify, aio wait s)');
    const [wt] = w.gw.waits.dispatcher.list({ child: 's' });
    // §4.2: feed only, watching from a terminal does not also ping the DM.
    expect(wt).toMatchObject({ until: { inputId }, waiter: { person: 'me', route: 'none' }, madeBy: 'cli' });
    // Registered before the input: its cursor is before the input's admission.
    const admitted = w.gw.hub.log.read('s', 0).find((e) => e.body.t === 'input.admitted')!;
    expect(wt!.createdAt).toBeLessThanOrEqual(admitted.ts);
    await until(() => w.gw.waits.dispatcher.list({ child: 's' })[0]!.state === 'done');
    const n = await cli(['notify', ...s]);
    expect(n.out).toMatch(/s \(chat\) turn completed\. echo: ping\n$/);
    expect((await cli(['notify', ...s])).out).toBe('');
  });

  it('a daemon without waits: aio run --detach and aio input --notify refuse, and the input is not sent #WN-1', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const at = FEATURES.indexOf('waits');
    FEATURES.splice(at, 1);
    try {
      await expect(cli(['run', ...s, '--agent', 'exec', '--run-id', 'old', '--detach', '--', 'x'])).rejects.toMatchObject({ code: 'no_waits' });
      expect(w.gw.hub.log.head('run:old')).toBe(0);
    } finally {
      FEATURES.splice(at, 0, 'waits');
    }
    Object.defineProperty(w.gw, 'waitFrames', { value: undefined });
    await expect(cli(['input', ...s, '--session', 's', '--notify', 'x'])).rejects.toMatchObject({ code: 'no_waits' });
    expect(w.gw.hub.log.head('s')).toBe(0);
  });

  it('aio input --notify whose input is refused before the log: the wait it registered is stopped, holds no place, and aio wait does not block on it #WN-1', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const c = await w.client();
    await c.input('s', 'warm up');
    await until(() => w.gw.hub.log.read('s', 0).some((e) => e.body.t === 'turn.completed'));
    const refused = vi.spyOn(LocalClient.prototype, 'input').mockRejectedValueOnce(new CommandError('closed', 'the session is closed'));
    try {
      await expect(cli(['input', ...s, '--session', 's', '--notify', 'x'])).rejects.toMatchObject({ code: 'closed' });
    } finally {
      refused.mockRestore();
    }
    expect(w.gw.waits.dispatcher.list({ child: 's' })).toEqual([expect.objectContaining({ until: { inputId: expect.stringMatching(/^in_cli_/) }, state: 'stopped' })]);
    // aio wait makes a wait of its own for the next turn instead.
    const waiting = cli(['wait', ...s, 's', '--timeout', '20s']);
    await until(() => w.gw.waits.dispatcher.list({ child: 's', state: 'active' }).length > 0);
    await c.input('s', 'next');
    expect(await waiting).toMatchObject({ code: 0, out: 's (chat) turn completed. echo: next\n' });
  });

  it('blocking aio run on a daemon without waits runs as before, with one line saying the end is not kept #WN-1', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const at = FEATURES.indexOf('waits');
    FEATURES.splice(at, 1);
    try {
      const r = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'old2', '--', 'reply', 'pong']);
      expect(r).toMatchObject({ code: 0, out: 'echo: reply pong\n' });
      expect(r.err).toContain('(this daemon has no waits');
    } finally {
      FEATURES.splice(at, 0, 'waits');
    }
    expect(w.gw.waits.dispatcher.list({ child: 'run:old2' })).toEqual([]);
  });

  it('blocking aio run past the limit runs without a wait (blocking runs never fail for want of one); aio run --detach is refused, exit 75 #WN-1', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const c = await w.client();
    for (let i = 0; i < 100; i++) await c.waitAdd({ child: { sessionKey: `s${i}` } });
    const r = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'lim', '--', 'reply', 'pong']);
    expect(r).toMatchObject({ code: 0, out: 'echo: reply pong\n' });
    expect(r.err).toContain("this run's end is not kept in aio notify");
    expect(w.gw.waits.dispatcher.list({ child: 'run:lim' })).toEqual([]);
    const d = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'lim2', '--detach', '--', 'x']).catch((e: unknown) => e);
    expect(d).toMatchObject({ code: 'limit' });
    expect(exitCodeFor(d)).toBe(75);
    expect(w.gw.hub.log.head('run:lim2')).toBe(0);
  });

  it('aio run --detach on a run that is going already: you get a wait of your own, so "waiting: you" is true #WN-8', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const h = await w.host();
    expect(await h.runStart({ runId: 'g1', agent: 'exec', input: [{ type: 'text', text: 'hold on' }] })).toMatchObject({ state: 'started' });
    expect(w.gw.waits.dispatcher.list({ child: 'run:g1' })).toEqual([]);
    const d = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'g1', '--detach', '--', 'hold on']);
    expect(d).toMatchObject({ code: 0, out: 'g1 is running already; waiting: you (aio notify, aio wait g1)\n' });
    expect(w.gw.waits.dispatcher.list({ child: 'run:g1' })).toEqual([expect.objectContaining({ waiter: { person: 'me' }, state: 'active', until: 'end' })]);
    // Again: no second one.
    await cli(['run', ...s, '--agent', 'exec', '--run-id', 'g1', '--detach', '--', 'hold on']);
    expect(w.gw.waits.dispatcher.list({ child: 'run:g1' })).toHaveLength(1);
    await h.runCancel('g1', 'done here');
    await until(() => (w.gw.waits.dispatcher.registry.notices('me').length > 0));
    expect(w.gw.waits.dispatcher.registry.notices('me')).toEqual([expect.objectContaining({ child: 'run:g1', event: 'finished', final: true })]);
  });

  it('aio wait list | remove | resume, and /waits in aio attach: every wait listed, stopped and resumed from a terminal #WN-8', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const c = await w.client();
    const wt = await c.waitAdd({ child: { sessionKey: 's' } });
    expect(wt).toMatchObject({ id: expect.stringMatching(/^wt_/), state: 'active', waiter: { person: 'me' }, until: 'turn' });
    const listed = await cli(['wait', ...s, 'list', '--waiter', 'me']);
    expect(listed.out).toBe(`${wt.id}\tactive\ts\tperson:me (none)\tneeds_you,turn,finished\tuntil turn\tcli\n`);
    expect((await cli(['wait', ...s, 'remove', wt.id])).out).toBe(`${wt.id} stopped\n`);
    // Stopped: the turn is not told; resumed, it is (from the cursor).
    await c.input('s', 'meanwhile');
    await until(() => w.gw.hub.log.read('s', 0).some((e) => e.body.t === 'turn.completed'));
    expect((await c.noticesRead()).notices).toEqual([]);
    expect((await cli(['wait', ...s, 'resume', wt.id])).out).toBe(`${wt.id} done\n`);
    expect((await c.noticesRead()).notices.map((n) => n.block.lastText)).toEqual(['echo: meanwhile']);
    expect((await cli(['wait', ...s, 'resume', 'wt_nope'])).code).toBe(1);

    expect(parseAttachLine('/waits')).toEqual({ kind: 'waits', op: 'list' });
    expect(parseAttachLine('/waits stop wt_1')).toEqual({ kind: 'waits', op: 'stop', id: 'wt_1' });
    expect(parseAttachLine('/waits resume wt_1')).toEqual({ kind: 'waits', op: 'resume', id: 'wt_1' });
    expect(parseAttachLine('/waits stop')).toMatchObject({ kind: 'error' });
    const other = await c.waitAdd({ child: { sessionKey: 't' } });
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (d) => (text += d.toString()));
    const attach = await w.client();
    const done = runAttach({ client: attach, sessionKey: 's', tier: 'full', input, output, color: false });
    await until(() => text.includes('attached to s'));
    input.write('/waits\n');
    await until(() => text.includes('unread notice'));
    expect(text).toContain(`${other.id}\tactive\tt\tperson:me`);
    expect(text).toContain('1 unread notice (aio notify reads them)');
    expect(text).toContain('s (chat) turn completed. echo: meanwhile');
    input.write(`/waits stop ${other.id}\n`);
    await until(() => text.includes(`${other.id} stopped`));
    input.write(`/waits resume ${other.id}\n`);
    await until(() => text.includes(`${other.id} active`));
    input.write('/quit\n');
    await done;
  });
});

describe('durable across a daemon restart (WN-2)', () => {
  it('a run stopped with the daemon is told once, after the restart too; a wait on a session goes on from its cursor #WN-2', async () => {
    const dir = tmp();
    const a = await world({ dir });
    const s = ['--socket', a.config.socketPath];
    expect((await cli(['run', ...s, '--agent', 'exec', '--run-id', 'long', '--detach', '--', 'hold on'])).code).toBe(0);
    await until(() => a.gw.hub.snapshot('run:long').turn);
    const c = await a.client();
    const onS = await c.waitAdd({ child: { sessionKey: 's' }, until: 'end', events: ['turn'] });
    await a.stop();

    const b = await world({ dir });
    const s2 = ['--socket', b.config.socketPath];
    const n = await cli(['notify', ...s2]);
    expect(n.out).toMatch(/^.*run:long \(exec\) finished: interrupted \(exit 130\) \[daemon_stopping: the daemon stopped while the run was going\]\.\n$/);
    expect(n.out.trim().split('\n')).toHaveLength(1);
    expect(b.gw.waits.dispatcher.list({ child: 's' })).toEqual([expect.objectContaining({ id: onS.id, state: 'active' })]);
    const c2 = await b.client();
    await c2.input('s', 'after restart');
    await until(() => b.gw.waits.dispatcher.registry.notices('me').length > 0);
    await b.stop();

    const again = await world({ dir });
    const feed = await (await again.client()).noticesRead({ all: true });
    expect(feed.notices.map((x) => x.event)).toEqual(['finished', 'turn']);
    expect(feed.unread).toBe(1);
  });

  it('aio wait goes on across a daemon restart: it reconnects to the same wait, and the turn after the restart ends it (exit 0, not 1) #WN-8 #WN-2', async () => {
    const dir = tmp();
    const a = await world({ dir });
    const s = ['--socket', a.config.socketPath];
    const c = await a.client();
    await c.input('s', 'warm up');
    await until(() => a.gw.hub.log.read('s', 0).some((e) => e.body.t === 'turn.completed'));
    const waiting = cli(['wait', ...s, 's', '--timeout', '30s']);
    await until(() => a.gw.waits.dispatcher.list({ child: 's', state: 'active' }).length > 0);
    const [kept] = a.gw.waits.dispatcher.list({ child: 's', state: 'active' });
    await a.stop();
    const b = await world({ dir });
    await (await b.client()).input('s', 'after restart');
    const done = await waiting;
    expect(done).toMatchObject({ code: 0, out: 's (chat) turn completed. echo: after restart\n' });
    expect(done.err).toContain('the daemon went away; connecting again');
    expect(b.gw.waits.dispatcher.list({ child: 's' })).toEqual([expect.objectContaining({ id: kept!.id, state: 'done' })]);
  });

  it('a run an older daemon ended without session_ended is settled when waited on: aio wait prints how it ended #WN-2', async () => {
    const dir = tmp();
    const log = new SqliteSessionLog({ path: join(dir, 'log.sqlite') });
    const d = { ts: Date.now(), level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const };
    log.append('run:old', { ...d, body: { t: 'input.admitted', inputId: 'in_old', disposition: 'new_turn' } });
    log.append('run:old', { ...d, turnId: 't_old', body: { t: 'turn.started', turnId: 't_old', inputIds: ['in_old'], replyRoute: null } });
    log.append('run:old', { ...d, turnId: 't_old', audience: 'answer', body: { t: 'text.snapshot', text: 'it was done', final: true } });
    log.append('run:old', { ...d, turnId: 't_old', body: { t: 'turn.completed', turnId: 't_old', status: 'completed' } });
    log.close();
    const w = await world({ dir });
    const r = await cli(['wait', '--socket', w.config.socketPath, 'old', '--timeout', '20s']);
    expect(r).toMatchObject({ code: 0, out: 'run:old finished: completed. it was done\n' });
    expect(w.gw.hub.log.read('run:old', 0).filter((e) => e.body.t === 'notice' && e.body.code === 'session_ended')).toHaveLength(1);
  });
});
