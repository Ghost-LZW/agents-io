import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXEC_HOST_FEATURES, execCid, type ExecEv } from '@agents-io/protocol';
import { type RunningExecutor, type RunOptions } from '../src/executor.js';
import type { HerdrExec } from '../src/observe/herdr.js';
import { FakeHost, startExecutor, HOST_ID, bid, input, quietLog, run, setup, tmp } from './helpers.js';
import { claudeDir, psText } from './observe/helpers.js';
import { fakeHerdr, writeTurn } from './pane/helpers.js';
import { paneDriverFor } from '../src/pane/drivers.js';

/*
 * An adopted terminal agent in a herdr pane takes typed input (docs/design/observe-only §5.3, §5.4,
 * increment 4; INVARIANTS OV-4, HX-5), through `aio-exec run` in this process against a stand-in
 * host: a `claude` someone started by hand in herdr pane w1:p1 (a fake process list, registry file
 * and transcript; an in-process herdr whose screen the test scripts). The session declares
 * `input: "pane"`; a host turn is typed into the pane and its receipt makes the native turn the
 * host's; someone typing refuses it; an executor that dies after the Enter and starts again finds
 * the receipt in the transcript and never types the message again.
 */

const T = 1_796_000_000;
const SESSION = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
const PID = 4001;
const B = bid('o');

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function machine(o: { features?: string[]; adapterDeadlineMs?: { open: number; other: number }; startBudgetMs?: number } = {}) {
  const host = new FakeHost();
  if (o.features) host.features = o.features;
  cleanup.push(() => host.close());
  const url = await host.ready();
  const base = tmp('aio-obs-input-');
  const c = claudeDir(base);
  const s = setup(url, { observe: { claudeConfigDirs: [c.dir], harnesses: ['claude-code'], herdrPath: join(base, 'no-herdr') } });
  // claude in herdr pane w1:p1: herdr's server (50) → the pane's shell (101) → claude.
  const proc = { psFails: false, gone: false };
  const ps = () => {
    if (proc.psFails) throw new Error('ps timed out');
    if (proc.gone) return psText([{ pid: 50, ppid: 1, startSec: T - 1000, command: 'herdr server' }]);
    return psText([
      { pid: 50, ppid: 1, startSec: T - 1000, command: 'herdr server' },
      { pid: 101, ppid: 50, startSec: T - 60, command: '-zsh' },
      { pid: PID, ppid: 101, startSec: T, command: 'claude' },
    ]);
  };
  c.registry(PID, { sessionId: SESSION, cwd: s.work, procStartSec: T, status: 'idle' });
  const transcript = writeTurn(c.dir, s.work, SESSION, 'an earlier question', 'an earlier answer', { n: 1 });
  const f = fakeHerdr({ shellPid: 101, terminals: { 'term-1': 'w1:p1' } });
  const slow = { readMs: 0 };
  const herdrExec: HerdrExec = async (p, a, t) => {
    const r = await f.exec(p, a, t);
    return r.ok ? r.stdout : undefined;
  };
  const opts = (stateDir: string): RunOptions => ({
    stateDir,
    configPath: s.configPath,
    log: quietLog([]),
    timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 },
    observe: { ps, scanMs: 100, herdrExec, alive: () => !proc.gone, pace: { runningMs: 20, idleMs: 40, scanMs: 100 }, inputPace: { delayMs: [10, 10, 10], receiptMs: 3000, secondMs: 300, readyEveryMs: 20, readyRepeatMs: 100, resumeMs: 400, ...(o.startBudgetMs !== undefined ? { startBudgetMs: o.startBudgetMs } : {}) } },
    // `slowReadMs`: herdr's screen reads as slow as on a loaded machine.
    pane: { exec: async (p, a, t) => (slow.readMs && a.includes('read') ? new Promise((r) => setTimeout(r, slow.readMs)).then(() => f.exec(p, a, t)) : f.exec(p, a, t)) },
    ...(o.adapterDeadlineMs ? { adapterDeadlineMs: o.adapterDeadlineMs } : {}),
  });
  const exec = await startExecutor(opts(s.stateDir));
  let current: RunningExecutor = exec;
  cleanup.push(() => current.stop());
  await host.hello();
  host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  /** The answer Claude Code writes for what an Enter sent (the user line, an answer, its end). */
  let n = 1;
  const answers = () => (f.state.onEnter = (_pane, text) => writeTurn(c.dir, s.work, SESSION, text, `echo: ${text}`, { n: ++n }));
  answers();
  return {
    host,
    transcript,
    slow,
    herdr: f.state,
    proc,
    c,
    s,
    answers,
    exec: () => current,
    /** A crash: the state as it is on disk now goes to a new executor; this one stops without a word to the host. `input`: `observe.input` for the new one. */
    async crash(input?: 'pane' | 'none'): Promise<RunningExecutor> {
      if (input) {
        const cfg = JSON.parse(readFileSync(s.configPath, 'utf8')) as { observe: Record<string, unknown> };
        writeFileSync(s.configPath, JSON.stringify({ ...cfg, observe: { ...cfg.observe, input } }));
      }
      const copy = join(tmp('aio-obs-input-crash-'), 'state');
      cpSync(s.stateDir, copy, { recursive: true });
      await current.stop();
      current = await startExecutor(opts(copy));
      return current;
    },
  };
}

const open = { cid: execCid.open(B, 1, 1), n: 1, op: 'open' as const, bid: B, gen: 1, he: 1, harness: 'observe-claude', resume: SESSION, run };
const turn = (n: number, turnId: string, text: string) => ({ cid: execCid.startTurn(turnId), n, op: 'startTurn' as const, bid: B, gen: 1, he: 1, turnId, inputs: [input(`in_${n}`, text)] });
const ofTurn = (evs: ExecEv[], turnId: string) => evs.filter((e) => e.e.turnId === turnId || (e.e.body as { turnId?: string }).turnId === turnId).map((e) => e.e.body);

describe('an adopted terminal agent in a herdr pane takes typed input (observe-only increment 4) #OV-4', () => {
  it('declares input pane; a host turn is typed into its pane and its receipt is the host turn; someone typing refuses it; a restart after the Enter finds the receipt and never types again #HX-5', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const bound = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    expect(bound.e.body).toMatchObject({ nativeId: SESSION, observe: { input: 'pane', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' }, note: 'messages are typed into herdr default w1:p1 as you' } });
    // A host that serves no blobs: nothing could be staged, so no media is declared.
    expect((bound.e.body as { observe: { attachments?: string[] } }).observe.attachments).toEqual([]);

    // Typed into the pane: the paste, then Enter; the terminal's turn is the host's.
    expect(await m.host.cmd(turn(2, 'turn_1', 'what changed?'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_1').find((b) => b.t === 'turn.completed'));
    const first = ofTurn(m.host.evs(B), 'turn_1');
    expect(first[0]).toMatchObject({ t: 'turn.started', turnId: 'turn_1', initiator: 'host' });
    expect(first).toContainEqual({ t: 'input.consumed', inputIds: ['in_2'], turnId: 'turn_1' });
    expect(first).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'echo: what changed?', final: true }));
    expect(first.at(-1)).toMatchObject({ t: 'turn.completed', status: 'completed' });
    expect(m.herdr.sent).toEqual([{ pane: 'w1:p1', text: '\x1b[200~what changed?\x1b[201~' }]);
    expect(m.herdr.keys).toEqual([{ pane: 'w1:p1', keys: ['enter'] }]);

    // Someone is typing there: refused, nothing typed.
    m.herdr.boxes['w1:p1'] = 'their own words';
    expect(await m.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: false, error: { code: 'agent_blocked', retryable: true, message: expect.stringContaining('someone is typing in the terminal') } });
    expect(m.herdr.sent).toHaveLength(1);
    m.herdr.boxes['w1:p1'] = '';

    // The executor dies right after the Enter; Claude Code takes the message meanwhile.
    m.herdr.onEnter = () => undefined;
    expect(await m.host.cmd(turn(4, 'turn_3', 'after the restart'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => m.herdr.keys.length === 2);
    const seen = Math.max(...m.host.evs(B).map((e) => e.x));
    const again = await m.crash();
    writeTurn(m.c.dir, m.s.work, SESSION, 'after the restart', 'echo: after the restart', { n: 9 });
    await m.host.hello(2);
    m.host.send({ t: 'resume', acks: { [B]: seen }, racks: {}, bindings: { [B]: 'keep' }, jidKnown: true, syncN: 2 });
    const link2 = () => m.host.link.frames.filter((f) => f.t === 'ev' && f.bid === B) as ExecEv[];
    await m.host.waitFor(() => ofTurn(link2(), 'turn_3').find((b) => b.t === 'turn.completed'));
    const after = ofTurn(link2(), 'turn_3');
    expect(after).toContainEqual({ t: 'input.consumed', inputIds: ['in_4'], turnId: 'turn_3' });
    expect(after).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'echo: after the restart', final: true }));
    expect(after.filter((b) => b.t === 'turn.completed')).toEqual([expect.objectContaining({ turnId: 'turn_3', status: 'completed' })]);
    // Never typed again: one paste and one Enter for it, before the crash.
    await new Promise((r) => setTimeout(r, 300));
    expect(m.herdr.sent.map((x) => x.text)).toEqual(['\x1b[200~what changed?\x1b[201~', '\x1b[200~after the restart\x1b[201~']);
    expect(m.herdr.keys).toHaveLength(2);
    expect(again.runtimes.get(HOST_ID)!.journal.bindings.get(B)!.inputs.get('turn_3')).toMatchObject({ step: 'entered', res: { state: 'accepted' } });
  }, 30_000);

  it('a restart with typed input turned off still ends a delivery the journal holds open (never typed again, the binding not left busy)', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    // The executor dies right after the Enter; nothing reaches the transcript.
    m.herdr.onEnter = () => undefined;
    expect(await m.host.cmd(turn(2, 'turn_1', 'lost on the way'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => m.herdr.keys.length === 1);
    const seen = Math.max(...m.host.evs(B).map((e) => e.x));
    await m.crash('none');
    await m.host.hello(2);
    m.host.send({ t: 'resume', acks: { [B]: seen }, racks: {}, bindings: { [B]: 'keep' }, jidKnown: true, syncN: 2 });
    const link2 = () => m.host.link.frames.filter((f) => f.t === 'ev' && f.bid === B) as ExecEv[];
    await m.host.waitFor(() => ofTurn(link2(), 'turn_1').find((b) => b.t === 'turn.completed'));
    expect(ofTurn(link2(), 'turn_1').filter((b) => b.t === 'turn.completed')).toEqual([expect.objectContaining({ status: 'ambiguous', error: expect.objectContaining({ code: 'delivery_unconfirmed' }) })]);
    // Read only now: the declaration says so, a next input is refused, nothing more was typed.
    const bound = await m.host.waitFor(() => link2().find((e) => e.e.body.t === 'session.bound'));
    expect(bound.e.body).toMatchObject({ observe: { input: 'none' } });
    expect(await m.host.cmd({ ...turn(3, 'turn_2', 'next'), cid: execCid.startTurn('turn_2') })).toMatchObject({ ok: false, error: { code: 'input_unavailable' } });
    expect(m.herdr.sent).toHaveLength(1);
    expect(m.herdr.keys).toHaveLength(1);
  }, 30_000);

  it('an image is staged into the binding\'s attachments directory and typed as for a pane-hosted session; the terminal agent\'s exit removes it', async () => {
    const m = await machine({ features: ['respond', EXEC_HOST_FEATURES.blobs] });
    const png = Buffer.from('png-observed-payload');
    const ref = `sha256:${createHash('sha256').update(png).digest('hex')}`;
    m.host.link.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { t?: string; reqId?: string; ref?: string };
      if (msg.t !== 'blob.chunk.get' || !msg.reqId || msg.ref !== ref) return;
      m.host.send({ t: 'blob.chunk', reqId: msg.reqId, ref, offset: 0, totalSize: png.length, mime: 'image/png', name: 'shot.png', dataBase64: png.toString('base64'), eof: true } as never);
    });
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const bound = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    // What typed input stages is declared, so a client offers attachments here as for a pane-hosted session (CL-1).
    expect(bound.e.body).toMatchObject({ observe: { input: 'pane', attachments: ['image', 'file', 'audio'] } });

    const withImage = { ...turn(2, 'turn_1', 'see this'), inputs: [{ ...input('in_2', 'see this'), content: [{ type: 'text' as const, text: 'see this' }, { type: 'image' as const, ref, mime: 'image/png', name: 'shot.png' }] }] };
    expect(await m.host.cmd(withImage)).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_1').find((b) => b.t === 'turn.completed'));
    const dir = join(m.s.stateDir, 'session-files', 'attachments', B);
    const staged = readdirSync(dir);
    expect(staged).toHaveLength(1);
    const path = join(dir, staged[0]!);
    expect(readFileSync(path)).toEqual(png);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(m.herdr.sent).toEqual([{ pane: 'w1:p1', text: `\x1b[200~see this\n\n[Attached image (image/png): ${path}]\x1b[201~` }]);
    expect(m.herdr.keys).toEqual([{ pane: 'w1:p1', keys: ['enter'] }]);
    expect(ofTurn(m.host.evs(B), 'turn_1').at(-1)).toMatchObject({ t: 'turn.completed', status: 'completed' });

    // The terminal agent exits: nothing reads what was staged for it any more.
    m.proc.gone = true;
    await m.host.waitFor(() => !existsSync(dir));
  }, 30_000);

  it('a scan that fails refuses a turn as retryable agent_blocked, nothing typed; once it answers, the input is typed', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    m.proc.psFails = true;
    expect(await m.host.cmd(turn(2, 'turn_1', 'during the scan failure'))).toMatchObject({
      ok: false,
      error: { code: 'agent_blocked', retryable: true, message: expect.stringMatching(/could not check .* right now \(the scan of terminal agents failed\); nothing was typed/) },
    });
    expect(m.herdr.sent).toEqual([]);
    m.proc.psFails = false;
    expect(await m.host.cmd({ ...turn(3, 'turn_2', 'after it passed'), cid: execCid.startTurn('turn_2') })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_2').find((b) => b.t === 'turn.completed'));
    expect(m.herdr.sent).toEqual([{ pane: 'w1:p1', text: '\x1b[200~after it passed\x1b[201~' }]);
  }, 30_000);

  it('herdr not answering for its pane keeps it (herdrStale) and refuses a turn as retryable agent_blocked (no doubled "read only:"), nothing typed; once it answers, the input is typed', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    m.herdr.running = false;
    const r = await m.host.cmd(turn(2, 'turn_1', 'during the herdr outage'));
    expect(r).toMatchObject({ ok: false, error: { code: 'agent_blocked', retryable: true, message: expect.stringMatching(/herdr did not/) } });
    expect(JSON.stringify(r)).not.toMatch(/read only:.*read only:/);
    expect(m.herdr.sent).toEqual([]);
    m.herdr.running = true;
    expect(await m.host.cmd({ ...turn(3, 'turn_2', 'after it passed'), cid: execCid.startTurn('turn_2') })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_2').find((b) => b.t === 'turn.completed'));
    expect(m.herdr.sent).toEqual([{ pane: 'w1:p1', text: '\x1b[200~after it passed\x1b[201~' }]);
  }, 30_000);

  it('a turn typed into a terminal pane gets the open deadline: a pane too slow to type into is refused as agent_blocked (nothing typed, retryable), never an unknown outcome', async () => {
    // Scaled down from the real ones (10 s other, 45 s open; typed input's budget 6 s, a herdr taking 12 s).
    const m = await machine({ adapterDeadlineMs: { open: 6000, other: 300 }, startBudgetMs: 500 });
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const bound = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    expect(bound.e.body).toMatchObject({ observe: { input: 'pane' } });
    m.slow.readMs = 900;
    const r = await m.host.cmd(turn(2, 'turn_1', 'while the machine is loaded'));
    expect(r).toMatchObject({ ok: false, error: { code: 'agent_blocked', retryable: true, message: expect.stringContaining('nothing was typed') } });
    expect(ofTurn(m.host.evs(B), 'turn_1').filter((b) => b.t === 'turn.completed')).toEqual([]);
    expect(m.herdr.sent).toHaveLength(0);
    // Fast again: the next try is typed.
    m.slow.readMs = 0;
    expect(await m.host.cmd(turn(3, 'turn_2', 'again'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(m.herdr.sent).toHaveLength(1);
  }, 30_000);

  it('a model or effort chosen for it is typed into its pane as its own slash command before the next message; the run it was opened with is taken as it is (nothing typed for the agent default); it declares the paneCaps of a terminal agents-io started #PL-4 #OV-4', async () => {
    const m = await machine();
    // Claude Code's answer to a slash command: its record and its output; a message: a turn.
    let n = 1;
    m.herdr.onEnter = (_pane, text) => {
      const cmd = /^(\/[a-z]+)(?: (.*))?$/.exec(text);
      if (!cmd) return void writeTurn(m.c.dir, m.s.work, SESSION, text, `echo: ${text}`, { n: ++n });
      const ts = new Date().toISOString();
      const k = ++n;
      const line = (content: string, u: string) => JSON.stringify({ type: 'user', message: { role: 'user', content }, uuid: u, timestamp: ts, sessionId: SESSION, cwd: m.s.work, isSidechain: false, entrypoint: 'cli' });
      appendFileSync(m.transcript, `${line(`<command-name>${cmd[1]}</command-name>`, `u-${k}-cmd`)}\n${line(`<local-command-stdout>Set ${cmd[1]!.slice(1)} to ${cmd[2]}</local-command-stdout>`, `u-${k}-out`)}\n`);
    };
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const bound = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    // What a terminal agents-io started declares (paneDriver terminalCaps): one kind of session (decision 68).
    expect((bound.e.body as { observe: { paneCaps?: unknown } }).observe.paneCaps).toEqual(paneDriverFor('claude-code')!.terminalCaps());
    const sent = () => m.herdr.sent.map((x) => x.text.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', ''));
    const withRun = (n: number, turnId: string, text: string, r: Record<string, string>) => ({ ...turn(n, turnId, text), run: { ...run, ...r } });

    // The run it was opened with (the agent's default, not what the terminal runs): taken as it is, nothing typed for it.
    expect(await m.host.cmd(withRun(2, 'turn_1', 'first', {}))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_1').find((b) => b.t === 'turn.completed'));
    expect(sent()).toEqual(['first']);

    // A model and effort chosen in the chat: typed before the message, each confirmed and entered.
    expect(await m.host.cmd(withRun(3, 'turn_2', 'second', { model: 'claude-opus-4', effort: 'high' }))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_2').find((b) => b.t === 'turn.completed'));
    expect(sent()).toEqual(['first', '/model claude-opus-4', '/effort high', 'second']);
    expect(ofTurn(m.host.evs(B), 'turn_2')).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'echo: second', final: true }));

    // The same run again: nothing more typed but the message.
    expect(await m.host.cmd(withRun(4, 'turn_3', 'third', { model: 'claude-opus-4', effort: 'high' }))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_3').find((b) => b.t === 'turn.completed'));
    expect(sent()).toEqual(['first', '/model claude-opus-4', '/effort high', 'second', 'third']);

    // A gateway's model with its context window marker, as Claude Code takes it (`/model gemini-4-neon[1m]`).
    expect(await m.host.cmd(withRun(5, 'turn_4', 'fourth', { model: 'gemini-4-neon[1m]', effort: 'high' }))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_4').find((b) => b.t === 'turn.completed'));
    expect(sent()).toEqual(['first', '/model claude-opus-4', '/effort high', 'second', 'third', '/model gemini-4-neon[1m]', 'fourth']);
  }, 30_000);

  it('the applyRun command types a model, effort or mode chosen from here into its idle pane at once, without a message; a pane that is busy defers it (typed before the next message as before); only to an executor that lists run.apply #PL-4 #OV-4', async () => {
    const m = await machine();
    expect((await m.host.hello()).exec?.features).toEqual(expect.arrayContaining(['run.apply', 'resume.carry']));
    let n = 1;
    let quiet = false;
    m.herdr.onEnter = (_pane, text) => {
      const cmd = /^(\/[a-z]+)(?: (.*))?$/.exec(text);
      if (!cmd) return quiet ? undefined : void writeTurn(m.c.dir, m.s.work, SESSION, text, `echo: ${text}`, { n: ++n });
      const ts = new Date().toISOString();
      const k = ++n;
      const line = (content: string, u: string) => JSON.stringify({ type: 'user', message: { role: 'user', content }, uuid: u, timestamp: ts, sessionId: SESSION, cwd: m.s.work, isSidechain: false, entrypoint: 'cli' });
      appendFileSync(m.transcript, `${line(`<command-name>${cmd[1]}</command-name>`, `u-${k}-cmd`)}\n${line(`<local-command-stdout>Set ${cmd[1]!.slice(1)} to ${cmd[2]}</local-command-stdout>`, `u-${k}-out`)}\n`);
    };
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    const sent = () => m.herdr.sent.map((x) => x.text.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', ''));
    const apply = (n: number, r: Record<string, string>) => ({ cid: execCid.applyRun(`a${n}`), n, op: 'applyRun' as const, bid: B, gen: 1, he: 1, run: r });

    // Idle: typed at once, no message.
    expect(await m.host.cmd(apply(2, { model: 'claude-opus-4', effort: 'high' }))).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(sent()).toEqual(['/model claude-opus-4', '/effort high']);
    // The same again: nothing more is typed.
    expect(await m.host.cmd(apply(3, { model: 'claude-opus-4', effort: 'high' }))).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(sent()).toEqual(['/model claude-opus-4', '/effort high']);

    // A message in flight (its receipt never comes): the change is deferred, nothing typed, and typed before the next message as before.
    quiet = true;
    expect(await m.host.cmd(turn(4, 'turn_1', 'first'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(await m.host.cmd(apply(5, { model: 'claude-sonnet-4' }))).toMatchObject({ ok: true, value: { state: 'deferred' } });
    expect(sent()).toEqual(['/model claude-opus-4', '/effort high', 'first']);
    // A binding that is not there: refused, nothing typed.
    expect(await m.host.cmd({ ...apply(2, { model: 'x' }), bid: bid('z') })).toMatchObject({ ok: false, error: { code: 'input_unavailable' } });
  }, 30_000);

  it('a model chosen for it before its first message from here is typed into its pane before that message (decision 68: one kind of terminal session) #PL-4 #OV-4', async () => {
    const m = await machine();
    let n = 1;
    m.herdr.onEnter = (_pane, text) => {
      if (!text.startsWith('/')) writeTurn(m.c.dir, m.s.work, SESSION, text, `echo: ${text}`, { n: ++n });
    };
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const bound = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    expect(bound.e.body).toMatchObject({ observe: { input: 'pane', paneCaps: { modelSwitch: 'turn', effortSwitch: 'turn' } } });
    const sent = () => m.herdr.sent.map((x) => x.text.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', ''));
    expect(await m.host.cmd({ ...turn(2, 'turn_1', 'first'), run: { ...run, model: 'claude-opus-4' } })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_1').find((b) => b.t === 'turn.completed'));
    expect(sent()).toEqual(['/model claude-opus-4', 'first']);
  }, 30_000);
});
