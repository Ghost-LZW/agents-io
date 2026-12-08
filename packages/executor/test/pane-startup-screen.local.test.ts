import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid, mergePaneStartupPolicy, type ExecEv, type PaneStartupPolicy } from '@agents-io/protocol';
import { runExecutor, type RunningExecutor } from '../src/executor.js';
import { textNamesDir } from '../src/observe/cards.js';
import { readMenu } from '../src/observe/screen.js';
import { isTrustedDir, launchAutoPolicy } from '../src/pane/session.js';
import { FakeHost, bid, input, quietLog, run, setup, tmp } from './helpers.js';
import { fakeHerdr, flag, writeRegistry, writeTurn, type FakeHerdrState, type StubStart } from './pane/helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(HERE, 'fixtures/screens');
const fixture = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8');

const timers = { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 };
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const B = bid('s');
const bodies = (host: FakeHost, b = B) => host.evs(b).map((e) => e.e.body);

function writeExecutable(dir: string, name: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const file = join(binDir, name);
  writeFileSync(file, '#!/bin/sh\necho "stub"\n');
  chmodSync(file, 0o755);
  return file;
}

function writeCodexRollout(codexHome: string, id: string, cwd: string, prompt: string, reply: string): string {
  const dir = join(codexHome, 'sessions', '2026', '12', '09');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-12-09T00-00-00-${id}.jsonl`);
  const lines = [
    { timestamp: '2026-12-09T00:00:00.000Z', type: 'session_meta', payload: { id, cwd, originator: 'codex_cli_rs', cli_version: '0.174.0' } },
    { timestamp: '2026-12-09T00:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'cx_1', turn_attribution: { turn_trigger: 'user' } } },
    { timestamp: '2026-12-09T00:00:01.001Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx_1', item: { type: 'UserMessage', id: 'u_1', content: [{ type: 'text', text: prompt }] } } },
    { timestamp: '2026-12-09T00:00:02.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx_1', item: { type: 'AgentMessage', id: 'a_1', phase: 'final_answer', content: [{ type: 'text', text: reply }] } } },
    { timestamp: '2026-12-09T00:00:02.001Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'cx_1', last_agent_message: reply, duration_ms: 5 } },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function writeAgyTranscript(agyHome: string, id: string, _cwd: string, prompt: string, reply: string): string {
  const dir = join(agyHome, 'brain', id, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript.jsonl');
  const lines = [
    { type: 'USER_INPUT', step_index: 1, source: 'USER_EXPLICIT', content: prompt, created_at: '2026-12-09T00:00:01.000Z' },
    { type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', model: 'gemini-3', content: reply, created_at: '2026-12-09T00:00:02.000Z' },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

/** Shift the cursor glyph (`❯`) in `claude-folder-trust.txt` between row 1 (`No, exit`) and row 2 (`Yes, I trust this folder`). */
function claudeTrustWithCursor(raw: string, cursor: 1 | 2): string {
  if (cursor === 1) return raw;
  return raw.replace(' ❯ No, exit', '   No, exit').replace('   Yes, I trust this folder', ' ❯ Yes, I trust this folder');
}

async function startHarness(opts: {
  kind: 'claude-code' | 'codex' | 'acp';
  startupPolicy?: PaneStartupPolicy;
  startTimeoutMs?: number;
  missingBinary?: boolean;
  stub: (st: StubStart, h: FakeHerdrState, dirs: { claudeDir: string; codexHome: string; agyHome: string }) => void;
}) {
  const host = new FakeHost();
  cleanup.push(() => host.close());
  const url = await host.ready();
  const base = tmp('aio-pane-startup-');
  const claudeDir = join(base, 'claude-config');
  const codexHome = join(base, 'codex-home');
  const agyHome = join(base, 'agy-home');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(agyHome, { recursive: true });

  const claudeBin = opts.missingBinary ? join(base, 'bin', 'missing-claude') : writeExecutable(base, 'claude');
  const codexBin = opts.missingBinary ? join(base, 'bin', 'missing-codex') : writeExecutable(base, 'codex');
  const agyBin = opts.missingBinary ? join(base, 'bin', 'missing-agy') : writeExecutable(base, 'agy');

  const harnesses: Record<string, Record<string, unknown>> =
    opts.kind === 'claude-code'
      ? { claude: { use: 'claude-code', executable: claudeBin, configDir: claudeDir } }
      : opts.kind === 'codex'
        ? { codex: { use: 'codex', executable: codexBin, home: codexHome } }
        : { agy: { use: 'acp', command: agyBin, args: ['acp'], flavor: 'agy', env: { ANTIGRAVITY_CLI_CONFIG_DIR: agyHome } } };

  const s = setup(url, {
    harnesses,
    pane: {
      startTimeoutMs: opts.startTimeoutMs ?? 1000,
      ...(opts.startupPolicy ? { startupPolicy: opts.startupPolicy } : {}),
    },
  });
  const app = join(s.work, 'app');
  mkdirSync(app, { recursive: true });
  const outside = join(s.work, 'other');
  mkdirSync(outside, { recursive: true });

  const f = fakeHerdr();
  f.state.stub = (st) => opts.stub(st, f.state, { claudeDir, codexHome, agyHome });
  const logs: string[] = [];
  const exec: RunningExecutor = await runExecutor({
    stateDir: s.stateDir,
    configPath: s.configPath,
    log: quietLog(logs),
    timers,
    self: ['/usr/bin/node', '/opt/aio-exec/main.js'],
    pane: {
      exec: f.exec,
      pace: { pollMs: 15, shellMs: 500, reportMs: 1500, herdrMs: 25, runningMs: 15, idleMs: 30, moveMs: 5000 },
      inputPace: { delayMs: [10, 10, 10] as [number, number, number], receiptMs: 600, secondMs: 300, readyEveryMs: 20, readyRepeatMs: 100, resumeMs: 1500 },
      cardsPace: { readEveryMs: 15, stableMs: 25, quietMs: 80, keySettleMs: 300, keyPollMs: 10 },
      held: async () => [],
      alive: () => true,
      proc: (pid) => ({ startSec: 1000, command: pid === process.pid ? `${opts.kind} --session-id stub` : 'other' }),
    },
  });
  cleanup.push(() => exec.stop());
  await host.hello();
  host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  const harnessName = opts.kind === 'claude-code' ? 'claude' : opts.kind === 'codex' ? 'codex' : 'agy';
  return { host, exec, herdr: f.state, app, outside, work: s.work, harnessName, claudeDir, codexHome, agyHome, logs };
}

describe('pane startup screens across real captured fixtures #OV-5 #PL-9', () => {
  it('captured Claude Code folder-trust screen: asks by default with program & directory named, waits past startTimeoutMs without failing, handles delayed TUI cursor redraw on down+enter, then completes first turn', async () => {
    const rawTrust = fixture('claude-folder-trust.txt');
    let cursor: 1 | 2 = 1;
    let delayedRedrawReads = 0;
    let trusted = false;
    let launchedUuid = '';
    let launchedPrompt = '';

    const t = await startHarness({
      kind: 'claude-code',
      startTimeoutMs: 1000,
      stub: (st, h, { claudeDir }) => {
        launchedUuid = flag(st.argv, '--session-id')!;
        launchedPrompt = st.argv[st.argv.indexOf('--') + 1]!;
        const screenFor = () => {
          if (trusted) return undefined;
          // Simulate a real terminal TUI taking 2 reads to redraw cursor after `down`.
          if (delayedRedrawReads > 0) {
            delayedRedrawReads -= 1;
            return claudeTrustWithCursor(rawTrust, 1);
          }
          return claudeTrustWithCursor(rawTrust, cursor);
        };
        h.screen = screenFor;
        h.onKey = (_pane, key) => {
          if (trusted) return;
          if (key === 'down' && cursor === 1) {
            cursor = 2;
            delayedRedrawReads = 2;
          } else if (key === 'enter' && cursor === 2) {
            trusted = true;
            writeRegistry(claudeDir, h.shellPid, launchedUuid, st.cwd);
            writeTurn(claudeDir, st.cwd, launchedUuid, launchedPrompt, 'ok', { n: 1 });
          }
        };
      },
    });

    const openRes = await t.host.cmd({
      cid: execCid.open(B, 1, 1),
      n: 1,
      op: 'open',
      bid: B,
      gen: 1,
      he: 1,
      harness: 'claude',
      cwd: t.app,
      run,
      pane: { start: 'turn', label: 'Trust Check' },
    });
    expect(openRes).toMatchObject({ ok: true, value: { hosting: 'pane', paneStart: { state: 'pending' } } });

    const turnRes = await t.host.cmd({
      cid: execCid.startTurn('turn_1'),
      n: 2,
      op: 'startTurn',
      bid: B,
      gen: 1,
      he: 1,
      turnId: 'turn_1',
      inputs: [input('in_1', 'Answer with the single word: ok')],
    });
    expect(turnRes).toMatchObject({ ok: true, value: { state: 'accepted' } });

    // Structured request opens with program + choices + turnId.
    const reqEv = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    const card = reqEv.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(reqEv.e.turnId).toBe('turn_1');
    expect(card.kind).toBe('question');
    expect(card.title).toContain('Claude Code');
    expect(card.inputPreview).toContain('/workspace/app');
    expect(card.allowedDecisions).toEqual(['answer', 'deny']);
    expect(card.questions?.[0]?.options?.map((o) => o.label)).toEqual(['No, exit', 'Yes, I trust this folder']);

    // Wait well past startTimeoutMs (1000ms): no deadline fires, no turn failure, tab stays open.
    await new Promise((r) => setTimeout(r, 1150));
    expect(bodies(t.host).filter((b) => b.t === 'turn.completed')).toEqual([]);
    expect(t.herdr.closed).toEqual([]);
    expect(t.herdr.keys).toEqual([]);

    // Answer from client with the choice the screen offers; delayed redraw on `down` must settle cleanly and press `enter`.
    const ansRes = await t.host.cmd({
      cid: execCid.respond(card.requestId),
      n: 3,
      op: 'respond',
      bid: B,
      gen: 1,
      he: 1,
      requestId: card.requestId,
      decision: { kind: 'answer', answers: { menu: 'Yes, I trust this folder' } },
    });
    expect(ansRes).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(t.herdr.keys.map((k) => k.keys[0])).toEqual(['down', 'enter']);

    // First turn now runs and completes; session transitions to ready (starting absent).
    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(t.host).some((b) => b.t === 'text.snapshot' && b.text === 'ok')).toBe(true);
    const readyBound = [...bodies(t.host)].reverse().find((b) => b.t === 'session.bound') as { observe?: { starting?: boolean; input?: string } };
    expect(readyBound.observe).toMatchObject({ input: 'pane' });
    expect(readyBound.observe?.starting).toBeUndefined();
    expect(t.herdr.closed).toEqual([]);
  }, 15_000);

  it('captured Codex folder-trust screen: asks by default with program & directory named, completes first turn when answered', async () => {
    const rawTrust = fixture('codex-folder-trust.txt');
    let trusted = false;
    let rolloutPath = '';
    const nativeId = 'codex-startup-1';

    const t = await startHarness({
      kind: 'codex',
      startTimeoutMs: 1000,
      stub: (st, h, { codexHome }) => {
        const prompt = st.argv[st.argv.indexOf('--') + 1]!;
        h.screen = () => (trusted ? undefined : rawTrust);
        h.agents = () =>
          trusted
            ? [{ pane_id: 'w1:p2', agent: 'codex', agent_status: 'idle', agent_session: { kind: 'path', value: rolloutPath, agent: 'codex' } }]
            : [{ pane_id: 'w1:p2', agent: 'codex', agent_status: 'blocked' }];
        h.onKey = (_pane, key) => {
          if (key === 'enter' && !trusted) {
            trusted = true;
            rolloutPath = writeCodexRollout(codexHome, nativeId, st.cwd, prompt, 'ok');
          }
        };
      },
    });

    await t.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'codex', cwd: t.app, run, pane: { start: 'turn' } });
    await t.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'Answer with the single word: ok')] });

    const reqEv = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    const card = reqEv.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(card.title).toContain('Codex');
    expect(card.inputPreview).toContain('/workspace/app');
    expect(card.allowedDecisions).toEqual(['answer', 'deny']);
    expect(card.questions?.[0]?.options?.map((o) => o.label)).toEqual(['Trust and continue', 'Back to Agent Command Center']);

    await new Promise((r) => setTimeout(r, 200));
    expect(bodies(t.host).filter((b) => b.t === 'turn.completed')).toEqual([]);

    expect(
      await t.host.cmd({
        cid: execCid.respond(card.requestId),
        n: 3,
        op: 'respond',
        bid: B,
        gen: 1,
        he: 1,
        requestId: card.requestId,
        decision: { kind: 'answer', answers: { menu: 'Trust and continue' } },
      }),
    ).toMatchObject({ ok: true });

    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(t.host).some((b) => b.t === 'text.snapshot' && b.text === 'ok')).toBe(true);
    expect(t.herdr.closed).toEqual([]);
  }, 15_000);

  it('captured Antigravity (agy) folder-trust screen: asks by default with program & directory named, completes first turn when answered', async () => {
    const rawTrust = fixture('agy-folder-trust.txt');
    let trusted = false;
    let transcriptPath = '';
    const nativeId = 'agy-startup-1';

    const t = await startHarness({
      kind: 'acp',
      startTimeoutMs: 1000,
      stub: (st, h, { agyHome }) => {
        const prompt = flag(st.argv, '--prompt-interactive')!;
        h.screen = () => (trusted ? undefined : rawTrust);
        h.agents = () =>
          trusted
            ? [{ pane_id: 'w1:p2', agent: 'agy', agent_status: 'idle', agent_session: { kind: 'path', value: transcriptPath, agent: 'agy' } }]
            : [{ pane_id: 'w1:p2', agent: 'agy', agent_status: 'blocked' }];
        h.onKey = (_pane, key) => {
          if (key === 'enter' && !trusted) {
            trusted = true;
            transcriptPath = writeAgyTranscript(agyHome, nativeId, st.cwd, prompt, 'ok');
          }
        };
      },
    });

    await t.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'agy', cwd: t.app, run, pane: { start: 'turn' } });
    await t.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'Answer with the single word: ok')] });

    const reqEv = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    const card = reqEv.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(card.title).toContain('Antigravity');
    expect(card.inputPreview).toContain('/workspace/app');
    expect(card.allowedDecisions).toEqual(['answer', 'deny']);
    expect(card.questions?.[0]?.options?.map((o) => o.label)).toEqual(['Yes, I trust this folder', 'No, exit']);

    expect(
      await t.host.cmd({
        cid: execCid.respond(card.requestId),
        n: 3,
        op: 'respond',
        bid: B,
        gen: 1,
        he: 1,
        requestId: card.requestId,
        decision: { kind: 'answer', answers: { menu: 'Yes, I trust this folder' } },
      }),
    ).toMatchObject({ ok: true });

    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(t.host).some((b) => b.t === 'text.snapshot' && b.text === 'ok')).toBe(true);
  }, 15_000);

  it('per-machine and per-agent startupPolicy composition: trustRoots auto-trusts matching roots, asks outside roots, and agent overrides compose cleanly', async () => {
    const claudeTrust = readMenu('claude-code', fixture('claude-folder-trust.txt'))!;
    const codexTrust = readMenu('codex', fixture('codex-folder-trust.txt'))!;
    const agyTrust = readMenu('agy', fixture('agy-folder-trust.txt'))!;
    const claudeTheme = readMenu('claude-code', fixture('claude-first-run-theme.txt'))!;
    const claudeBypass = readMenu('claude-code', fixture('claude-bypass-warning.txt'))!;
    const claudeApiKey = readMenu('claude-code', fixture('claude-api-key-approval.txt'))!;
    const claudeLogin = readMenu('claude-code', fixture('claude-login-method.txt'))!;
    const codexLogin = readMenu('codex', fixture('codex-login-method.txt'))!;

    // Pure policy checks across all captured screens.
    expect(isTrustedDir('/workspace/app', ['/workspace'])).toBe(true);
    expect(isTrustedDir('/workspace', ['/workspace'])).toBe(true);
    expect(isTrustedDir('/workspace-other/app', ['/workspace'])).toBe(false);
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/app' })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(codexTrust, { cwd: '/workspace/app' })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(agyTrust, { cwd: '/workspace/app' })).toEqual({ action: 'request' });

    const machineOnly = mergePaneStartupPolicy({ trustRoots: ['/workspace'] }, undefined);
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/app', policy: machineOnly })).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(codexTrust, { cwd: '/workspace/app', policy: machineOnly })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(agyTrust, { cwd: '/workspace/app', policy: machineOnly })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/elsewhere/app', policy: machineOnly })).toEqual({ action: 'request' });

    // Agent tightens machine policy with `trust: 'ask'`, or narrows `trustRoots`.
    const agentAsk = mergePaneStartupPolicy({ trustRoots: ['/workspace'] }, { trust: 'ask' });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/app', policy: agentAsk })).toEqual({ action: 'request' });
    const agentNarrow = mergePaneStartupPolicy({ trust: 'auto' }, { trustRoots: ['/workspace/safe'] });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/safe/sub', policy: agentNarrow })).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/unsafe', policy: agentNarrow })).toEqual({ action: 'request' });

    // Other startup prompt classes obey policy overrides; login is ALWAYS terminal.
    expect(launchAutoPolicy(claudeTheme, { policy: { cosmetic: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(claudeBypass, { permissionMode: 'bypassPermissions', policy: { bypassWarning: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(claudeApiKey, { injectedApiKey: true, policy: { apiKey: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(claudeLogin, { policy: { trust: 'auto', cosmetic: 'auto' } })).toEqual({ action: 'terminal' });
    expect(launchAutoPolicy(codexLogin, { policy: { trust: 'auto', cosmetic: 'auto' } })).toEqual({ action: 'terminal' });

    // End-to-end machine `pane.startupPolicy.trustRoots`: auto-answers in trusted root without opening a card, asks outside.
    const rawTrust = fixture('claude-folder-trust.txt');
    let cursor: 1 | 2 = 1;
    let trusted = false;
    const t = await startHarness({
      kind: 'claude-code',
      startupPolicy: { trustRoots: ['/will-be-overridden-below'] },
      stub: (st, h, { claudeDir }) => {
        const id = flag(st.argv, '--session-id')!;
        const prompt = st.argv[st.argv.indexOf('--') + 1]!;
        h.screen = () => (trusted ? undefined : claudeTrustWithCursor(rawTrust, cursor));
        h.onKey = (_p, k) => {
          if (k === 'down') cursor = 2;
          else if (k === 'enter' && cursor === 2) {
            trusted = true;
            writeRegistry(claudeDir, h.shellPid, id, st.cwd);
            writeTurn(claudeDir, st.cwd, id, prompt, 'auto-ok', { n: 1 });
          }
        };
      },
    });
    // Per-agent `open.pane.startupPolicy.trustRoots` trusts `t.app`.
    await t.host.cmd({
      cid: execCid.open(B, 1, 1),
      n: 1,
      op: 'open',
      bid: B,
      gen: 1,
      he: 1,
      harness: 'claude',
      cwd: t.app,
      run,
      pane: { start: 'turn', startupPolicy: { trustRoots: [t.app] } },
    });
    await t.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'ping')] });
    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(t.host).filter((b) => b.t === 'request.opened')).toEqual([]);
    expect(t.herdr.keys.map((k) => k.keys[0])).toEqual(['down', 'enter']);
  }, 15_000);

  it('non-directory startup screen (claude-first-run-theme.txt with cosmetic: ask) still names both the program and the working directory on the opened card', async () => {
    const rawTheme = fixture('claude-first-run-theme.txt');
    const t = await startHarness({
      kind: 'claude-code',
      startTimeoutMs: 1000,
      startupPolicy: { cosmetic: 'ask' },
      stub: (_st, h) => {
        h.screen = () => rawTheme;
      },
    });
    await t.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'claude', cwd: t.app, run, pane: { start: 'turn' } });
    await t.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'hello')] });

    const reqEv = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    const card = reqEv.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(card.title).toContain('Claude Code');
    expect(card.inputPreview).toContain('Directory:');
    expect(card.allowedDecisions).toEqual(['answer', 'deny']);
    // Regression check: when cwd is `$HOME` (displayCwd === '~'), unrelated `~/.claude` or `~10s` does NOT suppress `Directory: ~`.
    expect(textNamesDir('Config lives in ~/.claude and takes ~10s', '/home/demo', '~')).toBe(false);
    expect(textNamesDir('Directory: ~', '/home/demo', '~')).toBe(true);
    expect(textNamesDir('Accessing /home/demo', '/home/demo', '~')).toBe(true);
  }, 15_000);

  it('true startup failure when program binary is missing fails at open with pane_start_failed (program_missing) before opening any herdr tab', async () => {
    const t = await startHarness({
      kind: 'claude-code',
      missingBinary: true,
      stub: () => undefined,
    });
    const res = await t.host.cmd({
      cid: execCid.open(B, 1, 1),
      n: 1,
      op: 'open',
      bid: B,
      gen: 1,
      he: 1,
      harness: 'claude',
      cwd: t.app,
      run,
      pane: { start: 'turn' },
    });
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'pane_start_failed',
        detail: { step: 'launch', reason: 'program_missing' },
        message: expect.stringContaining('missing-claude'),
      },
    });
    // Zero orphan tabs created.
    expect(t.herdr.tabs).toEqual([]);
  });
});
