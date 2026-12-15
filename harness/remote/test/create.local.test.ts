import { describe, expect, it } from 'vitest';
import type { ExecInventoryEntry, HarnessCaps, KernelContext } from '@agents-io/protocol';
import { placedAdapter, placedAdapterId, queryMachine } from '../src/feature.js';
import { enrolled, FakeLink, hello, newHost } from './helpers.js';

/*
 * Creating a session on another machine, on the host's side of its executors (feature
 * `session.create.place`, docs/design/session-placement §2.2, §2.3): the query `q`/`qr` (only to a
 * live machine whose executor lists `query`, answered by the machine asked, refused when it goes
 * away), and the per-session adapter `@<machine>/<target>` whose open sends the session's own
 * directory.
 */

const CAPS: HarnessCaps = { steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: true, switchModelMidSession: true, switchProfileMidSession: true };
const inv = (name: string, kind: string): ExecInventoryEntry => ({ name, kind, version: '1.0.0', mode: 'drive', caps: CAPS, declares: {}, methods: [] });
const QUERY = { impl: 'aio-exec', version: '0.2.0', features: ['query'] };

describe('session.create on the executors side', () => {
  it('a question goes to the live machine as q and its qr answers it; another machine\'s qr answers nothing; refused when the executor is older, the machine unknown or away, or it goes away before answering', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ exec: QUERY, inventory: [inv('claude', 'claude-code')] }));
    const asked = queryMachine(h.host, 'box-a', 'place.check', { cwd: '~/src/app', target: 'claude' });
    const q = link.frames('q')[0]!;
    expect(q).toEqual({ t: 'q', qid: expect.any(String), op: 'place.check', args: { cwd: '~/src/app', target: 'claude' } });
    // A qr from another machine for that qid is not its answer.
    const other = await enrolled(h.host, 'box-b', 'm'.repeat(22));
    h.host.queryAnswer(new FakeLink(h.host, other.machineId), { t: 'qr', qid: q.qid, ok: true, value: { cwd: 'elsewhere' } });
    h.host.queryAnswer(link, { t: 'qr', qid: q.qid, ok: true, value: { cwd: '~/src/app', target: 'claude', kind: 'claude-code' } });
    await expect(asked).resolves.toEqual({ cwd: '~/src/app', target: 'claude', kind: 'claude-code' });

    const refused = queryMachine(h.host, 'box-a', 'place.check', { cwd: '/etc' });
    const q2 = link.frames('q')[1]!;
    h.host.queryAnswer(link, { t: 'qr', qid: q2.qid, ok: false, error: { code: 'cwd_refused', message: 'outside', retryable: false, detail: { reason: 'outside_roots', path: '/etc' } } });
    await expect(refused).rejects.toMatchObject({ code: 'cwd_refused', detail: { reason: 'outside_roots', path: '/etc' } });

    const gone = queryMachine(h.host, 'box-a', 'place.check', {});
    link.close(1001, 'gone');
    await expect(gone).rejects.toMatchObject({ code: 'machine_away' });
    await expect(queryMachine(h.host, 'box-a', 'place.check', {})).rejects.toMatchObject({ code: 'machine_away' });
    await expect(queryMachine(h.host, 'box-z', 'place.check', {})).rejects.toMatchObject({ code: 'machine_unknown' });

    // An executor that does not list `query` is never sent one.
    const older = new FakeLink(h.host, other.machineId);
    older.connect(hello({ jid: `j_${'d'.repeat(26)}` }));
    await expect(queryMachine(h.host, 'box-b', 'place.check', {})).rejects.toMatchObject({ code: 'unsupported' });
    expect(older.frames('q')).toEqual([]);
  });

  it('a question nobody answers times out', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    new FakeLink(h.host, machineId).connect(hello({ exec: QUERY }));
    await expect(h.host.query(machineId, 'place.check', {}, 20)).resolves.toMatchObject({ ok: false, error: { code: 'timeout' } });
  });

  it('a placed session\'s adapter is @<machine>/<target>: its open sends the session\'s own directory, pinned to that machine; placement says it #PL-3', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ exec: QUERY, inventory: [inv('claude', 'claude-code')], defaults: { cwd: '~' } }));
    const kernel = { db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext;
    const cwds: Record<string, string> = { s1: '~/src/app' };
    const a = placedAdapter(kernel, 'box-a', 'claude', (k) => cwds[k]);
    expect(a.id).toBe(placedAdapterId('box-a', 'claude'));
    expect(a.id).toBe('@box-a/claude');
    expect(a.placeOf('s1')).toEqual({ machine: 'box-a', machineId, hostname: 'box-a.lan', cwd: '~/src/app', target: 'claude', kind: 'claude-code' });
    // Another session of the same adapter without a directory of its own: the machine's default.
    expect(a.placeOf('s2')).toMatchObject({ cwd: '~' });
    const opening = a.open({ sessionKey: 's1', generation: 1, cwd: '/ignored', run: { harness: '@box-a/claude', model: '', profile: 'default' } });
    for (let i = 0; i < 50 && !link.frames('cmd').some((c) => c.op === 'open'); i++) await new Promise((r) => setTimeout(r, 5));
    const open = link.frames('cmd').find((c) => c.op === 'open')!;
    expect(open).toMatchObject({ op: 'open', harness: 'claude', cwd: '~/src/app' });
    h.host.answer(link, { t: 'res', cid: open.cid, ok: true, value: { esid: `e_${'a'.repeat(26)}`, mode: 'opened' } });
    await opening;
    expect(h.host.bindingOf('s1', '@box-a/claude')).toMatchObject({ machine_id: machineId });
  });

  it('a session created with a pane opens with pane { start: "turn", label } only for that session; a q with pane goes only to an executor that lists pane #PL-9', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ exec: { ...QUERY, features: ['query', 'pane'] }, inventory: [inv('claude', 'claude-code')], defaults: { cwd: '~' } }));
    const kernel = { db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext;
    const a = placedAdapter(kernel, 'box-a', 'claude', () => '~/src/app', (k) => (k === 'p1' ? { label: 'Fix the README' } : k === 'p2' ? undefined : {}));
    const openOf = async (key: string) => {
      const opening = a.open({ sessionKey: key, generation: 1, cwd: '/ignored', run: { harness: '@box-a/claude', model: '', profile: 'default' } });
      let cmd: Record<string, any> | undefined;
      for (let i = 0; i < 50 && !(cmd = link.frames('cmd').find((c) => c.op === 'open' && h.host.bindingOf(key, '@box-a/claude')?.bid === c.bid)); i++) await new Promise((r) => setTimeout(r, 5));
      h.host.answer(link, { t: 'res', cid: cmd!.cid, ok: true, value: { esid: `e_${'a'.repeat(26)}`, mode: 'opened' } });
      await opening;
      return cmd!;
    };
    expect((await openOf('p1')).pane).toEqual({ start: 'turn', label: 'Fix the README' });
    expect(await openOf('p2')).not.toHaveProperty('pane');
    expect((await openOf('p3')).pane).toEqual({ start: 'turn', label: 'Untitled' }); // older executor
    const hint = { labelId: 'managed', seq: 4, server: 'default', pane: 'w1:p2', label: 'First question' };
    h.host.paneLabel('box-a', 'p3', '@box-a/claude', hint);
    expect(link.frames('pane.label')).toEqual([]);

    const asked = queryMachine(h.host, 'box-a', 'place.check', { target: 'claude', pane: true });
    const q = link.frames('q').at(-1)!;
    expect(q.args).toEqual({ target: 'claude', pane: true });
    h.host.queryAnswer(link, { t: 'qr', qid: q.qid, ok: false, error: { code: 'herdr_unavailable', message: 'herdr is not running on this machine', retryable: false, detail: { reason: 'not_running' } } });
    await expect(asked).rejects.toMatchObject({ code: 'herdr_unavailable', detail: { reason: 'not_running' } });

    const other = await enrolled(h.host, 'box-b', 'm'.repeat(22));
    const older = new FakeLink(h.host, other.machineId);
    older.connect(hello({ jid: `j_${'d'.repeat(26)}`, exec: QUERY }));
    await expect(queryMachine(h.host, 'box-b', 'place.check', { pane: true })).rejects.toMatchObject({ code: 'pane_unsupported', detail: { reason: 'executor_too_old' } });
    expect(older.frames('q')).toEqual([]);

    const features = ['query', 'pane', 'pane.label'];
    Object.assign(link, { features });
    h.host.sync(link, hello({ exec: { ...QUERY, features }, inventory: [inv('claude', 'claude-code')] }));
    const managed = await openOf('p4');
    expect(managed.pane).toEqual({ start: 'turn' });
    h.host.paneLabel('box-b', 'p4', '@box-a/claude', hint);
    h.host.paneLabel('box-a', 'p4', 'wrong-instance', hint);
    h.host.paneLabel('box-a', 'p4', '@box-a/claude', hint);
    link.close(1001, 'gone');
    h.host.paneLabel('box-a', 'p4', '@box-a/claude', { ...hint, seq: 5 });
    expect(link.frames('pane.label')).toEqual([{ t: 'pane.label', bid: managed.bid, ...hint }]);
    expect(older.frames('pane.label')).toEqual([]);
  });
});
