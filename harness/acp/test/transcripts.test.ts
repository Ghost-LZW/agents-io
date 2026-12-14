import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NewSessionResponse, SessionNotification } from '@agentclientprotocol/sdk';
import type { HarnessEvent } from '@agents-io/protocol';
import { checkEventStream, formatTranscript, matchModeOf, readTranscript, type Transcript, type TranscriptTap } from '@agents-io/testkit';
import { AcpHarness } from '../src/index.js';
import { loader, root } from './acp-helpers.js';
import { ACP_SCENARIOS, events } from './transcript-scenarios.js';

/*
 * A real ACP agent's exchanges (Claude Code's ACP agent, `@agentclientprotocol/claude-agent-acp`
 * 0.110.1, model gpt-6-sol), recorded (`harness/acp/scripts/record-transcripts.ts`) as
 * language-neutral transcripts (docs/design/conformance-fixtures §2, protocol `acp`), replayed
 * through the real adapter: `aio-transcript-replay` stands where the agent would, over stdio, and
 * fails (exit 3) on any frame that differs from the expected exchange. The permission case below
 * exercises both ways to select the same mode. The session does what the recording did (`transcript-scenarios.ts`).
 */

const DIR = join(root, 'packages', 'testkit', 'conformance', 'transcripts', 'acp');
const REPLAY = join(root, 'packages', 'testkit', 'src', 'transcript-replay.ts');

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

interface Replayed {
  t: Transcript;
  events: HarnessEvent[];
  /** `checkEventStream` of the session's events (HC-1). */
  violations: ReturnType<typeof checkEventStream>;
  of<T extends HarnessEvent['body']['t']>(t: T): Extract<HarnessEvent['body'], { t: T }>[];
}

type ModeMethod = 'session/set_config_option' | 'session/set_mode';

/** The recording offers both mode APIs but predates the adapter's preference for the select.
 * Keep the original exchange intact on disk. Each variant has exactly one acceptable wire sequence. */
function permissionVariant(t: Transcript, method: ModeMethod): void {
  expect(matchModeOf(t)).toBe('exact');
  const frames = t.entries.filter((e) => e.type !== 'runtime_exit');
  const inbound = frames.filter((e) => e.type === 'emit_inbound');
  const opened = (inbound.find((e) => e.label === 'session/new')!.frame as { result: NewSessionResponse }).result;
  const changed = inbound.map((e) => (e.frame as { params?: SessionNotification }).params?.update)
    .find((u) => u?.sessionUpdate === 'config_option_update')!;
  expect(opened.modes?.currentModeId).toBe('auto');
  expect(opened.configOptions?.find((o) => o.id === 'mode')).toMatchObject({ category: 'mode', type: 'select', currentValue: 'auto' });
  expect(changed.configOptions.find((o) => o.id === 'mode')).toMatchObject({ currentValue: 'default' });
  if (method === 'session/set_mode') {
    // A legacy agent advertises modes without a mode select. Replay every recorded outbound frame.
    opened.configOptions = opened.configOptions!.filter((o) => o.id !== 'mode');
    changed.configOptions = changed.configOptions.filter((o) => o.id !== 'mode');
    return;
  }

  // Keep both advertisements. The config response returns the full options from the recorded update.
  const exchange = frames.filter((e) => e.label === 'session/set_mode');
  const rpc = { jsonrpc: '2.0', id: 2 };
  const sessionId = opened.sessionId;
  expect(exchange).toEqual([
    { type: 'expect_outbound', label: 'session/set_mode', frame: { ...rpc, method: 'session/set_mode', params: { sessionId, modeId: 'default' } } },
    { type: 'emit_inbound', label: 'session/set_mode', frame: { ...rpc, result: {} } },
  ]);
  for (const entry of exchange) {
    entry.label = method;
    entry.frame = entry.type === 'expect_outbound'
      ? { ...rpc, method, params: { sessionId, configId: 'mode', value: 'default' } }
      : { ...rpc, result: { configOptions: changed.configOptions } };
  }
}

/** Plays the scenario `name` through an AcpHarness whose agent is the transcript's replay. */
async function replay(name: string, variant?: { prepare(t: Transcript): void; record: TranscriptTap }): Promise<Replayed> {
  const sc = ACP_SCENARIOS.find((s) => s.name === name)!;
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'aio-acp-replay-'));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  let file = join(DIR, `${name}.ndjson`);
  const t = readTranscript(file);
  if (variant) {
    variant.prepare(t);
    file = join(workspace, `${name}.ndjson`);
    writeFileSync(file, formatTranscript(t));
  }
  const stderr: string[] = [];
  const harness = new AcpHarness({
    command: process.execPath,
    args: [...loader, REPLAY, file],
    record: variant?.record,
    log: (level, msg) => {
      if (msg.startsWith('agent stderr: ')) stderr.push(msg);
      else if (level !== 'debug') stderr.push(`${level}: ${msg}`);
    },
    ...(sc.profiles ? { profiles: sc.profiles } : {}),
  });
  cleanups.push(() => harness.dispose());
  const s = await harness.open({ sessionKey: 's1', generation: 1, cwd: workspace, run: sc.run, ...(sc.before ? { resume: 'session-1' } : {}) });
  const ev = events(s);
  try {
    await sc.drive(s, { all: ev.all, until: (p) => ev.until(p, 10_000) });
  } catch (e) {
    throw new Error(`${(e as Error).message}\n--- replay ---\n${stderr.join('\n')}`);
  }
  await s.close('replayed');
  await ev.done;
  await harness.dispose();
  // The replay's last words reach its stderr just after it exits.
  await new Promise((r) => setTimeout(r, 100));
  // Every recorded line was played, and nothing differed (the replay exits 0 only then; a frame it did not expect is on its stderr).
  expect(stderr.join('\n')).toBe('');
  const violations = checkEventStream(ev.all, { turnInputs: { t1: ['in-1'] } });
  return { t, events: ev.all, violations, of: (k) => ev.all.flatMap((e) => (e.body.t === k ? [e.body as never] : [])) };
}

/** The agent's answer in the transcript: its message chunks after the last prompt. */
function recordedAnswer(t: Transcript): string {
  const prompts = t.entries.map((e, i) => (e.type === 'expect_outbound' && (e.frame as { method?: string }).method === 'session/prompt' ? i : -1)).filter((i) => i >= 0);
  return t.entries
    .slice(prompts.at(-1)! + 1)
    .flatMap((e) => {
      const u = e.type === 'emit_inbound' ? (e.frame as { method?: string; params?: { update?: { sessionUpdate?: string; content?: { text?: string } } } }) : undefined;
      return u?.method === 'session/update' && u.params?.update?.sessionUpdate === 'agent_message_chunk' ? [u.params.update.content?.text ?? ''] : [];
    })
    .join('');
}

describe('recorded ACP transcripts (Claude Code ACP agent 0.110.1), replayed through the adapter', () => {
  it('a plain turn: the adapter writes exactly the recorded frames (initialize with no fs or terminal capability, session/new, session/prompt, session/close) and maps the answer to a conforming stream #HC-1', async () => {
    const r = await replay('plain-turn');
    expect(r.violations).toEqual([]);
    expect(r.t.header).toMatchObject({ provider: 'acp', protocol: 'acp', version: '0.110.1' });
    expect(r.of('input.consumed')).toEqual([expect.objectContaining({ inputIds: ['in-1'], turnId: 't1' })]);
    expect(r.of('text.snapshot').filter((x) => x.final).at(-1)?.text).toBe(recordedAnswer(r.t).trim());
    expect(r.of('turn.completed')).toEqual([expect.objectContaining({ turnId: 't1', status: 'completed', usage: expect.objectContaining({ outputTokens: expect.any(Number) }) })]);
  });

  it.each(['session/set_config_option', 'session/set_mode'] as const)('a permission: a restricted turn with no mode configured selects default via %s before the prompt, allows the command once and completes #HC-1 #RQ-1', async (method) => {
    const outbound: unknown[] = [];
    const r = await replay('permission', {
      prepare: (t) => permissionVariant(t, method),
      record: (direction, frame) => {
        if (direction === 'outbound') outbound.push(frame);
      },
    });
    expect(r.violations).toEqual([]);
    const params = method === 'session/set_mode'
      ? { sessionId: 'session-1', modeId: 'default' }
      : { sessionId: 'session-1', configId: 'mode', value: 'default' };
    expect(outbound).toEqual([
      expect.objectContaining({ method: 'initialize' }),
      expect.objectContaining({ method: 'session/new' }),
      { jsonrpc: '2.0', id: 2, method, params },
      expect.objectContaining({ method: 'session/prompt' }),
      { jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } },
      expect.objectContaining({ method: 'session/close' }),
    ]);
    expect(r.of('request.opened')).toHaveLength(1);
    const [opened] = r.of('request.opened');
    expect(opened).toMatchObject({ kind: 'tool_approval', title: 'touch approved.txt', risk: { writes: true }, inputPreview: 'touch approved.txt', allowedDecisions: ['allow_once', 'allow_session', 'deny', 'native'], allowAlways: false });
    expect(r.of('request.resolved')).toEqual([expect.objectContaining({ requestId: opened!.requestId, decision: { kind: 'allow_once' } })]);
    expect(r.of('item.completed')).toEqual([expect.objectContaining({ item: expect.objectContaining({ type: 'command', status: 'completed' }) })]);
    expect(r.of('turn.completed')).toEqual([expect.objectContaining({ turnId: 't1', status: 'completed' })]);
  });

  it('a cancel: session/cancel once the answer started, and the turn ends interrupted with its input consumed #HC-1 #IN-1', async () => {
    const r = await replay('cancel');
    expect(r.violations).toEqual([]);
    expect(r.of('input.consumed').flatMap((c) => c.inputIds)).toEqual(['in-1']);
    expect(r.of('turn.completed')).toEqual([expect.objectContaining({ turnId: 't1', status: 'interrupted' })]);
  });

  it('a load: session/load on a new agent process; the conversation it replays before answering is no event, the next turn is #RS-1 #HC-1', async () => {
    const r = await replay('load');
    expect(r.violations).toEqual([]);
    // The three native meter updates all follow session/prompt, including two with the
    // same token count. No messages or usage may be emitted by session/load's replay.
    expect(r.events.filter((e) => e.durability === 'durable').map((e) => e.body.t)).toEqual([
      'session.bound', 'turn.started', 'usage', 'input.consumed', 'usage', 'usage', 'text.snapshot', 'text.snapshot', 'turn.completed',
    ]);
    expect(r.events.filter((e) => e.body.t === 'usage')).toMatchObject(
      [19_314, 18_704, 18_704].map((used) => ({
        turnId: 't1', body: { context: { used, limit: 1_000_000, limitSource: 'harness' } },
      })),
    );
    expect(r.of('session.bound')).toEqual([{ t: 'session.bound', nativeId: 'session-1' }]);
    expect(r.of('text.snapshot').filter((x) => x.final).at(-1)?.text).toBe(recordedAnswer(r.t).trim());
  });
});
