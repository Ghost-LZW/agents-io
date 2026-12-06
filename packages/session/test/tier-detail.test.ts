import { describe, expect, it } from 'vitest';
import { SessionEvent, check, type ItemDetail } from '@agents-io/protocol';
import { project } from '../src/tier.js';

function itemEvent(t: 'item.started' | 'item.completed', detail: ItemDetail): SessionEvent {
  return {
    v: 1,
    sessionKey: 'main',
    seq: 10,
    ts: 1700000000000,
    generation: 1,
    harness: 'cc',
    level: 'detail',
    audience: 'commentary',
    durability: 'durable',
    visibility: 'participants',
    native: { raw: 'secret-native' },
    body: {
      t,
      item: {
        itemId: 'it_1',
        type: detail.kind === 'file' ? 'file_change' : 'tool',
        title: 'Edit',
        status: t === 'item.started' ? 'running' : 'completed',
        inputSummary: 'secret/input/path.ts',
        result: { preview: 'secret preview', truncated: false, isError: false },
        detail,
      },
    },
  };
}

describe('card-tier projection of item.detail (#SI-4)', () => {
  it('strips path and to from detail kind file while keeping op, added, removed and cut; full keeps everything #SI-4', () => {
    const e = itemEvent('item.completed', {
      kind: 'file',
      files: [
        { path: 'src/secret-service.ts', op: 'edit', added: 12, removed: 3 },
        { path: 'src/old.ts', op: 'move', to: 'src/new.ts', added: 1, removed: 0 },
      ],
      cut: true,
    });

    // Full tier preserves paths, to, inputSummary, result, native.
    const full = project(e, 'full');
    expect(full).toBe(e);

    // Card tier drops native, inputSummary, result, and every path/to in detail.
    const card = project(e, 'card');
    expect(card.native).toBeUndefined();
    expect(card.body.t).toBe('item.completed');
    if (card.body.t === 'item.completed') {
      expect(card.body.item.inputSummary).toBeUndefined();
      expect(card.body.item.result).toBeUndefined();
      expect(card.body.item.detail).toEqual({
        kind: 'file',
        files: [
          { op: 'edit', added: 12, removed: 3 },
          { op: 'move', added: 1, removed: 0 },
        ],
        cut: true,
      });
    }
    const wire = JSON.stringify(card);
    expect(wire).not.toContain('secret-service.ts');
    expect(wire).not.toContain('src/old.ts');
    expect(wire).not.toContain('src/new.ts');
    expect(wire).not.toContain('secret-native');
    expect(check(SessionEvent, card)).toBe(true);
  });

  it('strips path from detail kind read on both item.started and item.completed while keeping op and cut #SI-4', () => {
    const started = itemEvent('item.started', {
      kind: 'read',
      files: [
        { path: '~/private/config.json', op: 'read' },
        { path: 'src/internal', op: 'search' },
      ],
      cut: true,
    });
    const card = project(started, 'card');
    if (card.body.t === 'item.started') {
      expect(card.body.item.inputSummary).toBeUndefined();
      expect(card.body.item.detail).toEqual({
        kind: 'read',
        files: [{ op: 'read' }, { op: 'search' }],
        cut: true,
      });
    }
    expect(JSON.stringify(card)).not.toContain('config.json');
    expect(JSON.stringify(card)).not.toContain('src/internal');
    expect(check(SessionEvent, card)).toBe(true);
  });

  it('defensively strips text fields on additive future detail kinds at card tier #SI-4', () => {
    const futureDetail = {
      kind: 'command',
      command: 'cat ~/.ssh/config',
      cwd: '~/secret',
      exitCode: 0,
      durationMs: 42,
      background: true,
      taskId: 't_1',
    } as unknown as ItemDetail;
    const card = project(itemEvent('item.completed', futureDetail), 'card');
    if (card.body.t === 'item.completed') {
      expect(card.body.item.detail).toEqual({
        kind: 'command',
        exitCode: 0,
        durationMs: 42,
        background: true,
        taskId: 't_1',
      });
    }
    expect(JSON.stringify(card)).not.toContain('.ssh/config');
    expect(JSON.stringify(card)).not.toContain('~/secret');
  });
});
