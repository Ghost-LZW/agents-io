import { describe, expect, it, vi } from 'vitest';
import { check, ExecEv } from '@agents-io/protocol';
import { conformExecEv } from '../src/wire-conform.js';
import { evFrame } from '../src/bindings.js';
import type { EvRecord } from '../src/journal.js';

const bid = `b_${'b'.repeat(26)}`;
const esid = `e_${'e'.repeat(26)}`;

function frame(over: Record<string, unknown> = {}): any {
  return {
    t: 'ev', bid, esid, gen: 1, x: 1,
    e: { ts: 1, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'hi' } },
    ...over,
  };
}

describe('conformExecEv (the send-side poison-frame guard)', () => {
  it('passes a valid frame through unchanged', () => {
    const f = frame();
    const r = conformExecEv(f);
    expect(r.repaired).toBe(false);
    expect(r.frame).toBe(f);
    expect(check(ExecEv, r.frame)).toBe(true);
  });

  it('truncates a string past its schema maxLength and keeps the event', () => {
    // NoticeBlocked.kind is capped at 120; an over-long kind is the same failure class as the
    // 2026-12-11 long signed itemId (host 4400 bad ev -> journal replay loop).
    const f = frame({
      e: {
        ts: 1, level: 'primary', audience: 'status', durability: 'durable',
        body: {
          t: 'notice', code: 'blocked', message: 'blocked',
          blocked: { by: 'harness', what: 'tool', kind: 'x'.repeat(500), reason: 'Exit code 1' },
        },
      },
    });
    expect(check(ExecEv, f)).toBe(false);
    const r = conformExecEv(f);
    expect(check(ExecEv, r.frame)).toBe(true);
    expect(r.repaired).toBe(true);
    expect(r.replaced).toBe(false);
    const blocked = (r.frame as any).e.body.blocked;
    expect(blocked.kind.length).toBeLessThanOrEqual(120);
    expect(blocked.by).toBe('harness');
  });

  it('replaces an unrecognised union body with a safe notice', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = frame({
      e: {
        ts: 1, level: 'detail', audience: 'internal', durability: 'durable',
        body: { t: 'totally_new_harness_event', surprise: { deep: [1, 2, 3] } },
      },
    });
    expect(check(ExecEv, f)).toBe(false);
    const r = conformExecEv(f);
    expect(check(ExecEv, r.frame)).toBe(true);
    expect(r.replaced).toBe(true);
    expect((r.frame as any).e.body).toMatchObject({ t: 'notice', code: 'other' });
    warn.mockRestore();
  });

  it('always returns a valid frame for a battery of malformed events', () => {
    const bodies = [
      { t: 'notice', code: 'blocked', blocked: { by: 'harness', what: 'tool', itemId: 'i'.repeat(9000) } },
      { t: 'item.started', item: { itemId: 'x', title: 't'.repeat(5000) } },
      { t: 'nope' },
      null,
      { t: 'notice', code: 123 },
    ];
    for (const body of bodies) {
      const f = frame({ e: { ts: 1, level: 'debug', audience: 'commentary', durability: 'durable', body } });
      const r = conformExecEv(f as any);
      expect(check(ExecEv, r.frame), JSON.stringify(body).slice(0, 120)).toBe(true);
    }
  });
});

describe('evFrame wire boundary', () => {
  it('never emits a frame the host schema rejects, even for a bad journal record', () => {
    const rec: EvRecord = {
      k: 'ev', bid, esid, gen: 1, x: 42,
      e: {
        ts: 1, level: 'primary', audience: 'status', durability: 'durable',
        body: {
          t: 'notice', code: 'blocked', message: 'm',
          blocked: { by: 'harness', what: 'tool', kind: 'z'.repeat(400) },
        },
      },
    } as unknown as EvRecord;
    const wire = evFrame(rec, new Set());
    expect(check(ExecEv, wire)).toBe(true);
  });
});
