import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { SessionInfo, errors, type HarnessCaps, type SessionEvent } from '@agents-io/protocol';
import { fakeHarnessCaps, type FakeTurnScript } from '@agents-io/testkit';
import { FEATURES } from '@agents-io/kernel';
import type { Lane } from '@agents-io/session';
import { ATTACH_HELP, attachHelp, runAttach } from '../src/attach.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

/*
 * What a session can do (feature `session.caps`, INVARIANTS CL-1; docs/HOSTS.md §4.18): on
 * `SessionInfo.caps` and `subscribe`'s answer, from the caps its lane probed; `client.features`;
 * `aio sessions`, `aio attach` and the chat `/status` using them.
 */

const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };

/** A turn that runs until it is stopped. */
const long: FakeTurnScript = (t) => new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }));

const settled = (w: { gw: { sessions(): SessionInfo[] } }, key: string) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle');

describe('session caps', () => {
  it('client.features lists what the daemon speaks, session.caps among it; sessions and subscribe say what a session can do once its lane probed, nothing before; the answer is the same in both and valid #CL-1 #PR-1', async () => {
    const w = await daemon();
    const c = await w.client();
    const features = await c.features();
    expect(features).toContain('session.caps');
    expect(features).toContain('client.opId');
    expect(FEATURES).toContain('session.caps');

    // Never probed since the daemon started: unknown, so left out (the client behaves as today).
    const before = await c.subscribe({ sessionKey: 's', tier: 'card' });
    expect(before.caps).toBeUndefined();
    await before.close();

    await c.input('s', 'hi');
    await settled(w, 's');
    const info = (await c.sessions()).find((s) => s.sessionKey === 's')!;
    expect(errors(SessionInfo, info)).toEqual([]);
    // The fake harness says: steer none, interrupt, approvals, questions, no resume; it stands in for a claude-code
    // instance, whose kind declares /compact (the daemon honours it), no plan mode, and it has no terminal UI of its own;
    // it switches its model per turn and says nothing about effort (feature session.config).
    expect(info.caps).toEqual({ input: 'full', readOnly: false, observed: false, steer: 'none', interrupt: true, cancelQueued: true, approvals: true, questions: true, resume: false, compact: true, plan: false, tui: 'none', available: 'ready', modelSwitch: 'turn' });
    const sub = await c.subscribe({ sessionKey: 's', tier: 'card' });
    expect(sub.caps).toEqual(info.caps);
    await sub.close();
  });

  it('a backend key gets forbidden for client.features, as for every client frame #CL-1 #PB-1', async () => {
    const w = await daemon({ raw: { backends: { alpha: {} } } });
    const { c } = await w.backend('alpha');
    await expect(c.features()).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('an older daemon that does not know client.features answers invalid_frame: the client takes it as none #CL-1', async () => {
    const w = await daemon();
    const c = await w.client();
    // What an older daemon answers to a frame type it does not know.
    const r = await c.exchange({ type: 'client.features.unknown' });
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_frame' } });
    // LocalClient.features reads invalid_frame as no features.
    const old = Object.create(c) as typeof c;
    (old as unknown as { request: (f: Record<string, unknown>) => Promise<unknown> }).request = () => Promise.resolve(r);
    expect(await old.features()).toEqual([]);
  });

  it('a harness that cannot steer or be stopped: caps say so; a steer is queued, an interrupt answered unsupported and stops nothing, with cancelQueue the queue is cleared and the turn goes on, an interrupt-mode input is queued #CL-1', async () => {
    const w = await daemon({ script: long });
    const caps: HarnessCaps = { ...fakeHarnessCaps, steer: 'none', interrupt: false };
    w.harness.probe = async () => ({ version: '0', caps });
    const c = await w.client();
    await c.input('s', 'first');
    await until(() => !!w.gw.sessions().find((s) => s.sessionKey === 's')?.turnId);
    expect(w.gw.sessionCaps('s')).toMatchObject({ steer: 'none', interrupt: false, cancelQueued: true });

    expect(await c.input('s', 'steered?', 'steer')).toMatchObject({ disposition: 'queued' });
    await expect(c.command({ type: 'interrupt', sessionKey: 's' })).rejects.toMatchObject({ code: 'unsupported' });
    expect(await c.input('s', 'stop and run me', 'interrupt')).toMatchObject({ disposition: 'queued' });
    const turn = w.gw.sessions().find((s) => s.sessionKey === 's')!.turnId;
    expect(turn).toBeDefined();
    expect(w.gw.sessions().find((s) => s.sessionKey === 's')!.queued).toBe(2);

    await c.command({ type: 'interrupt', sessionKey: 's', cancelQueue: true });
    const after = w.gw.sessions().find((s) => s.sessionKey === 's')!;
    expect(after.queued).toBe(0);
    expect(after.turnId).toBe(turn);
    const log = w.gw.hub.log.read('s', 0);
    const notes = log.flatMap((e: SessionEvent) => (e.body.t === 'notice' ? [e.body.message] : []));
    expect(notes).toEqual(expect.arrayContaining(['steer degraded to queue: unsupported', 'interrupt degraded to queue: unsupported', expect.stringMatching(/^interrupt unsupported: .*the queue was cleared, the turn goes on$/)]));
    expect(log.some((e: SessionEvent) => e.body.t === 'turn.completed')).toBe(false);
  });

  it('a session whose lane closed still says what it can do; aio sessions shows it before attention, --json prints SessionInfo[] as is #CL-1', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const gw = w.gw as unknown as { lanes: Map<string, Lane>; closeLane(key: string, lane: Lane, reason: string): Promise<void> };
    await gw.closeLane('s', gw.lanes.get('s')!, 'test');
    const info = (await c.sessions()).find((s) => s.sessionKey === 's')!;
    expect(info.live).toBe(false);
    expect(info.caps).toMatchObject({ steer: 'none', interrupt: true, input: 'full' });

    const line = (await cli(['sessions', '--socket', w.config.socketPath])).out.split('\n').find((l) => l.startsWith('s\t'))!;
    const cols = line.split('\t');
    expect(cols.at(-3)).toBe('can stop,queue');
    // Where it runs (feature session.placement) between what it can do and attention.
    expect(cols.at(-2)).toMatch(/^local:/);
    expect(cols.at(-1)).toMatch(/^attention /);
    const json = JSON.parse((await cli(['sessions', '--json', '--socket', w.config.socketPath])).out) as SessionInfo[];
    expect(json.find((s) => s.sessionKey === 's')).toEqual(info);
  });

  it('aio attach says what the session can do, leaves /steer out of /help when it cannot steer, and sends a /steer saying the daemon queues it #CL-1', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (d) => (text += d.toString()));
    const done = runAttach({ client: await w.client(), sessionKey: 's', tier: 'card', input, output, color: false });
    await until(() => text.includes('attached to s'));
    await until(() => text.includes('can: stop, approvals, questions, compact; cannot: steer (queued instead)'));
    input.write('/help\n');
    await until(() => text.includes('/interrupt'));
    expect(text).not.toMatch(/^\/steer/m);
    input.write('/steer again\n');
    await until(() => text.includes('this session cannot steer; the daemon queues it instead'));
    // Sent as a steer: the lane queues it (the caps read here could be stale).
    await until(() => text.includes('(steer: '));
    input.write('/quit\n');
    await done;
  });

  it('aio attach /help on a session that cannot be stopped keeps /interrupt --clear (the queue can still be dropped); with no caps it is the whole list #CL-1', () => {
    const help = attachHelp({ steer: 'none', interrupt: false, cancelQueued: true });
    expect(help).toContain('/interrupt --clear  drop what waits (this session cannot be stopped)');
    expect(help).not.toContain('stop the running turn');
    expect(help).not.toMatch(/^\/steer/m);
    expect(attachHelp()).toBe(ATTACH_HELP);
  });

  it('the chat /status says what the session can do, in the words aio attach uses #CL-1', async () => {
    const w = await daemon();
    const replies = () => w.chat.sent.map((s) => s.edits.at(-1)?.text ?? s.msg.text);
    await w.chat.inject({ sender: alice, text: 'hi' });
    await until(() => replies().some((t) => t?.startsWith('echo: hi')));
    await w.chat.inject({ sender: alice, text: '/status' });
    await until(() => replies().some((t) => t?.startsWith('session ')));
    expect(replies().find((t) => t?.startsWith('session '))).toContain('\ncan: stop, approvals, questions, compact; cannot: steer (queued instead)');
  });

  it('in a chat, /stop on a session whose harness cannot be stopped says so and stops nothing; /steer says the text waits behind the turn; /stop --clear says only the queue was cleared #CL-1', async () => {
    const w = await daemon({ script: long });
    w.harness.probe = async () => ({ version: '0', caps: { ...fakeHarnessCaps, interrupt: false } });
    const replies = () => w.chat.sent.map((s) => s.edits.at(-1)?.text ?? s.msg.text);
    await w.chat.inject({ sender: alice, text: 'long job' });
    await until(() => w.gw.sessions().some((s) => s.state === 'running'));
    await w.chat.inject({ sender: alice, text: '/stop' });
    await until(() => replies().some((t) => t === 'This session cannot be stopped from here (its harness takes no interrupt). /stop --clear drops what waits behind it.'));
    await w.chat.inject({ sender: alice, text: '/steer and this' });
    await until(() => replies().some((t) => t === 'This session cannot steer now: queued after the running turn.'));
    expect(w.gw.sessions().find((s) => s.state === 'running')).toMatchObject({ queued: 1 });
    // --clear drops what waits and says the turn goes on, not that it stopped.
    await w.chat.inject({ sender: alice, text: '/stop --clear' });
    await until(() => replies().some((t) => t === 'The queue is cleared; the running turn cannot be stopped from here.'));
    expect(w.gw.sessions().find((s) => s.state === 'running')).toMatchObject({ queued: 0 });
  });
});
