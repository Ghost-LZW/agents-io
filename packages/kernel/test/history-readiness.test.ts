import { expect, it, vi } from 'vitest';
import { execSrc, PROTOCOL_VERSION, type SessionEvent } from '@agents-io/protocol';
import { historyLocal } from '../src/external-view.js';

const sessionKey = 's:worker:history';
const query = { sessionKey, tier: 'full', verifyReadiness: true } as const;
const base = { v: PROTOCOL_VERSION, sessionKey, harness: '@box/cx', generation: 1, visibility: 'participants',
  ts: 1, level: 'primary', audience: 'status', durability: 'durable' } as const;
const nativeId = 'machine/original';
const observe = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript',
  pane: { mux: 'herdr', id: 'p1', server: 'work' } };
const binding = { t: 'session.bound', nativeId, observe: { ...observe, origin: 'pane' } } as const;
const input = { t: 'input.consumed' as const, turnId: 'turn', inputIds: ['input'] };
const cursor = (x: number, bid = 'b_aaaaaaaaaaaaaaaaaaaaaaaaaa') => execSrc('j_aaaaaaaaaaaaaaaaaaaaaaaaaa', bid, x);

function triple(seq: number): [SessionEvent, SessionEvent, SessionEvent] {
  return [
    { ...base, seq: seq - 2, src: cursor(seq - 2), body: binding },
    { ...base, seq: seq - 1, src: cursor(seq - 1), visibility: 'internal', audience: 'internal', level: 'debug',
      body: { t: 'session.ready', nativeId } },
    { ...base, seq, src: cursor(seq + 1), turnId: 'turn', body: input },
  ];
}

it('requires the exact durable binding, internal ready and visible consumption in one session and generation #DL-7', () => {
  const [bound, ready, consumed] = triple(10);
  const page = (...events: SessionEvent[]) => historyLocal({ head: () => 10, read: () => events }, query);
  expect(page(bound, ready, consumed).verifiedReadyBefore).toEqual([10]);
  expect(page(bound, consumed)).not.toHaveProperty('verifiedReadyBefore');
  expect(page(ready, consumed)).not.toHaveProperty('verifiedReadyBefore');
  const invalid: [SessionEvent, SessionEvent, SessionEvent][] = [
    [{ ...bound, visibility: 'internal' }, ready, consumed],
    [{ ...bound, seq: 7 }, ready, consumed],
    [{ ...bound, body: { ...binding, observe } }, ready, consumed],
    [{ ...bound, body: { ...binding, observe: { ...binding.observe, pane: undefined } } }, ready, consumed],
    [{ ...bound, body: { ...binding, nativeId: 'machine/other' } }, ready, consumed],
    [{ ...bound, body: { ...binding, nativeId: 'pending:x' } },
      { ...ready, body: { t: 'session.ready', nativeId: 'pending:x' } }, consumed],
    [bound, { ...ready, body: { t: 'session.ready' } }, consumed],
    [bound, { ...ready, body: { t: 'session.ready', nativeId: 'other/original' } }, consumed],
    [bound, { ...ready, body: { t: 'usage', usage: {} } }, consumed],
    [bound, { ...ready, visibility: 'operators' }, consumed],
    [bound, { ...ready, sessionKey: 'other' }, consumed],
    [bound, { ...ready, harness: '@box/other' }, consumed],
    [bound, { ...ready, generation: 2 }, consumed],
    [bound, { ...ready, turnId: 'another' }, consumed],
    [bound, { ...ready, durability: 'ephemeral' }, consumed],
    [bound, { ...ready, src: cursor(9, 'b_bbbbbbbbbbbbbbbbbbbbbbbbbb') }, consumed],
    [bound, ready, { ...consumed, harness: 'other' }],
    [bound, ready, { ...consumed, visibility: 'internal' }],
    [bound, ready, { ...consumed, turnId: undefined }],
    [bound, ready, { ...consumed, body: { ...input, inputIds: [] } }],
    [bound, ready, { ...consumed, body: { ...input, inputIds: [' '] } }],
  ];
  for (const rows of invalid) expect(page(...rows)).not.toHaveProperty('verifiedReadyBefore');
});

it('reuses backward chunks and the visible cursor row, proving only consumptions on the page #DL-7', () => {
  const rows: SessionEvent[] = [...triple(1007), ...triple(1010)];
  for (let seq = 1011; seq <= 1070; ++seq) {
    rows.push({ ...base, seq, visibility: 'internal', body: { t: 'usage', usage: {} } });
  }
  rows.push(...triple(1073), ...triple(1076));
  const readBefore = vi.fn((_key: string, before: number, limit: number) => {
    const older = rows.filter(e => e.seq < before);
    return { events: older.slice(-limit), more: older.length > limit };
  });
  const log = { readBefore, head: () => 1_000_000, read: () => { throw new Error('unexpected rescan'); } };
  const page = historyLocal(log, { ...query, before: 1074, limit: 3 });
  expect(page.events.map(e => e.seq)).toEqual([1010, 1071, 1073]);
  expect(page).toMatchObject({ verifiedReadyBefore: [1010, 1073], more: true, from: 1008 });
  expect(readBefore.mock.calls).toEqual([[sessionKey, 1074, 64], [sessionKey, 1010, 64]]);
});
