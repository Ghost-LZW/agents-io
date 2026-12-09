import { mkdirSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent, HarnessSession } from '@agents-io/protocol';
import { Discovery } from '../../src/observe/discover.js';
import { Observer } from '../../src/observe/observer.js';
import { OBSERVE_CURSOR_OPTION, OBSERVE_REOPEN_OPTION, ObserveHarness, type ObsCursor } from '../../src/observe/session.js';
import { claudeDir, fixture, psText, tmp, type FakeProc } from './helpers.js';

/*
 * herdr, read directly (docs/design/observe-only §3.2 step 2a, increment 1c), against a fake `herdr`
 * binary (`observe.herdrPath`): a script that prints fixed JSON envelopes from a state file and
 * records every argv it was run with. herdr says which server and pane a terminal agent runs in (its
 * pane's shell pid on the agent's ancestor chain), its state, and the session its integration saw.
 */

const T = 1_796_000_000;
const A = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
const B = '7c2f1d3b-2222-4d3e-8f40-1b2c3d4e5f60';
const CWD = '/home/dev/src/app';
const run = { harness: 'observe-claude', model: '', profile: 'default' };

interface FakeState {
  answer?: boolean;
  servers: { name: string; default?: boolean }[];
  agents: Record<string, unknown[]>;
  panes: Record<string, unknown[]>;
  shells: Record<string, number>;
  workspaces?: Record<string, unknown[]>;
  tabs?: Record<string, unknown[]>;
}

/** A fake `herdr`: `session list --json`, `[--session <s>] agent list | pane list | pane process-info --pane <id>`. */
function fakeHerdr(dir: string, state: FakeState) {
  const statePath = join(dir, 'herdr-state.json');
  const callsPath = join(dir, 'herdr-calls.jsonl');
  const bin = join(dir, 'herdr');
  const write = (s: FakeState) => writeFileSync(statePath, JSON.stringify(s));
  write(state);
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(argv) + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8'));
if (s.answer === false) process.exit(1);
let server = 'default';
const a = [...argv];
if (a[0] === '--session') { server = a[1]; a.splice(0, 2); }
const out = (result) => process.stdout.write(JSON.stringify({ id: 'cli:1', result }));
const cmd = a.slice(0, 2).join(' ');
if (cmd === 'session list') process.stdout.write(JSON.stringify({ sessions: s.servers.map((x) => ({ name: x.name, default: !!x.default, running: true, session_dir: '/x', socket_path: '/x/sock' })) }));
else if (cmd === 'agent list') out({ type: 'agent_list', agents: s.agents[server] || [] });
else if (cmd === 'pane list') out({ type: 'pane_list', panes: s.panes[server] || [] });
else if (cmd === 'pane process-info') out({ type: 'pane_process_info', process_info: { pane_id: a[3], shell_pid: s.shells[server + ' ' + a[3]], foreground_process_group_id: 1, foreground_processes: [{ pid: 9, name: 'vim', argv0: 'vim', argv: ['vim', 'secret.txt'], cmdline: 'vim secret.txt', cwd: '/x' }] } });
else if (cmd === 'workspace list') { if (s.workspaces) out({ type: 'workspace_list', workspaces: s.workspaces[server] || [] }); else process.exit(2); }
else if (cmd === 'tab list') { if (s.tabs) out({ type: 'tab_list', tabs: s.tabs[server] || [] }); else process.exit(2); }
else process.exit(2);
`,
  );
  chmodSync(bin, 0o755);
  const calls = (): string[][] => {
    try {
      return readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
    } catch {
      return [];
    }
  };
  return { bin, calls, set: write };
}

/** An agent row as herdr's `agent list` prints it (title fields included: they must never be kept). */
const agent = (pane: string, o: { status?: string; terminal?: string; revision?: number; seq?: number; session?: { kind: string; value: string } } = {}) => ({
  pane_id: pane,
  terminal_id: o.terminal ?? `t-${pane}`,
  workspace_id: 'w1',
  tab_id: 't1',
  revision: o.revision ?? 1,
  agent: 'claude',
  agent_status: o.status ?? 'working',
  cwd: CWD,
  foreground_cwd: CWD,
  focused: false,
  state_change_seq: o.seq ?? o.revision ?? 3,
  completion_seq: 1,
  title: 'a title from the conversation',
  terminal_title: 'claude: a title from the conversation',
  terminal_title_stripped: 'a title from the conversation',
  ...(o.session ? { agent_session: { agent: 'claude', ...o.session, source: 'integration' } } : {}),
});

/** herdr (server pid 50) → a pane shell → claude; an editor beside it holds no pane. */
const procs = (rows: { shell: number; claude: number }[]): FakeProc[] => [
  { pid: 50, ppid: 1, startSec: T - 1000, command: 'herdr server' },
  ...rows.flatMap((r) => [
    { pid: r.shell, ppid: 50, startSec: T - 60, command: '-zsh' },
    { pid: r.claude, ppid: r.shell, startSec: T, command: 'claude' },
    { pid: r.claude + 1, ppid: r.claude, startSec: T + 5, command: 'vim notes.txt' },
  ]),
];

let stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.reverse()) await s().catch(() => undefined);
  stops = [];
});

function machine(state: FakeState, rows: { shell: number; claude: number }[], registry: Record<number, string | undefined>) {
  const base = tmp();
  const c = claudeDir(base);
  for (const [pid, id] of Object.entries(registry)) if (id) c.registry(Number(pid), { sessionId: id, cwd: CWD, procStartSec: T, status: 'busy' });
  for (const id of [A, B]) c.transcript(CWD, id, readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('\n').filter(Boolean).slice(0, 10).map((l) => JSON.parse(l)));
  const h = fakeHerdr(base, state);
  const ps = () => psText(rows.length ? procs(rows) : []);
  return { base, c, h, opts: { claudeConfigDirs: [c.dir], ps, herdrPath: h.bin } };
}

describe('herdr, read directly (observe-only §3.2 step 2a, 1c)', () => {
  it('binds a pane by its shell pid on the agent’s ancestor chain (an editor holding the foreground does not matter), with server and pane id; no title, no foreground argv #OV-8 #OV-9 #OV-10', async () => {
    const m = machine({ servers: [{ name: 'default', default: true }], agents: { default: [agent('w1:p1', { status: 'working' })] }, panes: {}, shells: { 'default w1:p1': 101 } }, [{ shell: 101, claude: 4001 }], { 4001: A });
    const d = new Discovery(m.opts);
    const [l] = await d.scan();
    expect(l!.entry).toMatchObject({ nativeId: A, bound: true, where: { mux: 'herdr', server: 'default', pane: 'w1:p1' }, state: 'running', input: 'none' });
    const wire = JSON.stringify(l!.entry);
    expect(wire).not.toMatch(/title|secret|vim/);
    // Only this machine's herdr, only reads (#OV-9, #OV-10: no screen, no keys).
    for (const argv of m.h.calls()) {
      expect(argv).not.toContain('--machine');
      expect(argv).not.toContain('--remote');
      const sub = argv[0] === '--session' ? argv.slice(2) : argv;
      expect(['session list', 'agent list', 'pane list', 'pane process-info', 'workspace list', 'tab list']).toContain(sub.slice(0, 2).join(' '));
    }
    // A second scan with the same revision asks no process-info again.
    const before = m.h.calls().filter((a) => a.includes('process-info')).length;
    await d.scan();
    expect(m.h.calls().filter((a) => a.includes('process-info')).length).toBe(before);
  });

  it('two servers with the same pane id stay apart; an agent herdr has not detected gets its pane through pane list, without herdr state #OV-9', async () => {
    const m = machine(
      {
        servers: [{ name: 'default', default: true }, { name: 'work' }],
        agents: { default: [agent('w1:p1', { status: 'blocked' })], work: [] },
        panes: { work: [{ ...agent('w1:p1'), agent: null, agent_status: 'unknown' }] },
        shells: { 'default w1:p1': 101, 'work w1:p1': 201 },
      },
      [
        { shell: 101, claude: 4001 },
        { shell: 201, claude: 5001 },
      ],
      { 4001: A, 5001: B },
    );
    const list = await new Discovery(m.opts).scan();
    const byId = new Map(list.map((l) => [l.entry.nativeId, l.entry]));
    expect(byId.get(A)).toMatchObject({ where: { mux: 'herdr', server: 'default', pane: 'w1:p1' }, state: 'requires_action' });
    expect(byId.get(B)).toMatchObject({ where: { mux: 'herdr', server: 'work', pane: 'w1:p1' }, state: 'running' });
    expect(m.h.calls().some((a) => a[0] === '--session' && a[1] === 'work' && a[2] === 'pane' && a[3] === 'list')).toBe(true);
  });

  it('agent_status: idle and done are idle, blocked is requires_action; the integration’s session id is explicit, below a live registry file', async () => {
    const state = (status: string, session?: { kind: string; value: string }) => ({ servers: [{ name: 'default', default: true }], agents: { default: [agent('w1:p1', { status, revision: Math.random(), ...(session ? { session } : {}) })] }, panes: {}, shells: { 'default w1:p1': 101 } });
    const m = machine(state('idle'), [{ shell: 101, claude: 4001 }], {});
    const d = new Discovery(m.opts);
    // No registry file: herdr's session id binds it.
    m.h.set(state('done', { kind: 'id', value: B }));
    expect((await d.scan())[0]!.entry).toMatchObject({ nativeId: B, bound: true, state: 'idle' });
    m.h.set(state('idle', { kind: 'id', value: B }));
    expect((await d.scan())[0]!.entry.state).toBe('idle');
    // A live registry file wins over herdr's id.
    m.c.registry(4001, { sessionId: A, cwd: CWD, procStartSec: T, status: 'idle' });
    m.h.set(state('blocked', { kind: 'id', value: B }));
    expect((await d.scan())[0]!.entry).toMatchObject({ nativeId: A, state: 'requires_action' });
  });

  it('herdr missing or failing: no error, a bare herdr pane, input none, with the note #OV-9', async () => {
    const m = machine({ answer: false, servers: [], agents: {}, panes: {}, shells: {} }, [{ shell: 101, claude: 4001 }], { 4001: A });
    const [l] = await new Discovery(m.opts).scan();
    expect(l!.entry).toMatchObject({ bound: true, where: { mux: 'herdr' }, input: 'none', note: 'herdr did not answer' });
    expect(l!.entry.where.pane).toBeUndefined();
    const [l2] = await new Discovery({ ...m.opts, herdrPath: join(m.base, 'no-such-herdr') }).scan();
    expect(l2!.entry.note).toBe('herdr did not answer');
  });

  it('an adopted session: session.bound carries the pane; blocked opens one choiceless request, resolved when it ends; a deny sends nothing; a pane move re-emits session.bound #OV-3 #OV-10', async () => {
    const st = (status: string, pane = 'w1:p1', revision = 1): FakeState => ({ servers: [{ name: 'default', default: true }], agents: { default: [agent(pane, { status, revision, terminal: 't-1' })] }, panes: {}, shells: { [`default ${pane}`]: 101 } });
    const m = machine(st('working'), [{ shell: 101, claude: 4001 }], { 4001: A });
    const observer = new Observer({ ...m.opts, scanMs: 30 });
    const harness = new ObserveHarness({ name: 'observe-claude', observer, pace: { runningMs: 10, idleMs: 20, scanMs: 30 }, alive: () => true });
    stops.push(() => harness.dispose());
    const s = await harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: A });
    const evs = reader(s);
    await evs.until((e) => e.some((x) => x.body.t === 'turn.started'));
    expect(evs.all[0]!.body).toMatchObject({ t: 'session.bound', observe: { where: 'herdr default w1:p1', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' }, input: 'none' } });

    m.h.set(st('blocked', 'w1:p1', 2));
    const opened = await evs.until((e) => e.filter((x) => x.body.t === 'request.opened'));
    expect(opened[0]!.body).toMatchObject({ kind: 'question', allowedDecisions: [], questions: [{ id: 'blocked', text: expect.stringContaining('herdr default w1:p1') }] });
    // Named by herdr's state_change_seq: the same blocked period keeps its id across an executor restart.
    expect((opened[0]!.body as { requestId: string }).requestId).toMatch(/:s2$/);
    await s.respond((opened[0]!.body as { requestId: string }).requestId, { kind: 'deny' } as never);
    await new Promise((r) => setTimeout(r, 150));
    expect(evs.all.filter((x) => x.body.t === 'request.opened')).toHaveLength(1);
    expect(m.h.calls().every((a) => !a.some((x) => /send|read|prompt|keys/.test(x)))).toBe(true);

    m.h.set(st('idle', 'w1:p1', 3));
    await evs.until((e) => e.some((x) => x.body.t === 'request.resolved'));
    // The pane moved to another workspace: same process, new pane id.
    m.h.set(st('idle', 'w2:p1', 4));
    const moved = await evs.until((e) => e.filter((x) => x.body.t === 'session.bound' && (x.body as any).observe?.pane?.id === 'w2:p1'));
    expect(moved).toHaveLength(1);
    expect(evs.all.filter((x) => x.body.t === 'turn.completed')).toHaveLength(0);
    await s.close('test');
  });
});

describe('a blocked period across an executor restart (observe-only §6)', () => {
  it('reopened while still blocked: no second request; reopened after it ended: the open one is resolved #OV-6', async () => {
    const st = (status: string, revision: number): FakeState => ({ servers: [{ name: 'default', default: true }], agents: { default: [agent('w1:p1', { status, revision, terminal: 't-1' })] }, panes: {}, shells: { 'default w1:p1': 101 } });
    const m = machine(st('working', 1), [{ shell: 101, claude: 4001 }], { 4001: A });
    const start = () => {
      const observer = new Observer({ ...m.opts, scanMs: 30 });
      const harness = new ObserveHarness({ name: 'observe-claude', observer, pace: { runningMs: 10, idleMs: 20, scanMs: 30 }, alive: () => true });
      stops.push(() => harness.dispose());
      return harness;
    };
    const s = await start().open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: A });
    const evs = reader(s);
    await evs.until((e) => e.some((x) => x.body.t === 'turn.started'));
    m.h.set(st('blocked', 2));
    const [opened] = await evs.until((e) => e.filter((x) => x.body.t === 'request.opened'));
    const requestId = (opened!.body as { requestId: string }).requestId;
    const cursor = (evs.all.at(-1)!.native as { obs: ObsCursor }).obs;
    expect(cursor.blocked).toEqual({ requestId, turnId: expect.any(String) });
    await s.close('test');

    // Restarted, still blocked: the same id (the lane keeps one request) and no second one from this session.
    const s2 = await start().open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: A, options: { [OBSERVE_CURSOR_OPTION]: cursor } });
    const evs2 = reader(s2);
    await new Promise((r) => setTimeout(r, 200));
    expect(evs2.all.filter((x) => x.body.t === 'request.opened' || x.body.t === 'request.resolved')).toEqual([]);
    await s2.close('test');

    // Restarted after the terminal was answered: the request it left open is resolved.
    m.h.set(st('working', 3));
    const s3 = await start().open({ sessionKey: 'b1', generation: 3, cwd: '/', run, resume: A, options: { [OBSERVE_CURSOR_OPTION]: cursor } });
    const evs3 = reader(s3);
    const [resolved] = await evs3.until((e) => e.filter((x) => x.body.t === 'request.resolved'));
    expect(resolved!.body).toMatchObject({ requestId, decision: null });
    expect(evs3.all.filter((x) => x.body.t === 'request.opened')).toEqual([]);
    await s3.close('test');
  });

  it('enriches herdr panes with workspace and tab labels via local workspace list / tab list without leaking conversation titles or using forwarding flags #OV-8 #OV-9 #SI-1', async () => {
    const m = machine(
      {
        servers: [{ name: 'default', default: true }],
        agents: { default: [agent('w1:p1', { status: 'working' })] },
        panes: {},
        shells: { 'default w1:p1': 101 },
        workspaces: { default: [{ workspace_id: 'w1', label: '  Backend\u0007\nServices  ', number: 1 }] },
        tabs: { default: [{ tab_id: 't1', workspace_id: 'w1', label: 'API\u202e Server', number: 1 }] },
      },
      [{ shell: 101, claude: 4001 }],
      { 4001: A },
    );
    const d = new Discovery(m.opts);
    const [l] = await d.scan();
    expect(l!.entry.where).toEqual({
      mux: 'herdr',
      server: 'default',
      pane: 'w1:p1',
      workspaceId: 'w1',
      workspaceLabel: 'Backend Services',
      tabId: 't1',
      tabLabel: 'API Server',
    });
    // Conversation-derived title / terminal_title* stay excluded (OV-8).
    expect(JSON.stringify(l!.entry)).not.toContain('a title from the conversation');
    // Only local herdr calls, never --machine / --remote (OV-9).
    for (const argv of m.h.calls()) {
      expect(argv).not.toContain('--machine');
      expect(argv).not.toContain('--remote');
    }
    // Cached resolveTabPlace answers pane-hosted tab place without another subprocess call.
    const callsBefore = m.h.calls().length;
    const place = await d.resolveTabPlace('default', 't1');
    expect(place).toEqual({ id: 't1', workspaceId: 'w1', workspaceLabel: 'Backend Services', label: 'API Server' });
    expect(m.h.calls().length).toBe(callsBefore);
  });

  it('partial herdr timeout (incomplete: true) sets evidenceUnavailable (never blocked) and does not end a live or reopened agy session', async () => {
    const base = tmp();
    const agyHome = join(base, 'agy-partial');
    const agId = '55555555-6666-4777-8888-999999999999';
    const logs = join(agyHome, 'brain', agId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      join(logs, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-08T10:00:00Z', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: '2026-12-08T10:00:01Z', content: 'working' }),
      ].join('\n') + '\n',
    );
    const ps = () =>
      psText([
        { pid: 50, ppid: 1, startSec: T - 1000, command: 'herdr server' },
        { pid: 101, ppid: 50, startSec: T - 60, command: '-zsh' },
        { pid: 4001, ppid: 101, startSec: T, command: 'agy' },
      ]);
    let processInfoFails = false;
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              {
                pane_id: 'w1:p1',
                terminal_id: 'term_1',
                revision: processInfoFails ? 2 : 1,
                agent: 'agy',
                agent_status: 'working',
                cwd: CWD,
                agent_session: { agent: 'agy', kind: 'id', source: 'herdr:antigravity_cli', value: agId },
              },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') {
        if (processInfoFails) return undefined;
        return JSON.stringify({ result: { process_info: { shell_pid: 101 } } });
      }
      return undefined;
    };

    const observer = new Observer({ claudeConfigDirs: [], agyHomes: [agyHome], ps, herdrExec, scanMs: 25 });
    const agyHarness = new ObserveHarness({ name: 'observe-agy', kind: 'agy', observer, pace: { runningMs: 10, idleMs: 20, scanMs: 25 }, alive: () => true });
    stops.push(() => agyHarness.dispose());
    const agyRun = { harness: 'observe-agy', model: '', profile: 'default' };

    const s = await agyHarness.open({ sessionKey: 'b-ag-partial', generation: 1, cwd: '/', run: agyRun, resume: agId });
    const evs = reader(s);
    const init = await evs.until((e) => e.filter((x) => x.body.t === 'turn.started'));
    const cursor = (init[0]!.native as { obs: ObsCursor }).obs;

    // Partial herdr timeout on pane process-info: HerdrScan reports incomplete: true; the process herdr
    // answered for before keeps that pane, marked herdrStale (never blocked, never read-only), live session stays alive!
    processInfoFails = true;
    const scanPartial = await observer.scan();
    expect(scanPartial[0]!.blocked).toBeUndefined();
    expect(scanPartial[0]!.entry).toMatchObject({ herdrStale: true, bound: true, nativeId: agId, where: { mux: 'herdr', pane: 'w1:p1' } });
    expect(scanPartial[0]!.entry.note).toBeUndefined();
    const herdrRes = await observer.discovery.herdr!.scan([4001], () => [4001, 101, 50]);
    expect(herdrRes.answered).toBe(true);
    expect(herdrRes.incomplete).toBe(true);

    await new Promise((r) => setTimeout(r, 120));
    expect(evs.all.filter((x) => x.body.t === 'turn.completed')).toEqual([]);

    // Also on a fresh reopen during a partial herdr timeout (no sticky bound yet in new Discovery): waits instead of ending!
    const observer2 = new Observer({ claudeConfigDirs: [], agyHomes: [agyHome], ps, herdrExec, scanMs: 25 });
    const agyHarness2 = new ObserveHarness({ name: 'observe-agy', kind: 'agy', observer: observer2, pace: { runningMs: 10, idleMs: 20, scanMs: 25 }, alive: () => true });
    stops.push(() => agyHarness2.dispose());
    const s2 = await agyHarness2.open({ sessionKey: 'b-ag-partial', generation: 2, cwd: '/', run: agyRun, resume: agId, options: { [OBSERVE_CURSOR_OPTION]: cursor, [OBSERVE_REOPEN_OPTION]: true } });
    const evs2 = reader(s2);
    await new Promise((r) => setTimeout(r, 120));
    expect(evs2.all.filter((x) => x.body.t === 'turn.completed')).toEqual([]);

    // Once herdr recovers and transcript completes, s continues and finishes cleanly.
    processInfoFails = false;
    await observer.scan();
    writeFileSync(
      join(logs, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-08T10:00:00Z', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-08T10:00:01Z', content: 'all done' }),
      ].join('\n') + '\n',
    );
    const done = await evs.until((e) => e.filter((x) => x.body.t === 'turn.completed'));
    expect(done[0]!.body).toMatchObject({ status: 'completed' });
    await s.close('test');
    await s2.close('test');
  });
});

function reader(s: HarnessSession) {
  const all: HarnessEvent[] = [];
  void (async () => {
    for await (const e of s.events) all.push(e);
  })();
  return {
    all,
    async until<T>(f: (evs: HarnessEvent[]) => T, ms = 4000): Promise<NonNullable<T>> {
      const deadline = Date.now() + ms;
      for (;;) {
        const v = f(all);
        if (v && (!Array.isArray(v) || v.length)) return v as NonNullable<T>;
        if (Date.now() > deadline) throw new Error(`timed out; got ${all.map((e) => e.body.t).join(', ')}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

