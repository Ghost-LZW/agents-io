import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EXEC_LIMITS,
  execCid,
  type ExecExecutorFrame,
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessSession,
} from '@agents-io/protocol';
import { HostRuntime, type LinkPort } from '../src/bindings.js';
import type { ExecutorConfig, Instance } from '../src/config.js';
import { Journal, type JournalProgress } from '../src/journal.js';
import { HOST_ID, bid, run, tmp } from './helpers.js';

const B1 = bid('a');
const B2 = bid('b');
const B_FORGOT = bid('f');
const B_PRE = bid('p');

const ev = (body: HarnessEvent['body']): HarnessEvent => ({
  ts: 1,
  level: 'primary',
  audience: 'status',
  durability: 'durable',
  body,
});

const bind = (b: string, esid = `e_${'c'.repeat(26)}`, gen = 1, harness = 'fake') => ({
  k: 'bind' as const,
  bid: b,
  esid,
  gen,
  he: 1,
  harness,
  open: { harness, run },
});

function segFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => /^seg-\d+\.jsonl$/.test(n))
    .sort();
}

function dirBytes(dir: string): number {
  let total = 0;
  for (const name of segFiles(dir)) {
    total += statSync(join(dir, name)).size;
  }
  return total;
}

function makeFakeRuntime(journal: Journal, workDir: string) {
  const sent: ExecExecutorFrame[] = [];
  const adapter: HarnessAdapter = {
    id: 'fake',
    async probe() {
      return {
        version: '1.0.0',
        caps: {
          steer: 'none',
          interrupt: false,
          approvals: false,
          questions: false,
          tokenDeltas: false,
          cancelQueued: false,
          injectWithoutTurn: false,
          resume: false,
          switchModelMidSession: false,
          switchProfileMidSession: false,
          switchEffortMidSession: false,
        },
      };
    },
    async open(): Promise<HarnessSession> {
      throw new Error('not needed');
    },
  };
  const inst: Instance = {
    name: 'fake',
    kind: 'bridge',
    mode: 'drive',
    defaults: { mcp: false },
    options: {},
    adapter: () => adapter,
  };
  const config: ExecutorConfig = {
    path: join(workDir, 'config.json'),
    hosts: { [HOST_ID]: { url: 'ws://127.0.0.1:1/e' } },
    instances: new Map([['fake', inst]]),
    cwdRoots: [workDir],
    defaultCwd: workDir,
    observe: { enabled: false, intervalMs: 5000, staleMs: 60000 },
  };
  const rt = new HostRuntime({
    hostId: HOST_ID,
    journal,
    config,
    log: () => undefined,
    instanceId: 'i_test',
  });
  const link: LinkPort = {
    send(f) {
      sent.push(f);
    },
    close() {},
  };
  return { rt, link, sent };
}

describe('journal compaction, O(1) indexing, and async scanner', () => {
  it('compacts acked events & racked results, caps floorN strictly below open turns/respondIntents, and preserves all durable state', async () => {
    const dir = join(tmp(), 'compact-correctness');
    const j = Journal.open(dir);

    j.append({ k: 'sync', syncN: 11 });
    j.append({ k: 'epoch', he: 5 });

    // Pre-bind key (never bound)
    j.append({ k: 'key', bid: B_PRE, cid: 'l:trust', key: 'enter' });

    // Pre-bind tab start (no bind record yet, PL-9)
    j.append({ k: 'tab', bid: B_PRE, cid: 'c_pre_tab', kind: 'claude-code' });

    // Forgotten binding with watermark and observe cursor
    j.append(bind(B_FORGOT, `e_${'f'.repeat(26)}`, 1, 'obs'));
    j.append({
      k: 'ev',
      bid: B_FORGOT,
      esid: `e_${'f'.repeat(26)}`,
      gen: 1,
      x: 4,
      cls: 'B',
      e: ev({ t: 'headline', text: 'obs' }),
      obs: { nativeId: 'nat_obs_1', fileKey: 'fk_1', turnStart: 10, n: 2 },
    });
    j.append({ k: 'intent', bid: B_FORGOT, cid: 't:f1', n: 3, turnId: 'tf1', inst: 'i_1' });
    j.append({ k: 'forget', bid: B_FORGOT });

    // Binding 1: completed turns n=1,2 (racked up to 5), open turn n=3, unracked res n=6, respond.intent n=7
    j.append(bind(B1));
    j.append({ k: 'key', bid: B1, cid: 'l:launch_trust', key: 'enter' });
    j.append({ k: 'key', bid: B1, cid: 't:t1', key: 'enter' });
    j.append({ k: 'intent', bid: B1, cid: 't:t1', n: 1, turnId: 'turn_1', inst: 'i_1' });
    j.append({ k: 'res', bid: B1, cid: 't:t1', n: 1, ok: true, value: { state: 'accepted' } });
    j.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 1, cls: 'A', e: ev({ t: 'turn.started', turnId: 'turn_1', inputIds: [], replyRoute: null }) });
    j.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 2, cls: 'A', e: ev({ t: 'turn.completed', turnId: 'turn_1', status: 'completed' }) });

    // n=2: completed turn + close referenced by kept unracked result / active tab
    j.append({ k: 'intent', bid: B1, cid: 't:t2', n: 2, turnId: 'turn_2', inst: 'i_1' });
    j.append({ k: 'res', bid: B1, cid: 't:t2', n: 2, ok: true, value: { state: 'accepted' } });
    j.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 3, cls: 'A', e: ev({ t: 'turn.completed', turnId: 'turn_2', status: 'completed' }) });

    // n=3: OPEN turn (running) -> snapshotFloorN must stop at 2!
    j.append({ k: 'intent', bid: B1, cid: 't:t3', n: 3, turnId: 'turn_3', inst: 'i_1' });
    j.append({ k: 'res', bid: B1, cid: 't:t3', n: 3, ok: true, value: { state: 'accepted' } });
    j.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 4, cls: 'A', e: ev({ t: 'turn.started', turnId: 'turn_3', inputIds: [], replyRoute: null }) });

    // n=4: completed turn (above open turn n=3, so MUST be kept even though rackN=5!)
    j.append({ k: 'intent', bid: B1, cid: 't:t4', n: 4, turnId: 'turn_4', inst: 'i_1' });
    j.append({ k: 'res', bid: B1, cid: 't:t4', n: 4, ok: true, value: { state: 'accepted' } });
    j.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 5, cls: 'A', e: ev({ t: 'turn.completed', turnId: 'turn_4', status: 'completed' }) });

    // Open request + respond.intent n=7
    j.append({
      k: 'ev',
      bid: B1,
      esid: `e_${'c'.repeat(26)}`,
      gen: 1,
      x: 6,
      cls: 'A',
      e: {
        ts: 1,
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        turnId: 'turn_3',
        body: {
          t: 'request.opened',
          requestId: 'req_open',
          kind: 'tool_approval',
          title: 'Approve',
          risk: {},
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        },
      },
    });
    j.append({ k: 'respond.intent', bid: B1, cid: 'r:req_open', n: 7, requestId: 'req_open', inst: 'i_1' });

    // Pane & tabs & closes:
    // Old closed tab with done close (unreferenced -> pruned)
    j.append({ k: 'tab', bid: B1, cid: 'c_old_tab' });
    j.append({ k: 'tab.done', bid: B1, cid: 'c_old_tab', server: 'default', tab: 't1', pane: 'w1:p1' });
    j.append({ k: 'close', bid: B1, cid: 'close_old', tab: 'c_old_tab', why: 'close' });
    j.append({ k: 'close.done', bid: B1, cid: 'close_old', result: 'closed' });

    // Current pane tab with active tab + done close referenced by pane
    j.append({ k: 'tab', bid: B1, cid: 'c_cur_tab' });
    j.append({ k: 'tab.done', bid: B1, cid: 'c_cur_tab', server: 'default', tab: 't2', pane: 'w1:p2' });
    j.append({ k: 'launch', bid: B1, cid: 'c_cur_tab', server: 'default', pane: 'w1:p2', pid: 4242, start: 100, launchId: 'l1' });
    j.append({ k: 'close', bid: B1, cid: 'close_pending', tab: 'c_cur_tab', why: 'idle' });

    // Ack up to 5 (so x=6 stays unacked), rack up to 5
    j.append({ k: 'ack', bid: B1, x: 5 });
    j.append({ k: 'rack', bid: B1, n: 5 });

    // Binding 2: all turns closed, rackN = 10 -> floorN advances to 10
    j.append(bind(B2, `e_${'d'.repeat(26)}`));
    j.append({ k: 'intent', bid: B2, cid: 't:b2_1', n: 1, turnId: 'b2_t1', inst: 'i_1' });
    j.append({ k: 'res', bid: B2, cid: 't:b2_1', n: 1, ok: true, value: { state: 'accepted' } });
    j.append({ k: 'ev', bid: B2, esid: `e_${'d'.repeat(26)}`, gen: 1, x: 1, cls: 'A', e: ev({ t: 'turn.completed', turnId: 'b2_t1', status: 'completed' }) });
    j.append({ k: 'ack', bid: B2, x: 1 });
    j.append({ k: 'rack', bid: B2, n: 10 });

    const beforeSegs = segFiles(dir);
    expect(beforeSegs).toEqual(['seg-000001.jsonl']);

    j.compact();

    const afterSegs = segFiles(dir);
    // Checkpoint seg-000002 + new active seg-000003; seg-000001 deleted!
    expect(afterSegs).toEqual(['seg-000002.jsonl', 'seg-000003.jsonl']);

    // Check in-memory pruning after compact()
    const b1Live = j.bindings.get(B1)!;
    expect(b1Live.floorN).toBe(2);
    expect(b1Live.results.has('t:t1')).toBe(false);
    expect(b1Live.results.has('t:t2')).toBe(false);
    expect(b1Live.results.has('t:t3')).toBe(true);
    expect(b1Live.results.has('t:t4')).toBe(true);
    expect(b1Live.turns.has('turn_1')).toBe(false);
    expect(b1Live.turns.has('turn_3')).toBe(true);
    expect(b1Live.turns.has('turn_4')).toBe(true);
    expect(j.turnByCid(B1, 't:t1')).toBeUndefined();
    expect(j.turnByCid(B1, 't:t3')?.turnId).toBe('turn_3');
    expect(b1Live.keyed.has('l:launch_trust')).toBe(true);
    expect(b1Live.keyed.has('t:t1')).toBe(false);
    expect(j.closes.has('close_old')).toBe(false);
    expect(j.closes.has('close_pending')).toBe(true);

    const b2Live = j.bindings.get(B2)!;
    expect(b2Live.floorN).toBe(10);
    expect(b2Live.results.size).toBe(0);
    expect(b2Live.turns.size).toBe(0);
    j.close();

    // Reopen and verify all preserved state
    const reopened = Journal.open(dir);
    expect(reopened.syncN).toBe(11);
    expect(reopened.seenEpoch).toBe(5);
    expect(reopened.isKeyed(B_PRE, 'l:trust')).toBe(true);
    expect(reopened.panes.get(B_PRE)).toMatchObject({ bid: B_PRE, cid: 'c_pre_tab', step: 'tab' });
    expect(reopened.panes.get(B1)).toMatchObject({ bid: B1, cid: 'c_cur_tab', step: 'launch', pid: 4242 });
    expect(reopened.tabs.has(`${B1} c_cur_tab`)).toBe(true);
    expect(reopened.closes.has('close_pending')).toBe(true);
    expect(reopened.closes.has('close_old')).toBe(false);
    expect(reopened.obsCursors.get('obs:nat_obs_1')).toMatchObject({ nativeId: 'nat_obs_1', turnStart: 10, n: 2 });
    expect(reopened.forgotWatermarks.get(B_FORGOT)).toEqual({ lastX: 4, maxN: 3 });

    // Re-binding forgotten bid continues monotonically from watermark
    reopened.append(bind(B_FORGOT, `e_${'g'.repeat(26)}`, 2, 'obs'));
    expect(reopened.bindings.get(B_FORGOT)!.lastX).toBe(4);
    expect(reopened.bindings.get(B_FORGOT)!.maxN).toBe(3);

    const b1Re = reopened.bindings.get(B1)!;
    expect(b1Re.floorN).toBe(2);
    expect(b1Re.ackX).toBe(5);
    expect(b1Re.events.map((e) => e.x)).toEqual([6]);
    expect(b1Re.turns.get('turn_3')?.state).toBe('running');
    expect(b1Re.openRequests.get('req_open')?.turnId).toBe('turn_3');
    expect(b1Re.respondIntents.get('r:req_open')?.requestId).toBe('req_open');
    expect(b1Re.keyed.has('l:launch_trust')).toBe(true);

    // HostRuntime hello() keeps open turn and rejects n <= floorN with unknown
    const workDir = tmp();
    const { rt, link } = makeFakeRuntime(reopened, workDir);
    await rt.welcome(link, {
      t: 'welcome',
      v: 1,
      hostId: HOST_ID,
      hostEpoch: 5,
      linkEpoch: 1,
      limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window },
      features: ['respond'],
    });
    const hello = await rt.hello();
    const hb1 = hello.bindings.find((x) => x.bid === B1)!;
    expect(hb1.floorN).toBe(2);
    expect(hb1.turns.some((t) => t.turnId === 'turn_3')).toBe(true);

    // Duplicate command with n <= floorN answers unknown
    const sentFrames: ExecExecutorFrame[] = [];
    await rt.resume({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 11 });
    // Connect a link to capture command answer via rt.command
    const cmdLink: LinkPort = { send: (f) => sentFrames.push(f), close: () => {} };
    await rt.welcome(cmdLink, {
      t: 'welcome',
      v: 1,
      hostId: HOST_ID,
      hostEpoch: 5,
      linkEpoch: 2,
      limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window },
      features: ['respond'],
    });
    await rt.resume({ t: 'resume', acks: { [B1]: 6 }, racks: {}, bindings: {}, jidKnown: true, syncN: 11 });
    rt.command({
      cid: 't:t1',
      n: 1,
      op: 'startTurn',
      bid: B1,
      gen: 1,
      he: 5,
      turnId: 'turn_1',
      inputs: [],
    });
    await new Promise((r) => setTimeout(r, 40));
    const resFrame = sentFrames.find((f) => f.t === 'res' && f.cid === 't:t1');
    expect(resFrame).toMatchObject({ t: 'res', cid: 't:t1', ok: false, error: { code: 'unknown' } });

    // Last segment before reopen was checkpoint seg-000002 -> reopening rotated to seg-000003 (checkpoint stayed immutable)
    const cpTextBefore = readFileSync(join(dir, 'seg-000002.jsonl'), 'utf8');
    await rt.stop();
    const cpTextAfter = readFileSync(join(dir, 'seg-000002.jsonl'), 'utf8');
    expect(cpTextAfter).toBe(cpTextBefore);
  });

  it('handles UTF-8 multi-byte lines without spurious truncation, truncates torn UTF-8 tails accurately, and ring-compacts evBuf', () => {
    const dir = join(tmp(), 'utf8-ring');
    const j = Journal.open(dir);
    j.append(bind(B1));
    // Push 600 events with multi-byte UTF-8 (emoji + CJK)
    for (let x = 1; x <= 600; x++) {
      j.append({
        k: 'ev',
        bid: B1,
        esid: `e_${'c'.repeat(26)}`,
        gen: 1,
        x,
        cls: 'B',
        e: ev({ t: 'headline', text: `消息 ${x} 🚀✨` }),
      });
    }
    // Ack 400 -> triggers evBuf head compaction (>= 256 && >= len/2)
    j.append({ k: 'ack', bid: B1, x: 400 }, true);
    const b = j.bindings.get(B1)!;
    expect(j.unackedCount(b)).toBe(200);
    expect(j.unackedAt(b, 0)?.x).toBe(401);
    expect(j.unackedAt(b, 199)?.x).toBe(600);
    expect(b.events.map((e) => e.x)).toHaveLength(200);
    expect([...j.unackedEvents(b)].map((e) => e.x)).toEqual(b.events.map((e) => e.x));
    expect(j.unackedBytes()).toBeGreaterThan(0);

    // Ack with floor: true advances lastX
    j.append({ k: 'ack', bid: B1, x: 750, floor: true }, true);
    expect(b.lastX).toBe(750);
    expect(b.ackX).toBe(750);
    expect(j.unackedCount(b)).toBe(0);
    expect(j.unackedBytes()).toBe(0);
    j.close();

    // Clean UTF-8 file should NOT be truncated on reopen
    const segPath = join(dir, segFiles(dir)[0]!);
    const cleanSize = statSync(segPath).size;
    const jClean = Journal.open(dir);
    expect(jClean.bindings.get(B1)!.lastX).toBe(750);
    jClean.close();
    expect(statSync(segPath).size).toBe(cleanSize);

    // Append torn UTF-8 record -> exact UTF-8 byte offset preserved
    appendFileSync(segPath, '{"k":"ev","bid":"' + B1 + '","text":"半截汉字🚀');
    const jFixed = Journal.open(dir);
    expect(jFixed.bindings.get(B1)!.lastX).toBe(750);
    jFixed.close();
    expect(statSync(segPath).size).toBe(cleanSize);
  });

  it('survives crash scenarios and respects read-only Journal.read()', async () => {
    // (a) Leftover/truncated compact-*.tmp before rename -> zero data loss, cleaned up on open
    const dirA = join(tmp(), 'crash-tmp');
    const jA = Journal.open(dirA);
    jA.append(bind(B1));
    jA.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 1, cls: 'A', e: ev({ t: 'headline', text: 'kept' }) }, true);
    jA.close();
    writeFileSync(join(dirA, 'compact-2.tmp'), '{"k":"checkpoint.begin","v":1,"seg":2}\ntruncated');

    // Journal.read() must NOT delete compact-*.tmp or truncate torn records
    appendFileSync(join(dirA, 'seg-000001.jsonl'), '{"torn":');
    const readA = Journal.read(dirA);
    expect(readA.bindings.get(B1)!.lastX).toBe(1);
    expect(existsSync(join(dirA, 'compact-2.tmp'))).toBe(true);
    expect(readFileSync(join(dirA, 'seg-000001.jsonl'), 'utf8')).toContain('{"torn":');

    const reopenedA = Journal.open(dirA);
    expect(reopenedA.bindings.get(B1)!.lastX).toBe(1);
    expect(existsSync(join(dirA, 'compact-2.tmp'))).toBe(false);
    reopenedA.close();

    // (b) Crash after renameSync before deleting old segments -> skips old segments, deletes them on open
    const dirB = join(tmp(), 'crash-after-rename');
    const jB = Journal.open(dirB);
    jB.append(bind(B1));
    jB.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 1, cls: 'A', e: ev({ t: 'headline', text: 'one' }) }, true);
    jB.compact();
    // Simulate seg-000001 still lingering on disk with an older stale value
    writeFileSync(
      join(dirB, 'seg-000001.jsonl'),
      JSON.stringify({ k: 'jid', jid: 'j_stale_should_be_skipped', at: 1 }) + '\n',
    );
    jB.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 2, cls: 'A', e: ev({ t: 'headline', text: 'two' }) }, true);
    const expectedJid = jB.jid;
    jB.close();

    // statSegments skips seg-000001
    const st = Journal.statSegments(dirB);
    expect(st.segmentsTotal).toBe(2); // seg-2 and seg-3

    // Journal.read() does NOT unlink seg-000001
    const readB = Journal.read(dirB);
    expect(readB.jid).toBe(expectedJid);
    expect(readB.bindings.get(B1)!.lastX).toBe(2);
    expect(existsSync(join(dirB, 'seg-000001.jsonl'))).toBe(true);

    // Journal.open() unlinks seg-000001 and preserves everything
    const reopenedB = Journal.open(dirB);
    expect(reopenedB.jid).toBe(expectedJid);
    expect(reopenedB.bindings.get(B1)!.lastX).toBe(2);
    expect(existsSync(join(dirB, 'seg-000001.jsonl'))).toBe(false);
    reopenedB.close();

    // (c) Concurrent append() during compactAsync() -> concurrent records survive in seg-(K+1)
    const dirC = join(tmp(), 'concurrent-compact');
    const jC = Journal.open(dirC);
    jC.append(bind(B1));
    for (let i = 1; i <= 5000; i++) {
      jC.append({ k: 'intent', bid: B1, cid: `t:c${i}`, n: i, turnId: `tc_${i}`, inst: 'i_1' });
      jC.append({ k: 'res', bid: B1, cid: `t:c${i}`, n: i, ok: true, value: { state: 'accepted' } });
      jC.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: i, cls: 'B', e: ev({ t: 'turn.completed', turnId: `tc_${i}`, status: 'completed' }) });
    }
    jC.append({ k: 'ack', bid: B1, x: 5000 });
    jC.append({ k: 'rack', bid: B1, n: 4000 }); // leave 4001..5000 unracked

    // Append concurrently once compactAsync yields
    let appendedConcurrent = false;
    const compactP = jC.compactAsync({
      onProgress: () => {
        if (!appendedConcurrent) {
          appendedConcurrent = true;
          jC.append({ k: 'intent', bid: B1, cid: 't:concurrent', n: 5001, turnId: 't_concurrent', inst: 'i_1' });
          jC.append({ k: 'res', bid: B1, cid: 't:concurrent', n: 5001, ok: true, value: { state: 'accepted' } });
          jC.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: 5001, cls: 'A', e: ev({ t: 'headline', text: 'concurrent' }) }, true);
        }
      },
    });
    await compactP;
    expect(appendedConcurrent).toBe(true);
    expect(jC.bindings.get(B1)!.floorN).toBe(4000);
    expect(jC.bindings.get(B1)!.results.has('t:concurrent')).toBe(true);
    expect(jC.bindings.get(B1)!.lastX).toBe(5001);
    jC.close();

    const reopenedC = Journal.open(dirC);
    expect(reopenedC.bindings.get(B1)!.floorN).toBe(4000);
    expect(reopenedC.bindings.get(B1)!.results.has('t:concurrent')).toBe(true);
    expect(reopenedC.bindings.get(B1)!.turns.get('t_concurrent')?.state).toBe('accepted');
    expect(reopenedC.bindings.get(B1)!.events.map((e) => e.x)).toEqual([5001]);
    reopenedC.close();
  });

  it('triggers runtime auto-compaction automatically with lowered CompactOptions and cleanly closes', async () => {
    const dir = join(tmp(), 'runtime-autocompact');
    const j = Journal.open(dir, {
      compactMinBytes: 4096,
      compactMinSegments: 1,
      compactGarbageRatio: 2,
      compactCooldownMs: 0,
    });
    j.append(bind(B1));
    for (let i = 1; i <= 200; i++) {
      j.append({
        k: 'ev',
        bid: B1,
        esid: `e_${'c'.repeat(26)}`,
        gen: 1,
        x: i,
        cls: 'B',
        e: ev({ t: 'headline', text: `msg-${i}-${'x'.repeat(80)}` }),
      });
    }
    const bytesBeforeAck = dirBytes(dir);
    expect(bytesBeforeAck).toBeGreaterThan(20_000);

    const workDir = tmp();
    const { rt, link } = makeFakeRuntime(j, workDir);
    await rt.welcome(link, {
      t: 'welcome',
      v: 1,
      hostId: HOST_ID,
      hostEpoch: 1,
      linkEpoch: 1,
      limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window },
      features: ['respond'],
    });
    await rt.resume({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
    // Ack all 200 events -> triggers runtime maybeCompact() automatically
    rt.ack({ t: 'ack', a: { [B1]: 200 } });
    await j.waitCompaction();

    const bytesAfterAck = dirBytes(dir);
    expect(bytesAfterAck).toBeLessThan(4096);
    expect(segFiles(dir)).toEqual(['seg-000002.jsonl', 'seg-000003.jsonl']);
    await rt.stop();
  });

  it('openAsync reports progress and aborts cleanly via AbortSignal without modifying files', async () => {
    const dir = join(tmp(), 'async-abort');
    const segPath = join(dir, 'seg-000001.jsonl');
    mkdirSync(dir, { recursive: true });
    // Write ~4 MB (> 30k records) so openAsync yields multiple times
    const fd = openSync(segPath, 'w', 0o600);
    writeSync(fd, JSON.stringify({ k: 'jid', jid: 'j_testabort', at: 1 }) + '\n');
    writeSync(fd, JSON.stringify(bind(B1)) + '\n');
    let chunk = '';
    for (let x = 1; x <= 40_000; x++) {
      chunk += JSON.stringify({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x, cls: 'B', e: ev({ t: 'headline', text: `row-${x}-${'a'.repeat(40)}` }) }) + '\n';
      if (chunk.length >= 65536) {
        writeSync(fd, chunk);
        chunk = '';
      }
    }
    if (chunk) writeSync(fd, chunk);
    // Add torn tail to verify abort does NOT truncate it
    writeSync(fd, '{"torn_record_not_truncated":');
    closeSync(fd);
    const sizeBeforeAbort = statSync(segPath).size;

    const ac = new AbortController();
    const events: JournalProgress[] = [];
    let abortedErr: unknown;
    try {
      await Journal.openAsync(dir, {
        signal: ac.signal,
        onProgress: (p) => {
          events.push(p);
          if (events.length >= 2) ac.abort();
        },
      });
    } catch (err) {
      abortedErr = err;
    }
    expect(abortedErr).toBeInstanceOf(Error);
    expect((abortedErr as Error).name).toBe('AbortError');
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(statSync(segPath).size).toBe(sizeBeforeAbort);

    // Without abort, completes cleanly and reports monotonic progress
    const progressDone: JournalProgress[] = [];
    const jDone = await Journal.openAsync(dir, {
      autoCompact: false,
      onProgress: (p) => progressDone.push(p),
    });
    expect(jDone.bindings.get(B1)!.lastX).toBe(40_000);
    expect(progressDone.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < progressDone.length; i++) {
      expect(progressDone[i]!.bytesDone).toBeGreaterThanOrEqual(progressDone[i - 1]!.bytesDone);
      expect(progressDone[i]!.bytesDone).toBeLessThanOrEqual(progressDone[i]!.bytesTotal);
    }
    expect(progressDone[progressDone.length - 1]!.bytesDone).toBe(progressDone[progressDone.length - 1]!.bytesTotal);
    jDone.close();
  });

  it('scale & benchmark: 1,000,000 records + 5,000 turns replays and compacts fast', async () => {
    const dir = join(tmp(), 'scale-1m');
    mkdirSync(dir, { recursive: true });

    const esid = `e_${'s'.repeat(26)}`;
    let segIdx = 1;
    let segBytes = 0;
    let totalRawBytes = 0;
    let totalRecords = 0;
    const SEG_LIMIT = 16 * 1024 * 1024;
    let fd = openSync(join(dir, `seg-${String(segIdx).padStart(6, '0')}.jsonl`), 'w', 0o600);
    let batch = '';

    const pushRec = (rec: unknown) => {
      batch += JSON.stringify(rec) + '\n';
      totalRecords += 1;
      if (batch.length >= 256 * 1024) {
        const buf = Buffer.from(batch);
        writeSync(fd, buf, 0, buf.length);
        segBytes += buf.length;
        totalRawBytes += buf.length;
        batch = '';
        if (segBytes >= SEG_LIMIT) {
          closeSync(fd);
          segIdx += 1;
          segBytes = 0;
          fd = openSync(join(dir, `seg-${String(segIdx).padStart(6, '0')}.jsonl`), 'w', 0o600);
        }
      }
    };

    pushRec({ k: 'jid', jid: 'j_scale_1m', at: 1 });
    pushRec(bind(B1, esid));

    // 5,000 turns (each: intent + res + turn.started + turn.completed = 20,000 records)
    // plus 979,995 ev + ack records (mix of ev + periodic ack) = 1,000,000 total records!
    // Leave last turn (5000) open & last 5 events unacked for correctness check.
    let x = 0;
    for (let t = 1; t <= 5000; t++) {
      const turnId = `turn_${t}`;
      const cid = `t:${turnId}`;
      pushRec({ k: 'intent', bid: B1, cid, n: t, turnId, inst: 'i_old' });
      pushRec({ k: 'res', bid: B1, cid, n: t, ok: true, value: { state: 'accepted' } });
      pushRec({ k: 'ev', bid: B1, esid, gen: 1, x: ++x, cls: 'A', e: ev({ t: 'turn.started', turnId, inputIds: [], replyRoute: null }) });
      // ~195 events per turn
      for (let k = 0; k < 194; k++) {
        pushRec({ k: 'ev', bid: B1, esid, gen: 1, x: ++x, cls: 'B', e: ev({ t: 'headline', text: `item-${t}-${k}` }) });
      }
      if (t < 5000) {
        pushRec({ k: 'ev', bid: B1, esid, gen: 1, x: ++x, cls: 'A', e: ev({ t: 'turn.completed', turnId, status: 'completed' }) });
        pushRec({ k: 'ack', bid: B1, x });
      }
    }
    // Pad remaining to exact 1,000,000 records with ack/rack/ev
    while (totalRecords < 999_998) {
      pushRec({ k: 'ev', bid: B1, esid, gen: 1, x: ++x, cls: 'B', e: ev({ t: 'headline', text: `tail-${x}` }) });
    }
    const ackedX = x - 5;
    pushRec({ k: 'ack', bid: B1, x: ackedX });
    pushRec({ k: 'rack', bid: B1, n: 4999 });

    if (batch.length > 0) {
      const buf = Buffer.from(batch);
      writeSync(fd, buf, 0, buf.length);
      totalRawBytes += buf.length;
    }
    closeSync(fd);

    const preStats = Journal.statSegments(dir);
    expect(totalRecords).toBe(1_000_000);
    expect(preStats.bytesTotal).toBe(totalRawBytes);

    let replayEndMs = 0;
    const t0 = performance.now();
    const j = await Journal.openAsync(dir, {
      onProgress: (p) => {
        if (p.stage === 'replaying') replayEndMs = performance.now();
      },
    });
    const tEnd = performance.now();

    const totalMs = tEnd - t0;
    const replayMs = replayEndMs - t0;
    const compactMs = tEnd - replayEndMs;
    const postBytes = dirBytes(dir);

    const mb = totalRawBytes / (1024 * 1024);
    const recordsPerSec = totalRecords / (totalMs / 1000);
    const mbPerSec = mb / (totalMs / 1000);
    const replayMbPerSec = mb / (replayMs / 1000);

    console.log(
      `[BENCH 1M records / 5k turns] raw=${mb.toFixed(2)} MiB (${preStats.segmentsTotal} segs), ` +
        `total=${totalMs.toFixed(1)} ms (replay=${replayMs.toFixed(1)} ms @ ${replayMbPerSec.toFixed(1)} MiB/s, compact=${compactMs.toFixed(1)} ms), ` +
        `overall=${Math.round(recordsPerSec).toLocaleString()} rec/s (${mbPerSec.toFixed(1)} MiB/s), postCompact=${postBytes} bytes`,
    );

    const b = j.bindings.get(B1)!;
    expect(b.lastX).toBe(x);
    expect(b.ackX).toBe(ackedX);
    expect(b.maxN).toBe(5000);
    expect(b.floorN).toBe(4999);
    expect(b.turns.size).toBe(1);
    expect(b.turns.get('turn_5000')?.state).toBe('running');
    expect(j.unackedCount(b)).toBe(5);
    expect(postBytes).toBeLessThan(16 * 1024);
    expect(segFiles(dir)).toHaveLength(2);
    expect(totalMs).toBeLessThan(20_000);

    j.close();
  }, 60_000);

  it('retains r:<card.requestId> in keyed when b.obs.card or obsCursors holds an open card across rack + compact + restart #OV-5', () => {
    const dir = join(tmp(), 'ov5-card-keyed');
    const j = Journal.open(dir);
    j.append(bind(B1, `e_${'c'.repeat(26)}`, 1, 'obs'));
    j.append({
      k: 'ev',
      bid: B1,
      esid: `e_${'c'.repeat(26)}`,
      gen: 1,
      x: 1,
      cls: 'A',
      e: ev({ t: 'headline', text: 'menu' }),
      obs: {
        nativeId: 'nat_card_1',
        fileKey: 'fk_card',
        turnStart: 1,
        n: 1,
        card: { requestId: 'req_card_1', fp: 'fp_1', turnId: 't_1' },
        questions: [{ requestId: 'req_async', fp: 'a'.repeat(64), state: 'pending' }],
      },
    });
    j.append({ k: 'key', bid: B1, cid: 'r:req_card_1', key: 'enter' });
    j.append({ k: 'res', bid: B1, cid: 'r:req_card_1', n: 1, ok: true, value: { state: 'applied' } });
    // Also a separate non-card keyed command at n=2 that SHOULD be pruned after rack
    j.append({ k: 'key', bid: B1, cid: 'i:turn_other', key: 'escape' });
    j.append({ k: 'res', bid: B1, cid: 'i:turn_other', n: 2, ok: true, value: { state: 'interrupting' } });
    j.append({ k: 'key', bid: B1, cid: 'r:req_async', key: 'enter' });
    j.append({ k: 'res', bid: B1, cid: 'r:req_async', n: 3, ok: false, error: { code: 'unknown', message: 'uncertain' } });

    j.append({ k: 'ack', bid: B1, x: 1 });
    j.append({ k: 'rack', bid: B1, n: 3 });
    j.compact();

    const bLive = j.bindings.get(B1)!;
    expect(bLive.floorN).toBe(3);
    expect(bLive.results.has('r:req_card_1')).toBe(false);
    expect(bLive.keyed.has('r:req_card_1')).toBe(true);
    expect(bLive.keyed.has('r:req_async')).toBe(true);
    expect(bLive.keyed.has('i:turn_other')).toBe(false);
    j.close();

    const reopened = Journal.open(dir);
    const bRe = reopened.bindings.get(B1)!;
    expect(bRe.floorN).toBe(3);
    expect(bRe.keyed.has('r:req_card_1')).toBe(true);
    expect(bRe.keyed.has('r:req_async')).toBe(true);
    expect(bRe.obs?.questions?.[0]?.requestId).toBe('req_async');
    expect(bRe.keyed.has('i:turn_other')).toBe(false);
    reopened.close();
  });

  it('does not thrash compaction on reopen or runtime ack/rack when an early open turn (n=1) pins snapshotFloorN', async () => {
    const dir = join(tmp(), 'pinned-open-turn-nothrash');
    const opts = {
      compactMinBytes: 4096,
      compactMinSegments: 1,
      compactGarbageRatio: 2,
      compactCooldownMs: 0,
    };
    const j = Journal.open(dir, opts);
    j.append(bind(B1));
    // Early open turn at n=1 -> pins snapshotFloorN = 0
    j.append({ k: 'intent', bid: B1, cid: 't:early_open', n: 1, turnId: 'turn_early_open', inst: 'i_1' });
    j.append({ k: 'res', bid: B1, cid: 't:early_open', n: 1, ok: true, value: { state: 'accepted' } });

    // Many completed & racked turns + large acked events so initial compaction IS worthwhile
    let x = 0;
    for (let n = 2; n <= 120; n++) {
      const turnId = `turn_${n}`;
      j.append({ k: 'intent', bid: B1, cid: `t:${turnId}`, n, turnId, inst: 'i_1' });
      j.append({ k: 'res', bid: B1, cid: `t:${turnId}`, n, ok: true, value: { state: 'accepted', detail: 'd'.repeat(120) } });
      for (let k = 0; k < 4; k++) {
        j.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: ++x, cls: 'B', e: ev({ t: 'headline', text: `ev-${n}-${k}-${'y'.repeat(120)}` }) });
      }
      j.append({ k: 'ev', bid: B1, esid: `e_${'c'.repeat(26)}`, gen: 1, x: ++x, cls: 'A', e: ev({ t: 'turn.completed', turnId, status: 'completed' }) });
    }
    j.append({ k: 'ack', bid: B1, x });
    j.append({ k: 'rack', bid: B1, n: 120 });

    // Initial compaction compacts away all acked events
    j.compact();
    expect(j.bindings.get(B1)!.floorN).toBe(0);
    expect(j.bindings.get(B1)!.results.size).toBe(120);
    const segsAfterFirst = segFiles(dir);
    expect(segsAfterFirst).toEqual(['seg-000002.jsonl', 'seg-000003.jsonl']);
    expect(j.shouldCompactRuntime()).toBe(false);
    j.close();

    // Reopen with same lowered thresholds: MUST NOT compact again (no seg-000004!)
    const reopened = Journal.open(dir, opts);
    expect(segFiles(dir)).toEqual(['seg-000002.jsonl', 'seg-000003.jsonl']);
    expect(reopened.shouldCompactRuntime()).toBe(false);

    // Calling maybeCompact() or ack/rack at runtime MUST NOT thrash either
    await reopened.maybeCompact();
    expect(segFiles(dir)).toEqual(['seg-000002.jsonl', 'seg-000003.jsonl']);
    reopened.append({ k: 'rack', bid: B1, n: 120 });
    await reopened.maybeCompact();
    expect(segFiles(dir)).toEqual(['seg-000002.jsonl', 'seg-000003.jsonl']);
    reopened.close();
  });

  it('decodes multi-byte UTF-8 characters split exactly across the 1 MiB chunk boundary in open() and openAsync(), and skips corrupted incomplete checkpoints', async () => {
    const dir = join(tmp(), 'utf8-1mib-boundary');
    mkdirSync(dir, { recursive: true });
    const seg1 = join(dir, 'seg-000001.jsonl');
    const esid = `e_${'c'.repeat(26)}`;

    const prefixBuf = Buffer.from(
      JSON.stringify({ k: 'jid', jid: 'j_utf8_split', at: 1 }) +
        '\n' +
        JSON.stringify(bind(B1, esid)) +
        '\n',
    );
    const padLine = Buffer.from(
      JSON.stringify({
        k: 'ev',
        bid: B1,
        esid,
        gen: 1,
        x: 1,
        cls: 'B',
        e: ev({ t: 'headline', text: 'a'.repeat(500) }),
      }) + '\n',
    );

    const chunks: Buffer[] = [prefixBuf];
    let totalBytes = prefixBuf.length;
    let x = 1;
    // Fill up close to 1 MiB (1024 * 1024 = 1048576)
    const CHUNK = 1024 * 1024;
    while (totalBytes + padLine.length + 120 < CHUNK) {
      const line = Buffer.from(
        JSON.stringify({
          k: 'ev',
          bid: B1,
          esid,
          gen: 1,
          x: ++x,
          cls: 'B',
          e: ev({ t: 'headline', text: 'a'.repeat(500) }),
        }) + '\n',
      );
      chunks.push(line);
      totalBytes += line.length;
    }

    // Craft a line whose 4-byte UTF-8 emoji '🚀' straddles byte 1048576 (2 bytes in chunk 1, 2 bytes in chunk 2)
    const splitPrefix = JSON.stringify({
      k: 'ev',
      bid: B1,
      esid,
      gen: 1,
      x: ++x,
      cls: 'B',
      e: ev({ t: 'headline', text: 'PLACEHOLDER' }),
    });
    const beforePlaceholder = Buffer.byteLength(splitPrefix.slice(0, splitPrefix.indexOf('PLACEHOLDER')));
    const neededFill = CHUNK - totalBytes - beforePlaceholder - 2; // put 2 bytes of 🚀 before 1 MiB boundary
    expect(neededFill).toBeGreaterThan(0);
    const splitText = `${'z'.repeat(neededFill)}🚀-after`;
    const splitLine = Buffer.from(
      JSON.stringify({
        k: 'ev',
        bid: B1,
        esid,
        gen: 1,
        x,
        cls: 'B',
        e: ev({ t: 'headline', text: splitText }),
      }) + '\n',
    );
    const emojiOffsetInFile = totalBytes + beforePlaceholder + neededFill;
    expect(emojiOffsetInFile).toBe(CHUNK - 2);
    chunks.push(splitLine);

    writeFileSync(seg1, Buffer.concat(chunks));

    // Also place an externally corrupted incomplete checkpoint segment seg-000002 (has checkpoint.begin, no checkpoint.end)
    writeFileSync(
      join(dir, 'seg-000002.jsonl'),
      JSON.stringify({ k: 'checkpoint.begin', v: 1, seg: 2 }) +
        '\n' +
        JSON.stringify({
          k: 'bind.snap',
          bid: bid('z'),
          esid: `e_${'z'.repeat(26)}`,
          gen: 99,
          he: 99,
          harness: 'fake',
          open: { harness: 'fake', run },
          lastX: 999,
          ackX: 999,
          rackN: 999,
          floorN: 999,
          maxN: 999,
        }) +
        '\n',
    );

    // Test openAsync()
    const jAsync = await Journal.openAsync(dir, { autoCompact: false });
    expect(jAsync.bindings.has(bid('z'))).toBe(false);
    const evAsync = jAsync.bindings.get(B1)!.events.find((e) => e.x === x)!;
    expect((evAsync.e.body as { text: string }).text).toBe(splitText);
    await jAsync.closeAsync();

    // Test synchronous open()
    const jSync = Journal.open(dir);
    expect(jSync.bindings.has(bid('z'))).toBe(false);
    const evSync = jSync.bindings.get(B1)!.events.find((e) => e.x === x)!;
    expect((evSync.e.body as { text: string }).text).toBe(splitText);
    jSync.close();
  });

  it('preserves PaneRecord.hand and PaneRecord.ended across compaction and prunes completed closes of ended/hand-superseded tabs #RS-10', async () => {
    const dir = join(tmp(), 'compact-pane-hand');
    const j = Journal.open(dir);
    const esid1 = `e_${'1'.repeat(26)}`;
    const esid2 = `e_${'2'.repeat(26)}`;

    // 1. Launch tab w1:p1, idle-close it, emit closed event (marks pane.ended = true).
    j.append({ k: 'tab', bid: B1, cid: 'c_tab1', kind: 'claude-code' });
    j.append({ k: 'tab.done', bid: B1, cid: 'c_tab1', server: 'default', tab: 'w1:t1', pane: 'w1:p1' });
    j.append({ k: 'launch', bid: B1, cid: 'c_tab1', server: 'default', pane: 'w1:p1', pid: 1111, start: 100, uuid: 'nat-1', launchId: 'l1' });
    j.append({ k: 'bind', bid: B1, esid: esid1, gen: 1, he: 1, harness: 'claude', open: { harness: 'claude', run, pane: { start: 'turn' } }, nativeId: 'nat-1' });
    j.append({ k: 'close', bid: B1, cid: 'idle:c_tab1:1', tab: 'c_tab1', why: 'idle', pid: 1111, start: 100 });
    j.append({ k: 'close.done', bid: B1, cid: 'idle:c_tab1:1', result: 'gone' });
    j.append({
      k: 'ev',
      bid: B1,
      esid: esid1,
      gen: 1,
      x: 1,
      cls: 'A',
      e: ev({ t: 'notice', code: 'other', message: 'closed herdr w1:p1 (asked by idle)' }),
      closed: { reason: 'closed herdr w1:p1 (asked by idle)' },
    });
    j.append({ k: 'ack', bid: B1, x: 1 });
    expect(j.panes.get(B1)?.ended).toBe(true);
    expect(j.bindings.get(B1)?.ended).toBe(true);

    // 2. Follow a hand-opened terminal w2:p9 under a fresh esid2.
    j.append({
      k: 'bind',
      bid: B1,
      esid: esid2,
      gen: 2,
      he: 1,
      harness: 'claude',
      open: { harness: 'claude', run, pane: { start: 'turn' } },
      nativeId: 'nat-1',
      hand: { server: 'default', pane: 'w2:p9', terminal: 'term-9', pid: 9999, start: 200 },
    });
    expect(j.bindings.get(B1)?.ended).toBeUndefined();
    expect(j.panes.get(B1)?.hand).toEqual({ server: 'default', pane: 'w2:p9', terminal: 'term-9', pid: 9999, start: 200 });
    expect(j.panes.get(B1)?.ended).toBe(true);

    // 3. Compact and reopen: hand & ended survive, old completed idle close is pruned!
    j.compact();
    expect(j.closes.has('idle:c_tab1:1')).toBe(false);
    j.close();

    const reopened = await Journal.openAsync(dir, { autoCompact: false });
    expect(reopened.panes.get(B1)?.hand).toEqual({ server: 'default', pane: 'w2:p9', terminal: 'term-9', pid: 9999, start: 200 });
    expect(reopened.panes.get(B1)?.ended).toBe(true);
    expect(reopened.closes.has('idle:c_tab1:1')).toBe(false);
    expect(reopened.bindings.get(B1)?.esid).toBe(esid2);

    // 4. Hand terminal exits: ev.closed clears hand while preserving ended.
    reopened.append({
      k: 'ev',
      bid: B1,
      esid: esid2,
      gen: 2,
      x: 2,
      cls: 'A',
      e: ev({ t: 'notice', code: 'other', message: 'the agent in herdr w2:p9 exited' }),
      closed: { reason: 'the agent in herdr w2:p9 exited' },
    });
    expect(reopened.panes.get(B1)?.hand).toBeUndefined();
    expect(reopened.panes.get(B1)?.ended).toBe(true);
    expect(reopened.bindings.get(B1)?.ended).toBe(true);
    await reopened.closeAsync();
  });
});
