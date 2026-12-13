import { describe, expect, it } from 'vitest';
import { FakeChannel, type FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, LocalClient } from '@agents-io/kernel';
import { cleanups, daemon, until, type World } from './helpers.js';

/*
 * Urgent agent notices and interactive items wake an eligible session (feature `reach.wake`, INVARIANTS RF-24,
 * docs/HOSTS.md §4.35): with no live listener and no recent pull it goes in as the session's input (a new turn when
 * idle, its next input point when busy); a listening session keeps its pull; `listen.hold` keeps them for a pull.
 */

async function connectSession(w: World, sessionKey: string): Promise<LocalClient> {
  const { token } = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent: 'default', machineId: null, bid: null });
  const client = await LocalClient.connect(w.config.socketPath, { token });
  cleanups.push(() => client.close());
  return client;
}

type Admitted = { inputId: string; disposition: string; queuedWhy?: string; text: string; principal?: string };
const admitted = (w: World, key: string): Admitted[] =>
  w.gw.hub.log
    .read(key, 0)
    .filter((e) => e.body.t === 'input.admitted')
    .map((e) => {
      const b = e.body as { inputId: string; disposition: string; queuedWhy?: string; input?: { content: { type: string; text?: string }[]; origin: { principal?: { id: string } | null } } };
      return { inputId: b.inputId, disposition: b.disposition, ...(b.queuedWhy ? { queuedWhy: b.queuedWhy } : {}), text: (b.input?.content ?? []).map((c) => c.text ?? '').join(''), ...(b.input?.origin.principal ? { principal: b.input.origin.principal.id } : {}) };
    });
const wakes = (w: World, key: string) => admitted(w, key).filter((a) => a.inputId.startsWith('wake:'));
const turnsDone = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length;
const pending = (w: World, key: string) => w.gw.listen.manager.pendingCount(key);

const ok: FakeTurnScript = async (t) => {
  t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
};

describe('an urgent tell, an ask and a role card reach a session that is not listening (reach.wake) #RF-24', () => {
  it('an idle session with no listener is woken by an urgent tell as a new turn, framed as from whom, on the owner\'s behalf #RF-24', async () => {
    expect(FEATURES).toContain('reach.wake');
    const w = await daemon({ script: ok });
    const owner = await w.client();
    expect(await owner.features()).toContain('reach.wake');
    for (const k of ['s:idle', 's:coord']) await owner.createSession({ sessionKey: k });
    const coord = await connectSession(w, 's:coord');

    const told = await coord.tell({ target: 's:idle', line: 'the build is green', urgent: true, body: 'see run 42', topic: 'build-42' });
    expect(told).toMatchObject({ delivery: 'delivered', channel: 'input' });
    expect(told.queued).toBeUndefined();
    expect(pending(w, 's:idle')).toBe(0);
    await until(() => turnsDone(w, 's:idle') === 1);
    const [wake] = wakes(w, 's:idle');
    expect(wake).toMatchObject({ disposition: 'new_turn', principal: 'me' });
    expect(wake!.text).toContain('[NOTICE (tell, expect=none)] from=s:coord: the build is green');
    expect(wake!.text).toContain('  | see run 42');
    expect(wake!.text).toContain('urgent topic=build-42');
    expect(wake!.text).not.toContain('aio tell');
    expect(wake!.text).not.toContain('what you answer');
    expect(wake!.text).toContain('aio listen hold');
  });

  it('an ask wakes the asked session; its answer wakes the idle asker, which listens to nobody #RF-24', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    for (const k of ['s:asker', 's:expert']) await owner.createSession({ sessionKey: k });
    const asker = await connectSession(w, 's:asker');

    const asked = await asker.ask({ target: 's:expert', line: 'is the migration safe?', waiter: { session: 's:asker' } });
    expect(asked).toMatchObject({ delivery: 'delivered', channel: 'input' });
    await until(() => turnsDone(w, 's:expert') === 1);
    expect(wakes(w, 's:expert')[0]!.text).toContain('[REQUEST (ask, expect=reply');
    expect(wakes(w, 's:expert')[0]!.text).toContain('what you answer in this turn goes back to the asker');
    // The expert's turn is the answer: a session event for the asker, which is idle and does not listen.
    await until(() => turnsDone(w, 's:asker') === 1);
    expect(wakes(w, 's:asker')[0]!.text).toMatch(/NOTICE \(session, expect=none\)\] from=s:expert/);
  });

  it('a role card and urgent role-addressed tells wake the successor of a handover, in one turn; it keeps owner standing and can hand the role on #RF-24 #SI-12', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    for (const k of ['s:old', 's:new', 's:next', 's:worker']) await owner.createSession({ sessionKey: k });
    // Nobody holds the role yet: two tells are held for it.
    const worker = await connectSession(w, 's:worker');
    expect(await worker.tell({ target: 'role:project lead', line: 'invoice approved', urgent: true })).toMatchObject({ delivery: 'queued', role: 'project lead' });
    expect(await worker.tell({ target: 'role:project lead', line: 'payroll ready', urgent: true })).toMatchObject({ delivery: 'queued' });
    await owner.setSessionRole('s:old', 'project lead', undefined, { scope: 'the company' });
    // Given the role, the old holder is woken with its card and what was held, as one input.
    await until(() => turnsDone(w, 's:old') === 1);
    const first = wakes(w, 's:old');
    expect(first).toHaveLength(1);
    expect(first[0]!.text).toContain('invoice approved');
    expect(first[0]!.text).toContain('payroll ready');
    expect(first[0]!.text).toContain('You now hold the role "project lead"');

    // The owner hands it over to a session idle at its prompt that never listens.
    const r = await owner.roleHandover({ role: 'project lead', to: 's:new', handoff: 'handoffs:company.md@aaa' });
    expect(r.notice).toMatchObject({ delivery: 'delivered' });
    await until(() => turnsDone(w, 's:new') === 1);
    expect(wakes(w, 's:new')[0]!.text).toContain('You now hold the role "project lead", handed over by s:old');
    expect(wakes(w, 's:new')[0]!.principal).toBe('me');

    // An urgent tell to the role now wakes the successor.
    expect(await worker.tell({ target: 'role:project lead', line: 'the bank called', urgent: true })).toMatchObject({ delivery: 'delivered', to: 's:new', channel: 'input' });
    await until(() => turnsDone(w, 's:new') === 2);
    expect(wakes(w, 's:new')[1]!.text).toContain('from=s:worker: the bank called');

    // Woken on the owner's behalf, it still has owner standing: it hands the role on itself.
    const neu = await connectSession(w, 's:new');
    expect(await neu.roleHandover({ role: 'project lead', to: 's:next' })).toMatchObject({ from: 's:new', to: 's:next', notice: { delivery: 'delivered' } });
  });

  it('a busy session takes only an urgent tell at its next input point: queued with why, then its own turn #RF-24', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script: FakeTurnScript = async (t) => {
      if (t.inputs.some((i) => i.content.some((c) => c.type === 'text' && c.text === 'long job'))) await gate;
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };
    const w = await daemon({ script });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:coord' });
    await owner.input('s:busy', 'long job');
    await until(() => w.gw.hub.snapshot('s:busy').turn);
    const coord = await connectSession(w, 's:coord');

    expect(await coord.tell({ target: 's:busy', line: 'URGENT is just text' })).toMatchObject({ delivery: 'queued', reason: 'quiet' });
    expect(wakes(w, 's:busy')).toEqual([]);
    const told = await coord.tell({ target: 's:busy', line: 'when you are done: deploy', urgent: true });
    expect(told).toMatchObject({ delivery: 'delivered', channel: 'input' });
    const [wake] = wakes(w, 's:busy');
    expect(wake).toMatchObject({ disposition: 'queued', queuedWhy: 'harness' });
    expect(wake!.text).not.toContain('URGENT is just text');
    expect(pending(w, 's:busy')).toBe(1);
    expect(turnsDone(w, 's:busy')).toBe(0);
    release();
    await until(() => turnsDone(w, 's:busy') === 2);
  });

  it('a session that listens keeps its pull (a listener, or a pull within the last minute); a session event waits while it is busy #RF-24', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    for (const k of ['s:listener', 's:puller', 's:coord']) await owner.createSession({ sessionKey: k });
    const coord = await connectSession(w, 's:coord');

    const listener = await connectSession(w, 's:listener');
    const l = await listener.listenAdd({ kinds: ['tell'], channel: { via: 'queue' } });
    expect(await coord.tell({ target: 's:listener', line: 'for your pull', urgent: true })).toMatchObject({ delivery: 'queued', listenerId: l.id, channel: 'queue' });
    expect(pending(w, 's:listener')).toBe(1);
    expect(wakes(w, 's:listener')).toEqual([]);
    expect((await listener.listenNext({})).items.map((i) => i.summary)).toEqual(['for your pull']);

    // No listener, but it just pulled: it is pulling in a loop, so it keeps the pull.
    const puller = await connectSession(w, 's:puller');
    expect((await puller.listenNext({})).items).toEqual([]);
    expect(await coord.tell({ target: 's:puller', line: 'between two pulls' })).toMatchObject({ delivery: 'queued' });
    expect(wakes(w, 's:puller')).toEqual([]);
    expect((await puller.listenNext({})).items.map((i) => i.summary)).toEqual(['between two pulls']);
    expect(await owner.tell({ target: 's:puller', line: 'human input during pull grace' })).toMatchObject({ delivery: 'queued' });
    expect((await puller.listenNext({})).items.map((i) => i.summary)).toEqual(['human input during pull grace']);
    expect(await coord.tell({ target: 's:puller', line: 'interrupt', urgent: true })).toMatchObject({ delivery: 'delivered', channel: 'input' });
    await until(() => turnsDone(w, 's:puller') === 1);
    expect(wakes(w, 's:puller')[0]!.text).toContain('interrupt');
  });

  it('"hold" keeps what is sent for a pull until it is turned off, then it is delivered at once; aio listen hold #RF-24', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    for (const k of ['s:holder', 's:coord']) await owner.createSession({ sessionKey: k });
    const holder = await connectSession(w, 's:holder');
    const coord = await connectSession(w, 's:coord');

    expect(await holder.listenHold({ target: 's:holder' })).toMatchObject({ target: 's:holder', hold: false, pending: 0 });
    expect(await holder.listenHold({ target: 's:holder', hold: true })).toMatchObject({ hold: true, madeBy: 'session:s:holder', since: expect.any(Number) });
    // Only the session itself (or the owner, a host) sets it.
    await expect(coord.listenHold({ target: 's:holder', hold: false })).rejects.toMatchObject({ code: 'forbidden' });
    // A role is no session to hold.
    await expect(owner.listenHold({ target: 'role:x', hold: true })).rejects.toMatchObject({ code: 'bad_request' });

    expect(await coord.tell({ target: 's:holder', line: 'quiet progress' })).toMatchObject({ delivery: 'queued', reason: 'held_for_pull' });
    expect(await coord.ask({ target: 's:holder', line: 'is this ready?', waiter: { session: 's:coord' } })).toMatchObject({ delivery: 'queued' });
    expect(await coord.tell({ target: 's:holder', line: 'kept for later', urgent: true })).toMatchObject({ delivery: 'queued', reason: 'held_for_pull' });
    expect(wakes(w, 's:holder')).toEqual([]);
    expect(await holder.listenHold({ target: 's:holder', hold: false })).toMatchObject({ hold: false });
    await until(() => turnsDone(w, 's:holder') === 2);
    const [question, notice] = wakes(w, 's:holder');
    expect(question!.text).toContain('is this ready?');
    expect(question!.text).toContain('For REQUEST items only');
    expect(question!.text).not.toContain('kept for later');
    expect(notice!.text).toContain('kept for later');
    expect(notice!.text).not.toContain('is this ready?');
    expect(notice!.text).not.toContain('aio tell');
    expect(wakes(w, 's:holder').map((i) => i.text).join(' ')).not.toContain('quiet progress');
    expect((await holder.listenNext({ kinds: ['tell'] })).items.map((i) => i.summary)).toEqual(['quiet progress']);
    expect(pending(w, 's:holder')).toBe(0);
  });

  it('the loop guard still applies: hops over the limit and the same pair past its window are refused, never delivered #RF-24', async () => {
    const w = await daemon({ script: ok, gateway: { reachListen: { limits: { pairCount: 2, perMinute: 100, perHour: 1000 } } } });
    const owner = await w.client();
    for (const k of ['s:a', 's:b']) await owner.createSession({ sessionKey: k });
    const a = await connectSession(w, 's:a');
    await expect(a.tell({ target: 's:b', line: 'too far', urgent: true, hop: 9 })).rejects.toMatchObject({ code: 'loop_guard' });
    expect(await a.tell({ target: 's:b', line: 'one', urgent: true })).toMatchObject({ delivery: 'delivered' });
    expect(await a.tell({ target: 's:b', line: 'two', urgent: true })).toMatchObject({ delivery: 'delivered' });
    await expect(a.tell({ target: 's:b', line: 'three', urgent: true })).rejects.toMatchObject({ code: 'loop_guard' });
    await until(() => turnsDone(w, 's:b') >= 1);
    const texts = wakes(w, 's:b').map((x) => x.text).join('\n');
    expect(texts).toContain('one');
    expect(texts).not.toContain('too far');
    expect(texts).not.toContain('three');
    // The wake carries the hop on (inbox_wake source, one more than the item's).
    const src = w.gw.hub.log.read('s:b', 0).find((e) => e.body.t === 'input.admitted' && (e.body as { inputId: string }).inputId.startsWith('wake:'))!.body as { input: { source: { kind: string; hop: number } } };
    expect(src.input.source).toEqual({ kind: 'inbox_wake', hop: 1 });
  });

  it('a tell sent from a turn a wake started carries its hop on, so sessions waking each other stop at maxHops #RF-24', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script: FakeTurnScript = async (t) => {
      if (t.inputs.some((i) => i.content.some((c) => c.type === 'text' && (c.text ?? '').includes('ping')))) await gate;
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };
    const w = await daemon({ script });
    const owner = await w.client();
    for (const k of ['s:a', 's:b', 's:c']) await owner.createSession({ sessionKey: k });
    const a = await connectSession(w, 's:a');
    const b = await connectSession(w, 's:b');
    // s:a's item has hop 7; the wake that starts s:b's turn carries hop 8.
    expect(await a.tell({ target: 's:b', line: 'ping', urgent: true, hop: 7 })).toMatchObject({ delivery: 'delivered' });
    await until(() => w.gw.hub.snapshot('s:b').turn);
    const hopOf = (target: string) => (w.gw.listen.manager.db.prepare('SELECT hop FROM listen_items WHERE target = ? ORDER BY seq DESC LIMIT 1').get(target) as { hop: number }).hop;
    // From that turn, a tell without --hop carries 8 on; one more hop is refused.
    expect(await b.tell({ target: 's:c', line: 'pass it on', urgent: true })).toMatchObject({ delivery: 'delivered' });
    expect(hopOf('s:c')).toBe(8);
    await expect(b.tell({ target: 's:a', line: 'pong', urgent: true, hop: 9 })).rejects.toMatchObject({ code: 'loop_guard' });
    release();
    await until(() => turnsDone(w, 's:b') === 1);
    // A turn no wake started carries no hop.
    await owner.input('s:b', 'by hand');
    await until(() => turnsDone(w, 's:b') === 2);
    expect(await b.tell({ target: 's:c', line: 'fresh' })).toMatchObject({ delivery: 'queued' });
    expect(hopOf('s:c')).toBe(0);
  });

  it('what was queued before waking began stays for a pull; what comes after wakes #RF-24', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    for (const k of ['s:old', 's:coord']) await owner.createSession({ sessionKey: k });
    const coord = await connectSession(w, 's:coord');
    await owner.listenHold({ target: 's:old', hold: true });
    expect(await coord.tell({ target: 's:old', line: 'from before', urgent: true })).toMatchObject({ delivery: 'queued' });
    // As if queued before the first start with waking (an older daemon kept it).
    w.gw.listen.manager.db.prepare("UPDATE listen_items SET created_at = 1 WHERE target = 's:old'").run();
    await owner.listenHold({ target: 's:old', hold: false });
    await w.gw.listen.idle();
    expect(wakes(w, 's:old')).toEqual([]);
    expect(pending(w, 's:old')).toBe(1);
    expect(await coord.tell({ target: 's:old', line: 'new', urgent: true })).toMatchObject({ delivery: 'delivered' });
    await until(() => turnsDone(w, 's:old') === 1);
    expect(wakes(w, 's:old')[0]!.text).toContain('new');
    expect(wakes(w, 's:old')[0]!.text).not.toContain('from before');
  });

  it('a terminal a person opened, idle at its prompt with no aio listen, is woken as input once its machine is live #RF-24 #PL-9', async () => {
    let live = false;
    const w = await daemon({
      script: ok,
      gateway: {
        reachListen: {
          targetInfo: (target) => (target === 's:hand' ? { observed: true, projected: true, pane: { mux: 'herdr', server: 'default', id: 'p1' }, machine: 'myb', harnessKind: 'claude-code' } : { observed: false, harnessKind: 'claude-code' }),
          isMachineLive: (m) => m !== 'myb' || live,
        },
      },
    });
    const owner = await w.client();
    for (const k of ['s:hand', 's:coord']) await owner.createSession({ sessionKey: k });
    const coord = await connectSession(w, 's:coord');
    // Its machine is away: the tell waits.
    expect(await coord.tell({ target: 's:hand', line: 'you are the lead now', urgent: true })).toMatchObject({ delivery: 'queued' });
    expect(wakes(w, 's:hand')).toEqual([]);
    // Back: the next try types it in as the terminal's input (a turn, not a line pointing at aio listen).
    live = true;
    w.gw.listen.manager.retryDeferred();
    await until(() => turnsDone(w, 's:hand') === 1);
    expect(wakes(w, 's:hand')[0]!.text).toContain('from=s:coord: you are the lead now');
    expect(pending(w, 's:hand')).toBe(0);
  });

  it('standing is stored with an item when it is queued, never read from its `from`: items named like the daemon\'s own senders (host:…, role:…, cli, config) queued without it wake restricted #RF-24', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:x' });
    await owner.listenHold({ target: 's:x', hold: true });
    for (const from of ['host:mallory:acct:conv', 'role:lead:acct:conv', 'host', 'cli', 'config']) {
      expect(w.gw.listen.manager.enqueue({ target: 's:x', kind: 'tell', expect: 'none', from, summary: `from ${from}`, skipRateCheck: true }).ok).toBe(true);
    }
    await owner.listenHold({ target: 's:x', hold: false });
    await until(() => turnsDone(w, 's:x') === 1);
    expect(wakes(w, 's:x')).toHaveLength(1);
    expect(wakes(w, 's:x')[0]).toMatchObject({ principal: 'system:listen' });
    expect(wakes(w, 's:x')[0]!.text).toContain('from host:mallory:acct:conv');
  });

  it('a stranger on a channel whose id reads like a daemon sender ("host"), routed to a role nobody holds, wakes the holder restricted; the owner there, and the role card, as the owner #RF-24 #SI-12', async () => {
    const hostLike = new FakeChannel('host');
    const w = await daemon({
      script: ok,
      moreChannels: [hostLike],
      raw: { policy: { owners: ['host:alice'] }, bindings: [{ id: 'to-lead', match: { channel: 'host' }, on: 'dispatch', session: { role: 'lead' } }] },
    });
    const owner = await w.client();
    await hostLike.inject({ sender: { channelUserId: 'mallory', evidence: 'platform_signed' }, text: 'a stranger asks' });
    await hostLike.inject({ sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'the owner asks' });
    await until(() => pending(w, 'role:lead') === 2);
    await owner.createSession({ sessionKey: 's:lead' });
    await owner.setSessionRole('s:lead', 'lead');
    await until(() => pending(w, 's:lead') === 0 && wakes(w, 's:lead').length > 0);
    const ws = wakes(w, 's:lead');
    const mine = ws.find((x) => x.text.includes('the owner asks'))!;
    const theirs = ws.find((x) => x.text.includes('a stranger asks'))!;
    expect(theirs).toMatchObject({ principal: 'system:listen' });
    expect(theirs.text).not.toContain('the owner asks');
    expect(mine).toMatchObject({ principal: 'me' });
    expect(mine.text).toContain('You now hold the role "lead"');
    expect(ws).toHaveLength(2);
    await until(() => turnsDone(w, 's:lead') === 2);
  });

  it('standing is the sender\'s when it sent, not when it is delivered: a tell sent without owner standing and held goes in restricted, though the sender has it again by then #RF-24', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    for (const k of ['s:a', 's:b']) await owner.createSession({ sessionKey: k });
    await owner.listenHold({ target: 's:b', hold: true });
    const standing = (k: string) => (w.gw as unknown as { checkSessionOwnerStanding(k: string): { ok: boolean } }).checkSessionOwnerStanding(k).ok;
    const host = { kind: 'system', principal: { id: 'host', labels: ['host'] }, evidence: 'device_only', via: 'host', adapter: 'host' } as const;
    // s:a has no owner standing as it sends (put away; a restricted turn fails the same check, checkSessionOwnerStanding).
    w.gw.archiveSession('s:a', true, host);
    expect(standing('s:a')).toBe(false);
    const a = await connectSession(w, 's:a');
    expect(await a.tell({ target: 's:b', line: 'sent without standing', urgent: true })).toMatchObject({ delivery: 'queued', reason: 'held_for_pull' });
    // Back: it has owner standing again before the tell is delivered.
    w.gw.archiveSession('s:a', false, host);
    expect(standing('s:a')).toBe(true);
    expect(await a.tell({ target: 's:b', line: 'sent with standing', urgent: true })).toMatchObject({ delivery: 'queued', reason: 'held_for_pull' });
    await owner.listenHold({ target: 's:b', hold: false });
    await until(() => turnsDone(w, 's:b') === 2);
    const ws = wakes(w, 's:b');
    expect(ws).toHaveLength(2);
    expect(ws.find((x) => x.text.includes('sent with standing'))).toMatchObject({ principal: 'me' });
    expect(ws.find((x) => x.text.includes('sent without standing'))).toMatchObject({ principal: 'system:listen' });
    expect(ws.find((x) => x.text.includes('sent without standing'))!.text).not.toContain('sent with standing');
  });

  it('a put-away session is not woken; what is sent stays for a pull #RF-24', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    for (const k of ['s:away', 's:coord']) await owner.createSession({ sessionKey: k });
    w.gw.archiveSession('s:away', true, { kind: 'system', principal: { id: 'host', labels: ['host'] }, evidence: 'device_only', via: 'host', adapter: 'host' });
    const coord = await connectSession(w, 's:coord');
    expect(await coord.tell({ target: 's:away', line: 'nobody home', urgent: true })).toMatchObject({ delivery: 'queued' });
    expect(wakes(w, 's:away')).toEqual([]);
  });
});
