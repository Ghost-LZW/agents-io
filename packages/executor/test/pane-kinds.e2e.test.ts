import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionEvent, SessionInfo } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { LocalClient, readTokenFile, tokenPath } from '../../kernel/src/index.js';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { loader, root, tmp } from './helpers.js';

/*
 * Part 4 comprehensive per-kind pane E2E suite:
 *   1. claude-code: Turn 1 (image + file blobs pulled over WS link, 0600 copies, --add-dir, non-@ lines),
 *      Turn 2 (image), real captured permission screen (claude-bash-command.txt) -> respond card,
 *      /compact, mid-session /model + /effort + /plan, close & --resume.
 *   2. codex: Turn 1 (-i image, real codex-folder-trust.txt auto-answered), post-launch nativeId proof
 *      via herdr agent_session + open rollout FD, real codex-shell-approval.txt card -> respond,
 *      Turn 2 (file), /compact, honest modelSwitch/effortSwitch/plan caps, close & codex resume.
 *   3. acp (agy flavor): Turn 1 (image, real agy-folder-trust.txt auto-answered), post-launch nativeId
 *      proof, real agy-question.txt card -> respond + in-place rewrite (`rewritten: 'lost'`),
 *      Turn 2 (file), /compact, close & agy --conversation resume; plus generic stdio acp & bridge
 *      `pane_unsupported` (reason: 'kind') and clean headless fallback.
 *   4. Tab hygiene: closeIdleMs auto-closes untouched host-opened tab (why: 'idle') and preserves
 *      humanTyped tabs (specifically verified on agy after live in-place transcript rewrite);
 *      maxOpenTabs soft-evicts oldest untouched idle tab while preserving humanTyped tab.
 *   5. Executor SIGKILL mid-turn in a tab (both claude-code AND codex): restarted aio-exec re-follows
 *      live PIDs/tabs with zero duplicate tabs/pastes and drains completed turn answers.
 *   6. Executor update handover mid-turn in a tab (slot v1 -> v2 via AIO_SLOT_DIR): turn is not
 *      interrupted, new version reconnects, re-follows live tab, and delivers turn completion.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const FIX = join(root, 'packages', 'executor', 'test', 'fixtures', 'pane');
const SCREENS = join(root, 'packages', 'executor', 'test', 'fixtures', 'screens');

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

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000, also?: () => string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${also ? `\n${also()}` : ''}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function shim(path: string, script: string): string {
  writeFileSync(path, `#!/bin/bash\nexec -a '${path}' '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

let dir: string;
let socket: string;
let daemon: Proc;
let db: DatabaseSync;
let owner: LocalClient;
let hostClient: LocalClient;

const events = (sessionKey: string): SessionEvent[] =>
  (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);

async function cli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const p = start([CLI, ...args, '--socket', socket], { cwd: dir });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
}

async function machineReady(name: string) {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean }[]).find((m) => m.name === name)?.live === true : false;
}

function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}

interface MachineEnv {
  base: string;
  work: string;
  app: string;
  stateDir: string;
  configPath: string;
  herdrState: string;
  claudeDir: string;
  codexHome: string;
  agyHome: string;
  claudeRecord: string;
  codexRecord: string;
  agyRecord: string;
  herdrBin: string;
  claudeBin: string;
  codexBin: string;
  agyBin: string;
  exec?: Proc;
}

function makeMachineEnv(
  tag: string,
  opts: {
    paneConfig?: Record<string, unknown>;
    claudeEnv?: Record<string, string>;
    codexEnv?: Record<string, string>;
    agyEnv?: Record<string, string>;
    includeUnsupported?: boolean;
  } = {},
): MachineEnv {
  const base = tmp(`aio-pk-${tag}-`);
  const work = join(base, 'work');
  const app = join(work, 'app');
  mkdirSync(app, { recursive: true });
  const claudeDir = join(base, 'claude-config');
  const codexHome = join(base, 'codex-home');
  const agyHome = join(base, 'agy-home');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(agyHome, { recursive: true });

  const herdrState = join(base, 'herdr.json');
  writeFileSync(herdrState, JSON.stringify({ running: true }));
  const bin = join(base, 'bin');
  mkdirSync(bin);
  const herdrBin = shim(join(bin, 'herdr'), join(FIX, 'herdr.mjs'));
  const claudeBin = shim(join(bin, 'claude'), join(FIX, 'claude-stub.mjs'));
  const codexBin = shim(join(bin, 'codex'), join(FIX, 'codex-stub.mjs'));
  const agyBin = shim(join(bin, 'agy'), join(FIX, 'agy-stub.mjs'));

  const claudeRecord = join(base, 'claude-stub.jsonl');
  const codexRecord = join(base, 'codex-stub.jsonl');
  const agyRecord = join(base, 'agy-stub.jsonl');
  const stateDir = join(base, 'state');
  const configPath = join(base, 'config.json');

  const harnesses: Record<string, unknown> = {
    claude: {
      use: 'claude-code',
      executable: claudeBin,
      configDir: claudeDir,
      run: { model: 'claude-e2e-model' },
      env: { STUB_RECORD: claudeRecord, ...opts.claudeEnv },
    },
    codex: {
      use: 'codex',
      executable: codexBin,
      home: codexHome,
      profiles: { bypass: { approvalPolicy: 'never', sandbox: 'danger-full-access' } },
      env: { STUB_RECORD: codexRecord, ...opts.codexEnv },
    },
    agy: {
      use: 'acp',
      command: agyBin,
      args: ['acp'],
      flavor: 'agy',
      profiles: { bypass: { mode: 'auto' } },
      env: { STUB_RECORD: agyRecord, ANTIGRAVITY_CLI_CONFIG_DIR: agyHome, ...opts.agyEnv },
    },
  };
  if (opts.includeUnsupported) {
    const fakeScript = join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs');
    harnesses.fake = { use: 'bridge', command: process.execPath, args: [...loader, fakeScript] };
    const genericScript = join(bin, 'generic-acp-server.mjs');
    writeFileSync(
      genericScript,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize' && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'generic-acp', version: '1.0.0' } } }) + '\\n');
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
rl.on('close', () => process.exit(0));
`,
    );
    harnesses.genericAcp = { use: 'acp', command: shim(join(bin, 'generic-acp-server'), genericScript), args: [] };
  }

  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      harnesses,
      cwdRoots: [work],
      defaultCwd: work,
      observe: { enabled: false, herdrPath: herdrBin },
      pane: {
        startTimeoutMs: 10_000,
        closeWaitMs: 5_000,
        closeExitedMs: 500,
        ...opts.paneConfig,
      },
    }),
  );

  return { base, work, app, stateDir, configPath, herdrState, claudeDir, codexHome, agyHome, claudeRecord, codexRecord, agyRecord, herdrBin, claudeBin, codexBin, agyBin };
}

async function joinMachine(name: string, m: MachineEnv, extraEnv: Record<string, string> = {}): Promise<Proc> {
  const invite = await cli(['executor', 'invite', name, '--approved']);
  expect(invite.code, invite.out + invite.err).toBe(0);
  const link = invite.out.split('\n')[0]!.trim();
  const proc = start([EXEC, 'join', link, '--state', m.stateDir, '--config', m.configPath], {
    cwd: m.base,
    env: { FAKE_HERDR_STATE: m.herdrState, ...extraEnv },
  });
  m.exec = proc;
  await waitFor(`${name} to connect`, () => machineReady(name), 60_000, () => diag(m));
  return proc;
}

function runMachine(name: string, m: MachineEnv, extraEnv: Record<string, string> = {}): Proc {
  const proc = start([EXEC, 'run', '--state', m.stateDir, '--config', m.configPath], {
    cwd: m.base,
    env: { FAKE_HERDR_STATE: m.herdrState, ...extraEnv },
  });
  m.exec = proc;
  return proc;
}

const herdrOf = (m: MachineEnv) =>
  JSON.parse(readFileSync(m.herdrState, 'utf8')) as {
    panes?: { pane: string; cwd: string; label: string; shellPid: number; terminal: string }[];
    lines?: { pane: string; line: string }[];
    sent?: { pane: string; text: string }[];
    keys?: { pane: string; keys: string[] }[];
    closed?: string[];
  };

const diag = (m?: MachineEnv) =>
  `--- daemon ---\n${daemon?.out().slice(-3000) ?? ''}${daemon?.err().slice(-3000) ?? ''}\n--- exec ---\n${m?.exec?.out().slice(-3000) ?? ''}${m?.exec?.err().slice(-3000) ?? ''}`;

const machinesToCleanup: MachineEnv[] = [];

beforeAll(async () => {
  dir = tmp('aio-pk-daemon-');
  mkdirSync(join(dir, 'work'));
  socket = join(dir, 'run', 'aio.sock');
  const port = await freePort();
  writeFileSync(
    join(dir, 'aio.config.json'),
    JSON.stringify({
      dataDir: dir,
      socketPath: socket,
      cwd: join(dir, 'work'),
      console: { enabled: false },
      policy: { owners: ['local:owner'] },
      local: { principal: 'local:owner' },
      harnesses: {
        // Default headless fallback targets when testing genericAcp/bridge fallback without machine-local default
        localFake: { use: 'bridge', command: process.execPath, args: [...loader, join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs')] },
        remoteClaude: { use: 'remote', machine: 'box-claude', target: 'claude' },
        remoteCodex: { use: 'remote', machine: 'box-codex', target: 'codex' },
      },
      agents: {
        default: { harness: 'localFake' },
        eventClaude: { harness: 'remoteClaude', sessionParams: { cwdRoots: [realpathSync(tmpdir())], envKeys: [] } },
        eventCodex: { harness: 'remoteCodex', sessionParams: { cwdRoots: [realpathSync(tmpdir())], envKeys: [] } },
      },
      executors: { listen: { host: '127.0.0.1', port }, publicUrl: `http://127.0.0.1:${port}` },
    }),
  );
  daemon = start([CLI, 'serve', '--config', join(dir, 'aio.config.json')], { cwd: dir });
  const said = () => daemon.out() + daemon.err();
  await waitFor('daemon serve', () => said().includes('serving on') && said().includes('executors: listening'), 60_000, () => diag());
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });
  owner = await LocalClient.connect(socket);
  hostClient = await LocalClient.connect(socket);
  await hostClient.hello({ token: readTokenFile(tokenPath(socket)), name: 'pane-kinds-host' });
}, 120_000);

afterAll(async () => {
  for (const m of machinesToCleanup) {
    writeFileSync(`${m.claudeRecord}.quit`, '');
    writeFileSync(`${m.codexRecord}.quit`, '');
    writeFileSync(`${m.agyRecord}.quit`, '');
    if (existsSync(m.herdrState)) {
      for (const p of herdrOf(m).panes ?? []) {
        try {
          process.kill(p.shellPid, 'SIGKILL');
        } catch {}
      }
    }
  }
  try {
    owner?.close();
  } catch {}
  try {
    hostClient?.close();
  } catch {}
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
  db?.close();
});

async function putBlob(bytes: Buffer, mime: string, name: string): Promise<string> {
  const res = await hostClient.blobPut({ base64: bytes.toString('base64'), mime, name });
  return res.ref;
}

describe('pane-kinds Part 4: per-kind real fixtures, lifecycle, idle/eviction, and mid-turn restart/update e2e #PL-9 #PL-7 #OV-4 #OV-5 #HX-5', () => {
  it('claude-code: attachments (image+file 0600 copies, --add-dir), real add-dir startup screen auto-answered (including event-started session), real permission screen -> respond, /compact, mid-session /model+/effort+/plan, close & --resume', async () => {
    const m = makeMachineEnv('claude', {
      paneConfig: { default: 'pane' },
      claudeEnv: {
        STUB_ADD_DIR_SCREEN: join(SCREENS, 'claude-add-dir-trust.txt'),
        STUB_APPROVAL_SCREEN: join(SCREENS, 'claude-bash-command.txt'),
      },
    });
    machinesToCleanup.push(m);
    await joinMachine('box-claude', m);

    const img1 = Buffer.from('claude-png-1');
    const file1 = Buffer.from('claude-pdf-1');
    const img2 = Buffer.from('claude-png-2');
    const refImg1 = await putBlob(img1, 'image/png', 'shot1.png');
    const refFile1 = await putBlob(file1, 'application/pdf', 'spec.pdf');
    const refImg2 = await putBlob(img2, 'image/png', 'shot2.png');

    // Turn 1: image + file attachments
    const created = await owner.createSession({
      machine: 'box-claude',
      harness: 'claude',
      cwd: m.app,
      pane: true,
      declares: ['session.pane'],
      input: {
        content: [
          { type: 'text', text: 'check attachments' },
          { type: 'image', ref: refImg1, mime: 'image/png', name: 'shot1.png' },
          { type: 'file', ref: refFile1, mime: 'application/pdf', name: 'spec.pdf' },
        ],
      },
    });
    expect(created).toMatchObject({ hosting: 'pane', paneStart: { state: 'started' } });
    const key = created.sessionKey;

    await waitFor('claude turn 1 complete', () => events(key).find((e) => e.body.t === 'turn.completed'), 30_000, () => diag(m));
    const st1 = readJsonl<{ argv: string[]; pid: number }>(m.claudeRecord)[0]!;
    const uuid = st1.argv[st1.argv.indexOf('--session-id') + 1]!;
    const addDirIdx = st1.argv.indexOf('--add-dir');
    expect(addDirIdx).toBeGreaterThan(-1);
    const attachDir = st1.argv[addDirIdx + 1]!;
    const staged1 = readdirSync(attachDir).sort();
    expect(staged1).toHaveLength(2);
    for (const f of staged1) {
      const p = join(attachDir, f);
      expect(lstatSync(p).nlink).toBe(1);
      expect(statSync(p).mode & 0o777).toBe(0o600);
    }
    const prompt1 = st1.argv.at(-1)!;
    expect(prompt1).toContain('check attachments');
    expect(prompt1).toContain('[Attached image (image/png):');
    expect(prompt1).toContain('[Attached file spec.pdf (application/pdf):');
    expect(prompt1).not.toContain('@');

    // Turn 2: image attachment via PaneInput
    await owner.command({
      type: 'input',
      sessionKey: key,
      mode: 'queue',
      input: {
        content: [
          { type: 'text', text: 'second image' },
          { type: 'image', ref: refImg2, mime: 'image/png', name: 'shot2.png' },
        ],
      },
    });
    await waitFor('claude turn 2 complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 2, 30_000, () => diag(m));
    expect(readdirSync(attachDir)).toHaveLength(3);
    expect(herdrOf(m).sent!.at(-1)!.text).toContain('[Attached image (image/png):');
    expect(herdrOf(m).sent!.at(-1)!.text).not.toContain('@');

    // Turn 3: real captured Claude permission screen -> card opened and answered as any request is (#301, decision 68):
    // the policy's resolver for this bypass session allows it (`auto`), pressed in the pane through the checked respond.
    await owner.input(key, 'trigger-approval');
    const reqOpened = await waitFor('claude permission card', () => events(key).find((e) => e.body.t === 'request.opened'), 30_000, () => diag(m));
    const requestId = (reqOpened.body as { requestId: string }).requestId;
    const resolved = await waitFor('claude permission card answered', () => events(key).find((e) => e.body.t === 'request.resolved' && (e.body as { requestId: string }).requestId === requestId), 30_000, () => diag(m));
    expect(resolved.body).toMatchObject({ decision: { kind: 'allow_once' }, by: { kind: 'auto' } });
    await waitFor('claude approval turn complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 3, 30_000, () => diag(m));
    expect(events(key).some((e) => e.body.t === 'text.snapshot' && (e.body as { text?: string }).text === 'approved bash')).toBe(true);

    // /compact
    await hostClient.sessionCompact({ sessionKey: key });
    await waitFor('claude compact complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 4 && events(key).some((e) => e.body.t === 'session.compacted' && (e.body as { status?: string }).status === 'completed'), 30_000, () => diag(m));

    // Mid-session /model + /effort + /plan via setSessionConfig + next turn
    await owner.setSessionConfig(key, { model: 'id:claude-sonnet-4-5', effort: 'max', mode: 'plan' });
    await owner.input(key, 'after control commands');
    await waitFor('claude post-control turn complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 5, 30_000, () => diag(m));
    const pastedTexts = herdrOf(m).sent!.map((s) => s.text);
    expect(pastedTexts.some((t) => t.includes('/model claude-sonnet-4-5'))).toBe(true);
    expect(pastedTexts.some((t) => t.includes('/effort max'))).toBe(true);
    expect(pastedTexts.some((t) => t.includes('/plan'))).toBe(true);
    expect(events(key).some((e) => e.body.t === 'session.ready' && (e.body as { model?: string }).model === 'claude-sonnet-4-5')).toBe(true);

    // Close & resume in fresh tab
    const oldPane = herdrOf(m).panes![0]!.pane;
    expect(await owner.closeSession(key)).toMatchObject({ state: 'closed', tab: 'closed', pane: { id: oldPane } });
    await waitFor(
      'claude closing notice',
      () => events(key).some((e) => e.body.t === 'notice' && String((e.body as { message?: string }).message).startsWith('closed herdr')),
      30_000,
      () => diag(m),
    );
    expect(herdrOf(m).panes ?? []).toHaveLength(0);
    const beforeResume = events(key).at(-1)!.seq;
    const { inputId } = await owner.input(key, 'resume claude');
    const resumed = await waitFor(
      'claude resumed turn complete',
      () => {
        const after = events(key).filter((e) => e.seq > beforeResume);
        return after.some((e) => e.body.t === 'turn.completed' || e.body.t === 'input.rejected') && after;
      },
      30_000,
      () => `${diag(m)}\n--- events ---\n${JSON.stringify(events(key).map((e) => ({ seq: e.seq, turnId: e.turnId, t: e.body.t, body: e.body })))}`,
    );
    const completed = resumed.filter((e) => e.body.t === 'turn.completed');
    expect(completed, JSON.stringify(resumed)).toMatchObject([{ body: { status: 'completed' } }]);
    const turnId = completed[0]!.turnId;
    expect(resumed.filter((e) => e.body.t === 'input.rejected')).toEqual([]);
    expect(resumed.filter((e) => e.body.t === 'input.consumed')).toMatchObject([{ turnId, body: { inputIds: [inputId] } }]);
    expect(resumed.filter((e) => e.body.t === 'text.snapshot' && e.body.final)).toMatchObject([{ turnId, body: { text: 'echo: resume claude' } }]);
    const starts = readJsonl<{ argv: string[] }>(m.claudeRecord);
    expect(starts).toHaveLength(2);
    const st2 = starts[1]!;
    expect(st2.argv).toContain('--resume');
    expect(st2.argv[st2.argv.indexOf('--resume') + 1]).toBe(uuid);
    expect(st2.argv.at(-1)).toBe('resume claude');
    const reopened = herdrOf(m);
    expect(reopened.panes).toHaveLength(1);
    const newPane = reopened.panes![0]!.pane;
    expect(newPane).not.toBe(oldPane);
    expect(reopened.sent?.some((s) => s.text.includes('resume claude'))).toBe(false);
    expect(resumed.findLast((e) => e.body.t === 'session.bound')?.body).toMatchObject({ observe: { origin: 'pane', pane: { id: newPane } } });

    // Event-started Claude Code session (scheduled timer, no CLI caller) on a machine showing Claude 2.1.326's
    // "Adding a new directory:" startup prompt for aio-exec's own attachmentsDir: runs without any request.
    const evDir = join(m.work, 'event-claude-dir');
    mkdirSync(evDir, { recursive: true });
    const evKey = 's:eventClaude:add-dir-e2e';
    await hostClient.call('session.prepare', { sessionKey: evKey, agent: 'eventClaude', launch: { cwd: evDir } });
    await hostClient.schedulePut({
      id: 'ev_claude_add_dir_e2e',
      when: { at: Date.now() + 200 },
      action: 'turn',
      target: { sessionKey: evKey },
      text: 'event claude add-dir turn 1',
    });
    await waitFor('event-started claude add-dir turn complete', () => events(evKey).some((e) => e.body.t === 'turn.completed' && (e.body as { status?: string }).status === 'completed'), 45_000, () => diag(m));
    expect(events(evKey).filter((e) => e.body.t === 'request.opened')).toEqual([]);
    expect(events(evKey).some((e) => e.body.t === 'text.snapshot' && String((e.body as { text?: string }).text).includes('event claude add-dir turn 1'))).toBe(true);
    expect(events(evKey).some((e) => e.body.t === 'session.bound' && (e.body as { observe?: { origin?: string } }).observe?.origin === 'pane')).toBe(true);
  }, 150_000);

  it('codex: -i image Turn 1, real codex-folder-trust auto-answered by default (no policy) for CLI and event-started sessions, post-launch nativeId proof, real codex-shell-approval -> respond, Turn 2 file, /compact, honest caps, resume', async () => {
    const m = makeMachineEnv('codex', {
      paneConfig: { default: 'pane' },
      codexEnv: {
        STUB_TRUST_SCREEN: join(SCREENS, 'codex-folder-trust.txt'),
        STUB_APPROVAL_SCREEN: join(SCREENS, 'codex-shell-approval.txt'),
      },
    });
    machinesToCleanup.push(m);
    await joinMachine('box-codex', m);

    const img1 = Buffer.from('codex-png-1');
    const file2 = Buffer.from('codex-txt-2');
    const refImg1 = await putBlob(img1, 'image/png', 'cx.png');
    const refFile2 = await putBlob(file2, 'text/plain', 'notes.txt');

    const created = await owner.createSession({
      machine: 'box-codex',
      harness: 'codex',
      cwd: m.app,
      pane: true,
      declares: ['session.pane'],
      input: {
        content: [
          { type: 'text', text: 'codex turn 1' },
          { type: 'image', ref: refImg1, mime: 'image/png', name: 'cx.png' },
        ],
      },
    });
    expect(created).toMatchObject({ hosting: 'pane', paneStart: { state: 'started' } });
    const key = created.sessionKey;

    await waitFor('codex turn 1 complete', () => events(key).find((e) => e.body.t === 'turn.completed'), 30_000, () => diag(m));
    const st1 = readJsonl<{ argv: string[]; id: string }>(m.codexRecord)[0]!;
    expect(st1.argv).toContain('-i');
    expect(st1.argv.slice(-2)[0]).toBe('--');
    expect(st1.argv.at(-1)).toContain('codex turn 1');

    // Verify nativeId proved post-launch without preassigning uuid
    const infos = await owner.sessions();
    const info = infos.find((x: SessionInfo) => x.sessionKey === key)!;
    expect(info.placement?.nativeId).toBe(st1.id);

    // Honest terminalCaps in session.bound + refusal of model/effort changes
    const bound = events(key).find((e) => e.body.t === 'session.bound' && (e.body as { observe?: { paneCaps?: unknown } }).observe?.paneCaps);
    expect((bound?.body as { observe?: { paneCaps?: unknown } })?.observe?.paneCaps).toEqual({
      modelSwitch: 'turn',
      effortSwitch: 'none',
      compact: '/compact',
      plan: false,
    });
    // Its effort goes only with a model in Codex's TUI: no effort change from here.
    await expect(owner.setSessionConfig(key, { effort: 'high' })).rejects.toMatchObject({ code: 'unsupported' });

    // Real captured codex-shell-approval.txt -> card opened and answered as any request is (#301, decision 68): the
    // policy's resolver for this bypass session allows it (`auto`), pressed in the pane through the checked respond.
    await owner.input(key, 'trigger-approval');
    const reqOpened = await waitFor('codex approval card', () => events(key).find((e) => e.body.t === 'request.opened'), 30_000, () => diag(m));
    const codexReq = (reqOpened.body as { requestId: string }).requestId;
    const codexResolved = await waitFor('codex approval card answered', () => events(key).find((e) => e.body.t === 'request.resolved' && (e.body as { requestId: string }).requestId === codexReq), 30_000, () => diag(m));
    expect(codexResolved.body).toMatchObject({ decision: { kind: 'allow_once' }, by: { kind: 'auto' } });
    await waitFor('codex approval complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 2, 30_000, () => diag(m));
    expect(events(key).some((e) => e.body.t === 'text.snapshot' && (e.body as { text?: string }).text === 'codex approved')).toBe(true);

    // Turn 2 with file attachment
    await owner.command({
      type: 'input',
      sessionKey: key,
      mode: 'queue',
      input: {
        content: [
          { type: 'text', text: 'check file' },
          { type: 'file', ref: refFile2, mime: 'text/plain', name: 'notes.txt' },
        ],
      },
    });
    await waitFor('codex turn 3 complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 3, 30_000, () => diag(m));
    expect(herdrOf(m).sent!.at(-1)!.text).toContain('[Attached file notes.txt (text/plain):');

    // /compact
    await hostClient.sessionCompact({ sessionKey: key });
    await waitFor('codex compact complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 4 && events(key).some((e) => e.body.t === 'session.compacted' && (e.body as { status?: string }).status === 'completed'), 30_000, () => diag(m));

    // Close & codex resume ... -- <nativeId>
    try {
      await owner.closeSession(key);
    } catch (e) {
      throw new Error(`${(e as Error).message}\n${diag(m)}\n--- events ---\n${JSON.stringify(events(key).map((x) => ({ seq: x.seq, turnId: x.turnId, body: x.body })))}`);
    }
    await waitFor(
      'codex closing notice',
      () => events(key).some((e) => e.body.t === 'notice' && String((e.body as { message?: string }).message).startsWith('closed herdr')),
      30_000,
      () => diag(m),
    );
    await owner.input(key, 'resume codex');
    await waitFor('codex resumed turn complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 5, 30_000, () => diag(m));
    const st2 = readJsonl<{ argv: string[] }>(m.codexRecord)[1]!;
    expect(st2.argv[0]).toBe('resume');
    const dd = st2.argv.indexOf('--');
    expect(st2.argv[dd + 1]).toBe(st1.id);
    expect(st2.argv[dd + 2]).toBe('resume codex');

    // Event-started session (scheduled timer, no CLI caller) in a new directory with NO startupPolicy:
    // opens in a herdr pane via pane.default: 'pane', auto-answers real codex-folder-trust.txt, runs without any request.
    const evDir = join(m.work, 'event-new-dir');
    mkdirSync(evDir, { recursive: true });
    const evKey = 's:eventCodex:new-dir-e2e';
    await hostClient.call('session.prepare', { sessionKey: evKey, agent: 'eventCodex', launch: { cwd: evDir } });
    await hostClient.schedulePut({
      id: 'ev_codex_trust_e2e',
      when: { at: Date.now() + 200 },
      action: 'turn',
      target: { sessionKey: evKey },
      text: 'event turn 1',
    });
    await waitFor('event-started codex turn complete', () => events(evKey).some((e) => e.body.t === 'turn.completed' && (e.body as { status?: string }).status === 'completed'), 45_000, () => diag(m));
    expect(events(evKey).filter((e) => e.body.t === 'request.opened')).toEqual([]);
    expect(events(evKey).some((e) => e.body.t === 'text.snapshot' && String((e.body as { text?: string }).text).includes('event turn 1'))).toBe(true);
    expect(events(evKey).some((e) => e.body.t === 'session.bound' && (e.body as { observe?: { origin?: string } }).observe?.origin === 'pane')).toBe(true);
    expect(readJsonl<{ cwd: string }>(m.codexRecord).some((s) => s.cwd === realpathSync(evDir))).toBe(true);
  }, 150_000);

  it('acp (agy flavor) + unsupported generic acp/bridge fallback: real agy-folder-trust & agy-question screens, in-place rewrite, attachments, /compact, resume', async () => {
    const m = makeMachineEnv('agy', {
      includeUnsupported: true,
      agyEnv: {
        STUB_TRUST_SCREEN: join(SCREENS, 'agy-folder-trust.txt'),
        STUB_QUESTION_SCREEN: join(SCREENS, 'agy-question.txt'),
      },
    });
    machinesToCleanup.push(m);
    await joinMachine('box-agy', m);

    // Unsupported kinds: generic stdio acp and bridge refuse pane: 'required' with pane_unsupported and fall back cleanly on pane: true
    await expect(
      owner.createSession({ machine: 'box-agy', harness: 'genericAcp', cwd: m.app, pane: 'required', declares: ['session.pane'] }),
    ).rejects.toMatchObject({ code: 'pane_unsupported' });
    await expect(
      owner.createSession({ machine: 'box-agy', harness: 'fake', cwd: m.app, pane: 'required', declares: ['session.pane'] }),
    ).rejects.toMatchObject({ code: 'pane_unsupported' });
    const bridgeFallback = await owner.createSession({ machine: 'box-agy', harness: 'fake', cwd: m.app, pane: true, declares: ['session.pane'] });
    expect(bridgeFallback).toMatchObject({ hosting: 'headless', paneSkipped: { reason: 'kind' } });
    const acpFallback = await owner.createSession({ machine: 'box-agy', harness: 'genericAcp', cwd: m.app, pane: true, declares: ['session.pane'] });
    expect(acpFallback).toMatchObject({ hosting: 'headless', paneSkipped: { reason: 'kind' } });

    const img1 = Buffer.from('agy-png-1');
    const file2 = Buffer.from('agy-md-2');
    const refImg1 = await putBlob(img1, 'image/png', 'agy1.png');
    const refFile2 = await putBlob(file2, 'text/markdown', 'readme.md');

    // agy Turn 1 with image attachment (trust screen auto-answered by default with no policy -> no trust request)
    const created = await owner.createSession({
      machine: 'box-agy',
      harness: 'agy',
      cwd: m.app,
      pane: true,
      declares: ['session.pane'],
      input: {
        content: [
          { type: 'text', text: 'agy turn 1' },
          { type: 'image', ref: refImg1, mime: 'image/png', name: 'agy1.png' },
        ],
      },
    });
    expect(created).toMatchObject({ hosting: 'pane', paneStart: { state: 'started' } });
    const key = created.sessionKey;

    await waitFor('agy turn 1 complete', () => events(key).find((e) => e.body.t === 'turn.completed'), 30_000, () => diag(m));
    expect(events(key).filter((e) => e.body.t === 'request.opened')).toEqual([]);
    const st1 = readJsonl<{ argv: string[]; id: string }>(m.agyRecord)[0]!;
    expect(st1.argv).toContain('--prompt-interactive');

    const info = (await owner.sessions()).find((x: SessionInfo) => x.sessionKey === key)!;
    expect(info.placement?.nativeId).toBe(st1.id);

    // Real captured agy-question.txt -> card opened & answered via resolve (with in-place rewrite)
    await owner.input(key, 'trigger-question');
    const reqOpened = await waitFor(
      'agy question card',
      () => events(key).find((e) => e.body.t === 'request.opened'),
      30_000,
      () => diag(m),
    );
    await owner.command({ type: 'resolve', sessionKey: key, requestId: (reqOpened.body as { requestId: string }).requestId, decision: { kind: 'answer', answers: { menu: 'Red' } } });
    await waitFor('agy question complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 2, 30_000, () => diag(m));
    expect(events(key).some((e) => e.body.t === 'text.snapshot' && (e.body as { text?: string }).text === 'agy answered: Red')).toBe(true);

    // Turn 2 with file attachment
    await owner.command({
      type: 'input',
      sessionKey: key,
      mode: 'queue',
      input: {
        content: [
          { type: 'text', text: 'read md' },
          { type: 'file', ref: refFile2, mime: 'text/markdown', name: 'readme.md' },
        ],
      },
    });
    await waitFor('agy turn 3 complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 3, 30_000, () => diag(m));
    expect(herdrOf(m).sent!.at(-1)!.text).toContain('[Attached file readme.md (text/markdown):');

    // /compact
    await hostClient.sessionCompact({ sessionKey: key });
    await waitFor('agy compact complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 4 && events(key).some((e) => e.body.t === 'session.compacted' && (e.body as { status?: string }).status === 'completed'), 30_000, () => diag(m));

    // Close & agy --conversation <nativeId> resume
    try {
      await owner.closeSession(key);
    } catch (e) {
      throw new Error(`${(e as Error).message}\n${diag(m)}\n--- events ---\n${JSON.stringify(events(key).map((x) => ({ seq: x.seq, turnId: x.turnId, body: x.body })))}`);
    }
    await waitFor(
      'agy closing notice',
      () => events(key).some((e) => e.body.t === 'notice' && String((e.body as { message?: string }).message).startsWith('closed herdr')),
      30_000,
      () => diag(m),
    );
    await owner.input(key, 'resume agy');
    await waitFor('agy resumed turn complete', () => events(key).filter((e) => e.body.t === 'turn.completed').length >= 5, 30_000, () => diag(m));
    const st2 = readJsonl<{ argv: string[] }>(m.agyRecord)[1]!;
    expect(st2.argv).toContain('--conversation');
    expect(st2.argv[st2.argv.indexOf('--conversation') + 1]).toBe(st1.id);
  }, 120_000);

  it('tabs do not pile up: maxOpenTabs eviction + closeIdleMs auto-close skip humanTyped tabs (including agy after in-place rewrite) and leave resumable transcripts', async () => {
    const m = makeMachineEnv('idle', {
      paneConfig: { closeIdleMs: 10_000, maxOpenTabs: 2 },
    });
    machinesToCleanup.push(m);
    await joinMachine('box-idle', m);

    // 1. Open untouched claude tab
    const c1 = await owner.createSession({ machine: 'box-idle', harness: 'claude', cwd: m.app, pane: true, declares: ['session.pane'], input: { content: [{ type: 'text', text: 'tab 1' }] } });
    await waitFor('tab 1 complete', () => events(c1.sessionKey).find((e) => e.body.t === 'turn.completed'), 30_000, () => diag(m));

    // 2. Open agy tab, then trigger a live foreign turn via in-place rewrite (`rewritten: 'lost'`) -> must set humanTyped!
    const c2 = await owner.createSession({ machine: 'box-idle', harness: 'agy', cwd: m.app, pane: true, declares: ['session.pane'], input: { content: [{ type: 'text', text: 'tab 2' }] } });
    await waitFor('tab 2 complete', () => events(c2.sessionKey).find((e) => e.body.t === 'turn.completed'), 30_000, () => diag(m));
    writeFileSync(`${m.agyRecord}.foreign`, 'person typed in agy tab');
    await waitFor(
      'agy foreign turn via in-place rewrite',
      () =>
        events(c2.sessionKey).some((e) => e.body.t === 'turn.started' && (e.body as { initiator?: string }).initiator === 'foreign') &&
        events(c2.sessionKey).filter((e) => e.body.t === 'turn.completed').length >= 2,
      30_000,
      () => diag(m),
    );

    // 3. Open tab 3 (claude): maxOpenTabs=2 evicts tab 1 (oldest untouched idle), preserving tab 2 (humanTyped agy)!
    const c3 = await owner.createSession({ machine: 'box-idle', harness: 'claude', cwd: m.app, pane: true, declares: ['session.pane'], input: { content: [{ type: 'text', text: 'tab 3' }] } });
    await waitFor('tab 3 complete', () => events(c3.sessionKey).find((e) => e.body.t === 'turn.completed'), 30_000, () => diag(m));
    await waitFor('tab 1 idle-evicted', () => events(c1.sessionKey).some((e) => e.body.t === 'session.closing' && (e.body as { why?: string }).why === 'idle'), 30_000, () => diag(m));
    expect(events(c2.sessionKey).some((e) => e.body.t === 'session.closing')).toBe(false);
    expect(herdrOf(m).panes).toHaveLength(2);

    // 4. Wait for closeIdleMs (10s) sweep: tab 3 (untouched idle) auto-closes cleanly, while humanTyped agy tab 2 stays open!
    await waitFor('tab 3 auto-closed on idle', () => events(c3.sessionKey).some((e) => e.body.t === 'session.closing' && (e.body as { why?: string }).why === 'idle'), 30_000, () => diag(m));
    await waitFor('tab 3 closed in herdr', () => herdrOf(m).panes?.length === 1, 30_000, () => diag(m));
    expect(events(c2.sessionKey).some((e) => e.body.t === 'session.closing')).toBe(false);

    // 5. Tab 1 transcript stayed intact so next message resumes in a fresh tab
    await owner.input(c1.sessionKey, 'tab 1 after idle close');
    await waitFor('tab 1 resumed after idle close', () => events(c1.sessionKey).filter((e) => e.body.t === 'turn.completed').length >= 2, 30_000, () => diag(m));
    expect(readJsonl<{ argv: string[] }>(m.claudeRecord).some((s) => s.argv.includes('--resume'))).toBe(true);
  }, 120_000);

  it('SIGKILL of aio-exec mid-turn in a tab (both claude-code and codex): restarted executor re-follows live PIDs/tabs with zero duplicate tabs/pastes and delivers completed turns', async () => {
    const m = makeMachineEnv('restart');
    machinesToCleanup.push(m);
    const exec1 = await joinMachine('box-restart', m);

    const cl = await owner.createSession({
      machine: 'box-restart',
      harness: 'claude',
      cwd: m.app,
      pane: true,
      declares: ['session.pane'],
      input: { content: [{ type: 'text', text: 'HOLD_MID_TURN claude' }] },
    });
    const cx = await owner.createSession({
      machine: 'box-restart',
      harness: 'codex',
      cwd: m.app,
      pane: true,
      declares: ['session.pane'],
      input: { content: [{ type: 'text', text: 'HOLD_MID_TURN codex' }] },
    });

    await waitFor(
      'both mid-turn starts received by host',
      () => events(cl.sessionKey).some((e) => e.body.t === 'turn.started') && events(cx.sessionKey).some((e) => e.body.t === 'turn.started'),
      30_000,
      () => diag(m),
    );
    expect(herdrOf(m).panes).toHaveLength(2);
    expect(herdrOf(m).sent ?? []).toHaveLength(0);

    // SIGKILL aio-exec while both stubs are actively mid-turn inside their tabs!
    exec1.child.kill('SIGKILL');
    await exec1.exited;
    await waitFor('host sees executor offline', async () => !(await machineReady('box-restart')), 20_000, () => diag(m));

    // Stubs finish their turns inside the tabs while aio-exec is dead
    writeFileSync(`${m.claudeRecord}.release`, '');
    writeFileSync(`${m.codexRecord}.release`, '');
    await new Promise((r) => setTimeout(r, 300));

    // Restart fresh aio-exec against the same stateDir
    runMachine('box-restart', m);
    await waitFor('restarted executor online', () => machineReady('box-restart'), 60_000, () => diag(m));

    await waitFor(
      'both completed turns drained after restart',
      () =>
        events(cl.sessionKey).some((e) => e.body.t === 'turn.completed' && (e.body as { status?: string }).status === 'completed') &&
        events(cx.sessionKey).some((e) => e.body.t === 'turn.completed' && (e.body as { status?: string }).status === 'completed'),
      45_000,
      () => diag(m),
    );

    expect(events(cl.sessionKey).some((e) => e.body.t === 'text.snapshot' && (e.body as { text?: string }).text === 'echo: HOLD_MID_TURN claude')).toBe(true);
    expect(events(cx.sessionKey).some((e) => e.body.t === 'text.snapshot' && (e.body as { text?: string }).text === 'codex-echo: HOLD_MID_TURN codex')).toBe(true);
    // Zero duplicate tabs opened, zero duplicate pastes
    expect(herdrOf(m).panes).toHaveLength(2);
    expect(herdrOf(m).lines).toHaveLength(2);
    expect(herdrOf(m).sent ?? []).toHaveLength(0);
    expect(readJsonl(m.claudeRecord)).toHaveLength(1);
    expect(readJsonl(m.codexRecord)).toHaveLength(1);
  }, 150_000);

  it('executor update handover mid-turn in a tab (slot v1 -> v2): turn is uninterrupted, new version reconnects, re-follows live tab, and completes turn', async () => {
    const m = makeMachineEnv('update');
    machinesToCleanup.push(m);
    const slotV1 = tmp('aio-pk-slot-v1-');
    const slotV2 = tmp('aio-pk-slot-v2-');
    writeFileSync(join(slotV1, 'release.json'), JSON.stringify({ version: '1.0.0' }));
    writeFileSync(join(slotV2, 'release.json'), JSON.stringify({ version: '2.0.0' }));

    const execV1 = await joinMachine('box-update', m, { AIO_SLOT_DIR: slotV1 });
    const ms1 = await owner.machines();
    expect(ms1.find((x) => x.name === 'box-update')?.version).toBe('1.0.0');

    const sess = await owner.createSession({
      machine: 'box-update',
      harness: 'claude',
      cwd: m.app,
      pane: true,
      declares: ['session.pane'],
      input: { content: [{ type: 'text', text: 'HOLD_MID_TURN update' }] },
    });
    await waitFor('update mid-turn started', () => events(sess.sessionKey).some((e) => e.body.t === 'turn.started'), 30_000, () => diag(m));
    const stubPidBefore = readJsonl<{ pid: number }>(m.claudeRecord)[0]!.pid;

    // Simulate two-slot executor update handover mid-turn: stop v1 executor, start v2 executor against same stateDir
    execV1.child.kill('SIGTERM');
    await execV1.exited;
    // Stub process in the tab is NOT interrupted and stays alive
    expect(() => process.kill(stubPidBefore, 0)).not.toThrow();

    runMachine('box-update', m, { AIO_SLOT_DIR: slotV2 });
    await waitFor(
      'v2 executor reconnected with new version',
      async () => {
        const ms2 = await owner.machines();
        const box = ms2.find((x) => x.name === 'box-update');
        return box?.state === 'ready' && box?.version === '2.0.0';
      },
      60_000,
      () => diag(m),
    );

    // Complete the turn after v2 executor re-followed the live tab
    writeFileSync(`${m.claudeRecord}.release`, '');
    await waitFor(
      'turn completed through v2 executor',
      () => events(sess.sessionKey).some((e) => e.body.t === 'turn.completed' && (e.body as { status?: string }).status === 'completed'),
      45_000,
      () => diag(m),
    );
    expect(events(sess.sessionKey).some((e) => e.body.t === 'text.snapshot' && (e.body as { text?: string }).text === 'echo: HOLD_MID_TURN update')).toBe(true);
    expect(herdrOf(m).panes).toHaveLength(1);
    expect(herdrOf(m).lines).toHaveLength(1);
    expect(readJsonl(m.claudeRecord)).toHaveLength(1);
  }, 150_000);
});
