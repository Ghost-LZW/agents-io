import { describe, expect, it } from 'vitest';
import type { InputRecord, SessionEvent } from '@agents-io/protocol';
import { ConfigFile, builtinModules, resolveConfig } from '@agents-io/daemon';
import { toXmEvent } from '../src/projection.js';
import { daemon, rawConfig, resolved, tmp, until } from './helpers.js';
import { A, B, TOKEN, admitted, chat, done, log, passing, settle, status, types, world } from './xm-hub-helpers.js';

/*
 * The xm hub provider (plugin `@agents-io/plugin-xm-hub`, module `xm-hub`): this daemon's sessions
 * for the clients of an xm hub. Loaded as a deployment loads it, through a `modules` entry of the
 * config (`helpers.ts`), and driven against a stand-in hub (`xm-hub-helpers.ts`: the hub's `/ws`
 * and frames, the test in the place of its clients) with the FakeHarness behind every session.
 */

/** The config with the plugin's settings `plugin` in its `modules` entry, resolved as `aio serve` does. */
const cfg = async (plugin: Record<string, unknown>, env: Record<string, string> = { XM_HUB_TOKEN: TOKEN }) => {
  const dir = tmp();
  return (await resolved(rawConfig(dir, { raw: { agents: { dev: { harness: 'claude-code' } } }, plugin }), { dir, env })).config;
};
const settings = (o: Record<string, unknown> = {}) => ({ url: 'https://hub.example', token: 'env:XM_HUB_TOKEN', scopes: [], ...o });

describe('xm hub provider: a plugin, the token is an env reference, TLS off this machine', () => {
  it('a daemon whose config names no modules entry knows nothing of it: no module, no config key, no feature, nothing dials; with the entry it is a module of origin "module" that dials the hub\'s /ws with its token in the Authorization header and the xm.v1 subprotocol, and says hello #SE-5', async () => {
    // Not one of the daemon's own modules, and no key of its config file.
    expect(builtinModules.modules.map((m) => m.manifest.id)).not.toContain('xm-hub');
    expect(Object.keys(ConfigFile.properties)).not.toContain('xmHub');
    expect(() => resolveConfig({ xmHub: settings() }, { env: { XM_HUB_TOKEN: TOKEN }, baseDir: tmp(), cwd: tmp() })).toThrow(/xmHub/);
    const off = await daemon();
    expect(off.gw.adminStatus().modules!.some((m) => m.id === 'xm-hub')).toBe(false);
    expect(off.config.moduleEntries).toBeUndefined();
    const c = await off.client();
    expect((await c.hello({ token: off.gw.token, name: 'probe' })).features).not.toContain('xm-hub');

    const { w, hub, lines } = await world();
    expect(w.config.moduleEntries).toHaveLength(1);
    expect(w.gw.adminStatus().modules!.find((m) => m.id === 'xm-hub')).toMatchObject({ id: 'xm-hub', origin: 'module', enabled: true });
    expect(hub.dials).toEqual([{ authorization: `Bearer ${TOKEN}`, protocols: ['xm.v1'], path: '/ws', upgrade: true }]);
    expect(hub.hellos).toEqual([{ type: 'hello', v: 1 }]);
    expect(status(w)).toEqual({ url: `ws://127.0.0.1:${hub.port}/ws`, connected: true, name: 'aio', subscriptions: 0 });
    const h = await w.client();
    expect((await h.hello({ token: w.gw.token, name: 'probe' })).features).toContain('xm-hub');
    // The token is in no log line and no status.
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify(w.gw.adminStatus())).not.toContain(TOKEN);
    expect(lines.some((l) => l.includes('connected to the xm hub'))).toBe(true);

    // The entry is there and switched off: the module is listed off, and nothing dials.
    const dials = hub.dials.length;
    const disabled = await daemon({ raw: { agents: { dev: { harness: 'claude-code' } } }, plugin: { ...settings({ url: hub.url }), enabled: false } });
    expect(disabled.gw.adminStatus().modules!.find((m) => m.id === 'xm-hub')).toEqual({ id: 'xm-hub', origin: 'module', enabled: false });
    await settle();
    expect(hub.dials).toHaveLength(dials);
  });

  it('the settings (the modules entry\'s config): token only as env:NAME (never a literal), a hub off this machine only over TLS, no credentials in the URL, the principal always external:… and never an owner, no key the plugin does not know; errors name keys, never values #SE-5 #CF-10', async () => {
    const at = 'modules\\[0\\]\\.config';
    const fails = (plugin: Record<string, unknown>, what: string, env?: Record<string, string>) => expect(cfg(plugin, env)).rejects.toThrow(new RegExp(what.replace('@', at)));
    const ok = await cfg(settings({ url: 'https://hub.example/base/', scopes: ['read', 'input:S*'] }));
    const mod = ok.modules!.find((m) => m.id === 'xm-hub')!;
    expect(mod.enabled).toBe(true);
    expect(mod.config).toMatchObject({ url: 'wss://hub.example/base/ws', approvals: false, personTyping: false, client: { principal: { id: 'external:xm-hub', labels: ['external'] }, scopes: { read: ['*'], input: ['S*'] } } });
    expect(((await cfg(settings({ url: 'env:HUB', scopes: [] }), { XM_HUB_TOKEN: TOKEN, HUB: 'ws://[::1]:7480/ws' })).modules!.find((m) => m.id === 'xm-hub')!.config as { url: string }).url).toBe('ws://[::1]:7480/ws');
    await fails(settings({ token: TOKEN }), '@\\.token must be "env:NAME"');
    await fails(settings(), 'environment variable XM_HUB_TOKEN is not set', {});
    await fails(settings(), '@\\.token: the variable XM_HUB_TOKEN must hold at least 16 characters', { XM_HUB_TOKEN: 'short' });
    await fails(settings({ url: 'http://hub.example' }), '@\\.url: a hub that is not on this machine must be reached over TLS');
    await fails(settings({ url: 'https://someone:pw@hub.example' }), '@\\.url must carry no credentials');
    await fails(settings({ url: 'ftp://hub.example' }), '@\\.url must be an http\\(s\\):\\/\\/ or ws\\(s\\):\\/\\/ address');
    await fails(settings({ principal: 'fake:alice' }), '@\\.principal must be "external:<id>"');
    await fails(settings({ labels: ['owner'] }), '@\\.labels: an external client never carries the owner label');
    await fails(settings({ scopes: ['send:*'] }), '@\\.scopes\\[0\\]: "send:\\*" is not a scope of this endpoint');
    await fails(settings({ agent: 'nobody' }), '@\\.agent: no agent "nobody" in agents');
    // The settings are closed: the daemon checks them against the plugin's schema.
    await fails(settings({ tokenFile: './hub.token' }), 'invalid config: @');
    await fails({ url: 'https://hub.example', token: 'env:XM_HUB_TOKEN' }, 'invalid config: @');
    for (const bad of [settings({ token: TOKEN }), settings({ url: 'https://someone:pw@hub.example' })]) {
      const e = await cfg(bad).then(
        () => undefined,
        (x: Error) => x,
      );
      expect(e).toBeInstanceOf(Error);
      expect(e!.message).not.toContain(TOKEN);
      expect(e!.message).not.toContain('someone:pw');
    }
  });
});

describe('xm hub provider: a chat from a hub client', () => {
  it('a full round trip: session.create, the sessions stream, session.subscribe, session.input whose inputId comes back in input.admitted, the answer streamed to the subscriber only; the input is stamped by the daemon as the provider, never a person #ID-10', async () => {
    const { w, hub } = await world();
    expect(await hub.ask(A, 'sessions.list')).toEqual({ sessions: [] });
    const session = await chat(hub);
    expect(session).toMatch(/^xm-hub:hub:[0-9a-f-]{36}$/);
    // Every client is told the list changed (an event with no `to`).
    await until(() => hub.lists().some((l) => l.some((s) => s.id === session)));
    expect(hub.lists().at(-1)).toEqual([{ id: session, title: 'Trip', state: 'idle', head: 0 }]);

    expect(await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'hello xm', mode: 'queue' })).toEqual({ inputId: 'm-1' });
    await hub.got(A, 'turn.completed');
    // The session's idle state is its own frame, after the turn's end.
    await hub.got(A, 'session.state', 2);
    const events = hub.session(A);
    // The two deltas the harness streamed together go out as one (held for a moment, `PassingWindow`).
    expect(types(events).filter((t, i, all) => t !== 'text.delta' || all[i - 1] !== 'text.delta')).toEqual(['input.admitted', 'turn.started', 'session.state', 'headline', 'text.delta', 'text.snapshot', 'turn.completed', 'session.state']);
    // The client's own id, so it finds the message it already shows.
    expect(events[0]!.body).toEqual({ t: 'input.admitted', inputId: 'm-1', disposition: 'new_turn', input: { inputId: 'm-1', content: [{ type: 'text', text: 'hello xm' }] } });
    expect(events[1]!.body).toMatchObject({ t: 'turn.started', inputIds: ['m-1'] });
    expect(events.filter((e) => e.body.t === 'text.delta').map((e) => e.body.delta).join('')).toBe('echo: hello xm');
    expect(events.find((e) => e.body.t === 'text.snapshot')!.body).toEqual({ t: 'text.snapshot', text: 'echo: hello xm', final: true });
    expect(events.at(-1)!.body).toEqual({ t: 'session.state', state: 'idle' });
    // The event shape of the xm protocol, and nothing else: seq as the session log's (a passing event carries the seq before it).
    for (const e of events) expect(Object.keys(e).sort()).toEqual(e.turnId !== undefined ? ['body', 'seq', 'session', 'ts', 'turnId'] : ['body', 'seq', 'session', 'ts']);
    const durable = events.filter((e) => !passing(e));
    expect(durable.map((e) => e.seq)).toEqual([...durable.map((e) => e.seq)].sort((x, y) => x - y));
    expect(new Set(durable.map((e) => e.seq)).size).toBe(durable.length);
    const started = events.find((e) => e.body.t === 'turn.started')!;
    for (const d of events.filter((e) => e.body.t === 'text.delta')) expect(d.seq).toBeGreaterThanOrEqual(started.seq);
    for (const d of events.filter((e) => e.body.t === 'text.delta')) expect(d.seq).toBeLessThan(events.find((e) => e.body.t === 'text.snapshot')!.seq);
    // Addressed to the client that subscribed: another client of the hub got none of it.
    expect(hub.session(B)).toEqual([]);
    expect(hub.events.filter((e) => e.stream === 'session' && e.to === undefined)).toEqual([]);

    const [i] = admitted(w, session);
    expect(i!.inputId).toBe('xm:m-1');
    expect(i!.origin).toEqual({ kind: 'peer', principal: { id: 'external:xm-hub', labels: ['external'] }, evidence: 'device_only', via: 'xm-hub:hub', adapter: 'xm-hub' });
    expect(i!.cause).toEqual({ peer: 'xm-hub:hub', basis: 'none' });
    expect(w.gw.explain('xm:m-1')).toMatchObject({ ok: true, value: { matched: [{ bindingId: 'xm-hub:hub', agent: 'dev', sessionKey: session }], principal: 'external:xm-hub' } });
    // sessions.list says where the session is now (the announced list does not follow a change of head alone).
    await settle();
    expect(await hub.ask(B, 'sessions.list')).toEqual({ sessions: [{ id: session, title: 'Trip', state: 'idle', head: log(w, session).at(-1)!.seq }] });
  });

  it('the same inputId again (a client retrying a send it got no answer to) is one message, one turn #IN-5', async () => {
    const { w, hub } = await world();
    const session = await chat(hub);
    const first = await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'once' });
    const again = await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'once' });
    expect([first, again]).toEqual([{ inputId: 'm-1' }, { inputId: 'm-1' }]);
    await done(w, session);
    await settle();
    expect(admitted(w, session)).toHaveLength(1);
    expect(log(w, session).filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(hub.session(A).filter((e) => e.body.t === 'input.admitted')).toHaveLength(1);
  });

  it('a request is asked of the hub\'s clients when its resolver names the provider (approvals: true): session.resolve answers it as the provider, checked by the lane, and the step runs; a second answer is refused #RQ-1', async () => {
    const { w, hub } = await world();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'tool please' });
    const opened = await hub.got(A, 'request.opened');
    // What a person needs to decide, and nothing of who else could: no resolver, no harness-native suggestions or decisions.
    expect(opened.body).toEqual({ t: 'request.opened', requestId: opened.body.requestId, kind: 'tool_approval', title: 'Run a command', risk: { writes: true }, inputPreview: 'ls -la', allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true });
    await until(() => hub.session(A).some((e) => e.body.t === 'session.state' && e.body.state === 'requires_action'));
    const requestId = opened.body.requestId as string;
    expect((await hub.req(A, 'session.resolve', { session, requestId, decision: { kind: 'maybe' } })).error).toMatchObject({ code: 'invalid' });
    expect(await hub.ask(A, 'session.resolve', { session, requestId, decision: { kind: 'allow_once' } })).toEqual({});
    await hub.got(A, 'turn.completed');
    const events = hub.session(A);
    expect(events.find((e) => e.body.t === 'request.resolved')!.body).toEqual({ t: 'request.resolved', requestId, decision: { kind: 'allow_once' }, by: { kind: 'human' } });
    expect(events.filter((e) => e.body.t.startsWith('item.')).map((e) => (e.body.item as { status: string; result?: unknown }))).toEqual([
      { itemId: 'i1', type: 'command', title: 'ls -la', status: 'running', inputSummary: 'ls -la' },
      { itemId: 'i1', type: 'command', title: 'ls -la', status: 'completed', inputSummary: 'ls -la', result: { preview: 'README.md', truncated: false, isError: false } },
    ]);
    expect(events.find((e) => e.body.t === 'text.snapshot')!.body.text).toBe('decided allow_once');
    expect(log(w, session).find((e) => e.body.t === 'request.resolved')!.body).toMatchObject({ decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'external:xm-hub' } });
    // Settled once: a late or repeated answer is not taken.
    expect((await hub.req(B, 'session.resolve', { session, requestId, decision: { kind: 'deny' } })).ok).toBe(false);
    expect((await hub.req(A, 'session.resolve', { session, requestId: 'nope', decision: { kind: 'deny' } })).error).toMatchObject({ code: 'not_found' });
  });

  it('a question is asked with its questions, and session.resolve answers it with an answer decision; the answer comes back to the chat, except where a question is secret (then only that it was settled) #RQ-1', async () => {
    const { w, hub } = await world();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'ask me' });
    const opened = await hub.got(A, 'request.opened');
    expect(opened.body).toMatchObject({ kind: 'question', title: 'Two things', allowedDecisions: ['answer', 'deny'], questions: [{ id: 'color', text: 'Which color?', options: [{ label: 'blue' }, { label: 'red' }] }] });
    expect((await hub.req(A, 'session.resolve', { session, requestId: 'q1', decision: { kind: 'answer', answers: { color: 7 } } })).error).toMatchObject({ code: 'invalid' });
    await hub.ask(A, 'session.resolve', { session, requestId: 'q1', decision: { kind: 'answer', answers: { color: 'blue' } } });
    await hub.got(A, 'turn.completed');
    expect((await hub.got(A, 'request.resolved')).body).toEqual({ t: 'request.resolved', requestId: 'q1', decision: { kind: 'answer', answers: { color: 'blue' } }, by: { kind: 'human' } });
    expect(hub.session(A).find((e) => e.body.t === 'text.snapshot')!.body.text).toBe('color blue');

    // With a secret question: the harness gets the answer, the log and the hub's clients never do.
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'ask me with a pin' });
    expect((await hub.got(A, 'request.opened', 2)).body).toMatchObject({ questions: [{ id: 'color' }, { id: 'pin', text: 'The PIN?', secret: true }] });
    await hub.ask(A, 'session.resolve', { session, requestId: 'q1', decision: { kind: 'answer', answers: { color: 'red', pin: '0000' } } });
    await hub.got(A, 'turn.completed', 2);
    expect((await hub.got(A, 'request.resolved', 2)).body).toEqual({ t: 'request.resolved', requestId: 'q1', decision: null, by: { kind: 'human' } });
    expect(hub.session(A).filter((e) => e.body.t === 'text.snapshot').at(-1)!.body.text).toBe('color red');
    expect(JSON.stringify(hub.events)).not.toContain('0000');
    expect(JSON.stringify(log(w, session))).not.toContain('0000');
  });

  it('a request asked of someone else is shown with no decision to choose, and an answer from the hub is refused: the hub\'s clients never answer on another\'s behalf #RQ-1', async () => {
    // The deployment's own policy asks a person who is not the hub's principal.
    const { w, hub } = await world({ policy: { resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) } });
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'tool please' });
    const opened = await hub.got(A, 'request.opened');
    expect(opened.body).toMatchObject({ kind: 'tool_approval', title: 'Run a command', allowedDecisions: [], allowAlways: false });
    // What is approved, as written, is for whoever decides it: the title says what is asked.
    expect(opened.body).not.toHaveProperty('inputPreview');
    const requestId = opened.body.requestId as string;
    const refused = await hub.req(A, 'session.resolve', { session, requestId, decision: { kind: 'allow_once' } });
    expect(refused).toEqual({ ok: false, error: { code: 'not_eligible', message: 'this request is not asked of the hub\'s clients' } });
    expect(log(w, session).some((e) => e.body.t === 'request.resolved')).toBe(false);
    // Its own turn is still its to stop, which drops the request.
    await hub.ask(A, 'session.interrupt', { session });
    expect((await hub.got(A, 'request.resolved')).body).toMatchObject({ requestId, decision: null });
    await done(w, session);
  });

  it('session.interrupt stops the turn the hub started (turn.completed interrupted), and is fine when nothing runs; a turn someone else started is not the hub\'s to stop #CT-1', async () => {
    const { w, hub } = await world();
    const session = await chat(hub);
    expect(await hub.ask(A, 'session.interrupt', { session })).toEqual({});
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'slow one' });
    await hub.got(A, 'text.delta');
    expect(await hub.ask(A, 'session.interrupt', { session })).toEqual({});
    const end = await hub.got(A, 'turn.completed');
    expect(end.body).toMatchObject({ status: 'interrupted' });
    await until(() => hub.session(A).at(-1)?.body.state === 'idle');

    const local = await w.client();
    await local.input('S1', 'slow for the owner');
    await until(() => log(w, 'S1').some((e) => e.body.t === 'turn.started'));
    const r = await hub.req(A, 'session.interrupt', { session: 'S1' });
    expect(r).toEqual({ ok: false, error: { code: 'forbidden', message: 'the running turn was not started from the hub: only its starter or the owner stops it' } });
    expect(log(w, 'S1').some((e) => e.body.t === 'turn.completed')).toBe(false);
    await local.command({ type: 'interrupt', sessionKey: 'S1' });
    await done(w, 'S1');
  });

  it('a replay: session.subscribe answers the head and sends the durable events after fromSeq (no passing ones), then live ones; from 0 a second client draws the same chat; from the head, nothing until something new #PR-4', async () => {
    const { w, hub } = await world();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'one' });
    await hub.got(A, 'turn.completed');
    await until(() => hub.session(A).at(-1)?.body.state === 'idle');
    const live = hub.session(A);
    const head = log(w, session).at(-1)!.seq;

    expect(await hub.ask(B, 'session.subscribe', { session, fromSeq: 0 })).toEqual({ head });
    await until(() => hub.session(B).length === live.filter((e) => !passing(e)).length);
    // The same durable events, each as it was sent live.
    expect(hub.session(B)).toEqual(live.filter((e) => !passing(e)));

    // From a seq in the middle: only what came after it.
    const mid = live.find((e) => e.body.t === 'turn.started')!.seq;
    hub.gone(B);
    await until(() => status(w).subscriptions === 1);
    const before = hub.session(B).length;
    await hub.ask(B, 'session.subscribe', { session, fromSeq: mid });
    await until(() => hub.session(B).length > before);
    await settle();
    const tail = hub.session(B).slice(before);
    expect(tail.every((e) => e.seq > mid)).toBe(true);
    expect(tail).toEqual(live.filter((e) => !passing(e) && e.seq > mid));

    // From the head: nothing is replayed; the next turn comes live, deltas too, to both.
    const C = 'c3';
    expect(await hub.ask(C, 'session.subscribe', { session, fromSeq: head })).toEqual({ head });
    await settle();
    expect(hub.session(C)).toEqual([]);
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'two' });
    await hub.got(C, 'turn.completed');
    expect(types(hub.session(C)).slice(0, 5)).toEqual(['input.admitted', 'turn.started', 'session.state', 'headline', 'text.delta']);
    expect(hub.session(C).every((e) => e.seq >= head)).toBe(true);
    // Subscribing again replaces the client's subscription: no event twice.
    await hub.ask(C, 'session.subscribe', { session, fromSeq: log(w, session).at(-1)!.seq });
    expect(status(w).subscriptions).toBe(3);
    expect((await hub.req(A, 'session.subscribe', { session, fromSeq: -1 })).error).toMatchObject({ code: 'invalid' });
  });

});

describe('xm hub provider: who may read and write what', () => {
  it('only the sessions in its scopes and its own: one outside is not listed and is as if there were none; one it may only read takes no input; no agent, no session.create; an unknown method is refused #CF-10', async () => {
    const { w, hub } = await world();
    const local = await w.client();
    for (const key of ['S1', 'S2', 'T9']) await local.input(key, `into ${key}`);
    for (const key of ['S1', 'S2', 'T9']) await done(w, key);
    const session = await chat(hub);
    const listed = ((await hub.ask(A, 'sessions.list')).sessions as { id: string }[]).map((s) => s.id).sort();
    expect(listed).toEqual(['S1', 'S2', session].sort());
    // T9 is outside every scope: reading and writing answer the same as for a session that does not exist.
    for (const method of ['session.subscribe', 'session.interrupt']) {
      expect((await hub.req(A, method, { session: 'T9' })).error).toEqual((await hub.req(A, method, { session: 'no-such-session' })).error);
    }
    expect((await hub.req(A, 'session.input', { session: 'T9', inputId: 'x', text: 'hi' })).error).toEqual({ code: 'not_found', message: 'no such session' });
    expect((await hub.req(A, 'session.resolve', { session: 'T9', requestId: 'r', decision: { kind: 'deny' } })).error).toEqual({ code: 'not_found', message: 'no such session' });
    // S2: readable, not writable.
    expect((await hub.ask(A, 'session.subscribe', { session: 'S2' })).head).toBe(log(w, 'S2').at(-1)!.seq);
    expect((await hub.req(A, 'session.input', { session: 'S2', inputId: 'x', text: 'hi' })).error).toMatchObject({ code: 'forbidden' });
    expect((await hub.req(A, 'session.interrupt', { session: 'S2' })).error).toMatchObject({ code: 'forbidden' });
    expect(admitted(w, 'S2')).toHaveLength(1);
    // S1: both, as the provider; the owner's own message there reads as a message.
    await hub.ask(A, 'session.subscribe', { session: 'S1' });
    expect((await until(() => hub.session(A, 'S1').find((e) => e.body.t === 'input.admitted'))).body).toMatchObject({ inputId: expect.stringMatching(/./), input: { content: [{ type: 'text', text: 'into S1' }] } });
    await hub.ask(A, 'session.input', { session: 'S1', inputId: 'm-9', text: 'from the hub' });
    await done(w, 'S1', 2);
    expect(admitted(w, 'S1').at(-1)!.origin.principal!.id).toBe('external:xm-hub');
    // Malformed requests and methods it does not have.
    expect((await hub.req(A, 'session.input', { session: 'S1', text: 'no id' })).error).toMatchObject({ code: 'invalid' });
    expect((await hub.req(A, 'session.input', { session: 'S1', inputId: 'm', text: '   ' })).error).toMatchObject({ code: 'invalid' });
    expect((await hub.req(A, 'session.input', { session: 'S1', inputId: 'm', text: 'x', mode: 'observe' })).error).toMatchObject({ code: 'invalid' });
    expect((await hub.req(A, 'terminal.open', { pane: 'w1:p1' })).error).toMatchObject({ code: 'unknown_method' });
    expect((await hub.req(A, 'session.subscribe')).error).toMatchObject({ code: 'invalid' });

    const none = await world({ plugin: { agent: undefined, scopes: ['read:S*'] } });
    expect((await none.hub.req(A, 'session.create', {})).error).toMatchObject({ code: 'forbidden' });
  });

  it('no name makes a session but session.create: an unknown key under the hub\'s own prefix is not_found for session.interrupt, session.resolve and session.input, and is never listed; a session session.create gave out stays the hub\'s after a restart, written to or not #CF-10', async () => {
    const dir = tmp();
    const first = await world({ dir });
    const session = await chat(first.hub);
    const made = ['xm-hub:hub:never-existed', 'xm-hub:hub:00000000-0000-4000-8000-000000000000', 'xm-hub:hub:../../escape', 'xm-hub:hub:a\nb'];
    const none = { code: 'not_found', message: 'no such session' };
    for (const key of made) {
      expect((await first.hub.req(A, 'session.interrupt', { session: key })).error).toEqual(none);
      expect((await first.hub.req(A, 'session.resolve', { session: key, requestId: 'r', decision: { kind: 'deny' } })).error).toEqual(none);
      expect((await first.hub.req(A, 'session.input', { session: key, inputId: 'x', text: 'hi' })).error).toEqual(none);
      expect((await first.hub.req(A, 'session.subscribe', { session: key })).error).toEqual(none);
    }
    expect(((await first.hub.ask(A, 'sessions.list')).sessions as { id: string }[]).map((s) => s.id)).toEqual([session]);
    await first.w.stop();

    // Nothing was written to it: the restarted daemon lists it no more, and a message to it is still taken.
    const again = await world({ dir });
    expect((await again.hub.ask(A, 'sessions.list')).sessions).toEqual([]);
    for (const key of made) expect((await again.hub.req(A, 'session.interrupt', { session: key })).error).toEqual(none);
    expect((await again.hub.ask(A, 'sessions.list')).sessions).toEqual([]);
    expect(await again.hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'one' })).toEqual({ inputId: 'm-1' });
    await done(again.w, session);
    expect(((await again.hub.ask(A, 'sessions.list')).sessions as { id: string }[]).map((s) => s.id)).toEqual([session]);
    for (const key of made) expect((await again.hub.req(A, 'session.input', { session: key, inputId: 'x', text: 'hi' })).error).toEqual(none);
  });

  it('limits: text longer than maxTextChars and more than inputsPerMinute inputs are refused, nothing queued #SE-5', async () => {
    const { w, hub } = await world({ plugin: { limits: { maxTextChars: 10, inputsPerMinute: 2 } } });
    const session = await chat(hub);
    expect((await hub.req(A, 'session.input', { session, inputId: 'long', text: 'x'.repeat(11) })).error).toMatchObject({ code: 'invalid' });
    // session.create counted one; one input more, then no more this minute.
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'one' });
    expect((await hub.req(A, 'session.input', { session, inputId: 'm-2', text: 'two' })).error).toMatchObject({ code: 'rate_limited' });
    await done(w, session);
    expect(admitted(w, session).map((i) => i.inputId)).toEqual(['xm:m-1']);
  });

  it('the loop guard counts the hub\'s inputs like any outside agent\'s; personTyping says each is a person\'s message, and they start turns past the pair limit #IN-8', async () => {
    const guard = { policy: { owners: ['fake:alice'], loopGuard: { pair: { maxTurns: 1, windowMs: 60_000 } } } };
    const counted = await world({ raw: guard });
    const s1 = await chat(counted.hub);
    await counted.hub.ask(A, 'session.input', { session: s1, inputId: 'm-1', text: 'one' });
    await done(counted.w, s1);
    expect((await counted.hub.req(A, 'session.input', { session: s1, inputId: 'm-2', text: 'two' })).error).toMatchObject({ code: 'denied', message: expect.stringContaining('loop guard') });
    expect(log(counted.w, s1).filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    // The same message sent again (a client's Retry keeps its inputId) is refused again: never an ok for a message that starts nothing.
    await counted.hub.ask(A, 'session.subscribe', { session: s1, fromSeq: 0 });
    for (let i = 0; i < 2; i++) expect((await counted.hub.req(A, 'session.input', { session: s1, inputId: 'm-2', text: 'two' })).error).toMatchObject({ code: 'denied', message: expect.stringContaining('loop guard') });
    await settle();
    expect(log(counted.w, s1).filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(JSON.stringify(counted.hub.session(A))).not.toContain('m-2');

    const typing = await world({ raw: guard, plugin: { personTyping: true } });
    const s2 = await chat(typing.hub);
    for (const id of ['m-1', 'm-2', 'm-3']) {
      await typing.hub.ask(A, 'session.input', { session: s2, inputId: id, text: id });
      await done(typing.w, s2, Number(id.slice(2)));
    }
    expect(admitted(typing.w, s2).map((i) => [i.origin.kind, i.cause])).toEqual([['peer', undefined], ['peer', undefined], ['peer', undefined]]);
  });

  it('what is not a participant\'s to read never leaves: internal and operators events, debug ones, raw harness payloads and native bodies; live and replayed alike #PR-4', async () => {
    const { w, hub } = await world();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'one' });
    await hub.got(A, 'turn.completed');
    await until(() => hub.session(A).at(-1)?.body.state === 'idle');
    const before = hub.session(A).length;
    const draft = { ts: Date.now(), level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const, harness: 'claude-code', generation: 1 };
    const SECRET = 'raw-harness-payload';
    w.gw.hub.append(session, { ...draft, visibility: 'internal', audience: 'internal', body: { t: 'notice', code: 'other', message: 'internal note' } });
    w.gw.hub.append(session, { ...draft, visibility: 'operators', body: { t: 'notice', code: 'loop_guard', message: 'operators note' } });
    w.gw.hub.append(session, { ...draft, visibility: 'participants', level: 'debug', body: { t: 'notice', code: 'other', message: 'debug note' } });
    w.gw.hub.append(session, { ...draft, visibility: 'operators', body: { t: 'native', name: 'system/init' }, native: { secret: SECRET } });
    w.gw.hub.append(session, { ...draft, visibility: 'participants', body: { t: 'native', name: 'x' }, native: { secret: SECRET } });
    w.gw.hub.append(session, { ...draft, visibility: 'participants', body: { t: 'usage', usage: { secret: SECRET } } });
    w.gw.hub.append(session, { ...draft, visibility: 'participants', body: { t: 'session.bound', nativeId: SECRET } });
    w.gw.hub.append(session, { ...draft, visibility: 'participants', body: { t: 'notice', code: 'other', message: 'for the reader' }, native: { secret: SECRET } });
    const shown = await hub.got(A, 'notice');
    await settle();
    expect(hub.session(A).slice(before)).toEqual([{ session, seq: shown.seq, ts: draft.ts, body: { t: 'notice', code: 'other', message: 'for the reader' } }]);
    await hub.ask(B, 'session.subscribe', { session, fromSeq: 0 });
    await hub.got(B, 'notice');
    await settle();
    expect(hub.session(B).filter((e) => e.body.t === 'notice')).toHaveLength(1);
    const sent = JSON.stringify(hub.events);
    for (const never of [SECRET, 'internal note', 'operators note', 'debug note', '"native"', 'replyRoute', '"origin"', '"run"', '"resolver"', 'external:xm-hub', '"visibility"', '"harness"']) expect(sent).not.toContain(never);
  });
});

describe('xm hub provider: the host decides, and who asked is recorded', () => {
  it('the host that declared the external hook decides every input, told it came in through this module (endpoint xm-hub, client hub); denied, or the host away, nothing goes in #CF-10', async () => {
    const { w, hub } = await world();
    const host = await w.host({ callouts: ['external'] });
    const asked: { hook: string; args: Record<string, unknown> }[] = [];
    let verdict: Record<string, unknown> = { verdict: 'allow' };
    host.onRequest('policy', (f) => (asked.push(f as never), verdict));
    const session = await chat(hub);
    expect(await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'hello' })).toEqual({ inputId: 'm-1' });
    await done(w, session);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ hook: 'external', args: { client: 'hub', principal: 'external:xm-hub', op: 'input', sessionKey: session, id: 'xm:m-1', endpoint: 'xm-hub', content: [{ type: 'text', text: 'hello' }] } });
    expect(asked[0]!.args).not.toHaveProperty('declared');

    verdict = { verdict: 'deny', reason: 'not now' };
    expect((await hub.req(A, 'session.input', { session, inputId: 'm-2', text: 'again' })).error).toEqual({ code: 'denied', message: 'denied by the host: not now' });
    host.close();
    await until(() => w.gw.host.hostPeer() === undefined);
    expect((await hub.req(A, 'session.input', { session, inputId: 'm-3', text: 'and again' })).error).toMatchObject({ code: 'denied', message: expect.stringContaining('is not connected') });
    expect(admitted(w, session).map((i) => i.inputId)).toEqual(['xm:m-1']);
  });

  it('by (the hub user the hub says asked): recorded with the input and in the daemon\'s log, told to the deciding host, never deciding anything and never sent back to the hub\'s clients; a hub that sends none, or sends nonsense, changes nothing #ID-10', async () => {
    const { w, hub, lines } = await world();
    const host = await w.host({ callouts: ['external'] });
    const asked: { args: Record<string, unknown> }[] = [];
    host.onRequest('policy', (f) => (asked.push(f as never), { verdict: 'allow' }));

    // An older hub: no `by`. The input is as it always was.
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'one' });
    await done(w, session);
    expect(admitted(w, session)[0]!.channelContext).toEqual({ channel: 'xm-hub', client: 'hub' });
    expect(lines.some((l) => l.includes('asked by'))).toBe(false);

    // A hub with tenants stamps who asks on every relayed request.
    hub.by = { tenant: 't_home', user: 'sso:4f2a', via: 'token:my-phone' };
    const mine = await chat(hub);
    await hub.ask(A, 'session.input', { session: mine, inputId: 'm-2', text: 'tool please' });
    const opened = await hub.got(A, 'request.opened');
    await hub.ask(A, 'session.resolve', { session: mine, requestId: opened.body.requestId, decision: { kind: 'allow_once' } });
    await done(w, mine);
    const input = admitted(w, mine)[0]!;
    expect(input.channelContext).toEqual({ channel: 'xm-hub', client: 'hub', hubUser: 'sso:4f2a', hubTenant: 't_home', hubVia: 'token:my-phone' });
    // Who the daemon takes it for is unchanged: the provider's one principal, a peer, never a person.
    expect(input.origin).toEqual({ kind: 'peer', principal: { id: 'external:xm-hub', labels: ['external'] }, evidence: 'device_only', via: 'xm-hub:hub', adapter: 'xm-hub' });
    expect(asked.at(-1)!.args).toMatchObject({ principal: 'external:xm-hub', declared: 'sso:4f2a', endpoint: 'xm-hub' });
    expect(lines.some((l) => l.includes(`module xm-hub: session.create ${mine} asked by sso:4f2a (tenant t_home, via token:my-phone)`))).toBe(true);
    expect(lines.some((l) => l.includes(`module xm-hub: session.resolve ${mine} request ${String(opened.body.requestId)} asked by sso:4f2a`))).toBe(true);
    // Nothing of it goes back out: another hub user reading the session does not learn who wrote.
    expect(JSON.stringify(hub.events)).not.toContain('sso:4f2a');
    expect(JSON.stringify(hub.events)).not.toContain('t_home');

    // It is a note, not a permission: the scopes decide as before, whoever the hub says asks.
    const local = await w.client();
    await local.input('S2', 'the owner\'s own session');
    await done(w, 'S2');
    hub.by = { tenant: 't_home', user: 'fake:alice', via: 'sso' };
    expect((await hub.req(A, 'session.input', { session: 'S2', inputId: 'm-3', text: 'x' })).error).toMatchObject({ code: 'forbidden' });
    expect((await hub.req(A, 'session.subscribe', { session: 'elsewhere' })).error).toMatchObject({ code: 'not_found' });

    // Not what the protocol says: left out field by field, and the request is served all the same.
    for (const by of ['sso:someone', 7, null, [], { user: 7, tenant: { id: 'x' }, via: 'a\nb' }, { user: 'u'.repeat(300) }]) {
      hub.by = by as never;
      const key = await chat(hub);
      await hub.ask(A, 'session.input', { session: key, inputId: 'm-4', text: 'four' });
      await done(w, key);
      expect(admitted(w, key)[0]!.channelContext).toEqual({ channel: 'xm-hub', client: 'hub' });
    }
    hub.by = { user: 'sso:4f2a', workspace: 'w_work', extra: 'ignored' };
    const last = await chat(hub);
    await hub.ask(A, 'session.input', { session: last, inputId: 'm-5', text: 'five' });
    await done(w, last);
    expect(admitted(w, last)[0]!.channelContext).toEqual({ channel: 'xm-hub', client: 'hub', hubUser: 'sso:4f2a', hubWorkspace: 'w_work' });
  });
});

describe('xm hub provider: the mapping', () => {
  const base = { v: 1 as const, sessionKey: 'S', seq: 7, harness: 'h', generation: 1, visibility: 'participants' as const, ts: 5, level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const };
  const ev = (body: SessionEvent['body'], extra: Partial<SessionEvent> = {}) => ({ ...base, body, ...extra }) as SessionEvent;
  const opts = { mayResolve: () => true };

  it('an event maps to the xm session event shape field by field: nothing of an origin, a route, a run, a resolver or a usage report is carried; the same event gives the same answer #PR-4', () => {
    const route = { channel: 'lark', account: 'bot', conversationId: 'oc_1' };
    const input = { inputId: 'in-1', origin: { kind: 'human', principal: { id: 'lark:ou_1', labels: ['owner'] }, evidence: 'platform_signed', via: 'lark', adapter: 'lark-bot' }, content: [{ type: 'text', text: 'hi' }, { type: 'image', ref: 'blob:abc', mime: 'image/png', name: 'a.png' }], replyRoute: route, channelContext: { chat: 'private' } } as unknown as InputRecord;
    expect(toXmEvent(ev({ t: 'input.admitted', inputId: 'in-1', disposition: 'new_turn', principalId: 'lark:ou_1', input }), opts)).toEqual({ session: 'S', seq: 7, ts: 5, body: { t: 'input.admitted', inputId: 'in-1', disposition: 'new_turn', input: { inputId: 'in-1', content: [{ type: 'text', text: 'hi' }, { type: 'text', text: '[image a.png]' }] } } });
    expect(toXmEvent(ev({ t: 'turn.started', turnId: 't1', inputIds: ['in-1'], replyRoute: route, run: { harness: 'h', cwd: '/home/someone' } as never, owner: 'lark:ou_1', initiator: 'host' }, { turnId: 't1' }), opts)).toEqual({ session: 'S', seq: 7, ts: 5, turnId: 't1', body: { t: 'turn.started', turnId: 't1', inputIds: ['in-1'], initiator: 'host' } });
    expect(toXmEvent(ev({ t: 'turn.completed', turnId: 't1', status: 'failed', usage: { tokens: 9 }, error: { code: 'x', retryable: false, message: 'boom' } }), opts)!.body).toEqual({ t: 'turn.completed', turnId: 't1', status: 'failed', error: { code: 'x', retryable: false, message: 'boom' } });
    expect(toXmEvent(ev({ t: 'input.rejected', inputIds: ['in-1'], reason: 'lane_closed', replyRoute: route }), opts)!.body).toEqual({ t: 'input.rejected', inputIds: ['in-1'], reason: 'lane_closed' });
    const req = { t: 'request.opened' as const, requestId: 'r1', kind: 'question' as const, title: 'Which?', risk: {}, questions: [{ id: 'q', text: 'Which?', options: [{ label: 'a' }] }], suggestions: { x: 1 }, detailRef: 'blob:d', allowedDecisions: ['answer', 'deny', 'native'], allowAlways: true, defaultDeny: false, resolver: { kind: 'human' as const, principals: ['lark:ou_1'], routes: ['lark:bot:oc_1'] } };
    expect(toXmEvent(ev(req, { audience: 'approval' }), opts)!.body).toEqual({ t: 'request.opened', requestId: 'r1', kind: 'question', title: 'Which?', risk: {}, questions: [{ id: 'q', text: 'Which?', options: [{ label: 'a' }] }], allowedDecisions: ['answer', 'deny'], allowAlways: true, defaultDeny: false });
    // One the hub's clients may not answer: shown, with nothing to choose and without what it approves as written.
    expect(toXmEvent(ev(req, { audience: 'approval' }), { mayResolve: () => false })!.body).toMatchObject({ allowedDecisions: [], allowAlways: false });
    const command = { t: 'request.opened' as const, requestId: 'r2', kind: 'tool_approval' as const, title: 'Bash: rm -rf build', risk: {}, inputPreview: 'rm -rf build\n# Clean up', allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false, resolver: req.resolver };
    expect(toXmEvent(ev(command, { audience: 'approval' }), opts)!.body.inputPreview).toBe('rm -rf build\n# Clean up');
    expect(toXmEvent(ev(command, { audience: 'approval' }), { mayResolve: () => false })!.body).not.toHaveProperty('inputPreview');
    // The line written for whoever is asked is carried; an answer only for a request known to have no secret in it, and then never a secret one.
    expect(toXmEvent(ev({ ...req, resolver: { ...req.resolver, note: 'Asked because it writes outside the workspace' } }, { audience: 'approval' }), opts)!.body.resolver).toEqual({ note: 'Asked because it writes outside the workspace' });
    const answered = ev({ t: 'request.resolved', requestId: 'r1', decision: { kind: 'answer', answers: { q: 'blue', pw: 'a secret' } }, by: { kind: 'human', id: 'lark:ou_1' } });
    expect(toXmEvent(answered, opts)!.body).toEqual({ t: 'request.resolved', requestId: 'r1', decision: { kind: 'answer' }, by: { kind: 'human' } });
    expect(toXmEvent(answered, { ...opts, secretQuestions: () => new Set(['pw']) })!.body).toEqual({ t: 'request.resolved', requestId: 'r1', decision: { kind: 'answer', answers: { q: 'blue' } }, by: { kind: 'human' } });
    expect(toXmEvent(ev({ t: 'request.resolved', requestId: 'r1', decision: { kind: 'deny', message: 'ask someone by name' }, by: { kind: 'human', id: 'lark:ou_1' } }), opts)!.body).toEqual({ t: 'request.resolved', requestId: 'r1', decision: { kind: 'deny' }, by: { kind: 'human' } });
    expect(toXmEvent(ev({ t: 'request.resolved', requestId: 'r1', decision: null, by: 'runtime_cancelled' }), opts)!.body).toEqual({ t: 'request.resolved', requestId: 'r1', decision: null, by: 'runtime_cancelled' });
    // An approval asked of a person is shown whatever its visibility says, but never an internal one.
    expect(toXmEvent(ev(req, { audience: 'approval', visibility: 'operators' }), opts)).toBeDefined();
    expect(toXmEvent(ev(req, { audience: 'approval', visibility: 'internal' }), opts)).toBeUndefined();
    // Text for another audience is not chat text; context kept without a turn is not a message.
    expect(toXmEvent(ev({ t: 'text.snapshot', text: 'status', final: true }), opts)).toBeUndefined();
    expect(toXmEvent(ev({ t: 'text.snapshot', text: 'answer', final: false }, { audience: 'answer' }), opts)!.body).toEqual({ t: 'text.snapshot', text: 'answer', final: false });
    expect(toXmEvent(ev({ t: 'input.admitted', inputId: 'in-2', disposition: 'observe_only', input }), opts)).toBeUndefined();
    for (const body of [{ t: 'native', name: 'x' }, { t: 'usage', usage: {} }, { t: 'session.bound', nativeId: 'n' }, { t: 'session.snapshot', snapshot: {} }, { t: 'delivery.settled', operationId: 'o', route, result: 'delivered' }, { t: 'render.anchor', route, turnId: 't', providerMessageId: 'm' }, { t: 'topic.changed', conversation: 'lark:bot:oc_1', to: 'tp', reason: 'system' }] as SessionEvent['body'][]) {
      expect(toXmEvent(ev(body), opts)).toBeUndefined();
    }
    const e = ev({ t: 'item.completed', item: { itemId: 'i', type: 'mcp_tool', title: 'srv.tool', status: 'completed', tool: { server: 'srv', name: 'tool' } } }, { native: { raw: true } });
    expect(toXmEvent(e, opts)).toEqual(toXmEvent(e, opts));
    expect(toXmEvent(e, opts)).toEqual({ session: 'S', seq: 7, ts: 5, body: { t: 'item.completed', item: { itemId: 'i', type: 'mcp_tool', title: 'srv.tool', status: 'completed' } } });
  });
});
