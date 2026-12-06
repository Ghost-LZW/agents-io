import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { Journal } from '../src/journal.js';
import { bid, run, tmp } from './helpers.js';

const B = bid('a');
const ev = (body: HarnessEvent['body']): HarnessEvent => ({ ts: 1, level: 'primary', audience: 'status', durability: 'durable', body });
const bind = { k: 'bind' as const, bid: B, esid: `e_${'c'.repeat(26)}`, gen: 1, he: 1, harness: 'fake', open: { harness: 'fake', run } };

describe('the executor journal (host-executor §6.5)', () => {
  it('keeps its jid, syncN, the highest host epoch and every binding across a reopen; files are private', () => {
    const dir = join(tmp(), 'journal');
    const j = Journal.open(dir);
    const jid = j.jid;
    expect(jid).toMatch(/^j_[a-z2-7]{26}$/);
    j.append(bind);
    j.append({ k: 'intent', bid: B, cid: 't:turn_1', n: 2, turnId: 'turn_1', inst: 'i_one' }, true);
    j.append({ k: 'ev', bid: B, esid: bind.esid, gen: 1, x: 1, cls: 'A', e: ev({ t: 'turn.started', turnId: 'turn_1', inputIds: [], replyRoute: null }) });
    j.append({ k: 'res', bid: B, cid: 't:turn_1', n: 2, ok: true, value: { state: 'accepted' } });
    j.append({ k: 'sync', syncN: 7 });
    j.append({ k: 'epoch', he: 3 });
    j.close();

    const again = Journal.open(dir);
    expect(again.jid).toBe(jid);
    expect(again.syncN).toBe(7);
    expect(again.seenEpoch).toBe(3);
    const b = again.bindings.get(B)!;
    expect(b).toMatchObject({ lastX: 1, maxN: 2, floorN: 0 });
    expect(b.results.get('t:turn_1')).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(b.turns.get('turn_1')).toMatchObject({ state: 'running', inst: 'i_one' });
    expect(Journal.helloState(b.turns.get('turn_1')!, 'i_two')).toBe('running');
    again.close();

    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const f of readdirSync(dir)) expect(statSync(join(dir, f)).mode & 0o077).toBe(0);
  });

  it('an intent with no answer reads as in flight to its own process and orphaned to the next #HX-5', () => {
    const j = Journal.open(join(tmp(), 'journal'));
    j.append(bind);
    j.append({ k: 'intent', bid: B, cid: 't:turn_1', n: 1, turnId: 'turn_1', inst: 'i_one' }, true);
    const t = j.bindings.get(B)!.turns.get('turn_1')!;
    expect(Journal.helloState(t, 'i_one')).toBe('intent-inflight');
    expect(Journal.helloState(t, 'i_two')).toBe('intent-orphaned');
    j.close();
  });

  it('drops a record a crash cut short and appends after the last whole one #HX-6', () => {
    const dir = join(tmp(), 'journal');
    const j = Journal.open(dir);
    j.append(bind);
    j.append({ k: 'ev', bid: B, esid: bind.esid, gen: 1, x: 1, cls: 'B', e: ev({ t: 'headline', text: 'one' }) }, true);
    j.close();
    const seg = join(dir, readdirSync(dir)[0]!);
    appendFileSync(seg, '{"k":"ev","bid":"' + B + '","x":2,"e":{"ts"');

    const again = Journal.open(dir);
    expect(again.bindings.get(B)!.lastX).toBe(1);
    again.append({ k: 'ev', bid: B, esid: bind.esid, gen: 1, x: 2, cls: 'B', e: ev({ t: 'headline', text: 'two' }) }, true);
    again.close();
    const lines = readFileSync(seg, 'utf8').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l).k)).toEqual(['jid', 'bind', 'ev', 'ev']);
    expect(Journal.open(dir).bindings.get(B)!.lastX).toBe(2);
  });

  it('an ack trims the events held for replay; lastX stays', () => {
    const j = Journal.open(join(tmp(), 'journal'));
    j.append(bind);
    for (let x = 1; x <= 3; x++) j.append({ k: 'ev', bid: B, esid: bind.esid, gen: 1, x, cls: 'B', e: ev({ t: 'headline', text: `${x}` }) });
    j.append({ k: 'ack', bid: B, x: 2 });
    const b = j.bindings.get(B)!;
    expect(b.events.map((e) => e.x)).toEqual([3]);
    expect(b.lastX).toBe(3);
    j.close();
  });

  it('a key record journaled before bind (launch folder trust) is retained in isKeyed() and merged on bind and replay #OV-5', () => {
    const dir = join(tmp(), 'journal-prebind');
    const j = Journal.open(dir);
    j.append({ k: 'key', bid: B, cid: 't:u1:fp1', key: 'enter' }, true);
    expect(j.isKeyed(B, 't:u1:fp1')).toBe(true);
    j.append(bind);
    expect(j.isKeyed(B, 't:u1:fp1')).toBe(true);
    expect(j.bindings.get(B)!.keyed.has('t:u1:fp1')).toBe(true);
    j.close();

    const reopened = Journal.open(dir);
    expect(reopened.isKeyed(B, 't:u1:fp1')).toBe(true);
    expect(reopened.bindings.get(B)!.keyed.has('t:u1:fp1')).toBe(true);
    reopened.close();
  });
});
