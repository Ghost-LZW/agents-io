import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { check, RequestHistory } from '@agents-io/protocol';
import { RequestWaitStore } from '../src/request-wait.js';

const identity = { sessionKey: 's:example', turnKey: 'turn-1', requestId: 'r-1' };
const initial = { ...identity, openedAt: 100, waitingSince: 100, riskLevel: 'low' as const };

describe('durable request responsibility', () => {
  it('upgrades an old database in place, rehydrates findings and keeps the first terminal outcome #TS-7 #RS-7 #RQ-1 #RQ-8', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const original = new RequestWaitStore({ db });
      original.upsertOpen({ ...initial, agentSessionKey: 's:review', waitingSince: 120,
        passUp: { by: 's:review', reason: 'agent_pass_up', at: 120, note: 'Two choices remain.' } });
      original.markSettled({ ...identity, turnKey: 'older', settledAt: 90, openedAt: 80, state: 'withdrawn' });
      db.exec('ALTER TABLE request_wait_state DROP COLUMN history_json');
      const upgraded = new RequestWaitStore({ db });
      expect(upgraded.get(identity.sessionKey, 'older', identity.requestId)?.history)
        .toMatchObject([{ kind: 'opened', at: 80 }, { kind: 'cancelled', at: 90 }]);
      const recovered = upgraded.initialWaitState(identity)!;
      expect(recovered.history).toMatchObject([
        { kind: 'opened', at: 100 },
        { kind: 'assigned', to: 's:review' },
        { kind: 'passed_up', by: 's:review', note: 'Two choices remain.', at: 120 },
      ]);
      upgraded.markSettled({ ...identity, state: 'answered', settledAt: 130, decisionKind: 'answer',
        by: { kind: 'human', id: 'local:person' }, note: 'Use the first sample.' });
      const restored = new RequestWaitStore({ db });
      restored.upsertOpen(initial);
      restored.markSettled({ ...identity, state: 'withdrawn', settledAt: 150 });
      restored.markExpiredParked({ ...identity, settledAt: 160, resumeHint: 'Resume here.' });
      const row = restored.get(identity.sessionKey, identity.turnKey, identity.requestId)!;
      expect(row.state).toBe('answered');
      expect(row.history).toEqual([...recovered.history!, { at: 130, kind: 'answered', by: 'human', reason: 'answer', note: 'Use the first sample.' }]);
      restored.markSettled({ ...identity, turnKey: 'turn-2', state: 'withdrawn', openedAt: initial.openedAt, settledAt: 155 });
      expect(restored.settledHistory({ openedAt: initial.openedAt, matches: () => true })).toBeUndefined();
      expect(restored.settledHistory({ openedAt: initial.openedAt, matches: (r) => r.turnId === identity.turnKey })).toEqual(row.history);
      expect(restored.getActive(identity.sessionKey, identity.requestId)).toBeUndefined();
      expect(restored.listParked()).toEqual([]);
      restored.upsertOpen({ ...initial, turnKey: 'mixed-version' });
      db.exec("UPDATE request_wait_state SET state = 'withdrawn', settled_at = 181 WHERE turn_key = 'mixed-version'");
      expect(restored.get(identity.sessionKey, 'mixed-version', identity.requestId)?.history)
        .toMatchObject([{ kind: 'opened', at: 100 }, { kind: 'cancelled', at: 181 }]);
    } finally {
      db.close();
    }
  });

  it('bounds, filters and validates the trail, including repeated snapshots and expiry #RQ-7 #PR-1 #IR-4', () => {
    const waits = new RequestWaitStore();
    try {
      for (let step = 1; step <= 24; step++) {
        const update = { ...initial, state: 'pending_agent' as const, waitingSince: 100 + step, agentSessionKey: `s:review-${step}` };
        waits.upsertOpen(update);
        waits.upsertOpen(update);
      }
      const passUp = { by: 's:review-24', at: 125, reason: 'agent_pass_up',
        note: 'Evidence. token=hidden-example password="two private words" Authorization: Bearer example-hidden aios_example_placeholder rv_placeholder ' + 'x '.repeat(800) };
      waits.upsertOpen({ ...initial, waitingSince: 125, passUp });
      waits.upsertOpen({ ...initial, state: 'reminded', waitingSince: 125, passUp });
      waits.markExpiredParked({ ...identity, settledAt: 130, settledReason: 'expired_parked', resumeHint: 'Resume here.' });
      const record = waits.get(identity.sessionKey, identity.turnKey, identity.requestId)!;
      expect(check(RequestHistory, record.history)).toBe(true);
      expect(record.history).toHaveLength(16);
      expect(record.history[0]).toEqual({ kind: 'opened', at: 100, by: identity.sessionKey });
      expect(record.history.slice(-3)).toMatchObject([
        { kind: 'transferred', to: 's:review-24' },
        { kind: 'passed_up', by: 's:review-24', to: 'human', note: expect.stringContaining('Evidence.') },
        { kind: 'expired', at: 130, by: 'timeout' },
      ]);
      expect(JSON.stringify([record.history, record.passUp])).not.toMatch(/hidden|private words|placeholder/);
      expect(check(RequestHistory, [...record.history, record.history[0]])).toBe(false);
      for (const invalid of [{ kind: 'other' }, { at: -1 }, { note: 'x'.repeat(1001) }, { token: 'placeholder' }]) {
        expect(check(RequestHistory, [{ kind: 'opened', at: 10, ...invalid }])).toBe(false);
      }
    } finally {
      waits.close();
    }
  });
});
