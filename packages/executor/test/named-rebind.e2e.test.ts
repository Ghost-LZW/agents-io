import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BodyOf, Decision, SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * Named-model host-restart rebind end-to-end (INVARIANTS HX-9, HX-11, RS-7, PL-2, PL-4):
 * Two real processes (`aio serve` and `aio-exec`) in two separate data directories.
 * Covers:
 *  1. Headless session with a catalog-named model and an open approval + queued input, and an open
 *     question: host SIGKILL and restart adopts the live turn, rebinds the live harness without
 *     tearing it down, keeps the same requestId open across surfaces, answers it once, and runs
 *     the queued input once with no spurious turn_cut notice.
 *  2. Session whose catalog model was changed via `session.config.set`: both when changed before
 *     the running turn started, and when changed mid-turn while a request is open (PL-4: the
 *     running turn rebinds under its active model; the next turn takes the new model).
 *  3. Pane session created with a catalog-named model: host SIGKILL and restart rebinds the live
 *     pane carrying its persisted namedModel, with no second tab or process, and accepts input.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const PANE_FIX = join(root, 'packages', 'executor', 'test', 'fixtures', 'pane');

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];

function start(args: string[], o: { cwd: string; env?: Record<string, string> }): Proc {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [...loader, ...args], {
    cwd: o.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env },
  });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (err += String(d)));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const p = { child, out: () => out, err: () => err, exited };
  procs.push(p);
  return p;
}

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${logs()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function shim(path: string, script: string): string {
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

const S_FAST = `gw-rebind-fast-${randomUUID()}`;
const S_OTHER = `gw-rebind-other-${randomUUID()}`;
const S_CLAUDE = `gw-rebind-claude-${randomUUID()}`;

let dir: string;
let socket: string;
let configFile: string;
let daemon: Proc;
let db: DatabaseSync;
let execBase: string;
let stateDir: string;
let work: string;
let record: string;
let paneRecord: string;
let herdrState: string;
let exec: Proc | undefined;

const events = (sessionKey: string): SessionEvent[] =>
  (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
const bodiesOf = <T extends SessionEvent['body']['t']>(sessionKey: string, t: T): BodyOf<T>[] =>
  events(sessionKey)
    .filter((e) => e.body.t === t)
    .map((e) => e.body as BodyOf<T>);
const live = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean }[]).find((m) => m.name === 'box-a') : undefined;
};
const logs = () =>
  `--- daemon ---\n${daemon?.out().slice(-3000) ?? ''}${daemon?.err().slice(-3000) ?? ''}\n--- aio-exec ---\n${exec?.out().slice(-3000) ?? ''}${exec?.err().slice(-3000) ?? ''}`;
const opens = () => calls(record).filter((c) => c.call === 'open');
const respondCalls = (requestId: string) => calls(record).filter((c) => c.call === 'respond' && c.requestId === requestId);
const paneStarts = () =>
  (existsSync(paneRecord) ? readFileSync(paneRecord, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) as {
    argv: string[];
    env: Record<string, string | null>;
    pid: number;
    cwd: string;
  }[];
const herdr = () =>
  JSON.parse(readFileSync(herdrState, 'utf8')) as {
    running: boolean;
    panes?: { pane: string; cwd: string; label: string; shellPid: number }[];
  };

async function cli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const p = start([CLI, ...args, '--socket', socket], { cwd: dir });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
}

async function withClient<T>(fn: (c: InstanceType<(typeof import('../../kernel/src/index.js'))['LocalClient']>) => Promise<T>): Promise<T> {
  const { LocalClient } = await import('../../kernel/src/index.js');
  const c = await LocalClient.connect(socket);
  try {
    return await fn(c);
  } finally {
    await c.close();
  }
}

async function startDaemon(): Promise<void> {
  daemon = start([CLI, 'serve', '--config', configFile], { cwd: dir });
  const said = () => daemon.out() + daemon.err();
  await waitFor('the daemon to serve', () => said().includes('serving on') && said().includes('executors: listening'), 60_000);
}

async function restartHostByKill(): Promise<void> {
  daemon.child.kill('SIGKILL');
  await daemon.exited;
  await startDaemon();
  await waitFor('executor to reconnect after host restart', async () => (await live())?.live === true, 60_000);
}

function outboxOpensFor(sessionKey: string): Record<string, unknown>[] {
  const rows = db
    .prepare(
      `SELECT o.body_json FROM module_executors_outbox o
       JOIN module_executors_sessions s ON s.bid = o.bid
       WHERE s.session_key = ? AND o.op = 'open'
       ORDER BY o.n`,
    )
    .all(sessionKey) as { body_json: string }[];
  return rows.map((r) => JSON.parse(r.body_json) as Record<string, unknown>);
}

beforeAll(async () => {
  dir = tmp('aio-named-rebind-host-');
  mkdirSync(join(dir, 'work'));
  socket = join(dir, 'run', 'aio.sock');
  const port = await freePort();

  // Policy module asking `local:owner` for every approval and question, reloaded across host restarts.
  const askModule = join(dir, 'ask-owner.mjs');
  writeFileSync(
    askModule,
    `export default {
      id: 'test-ask-owner',
      kind: 'feature',
      needs: [],
      setup: () => ({
        hooks: {
          resolver: () => ({ kind: 'human', principals: ['local:owner'], routes: [] }),
        },
      }),
    };\n`,
  );

  configFile = join(dir, 'aio.config.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      dataDir: dir,
      socketPath: socket,
      cwd: join(dir, 'work'),
      console: { enabled: false },
      policy: { owners: ['local:owner'], answerOnBehalf: true },
      local: { principal: 'local:owner' },
      harnesses: { box: { use: 'remote', machine: 'box-a', target: 'fake' } },
      executors: { listen: { host: '127.0.0.1', port }, publicUrl: `http://127.0.0.1:${port}` },
      modules: [{ use: 'module', module: askModule }],
    }),
  );
  await startDaemon();
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });

  // Executor in a second data directory with catalog resolver + own-process bridge + pane claude stub.
  execBase = tmp('aio-named-rebind-exec-');
  stateDir = join(execBase, 'state');
  work = join(execBase, 'work');
  mkdirSync(join(work, 'app'), { recursive: true });
  record = join(execBase, 'record.jsonl');
  paneRecord = join(execBase, 'pane-stub.jsonl');
  const claudeDir = join(execBase, 'claude-config');
  mkdirSync(claudeDir);
  herdrState = join(execBase, 'herdr.json');
  writeFileSync(herdrState, JSON.stringify({ running: true }));
  const bin = join(execBase, 'bin');
  mkdirSync(bin);
  const herdrBin = shim(join(bin, 'herdr'), join(PANE_FIX, 'herdr.mjs'));
  const claudeBin = shim(join(bin, 'claude'), join(PANE_FIX, 'claude-stub.mjs'));

  const stubDir = tmp('aio-named-rebind-stub-');
  const catalogFile = join(stubDir, 'catalog.json');
  writeFileSync(
    catalogFile,
    JSON.stringify({
      list: [
        { name: 'fast', harness: 'bridge', profile: 'gw/fast' },
        { name: 'other', harness: 'bridge', profile: 'gw/other' },
        { name: 'claude-fast', harness: 'claude-code', profile: 'gw/claude' },
      ],
      resolve: {
        fast: { harness: 'bridge', env: { FOO: S_FAST }, args: ['-c', 'model_x=fast'], model: 'gw-fast-id' },
        other: { harness: 'bridge', env: { FOO: S_OTHER }, args: ['-c', 'model_x=other'], model: 'gw-other-id' },
        'claude-fast': { harness: 'claude-code', env: { GW_CLAUDE_KEY: S_CLAUDE }, model: 'claude-fast-id' },
      },
    }),
  );
  writeFileSync(
    join(stubDir, 'stub.mjs'),
    `import { readFileSync } from 'node:fs';
const [cmd, name] = process.argv.slice(2);
const cat = JSON.parse(readFileSync(${JSON.stringify(catalogFile)}, 'utf8'));
process.stdout.write(JSON.stringify(cmd === 'list' ? cat.list : cat.resolve[name]));
`,
  );

  const declares = { modelLaunch: 'own-process', modelArgs: [{ flag: '-c', key: 'model_x', to: 'launch' }] };
  const configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      harnesses: {
        fake: {
          use: 'bridge',
          command: process.execPath,
          args: [...loader, fakeHarness],
          env: { RECORD: record, DECLARES: JSON.stringify(declares), CAPS: JSON.stringify({ resume: true }) },
        },
        claude: {
          use: 'claude-code',
          executable: claudeBin,
          configDir: claudeDir,
          run: { model: 'claude-default-model' },
          env: { STUB_RECORD: paneRecord },
        },
      },
      cwdRoots: [work],
      defaultCwd: work,
      observe: { enabled: false, herdrPath: herdrBin },
      pane: { startTimeoutMs: 10_000 },
      models: {
        list: [process.execPath, join(stubDir, 'stub.mjs'), 'list'],
        resolve: [process.execPath, join(stubDir, 'stub.mjs'), 'resolve', '{name}'],
      },
    }),
  );

  const invite = await cli(['executor', 'invite', 'box-a', '--approved']);
  expect(invite.code, invite.out + invite.err).toBe(0);
  const link = invite.out.split('\n')[0]!;
  exec = start([EXEC, 'join', link, '--state', stateDir, '--config', configPath], {
    cwd: execBase,
    env: { FAKE_HERDR_STATE: herdrState, AIO_EXEC_BACKOFF_MAX_MS: '2000' },
  });
  await waitFor('the executor to connect', async () => (await live())?.live === true, 60_000);
}, 120_000);

afterAll(async () => {
  if (paneRecord) writeFileSync(`${paneRecord}.quit`, '');
  for (const p of existsSync(herdrState ?? '') ? (herdr().panes ?? []) : []) {
    try {
      process.kill(p.shellPid, 'SIGKILL');
    } catch {}
  }
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
  db?.close();
});

describe('catalog-named model rebind across host restart (two processes)', () => {
  it('headless named-model session: approval and question survive host SIGKILL, stay open under the same id across surfaces, answer once, and queued input runs once #HX-9 #HX-11 #RS-7', async () => {
    const created = await withClient((c) =>
      c.request({
        type: 'session.create',
        opId: `op-headless-${randomUUID()}`,
        machine: 'box-a',
        model: 'fast',
        input: { content: [{ type: 'text', text: 'approve req_named_a1' }] },
      }),
    );
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const key = (created.value as { sessionKey: string }).sessionKey;

    await waitFor('approval req_named_a1 opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_named_a1'));
    const opensBefore = opens().length;
    expect(opensBefore).toBe(1);

    // Queue a follow-up input before the host crash so we also verify queued input runs once after resolution.
    await withClient((c) => c.input(key, 'after-approval'));
    await waitFor('queued input admitted', () => bodiesOf(key, 'input.admitted').some((b) => b.disposition === 'queued'));

    // Host SIGKILL and restart while the approval request is open on the live named-model harness.
    await restartHostByKill();

    // Wait for adoption + rebind `open` to settle on the executor.
    await waitFor('turn.adopted logged', () => bodiesOf(key, 'turn.adopted').length >= 1);
    await waitFor('rebind open settled', () => {
      const rows = db
        .prepare(
          `SELECT o.state, o.result_json FROM module_executors_outbox o
           JOIN module_executors_sessions s ON s.bid = o.bid
           WHERE s.session_key = ? AND o.op = 'open'
           ORDER BY o.n DESC LIMIT 1`,
        )
        .get(key) as { state: string; result_json: string | null } | undefined;
      return rows?.state === 'done' ? rows : undefined;
    });

    // The rebind open carried `namedModel: 'fast'` and rebound the live harness without spawning a second open.
    const sentOpens = outboxOpensFor(key);
    expect(sentOpens.at(-1)?.namedModel).toBe('fast');
    expect(opens().length).toBe(opensBefore);

    // Same requestId is open and answerable on every surface (client `requests.list` and CLI `aio requests --json`).
    const listedClient = await withClient((c) => c.request({ type: 'requests.list', sessionKey: key }));
    expect(listedClient.ok).toBe(true);
    expect((listedClient.value as { requests: { requestId: string; kind: string; answerable?: boolean }[] }).requests).toEqual([
      expect.objectContaining({ requestId: 'req_named_a1', kind: 'tool_approval', answerable: true }),
    ]);
    const listedCli = await cli(['requests', '--json']);
    expect(listedCli.code, listedCli.err).toBe(0);
    const cliReqs = (JSON.parse(listedCli.out) as { requests: { sessionKey: string; requestId: string; answerable?: boolean }[] }).requests;
    expect(cliReqs.filter((r) => r.sessionKey === key)).toEqual([
      expect.objectContaining({ requestId: 'req_named_a1', answerable: true }),
    ]);
    // No duplicate request.opened and no premature withdrawal.
    expect(bodiesOf(key, 'request.opened').filter((b) => b.requestId === 'req_named_a1')).toHaveLength(1);
    expect(bodiesOf(key, 'request.resolved').filter((b) => b.requestId === 'req_named_a1')).toHaveLength(0);

    // Answer the approval once -> turn 1 finishes and queued turn 2 runs once.
    await withClient((c) =>
      c.command({ type: 'resolve', sessionKey: key, requestId: 'req_named_a1', decision: { kind: 'allow_once' } }),
    );
    await waitFor('both turns completed', () => bodiesOf(key, 'turn.completed').length >= 2);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'approved:req_named_a1:allow_once')).toBe(true);
    expect(bodiesOf(key, 'text.snapshot').filter((b) => b.text === 'echo: after-approval')).toHaveLength(1);
    expect(bodiesOf(key, 'request.resolved').filter((b) => b.requestId === 'req_named_a1')).toEqual([
      expect.objectContaining({ requestId: 'req_named_a1', decision: { kind: 'allow_once' } }),
    ]);
    expect(respondCalls('req_named_a1')).toHaveLength(1);

    // Now test a question request across a second host SIGKILL.
    await withClient((c) => c.input(key, 'question req_named_q1'));
    await waitFor('question req_named_q1 opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_named_q1'));
    await restartHostByKill();
    await waitFor('rebind open after question restart', () => outboxOpensFor(key).length >= 3);
    await waitFor('question rebind done', () => {
      const row = db
        .prepare(
          `SELECT o.state FROM module_executors_outbox o
           JOIN module_executors_sessions s ON s.bid = o.bid
           WHERE s.session_key = ? AND o.op = 'open'
           ORDER BY o.n DESC LIMIT 1`,
        )
        .get(key) as { state: string } | undefined;
      return row?.state === 'done';
    });

    expect(outboxOpensFor(key).at(-1)?.namedModel).toBe('fast');
    expect(opens().length).toBe(opensBefore);
    const qList = await withClient((c) => c.request({ type: 'requests.list', sessionKey: key }));
    expect((qList.value as { requests: { requestId: string; kind: string; answerable?: boolean }[] }).requests).toEqual([
      expect.objectContaining({ requestId: 'req_named_q1', kind: 'question', answerable: true }),
    ]);

    const ansQ: Decision = { kind: 'answer', answers: { q1: 'confirm' } };
    await withClient((c) =>
      c.command({ type: 'resolve', sessionKey: key, requestId: 'req_named_q1', decision: ansQ }),
    );
    await waitFor('question turn completed', () => bodiesOf(key, 'turn.completed').length >= 3);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'answered:req_named_q1:{"q1":"confirm"}')).toBe(true);
    expect(bodiesOf(key, 'request.resolved').filter((b) => b.requestId === 'req_named_q1')).toEqual([
      expect.objectContaining({ requestId: 'req_named_q1', decision: ansQ }),
    ]);
    expect(respondCalls('req_named_q1')).toHaveLength(1);

    // Zero spurious turn_cut notices.
    const notices = await withClient((c) => c.noticesRead({ all: true }));
    expect(notices.notices.filter((n) => n.sessionKey === key && n.code === 'turn_cut')).toHaveLength(0);
  }, 150_000);

  it('session whose model changed via session.config.set: rebinds under the new model after switch, and rebinds under the active model when changed mid-turn #HX-9 #HX-11 #RS-7 #PL-4', async () => {
    const created = await withClient((c) =>
      c.request({
        type: 'session.create',
        opId: `op-cfg-${randomUUID()}`,
        machine: 'box-a',
        model: 'fast',
        input: { content: [{ type: 'text', text: 'first-on-fast' }] },
      }),
    );
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const key = (created.value as { sessionKey: string }).sessionKey;
    await waitFor('turn 1 completed', () => bodiesOf(key, 'turn.completed').length >= 1);

    // (a) Switch model via session.config.set from `fast` -> `other`, start turn 2 with an open approval, then SIGKILL host.
    const setOther = await withClient((c) =>
      c.request({ type: 'session.config.set', opId: `op-set-other-${randomUUID()}`, sessionKey: key, model: 'other' }),
    );
    expect(setOther.ok, JSON.stringify(setOther)).toBe(true);

    await withClient((c) => c.input(key, 'approve req_cfg_other'));
    await waitFor('req_cfg_other opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_cfg_other'));
    const opensAfterSwitch = opens().length;

    await restartHostByKill();
    await waitFor('rebind open after switch done', () => {
      const rows = db
        .prepare(
          `SELECT o.state, o.body_json FROM module_executors_outbox o
           JOIN module_executors_sessions s ON s.bid = o.bid
           WHERE s.session_key = ? AND o.op = 'open'
           ORDER BY o.n DESC LIMIT 1`,
        )
        .get(key) as { state: string; body_json: string } | undefined;
      return rows?.state === 'done' && JSON.parse(rows.body_json).esid !== undefined ? rows : undefined;
    });

    expect(outboxOpensFor(key).at(-1)?.namedModel).toBe('other');
    expect(opens().length).toBe(opensAfterSwitch);
    await withClient((c) =>
      c.command({ type: 'resolve', sessionKey: key, requestId: 'req_cfg_other', decision: { kind: 'allow_once' } }),
    );
    await waitFor('turn 2 completed', () => bodiesOf(key, 'turn.completed').length >= 2);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'approved:req_cfg_other:allow_once')).toBe(true);
    expect(respondCalls('req_cfg_other')).toHaveLength(1);

    // (b) Start turn 3 on `other` with an open question, change model back to `fast` MID-TURN (PL-4: next turn only), then SIGKILL host.
    await withClient((c) => c.input(key, 'question req_mid_turn'));
    await waitFor('req_mid_turn opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_mid_turn'));
    const setFastMid = await withClient((c) =>
      c.request({ type: 'session.config.set', opId: `op-set-fast-mid-${randomUUID()}`, sessionKey: key, model: 'fast' }),
    );
    expect(setFastMid.ok, JSON.stringify(setFastMid)).toBe(true);
    const opensBeforeMidKill = opens().length;

    await restartHostByKill();
    await waitFor('rebind open during mid-turn config change done', () => {
      const all = outboxOpensFor(key);
      if (all.length < 4) return false;
      const row = db
        .prepare(
          `SELECT o.state FROM module_executors_outbox o
           JOIN module_executors_sessions s ON s.bid = o.bid
           WHERE s.session_key = ? AND o.op = 'open'
           ORDER BY o.n DESC LIMIT 1`,
        )
        .get(key) as { state: string } | undefined;
      return row?.state === 'done';
    });

    // Must rebind under the active turn's model (`other`), NOT tear it down with the pending next-turn model (`fast`)!
    expect(outboxOpensFor(key).at(-1)?.namedModel).toBe('other');
    expect(opens().length).toBe(opensBeforeMidKill);
    const midReqs = await withClient((c) => c.request({ type: 'requests.list', sessionKey: key }));
    expect((midReqs.value as { requests: { requestId: string; answerable?: boolean }[] }).requests).toEqual([
      expect.objectContaining({ requestId: 'req_mid_turn', answerable: true }),
    ]);

    await withClient((c) =>
      c.command({
        type: 'resolve',
        sessionKey: key,
        requestId: 'req_mid_turn',
        decision: { kind: 'answer', answers: { q1: 'stay-alive' } },
      }),
    );
    await waitFor('turn 3 completed', () => bodiesOf(key, 'turn.completed').length >= 3);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'answered:req_mid_turn:{"q1":"stay-alive"}')).toBe(true);
    expect(respondCalls('req_mid_turn')).toHaveLength(1);

    // Turn 4 now applies the pending switch to `fast` (reopening on `fast`'s own process).
    await withClient((c) => c.input(key, 'turn-4-on-fast'));
    await waitFor('turn 4 completed on fast', () => bodiesOf(key, 'turn.completed').length >= 4);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'echo: turn-4-on-fast')).toBe(true);
    const lastOpen = opens().at(-1)!;
    const lastStart = calls(record).find((c) => c.call === 'start' && c.pid === lastOpen.pid);
    expect(lastStart).toMatchObject({ foo: S_FAST });
  }, 180_000);

  it('pane session with a catalog-named model rebinds cleanly across host SIGKILL with namedModel preserved and no second tab #HX-9 #PL-9', async () => {
    const app = join(work, 'app');
    const r = await cli(['new', '--on', 'box-a', '--cwd', app, '--model', 'claude-fast', '--title', 'Pane Named Rebind', '--pane', '--timeout', '90s', 'hello pane']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    const key = r.out.trim().split('\n')[0]!.split(/\s+/)[0]!;
    await waitFor('pane first turn completed', () => bodiesOf(key, 'turn.completed').length >= 1);
    expect(paneStarts()).toHaveLength(1);
    expect(herdr().panes ?? []).toHaveLength(1);
    const opensBeforeRestart = outboxOpensFor(key).length;

    await restartHostByKill();

    // `reopenPaneSessions()` reopens the pane session after host restart with `namedModel: 'claude-fast'`.
    await waitFor('pane reopen sent and completed', () => {
      const rows = db
        .prepare(
          `SELECT o.state, o.body_json, o.result_json FROM module_executors_outbox o
           JOIN module_executors_sessions s ON s.bid = o.bid
           WHERE s.session_key = ? AND o.op = 'open'
           ORDER BY o.n`,
        )
        .all(key) as { state: string; body_json: string; result_json: string | null }[];
      if (rows.length <= opensBeforeRestart) return false;
      const last = rows.at(-1)!;
      return last.state === 'done' ? last : false;
    });

    const reopenBody = outboxOpensFor(key).at(-1)!;
    expect(reopenBody.namedModel).toBe('claude-fast');
    // Still the single tab and single claude process (no second launch).
    expect(paneStarts()).toHaveLength(1);
    expect(herdr().panes ?? []).toHaveLength(1);

    // Follow-up input after host restart runs in the same pane.
    const follow = await cli(['input', '--config', configFile, '--session', key, '--wait', '--timeout', '60s', 'after restart']);
    expect(follow.code, follow.out + follow.err + logs()).toBe(0);
    expect(paneStarts()).toHaveLength(1);
    expect(herdr().panes ?? []).toHaveLength(1);
    expect(bodiesOf(key, 'turn.completed').length).toBeGreaterThanOrEqual(2);
  }, 150_000);
});
