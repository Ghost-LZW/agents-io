import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ContentBlock } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import type { FakeTurnScript } from '@agents-io/testkit';
import { EXIT_CODES, commandHelp, errorHint, main } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon, tmp, until, type World } from './helpers.js';

/*
 * Agents first: every capability from the CLI, a machine-readable answer on each command, help an
 * agent can act on, errors that say what next. Thin commands over frames that exist (aio stop,
 * choose, plan, topic, events, machines, features, run cancel, compact, prewarm, blob, overview,
 * scopes), --json and --dry-run where they were missing, the one exit-code table.
 */

const AGENTS = { exec: { harness: 'claude-code', mode: 'task' }, chat: { harness: 'claude-code' } };

/** Echoes (a choice event as its JSON); on `hold` runs until it is stopped. */
const script: FakeTurnScript = async (t) => {
  const blocks = t.inputs.flatMap((i) => i.content) as ContentBlock[];
  const text = blocks.map((c) => (c.type === 'text' ? c.text : c.type === 'event' ? JSON.stringify(c) : '')).join(' ');
  if (text.includes('hold')) await new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }));
  t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
};

const world = (o: { declares?: Parameters<typeof daemon>[0]['declares'] } = {}) => daemon({ raw: { agents: AGENTS, defaultAgent: 'chat', topicTitles: { enabled: false } }, script, ...o });
const settled = (w: World, key: string, n = 1) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= n);
const running = (w: World, key: string) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.turnId);

describe('help an agent can act on', () => {
  it('aio <command> --help and aio help <command>: its usage lines, an example, the common options and the exit codes; an unknown name: all of it', async () => {
    const stop = await cli(['stop', '--help']);
    expect(stop.code).toBe(0);
    expect(stop.out).toMatch(/^usage:\n {2}aio stop {6}\[--session <key>\] \[--clear\]/);
    expect(stop.out).toContain('example');
    expect(stop.out).toContain('aio stop --session main --json');
    expect(stop.out).toContain(EXIT_CODES);
    expect(stop.out).not.toContain('aio serve     [--harness');
    expect((await cli(['help', 'topics'])).out).toBe(`${commandHelp('topic')}\n`);
    // Several usage blocks of one command are all there (aio run and aio run cancel).
    expect(commandHelp('run')).toMatch(/aio run {7}--agent[\s\S]*aio run {7}cancel <run id>/);
    // Two commands side by side share one description: either name prints the whole of it.
    const usageOf = (n: string) => commandHelp(n)!.split('\n\n')[0];
    expect(commandHelp('archive')).toContain('--keep-open');
    expect(commandHelp('archive')).toContain('aio unarchive');
    expect(commandHelp('unarchive')).toContain('--keep-open');
    expect(usageOf('unarchive')).toBe(usageOf('archive')); // one description, each its own example
    expect(commandHelp('model')).toContain('model_other_harness');
    expect(commandHelp('effort')).toContain('model_other_harness');
    expect(usageOf('effort')).toBe(usageOf('model'));
    // A neighbour whose own line says everything keeps its description to itself.
    expect(commandHelp('blob')).toContain('the media of aio tail items');
    expect(commandHelp('ack')).not.toContain('the media of aio tail items');
    expect(commandHelp('attach')).not.toContain('--notify: you are told');
    expect(commandHelp('watch')).toContain('watch keys: ');
    expect(commandHelp('nope')).toBeUndefined();
    expect((await cli(['help', 'nope'])).out).toMatch(/^aio: the agents-io daemon and its CLI/);
    expect((await cli(['help'])).out).toContain(EXIT_CODES);
  });

  it('an error says what to do next: a usage error points at the command\'s help, 77 at what decides it', () => {
    expect(errorHint(2, ['stop', 'x'])).toBe('(aio stop --help: its usage, an example and the exit codes)');
    expect(errorHint(2, ['--tenant', 'a', 'stop'])).toBe('(aio stop --help: its usage, an example and the exit codes)');
    expect(errorHint(2, ['nope'])).toBe('(aio help: the commands)');
    expect(errorHint(77, ['send'])).toMatch(/policy/);
    expect(errorHint(1, ['send'])).toBeUndefined();
  });

  it('usage errors exit 2 before anything connects', async () => {
    const s = ['--socket', join(tmp(), 'none.sock')];
    await expect(main(['stop', ...s, 'extra'])).rejects.toThrow(/aio stop: unexpected extra/);
    await expect(main(['choose', ...s, 'ch_1', 'x'])).rejects.toThrow(/usage: aio choose/);
    await expect(main(['topic', 'switch', ...s, 'c', 't', '--new'])).rejects.toThrow(/usage: aio topic switch/);
    await expect(main(['plan', ...s, 'maybe'])).rejects.toThrow(/usage: aio plan/);
    await expect(main(['run', 'cancel', ...s])).rejects.toThrow(/usage: aio run cancel/);
    await expect(main(['history', ...s, 'x'])).rejects.toThrow(/usage: aio history/);
    await expect(main(['blob', ...s, 'list'])).rejects.toThrow(/usage: aio blob/);
    await expect(main(['answer', ...s, 'k', 'r', '--always', '--deny'])).rejects.toThrow(/give exactly one of/);
    await expect(main(['message-ack', ...s, '--state', 'maybe'])).rejects.toThrow(/--state must be/);
  });
});

describe('thin commands over frames that exist', () => {
  it('aio stop: nothing running is exit 0; --dry-run says what it would stop and sends nothing; then it stops the turn #CL-1', async () => {
    const w = await world();
    const c = await w.client();
    const s = ['--socket', w.config.socketPath, '--session', 's'];
    await c.input('s', 'hi');
    await settled(w, 's');
    const idle = await cli(['stop', ...s, '--json']);
    expect(idle.code, idle.err).toBe(0);
    expect(JSON.parse(idle.out)).toEqual({ sessionKey: 's', stopped: false, reason: 'no_active_turn' });
    expect((await cli(['stop', ...s])).out).toBe('nothing running in s\n');

    await c.input('s', 'hold on');
    const turnId = await running(w, 's');
    const dry = await cli(['stop', ...s, '--dry-run', '--json']);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out)).toMatchObject({ dryRun: true, sessionKey: 's', known: true, turnId, wouldStop: true, wouldDrop: 0 });
    expect(w.gw.sessions().find((x) => x.sessionKey === 's')?.turnId).toBe(turnId);

    const stopped = await cli(['stop', ...s, '--json']);
    expect(stopped.code, stopped.err).toBe(0);
    expect(JSON.parse(stopped.out)).toEqual({ sessionKey: 's', stopped: true, turnId });
    await until(() => w.gw.hub.log.read('s', 0).some((e) => e.body.t === 'turn.completed' && e.body.turnId === turnId && e.body.status === 'interrupted'));
    await settled(w, 's', 2);
    // --clear with nothing running: only the queue goes, and it says so.
    const cleared = await cli(['stop', ...s, '--clear', '--json']);
    expect(cleared.code, cleared.err).toBe(0);
    expect(JSON.parse(cleared.out)).toEqual({ sessionKey: 's', stopped: false, cleared: true });
    expect((await cli(['stop', ...s, '--clear'])).out).toBe('nothing running in s; its queue dropped\n');
  });

  it('aio choose: an input carrying the choice event (as /choose in aio attach); aio events prints the log as JSON lines up to its head', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath, '--session', 's'];
    const r = await cli(['choose', ...s, 'ch_1', '2,1', '--json']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ inputId: expect.any(String), disposition: expect.any(String) });
    await settled(w, 's');
    const admitted = w.gw.hub.log.read('s', 0).find((e) => e.body.t === 'input.admitted')!.body as { input: { content: ContentBlock[] } };
    expect(admitted.input.content).toEqual([{ type: 'event', name: 'choice', data: { choiceId: 'ch_1', selected: [2, 1] } }]);

    const head = w.gw.hub.log.head('s');
    const all = await cli(['events', ...s, '--from', '0']);
    expect(all.code, all.err).toBe(0);
    const lines = all.out.trim().split('\n').map((l) => JSON.parse(l) as { seq: number; body: { t: string } });
    expect(lines.at(-1)!.seq).toBe(head);
    expect(lines.map((e) => e.body.t)).toContain('turn.completed');
    expect((await cli(['events', ...s, '--from', String(head)])).out).toBe('');
    // Without --from: the snapshot first, and that is the head.
    const snap = (await cli(['events', ...s])).out.trim().split('\n').map((l) => JSON.parse(l) as { seq: number; body: { t: string; name?: string } });
    expect(snap[0]!.body).toMatchObject({ t: 'native', name: 'agents-io.snapshot' });
    expect(snap.at(-1)!.seq).toBe(head);
  });

  it('aio features, aio machines, aio plan, aio topics; an unknown conversation is 65 with its code first', async () => {
    const w = await world({ declares: { modes: ['plan'] } });
    const c = await w.client();
    const s = ['--socket', w.config.socketPath];
    const features = await cli(['features', ...s, '--json']);
    expect(JSON.parse(features.out).features).toContain('session.config');
    expect((await cli(['features', ...s])).out.split('\n')).toContain('session.config');
    const machines = await cli(['machines', ...s, '--json']);
    expect(machines.code, machines.err).toBe(0);
    expect(JSON.parse(machines.out).machines[0]).toMatchObject({ name: 'local', self: true });
    expect((await cli(['machines', ...s])).out).toMatch(/^local {2}ready {2}/);

    await c.input('s', 'hi');
    await settled(w, 's');
    const off = await cli(['plan', ...s, '--session', 's', '--json']);
    expect(off.code, off.err).toBe(0);
    expect(JSON.parse(off.out)).toMatchObject({ mode: 'default' });
    const on = await cli(['plan', ...s, '--session', 's', 'on']);
    expect(on.code, on.err).toBe(0);
    expect(on.out).toMatch(/^plan on from the next turn/);
    expect(JSON.parse((await cli(['plan', ...s, '--session', 's', '--json'])).out)).toMatchObject({ mode: 'plan' });

    expect(JSON.parse((await cli(['topics', ...s, '--json'])).out)).toEqual([]);
    const unknown = await cli(['topic', 'switch', ...s, 'fake:default:nowhere', '--new']);
    expect(unknown.code).toBe(65);
    expect(unknown.err).toMatch(/^unknown_conversation: /);
  });

  it('aio plan on a harness without plan mode: 65, unsupported first', async () => {
    const w = await world();
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const r = await cli(['plan', '--socket', w.config.socketPath, '--session', 's', 'on']);
    expect(r.code).toBe(65);
    expect(r.err).toMatch(/^unsupported: /);
  });

  it('aio answer --always sends allow_session (what /approve <id> always sends); --json says what was sent', async () => {
    const w = await world();
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const sent = vi.spyOn(LocalClient.prototype, 'command');
    try {
      const r = await cli(['answer', '--socket', w.config.socketPath, 's', 'req_1', '--always']);
      // No such request: not answered, and it says why.
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/^aio answer: not answered: /);
      expect(sent.mock.calls.map((x) => x[0])).toContainEqual({ type: 'resolve', sessionKey: 's', requestId: 'req_1', decision: { kind: 'allow_session' } });
    } finally {
      sent.mockRestore();
    }
  });

  it('aio run --json: the end and the answer as one object; aio run cancel stops a detached run, again: exit 0 cancelled false; an unknown run 65', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const ok = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'rj', '--json', '--', 'reply', 'pong']);
    expect(ok.code, ok.err).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({ runId: 'rj', status: 'completed', exitCode: 0, answer: 'echo: reply pong' });

    const detached = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'rc', '--detach', '--json', '--', 'hold']);
    expect(detached.code, detached.err).toBe(0);
    expect(JSON.parse(detached.out)).toMatchObject({ runId: 'rc', state: 'started' });
    await running(w, 'run:rc');
    const cancel = await cli(['run', 'cancel', ...s, 'rc']);
    expect(cancel.code, cancel.err).toBe(0);
    expect(JSON.parse(cancel.out)).toEqual({ runId: 'rc', cancelled: true });
    await until(() => w.gw.hub.log.read('run:rc', 0).some((e) => e.body.t === 'turn.completed'));
    await until(() => w.gw.sessions().find((x) => x.sessionKey === 'run:rc')?.turnId === undefined);
    const again = await cli(['run', 'cancel', ...s, 'run:rc']);
    expect(again.code, again.err).toBe(0);
    expect(JSON.parse(again.out)).toEqual({ runId: 'rc', cancelled: false, reason: 'run_ended' });
    const unknown = await cli(['run', 'cancel', ...s, 'nope']);
    expect(unknown.code).toBe(65);
    expect(unknown.err).toMatch(/^unknown_run: /);
  });

  it('host commands: aio blob put / stat / get round trip; a blob not there is exit 1; aio overview, aio scopes, aio prewarm answer JSON', async () => {
    const w = await world();
    const c = await w.client();
    const s = ['--socket', w.config.socketPath];
    const dir = tmp();
    const file = join(dir, 'note.txt');
    writeFileSync(file, 'hello blob');
    const put = await cli(['blob', 'put', ...s, file, '--mime', 'text/plain']);
    expect(put.code, put.err).toBe(0);
    const { ref, size } = JSON.parse(put.out) as { ref: string; size: number };
    expect(size).toBe(10);
    expect(JSON.parse((await cli(['blob', 'stat', ...s, ref])).out)).toEqual({ size: 10 });
    const out = join(dir, 'back.txt');
    const got = await cli(['blob', 'get', ...s, ref, '-o', out]);
    expect(got.code, got.err).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('hello blob');
    const none = await cli(['blob', 'stat', ...s, `sha256:${'0'.repeat(64)}`]);
    expect(none.code).toBe(1);
    expect(none.out.trim()).toBe('null');

    const overview = await cli(['overview', ...s]);
    expect(overview.code, overview.err).toBe(0);
    expect(JSON.parse(overview.out)).toBeTypeOf('object');
    const scopes = await cli(['scopes', ...s]);
    expect(scopes.code, scopes.err).toBe(0);
    expect(JSON.parse(scopes.out)).toHaveProperty('scopes');

    // The blob's name is --blob-name: --name is every command's connection name, so put never takes it.
    expect(commandHelp('blob')).toContain('--blob-name <n>');
    expect(commandHelp('blob')).not.toMatch(/put <file \| ->.*\[--name /);
    const named = await cli(['blob', 'put', ...s, file, '--blob-name', 'note-again.txt']);
    expect(named.code, named.err).toBe(0);
    expect(JSON.parse(named.out)).toMatchObject({ ref, size: 10 });

    await c.input('s', 'hi');
    await settled(w, 's');
    const warm = await cli(['prewarm', ...s, '--session', 's']);
    expect(warm.code, warm.err).toBe(0);
    expect(JSON.parse(warm.out)).toMatchObject({ sessionKey: 's', opened: expect.any(Boolean) });

    // A session with a turn running cannot be compacted: 75, as its usage line says.
    void c.input('s', 'hold');
    await running(w, 's');
    const busy = await cli(['compact', ...s, '--session', 's']);
    expect(busy.code, busy.out).toBe(75);
    expect(await cli(['stop', ...s, '--session', 's'])).toMatchObject({ code: 0 });
    await until(() => w.gw.sessions().find((x) => x.sessionKey === 's')?.turnId === undefined);
  });
});

describe('--json and --dry-run where they were missing', () => {
  it('aio input --wait --json: one object with the admission and the turn; aio new --json; watch, wait and schedule lists as JSON', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];
    const r = await cli(['input', ...s, '--session', 's', '--wait', '--json', 'hi']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ sessionKey: 's', inputId: expect.any(String), status: 'completed', answer: 'echo: hi' });
    const plain = await cli(['input', ...s, '--session', 's', '--json', 'again']);
    expect(JSON.parse(plain.out)).toMatchObject({ sessionKey: 's', inputId: expect.any(String), disposition: expect.any(String) });
    // --input-id: a retry is the same input, acted on once.
    const first = await cli(['input', ...s, '--session', 's', '--input-id', 'in_retry_1', '--wait', '--json', 'once']);
    expect(JSON.parse(first.out)).toMatchObject({ inputId: 'in_retry_1', status: 'completed', answer: 'echo: once' });
    // A retry with --wait ends as the first call did: the turn it started, its answer and code.
    const retry = await cli(['input', ...s, '--session', 's', '--input-id', 'in_retry_1', '--wait', '--json', 'once']);
    expect(retry.code, retry.err).toBe(0);
    expect(JSON.parse(retry.out)).toMatchObject({ inputId: 'in_retry_1', disposition: 'duplicate', status: 'completed', answer: 'echo: once' });
    expect(w.gw.hub.log.read('s', 0).filter((e) => e.body.t === 'input.admitted' && (e.body as { inputId: string }).inputId === 'in_retry_1')).toHaveLength(1);

    const created = await cli(['new', ...s, '--agent', 'chat', '--json', 'hello']);
    expect(created.code, created.err).toBe(0);
    const answer = JSON.parse(created.out) as { sessionKey: string; turn: { status: string; answer: string } };
    expect(answer.sessionKey).toMatch(/^s:chat:/);
    expect(answer.turn).toMatchObject({ status: 'completed', answer: 'echo: hello' });

    expect(JSON.parse((await cli(['watch', 'list', ...s, '--json'])).out)).toEqual([]);
    expect(Array.isArray(JSON.parse((await cli(['wait', 'list', ...s, '--json'])).out))).toBe(true);
    expect(JSON.parse((await cli(['schedule', 'list', ...s, '--json'])).out)).toEqual({ schedules: [] });
  });

  it('aio archive / close --dry-run: each session as it is, nothing changed; an unknown one 65', async () => {
    const w = await world();
    const c = await w.client();
    const s = ['--socket', w.config.socketPath];
    await c.input('s', 'hi');
    await settled(w, 's');
    const dry = await cli(['archive', ...s, 's', '--dry-run', '--json']);
    expect(dry.code, dry.err).toBe(0);
    expect(JSON.parse(dry.out)).toMatchObject({ dryRun: true, command: 'archive', sessions: [{ sessionKey: 's', known: true, archived: false, state: 'idle' }] });
    expect(dry.err).toBe('dry run: nothing was changed\n');
    expect(w.gw.sessions().find((x) => x.sessionKey === 's')?.archivedAt).toBeUndefined();
    const text = await cli(['close', ...s, 's', 'nope', '--dry-run']);
    expect(text.code).toBe(65);
    expect(text.out).toBe('s: would close; now idle\nnope: not_found (aio sessions --all lists them)\n');
  });
});
