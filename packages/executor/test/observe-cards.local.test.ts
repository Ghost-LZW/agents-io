import { appendFileSync, cpSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid, type ExecEv, type HarnessEvent } from '@agents-io/protocol';
import { type RunningExecutor, type RunOptions } from '../src/executor.js';
import type { HerdrExec } from '../src/observe/herdr.js';
import { FakeHost, startExecutor, HOST_ID, bid, quietLog, run, setup, tmp } from './helpers.js';
import { claudeDir, psText } from './observe/helpers.js';
import { HEAD, MENU_OPTIONS, menuScreen, RULE, workingScreen, type MenuName } from './observe/menus.js';
import { fakeHerdr, writeTurn } from './pane/helpers.js';

/*
 * An adopted terminal agent in a herdr pane: its menus as cards and Stop (docs/design/observe-only §6,
 * §5.7, increment 5; INVARIANTS OV-5, PL-9, HX-5), through `aio-exec run` in this process against a
 * stand-in host: a `claude` someone started by hand in herdr pane w1:p1 (a fake process list,
 * registry file and transcript; an in-process herdr whose screen and keys the test scripts). The
 * session declares `answers: "screen"`, `interrupt: "keys"`; herdr's `blocked` with a menu on the
 * screen opens a card; `respond` presses the menu's own keys; a menu that changed is refused
 * `stale_request` and gets a fresh card; Stop presses Escape; a restart never presses a key twice.
 */

const T = 1_796_000_000;
const SESSION = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
const PID = 4001;
const B = bid('o');
const PANE = 'w1:p1';

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** The pane's screen as the test scripts it: a menu with its cursor, a working turn, or (neither) the idle box. */
interface Scripted {
  menu?: MenuName;
  cursor: number;
  working: boolean;
  /** A screen no card reads (an unrecognised prompt), shown when set and no menu is. */
  raw?: string;
  chosen: Array<number | 'escape'>;
}

async function machine(o: { hostFeatures?: string[] } = {}) {
  const host = new FakeHost();
  if (o.hostFeatures) host.features = o.hostFeatures;
  cleanup.push(() => host.close());
  const url = await host.ready();
  const base = tmp('aio-obs-cards-');
  const c = claudeDir(base);
  const s = setup(url, { observe: { claudeConfigDirs: [c.dir], harnesses: ['claude-code'], herdrPath: join(base, 'no-herdr') } });
  const ps = () =>
    psText([
      { pid: 50, ppid: 1, startSec: T - 1000, command: 'herdr server' },
      { pid: 101, ppid: 50, startSec: T - 60, command: '-zsh' },
      { pid: PID, ppid: 101, startSec: T, command: 'claude' },
    ]);
  c.registry(PID, { sessionId: SESSION, cwd: s.work, procStartSec: T, status: 'idle' });
  const path = writeTurn(c.dir, s.work, SESSION, 'an earlier question', 'an earlier answer', { n: 1 });
  const f = fakeHerdr({ shellPid: 101, terminals: { 'term-1': PANE } });
  const sc: Scripted = { cursor: 1, working: false, chosen: [] };
  f.state.screen = (p) => (p !== PANE ? undefined : sc.menu ? menuScreen(sc.menu, sc.cursor) : sc.raw ?? (sc.working ? workingScreen() : undefined));
  f.state.onKey = (_p, k) => {
    if (sc.menu && k === 'down') sc.cursor = Math.min(MENU_OPTIONS[sc.menu].length, sc.cursor + 1);
    else if (sc.menu && k === 'up') sc.cursor = Math.max(1, sc.cursor - 1);
    else if (sc.menu && k === 'enter') (sc.chosen.push(sc.cursor), (sc.menu = undefined), (sc.working = true), f.state.blocked.delete(PANE));
    else if (k === 'escape') (sc.chosen.push('escape'), (sc.menu = undefined), (sc.working = false), f.state.blocked.delete(PANE));
  };
  const herdrExec: HerdrExec = async (p, a, t) => {
    const r = await f.exec(p, a, t);
    return r.ok ? r.stdout : undefined;
  };
  const opts = (stateDir: string): RunOptions => ({
    stateDir,
    configPath: s.configPath,
    log: quietLog([]),
    timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 },
    observe: {
      ps,
      scanMs: 100,
      herdrExec,
      alive: () => true,
      pace: { runningMs: 20, idleMs: 40, scanMs: 100 },
      inputPace: { delayMs: [10, 10, 10], receiptMs: 3000, secondMs: 300, readyEveryMs: 20, readyRepeatMs: 100, resumeMs: 400 },
      cardsPace: { readEveryMs: 30, stableMs: 60, quietMs: 300 },
    },
    pane: { exec: f.exec },
  });
  let current: RunningExecutor = await startExecutor(opts(s.stateDir));
  cleanup.push(() => current.stop());
  await host.hello();
  host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  let k = 1;
  return {
    host,
    herdr: f.state,
    sc,
    exec: () => current,
    /** A turn typed in the terminal: its prompt line now (the turn is open), its answer and end later. */
    open(prompt: string): number {
      k += 1;
      const ts = new Date().toISOString();
      appendFileSync(path, JSON.stringify({ type: 'user', message: { role: 'user', content: prompt }, uuid: `u-${k}`, promptId: `p-${SESSION.slice(0, 8)}-${k}`, timestamp: ts, sessionId: SESSION, cwd: s.work, isSidechain: false, entrypoint: 'cli' }) + '\n');
      return k;
    },
    end(n: number, answer: string): void {
      const ts = new Date().toISOString();
      appendFileSync(
        path,
        [
          { type: 'assistant', message: { id: `msg_${n}`, role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }, uuid: `a-${n}`, timestamp: ts, sessionId: SESSION, isSidechain: false },
          { type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: `s-${n}`, timestamp: ts, sessionId: SESSION, isSidechain: false },
        ]
          .map((l) => JSON.stringify(l))
          .join('\n') + '\n',
      );
    },
    /** A menu shows and herdr says the agent is blocked on it. */
    menu(name: MenuName): void {
      sc.menu = name;
      sc.cursor = 1;
      sc.working = false;
      f.state.blocked.add(PANE);
    },
    /** A crash: the state on disk goes to a new executor (`edit` changes its journal first); this one stops without a word. */
    async crash(edit?: (journalFile: string) => void): Promise<RunningExecutor> {
      const copy = join(tmp('aio-obs-cards-crash-'), 'state');
      cpSync(s.stateDir, copy, { recursive: true });
      await current.stop();
      if (edit) edit(lastSegment(copy));
      current = await startExecutor(opts(copy));
      return current;
    },
  };
}

/** The newest journal segment under a state directory. */
function lastSegment(dir: string): string {
  const all: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/^seg-\d+\.jsonl$/.test(n)) all.push(p);
    }
  };
  walk(dir);
  return all.sort().at(-1)!;
}

const open = { cid: execCid.open(B, 1, 1), n: 1, op: 'open' as const, bid: B, gen: 1, he: 1, harness: 'observe-claude', resume: SESSION, run };
const respond = (n: number, requestId: string, decision: Record<string, unknown>) => ({ cid: execCid.respond(requestId), n, op: 'respond' as const, bid: B, gen: 1, he: 1, requestId, decision });
const interrupt = (n: number, turnId: string) => ({ cid: execCid.interrupt(turnId), n, op: 'interrupt' as const, bid: B, gen: 1, he: 1, turnId });
type Opened = Extract<HarnessEvent['body'], { t: 'request.opened' }>;
const cards = (evs: ExecEv[]) => evs.map((e) => e.e.body).filter((b): b is Opened => b.t === 'request.opened' && (b as Opened).requestId.startsWith('m:')) as Opened[];

describe('an adopted terminal agent in a herdr pane: menus as cards and Stop (observe-only increment 5) #OV-5', () => {
  it('declares answers screen and interrupt keys; a Bash menu becomes a card (the choiceless request first resolved); allow_once is pressed and the turn goes on to its end #PL-9', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const bound = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    expect(bound.e.body).toMatchObject({ observe: { input: 'pane', answers: 'screen', interrupt: 'keys' } });

    const n = m.open('list the sources');
    const started = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'turn.started' && e.e.body.turnId.endsWith(`-${n}`)));
    const turnId = (started.e.body as { turnId: string }).turnId;
    m.menu('bash');
    const card = await m.host.waitFor(() => cards(m.host.evs(B))[0]);
    // Its "don't ask again" (a rule Claude Code keeps beyond the session) is named, never offered.
    expect(card).toMatchObject({ kind: 'tool_approval', allowedDecisions: ['allow_once', 'deny'], allowAlways: false, inputPreview: expect.stringContaining('ls -la src') });
    expect(card.inputPreview).not.toContain('Only in its terminal');
    expect((card as { heldOptions?: unknown }).heldOptions).toEqual([{ label: expect.stringContaining("don't ask again"), why: 'kept_beyond_session' }]);
    const ev = m.host.evs(B).find((e) => e.e.body.t === 'request.opened' && (e.e.body as Opened).requestId === card.requestId)!;
    expect(ev.e.turnId).toBe(turnId);
    // A choiceless request herdr's blocked opened first is resolved before the card.
    const bodies = m.host.evs(B).map((e) => e.e.body as { t: string; requestId?: string });
    const choiceless = bodies.filter((b) => b.t === 'request.opened' && b.requestId?.startsWith('b:')).map((b) => b.requestId);
    for (const id of choiceless) expect(bodies.findIndex((b) => b.t === 'request.resolved' && b.requestId === id)).toBeLessThan(bodies.findIndex((b) => b.t === 'request.opened' && b.requestId === card.requestId));

    expect(await m.host.cmd(respond(2, card.requestId, { kind: 'allow_once' }))).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(m.herdr.keys).toEqual([{ pane: PANE, keys: ['enter'] }]);
    expect(m.sc.chosen).toEqual([1]);
    expect(m.exec().runtimes.get(HOST_ID)!.journal.bindings.get(B)!.keyed.has(execCid.respond(card.requestId))).toBe(true);
    // The tool ran; the turn goes on to its answer and its end.
    m.end(n, 'Here are the sources.');
    const done = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'turn.completed' && e.e.body.turnId === turnId));
    expect(done.e.body).toMatchObject({ status: 'completed' });
    expect(m.host.evs(B).some((e) => e.e.body.t === 'text.snapshot' && (e.e.body as { text: string }).text === 'Here are the sources.')).toBe(true);
    // One card for that menu, nothing pressed but its Enter.
    await new Promise((r) => setTimeout(r, 300));
    expect(cards(m.host.evs(B))).toHaveLength(1);
    expect(m.herdr.keys).toHaveLength(1);
  }, 30_000);

  it('a stale card is refused (the menu changed: nothing pressed) and a fresh card opens; deny is Escape; an edit allowed for the session; a question answered by option; Stop presses Escape for the open turn only', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    const n = m.open('clean up');
    const started = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'turn.started' && e.e.body.turnId.endsWith(`-${n}`)));
    const turnId = (started.e.body as { turnId: string }).turnId;

    m.menu('bash');
    const first = await m.host.waitFor(() => cards(m.host.evs(B))[0]);
    // The screen changed between the card and the answer.
    m.sc.menu = 'bash-rm';
    expect(await m.host.cmd(respond(2, first.requestId, { kind: 'allow_once' }))).toMatchObject({ ok: false, error: { code: 'stale_request', message: expect.stringContaining('the menu changed; nothing was pressed') } });
    expect(m.herdr.keys).toEqual([]);
    const fresh = await m.host.waitFor(() => cards(m.host.evs(B))[1]);
    expect(fresh.requestId).not.toBe(first.requestId);
    expect(fresh.inputPreview).toContain('rm -rf build');
    expect(m.host.evs(B).some((e) => e.e.body.t === 'request.resolved' && (e.e.body as { requestId: string }).requestId === first.requestId)).toBe(true);
    // Denied: Escape, Claude Code's No.
    expect(await m.host.cmd(respond(3, fresh.requestId, { kind: 'deny' }))).toMatchObject({ ok: true });
    expect(m.herdr.keys.map((x) => x.keys)).toEqual([['escape']]);

    await new Promise((r) => setTimeout(r, 350));
    m.menu('edit');
    const edit = await m.host.waitFor(() => cards(m.host.evs(B))[2]);
    expect(edit).toMatchObject({ kind: 'file_change', allowedDecisions: ['allow_once', 'allow_session', 'deny'] });
    expect(await m.host.cmd(respond(4, edit.requestId, { kind: 'allow_session' }))).toMatchObject({ ok: true });
    expect(m.herdr.keys.slice(1).map((x) => x.keys)).toEqual([['down'], ['enter']]);
    expect(m.sc.chosen).toEqual(['escape', 2]);

    await new Promise((r) => setTimeout(r, 350));
    m.menu('question');
    const q = await m.host.waitFor(() => cards(m.host.evs(B))[3]);
    expect(q).toMatchObject({ kind: 'question', allowedDecisions: ['answer', 'deny'] });
    // Its free-text choice is left to the terminal.
    expect(q.questions![0]!.options!.map((o) => o.label)).toEqual(['Red', 'Blue', 'Chat about this']);
    expect(await m.host.cmd(respond(5, q.requestId, { kind: 'answer', answers: { menu: 'Blue' } }))).toMatchObject({ ok: true });
    expect(m.sc.chosen).toEqual(['escape', 2, 2]);

    // Stop: not for another turn; for the open one, Escape once while it works.
    m.sc.working = true;
    const before = m.herdr.keys.length;
    expect(await m.host.cmd(interrupt(6, 'o:not-this-one'))).toMatchObject({ ok: true });
    expect(m.herdr.keys).toHaveLength(before);
    expect(await m.host.cmd(interrupt(7, turnId))).toMatchObject({ ok: true, value: { state: 'interrupting' } });
    expect(m.herdr.keys.slice(before)).toEqual([{ pane: PANE, keys: ['escape'] }]);
    expect(m.exec().runtimes.get(HOST_ID)!.journal.bindings.get(B)!.keyed.has(execCid.interrupt(turnId))).toBe(true);
    // Only the allowlisted keys, one per call.
    expect(m.herdr.keys.every((x) => x.keys.length === 1 && ['enter', 'escape', 'up', 'down'].includes(x.keys[0]!))).toBe(true);
  }, 30_000);

  it('a card that closes while herdr still says blocked (a screen no card reads) gives the choiceless request back under a new id, in words; once the screen asks nothing it closes over the link; a host that does not list respond gets no card and no key', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    m.open('look around');
    m.menu('bash');
    const card = await m.host.waitFor(() => cards(m.host.evs(B))[0]);
    const choicelessBefore = m.host.evs(B).filter((e) => e.e.body.t === 'request.opened' && (e.e.body as Opened).requestId.startsWith('b:')).map((e) => (e.e.body as Opened).requestId);
    // The menu went away for a prompt no card reads while herdr still says blocked: the card closes, and the waiting is shown again.
    m.sc.menu = undefined;
    m.sc.raw = [...HEAD, RULE, ' Pick a colour theme for this session?', '   light      dark', '', ' Enter to confirm'].join('\n');
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'request.resolved' && (e.e.body as { requestId: string }).requestId === card.requestId));
    const again = await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'request.opened' && (e.e.body as Opened).requestId.startsWith('b:') && !choicelessBefore.includes((e.e.body as Opened).requestId)));
    const againBody = again.e.body as Opened & { questions: Array<{ text: string }> };
    expect(againBody.allowedDecisions).toEqual([]);
    // The question in words and where to answer it, not the screen's lines.
    expect(againBody.questions[0]!.text).toMatch(/^Pick a colour theme for this session\?\n\nAnswer it in its terminal \(herdr [^)]*w1:p1[^)]*\)\.$/);
    expect(m.herdr.keys).toEqual([]);
    // Answered in the terminal: the agent works again while herdr's last word still says blocked. The screen asks
    // nothing, so the request closes, and the host following the session over the executor link sees it closed.
    m.sc.raw = undefined;
    m.sc.working = true;
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'request.resolved' && (e.e.body as { requestId: string }).requestId === againBody.requestId));
    expect(m.herdr.keys).toEqual([]);

    // An older host (its welcome lists no `respond`): read only as to menus, the choiceless request stays.
    const old = await machine({ hostFeatures: [] });
    expect(await old.host.cmd(open)).toMatchObject({ ok: true });
    const bound = await old.host.waitFor(() => old.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    expect(bound.e.body).toMatchObject({ observe: { input: 'pane', answers: 'none', interrupt: 'none' } });
    const n = old.open('look around');
    const started = await old.host.waitFor(() => old.host.evs(B).find((e) => e.e.body.t === 'turn.started' && e.e.body.turnId.endsWith(`-${n}`)));
    old.menu('bash');
    await old.host.waitFor(() => old.host.evs(B).find((e) => e.e.body.t === 'request.opened' && (e.e.body as Opened).requestId.startsWith('b:')));
    await new Promise((r) => setTimeout(r, 400));
    expect(cards(old.host.evs(B))).toEqual([]);
    old.sc.working = true;
    expect(await old.host.cmd(interrupt(2, (started.e.body as { turnId: string }).turnId))).toMatchObject({ ok: true });
    expect(old.herdr.keys).toEqual([]);
  }, 30_000);

  it('a restart keeps the open card (the same menu: no second card), answers it once, and never presses a key twice: a resent answer is its journaled result, one journaled without a result is refused unknown #HX-5', async () => {
    const m = await machine();
    expect(await m.host.cmd(open)).toMatchObject({ ok: true });
    await m.host.waitFor(() => m.host.evs(B).find((e) => e.e.body.t === 'session.bound'));
    m.open('run the tests');
    m.menu('yes-no');
    const card = await m.host.waitFor(() => cards(m.host.evs(B))[0]);
    const seen = Math.max(...m.host.evs(B).map((e) => e.x));
    // The executor dies with the card open; a key of another answer was journaled and never answered.
    await m.crash((file) => appendFileSync(file, JSON.stringify({ k: 'key', bid: B, cid: execCid.respond('m:gone:00000000:aaaaaa'), key: 'enter' }) + '\n'));
    await m.host.hello(2);
    m.host.send({ t: 'resume', acks: { [B]: seen }, racks: {}, bindings: { [B]: 'keep' }, jidKnown: true, syncN: 2 });
    const link2 = () => m.host.link.frames.filter((f) => f.t === 'ev' && f.bid === B) as ExecEv[];
    await new Promise((r) => setTimeout(r, 800));
    expect(cards(link2())).toEqual([]);
    expect(link2().some((e) => e.e.body.t === 'request.resolved' && (e.e.body as { requestId: string }).requestId === card.requestId)).toBe(false);

    expect(await m.host.cmd(respond(2, card.requestId, { kind: 'allow_once' }))).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(m.herdr.keys).toEqual([{ pane: PANE, keys: ['enter'] }]);
    // The same command again (a resend): its journaled answer, nothing pressed.
    expect(await m.host.cmd(respond(2, card.requestId, { kind: 'allow_once' }))).toMatchObject({ ok: true, replayed: true });
    // An answer whose key was journaled before the restart: never pressed again.
    expect(await m.host.cmd(respond(3, 'm:gone:00000000:aaaaaa', { kind: 'allow_once' }))).toMatchObject({ ok: false, error: { code: 'unknown' } });
    await m.host.waitFor(() => link2().find((e) => e.e.body.t === 'notice' && /not pressed again/.test((e.e.body as { message: string }).message)));
    expect(m.herdr.keys).toHaveLength(1);
  }, 30_000);
});
