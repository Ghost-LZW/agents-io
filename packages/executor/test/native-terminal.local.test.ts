import { appendFileSync, copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid, type HarnessEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { answerOpenCode, formOf, openCodeMenu } from '../src/observe/opencode-forms.js';
import { cardBody, optionOf, PaneCards } from '../src/observe/cards.js';
import type { InputPane } from '../src/observe/pane.js';
import { observeCommand } from '../src/observe/cli.js';
import { readObservedItemFull } from '../src/observe/item-full.js';
import { readObservedItemDiff } from '../src/observe/item-diff.js';
import { readItemChildren } from '../src/observe/subagents.js';
import { digest } from '../src/observe/native-records.js';
import { argvSessionId, Discovery, harnessOf, fileKeyOf } from '../src/observe/discover.js';
import { readNativeFull } from '../src/observe/native-details.js';
import { NativeCatalog } from '../src/observe/native-history.js';
import { NativeTail, type NativePosition } from '../src/observe/native-tail.js';
import { NativeParser } from '../src/observe/parse-native.js';
import { readMenu, readScreen, typeableBox } from '../src/observe/screen.js';
import { Binder, type BindProc } from '../src/observe/bind.js';
import { type NativeKind } from '../src/observe/native-kind.js';
import { FakeHost, startExecutor, bid, input, quietLog, run, setup, tmp } from './helpers.js';
import { psText } from './observe/helpers.js';
import { fakeHerdr } from './pane/helpers.js';

const scratch: string[] = [];
function temp() {
  const d = tmp('executor-native-');
  scratch.push(d);
  return d;
}
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

const t = 1_796_000_000;
const session = 'ses_abc123';
const first = t * 1000 + 80;
function database(home: string, cwd: string, v2 = true) {
  const path = join(home, '.local/share/opencode/opencode.db');
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  dbs.push(db);
  db.exec('PRAGMA journal_mode=WAL');
  if (v2)
    db.exec(
      [
        'CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, time_created INT, time_updated INT, time_busy INT, time_idle INT, version TEXT, agent TEXT, idle_outcome TEXT)',
        'CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INT, time_created INT, data TEXT)',
        'CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INT, type TEXT, call_id TEXT, data TEXT)',
        'CREATE TABLE session_inbox (id TEXT, delivery TEXT)',
        'CREATE TABLE job (session_id TEXT,id TEXT,child_session_id TEXT,kind TEXT,title TEXT,status TEXT,output TEXT,error TEXT,time_created INT,time_updated INT)',
      ].join(';'),
    );
  else
    db.exec(
      [
        'CREATE TABLE session (id TEXT,parent_id TEXT,directory TEXT,time_created INT,time_updated INT)',
        'CREATE TABLE message (id TEXT,session_id TEXT,time_created INT,data TEXT)',
        'CREATE TABLE part (id TEXT,message_id TEXT,session_id TEXT,data TEXT)',
      ].join(';'),
    );
  function add(id: string, parent: string | null = null) {
    if (v2)
      db.prepare("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,'2.5.1','explore',null)").run(id, parent, cwd, first, first + 30, parent ? first : 0, 0);
    else db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(id, parent, cwd, first, first + 24);
  }
  add(session);
  function msg(n: number, role: string, data: object, parts: object[] = [], id = session) {
    const key = id + '-msg-' + n;
    if (v2) db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(key, id, role, n, first + n, JSON.stringify(data));
    else db.prepare('INSERT INTO message VALUES (?,?,?,?)').run(key, id, first + n, JSON.stringify({ role, ...data }));
    for (const [p, body] of parts.entries()) {
      const part = body as Record<string, string>;
      if (v2) db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?)').run(key, id, p, part.type!, part.callID ?? null, JSON.stringify(body));
      else db.prepare('INSERT INTO part VALUES (?,?,?,?)').run(key + p, key, id, JSON.stringify(body));
    }
  }
  return { db, path: path + '#session=' + session, add, msg };
}

function observe(kind: NativeKind, path: string, previous?: NativePosition, turns = 20) {
  const reader = new NativeTail(kind, path);
  const parser = new NativeParser('key');
  reader.open(turns, previous, (row) => parser.prime(row));
  let position: NativePosition | undefined;
  const events: HarnessEvent[] = [];
  const drain = () => {
    const fresh: HarnessEvent[] = [];
    for (const line of reader.poll().lines) {
      const skip = reader.begin(line.value as never, line.offset);
      for (const [i, e] of parser.line(line.value).entries()) {
        position = reader.position(skip !== undefined);
        if (i >= (skip ?? 0)) fresh.push(e);
      }
    }
    events.push(...fresh);
    return fresh;
  };
  drain();
  return { reader, parser, events, drain, position: () => position };
}

function composer(box: string, working = false, armed = false) {
  const footer = working ? (armed ? 'esc again to interrupt' : 'esc interrupt') : 'project';
  return [
    '  ┃',
    '  ┃  ' + box,
    '  ┃',
    '  ┃  Build · Mock xmtest',
    '  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
    '   ' + footer + '        shift+tab agents  ctrl+p commands',
    '\x1b[0m  \x1b[0m',
  ].join('\n');
}

describe('native terminal evidence', () => {
  it('recognizes native CLIs, including packaged entry points, without their bridges, print jobs or daemons', () => {
    for (const [cmd, kind] of [
      ['opencode -p hello', 'opencode'],
      ['cursor-agent --resume cursor_chat', 'cursor'],
      ['/usr/bin/node /opt/@google/gemini-cli/dist/index.js', 'gemini'],
      ['qwen -i hi', 'qwen-code'],
      ['grok', 'grok'],
      ['kimi --resume last01', 'kimi'],
      ['copilot', 'copilot'],
      ['pi', 'pi'],
      ['omp', 'omp'],
      ['droid', 'droid'],
      ['kiro-cli chat', 'kiro'],
      ['muse resume last012', 'muse'],
      ['kilo', 'kilo'],
      ['goose session', 'goose'],
      ['goose s', 'goose'],
      ['devin -r new-session', 'devin'],
      ['node /usr/local/lib/node_modules/@qoder-ai/qodercli/bundle/qodercli.js -r work42', 'qoder-cn'],
      ['cline --id own-123', 'cline'],
      ['amp', 'amp'],
      ['amp threads continue T-11111111-1111-4111-8111-111111111111', 'amp'],
      ['node /opt/@augmentcode/auggie/augment.mjs --resume 999999', 'auggie'],
      ['auggie session resume 999999', 'auggie'],
    ] as const)
      expect(harnessOf(cmd), cmd).toBe(kind);
    for (const command of [
      'agent',
      'cursor',
      'cursor-agent acp',
      'opencode serve',
      'gemini --acp',
      'qwen -p hello',
      'droid exec',
      'copilot --version',
      'grok agent stdio',
      'pi --mode rpc',
      'kimi login',
      'goose session list',
      'goose configure',
      'devin ls',
      'devin --cloud',
      'cline history',
      'cline --json',
      'codebuddy --print xyz',
      'amp threads list',
      'amp -x explain',
      'auggie session list',
      'auggie session stats',
      'node /opt/@augmentcode/auggie/augment.mjs --acp',
      'kiro-cli chat --no-interactive',
      'kiro-cli chat --list-sessions',
      'muse sessions',
      'muse acp',
      'muse exec hi',
      'amp --help',
      'opencode run foo',
    ]) {
      expect(harnessOf(command), command).toBeUndefined();
    }
    expect(argvSessionId('cline --id own-123', 'cline')).toBe('own-123');
    expect(argvSessionId('devin -r session456', 'devin')).toBe('session456');
    expect(argvSessionId('muse resume aaa_bbb', 'muse')).toBe('aaa_bbb');
    expect(argvSessionId('kiro-cli chat --resume-id=sess_aaa_bbb', 'kiro')).toBe('sess_aaa_bbb');
    expect(argvSessionId('opencode --session=ses_abc123', 'opencode')).toBe(session);
  });

  it('keeps two sessions in one store distinct, excludes children, refuses ambiguous, mismatched or expired claims', async () => {
    const home = temp();
    const d = database(home, home);
    d.add('ses_other');
    d.add('ses_child', session);
    const catalog = new NativeCatalog(home, {});
    expect(catalog.find('opencode', session)?.children).toMatchObject([{ id: 'ses_child', state: 'running' }]);
    expect(catalog.find('opencode', 'ses_child')).toBeUndefined();
    const p: BindProc = { kind: 'opencode', startSec: t, owner: 'pid:12:' + t, cwd: home };
    expect(catalog.find('opencode', session, { ...p, cwd: dirname(home) })).toBeUndefined();
    const binder = new Binder();
    const bound = binder.round([p], { candidates: () => catalog.candidates('opencode', p), exists: () => true, find: () => undefined }, []);
    expect(bound.get(p.owner)).toMatchObject({
      listed: true,
      bound: false,
      candidates: expect.arrayContaining([expect.objectContaining({ nativeId: session })]),
    });
    const records = [session, 'ses_other'].map((id, i) => ({ pid: 490120 + i, ppid: 1, startSec: t, command: 'opencode --session ' + id }));
    const found = await new Discovery({ home, herdr: 'off', ps: () => psText(records) }).snapshot();
    expect(found.map((t) => t.entry.nativeId).sort()).toEqual([session, 'ses_other']);
    expect(new Set(found.map((t) => t.path)).size).toBe(2);
    expect(found.find((t) => t.entry.nativeId === session)).toMatchObject({
      nativeSteer: true,
      entry: { runningChildren: 1, bound: true, version: '2.5.1' },
    });
    expect(await new Discovery({ home, herdr: 'off', cwdRoots: [join(home, 'other')], ps: () => psText(records) }).snapshot()).toHaveLength(0);
    expect(await new Discovery({ home, herdr: 'off', kinds: ['codex'], ps: () => psText(records) }).snapshot()).toHaveLength(0);
  });

  it('reads an actual composer with a multiline draft and escape hints, never a lookalike in scrollback', () => {
    expect(readScreen('opencode', composer(''))).toEqual({ kind: 'idle', box: '' });
    expect(typeableBox('opencode', composer('draft\n  ┃  continued', true))).toEqual({ kind: 'idle', box: 'draft\ncontinued' });
    expect(typeableBox('opencode', composer('draft', true, true))).toBeUndefined();
    expect(readScreen('opencode', composer('') + '\nnot the footer\n\n\nextra')).toEqual({ kind: 'unknown' });
    expect(readMenu('opencode', '❯ 1. Yes\n  2. No\nEsc to cancel')).toBeUndefined();
    expect(readScreen('opencode', composer('\x1b[38;2;128;128;128mAsk anything… "Fix broken tests"\x1b[0m') + '\n\n\n2.5.1')).toEqual({
      kind: 'idle',
      box: '',
    });
    expect(readScreen('opencode', composer('Ask anything… real draft'))).toMatchObject({ box: 'Ask anything… real draft' });
    expect(readScreen('gemini', '╭──────╮\n│ > hi │\n╰──────╯')).toMatchObject({ kind: 'idle', box: 'hi' });
  });
});

describe('native history projection and receipts', () => {
  it('decodes legacy OpenCode text and tool parts in order, with an exact session id', () => {
    const home = temp();
    const d = database(home, home, false);
    d.msg(1, 'user', {}, [
      { type: 'text', text: 'one' },
      { type: 'text', text: 'internal', synthetic: true },
    ]);
    d.msg(2, 'assistant', { modelID: 'pilot', providerID: 'test', finish: 'tool-calls' }, [
      { type: 'tool', tool: 'bash', callID: 'first', state: { input: { command: 'pwd' }, output: 'work', status: 'completed', metadata: { exit: 0 } } },
    ]);
    d.msg(3, 'assistant', { finish: 'stop', tokens: { input: 8, output: 3 } }, [{ type: 'text', text: 'done' }]);
    expect(new NativeCatalog(home, {}).find('opencode', session)).toMatchObject({ path: d.path, cwd: home });
    const result = observe('opencode', d.path);
    expect(result.parser.modelId).toBe('test/pilot');
    expect(result.events.map((e) => e.body)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ t: 'item.completed', item: expect.objectContaining({ inputSummary: 'one' }) }),
        expect.objectContaining({ t: 'item.completed', item: expect.objectContaining({ type: 'command', execution: { exitCode: 0 }, title: 'pwd' }) }),
        expect.objectContaining({ t: 'text.snapshot', text: 'done', final: true }),
        expect.objectContaining({ t: 'turn.completed', status: 'completed', usage: { input_tokens: 8, output_tokens: 3 } }),
      ]),
    );
    expect(result.drain()).toEqual([]);
    expect(observe('opencode', d.path, result.position()).events).toEqual([]);
  });

  it('keeps v2 steer, tool updates and child messages inside one parent turn until idle and settles a job across turns and reconnect', () => {
    const home = temp();
    const d = database(home, home);
    d.msg(1, 'user', { text: 'do this' });
    d.msg(2, 'assistant', { model: { providerID: 'fake', id: 'tiny' } }, [{ type: 'text', text: 'progress' }]);
    d.msg(3, 'user', { text: 'and this' });
    d.add('ses_sub', session);
    d.msg(4, 'user', { text: 'child instruction' }, [], 'ses_sub');
    d.msg(5, 'assistant', {}, [{ type: 'text', text: 'child result' }], 'ses_sub');
    d.db.prepare("INSERT INTO job VALUES (?, 'job_1', 'ses_sub','agent','check types','running',NULL,NULL,?,?)").run(session, first + 3, first + 5);
    d.msg(6, 'assistant', { finish: 'stop' }, [{ type: 'text', text: 'answer' }]);
    d.msg(7, 'idle', { outcome: 'succeeded' });
    const result = observe('opencode', d.path);
    expect(result.events.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    const job = result.events.find((e) => e.body.t === 'item.completed' && e.body.item.type === 'subagent');
    expect(job?.body).toMatchObject({ item: { detail: { agentId: 'ses_sub', run: 'running', background: true } } });
    expect(result.events.filter((e) => e.parentItemId === job?.itemId).map((e) => (e.body as any).item.type)).toEqual(['user_message', 'agent_message']);
    expect(result.events.filter((e) => e.body.t === 'text.snapshot' && e.body.final).map((e) => (e.body as any).text)).toEqual(['answer']);
    d.msg(8, 'user', { text: 'another' });
    d.msg(9, 'assistant', {}, [{ type: 'text', text: 'another answer' }]);
    d.msg(10, 'idle', { outcome: 'succeeded' });
    expect(result.drain().filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    d.db.exec("UPDATE job SET status='completed',output='clean'; UPDATE session_v2 SET time_idle=time_busy+10 WHERE parent_id IS NOT NULL");
    const proof = observe('opencode', d.path, result.position());
    expect(proof.events).toHaveLength(1);
    expect(proof.events[0]).toMatchObject({
      itemId: job?.itemId,
      turnId: job?.turnId,
      body: { t: 'item.completed', item: { detail: { run: 'completed' } } },
    });
    expect(proof.drain()).toEqual([]);
    expect(observe('opencode', d.path, proof.position()).events).toEqual([]);
  });

  it('uses the explicit aborted error and handles OpenCode rolling the first prompt back into its composer', () => {
    const home = temp();
    const d = database(home, home);
    d.msg(1, 'user', { text: 'cancel me' });
    d.msg(2, 'assistant', { finish: 'error', error: { type: 'aborted', message: 'Step interrupted' } });
    d.msg(3, 'idle', { outcome: 'interrupted' });
    d.msg(4, 'user', { text: 'another' });
    d.db.exec('UPDATE session_v2 SET time_busy=time_created+4');
    const result = observe('opencode', d.path);
    expect(result.events.filter((e) => e.body.t === 'turn.completed')).toMatchObject([{ body: { status: 'interrupted' } }]);
    expect(result.parser.turnOpen).toBe(true);
    d.db.exec('DELETE FROM session_message WHERE seq>=4; UPDATE session_v2 SET time_busy=time_idle');
    expect(result.drain()).toMatchObject([{ body: { t: 'turn.completed', status: 'interrupted' } }]);
    expect(observe('opencode', d.path, result.position()).events).toEqual([]);
  });

  it('tails appended files without partial line duplication, follows mutable Gemini JSON and does not reveal hidden/system content', () => {
    const home = temp();
    const file = join(home, 'events.jsonl');
    const part = {
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private' },
          { type: 'text', text: 'final' },
        ],
      },
    };
    writeFileSync(file, JSON.stringify({ type: 'message', message: { role: 'user', content: 'ask' } }) + '\n' + JSON.stringify(part).slice(0, -1));
    const result = observe('pi', file);
    expect(result.parser.turnOpen).toBe(true);
    appendFileSync(file, '}\n');
    const after = result.drain();
    expect(after.filter((e) => e.body.t === 'text.snapshot' && e.body.final)).toMatchObject([{ body: { text: 'final' } }]);
    expect(JSON.stringify(after)).not.toContain('private');
    expect(observe('pi', file, result.position()).events).toEqual([]);
    const doc = join(home, 'session.json');
    const update = (text: string, partial: boolean) =>
      writeFileSync(
        doc,
        JSON.stringify({
          sessionId: 'gg',
          messages: [
            { id: 'x', type: 'user', content: 'ask' },
            { id: 'y', type: 'gemini', model: 'test', content: text, partial },
          ],
        }),
      );
    update('p', true);
    const g = observe('gemini', doc);
    update('partial', true);
    expect(g.drain()).toMatchObject([{ body: { t: 'text.snapshot', text: 'partial', final: false } }]);
    update('answer', false);
    const resumed = observe('gemini', doc, g.position());
    expect(resumed.events.some((e) => e.body.t === 'turn.started')).toBe(false);
    expect(resumed.events.at(-1)?.body).toMatchObject({ t: 'turn.completed' });
    expect(observe('gemini', doc, resumed.position()).events).toEqual([]);
  });

  it('binds Kiro v2/v3 by the matching manifest, keeps tools and omits task sessions, compaction and reasoning', () => {
    const home = temp();
    const id = 'bbe35d10-fd4c-4c21-a7a9-e6605c40ded3';
    const root = join(home, '.kiro', 'sessions');
    const dir = join(root, 'workspace', 'sess_' + id);
    mkdirSync(dir, { recursive: true });
    const manifest = { id: 'sess_' + id, workspacePaths: [home] };
    const messages = [
      { type: 'session_start' },
      { type: 'user', content: 'What changed?' },
      { type: 'assistant', operationType: 'Reasoning', content: 'private' },
      { type: 'assistant', operationType: 'Say', content: 'Two files' },
      { type: 'assistant', operationType: 'Summary', content: 'private' },
    ];
    writeFileSync(join(dir, 'messages.jsonl'), messages.map((payload, i) => JSON.stringify({ id: 'm' + i, payload })).join('\n') + '\n');
    const find = () => new NativeCatalog(home, { KIRO_HOME: join(home, '.kiro') }).find('kiro', manifest.id);
    for (const fields of [{ parentSessionId: id }, { id }]) {
      writeFileSync(join(dir, 'session.json'), JSON.stringify({ ...manifest, ...fields }));
      expect(find()).toBeUndefined();
    }
    writeFileSync(join(dir, 'session.json'), JSON.stringify(manifest));
    const v3 = find()!;
    expect(v3.cwd).toBe(home);
    const v3Events = observe('kiro', v3.path).events;
    expect(JSON.stringify(v3Events)).not.toContain('private');
    expect(v3Events.filter((e) => e.body.t === 'text.snapshot' && e.body.final).map((e) => e.body)).toMatchObject([{ text: 'Two files' }]);
    const legacy = join(root, 'cli', id);
    mkdirSync(dirname(legacy));
    writeFileSync(legacy + '.json', JSON.stringify({ session_id: id, cwd: home }));
    const toolUseId = 'task_v2';
    const chat = [
      { kind: 'Prompt', data: { meta: { timestamp: t }, content: [{ kind: 'text', data: 'Legacy' }] } },
      { kind: 'AssistantMessage', data: { content: [{ kind: 'toolUse', data: { toolUseId, name: 'execute_bash', input: { command: 'pwd' } } }] } },
      { kind: 'ToolResults', data: { content: [{ kind: 'toolResult', data: { toolUseId, content: [{ kind: 'text', data: '/work' }] } }] } },
      { kind: 'AssistantMessage', data: { content: [{ kind: 'text', data: 'Done' }] } },
    ];
    writeFileSync(legacy + '.jsonl', chat.map((v) => JSON.stringify(v)).join('\n') + '\n');
    const v2 = new NativeCatalog(home, {}).find('kiro', id)!;
    expect(v2.cwd).toBe(home);
    const events = observe('kiro', v2.path).events;
    expect(events.find((e) => e.body.t === 'item.completed' && e.body.item.type === 'command')?.body).toMatchObject({
      item: { inputSummary: 'pwd', result: { preview: '/work' }, status: 'completed' },
    });
    expect(events.filter((e) => e.body.t === 'turn.completed')).toHaveLength(1);
  });

  it('distinguishes the Muse workspace dialog, empty hint, busy state and multiline draft from previous answers', () => {
    const modal =
      'Do you trust this workspace?\nWorkspace: /home/test\n\nSettings will load\nReview the project\n⟩ 1  Trust and continue\n  2  Quit\n\nUse Up/Down or 1/2, then Enter. Esc quits.';
    const box = (text: string, busy = '') =>
      [
        modal,
        '❯ previous',
        '◆ reply',
        busy,
        '── Voice input (⌥ + v to start) ─────────',
        '❯ ' + text,
        '────────────────────',
        '  echo · ~/demo · Auto-review',
      ].join('\n');
    expect(readScreen('muse', modal)).toEqual({ kind: 'dialog' });
    expect(readScreen('muse', box('Type @ to search and insert workspace file paths'))).toEqual({ kind: 'idle', box: '' });
    expect(readScreen('muse', box('第一行\n  第二行'))).toEqual({ kind: 'idle', box: '第一行\n第二行' });
    expect(typeableBox('muse', box('', 'esc to interrupt'))).toBeUndefined();
    expect(typeableBox('muse', box('draft') + '\nChoose a command\n  More commands\n  Help')).toBeUndefined();
  });

  it('pairs Muse accepted intents with runs across polls, keeping identical requests distinct and ignoring internal tasks', () => {
    const home = temp();
    const file = join(home, 'store/muse/sessions/2026/10/13/chat/session.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    let sequence = 0;
    const record = (payload_type: string, payload: object) =>
      JSON.stringify({ id: 'id' + sequence, stream: { id: 'chat' }, recorded_at: (first + sequence++) * 1000, payload_type, payload });
    const write = (line: string) => appendFileSync(file, line + '\n');
    const accept = (id: string) => write(record('runtime.user_intent.accepted', { intent_id: id, refill_blocks: [{ kind: 'text', text: 'again' }] }));
    const run = (id: string, event: object) => record('runtime.session', { kind: 'run', run_id: id, event });
    write(record('runtime.session.metadata', { record: { workspace_root: home, build: { semver: '1.4.28' } } }));
    const row = new NativeCatalog(home, { XDG_DATA_HOME: join(home, 'store') }).find('muse', 'chat');
    expect(row).toMatchObject({ birthSec: first / 1000, version: '1.4.28', cwd: home });
    accept('a');
    const log = observe('muse', file);
    for (const id of ['a', 'b']) {
      if (id === 'b') accept(id);
      write(run(id, { kind: 'started', prompt: 'again' }));
      write(record('runtime.session', { kind: 'task', event: { kind: 'started', prompt: 'private' } }));
      write(run(id, { kind: 'model_completed', usage: { input_tokens: 10, output_tokens: 8, reasoning_tokens: 2, cached_tokens: 1 } }));
      const answer = run(id, { kind: 'assistant_message_committed', text: 'reply ' + id });
      write(JSON.stringify({ children: [{ record_json: answer }] }));
      write(run(id, { kind: 'terminal', terminal: id === 'a' ? 'completed' : 'cancelled' }));
      log.drain();
    }
    expect(JSON.stringify(log.events)).not.toContain('private');
    expect(log.events.filter((e) => e.body.t === 'turn.started')).toHaveLength(2);
    expect(log.events.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toMatchObject([
      { status: 'completed', usage: { input_tokens: 10, output_tokens: 8, reasoning_tokens: 2, cache_read_input_tokens: 1 } },
      { status: 'interrupted' },
    ]);
    expect(log.events.filter((e) => e.body.t === 'text.snapshot' && e.body.final).map((e) => e.body)).toMatchObject([
      { text: 'reply a' },
      { text: 'reply b' },
    ]);
    expect(observe('muse', file, log.position()).events).toHaveLength(0);
  });

  it('projects Kilo and Goose separately from one session id, including full replies and WAL appends', async () => {
    const home = temp();
    const { db: kilo, msg } = database(home, home, false);
    kilo.exec('UPDATE session SET time_updated=time_created');
    msg(2, 'user', {}, [{ type: 'text', text: 'prompt' }]);
    msg(3, 'assistant', { finish: 'stop' }, [{ type: 'text', text: 'Kilo answer' }]);
    const goose = join(home, '.local/share/goose/sessions/sessions.db');
    mkdirSync(dirname(goose), { recursive: true });
    const db = new DatabaseSync(goose);
    dbs.push(db);
    db.exec(
      'PRAGMA journal_mode=WAL; CREATE TABLE sessions (id,working_dir,session_type,created_at,updated_at,archived_at,parent_session_id); CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id,created_timestamp,role,content_json,metadata_json)',
    );
    db.prepare("INSERT INTO sessions VALUES(?,?,'user','2026-10-01 12:00:00','2026-10-01 12:01:02',NULL,NULL)").run(session, home);
    const put = (role: string, text: string, userVisible = true) =>
      db
        .prepare('INSERT INTO messages(session_id,created_timestamp,role,content_json,metadata_json) VALUES(?,?,?,?,?)')
        .run(session, t, role, JSON.stringify([{ type: 'text', text }]), JSON.stringify({ userVisible }));
    put('user', 'test');
    put('user', 'internal', false);
    put('assistant', 'Goose answer');
    const catalog = new NativeCatalog(home, {});
    const target = catalog.find('goose', session)!;
    expect(target.birthSec).toBe(Date.parse('2026-10-01T12:00:00Z') / 1000);
    expect(catalog.exists(target.path)).toBe(true);
    const journal = observe('goose', target.path);
    expect(JSON.stringify(journal.events)).not.toContain('internal');
    expect(journal.events.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    put('user', 'again');
    put('assistant', 'One more');
    expect(
      journal
        .drain()
        .filter((e) => e.body.t === 'text.snapshot' && e.body.final)
        .map((e) => e.body),
    ).toMatchObject([{ text: 'One more' }]);
    expect(observe('goose', target.path, journal.position()).events).toHaveLength(0);
    const file = join(home, '.local/share/opencode/opencode.db');
    const path = join(home, '.local/share/kilo/kilo.db');
    mkdirSync(dirname(path), { recursive: true });
    kilo.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    copyFileSync(file, path);
    for (const [kind, answer] of [
      ['kilo', 'Kilo answer'],
      ['goose', 'Goose answer'],
    ] as const) {
      const found = catalog.find(kind, session)!;
      expect(catalog.exists(found.path)).toBe(true);
      const item = observe(kind, found.path).events.find((e) => e.body.t === 'text.snapshot' && e.body.final)!;
      expect(item.body).toMatchObject({ text: answer });
      const itemId = item.itemId!.replace(/^n:key:/, 'n:' + fileKeyOf(session, found.path) + ':');
      expect(await readNativeFull(kind, found.path, { itemId, nativeId: session })).toEqual({ found: true, result: answer });
      expect(await readNativeFull(kind, found.path, { itemId, nativeId: 'unrelated' })).toEqual({ found: false });
    }
  });

  it('uses the active Devin chain only and excludes hidden, wrong-session and generated messages', async () => {
    const home = temp(),
      file = join(home, '.local/share/devin/cli/sessions.db');
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    dbs.push(db);
    db.exec(
      'CREATE TABLE sessions(id PRIMARY KEY,working_directory,created_at,last_activity_at,main_chain_id,hidden); CREATE TABLE message_nodes(session_id,node_id,parent_node_id,created_at,chat_message, PRIMARY KEY(session_id,node_id))',
    );
    const add = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?)');
    add.run('shown', home, t, t + 4, 3, 0);
    add.run('hidden', home, t, t + 3, 3, 1);
    const put = db.prepare('INSERT INTO message_nodes VALUES(?,?,?,?,?)');
    const user = (content: string) => JSON.stringify({ role: 'user', metadata: { is_user_input: true }, content });
    put.run('shown', 0, null, t, user('request'));
    put.run('shown', 1, 0, t + 1, JSON.stringify({ role: 'user', content: 'private context' }));
    put.run('shown', 2, 0, t + 2, JSON.stringify({ role: 'assistant', content: 'private inactive branch' }));
    put.run('shown', 3, 1, t + 3, JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }));
    put.run('hidden', 3, 0, t + 3, user('private hidden'));
    const catalog = new NativeCatalog(home, {});
    expect(catalog.find('devin', 'hidden')).toBeUndefined();
    const bound = catalog.find('devin', 'shown')!;
    const log = observe('devin', bound.path);
    expect(log.events.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(log.events.filter((e) => e.body.t === 'text.snapshot' && e.body.final).map((e) => e.body)).toMatchObject([{ text: 'answer' }]);
    expect(JSON.stringify(log.events)).not.toContain('private');
    put.run('shown', 4, 3, t + 4, user('continue'));
    expect(log.drain()).toHaveLength(0);
    db.exec("UPDATE sessions SET main_chain_id=4 WHERE id='shown'");
    expect(log.drain().find((e) => e.body.t === 'item.completed')?.body).toMatchObject({ item: { inputSummary: 'continue' } });
  });

  it('binds Hermes profiles without crossing app sources or model-only rows', () => {
    const home = temp(),
      file = join(home, '.hermes/profiles/work/state.db');
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    dbs.push(db);
    db.exec(
      'CREATE TABLE sessions(id PRIMARY KEY,model_config,started_at,parent_session_id,source,archived); CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id,role,content,timestamp,display_metadata)',
    );
    const add = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?)');
    add.run('chosen', JSON.stringify({ cwd: home }), t, null, 'cli', 0);
    add.run('child', JSON.stringify({ cwd: home }), t, 'chosen', 'cli', 0);
    add.run('app', JSON.stringify({ cwd: home }), t, null, 'messenger', 0);
    add.run('old', JSON.stringify({ cwd: home }), t, null, 'cli', 1);
    const put = db.prepare("INSERT INTO messages(session_id,role,content,timestamp,display_metadata) VALUES('chosen',?,?,?,?)");
    put.run('user', 'ask', t, null);
    put.run('user', 'private', t + 1, '{"model_only":true}');
    put.run('assistant', 'reply', t + 2, null);
    const catalog = new NativeCatalog(home, {});
    for (const id of ['child', 'app', 'old']) expect(catalog.find('hermes', id)).toBeUndefined();
    const selected = catalog.find('hermes', 'chosen')!;
    expect(selected.cwd).toBe(home);
    const { events } = observe('hermes', selected.path);
    expect(events.filter((e) => e.body.t === 'text.snapshot' && e.body.final).map((e) => e.body)).toMatchObject([{ text: 'reply' }]);
    expect(JSON.stringify(events)).not.toContain('private');
  });

  it('binds only materialized Amp CLI threads, pairing tool receipts and stream rewrites with one turn', async () => {
    const home = temp(),
      cwd = join(home, 'project 文本');
    const dir = join(home, '.local/share/amp/threads');
    mkdirSync(dir, { recursive: true });
    const id = 'T-11111111-1111-4111-8111-111111111111';
    const path = join(dir, id + '.json');
    const env = { initial: { trees: [{ uri: 'file://' + encodeURI(cwd) }], platform: { client: 'CLI', clientVersion: '2.1.0' } } };
    const store = (o: object) => writeFileSync(path, JSON.stringify({ id, env, created: first, ...o }));
    const target = () => new NativeCatalog(home, {}).find('amp', id);
    expect(argvSessionId('amp threads continue ' + id, 'amp')).toEqual(id);
    store({ serverOnly: true });
    expect(target()).toBeUndefined();
    store({ env: { initial: { ...env.initial, platform: { client: 'editor' } } }, messages: [{}] });
    expect(target()).toBeUndefined();
    const messages = [
      { messageId: 0, role: 'user', meta: { sentAt: first + 2 }, content: [{ type: 'text', text: '查一下' }] },
      {
        messageId: 1,
        role: 'assistant',
        content: [
          { type: 'thinking', text: 'private' },
          { type: 'tool_use', id: 'call', name: 'Bash', input: { cmd: 'pwd' } },
        ],
        state: { type: 'complete', stopReason: 'tool_use' },
        usage: { inputTokens: 8, outputTokens: 2, cacheReadInputTokens: 3, model: 'amp-test' },
      },
      {
        messageId: 2,
        role: 'user',
        content: [{ type: 'tool_result', toolUseID: 'call', run: { status: 'done', result: { output: 'result', exitCode: 0 } } }],
      },
    ];
    const answer = (state: string) => ({
      messageId: 3,
      role: 'assistant',
      content: [{ type: 'text', text: state === 'complete' ? '全部完成' : '全部' }],
      state: { type: state },
    });
    store({ messages: [...messages, answer('streaming')] });
    expect(target()).toMatchObject({ cwd, path, version: '2.1.0' });
    const log = observe('amp', path);
    expect(log.parser.modelId).toBe('amp-test');
    expect(log.events.filter((e) => e.body.t === 'turn.completed')).toHaveLength(0);
    store({ messages: [...messages, answer('complete')] });
    log.drain();
    expect(log.events.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(log.events.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toMatchObject([
      { usage: { input_tokens: 8, output_tokens: 2, cache_read_input_tokens: 3 } },
    ]);
    expect(JSON.stringify(log.events)).not.toContain('private');
    const command = log.events.find((e) => e.body.t === 'item.completed' && e.body.item.type === 'command')!;
    const itemId = command.itemId!.replace(/^n:key:/, 'n:' + fileKeyOf(id, path) + ':');
    expect(await readNativeFull('amp', path, { nativeId: id, itemId })).toMatchObject({ result: 'result' });
    expect(observe('amp', path, log.position()).events).toHaveLength(0);
    store({ id: 'other', messages });
    expect(await readNativeFull('amp', path, { nativeId: id, itemId })).toEqual({ found: false });
  });

  it('matches unique Auggie resume prefixes and projects old and new tool inputs without child or account records', async () => {
    const home = temp(),
      dir = join(home, '.augment/sessions');
    mkdirSync(dir, { recursive: true });
    const id = '99999999-9999-4999-8999-999999999999',
      path = join(dir, id + '.json');
    const exchange = {
      request_id: 'a1',
      request_message: 'check',
      response_text: 'done',
      request_nodes: [{ ide_state_node: { current_terminal: { current_working_directory: home } } }],
      response_nodes: [
        { id: 0, thinking: 'private' },
        { id: 1, tool_use: { tool_name: 'view', input: { path: 'hello.ts' } } },
        { id: 2, tool_use: { tool_name: 'launch-process', input_json: '{"command":"npm run check"}' } },
        { id: 3, timestamp_ms: first + 500, token_usage: { input_tokens: 12, output_tokens: 7 } },
        { id: 4, timestamp_ms: first + 900, token_usage: { input_tokens: 3, output_tokens: 5 } },
      ],
    };
    const doc = {
      sessionId: id,
      created: new Date(first).toISOString(),
      agentState: { modelId: 'aug-test', userGuidelines: 'private' },
      chatHistory: [{ exchange }],
    };
    writeFileSync(join(home, '.augment/session.json'), JSON.stringify({ private: 'private' }));
    writeFileSync(path, JSON.stringify(doc));
    const catalog = new NativeCatalog(home, {});
    for (const cmd of ['auggie -r 999999', 'auggie session resume 999999']) expect(catalog.resumeId('auggie', argvSessionId(cmd, 'auggie')!)).toBe(id);
    expect(catalog.find('auggie', id)).toMatchObject({ cwd: home, path });
    const log = observe('auggie', path);
    expect(log.parser.modelId).toBe('aug-test');
    expect(log.events.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toMatchObject([{ usage: { input_tokens: 15, output_tokens: 12 } }]);
    expect(JSON.stringify(log.events)).not.toContain('private');
    const command = log.events.find((e) => e.body.t === 'item.completed' && e.body.item.type === 'command')!;
    const itemId = command.itemId!.replace(/^n:key:/, 'n:' + fileKeyOf(id, path) + ':');
    expect(await readNativeFull('auggie', path, { nativeId: id, itemId })).toMatchObject({ input: 'npm run check' });
    expect(observe('auggie', path, log.position()).events).toHaveLength(0);
    const second = id.slice(0, -1) + '0';
    writeFileSync(join(dir, second + '.json'), JSON.stringify({ ...doc, sessionId: second, rootTaskUuid: 'parent' }));
    expect(catalog.resumeId('auggie', '999999')).toBe('999999');
    expect(catalog.find('auggie', second)).toBeUndefined();
  });

  it('reads Cline message documents and tracks Qoder and CodeBuddy independently of titles and injected context', async () => {
    const home = temp();
    const fixture = (relative: string, data: object | string) => {
      const path = join(home, relative);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
      return path;
    };
    const write = (relative: string, events: object[]) => fixture(relative, events.map((v) => JSON.stringify(v)).join('\n') + '\n');
    const qoder = write('.qoder/projects/work/chat.jsonl', [
      { type: 'workspace-directories', directories: [home] },
      { type: 'runtime-config', model: 'qoder-test' },
      { type: 'user', sessionId: 'chat', message: { role: 'user', content: 'hello' } },
      {
        type: 'assistant',
        sessionId: 'chat',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'private' },
            { type: 'text', text: 'reply' },
          ],
        },
      },
    ]);
    write('.qoder/projects/work/subagents/wrong.jsonl', [{ type: 'user', sessionId: 'wrong', cwd: home, message: { role: 'user', content: 'private' } }]);
    const buddy = write('.codebuddy/projects/work/chat.jsonl', [
      { type: 'ai-title', aiTitle: 'private' },
      { type: 'message', sessionId: 'chat', cwd: home, role: 'user', content: 'private', providerData: { skipRun: true } },
      { type: 'message', sessionId: 'chat', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      {
        type: 'message',
        sessionId: 'chat',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'reply' }],
        providerData: { model: 'codebuddy-test' },
      },
    ]);
    const cline = fixture('.cline/data/sessions/chat/chat.messages.json', {
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }], modelInfo: { id: 'cline-test' } },
      ],
    });
    const meta = '.cline/data/sessions/chat/chat.json';
    fixture(meta, { session_id: 'mismatch', cwd: home });
    expect(new NativeCatalog(home, {}).find('cline', 'chat')).toBeUndefined();
    fixture(meta, { session_id: 'chat', workspace_root: home });
    const catalog = new NativeCatalog(home, {});
    expect(catalog.find('qoder-cn', 'wrong')).toBeUndefined();
    for (const [kind, path, model] of [
      ['qoder-cn', qoder, 'qoder-test'],
      ['codebuddy', buddy, 'codebuddy-test'],
      ['cline', cline, 'cline-test'],
    ] as const) {
      const bound = catalog.find(kind, 'chat');
      expect(bound, kind).toMatchObject({ path, cwd: home });
      const log = observe(kind, path);
      expect(log.parser.modelId, kind).toBe(model);
      expect(
        log.events.filter((e) => e.body.t === 'turn.started'),
        kind,
      ).toHaveLength(1);
      expect(JSON.stringify(log.events), kind).not.toContain('private');
      const final = log.events.find((e) => e.body.t === 'text.snapshot' && e.body.final)!;
      expect(final.body).toMatchObject({ text: 'reply' });
      const itemId = final.itemId!.replace(/^n:key:/, 'n:' + fileKeyOf('chat', path) + ':');
      expect(await readNativeFull(kind, path, { nativeId: 'chat', itemId })).toMatchObject({ result: 'reply' });
    }
  });

  it('selects each provider’s native store and envelope and ignores a transcript symlink outside that store', () => {
    const home = temp();
    const fixtures: [NativeKind, string, object[], [string, object]?][] = [
      [
        'gemini',
        '.gemini/tmp/ws/chats/session-test.jsonl',
        [
          { sessionId: 'chat', cwd: home },
          { type: 'user', content: 'ask' },
          { type: 'gemini', content: 'answer' },
        ],
      ],
      [
        'qwen-code',
        '.qwen/tmp/ws/chats/session-test.jsonl',
        [
          { sessionId: 'chat', cwd: home },
          { type: 'user', content: 'ask' },
          { type: 'assistant', content: 'answer' },
        ],
      ],
      [
        'copilot',
        '.copilot/session-state/chat/events.jsonl',
        [
          { type: 'session.start', data: { sessionId: 'chat', context: { cwd: home } } },
          { type: 'user.message', data: { content: 'ask' } },
          { type: 'assistant.message', data: { content: 'answer' } },
          { type: 'assistant.turn_end' },
        ],
      ],
      [
        'cursor',
        '.cursor/projects/temp/agent-transcripts/chat/chat.jsonl',
        [
          { role: 'user', message: { content: [{ type: 'text', text: '<user_query>ask</user_query>' }] } },
          { role: 'assistant', message: { content: [{ type: 'text', text: 'answer' }] } },
        ],
      ],
      [
        'pi',
        '.pi/agent/sessions/project/chat.jsonl',
        [
          { type: 'session', id: 'chat', cwd: home },
          { type: 'message', message: { role: 'user', content: 'ask' } },
          { type: 'message', message: { role: 'assistant', content: 'answer' } },
        ],
      ],
      [
        'omp',
        '.omp/agent/sessions/project/chat.jsonl',
        [
          { type: 'session', id: 'chat', cwd: home },
          { role: 'user', content: 'ask' },
          { role: 'assistant', content: 'answer' },
        ],
      ],
      [
        'droid',
        '.factory/sessions/project/chat.jsonl',
        [
          { type: 'session_start', id: 'chat', cwd: home },
          { type: 'message', message: { role: 'user', content: 'ask' } },
          { type: 'message', message: { role: 'assistant', content: 'answer' } },
        ],
      ],
      [
        'grok',
        '.grok/sessions/project/chat/chat_history.jsonl',
        [
          { type: 'user', content: 'injected', synthetic_reason: 'reminder' },
          { type: 'user', content: 'ask' },
          { type: 'assistant', content: 'answer' },
        ],
        ['.grok/sessions/project/chat/summary.json', { info: { id: 'chat', cwd: home } }],
      ],
      [
        'kimi',
        '.kimi-code/sessions/project/chat/agents/root/wire.jsonl',
        [
          { type: 'context.append_message', message: { role: 'user', origin: { kind: 'user' }, content: 'ask' } },
          { type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text: 'answer' } } },
          { type: 'context.append_loop_event', event: { type: 'step.end' } },
        ],
        ['.kimi-code/sessions/project/chat/state.json', { agents: { root: { type: 'main' } }, workDir: home }],
      ],
    ];
    for (const [kind, rel, records, meta] of fixtures) {
      const file = join(home, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      if (meta) writeFileSync(join(home, meta[0]), JSON.stringify(meta[1]));
      const match = new NativeCatalog(home, {}).find(kind, 'chat');
      expect(match?.path, kind).toBe(file);
      const result = observe(kind, file);
      expect(
        result.events.filter((e) => e.body.t === 'turn.started'),
        kind,
      ).toHaveLength(1);
      expect(result.events.find((e) => e.body.t === 'item.completed')?.body, kind).toMatchObject({ item: { type: 'user_message', inputSummary: 'ask' } });
      expect(result.events.find((e) => e.body.t === 'text.snapshot' && e.body.final)?.body, kind).toMatchObject({ text: 'answer' });
    }
    const rogue = join(home, '.copilot/session-state/shadow');
    mkdirSync(rogue);
    const outside = join(home, 'outside.jsonl');
    writeFileSync(outside, JSON.stringify({ type: 'session.start', data: { sessionId: 'shadow' } }));
    symlinkSync(outside, join(rogue, 'events.jsonl'));
    expect(new NativeCatalog(home, {}).find('copilot', 'shadow')).toBeUndefined();
  });
});

it('advertises and adopts OpenCode on the executor wire, confirms a steer only from its matching user row and does not create a second model turn', async () => {
  const host = new FakeHost();
  const test = setup(await host.ready(), { observe: { harnesses: ['opencode'] } });
  scratch.push(test.base);
  const env = privateHomesEnv();
  const d = database(test.base, test.work);
  d.msg(1, 'user', { text: 'begin' });
  d.db.exec('UPDATE session_v2 SET time_busy=time_created');
  const ps = () =>
    psText([
      { pid: 50, ppid: 1, startSec: t - 300, command: 'herdr server' },
      { pid: 101, ppid: 50, startSec: t - 60, command: '-zsh' },
      { pid: 88001, ppid: 101, startSec: t, command: 'opencode --session ' + session },
    ]);
  const pane = fakeHerdr({
    shellPid: 101,
    terminals: { 'term-1': 'w1:p1' },
    agents: () => [
      {
        pane_id: 'w1:p1',
        terminal_id: 'term-1',
        agent: 'opencode',
        agent_status: 'working',
        cwd: test.work,
      },
    ],
  });
  pane.state.screen = (p) => composer(pane.state.boxes[p] ?? '', true);
  pane.state.onKey = (p, k) => {
    if (k === 'enter') pane.state.boxes[p] = '';
  };
  const proc = await startExecutor({
    env: { ...env, OPENCODE_DB: join(test.base, '.local/share/opencode/opencode.db') },
    stateDir: test.stateDir,
    configPath: test.configPath,
    log: quietLog([]),
    observe: {
      ps,
      alive: () => true,
      scanMs: 100,
      pace: { idleMs: 35, runningMs: 20, scanMs: 150 },
      inputPace: { delayMs: [5, 5, 5] },
      herdrExec: async (p, a, t) => {
        const r = await pane.exec(p, a, t);
        return r.ok ? r.stdout : undefined;
      },
    },
    pane: { exec: pane.exec },
  });
  try {
    const b = bid('o');
    await host.hello();
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
    expect(
      await host.cmd({ cid: execCid.open(b, 1, 1), n: 1, op: 'open', bid: b, gen: 1, he: 1, harness: 'observe-opencode', resume: session, run }),
    ).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const bodies = () => host.evs(b).map((e) => e.e.body);
    const bound = await host.waitFor(() => bodies().find((e) => e.t === 'session.bound'));
    expect(bound).toMatchObject({ nativeId: session, observe: { input: 'pane', typeAhead: true, interrupt: 'keys', answers: 'screen' } });
    await host.waitFor(() => bodies().find((e) => e.t === 'turn.started'));
    const turnId = 'turn_extra';
    const text = '/work/file add only this';
    expect(
      await host.cmd({ cid: execCid.startTurn(turnId), n: 2, op: 'startTurn', bid: b, gen: 1, he: 1, turnId, inputs: [input('in_2', text)] }),
    ).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await host.waitFor(() => pane.state.keys.length === 1);
    d.msg(2, 'user', { text: text + ' plus more' });
    d.msg(3, 'assistant', { model: { id: 'tiny' } }, [{ type: 'text', text: 'continued' }]);
    await host.waitFor(() => bodies().find((e) => e.t === 'text.snapshot'));
    expect(bodies().some((e) => e.t === 'input.consumed')).toBe(false);
    d.msg(4, 'user', { text });
    d.msg(5, 'assistant', { model: { id: 'tiny' } }, [{ type: 'text', text: 'final answer' }]);
    d.msg(6, 'idle', { outcome: 'succeeded' });
    await host.waitFor(() => bodies().find((e) => e.t === 'text.snapshot' && e.final));
    expect(bodies().filter((e) => e.t === 'input.consumed')).toMatchObject([{ inputIds: ['in_2'], turnId }]);
    expect(bodies().filter((e) => e.t === 'turn.started')).toHaveLength(1);
    expect(pane.state.sent).toHaveLength(1);
    expect(pane.state.keys).toHaveLength(1);
    const output = 'a'.repeat(1048577) + '🍋yes';
    d.msg(7, 'user', { text: 'read output' });
    d.msg(8, 'assistant', {}, [
      { type: 'tool', tool: 'bash', callID: 'long', state: { status: 'completed', input: { description: 'Local test', command: 'emit' }, output } },
      {
        type: 'tool',
        tool: 'edit',
        callID: 'edit',
        state: {
          status: 'completed',
          input: { filePath: join(test.work, 'a.ts'), oldString: 'a', newString: 'b' },
          metadata: { diff: '@@ -12,1 +12,1 @@\n-a\n+b\n' },
        },
      },
    ]);
    d.msg(9, 'idle', { outcome: 'succeeded' });
    const cmd = await host.waitFor(() => bodies().find((e) => e.t === 'item.completed' && e.item.type === 'command'));
    expect(cmd).toMatchObject({
      item: { title: 'Local test', inputSummary: 'emit', result: { truncated: true }, full: { result: Buffer.byteLength(output) } },
    });
    const key = 'n:' + fileKeyOf(session, d.path) + ':';
    for (const [qid, op, params, value] of [
      ['full', 'session.item.full', { itemId: key + digest(':long'), offset: 1048577, part: 'result' }, { available: true, text: '🍋yes' }],
      [
        'diff',
        'session.item.diff',
        { itemId: key + digest(':edit') },
        { available: true, files: [{ path: 'a.ts', added: 1, removed: 1, hunks: [{ oldStart: 12 }] }] },
      ],
      ['file', 'session.diff.file', { path: 'a.ts' }, { entries: [{ itemId: key + digest(':edit'), available: true }] }],
    ] as const) {
      host.send({ t: 'q', qid, op, args: { ...params, bid: b, kind: 'opencode', cwd: test.work, sessionKey: 's_test', nativeId: session } });
      expect(await host.waitFor(() => host.link.frames.find((f) => f.t === 'qr' && f.qid === qid))).toMatchObject({ ok: true, value });
    }
  } finally {
    await proc.stop();
    await host.close();
  }
});

it('reads only the requested direct child on demand and continues its Unicode report', async () => {
  const home = temp();
  const d = database(home, home);
  d.msg(1, 'user', { text: 'parent' });
  d.add('ses_sub', session);
  d.add('ses_other');
  d.add('ses_foreign', 'ses_other');
  const report = 'x'.repeat(8191) + '🪴' + ' complete';
  d.msg(2, 'user', { text: 'actual instruction' }, [], 'ses_sub');
  d.msg(
    3,
    'assistant',
    {},
    [{ type: 'tool', tool: 'read', callID: 'f', state: { status: 'completed', input: { path: 'README.md' }, output: 'found child' } }],
    'ses_sub',
  );
  d.msg(4, 'assistant', {}, [{ type: 'text', text: report }], 'ses_sub');
  const parentKey = 'n:' + fileKeyOf(session, d.path) + ':';
  const child = (id: string, messages = true) => readItemChildren('opencode', d.path, parentKey + digest(':' + id), () => undefined, undefined, messages);
  expect(await child('ses_foreign')).toMatchObject({ found: false, items: [] });
  const page = await child('ses_sub');
  expect(page).toMatchObject({ found: true, running: true, words: report });
  expect(page.items.map((item) => item.type)).toEqual(['user_message', 'tool', 'agent_message', 'agent_message']);
  expect(await readObservedItemFull('opencode', d.path, { itemId: page.items[1]!.itemId, nativeId: session })).toEqual({
    found: true,
    input: 'README.md',
    result: 'found child',
  });
  expect(page.items[3]!.continuationOf).toBe(page.items[2]!.itemId);
  expect(
    page.items
      .slice(2)
      .map((item) => item.result!.preview)
      .join(''),
  ).toBe(report);
  expect((await child('ses_sub', false)).items).toHaveLength(1);
});

it('does not replay a child status or new child messages after the parent has gone idle', () => {
  const home = temp(),
    d = database(home, home);
  d.msg(1, 'user', { text: 'parent' });
  d.msg(2, 'idle', { outcome: 'succeeded' });
  d.add('ses_sub', session);
  d.db.exec('UPDATE session_v2 SET time_created=time_created+3 WHERE parent_id IS NOT NULL');
  d.msg(4, 'user', { text: 'later child prompt' }, [], 'ses_sub');
  const read = observe('opencode', d.path);
  expect(read.events.at(-1)?.parentItemId).toBeTruthy();
  expect(observe('opencode', d.path, read.position()).events).toHaveLength(0);
});

describe('OpenCode live controls', () => {
  const button = (selected: number) => {
    const buttons = ['Allow once', 'Always allow', 'Reject'].map(
      (label, i) => '\x1b[48;2;' + (i === selected ? '35;52;75' : '32;32;32') + 'm ' + label + ' \x1b[0m',
    );
    return ['┃', '┃  △ Permission required', '┃  $ pwd', '┃  ' + buttons.join(' ') + '    ⇆ select  enter confirm', '┃'].join('\n');
  };

  it('keeps project-wide permissions distinct and wraps from allow-once directly to reject', async () => {
    const menu = openCodeMenu(button(0))!;
    expect(menu.cursor).toBe(1);
    expect(openCodeMenu(button(2))).toMatchObject({ cursor: 3, fp: menu.fp });
    expect(openCodeMenu(button(1).replace('$ pwd', 'This will always allow the following patterns for this project.'))).toBeUndefined();
    expect(cardBody('r', menu, 'here', 'opencode')).toMatchObject({ allowedDecisions: ['allow_once', 'deny'], inputPreview: '$ pwd' });
    expect(optionOf(menu, { kind: 'deny' }, 'opencode')).toBe(3);
    const keys: string[] = [];
    const pane = {
      read: async () => button(keys.length ? 2 : 0),
      key: async () => true,
      holds: async () => true,
      where: () => 'test',
    } as unknown as InputPane;
    const cards = new PaneCards({ kind: 'opencode', turn: () => 't', key: (_cid, k) => keys.push(k), pane: () => pane, emit: () => {}, base: () => 'b' });
    cards.restore({ requestId: 'm:test', turnId: 't', fp: menu.fp });
    await cards.respond('m:test', { kind: 'deny' });
    expect(keys).toEqual(['left', 'enter']);
  });

  it('reads grouped option text and checks the whole review tab before committing a multiple selection', async () => {
    const form = formOf('r', [{ header: 'Fruit', question: 'Which?', multiple: true, options: [{ label: 'Mango' }, { label: 'Pear' }] }])!;
    const opt = (n: number, label: string, selected: boolean, checked: boolean) =>
      '┃  \x1b[38;2;' +
      (selected ? '118;153;254' : '128;128;128') +
      'm' +
      n +
      '. [' +
      (checked ? '✓' : ' ') +
      '] ' +
      (selected ? '' : '\x1b[38;2;255;255;255m') +
      label +
      '\x1b[0m';
    const pick = (cursor: number, checks: number) =>
      [
        '┃',
        '┃  Questions',
        '┃  Fruit  Submit',
        '┃  Which?',
        opt(1, 'Mango', cursor === 1, checks > 0),
        opt(2, 'Pear', cursor === 2, checks === 2),
        '┃  ⇆ tab  ↑↓ select  enter toggle  esc dismiss',
        '┃',
      ].join('\n');
    const review = (result: string) =>
      ['┃', '┃  Questions', '┃  Fruit  Submit', '┃  Fruit: ' + result, '┃  ⇆ tab  enter submit  esc dismiss', '┃'].join('\n');
    const menu = openCodeMenu(pick(1, 0), form)!;
    expect(cardBody('r', menu, 'test', 'opencode').questions).toEqual(form.questions);
    const run = async (result: string, keys: string[]) => {
      const screens = [pick(1, 0), pick(1, 1), pick(2, 1), pick(2, 2), review(result)];
      const pane = { read: async () => screens[keys.length], holds: async () => true, key: async () => true } as unknown as InputPane;
      await answerOpenCode({
        form,
        decision: { kind: 'answer', answers: { q0: ['Pear', 'Mango'] } },
        pane,
        valid: () => true,
        journal: (k) => keys.push(k),
        pollMs: 2,
        settleMs: 10,
      });
    };
    const keys: string[] = [];
    await run('Mango, Pear', keys);
    expect(keys).toEqual(['enter', 'down', 'enter', 'right', 'enter']);
    keys.length = 0;
    await expect(run('Mango', keys)).rejects.toThrow('review does not match');
    expect(keys.at(-1)).toBe('right');
  });

  it('requires the same turn and the second Esc prompt even with ANSI blank lines after it', async () => {
    for (const change of [true, false]) {
      const keys: string[] = [];
      let turn = 'first';
      const pane = {
        read: async () => {
          if (keys.length && change) turn = 'next';
          return composer('', true, keys.length > 0);
        },
        holds: async () => true,
        key: async () => true,
      } as unknown as InputPane;
      const cards = new PaneCards({
        kind: 'opencode',
        turn: () => turn,
        key: (_cid, k) => keys.push(k),
        pane: () => pane,
        emit: () => {},
        base: () => 'b',
      });
      await cards.interrupt('i:first');
      expect(keys.length).toBe(change ? 1 : 2);
    }
  });

  it('keeps the original tool id when a transient shell job disappears and only its synthetic receipt remains', async () => {
    const home = temp(),
      d = database(home, home);
    d.msg(1, 'user', { text: 'launch' });
    d.msg(2, 'assistant', { finish: 'tool-calls' }, [
      {
        type: 'tool',
        id: 'tool1',
        name: 'shell',
        state: { status: 'completed', input: { command: 'pwd' }, metadata: { status: 'running', shellID: 'sh_job1' } },
      },
    ]);
    d.db.prepare("INSERT INTO job VALUES (?, 'sh_job1', NULL,'shell','pwd','running',NULL,NULL,?,?)").run(session, first + 2, first + 2);
    d.msg(3, 'idle', { outcome: 'succeeded' });
    const current = observe('opencode', d.path);
    const calls = (ev: HarnessEvent[]) => ev.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'command');
    expect(calls(current.events)).toHaveLength(1);
    d.msg(4, 'user', { text: 'different turn' });
    d.msg(5, 'idle', { outcome: 'succeeded' });
    current.drain();
    d.db.exec('DELETE FROM job');
    d.msg(6, 'synthetic', {
      text: '<background-result kind="shell">ok</background-result>',
      metadata: { source: 'shell', shellID: 'sh_job1', state: 'completed', exit: 0 },
    });
    d.msg(7, 'idle', { outcome: 'succeeded' });
    const result = current.drain();
    expect(calls(result)).toMatchObject([
      {
        itemId: calls(current.events)[0]!.itemId,
        turnId: calls(current.events)[0]!.turnId,
        body: { item: { execution: { jobId: 'sh_job1', run: 'completed', exitCode: 0 }, result: { preview: 'ok' } } },
      },
    ]);
    const itemId = 'n:' + fileKeyOf(session, d.path) + ':' + digest(':tool1');
    expect(await readObservedItemFull('opencode', d.path, { nativeId: session, itemId })).toEqual({ found: true, input: 'pwd', result: 'ok' });
    expect(await readObservedItemFull('opencode', d.path, { nativeId: 'ses_other', itemId })).toEqual({ found: false });
    expect(result.find((e) => e.body.t === 'turn.started')?.body).toMatchObject({ initiator: 'harness' });
    expect(observe('opencode', d.path, current.position()).events).toHaveLength(0);
  });
});

it('follows the last OpenCode turn from a SQLite locator on the command line', async () => {
  const home = temp(),
    d = database(home, home);
  d.msg(1, 'user', { text: 'first' });
  d.msg(2, 'idle', {});
  d.msg(3, 'user', { text: 'second' });
  d.msg(4, 'assistant', {}, [{ type: 'text', text: 'received' }]);
  d.msg(5, 'idle', { outcome: 'succeeded' });
  const rows: HarnessEvent[] = [];
  expect(
    await observeCommand({
      json: true,
      follow: session,
      alive: () => false,
      out: (s) => rows.push(JSON.parse(s)),
      discover: {
        home,
        herdr: 'off',
        ps: () => psText([{ pid: 490120, ppid: 1, startSec: t, command: 'opencode --session ' + session }]),
      },
    }),
  ).toBe(0);
  expect(rows.filter((r) => r.body.t === 'turn.started')).toHaveLength(1);
  expect(rows.find((r) => r.body.t === 'item.completed')?.body).toMatchObject({ item: { inputSummary: 'second' } });
  expect(rows.find((r) => r.body.t === 'text.snapshot')?.body).toMatchObject({ text: 'received' });
});

it('matches byte-keyed JSONL across CRLF and separate tool results, and reconstructs only applied edits', async () => {
  const cwd = temp(),
    path = join(cwd, 'pi.jsonl'),
    nativeId = 'id1';
  const command = 'command ' + 'a'.repeat(8192) + '😃',
    content = 'a'.repeat(8191) + '🟠' + '中'.repeat(100000);
  const rows = [
    { role: 'system', content: 'invisible 🪴' },
    { role: 'user', content: '我的测试' },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', name: 'bash', arguments: { command, description: 'cmd', env: { skip: true } } },
        {
          type: 'toolCall',
          name: 'edit',
          id: 'ok',
          arguments: {
            path: 'a.ts',
            edits: [
              { oldText: 'abc', newText: 'efg' },
              { oldText: 'remove', newText: '' },
            ],
          },
        },
        { type: 'toolCall', name: 'edit', id: 'failed', arguments: { path: 'a.ts', oldText: 'xx', newText: 'yy' } },
        { type: 'toolCall', name: 'edit', id: 'pending', arguments: { path: 'a.ts', oldText: 'A', newText: 'B' } },
      ],
    },
    { role: 'toolResult', toolCallId: 'ok', content: 'ok' },
    { role: 'toolResult', toolCallId: 'failed', isError: true, content: 'rejected' },
    { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', id: 'x', arguments: { command } }] },
    {
      role: 'toolResult',
      toolCallId: 'x',
      content: [
        { type: 'thought', text: 'private' },
        { type: 'text', text: content },
      ],
    },
    { role: 'assistant', content: '最后一行' },
  ];
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\r\n'));
  const key = fileKeyOf(nativeId, path),
    parser = new NativeParser(key),
    tail = new NativeTail('pi', path);
  tail.open(3, undefined, () => {});
  const events = tail.poll().lines.flatMap((l) => parser.line(l.value));
  const full = (itemId: string) => readObservedItemFull('pi', path, { itemId, nativeId });
  const first = events.find((e) => e.body.t === 'item.started')!;
  expect(first.body).toMatchObject({ item: { title: 'cmd', full: { input: Buffer.byteLength(command) } } });
  expect(await full(first.itemId!)).toEqual({ found: true, input: command });
  const itemId = 'n:' + key + ':' + digest(':x');
  const result = events.find((e) => e.body.t === 'item.completed' && e.itemId === itemId)!;
  expect(result.body).toMatchObject({ item: { result: { preview: 'a'.repeat(8191), truncated: true }, full: { result: Buffer.byteLength(content) } } });
  expect(await full(itemId)).toEqual({ found: true, input: command, result: content });
  expect(await full(events.find((e) => e.body.t === 'text.snapshot')!.itemId!)).toEqual({ found: true, result: '最后一行' });
  const diff = await readObservedItemDiff('pi', path, { nativeId, path: join(cwd, 'a.ts'), cwd });
  expect(diff.entries).toHaveLength(1);
  expect(diff.entries![0]).toMatchObject({ turnId: first.turnId, itemId: 'n:' + key + ':' + digest(':ok'), patch: { added: 1, removed: 2 } });
  expect((await readObservedItemDiff('pi', path, { nativeId, itemId: 'n:' + key + ':' + digest(':failed') })).found).toBe(false);
  expect((await readObservedItemDiff('pi', path, { nativeId, path: 'b.ts', cwd })).found).toBe(false);
});

it('reads indexed Gemini documents without materializing hidden parts or arbitrary tool arguments', async () => {
  const cwd = temp(),
    path = join(cwd, 'session.json'),
    nativeId = 'gem1';
  const messages = [
    { type: 'user', content: 'show me' },
    {
      type: 'gemini',
      content: [
        { type: 'text', text: 'visible' },
        { hidden: true, text: 'hidden' },
      ],
      toolCalls: [
        { name: 'run_shell_command', status: 'success', args: { command: 'echo hi', env: { extra: 'omitted' } }, result: 'hi' },
        {
          name: 'apply_patch',
          status: 'success',
          args: { patchText: '*** Begin Patch\n*** Add File: a.ts\n+one\n*** Update File: b.ts\n@@\n-before\n+after\n*** End Patch' },
        },
      ],
    },
  ];
  writeFileSync(path, JSON.stringify({ messages }));
  const key = 'n:' + fileKeyOf(nativeId, path) + ':';
  const read = (k: string) => readObservedItemFull('gemini', path, { nativeId, itemId: key + digest(':' + k) });
  expect(await read('i0:user')).toEqual({ found: true, input: 'show me' });
  expect(await read('i1:text')).toEqual({ found: true, result: 'visible' });
  expect(await read('i1:call:0')).toEqual({ found: true, result: 'hi', input: 'echo hi' });
  const found = await readObservedItemDiff('gemini', path, { nativeId, itemId: key + digest(':i1:call:1') });
  expect(found.files).toMatchObject([
    { path: 'a.ts', op: 'create', added: 1 },
    { path: 'b.ts', added: 1, removed: 1 },
  ]);
});
