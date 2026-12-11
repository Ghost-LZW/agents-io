import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid, type ExecEv } from '@agents-io/protocol';
import type { HerdrExec } from '../src/observe/herdr.js';
import { procStat } from '../src/observe/discover.js';
import { FakeHost, startExecutor, HOST_ID, bid, input, quietLog, run, setup, tmp } from './helpers.js';
import { claudeDir, psText } from './observe/helpers.js';
import { fakeHerdr, flag, writeRegistry, writeTurn } from './pane/helpers.js';

/*
 * Decision 68: a session the host started and one it follows from a terminal a person opened are one
 * kind of session. A `claude` someone started by hand in herdr pane w1:p1 is adopted (observe-claude);
 * it exits. Like a pane session whose terminal UI exited, its binding is not closed: it becomes a
 * pane binding of the same kind, and the next message resumes the same conversation in one new
 * herdr tab, in the directory it ran in, from the home its conversation is kept in, and is typed
 * there. Through `aio-exec run` in this process against a stand-in host, a fake process list and an
 * in-process herdr whose launcher starts a stub for the terminal UI.
 */

const T = 1_796_000_000;
const SESSION = '5b1e0c2a-2222-4c2d-9e3f-0a1b2c3d4e5f';
const PID = 4002;
const B = bid('o');

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function machine(o: { kills?: [number, string][] } = {}) {
  const host = new FakeHost();
  cleanup.push(() => host.close());
  const url = await host.ready();
  const base = tmp('aio-obs-again-');
  const c = claudeDir(base);
  const claude = join(base, 'bin', 'claude');
  mkdirSync(join(base, 'bin'));
  writeFileSync(claude, '#!/bin/sh\necho "2.1.322 (Claude Code)"\n');
  chmodSync(claude, 0o755);
  // The driven instance starts Claude Code from the home the person's conversation is kept in.
  const s = setup(url, {
    harnesses: { claude: { use: 'claude-code', executable: claude, configDir: c.dir, env: {} } },
    pane: { startTimeoutMs: 1000 },
    observe: { claudeConfigDirs: [c.dir], harnesses: ['claude-code'], herdrPath: join(base, 'no-herdr') },
  });
  // claude in herdr pane w1:p1: herdr's server (50) → the pane's shell (101) → claude; `gone` once it exited.
  const proc = { gone: false };
  const ps = () =>
    psText(
      proc.gone
        ? [{ pid: 50, ppid: 1, startSec: T - 1000, command: 'herdr server' }]
        : [
            { pid: 50, ppid: 1, startSec: T - 1000, command: 'herdr server' },
            { pid: 101, ppid: 50, startSec: T - 60, command: '-zsh' },
            { pid: PID, ppid: 101, startSec: T, command: 'claude' },
          ],
    );
  c.registry(PID, { sessionId: SESSION, cwd: s.work, procStartSec: T, status: 'idle' });
  writeTurn(c.dir, s.work, SESSION, 'an earlier question', 'an earlier answer', { n: 1 });
  // A new tab's shell is this process (the in-process launcher reports `process.pid`).
  const f = fakeHerdr({ shellPid: 101, terminals: { 'term-1': 'w1:p1' }, paneProc: { 'w1:p2': { shell: process.pid } } });
  // What Claude Code does when it is started again: its registry file, then the message as its next turn.
  f.state.stub = (st) => {
    const id = flag(st.argv, '--resume') ?? flag(st.argv, '--session-id')!;
    writeRegistry(st.env.CLAUDE_CONFIG_DIR!, process.pid, id, st.cwd);
    const prompt = st.argv.includes('--') ? st.argv[st.argv.indexOf('--') + 1] : undefined;
    if (prompt !== undefined) writeTurn(st.env.CLAUDE_CONFIG_DIR!, s.work, id, prompt, `echo: ${prompt}`, { n: 2 });
  };
  const herdrExec: HerdrExec = async (p, a, t) => {
    const r = await f.exec(p, a, t);
    return r.ok ? r.stdout : undefined;
  };
  const exec = await startExecutor({
    stateDir: s.stateDir,
    configPath: s.configPath,
    log: quietLog([]),
    timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 },
    observe: { ps, scanMs: 100, herdrExec, alive: () => !proc.gone, pace: { runningMs: 20, idleMs: 40, scanMs: 100 }, inputPace: { delayMs: [10, 10, 10], receiptMs: 3000, secondMs: 300, readyEveryMs: 20, readyRepeatMs: 100, resumeMs: 400 } },
    pane: {
      exec: f.exec,
      pace: { pollMs: 20, shellMs: 400, reportMs: 3000, herdrMs: 20, runningMs: 20, idleMs: 40, moveMs: 40 },
      inputPace: { delayMs: [10, 10, 10], receiptMs: 600, secondMs: 300, readyEveryMs: 20, readyRepeatMs: 100, resumeMs: 1500 },
      // Nobody else holds the conversation (never this machine's own processes).
      held: async () => [],
      // A close's signals are recorded, never sent: SIGTERM ends the person's claude (as /exit would).
      ...(o.kills
        ? {
            alive: (pid: number) => (pid === PID ? !proc.gone : pid === process.pid),
            proc: (pid: number) => (pid === PID ? (proc.gone ? undefined : { startSec: T, command: 'claude' }) : procStat(pid)),
            kill: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => {
              o.kills!.push([pid, sig]);
              if (pid === PID) proc.gone = true;
            },
          }
        : {}),
    },
  });
  cleanup.push(() => exec.stop());
  await host.hello();
  host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  return { host, herdr: f.state, proc, c, s, exec };
}

const open = { cid: execCid.open(B, 1, 1), n: 1, op: 'open' as const, bid: B, gen: 1, he: 1, harness: 'observe-claude', resume: SESSION, run };
const turn = (n: number, turnId: string, text: string) => ({ cid: execCid.startTurn(turnId), n, op: 'startTurn' as const, bid: B, gen: 1, he: 1, turnId, inputs: [input(`in_${n}`, text)] });
const ofTurn = (evs: ExecEv[], turnId: string) => evs.filter((e) => e.e.turnId === turnId || (e.e.body as { turnId?: string }).turnId === turnId).map((e) => e.e.body);

describe('an adopted terminal agent that exited starts again like a pane session (decision 68)', () => {
  it('its binding is not closed; the next message resumes the same conversation in one new herdr tab in its directory and home, and is typed there', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));

    // The person's claude exits: the binding settles as one to start again, never closed.
    m.proc.gone = true;
    const said = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'notice' && (e.e.body as { message: string }).message.startsWith('the terminal agent exited')), 8000);
    expect(said.e.body).toMatchObject({ t: 'notice', message: `the terminal agent exited; the next message starts it again in a new herdr tab (claude --resume ${SESSION})` });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.state'));
    const rt = m.exec.runtimes.get(HOST_ID)!;
    expect(rt.journal.bindings.get(B)).toMatchObject({ harness: 'claude', nativeId: SESSION, open: { pane: { start: 'turn' }, cwd: m.s.work } });
    expect(rt.journal.bindings.get(B)!.ended).toBeUndefined();
    expect(rt.journal.panes.get(B)).toMatchObject({ again: true, hand: { server: 'default', pane: 'w1:p1', pid: PID, start: T } });
    expect(m.herdr.tabs).toEqual([]);

    // The next message from the host: accepted, one new tab in its directory running `claude --resume <id>` from its home, typed there.
    expect(await m.host.cmd(turn(2, 'turn_1', 'go on'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_1').find((b) => b.t === 'turn.completed'), 8000);
    expect(m.herdr.tabs).toEqual([expect.objectContaining({ cwd: realpathSync(m.s.work), pane: 'w1:p2' })]);
    expect(m.herdr.starts).toHaveLength(1);
    const st = m.herdr.starts[0]!;
    expect(flag(st.argv, '--resume')).toBe(SESSION);
    expect(st.argv.slice(-2)).toEqual(['--', 'go on']);
    expect(st.env.CLAUDE_CONFIG_DIR).toBe(m.c.dir);
    expect(st.cwd).toBe(realpathSync(m.s.work));
    const first = ofTurn(m.host.evs(B), 'turn_1');
    expect(first).toContainEqual({ t: 'input.consumed', inputIds: ['in_2'], turnId: 'turn_1' });
    expect(first).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'echo: go on', final: true }));
    expect(first.at(-1)).toMatchObject({ t: 'turn.completed', turnId: 'turn_1', status: 'completed' });
    // A pane binding from here; nothing of it was ever closed.
    expect(rt.journal.panes.get(B)).toMatchObject({ step: 'launch', pane: 'w1:p2', uuid: SESSION });
    expect(m.host.evs(B).filter((e) => e.closed !== undefined)).toEqual([]);
  }, 30_000);

  it('an adopted terminal agent is closed like a pane session: its process ends (SIGTERM, session.closing first), its pane is never closed (tab kept), one notice; the next message resumes it in one new herdr tab #PL-9', async () => {
    const kills: [number, string][] = [];
    const m = await machine({ kills });
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    const rt = m.exec.runtimes.get(HOST_ID)!;
    await m.host.waitFor(() => rt.journal.bindings.get(B)?.obs?.pane);

    const close = { cid: execCid.paneClose('a1'), n: 2, op: 'paneClose' as const, bid: B, gen: 1, he: 1, why: 'close' as const, by: 'me' };
    expect(await m.host.cmd(close)).toMatchObject({ ok: true, value: { state: 'closed', pane: 'w1:p1', tab: 'kept' } });
    expect(kills).toEqual([[PID, 'SIGTERM']]);
    expect(m.herdr.verbs.filter((v) => v === 'pane close' || v === 'tab close')).toEqual([]);
    expect(rt.journal.closes.get(execCid.paneClose('a1'))).toMatchObject({ why: 'close', by: 'me', pid: PID, start: T, held: { server: 'default', pane: 'w1:p1' }, done: { result: 'ended' } });
    const bodies = () => m.host.evs(B).map((e) => e.e.body);
    expect(bodies()).toContainEqual(expect.objectContaining({ t: 'session.closing', why: 'close', by: 'me', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } }));
    const said = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'notice' && (e.e.body as { message: string }).message.startsWith('ended the agent')), 8000);
    expect(said.e.body).toMatchObject({ t: 'notice', message: `ended the agent in herdr w1:p1 (asked by me); the terminal stays, it is yours; the next message starts it again in a new herdr tab (claude --resume ${SESSION})` });
    expect(m.host.evs(B).filter((e) => e.closed !== undefined)).toEqual([]);

    // The next message: the same path as after an exit, one new tab with --resume.
    expect(await m.host.cmd(turn(3, 'turn_1', 'go on'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await m.host.waitFor(() => ofTurn(m.host.evs(B), 'turn_1').find((b) => b.t === 'turn.completed'), 8000);
    expect(m.herdr.tabs).toEqual([expect.objectContaining({ pane: 'w1:p2' })]);
    expect(flag(m.herdr.starts[0]!.argv, '--resume')).toBe(SESSION);
  }, 30_000);
});
