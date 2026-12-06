import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COMPACTION_SUMMARY_MAX, EXEC_HOST_FEATURES, ExecExecutorFrame, errors, type HarnessEvent, type SessionEvent } from '@agents-io/protocol';
import { SqliteSessionLog } from '@agents-io/session';
import { historyPage } from '@agents-io/kernel';
import { evFrame } from '../../src/bindings.js';
import { AgyTranscriptParser, agyInputLine, agyOpensTurn } from '../../src/observe/parse-agy.js';
import { ClaudeTranscriptParser } from '../../src/observe/parse-claude.js';
import { CodexTranscriptParser } from '../../src/observe/parse-codex.js';
import { ObserveSession, type ObsCursor } from '../../src/observe/session.js';
import type { Observer } from '../../src/observe/observer.js';
import type { ObservedLocal } from '../../src/observe/discover.js';

/*
 * Durable compaction boundaries, summary carriage, running/failed states, and pre-compaction
 * history preservation (INVARIANTS HC-10). Uses made-up fixtures shaped after real Claude Code,
 * Codex, and agy transcripts.
 */

const dirs: string[] = [];
const mkDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'aio-compact-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const jsonl = (lines: unknown[]) => `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;

function stubObserver(getTarget: () => ObservedLocal | undefined): Observer {
  return {
    adopted: new Set<string>(),
    discovery: { findTranscript: () => undefined },
    snapshot: async () => {
      const t = getTarget();
      return t ? [t] : [];
    },
  } as unknown as Observer;
}

describe('compaction boundary and history preservation (HC-10)', () => {
  it('Claude Code transcript: compact_boundary + isCompactSummary pair under one compactionId with sizes and summary text, and summary is a detail notice never a prompt or reply #HC-10', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkcc0001', cwd: '/work/demo', now: () => 0 });
    const summaryText = 'This session is being continued from a previous conversation. Summary of earlier work on the parser.';
    const lines = [
      {
        type: 'user',
        uuid: 'u-1',
        promptId: 'p-1',
        timestamp: '2026-12-06T10:00:00.000Z',
        message: { role: 'user', content: 'Inspect the config loader.' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        timestamp: '2026-12-06T10:00:05.000Z',
        message: { id: 'm-1', model: 'claude-demo-1', content: [{ type: 'text', text: 'Config loader looks clean.' }], stop_reason: 'end_turn' },
      },
      { type: 'system', subtype: 'turn_duration', durationMs: 5000, uuid: 'd-1', timestamp: '2026-12-06T10:00:06.000Z' },
      {
        parentUuid: null,
        logicalParentUuid: 'd-1',
        isSidechain: false,
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        isMeta: false,
        level: 'info',
        uuid: 'cb-1',
        timestamp: '2026-12-06T10:05:00.000Z',
        compactMetadata: { trigger: 'manual', preTokens: 168361, postTokens: 5978, durationMs: 53511 },
      },
      {
        parentUuid: 'cb-1',
        isSidechain: false,
        type: 'user',
        uuid: 'cs-1',
        timestamp: '2026-12-06T10:05:01.000Z',
        isVisibleInTranscriptOnly: true,
        isCompactSummary: true,
        summarizedTurnPromptUuids: ['u-1'],
        message: { role: 'user', content: summaryText },
      },
      {
        type: 'user',
        uuid: 'u-2',
        promptId: 'p-2',
        timestamp: '2026-12-06T10:06:00.000Z',
        message: { role: 'user', content: 'Now add unit tests.' },
      },
      {
        type: 'assistant',
        uuid: 'a-2',
        timestamp: '2026-12-06T10:06:04.000Z',
        message: { id: 'm-2', model: 'claude-demo-1', content: [{ type: 'text', text: 'Added unit tests.' }], stop_reason: 'end_turn' },
      },
      { type: 'system', subtype: 'turn_duration', durationMs: 4000, uuid: 'd-2', timestamp: '2026-12-06T10:06:05.000Z' },
    ];
    const events = lines.flatMap((l) => p.line(l));
    const compacted = events.filter((e) => e.body.t === 'session.compacted');
    // Boundary emits with sizes, then summary line updates the same compactionId with summary text + compactedTurns.
    expect(compacted).toHaveLength(2);
    expect(compacted[0]).toMatchObject({
      ts: Date.parse('2026-12-06T10:05:00.000Z'),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'session.compacted',
        scope: 'context',
        status: 'completed',
        compactionId: 'compaction:cb-1',
        trigger: 'manual',
        preTokens: 168361,
        postTokens: 5978,
        durationMs: 53511,
      },
    });
    expect(compacted[1]!.body).toEqual({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: 'compaction:cb-1',
      trigger: 'manual',
      preTokens: 168361,
      postTokens: 5978,
      durationMs: 53511,
      summary: summaryText,
      summaryChars: summaryText.length,
      compactedTurns: 1,
    });
    // Summary line is classified as a quiet detail notice, never a user_message or assistant reply.
    const summaryNotice = events.find((e) => e.body.t === 'notice' && e.body.message.startsWith('compaction summary'));
    expect(summaryNotice).toMatchObject({
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'other', message: `compaction summary (${summaryText.length} chars)` },
    });
    const userMsgs = events.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'user_message');
    expect(userMsgs.map((e) => (e.body as { item: { title: string } }).item.title)).toEqual(['Inspect the config loader.', 'Now add unit tests.']);
    const snaps = events.filter((e) => e.body.t === 'text.snapshot' && e.body.final);
    expect(snaps.map((e) => (e.body as { text: string }).text)).toEqual(['Config loader looks clean.', 'Added unit tests.']);

    // Oversized summary is clipped to COMPACTION_SUMMARY_MAX with `…`, summaryTruncated: true, and full summaryChars.
    const huge = `This session is being continued ${'x'.repeat(COMPACTION_SUMMARY_MAX + 500)}`;
    const p2 = new ClaudeTranscriptParser({ fileKey: 'fkcc0002', now: () => 0 });
    const legacy = p2.line({
      type: 'user',
      uuid: 'cs-only',
      timestamp: '2026-12-06T11:00:00.000Z',
      isCompactSummary: true,
      summarizedTurnPromptUuids: ['u-1', 'u-2'],
      message: { role: 'user', content: huge },
    });
    const hugeBoundary = legacy.find((e) => e.body.t === 'session.compacted')!.body as {
      summary?: string;
      summaryTruncated?: boolean;
      summaryChars?: number;
      compactedTurns?: number;
      status: string;
    };
    expect(hugeBoundary.status).toBe('completed');
    expect(hugeBoundary.summaryChars).toBe(huge.length);
    expect(hugeBoundary.summaryTruncated).toBe(true);
    expect(hugeBoundary.summary!.length).toBe(COMPACTION_SUMMARY_MAX);
    expect(hugeBoundary.summary!.endsWith('…')).toBe(true);
    expect(hugeBoundary.compactedTurns).toBe(2);
  });

  it('Codex rollout: compacted before ContextCompaction (and reverse) emits session.compacted with tokens, summary text, and duration without duplicating #HC-10', () => {
    const p = new CodexTranscriptParser({ fileKey: 'fkcx0001', now: () => 0 });
    const summary = 'Compacted summary of previous file edits.';
    const lines = [
      { timestamp: '2026-12-06T10:00:00.000Z', ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: 'ct-1' } },
      { timestamp: '2026-12-06T10:00:01.000Z', ordinal: 2, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'ct-1', item: { type: 'UserMessage', id: 'um-1', content: [{ type: 'text', text: 'Check tests' }] } } },
      { timestamp: '2026-12-06T10:00:02.000Z', ordinal: 3, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'ct-1', item: { type: 'AgentMessage', id: 'am-1', phase: 'final_answer', text: 'All green.' } } },
      { timestamp: '2026-12-06T10:00:03.000Z', ordinal: 4, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'ct-1' } },
      // Real Codex rollout order: `compacted` precedes `event_msg` `item_completed` `ContextCompaction`.
      {
        timestamp: '2026-12-06T10:05:00.000Z',
        ordinal: 5,
        type: 'compacted',
        payload: {
          message: summary,
          compaction_response_id: 'resp_compact_1',
          latest_token_usage_record: { usage: { input_tokens: 450224, output_tokens: 3916, total_tokens: 454140 } },
        },
      },
      {
        timestamp: '2026-12-06T10:05:01.000Z',
        ordinal: 6,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'ct-2',
          item: { type: 'ContextCompaction', id: 'cc-1' },
          started_at_ms: 1796499157000,
          completed_at_ms: 1796499165000,
        },
      },
      // A compaction summary injected as a UserMessage is classified as a detail notice, not a user prompt.
      {
        timestamp: '2026-12-06T10:05:02.000Z',
        ordinal: 7,
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 'ct-2', item: { type: 'UserMessage', id: 'um-sum', content: [{ type: 'text', text: 'Another language model started to solve this problem and left notes.' }] } },
      },
    ];
    const events = lines.flatMap((l) => p.line(l));
    const compacted = events.filter((e) => e.body.t === 'session.compacted');
    // `compacted` emits preTokens + summary; `ContextCompaction` enriches the SAME compactionId with durationMs.
    expect(compacted).toHaveLength(2);
    expect(compacted[0]!.body).toEqual({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: 'compaction:resp_compact_1',
      preTokens: 450224,
      summary,
      summaryChars: summary.length,
    });
    expect(compacted[1]!.body).toEqual({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: 'compaction:resp_compact_1',
      preTokens: 450224,
      summary,
      summaryChars: summary.length,
      durationMs: 8000,
    });
    // A third compaction line (`context_compacted`) for the same compaction does not duplicate.
    expect(p.line({ timestamp: '2026-12-06T10:05:01.500Z', ordinal: 6.5, type: 'event_msg', payload: { type: 'context_compacted' } })).toEqual([]);
    const detailNotices = events.filter((e) => e.body.t === 'notice' && e.level === 'detail' && e.body.message.startsWith('compaction summary'));
    expect(detailNotices).toHaveLength(2);
    expect(events.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'user_message')).toHaveLength(1);

    // Reverse order (ContextCompaction first, then compacted with empty message): emits exactly one session.compacted.
    const pRev = new CodexTranscriptParser({ fileKey: 'fkcx0002', now: () => 0 });
    const revEvents = [
      {
        timestamp: '2026-12-06T10:10:00.000Z',
        ordinal: 1,
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 'ct-3', item: { type: 'ContextCompaction', id: 'cc-2' }, started_at_ms: 1000, completed_at_ms: 9500 },
      },
      { timestamp: '2026-12-06T10:10:01.000Z', ordinal: 2, type: 'compacted', payload: { message: '' } },
    ].flatMap((l) => pRev.line(l));
    expect(revEvents.filter((e) => e.body.t === 'session.compacted').map((e) => e.body)).toEqual([
      { t: 'session.compacted', scope: 'context', status: 'completed', compactionId: 'compaction:cc-2', durationMs: 8500 },
    ]);
  });

  it('agy transcript: CHECKPOINT emits running → completed (with tokens, summary, truncation flag) or failed states under the same compactionId, and summary USER_INPUT does not open a turn #HC-10', () => {
    const summaryInput = { step_index: 51, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<CONVERSATION_SUMMARY>\nPrior work\n</CONVERSATION_SUMMARY>' };
    expect(agyOpensTurn(summaryInput)).toBe(false);
    expect(agyInputLine(summaryInput)).toBeUndefined();
    const p = new AgyTranscriptParser({ fileKey: 'fkag0001', now: () => 0 });
    const summary = 'Checkpoint summary covering build and test verification.';
    const running = p.line({
      step_index: 52,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'RUNNING',
      created_at: '2026-12-06T12:00:00Z',
    });
    expect(running.map((e) => e.body)).toEqual([
      { t: 'session.compacted', scope: 'context', status: 'running', compactionId: 'compaction:fkag0001:s52' },
    ]);
    // Duplicate RUNNING emits nothing further.
    expect(p.line({ step_index: 52, source: 'SYSTEM', type: 'CHECKPOINT', status: 'RUNNING', created_at: '2026-12-06T12:00:01Z' })).toEqual([]);

    const done = p.line({
      step_index: 52,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-12-06T12:00:10Z',
      input_tokens: 55226,
      cache_read_tokens: 221530,
      output_tokens: 6738,
      content: summary,
      truncated_fields: ['content'],
    });
    expect(done.filter((e) => e.body.t === 'session.compacted')).toEqual([
      expect.objectContaining({
        ts: Date.parse('2026-12-06T12:00:10Z'),
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'session.compacted',
          scope: 'context',
          status: 'completed',
          compactionId: 'compaction:fkag0001:s52',
          preTokens: 276756,
          postTokens: 6738,
          summary,
          summaryChars: summary.length,
          summaryTruncated: true,
        },
      }),
    ]);
    expect(done.find((e) => e.body.t === 'notice' && e.level === 'detail' && e.body.message === `compaction summary (${summary.length} chars)`)).toBeDefined();
    // Duplicate DONE for the same checkpoint does not emit again.
    expect(p.line({ step_index: 52, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: '2026-12-06T12:00:10Z', content: summary })).toEqual([]);

    // Failed checkpoint emits status: "failed" with error on the same boundary shape.
    const failed = p.line({
      step_index: 90,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'ERROR',
      created_at: '2026-12-06T12:05:00Z',
      error: 'checkpoint model unavailable',
    });
    expect(failed.map((e) => e.body)).toEqual([
      { t: 'session.compacted', scope: 'context', status: 'failed', compactionId: 'compaction:fkag0001:s90', error: 'checkpoint model unavailable' },
    ]);
  });

  it('agy in-place rewrites after a CHECKPOINT (mutation, post-checkpoint turn, pre-checkpoint truncation, and reopen cursor relocation) neither drop nor re-emit events; replay and session.history preserve all pre-compaction events #HC-10', async () => {
    const dir = mkDir();
    const transcriptPath = join(dir, 'transcript.jsonl');
    const nativeId = 'agy-compact-test-1';

    const step0 = { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-06T12:00:00Z', content: '<USER_REQUEST>\nAudit module A\n</USER_REQUEST>' };
    const step1 = { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T12:00:05Z', model: 'demo-model', content: 'Module A looks solid.' };
    const step2Running = { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', status: 'RUNNING', created_at: '2026-12-06T12:01:00Z' };
    const step2Done = { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: '2026-12-06T12:01:05Z', input_tokens: 40000, cache_read_tokens: 120000, output_tokens: 3200, content: 'Summary of module A audit.' };
    const step3Running = { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: '2026-12-06T12:01:10Z', model: 'demo-model', content: 'Continuing...' };
    const step3Done = { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T12:01:15Z', model: 'demo-model', content: 'Finished post-checkpoint follow-up.' };

    writeFileSync(transcriptPath, jsonl([step0, step1, step2Running]));

    const target: ObservedLocal = {
      pid: process.pid,
      owner: `pid:${process.pid}:1`,
      cwd: dir,
      path: transcriptPath,
      entry: {
        ref: 'd_agy1',
        kind: 'agy',
        nativeId,
        bound: true,
        live: true,
        cwd: dir,
        where: { mux: 'herdr', server: 'default', pane: 'w1:p1' },
        state: 'running',
        input: 'none',
      },
    };

    const log = new SqliteSessionLog();
    const sessionKey = 'observe:m1/agy-compact-test-1';
    const collected: HarnessEvent[] = [];
    let lastCursor: ObsCursor | undefined;

    const record = (e: HarnessEvent) => {
      collected.push(e);
      const obs = (e.native as { obs?: ObsCursor } | undefined)?.obs;
      if (obs) lastCursor = obs;
      log.append(sessionKey, { ...e, harness: 'observe-agy', generation: 1, visibility: 'participants' });
    };

    const s1 = new ObserveSession({
      kind: 'agy',
      observer: stubObserver(() => target),
      pace: { runningMs: 15, idleMs: 15, scanMs: 5000 },
      alive: () => true,
      target,
      nativeId,
      path: transcriptPath,
    });
    s1.start();

    const pump = (async () => {
      for await (const e of s1.events) record(e);
    })();

    const waitFor = async (pred: () => boolean, label: string) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`timed out waiting for ${label}`);
    };

    // 1. Initial turn recorded; RUNNING checkpoint emits running state of session.compacted.
    await waitFor(
      () => collected.some((e) => e.body.t === 'turn.completed') && collected.some((e) => e.body.t === 'session.compacted' && e.body.status === 'running'),
      'initial turn.completed + checkpoint running',
    );

    // 2. In-place rewrite: CHECKPOINT mutates RUNNING -> DONE, followed by a post-checkpoint harness turn RUNNING.
    writeFileSync(transcriptPath, jsonl([step0, step1, step2Done, step3Running]));
    await waitFor(
      () =>
        collected.some((e) => e.body.t === 'session.compacted' && e.body.status === 'completed') &&
        collected.some((e) => e.body.t === 'text.snapshot' && e.body.text === 'Continuing...'),
      'checkpoint DONE + step3 RUNNING',
    );

    // 3. In-place rewrite: step3 mutates RUNNING -> DONE (triggers rewritten='lost' while last USER_INPUT is step0 before checkpoint!).
    writeFileSync(transcriptPath, jsonl([step0, step1, step2Done, step3Done]));
    await waitFor(() => collected.some((e) => e.body.t === 'text.snapshot' && e.body.final && e.body.text === 'Finished post-checkpoint follow-up.'), 'step3 DONE');

    // 4. In-place truncation rewrite: pre-checkpoint steps 0..1 removed from the file, keeping only checkpoint + step3 + a new user turn step4.
    const step4 = { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-06T12:02:00Z', content: '<USER_REQUEST>\nVerify report\n</USER_REQUEST>' };
    const step5 = { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T12:02:05Z', model: 'demo-model', content: 'Report verified.' };
    writeFileSync(transcriptPath, jsonl([step2Done, step3Done, step4, step5]));
    await waitFor(() => collected.some((e) => e.body.t === 'text.snapshot' && e.body.final && e.body.text === 'Report verified.'), 'step5 DONE after truncation');

    await s1.close('restart');
    await pump;

    // 5. Reopen with saved cursor after an offline rewrite that shifted byte offsets of step4.
    expect(lastCursor).toBeDefined();
    expect(lastCursor!.turnKey).toBeDefined();
    const step6 = { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-06T12:03:00Z', content: '<USER_REQUEST>\nFinal check\n</USER_REQUEST>' };
    const step7 = { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T12:03:05Z', model: 'demo-model', content: 'All checked.' };
    writeFileSync(transcriptPath, jsonl([step0, step1, step2Done, step3Done, step4, step5, step6, step7]));

    const s2 = new ObserveSession({
      kind: 'agy',
      observer: stubObserver(() => target),
      pace: { runningMs: 15, idleMs: 15, scanMs: 5000 },
      alive: () => true,
      target,
      nativeId,
      path: transcriptPath,
      cursor: lastCursor,
    });
    s2.start();
    const pump2 = (async () => {
      for await (const e of s2.events) record(e);
    })();
    await waitFor(() => collected.some((e) => e.body.t === 'text.snapshot' && e.body.final && e.body.text === 'All checked.'), 'step7 DONE after reopen');
    await s2.close('done');
    await pump2;

    // Verify zero duplicates and zero lost pre-compaction events in durable SQLite log replay!
    const all: SessionEvent[] = log.read(sessionKey, 0);
    const compacted = all.filter((e) => e.body.t === 'session.compacted');
    expect(compacted.map((e) => (e.body as { status: string }).status)).toEqual(['running', 'completed']);
    expect(compacted[1]!.body).toEqual({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: expect.stringMatching(/^compaction:[a-z0-9]+:s2$/),
      preTokens: 160000,
      postTokens: 3200,
      summary: 'Summary of module A audit.',
      summaryChars: 'Summary of module A audit.'.length,
    });

    const userPrompts = all.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'user_message').map((e) => (e.body as { item: { title: string } }).item.title);
    expect(userPrompts).toEqual(['Audit module A', 'Verify report', 'Final check']);

    const finalAnswers = all.filter((e) => e.body.t === 'text.snapshot' && e.body.final).map((e) => (e.body as { text: string }).text);
    expect(finalAnswers).toEqual(['Module A looks solid.', 'Finished post-checkpoint follow-up.', 'Report verified.', 'All checked.']);

    // Verify pre-compaction events come strictly before session.compacted, and post-compaction events after.
    const compactSeq = compacted[1]!.seq;
    const prePromptSeq = all.find((e) => e.body.t === 'item.completed' && e.body.item.title === 'Audit module A')!.seq;
    const preAnswerSeq = all.find((e) => e.body.t === 'text.snapshot' && e.body.final && e.body.text === 'Module A looks solid.')!.seq;
    const postAnswerSeq = all.find((e) => e.body.t === 'text.snapshot' && e.body.final && e.body.text === 'Finished post-checkpoint follow-up.')!.seq;
    expect(prePromptSeq).toBeLessThan(preAnswerSeq);
    expect(preAnswerSeq).toBeLessThan(compactSeq);
    expect(compactSeq).toBeLessThan(postAnswerSeq);

    // Verify backward paging via `historyPage` (`session.history`) walks across the compaction boundary seamlessly.
    const paged: SessionEvent[] = [];
    let before: number | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = historyPage(log, sessionKey, { ...(before !== undefined ? { before } : {}), limit: 4, tier: 'full' });
      paged.unshift(...page.events);
      if (!page.more) break;
      expect(page.from).toBeDefined();
      before = page.from! + 1;
    }
    expect(paged.map((e) => e.seq)).toEqual(all.map((e) => e.seq));
    expect(paged.filter((e) => e.body.t === 'session.compacted')).toHaveLength(2);

    // Mixed-version executor -> older host without `session.compacted` downgrades cleanly (never triggers 4400).
    const harnessEv = collected.find((e) => e.body.t === 'session.compacted' && e.body.status === 'completed')!;
    const bid = `b_${'a'.repeat(26)}`;
    const esid = `e_${'b'.repeat(26)}`;
    const wire = evFrame({ bid, esid, gen: 1, x: 1, e: harnessEv }, new Set([EXEC_HOST_FEATURES.compacted]));
    expect(errors(ExecExecutorFrame, wire)).toEqual([]);
    expect(wire.e.body.t).toBe('session.compacted');
    const downgraded = evFrame({ bid, esid, gen: 1, x: 1, e: harnessEv }, new Set());
    expect(errors(ExecExecutorFrame, downgraded)).toEqual([]);
    expect(downgraded.e.body).toEqual({ t: 'notice', code: 'compacting', message: 'the conversation was compacted' });
    log.close();
  });
});
