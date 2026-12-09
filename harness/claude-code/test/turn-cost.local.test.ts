import { describe, expect, it } from 'vitest';
import { collectUntil, input, isTurnCompleted, sdk } from './fake-query.js';
import { setup, uuidOf } from './claude-code-helpers.js';

/*
 * A turn's own figures (`usage.turn`): its cost is the growth of the CLI's running total (`total_cost_usd` adds up
 * over the process's turns); its output tokens and duration add up every CLI run the turn took.
 */

describe("turn.completed.usage.turn (Claude Code)", () => {
  it('a fresh session: each turn carries its own cost, the running total stays as the CLI said it', async () => {
    const { s, q, it } = await setup();
    await s.startTurn('t1', [input('i1', 'one')]);
    q.push(sdk.init(), sdk.text('m1', 'a'), sdk.result({ uuids: [uuidOf(q, 0)], total_cost_usd: 0.01 }));
    const first = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(first.usage).toMatchObject({ turn: { costUsd: 0.01, outputTokens: 5, durationMs: 10 }, totalCostUsd: 0.01 });
    await s.startTurn('t2', [input('i2', 'two')]);
    await q.waitWritten(2);
    q.push(sdk.text('m2', 'b'), sdk.result({ uuids: [uuidOf(q, 1)], total_cost_usd: 0.025 }));
    const second = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(second.usage).toMatchObject({ turn: { costUsd: 0.015 }, totalCostUsd: 0.025 });
  });

  it('a resumed session: its first turn carries no cost of its own (the total holds earlier turns), the next one does', async () => {
    const { s, q, it } = await setup({ resume: 'old' });
    await s.startTurn('t1', [input('i1', 'one')]);
    q.push(sdk.init('old'), sdk.text('m1', 'a'), sdk.result({ uuids: [uuidOf(q, 0)], total_cost_usd: 3 }));
    const first = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(first.usage).toMatchObject({ turn: { outputTokens: 5, durationMs: 10 } });
    expect(first.usage).not.toHaveProperty('turn.costUsd');
    await s.startTurn('t2', [input('i2', 'two')]);
    await q.waitWritten(2);
    q.push(sdk.text('m2', 'b'), sdk.result({ uuids: [uuidOf(q, 1)], total_cost_usd: 3.5 }));
    const second = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(second.usage).toMatchObject({ turn: { costUsd: 0.5 } });
  });

  it('a turn the CLI ran as two runs (a late steer): its own figures add up both, the passed-through report stays the last run\'s', async () => {
    const { s, q, it } = await setup();
    await s.startTurn('t1', [input('a', 'start')]);
    q.push(sdk.init(), sdk.textDelta('ok'));
    expect(await s.steer([input('b', 'late')], 't1')).toBe('steered');
    await q.waitWritten(2);
    q.push(sdk.result({ uuids: [uuidOf(q, 0)], result: 'ok', total_cost_usd: 0.01, output_tokens: 100, duration_ms: 1000, queued_turn_count: 0 }));
    q.push(sdk.text('m2', 'got late'), sdk.result({ uuids: [uuidOf(q, 1)], result: 'got late', total_cost_usd: 0.03, output_tokens: 40, duration_ms: 500 }));
    const done = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(done.usage).toMatchObject({
      turn: { costUsd: 0.03, outputTokens: 140, durationMs: 1500 },
      usage: { output_tokens: 40 },
      durationMs: 500,
      totalCostUsd: 0.03,
    });
  });
});
