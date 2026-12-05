import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXEC_PAST_LIMITS, type HarnessAdapter, type NativePast } from '@agents-io/protocol';
import { loadConfig, type ExecutorConfig, type Instance } from '../src/config.js';
import { pastList, type PastListValue } from '../src/past.js';
import { answerQuery } from '../src/query.js';

/*
 * Feature `past` (docs/design/session-placement §4.5 step 2; INVARIANTS PL-10, OV-8): the host's
 * `past.list`, this machine's own earlier harness sessions, from a fake Claude config dir and a fake
 * Codex home in temporary directories (the instances' `configDir` / `home`, so this machine's own
 * are never read). Every instance merged in one order, paged by one cursor, the native ids this
 * host's bindings hold left out, the home shortened to `~`, titles cut to a line.
 */

const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const tmp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), name)));
const noLog = () => {};

function claudeDir() {
  const dir = tmp('aio-exec-past-claude-');
  const put = (cwd: string, id: string, title: string, atSec: number) => {
    const folder = join(dir, 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(folder, { recursive: true });
    const p = join(folder, `${id}.jsonl`);
    writeFileSync(p, line({ type: 'user', cwd, timestamp: new Date(atSec * 1000 - 60_000).toISOString(), message: { role: 'user', content: title } }) + line({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }));
    utimesSync(p, atSec, atSec);
  };
  return { dir, put };
}

function codexHome() {
  const home = tmp('aio-exec-past-codex-');
  const names: string[] = [];
  const put = (id: string, cwd: string, name: string, atSec: number) => {
    const day = join(home, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    const p = join(day, `rollout-2026-12-01T10-00-00-${id}.jsonl`);
    writeFileSync(p, line({ type: 'session_meta', payload: { id, cwd, timestamp: '2026-12-01T10:00:00.000Z', originator: 'codex_cli_rs', source: 'cli' } }));
    names.push(line({ id, thread_name: name }));
    writeFileSync(join(home, 'session_index.jsonl'), names.join(''));
    utimesSync(p, atSec, atSec);
  };
  return { home, put };
}

/** An executor config with a Claude Code and a Codex instance on the fixtures (never started: their executables do not exist). */
async function config(cl: string, cx: string): Promise<ExecutorConfig> {
  const base = tmp('aio-exec-past-');
  const configPath = join(base, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      harnesses: {
        claude: { use: 'claude-code', configDir: cl, executable: join(base, 'no-claude') },
        codex: { use: 'codex', home: cx, executable: join(base, 'no-codex') },
      },
      cwdRoots: [base],
      defaultCwd: base,
      observe: { enabled: false },
    }),
  );
  return loadConfig(configPath);
}

const list = async (cfg: ExecutorConfig, args: Record<string, unknown>, bound: Set<string> = new Set()): Promise<PastListValue> => {
  const r = await pastList(args, cfg, bound, noLog);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
};
const ids = (v: PastListValue) => v.sessions.map((s) => `${s.kind}:${s.nativeId}`);

describe('past.list (executor feature past)', () => {
  it('lists every instance\'s own sessions in one order with titles, the home shortened to ~; the native ids this host\'s bindings hold are left out; a directory filter (~ as this machine\'s home) and a kind filter #PL-10 #OV-8', async () => {
    const cl = claudeDir();
    const cx = codexHome();
    const app = join(homedir(), 'src', 'app');
    cl.put(app, 'c1', 'Fix the README', 1_000);
    cl.put(app, 'c2', 'Refactor the parser', 3_000);
    cl.put('/w/other', 'c3', 'Elsewhere', 5_000);
    cx.put('00000001-0000-4000-8000-000000000000', app, 'Add retries', 2_000);
    cx.put('00000002-0000-4000-8000-000000000000', app, 'Bound one', 4_000);
    const cfg = await config(cl.dir, cx.home);
    const all = await list(cfg, { limit: 100 }, new Set(['00000002-0000-4000-8000-000000000000']));
    expect(ids(all)).toEqual(['claude-code:c3', 'claude-code:c2', 'codex:00000001-0000-4000-8000-000000000000', 'claude-code:c1']);
    expect(all.next).toBeUndefined();
    expect(all.sessions[1]).toEqual({ nativeId: 'c2', kind: 'claude-code', cwd: '~/src/app', title: 'Refactor the parser', titleSource: 'first_message', createdAt: 3_000_000 - 60_000, lastAt: 3_000_000, bytes: expect.any(Number) });
    expect(all.sessions[2]).toMatchObject({ kind: 'codex', cwd: '~/src/app', title: 'Add retries', titleSource: 'native' });
    expect(JSON.stringify(all)).not.toContain(homedir());
    // The directory as the host sends it, `~` this machine's home.
    expect(ids(await list(cfg, { cwd: '~/src/app', limit: 100 }))).toEqual(['codex:00000002-0000-4000-8000-000000000000', 'claude-code:c2', 'codex:00000001-0000-4000-8000-000000000000', 'claude-code:c1']);
    expect(ids(await list(cfg, { cwd: '~/src/app', kind: 'codex', limit: 100 }))).toEqual(['codex:00000002-0000-4000-8000-000000000000', 'codex:00000001-0000-4000-8000-000000000000']);
  });

  it('pages by one cursor across the instances: page after page equals one big page, also with bound ones left out and a cursor at a time both kinds share #PL-10', async () => {
    const cl = claudeDir();
    const cx = codexHome();
    for (let n = 1; n <= 7; n++) cl.put('/w/p', `c${n}`, `claude ${n}`, 1_000 + (n % 3) * 10);
    for (let n = 1; n <= 6; n++) cx.put(`0000000${n}-0000-4000-8000-000000000000`, '/w/p', `codex ${n}`, 1_000 + (n % 4) * 10);
    const cfg = await config(cl.dir, cx.home);
    const bound = new Set(['c4', '00000003-0000-4000-8000-000000000000']);
    const whole = await list(cfg, { limit: 100 }, bound);
    const big = ids(whole);
    expect(big).toHaveLength(11);
    for (const limit of [1, 2, 3, 5]) {
      const paged: string[] = [];
      let before: unknown;
      for (let i = 0; i < 50; i++) {
        const page = await list(cfg, { limit, ...(before ? { before } : {}) }, bound);
        expect(page.sessions.length).toBeLessThanOrEqual(limit);
        paged.push(...ids(page));
        if (!page.next) break;
        before = page.next;
      }
      expect(paged, `limit ${limit}`).toEqual(big);
    }
    // The host's cursor at a hosted entry's time (`""`): every native one of that time comes later.
    const at = await list(cfg, { limit: 100, before: { lastAt: 1_010_000, id: '' } }, bound);
    expect(ids(at)).toEqual(ids({ sessions: whole.sessions.filter((s) => s.lastAt <= 1_010_000) }));
    expect(ids(at).length).toBeGreaterThan(0);
  });

  it('a title is cut to a line; a harness whose files cannot be read is failed (home as ~), the rest listed; refusals: limit, before, a relative directory; answered as the query past.list, unsupported without the feature #PL-10', async () => {
    const long: NativePast = { nativeId: 'n1', kind: 'claude-code', cwd: join(homedir(), 'x'), title: 't'.repeat(1000), titleSource: 'native', lastAt: 2 };
    const inst = (name: string, past: HarnessAdapter['pastSessions']): Instance => ({ name, kind: 'claude-code', module: {} as never, env: {}, profiles: {}, options: {}, run: {}, adapter: () => ({ pastSessions: past }) as unknown as HarnessAdapter });
    const cfg = {
      instances: new Map([
        ['ok', inst('ok', async () => ({ sessions: [long] }))],
        ['broken', inst('broken', async () => Promise.reject(new Error(`EACCES: permission denied, open '${homedir()}/.claude/projects'`)))],
      ]),
    } as unknown as ExecutorConfig;
    const v = await list(cfg, { limit: 10 });
    expect(v.sessions).toEqual([{ ...long, cwd: '~/x', title: `${'t'.repeat(EXEC_PAST_LIMITS.titleChars - 1)}…` }]);
    expect(v.failed).toEqual([{ harness: 'broken', message: "EACCES: permission denied, open '~/.claude/projects'" }]);
    const refused = async (args: Record<string, unknown>) => {
      const r = await pastList(args, cfg, new Set(), noLog);
      return r.ok ? undefined : r.error;
    };
    expect(await refused({})).toMatchObject({ code: 'invalid_args', detail: { field: 'limit' } });
    expect(await refused({ limit: 101 })).toMatchObject({ code: 'invalid_args' });
    expect(await refused({ limit: 1, before: { lastAt: 'x' } })).toMatchObject({ code: 'invalid_args', detail: { field: 'before' } });
    expect(await refused({ limit: 1, cwd: 'src/app' })).toMatchObject({ code: 'cwd_refused', detail: { reason: 'not_absolute' } });
    const past = (args: Record<string, unknown>) => pastList(args, cfg, new Set(), noLog);
    expect(await answerQuery({ t: 'q', qid: 'q_1', op: 'past.list', args: { limit: 10 } }, cfg, undefined, undefined, past)).toMatchObject({ t: 'qr', qid: 'q_1', ok: true, value: { sessions: [{ nativeId: 'n1' }] } });
    expect(await answerQuery({ t: 'q', qid: 'q_2', op: 'past.list', args: {} }, cfg, undefined, undefined, past)).toMatchObject({ t: 'qr', qid: 'q_2', ok: false, error: { code: 'invalid_args' } });
    expect(await answerQuery({ t: 'q', qid: 'q_3', op: 'past.list', args: { limit: 10 } }, cfg)).toMatchObject({ ok: false, error: { code: 'unsupported' } });
  });

  it('every field and the whole answer stay within EXEC_PAST_LIMITS: a cwd too long left out, a native id too long not listed, a message cut, and a page of long directories ends early with a cursor that still pages them all #PL-10', async () => {
    // Three bytes a character: 100 such directories would be over 1 MiB.
    const deep = `/w/${'目'.repeat(EXEC_PAST_LIMITS.cwdChars - 10)}`;
    const many: NativePast[] = [];
    for (let n = 0; n < 100; n++) many.push({ nativeId: `n${String(n).padStart(3, '0')}`, kind: 'claude-code', cwd: deep, title: 'x', lastAt: 10_000 - n });
    const odd: NativePast[] = [
      { nativeId: 'i'.repeat(EXEC_PAST_LIMITS.idChars + 1), kind: 'claude-code', lastAt: 20_000 },
      { nativeId: 'toolong', kind: 'claude-code', cwd: `/w/${'e'.repeat(EXEC_PAST_LIMITS.cwdChars)}`, lastAt: 19_000 },
    ];
    const inst = (name: string, past: HarnessAdapter['pastSessions']): Instance => ({ name, kind: 'claude-code', module: {} as never, env: {}, profiles: {}, options: {}, run: {}, adapter: () => ({ pastSessions: past }) as unknown as HarnessAdapter });
    const page = (xs: NativePast[], q: { before?: { lastAt: number; id: string }; limit: number }) => {
      const rest = xs.filter((x) => !q.before || x.lastAt < q.before.lastAt || (x.lastAt === q.before.lastAt && x.nativeId > q.before.id));
      const out = rest.slice(0, q.limit);
      return { sessions: out, ...(rest.length > q.limit ? { next: { lastAt: out.at(-1)!.lastAt, id: out.at(-1)!.nativeId } } : {}) };
    };
    const cfg = {
      instances: new Map([
        ['a', inst('a', async (q) => page([...odd, ...many], q))],
        ['broken', inst('broken', async () => Promise.reject(new Error('m'.repeat(10_000))))],
      ]),
    } as unknown as ExecutorConfig;
    const first = await list(cfg, { limit: 100 });
    expect(first.sessions[0]).toEqual({ nativeId: 'toolong', kind: 'claude-code', lastAt: 19_000 });
    expect(first.failed![0]!.message).toHaveLength(EXEC_PAST_LIMITS.messageChars);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(EXEC_PAST_LIMITS.answerBytes);
    expect(first.sessions.length).toBeLessThan(100);
    expect(first.next).toEqual({ lastAt: first.sessions.at(-1)!.lastAt, id: `claude-code:${first.sessions.at(-1)!.nativeId}` });
    const all = [...first.sessions];
    let before = first.next;
    for (let i = 0; before && i < 10; i++) {
      const v = await list(cfg, { limit: 100, before });
      expect(Buffer.byteLength(JSON.stringify(v))).toBeLessThanOrEqual(EXEC_PAST_LIMITS.answerBytes);
      all.push(...v.sessions);
      before = v.next;
    }
    expect(all.map((x) => x.nativeId)).toEqual(['toolong', ...many.map((x) => x.nativeId)]);
  });
});
