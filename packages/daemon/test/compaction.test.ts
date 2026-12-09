import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COMPACTION_SUMMARY_MAX, HarnessEvent, SessionEvent, errors } from '@agents-io/protocol';
import { SqliteSessionLog, passes, withholding } from '@agents-io/session';
import { FEATURES, LocalClient } from '@agents-io/kernel';
import { filterExecutorEvent, LogTurns } from '@agents-io/harness-remote';
import { FakeHarness } from '@agents-io/testkit';
import { Gateway, resolveConfig } from '../src/defaults.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('session.compacted protocol, proxy filter, tiering, U20 withholding, and session.history (HC-10)', () => {
  it('advertises session.compacted, passes it on card and full tiers, preserves pre-compaction events in replay and session.history, bounds and withholds summary, and sanitizes executor events #HC-10', async () => {
    expect(FEATURES).toContain('session.compacted');

    // Remote proxy filter rebuilds session.compacted, clips oversized summary with `…`, and drops unknown fields.
    const turns = new LogTurns(() => [], 's:1');
    const huge = 'a'.repeat(COMPACTION_SUMMARY_MAX + 250);
    const filtered = filterExecutorEvent(
      {
        t: 'ev',
        bid: 'b1',
        esid: 'e1',
        x: 7,
        e: {
          ts: 1700000000000,
          level: 'debug',
          audience: 'internal',
          durability: 'ephemeral',
          body: {
            t: 'session.compacted',
            scope: 'context',
            status: 'completed',
            compactionId: 'compaction:x1',
            trigger: 'auto',
            preTokens: 120000,
            postTokens: 4500,
            summary: huge,
            summaryChars: huge.length,
            durationMs: 12000,
            extraField: 'must be stripped',
          } as unknown as HarnessEvent['body'],
        },
      },
      'j1',
      { machineId: 'm1', machineName: 'box', turns, dispatched: () => false, fenced: new Set() },
    );
    expect(filtered.event).toBeDefined();
    expect(filtered.event!.level).toBe('primary');
    expect(filtered.event!.audience).toBe('status');
    expect(filtered.event!.durability).toBe('durable');
    expect(filtered.event!.body).toEqual({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: 'compaction:x1',
      trigger: 'auto',
      preTokens: 120000,
      postTokens: 4500,
      summary: `${'a'.repeat(COMPACTION_SUMMARY_MAX - 1)}…`,
      summaryTruncated: true,
      summaryChars: huge.length,
      durationMs: 12000,
    });
    // PR-1: filtered event passes protocol JSON schema.
    expect(errors(HarnessEvent, filtered.event)).toEqual([]);

    // Full daemon round-trip: turn 1 -> running + completed compaction boundary (with summary) -> turn 2 -> replay & session.history preserve all.
    const dir = mkdtempSync(join(tmpdir(), 'aio-compact-d-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const log = new SqliteSessionLog({ path: join(dir, 'events.db') });
    let turnNum = 0;
    const summaryText = 'Summary of turn 1 work before compaction.';
    const harness = new FakeHarness(async (t) => {
      turnNum++;
      if (turnNum === 1) {
        t.emit({ t: 'text.snapshot', text: 'Before compaction answer.', final: true }, { audience: 'answer' });
        return;
      }
      if (turnNum === 2) {
        t.emit({ t: 'session.compacted', scope: 'context', status: 'running', compactionId: 'compaction:h1' });
        t.emit({
          t: 'session.compacted',
          scope: 'context',
          status: 'completed',
          compactionId: 'compaction:h1',
          trigger: 'manual',
          preTokens: 152000,
          postTokens: 9800,
          summary: summaryText,
          summaryChars: summaryText.length,
        });
        t.emit({ t: 'notice', code: 'other', message: `compaction summary (${summaryText.length} chars)` }, { level: 'detail' });
        t.emit({ t: 'text.snapshot', text: 'After compaction answer.', final: true }, { audience: 'answer' });
        return;
      }
      t.emit({ t: 'text.snapshot', text: 'Third turn.', final: true }, { audience: 'answer' });
    });
    const config = { ...resolveConfig({ dataDir: dir }, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
    const gw = await Gateway.start({ config, harness, log, logger: () => {} });
    cleanups.push(() => gw.stop());

    const cli = await LocalClient.connect(config.socketPath);
    cleanups.push(() => cli.close());
    const feats = await cli.features();
    expect(feats).toContain('session.compacted');

    const key = 's:compact-demo';
    await cli.input(key, 'First prompt');
    for (let i = 0; i < 100; i++) {
      if (log.read(key, 0).some((e) => e.body.t === 'turn.completed')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await cli.input(key, 'Compact and continue');
    for (let i = 0; i < 100; i++) {
      if (log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const all = log.read(key, 0);
    const boundaries = all.filter((e) => e.body.t === 'session.compacted');
    expect(boundaries.map((b) => (b.body as { status: string }).status)).toEqual(['running', 'completed']);
    for (const b of boundaries) expect(errors(SessionEvent, b)).toEqual([]);
    expect(passes(boundaries[1]!, 'card')).toBe(true);
    expect(passes(boundaries[1]!, 'full')).toBe(true);

    // U20 withholding strips `summary` from `session.compacted` inside a checked turn.
    const checkedLog = new SqliteSessionLog();
    checkedLog.append('s:u20', { ts: 1, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't-u20', inputIds: ['i1'], replyRoute: null, checked: true } });
    const cmpEv = checkedLog.append('s:u20', {
      ts: 2,
      turnId: 't-u20',
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.compacted', scope: 'context', status: 'completed', compactionId: 'compaction:u20', preTokens: 50000, postTokens: 3000, summary: 'private checked summary', summaryChars: 23 },
    });
    const w = withholding(checkedLog.read('s:u20', 0));
    const applied = w.apply(cmpEv, { body: cmpEv.body });
    expect(applied.withheld).toBe('checking');
    expect((applied.body as { summary?: string }).summary).toBeUndefined();
    expect((applied.body as { preTokens?: number }).preTokens).toBe(50000);
    checkedLog.close();

    // session.history backward paging across the compaction boundary returns everything before and after it.
    const page1 = await cli.sessionHistory(key, { limit: 4, tier: 'card' });
    expect(page1.more).toBe(true);
    const page2 = await cli.sessionHistory(key, { before: page1.from! + 1, limit: 50, tier: 'card' });
    const combined = [...page2.events, ...page1.events];
    expect(combined.some((e) => e.body.t === 'text.snapshot' && e.body.text === 'Before compaction answer.')).toBe(true);
    expect(combined.some((e) => e.body.t === 'session.compacted' && e.body.status === 'completed' && e.body.summary === summaryText)).toBe(true);
    expect(combined.some((e) => e.body.t === 'text.snapshot' && e.body.text === 'After compaction answer.')).toBe(true);
  });
});
