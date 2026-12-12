import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid, mergePaneStartupPolicy, type ExecEv, type PaneStartupPolicy } from '@agents-io/protocol';
import { type RunningExecutor } from '../src/executor.js';
import { textNamesDir } from '../src/observe/cards.js';
import { readMenu } from '../src/observe/screen.js';
import { isOwnAttachmentsDir, isTrustedDir, launchAutoPolicy } from '../src/pane/session.js';
import { FakeHost, startExecutor, bid, input, quietLog, run, setup, tmp } from './helpers.js';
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

/** Substitute the directory path and shift the cursor glyph (`❯`) in `claude-add-dir-trust.txt`. */
function claudeAddDirScreen(raw: string, dirPath: string, cursor: 1 | 2): string {
  const withPath = raw.replace('/home/demo/.local/share/agents-io-exec/state/session-files/attachments/b_session01', dirPath);
  if (cursor === 1) return withPath;
  return withPath.replace(' ❯ No, exit', '   No, exit').replace('   Yes, add it', ' ❯ Yes, add it');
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
  const exec: RunningExecutor = await startExecutor({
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
  it('captured Claude Code folder-trust screen (no policy, delayed TUI cursor redraw): auto-answers down+enter without opening a request and completes first turn', async () => {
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
          // Simulate a real terminal TUI taking 2 reads to redraw cursor after `down` (the pre-189 HOME failure).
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

    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(t.host).filter((b) => b.t === 'request.opened')).toEqual([]);
    expect(t.herdr.keys.map((k) => k.keys[0])).toEqual(['down', 'enter']);
    expect(bodies(t.host).some((b) => b.t === 'text.snapshot' && b.text === 'ok')).toBe(true);
    const readyBound = [...bodies(t.host)].reverse().find((b) => b.t === 'session.bound') as { observe?: { starting?: boolean; input?: string } };
    expect(readyBound.observe).toMatchObject({ input: 'pane' });
    expect(readyBound.observe?.starting).toBeUndefined();
    expect(t.herdr.closed).toEqual([]);
  }, 15_000);

  it.each(['bypass', 'default'])('Codex folder trust in a tall pane (%s): completes the first turn', async (profile) => {
    const rawTrust = fixture('codex-folder-trust.txt') + '\x1b[0m    \n'.repeat(60);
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

    await t.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'codex', cwd: t.app, run: { ...run, profile }, pane: { start: 'turn' } });
    await t.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'Answer with the single word: ok')] });

    if (profile === 'default') {
      const ev = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
      const card = ev.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
      expect(t.herdr.keys).toEqual([]);
      expect(card.allowedDecisions).toEqual(['answer', 'deny']);
      expect(card.questions?.[0]?.options?.map((o) => o.label)).toEqual(['Trust and continue', 'Back to Agent Command Center']);
      expect(await t.host.cmd({
        cid: execCid.respond(card.requestId), n: 3, op: 'respond', bid: B, gen: 1, he: 1,
        requestId: card.requestId, decision: { kind: 'answer', answers: { menu: 'Trust and continue' } },
      })).toMatchObject({ ok: true, value: { state: 'applied' } });
    }
    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(t.host).filter((b) => b.t === 'request.opened')).toHaveLength(profile === 'default' ? 1 : 0);
    expect(t.herdr.keys.map((k) => k.keys[0])).toEqual(['enter']);
    expect(bodies(t.host).some((b) => b.t === 'text.snapshot' && b.text === 'ok')).toBe(true);
    expect(t.herdr.closed).toEqual([]);
  }, 15_000);

  it('captured Antigravity (agy) folder-trust screen (no policy): auto-answers without opening a request and completes first turn', async () => {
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

    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(t.host).filter((b) => b.t === 'request.opened')).toEqual([]);
    expect(t.herdr.keys.map((k) => k.keys[0])).toEqual(['enter']);
    expect(bodies(t.host).some((b) => b.t === 'text.snapshot' && b.text === 'ok')).toBe(true);
    expect(t.herdr.closed).toEqual([]);
  }, 15_000);

  it('trust: ask and unanswerable trust screens: surface standard request naming program & directory, wait past startTimeoutMs without failing or blind key presses, and complete turn when answered', async () => {
    const rawTrust = fixture('claude-folder-trust.txt');
    let cursor: 1 | 2 = 1;
    let delayedRedrawReads = 0;
    let trusted = false;
    let launchedUuid = '';
    let launchedPrompt = '';

    const t = await startHarness({
      kind: 'claude-code',
      startTimeoutMs: 1000,
      startupPolicy: { trust: 'ask' },
      stub: (st, h, { claudeDir }) => {
        launchedUuid = flag(st.argv, '--session-id')!;
        launchedPrompt = st.argv[st.argv.indexOf('--') + 1]!;
        h.screen = () => {
          if (trusted) return undefined;
          if (delayedRedrawReads > 0) {
            delayedRedrawReads -= 1;
            return claudeTrustWithCursor(rawTrust, 1);
          }
          return claudeTrustWithCursor(rawTrust, cursor);
        };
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

    await t.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'claude', cwd: t.app, run, pane: { start: 'turn', label: 'Trust Ask' } });
    await t.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'Answer with the single word: ok')] });

    const reqEv = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    const card = reqEv.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(reqEv.e.turnId).toBe('turn_1');
    expect(card.kind).toBe('question');
    expect(card.title).toContain('Claude Code');
    expect(card.inputPreview).toContain('/workspace/app');
    expect(card.allowedDecisions).toEqual(['answer', 'deny']);
    expect(card.questions?.[0]?.options?.map((o) => o.label)).toEqual(['No, exit', 'Yes, I trust this folder']);

    // Wait well past startTimeoutMs (1000ms): no deadline fires, no turn failure, tab stays open, zero blind keys.
    await new Promise((r) => setTimeout(r, 1150));
    expect(bodies(t.host).filter((b) => b.t === 'turn.completed')).toEqual([]);
    expect(t.herdr.closed).toEqual([]);
    expect(t.herdr.keys).toEqual([]);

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

    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(t.host).some((b) => b.t === 'text.snapshot' && b.text === 'ok')).toBe(true);
    expect(t.herdr.closed).toEqual([]);

    // Combined screens (extra grants appended to a "yes" option, or bypass/api-key/login cues alongside trust wording)
    // must NEVER be auto-answered as folder trust — they stay a request (or terminal for login).
    for (const [kind, combinedScreen] of [
      [
        'claude-code',
        [
          '─'.repeat(80),
          ' Accessing workspace:',
          ' /workspace/app',
          ' Quick safety check: Is this a project you created or one you trust?',
          ' ❯ No, exit',
          '   Yes, I trust this folder and enable project MCP servers',
          ' Enter to confirm · Esc to cancel',
        ].join('\n'),
      ],
      [
        'claude-code',
        [
          '─'.repeat(80),
          ' Accessing workspace:',
          ' /workspace/app',
          ' Quick safety check: Is this a project you created or one you trust?',
          ' ❯ No, exit',
          '   Yes, proceed and allow hooks',
          ' Enter to confirm · Esc to cancel',
        ].join('\n'),
      ],
      [
        'agy',
        [
          'Accessing workspace:',
          '/workspace/app',
          'Do you trust the contents of this project?',
          '> Yes, continue with full workspace-write access',
          '  No, exit',
          '  ↑/↓ Navigate · enter Confirm',
        ].join('\n'),
      ],
      [
        'claude-code',
        [
          '─'.repeat(80),
          ' WARNING: Claude Code running in Bypass Permissions mode',
          ' Quick safety check: Is this a project you created or one you trust?',
          ' ❯ No, exit',
          '   Yes, proceed',
          ' Enter to confirm · Esc to cancel',
        ].join('\n'),
      ],
      [
        'claude-code',
        [
          '─'.repeat(80),
          ' Detected a custom API key in your environment',
          ' Quick safety check: Is this a project you created or one you trust?',
          ' ❯ No, exit',
          '   Yes, proceed',
          ' Enter to confirm · Esc to cancel',
        ].join('\n'),
      ],
    ] as const) {
      const m = readMenu(kind, combinedScreen)!;
      expect(m).toBeDefined();
      expect(m.promptClass).not.toBe('trust');
      expect(launchAutoPolicy(m, { cwd: '/workspace/app' })).toEqual({ action: 'request' });
    }
    const combinedLogin = readMenu(
      'claude-code',
      [
        '─'.repeat(80),
        ' Select login method:',
        ' Quick safety check: Is this a project you created or one you trust?',
        ' ❯ No, exit',
        '   Yes, proceed',
        ' Enter to confirm · Esc to cancel',
      ].join('\n'),
    )!;
    expect(combinedLogin.promptClass).toBe('login');
    expect(launchAutoPolicy(combinedLogin, { cwd: '/workspace/app' })).toEqual({ action: 'terminal' });

    // `promptClass: 'trust'` with no non-held matching "yes" option falls back to request (never blind keypress).
    const heldTrustMenu = {
      ...readMenu('claude-code', rawTrust)!,
      options: [
        { n: 1, label: 'No, exit', role: 'deny' as const },
        { n: 2, label: 'Yes, I trust this folder', held: 'mode' as const },
      ],
    };
    expect(launchAutoPolicy(heldTrustMenu, { cwd: '/workspace/app' })).toEqual({ action: 'request' });
    const unmatchedYesTrustMenu = {
      ...readMenu('claude-code', rawTrust)!,
      options: [
        { n: 1, label: 'No, exit', role: 'deny' as const },
        { n: 2, label: 'Yes, I trust this folder and enable MCP' },
      ],
    };
    expect(launchAutoPolicy(unmatchedYesTrustMenu, { cwd: '/workspace/app' })).toEqual({ action: 'request' });

    const unfamiliarTrustScreen = [
      '─'.repeat(80),
      ' Accessing workspace:',
      ' /workspace/app',
      ' Quick safety check: Is this a project you created or one you trust?',
      ' ❯ No, exit',
      '   Yes, I trust this folder and enable project MCP servers',
      ' Enter to confirm · Esc to cancel',
    ].join('\n');
    const tNoYes = await startHarness({
      kind: 'claude-code',
      startTimeoutMs: 1000,
      stub: (_st, h) => {
        h.screen = () => unfamiliarTrustScreen;
      },
    });
    await tNoYes.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'claude', cwd: tNoYes.app, run, pane: { start: 'turn' } });
    await tNoYes.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'ping')] });
    const noYesReq = await tNoYes.host.waitFor(() => tNoYes.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    const noYesCard = noYesReq.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(noYesCard.title).toContain('Claude Code');
    expect(noYesCard.inputPreview).toContain('/workspace/app');
    expect(noYesCard.allowedDecisions).toEqual(['answer', 'deny']);
    // Wait past startTimeoutMs: never fails, never presses a blind key, tab stays open.
    await new Promise((r) => setTimeout(r, 1150));
    expect(tNoYes.herdr.keys).toEqual([]);
    expect(bodies(tNoYes.host).filter((b) => b.t === 'turn.completed')).toEqual([]);
    expect(tNoYes.herdr.closed).toEqual([]);
  }, 20_000);

  it('per-machine and per-agent startupPolicy composition: default auto, ask, auto, trustRoots inside/outside, and composed machine+agent overrides', async () => {
    const claudeTrust = readMenu('claude-code', fixture('claude-folder-trust.txt'))!;
    const codexTrust = readMenu('codex', fixture('codex-folder-trust.txt'))!;
    const agyTrust = readMenu('agy', fixture('agy-folder-trust.txt'))!;
    const claudeTheme = readMenu('claude-code', fixture('claude-first-run-theme.txt'))!;
    const claudeBypass = readMenu('claude-code', fixture('claude-bypass-warning.txt'))!;
    const claudeApiKey = readMenu('claude-code', fixture('claude-api-key-approval.txt'))!;
    const claudeLogin = readMenu('claude-code', fixture('claude-login-method.txt'))!;
    const codexLogin = readMenu('codex', fixture('codex-login-method.txt'))!;

    // Pure policy checks across all captured screens: default (no policy, or trust/trustRoots unset) is auto.
    expect(isTrustedDir('/workspace/app', ['/workspace'])).toBe(true);
    expect(isTrustedDir('/workspace', ['/workspace'])).toBe(true);
    expect(isTrustedDir('/workspace-other/app', ['/workspace'])).toBe(false);
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/app' })).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(codexTrust, { kind: 'codex', permissionMode: 'bypass', cwd: '/workspace/app' })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(agyTrust, { cwd: '/workspace/app' })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/elsewhere/app', policy: { cosmetic: 'ask' } })).toEqual({ action: 'auto', targetOption: 2 });

    // Explicit `trust: 'ask'` and `trust: 'auto'`.
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/app', policy: { trust: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(codexTrust, { cwd: '/workspace/app', policy: { trust: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(agyTrust, { cwd: '/workspace/app', policy: { trust: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/elsewhere/app', policy: { trust: 'auto', trustRoots: ['/workspace'] } })).toEqual({ action: 'auto', targetOption: 2 });

    // `trust` unset with `trustRoots` given: auto inside roots, request outside (empty `trustRoots` asks everywhere).
    const machineOnly = mergePaneStartupPolicy({ trustRoots: ['/workspace'] }, undefined);
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/app', policy: machineOnly })).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(codexTrust, { cwd: '/workspace/app', policy: machineOnly })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(agyTrust, { cwd: '/workspace/app', policy: machineOnly })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/elsewhere/app', policy: machineOnly })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/app', policy: { trustRoots: [] } })).toEqual({ action: 'request' });

    // Machine + agent policy composition.
    const agentAsk = mergePaneStartupPolicy({ trustRoots: ['/workspace'] }, { trust: 'ask' });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/app', policy: agentAsk })).toEqual({ action: 'request' });
    const agentAuto = mergePaneStartupPolicy({ trustRoots: ['/workspace'] }, { trust: 'auto' });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/elsewhere/app', policy: agentAuto })).toEqual({ action: 'auto', targetOption: 2 });
    const agentAutoOverAsk = mergePaneStartupPolicy({ trust: 'ask' }, { trust: 'auto' });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/elsewhere/app', policy: agentAutoOverAsk })).toEqual({ action: 'auto', targetOption: 2 });
    const agentNarrow = mergePaneStartupPolicy({ trust: 'auto' }, { trustRoots: ['/workspace/safe'] });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/safe/sub', policy: agentNarrow })).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/unsafe', policy: agentNarrow })).toEqual({ action: 'request' });
    const agentRootsOverAsk = mergePaneStartupPolicy({ trust: 'ask' }, { trustRoots: ['/workspace/safe'] });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/safe/sub', policy: agentRootsOverAsk })).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(claudeTrust, { cwd: '/workspace/unsafe', policy: agentRootsOverAsk })).toEqual({ action: 'request' });

    // Other startup prompt classes obey policy overrides; login is ALWAYS terminal.
    expect(launchAutoPolicy(claudeTheme, { policy: { cosmetic: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(claudeBypass, { permissionMode: 'bypassPermissions', policy: { bypassWarning: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(claudeApiKey, { injectedApiKey: true, policy: { apiKey: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(claudeLogin, { policy: { trust: 'auto', cosmetic: 'auto' } })).toEqual({ action: 'terminal' });
    expect(launchAutoPolicy(codexLogin, { policy: { trust: 'auto', cosmetic: 'auto' } })).toEqual({ action: 'terminal' });

    // End-to-end machine `pane.startupPolicy.trustRoots` overridden by per-agent `startupPolicy`:
    // 1) agent `trustRoots` trusts `t.app` -> auto-answers without opening a card.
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

    // 2) machine `trustRoots` does NOT include `tOut.outside` -> opens request card instead of auto-answering.
    const tOut = await startHarness({
      kind: 'claude-code',
      startupPolicy: { trustRoots: ['/only-this-root'] },
      stub: (_st, h) => {
        h.screen = () => rawTrust;
      },
    });
    await tOut.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'claude', cwd: tOut.outside, run, pane: { start: 'turn' } });
    await tOut.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'ping')] });
    const outReq = await tOut.host.waitFor(() => tOut.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    expect((outReq.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>).allowedDecisions).toEqual(['answer', 'deny']);
    expect(tOut.herdr.keys).toEqual([]);
  }, 20_000);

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

  it('captured Claude Code 2.1.326 add-dir screen: auto-answers executor own attachmentsDir (even with trustRoots), applies trustRoots to OTHER dirs (not cwd), respects trust: ask, rejects look-alike/symlink paths, and keeps mid-session add-dir as a request', async () => {
    const rawAddDir = fixture('claude-add-dir-trust.txt');
    const rawWsTrust = fixture('claude-folder-trust.txt');

    // 1. Pure real-path & policy checks (prefix match, subdirectory, symlinks in/out of state dir, other dirs inside/outside trustRoots, trust: ask).
    const sandbox = tmp('aio-add-dir-policy-');
    const stateDir = join(sandbox, 'session-files');
    const ownAttach = join(stateDir, 'attachments', 'b_s01');
    const prefixEvil = join(stateDir, 'attachments', 'b_s01-evil');
    const subEvil = join(ownAttach, 'nested');
    const outsideDir = join(sandbox, 'outside-secret');
    const symlinkOut = join(stateDir, 'attachments', 'b_symlink_out');
    const symlinkInto = join(sandbox, 'alias-to-attach');
    const workspaceRoot = join(sandbox, 'workspace');
    const workspaceApp = join(workspaceRoot, 'app');
    const workspaceExtra = join(workspaceRoot, 'extra');
    const symlinkInWorkspaceToOutside = join(workspaceRoot, 'escape-link');
    mkdirSync(subEvil, { recursive: true });
    mkdirSync(prefixEvil, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(workspaceApp, { recursive: true });
    mkdirSync(workspaceExtra, { recursive: true });
    symlinkSync(outsideDir, symlinkOut);
    symlinkSync(ownAttach, symlinkInto);
    symlinkSync(outsideDir, symlinkInWorkspaceToOutside);

    const menuFor = (p: string) => readMenu('claude-code', claudeAddDirScreen(rawAddDir, p, 1))!;
    // Executor's own directory (both logical path and realpath, with or without trailing slash): auto!
    expect(isOwnAttachmentsDir(ownAttach, ownAttach, stateDir)).toBe(true);
    expect(isOwnAttachmentsDir(realpathSync(ownAttach), ownAttach, stateDir)).toBe(true);
    expect(isOwnAttachmentsDir(`${ownAttach}/`, ownAttach, stateDir)).toBe(true);
    expect(launchAutoPolicy(menuFor(ownAttach), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir })).toEqual({ action: 'auto', targetOption: 2 });
    // Even when trustRoots restricts workspaces to workspaceRoot, executor's own attachmentsDir is still auto-answered.
    expect(
      launchAutoPolicy(menuFor(ownAttach), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trustRoots: [workspaceRoot] } }),
    ).toEqual({ action: 'auto', targetOption: 2 });
    // `trust: ask` still asks even for executor's own attachmentsDir.
    expect(
      launchAutoPolicy(menuFor(ownAttach), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trust: 'ask' } }),
    ).toEqual({ action: 'request' });

    // Look-alike paths: prefix match, subdirectory, parent, symlink pointing out of state dir, symlink pointing into attachmentsDir,
    // dot-segment traversal (`symlinkInto/.`, `symlinkInto/nested/..`), external intermediate symlink (`symlinkToAttachments/b_s01`) -> ALL rejected!
    const symlinkToAttachments = join(sandbox, 'ext-attachments-link');
    symlinkSync(join(stateDir, 'attachments'), symlinkToAttachments);
    const brokenSymlinkInWorkspace = join(workspaceRoot, 'broken-escape');
    symlinkSync(join(sandbox, 'does-not-exist-outside'), brokenSymlinkInWorkspace);
    const loopA = join(workspaceRoot, 'loop-a');
    const loopB = join(workspaceRoot, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const symlinkedAttachmentsState = join(sandbox, 'state-symlinked-attachments');
    mkdirSync(symlinkedAttachmentsState, { recursive: true });
    symlinkSync(join(stateDir, 'attachments'), join(symlinkedAttachmentsState, 'attachments'));

    for (const badPath of [
      prefixEvil,
      subEvil,
      join(stateDir, 'attachments'),
      symlinkOut,
      `${symlinkOut}/`,
      symlinkInto,
      `${symlinkInto}/`,
      `${symlinkInto}/.`,
      `${symlinkInto}/nested/..`,
      join(symlinkToAttachments, 'b_s01'),
      outsideDir,
    ]) {
      expect(isOwnAttachmentsDir(badPath, ownAttach, stateDir), `isOwnAttachmentsDir(${badPath})`).toBe(false);
      expect(
        launchAutoPolicy(menuFor(badPath), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir }),
        `default policy must NOT auto-answer ${badPath}`,
      ).toEqual({ action: 'request' });
      expect(
        launchAutoPolicy(menuFor(badPath), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trustRoots: [workspaceRoot] } }),
        `trustRoots must NOT auto-answer ${badPath}`,
      ).toEqual({ action: 'request' });
    }
    // Symlinked `attachments` parent inside `sessionFilesDir` is also rejected.
    expect(isOwnAttachmentsDir(join(symlinkedAttachmentsState, 'attachments', 'b_s01'), join(symlinkedAttachmentsState, 'attachments', 'b_s01'), symlinkedAttachmentsState)).toBe(false);
    // If attachmentsDir itself were replaced by a symlink pointing outside stateDir, it is also rejected.
    expect(isOwnAttachmentsDir(symlinkOut, symlinkOut, stateDir)).toBe(false);
    // Symlink inside trustRoots pointing outside trustRoots (existing, nonexistent subpath, broken symlink, symlink loop) is NOT trusted.
    expect(isTrustedDir(symlinkInWorkspaceToOutside, [workspaceRoot])).toBe(false);
    expect(isTrustedDir(join(symlinkInWorkspaceToOutside, 'nonexistent'), [workspaceRoot])).toBe(false);
    expect(isTrustedDir(brokenSymlinkInWorkspace, [workspaceRoot])).toBe(false);
    expect(isTrustedDir(join(brokenSymlinkInWorkspace, 'sub'), [workspaceRoot])).toBe(false);
    expect(isTrustedDir(loopA, [workspaceRoot])).toBe(false);
    expect(
      launchAutoPolicy(menuFor(symlinkInWorkspaceToOutside), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trustRoots: [workspaceRoot] } }),
    ).toEqual({ action: 'request' });

    // Launch-time guard: when `launchAddDirs` is provided (live PaneSession), a directory NOT passed via `--add-dir` at launch
    // (e.g., Turn 1 prompt `/add-dir /workspace/extra` or `/add-dir /outside`) is NEVER auto-answered even under `trust: 'auto'` or `trustRoots`.
    expect(
      launchAutoPolicy(menuFor(workspaceExtra), {
        cwd: workspaceApp,
        attachmentsDir: ownAttach,
        sessionFilesDir: stateDir,
        launchAddDirs: [ownAttach],
        policy: { trustRoots: [workspaceRoot] },
      }),
    ).toEqual({ action: 'request' });
    expect(
      launchAutoPolicy(menuFor(outsideDir), {
        cwd: workspaceApp,
        attachmentsDir: ownAttach,
        sessionFilesDir: stateDir,
        launchAddDirs: [ownAttach],
        policy: { trust: 'auto' },
      }),
    ).toEqual({ action: 'request' });
    // When that directory WAS passed via `--add-dir` at launch, `trustRoots` / `trust: 'auto'` applies to THAT path.
    expect(
      launchAutoPolicy(menuFor(workspaceExtra), {
        cwd: outsideDir,
        attachmentsDir: ownAttach,
        sessionFilesDir: stateDir,
        launchAddDirs: [ownAttach, workspaceExtra],
        policy: { trustRoots: [workspaceRoot] },
      }),
    ).toEqual({ action: 'auto', targetOption: 2 });

    // Another directory: existing trust / trustRoots rule applied to THAT path, NOT to cwd.
    expect(
      launchAutoPolicy(menuFor(workspaceExtra), { cwd: outsideDir, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trustRoots: [workspaceRoot] } }),
    ).toEqual({ action: 'auto', targetOption: 2 });
    expect(
      launchAutoPolicy(menuFor(outsideDir), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trustRoots: [workspaceRoot] } }),
    ).toEqual({ action: 'request' });
    expect(
      launchAutoPolicy(menuFor(outsideDir), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trust: 'auto' } }),
    ).toEqual({ action: 'auto', targetOption: 2 });
    expect(
      launchAutoPolicy(menuFor(workspaceExtra), { cwd: workspaceApp, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trustRoots: [workspaceRoot], trust: 'ask' } }),
    ).toEqual({ action: 'request' });
    rmSync(sandbox, { recursive: true, force: true });

    // 2. End-to-end PaneSession: chained workspace-trust + add-dir-trust for executor's own attachmentsDir (with delayed redraw) -> auto-answered with zero requests,
    //    AND then mid-session "Adding a new directory:" after ready -> MUST open a request card (never auto-answered!).
    let stage: 'ws_trust' | 'add_dir' | 'ready' | 'mid_add_dir' = 'ws_trust';
    let cursor: 1 | 2 = 1;
    let delayedRedrawReads = 0;
    let launchedUuid = '';
    let launchedPrompt = '';
    let passedAttachDir = '';

    const t = await startHarness({
      kind: 'claude-code',
      startTimeoutMs: 1000,
      stub: (st, h, { claudeDir }) => {
        launchedUuid = flag(st.argv, '--session-id')!;
        passedAttachDir = flag(st.argv, '--add-dir')!;
        launchedPrompt = st.argv[st.argv.indexOf('--') + 1]!;
        h.screen = () => {
          if (stage === 'ready') return undefined;
          if (stage === 'ws_trust') return claudeTrustWithCursor(rawWsTrust, cursor);
          if (delayedRedrawReads > 0) {
            delayedRedrawReads -= 1;
            return claudeAddDirScreen(rawAddDir, passedAttachDir, 1);
          }
          return claudeAddDirScreen(rawAddDir, passedAttachDir, cursor);
        };
        h.onKey = (_pane, key) => {
          if (stage === 'ws_trust') {
            if (key === 'down') cursor = 2;
            else if (key === 'enter' && cursor === 2) {
              stage = 'add_dir';
              cursor = 1;
            }
          } else if (stage === 'add_dir') {
            if (key === 'down' && cursor === 1) {
              cursor = 2;
              delayedRedrawReads = 2;
            } else if (key === 'enter' && cursor === 2) {
              stage = 'ready';
              writeRegistry(claudeDir, h.shellPid, launchedUuid, st.cwd);
              writeTurn(claudeDir, st.cwd, launchedUuid, launchedPrompt, 'ok', { n: 1 });
            }
          } else if (stage === 'mid_add_dir') {
            if (key === 'down' && cursor === 1) cursor = 2;
            else if (key === 'enter' && cursor === 2) {
              stage = 'ready';
            }
          }
        };
      },
    });

    await t.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'claude', cwd: t.app, run, pane: { start: 'turn', label: 'Add Dir Auto' } });
    await t.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'Answer with the single word: ok')] });

    await t.host.waitFor(() => bodies(t.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(passedAttachDir).toContain('attachments');
    expect(bodies(t.host).filter((b) => b.t === 'request.opened')).toEqual([]);
    expect(t.herdr.keys.map((k) => k.keys[0])).toEqual(['down', 'enter', 'down', 'enter']);

    // Now simulate the exact same screen appearing MID-SESSION (after `phase === 'ready'`): even for `passedAttachDir`, it MUST open a request card!
    const keysBeforeMid = t.herdr.keys.length;
    stage = 'mid_add_dir';
    cursor = 1;
    t.herdr.agentStatus = 'blocked';
    const midReqEv = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    const midCard = midReqEv.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(midCard.kind).toBe('question');
    expect(midCard.title).toContain('Claude Code');
    expect(midCard.inputPreview).toContain('Adding a new directory:');
    expect(midCard.allowedDecisions).toEqual(['answer', 'deny']);
    expect(t.herdr.keys.length).toBe(keysBeforeMid);

    // Answering the mid-session card remotely presses down + enter.
    const ansMid = await t.host.cmd({
      cid: execCid.respond(midCard.requestId),
      n: 3,
      op: 'respond',
      bid: B,
      gen: 1,
      he: 1,
      requestId: midCard.requestId,
      decision: { kind: 'answer', answers: { menu: 'Yes, add it' } },
    });
    expect(ansMid).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(t.herdr.keys.slice(keysBeforeMid).map((k) => k.keys[0])).toEqual(['down', 'enter']);

    // 3. End-to-end PaneSession with `trust: 'ask'`: even executor's own attachmentsDir opens a request card and completes Turn 1 once answered.
    let askCursor: 1 | 2 = 1;
    let askDone = false;
    let askUuid = '';
    let askPrompt = '';
    let askAttach = '';
    const tAsk = await startHarness({
      kind: 'claude-code',
      startTimeoutMs: 1000,
      startupPolicy: { trust: 'ask' },
      stub: (st, h, { claudeDir }) => {
        askUuid = flag(st.argv, '--session-id')!;
        askAttach = flag(st.argv, '--add-dir')!;
        askPrompt = st.argv[st.argv.indexOf('--') + 1]!;
        h.screen = () => (askDone ? undefined : claudeAddDirScreen(rawAddDir, askAttach, askCursor));
        h.onKey = (_p, k) => {
          if (askDone) return;
          if (k === 'down') askCursor = 2;
          else if (k === 'enter' && askCursor === 2) {
            askDone = true;
            writeRegistry(claudeDir, h.shellPid, askUuid, st.cwd);
            writeTurn(claudeDir, st.cwd, askUuid, askPrompt, 'ask-ok', { n: 1 });
          }
        };
      },
    });
    await tAsk.host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'claude', cwd: tAsk.app, run, pane: { start: 'turn' } });
    await tAsk.host.cmd({ cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'hello')] });
    const askReqEv = await tAsk.host.waitFor(() => tAsk.host.evs(B).find((e) => e.e.body.t === 'request.opened'));
    const askCard = askReqEv.e.body as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(tAsk.herdr.keys).toEqual([]);
    await tAsk.host.cmd({
      cid: execCid.respond(askCard.requestId),
      n: 3,
      op: 'respond',
      bid: B,
      gen: 1,
      he: 1,
      requestId: askCard.requestId,
      decision: { kind: 'answer', answers: { menu: 'Yes, add it' } },
    });
    await tAsk.host.waitFor(() => bodies(tAsk.host).some((b) => b.t === 'turn.completed' && b.turnId === 'turn_1' && b.status === 'completed'));
    expect(bodies(tAsk.host).some((b) => b.t === 'text.snapshot' && b.text === 'ask-ok')).toBe(true);
  }, 25_000);
});
