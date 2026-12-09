import { describe, expect, it } from 'vitest';
import { collectUntil, input, isTurnCompleted, sdk } from './fake-query.js';
import { setup, uuidOf } from './claude-code-helpers.js';

/* A turn's own cost: the growth of the CLI's running total (`total_cost_usd` adds up over the process's turns). */

describe("turn.completed.usage.costUsd (Claude Code)", () => {
  it('a fresh session: each turn carries its own cost, the running total stays as the CLI said it', async () => {
    const { s, q, it } = await setup();
    await s.startTurn('t1', [input('i1', 'one')]);
    q.push(sdk.init(), sdk.text('m1', 'a'), sdk.result({ uuids: [uuidOf(q, 0)], total_cost_usd: 0.01 }));
    const first = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(first.usage).toMatchObject({ costUsd: 0.01, totalCostUsd: 0.01 });
    await s.startTurn('t2', [input('i2', 'two')]);
    await q.waitWritten(2);
    q.push(sdk.text('m2', 'b'), sdk.result({ uuids: [uuidOf(q, 1)], total_cost_usd: 0.025 }));
    const second = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(second.usage).toMatchObject({ costUsd: 0.015, totalCostUsd: 0.025 });
  });

  it('a resumed session: its first turn carries no cost of its own (the total holds earlier turns), the next one does', async () => {
    const { s, q, it } = await setup({ resume: 'old' });
    await s.startTurn('t1', [input('i1', 'one')]);
    q.push(sdk.init('old'), sdk.text('m1', 'a'), sdk.result({ uuids: [uuidOf(q, 0)], total_cost_usd: 3 }));
    const first = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(first.usage).not.toHaveProperty('costUsd');
    await s.startTurn('t2', [input('i2', 'two')]);
    await q.waitWritten(2);
    q.push(sdk.text('m2', 'b'), sdk.result({ uuids: [uuidOf(q, 1)], total_cost_usd: 3.5 }));
    const second = (await collectUntil(it, isTurnCompleted)).at(-1)!.body as { usage?: Record<string, unknown> };
    expect(second.usage).toMatchObject({ costUsd: 0.5 });
  });
});
