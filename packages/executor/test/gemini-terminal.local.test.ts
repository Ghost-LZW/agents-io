import { appendFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { fileKeyOf } from '../src/observe/discover.js';
import { answerGemini, geminiForm, geminiMenu } from '../src/observe/gemini-forms.js';
import { readObservedItemFull } from '../src/observe/item-full.js';
import { NativeCatalog } from '../src/observe/native-history.js';
import { type NativeRecord, RecordDecoder } from '../src/observe/native-records.js';
import { NativeTail, type NativePosition } from '../src/observe/native-tail.js';
import type { InputPane } from '../src/observe/pane.js';
import { NativeParser, nativeInputLine } from '../src/observe/parse-native.js';
import { readMenu, readScreen, typeableBox } from '../src/observe/screen.js';
import { readItemChildren } from '../src/observe/subagents.js';
import { tmp } from './observe/helpers.js';

const scratch: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const header = { sessionId: 'parent', projectHash: 'hash', kind: 'main' };
const user = (id: string, text: string) => ({ id, type: 'user', content: [{ text }] });
const assistant = (id: string, content: string, toolCalls?: object[]) => ({ id, type: 'gemini', content, toolCalls });
const hint = (body: string) => 'User steering update:\n<user_input>\n' + body + '\n</user_input>\nInternal instruction: PRIVATE';
const lines = (...rows: object[]) => rows.map((v) => JSON.stringify(v) + '\n').join('');
function fixture(...rows: object[]) {
  const home = tmp();
  scratch.push(home);
  const cwd = join(home, 'work');
  const file = join(home, '.gemini/tmp/work/chats/session-test.jsonl');
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(join(cwd, '.gemini'), { recursive: true });
  writeFileSync(file, lines({ ...header, cwd }, ...rows));
  const open = (prior?: NativePosition) => {
    const parser = new NativeParser(fileKeyOf(header.sessionId, file));
    const tail = new NativeTail('gemini', file);
    tail.open(20, prior, (r) => parser.prime(r));
    let position: NativePosition | undefined;
    const poll = () => {
      const events: HarnessEvent[] = [];
      for (const l of tail.poll().lines) {
        const skip = tail.begin(l.value as NativeRecord, l.offset);
        for (const [n, e] of parser.line(l.value).entries()) {
          const next = tail.position(skip !== undefined);
          if (n < (skip ?? 0)) continue;
          events.push(e);
          position = next;
        }
      }
      return events;
    };
    return { tail, poll, parser, cursor: () => position };
  };
  return { file, home, cwd, open, append: (...r: object[]) => appendFileSync(file, lines(...r)) };
}

describe('Gemini CLI recording', () => {
  it('uses the effective per-project steering setting only for bound panes', () => {
    const { home, cwd } = fixture();
    const config = (dir: string, modelSteering: boolean) =>
      writeFileSync(join(dir, '.gemini/settings.json'), JSON.stringify({ experimental: { modelSteering } }));
    const catalog = new NativeCatalog(home, {});
    const read = () => catalog.find('gemini', 'parent', { kind: 'gemini', owner: 'pid:1:123', startSec: 123, cwd });
    expect(read()?.steer).toBeUndefined();
    config(home, true);
    expect(read()?.steer).toBe(true);
    expect(catalog.find('gemini', 'parent')?.steer).toBeUndefined();
    config(cwd, false);
    expect(read()?.steer).toBeUndefined();
  });
  it('keeps tool-bound hints inside the original turn and gives a late hint its own turn', () => {
    vi.useFakeTimers();
    const f = fixture(user('1', 'hello'));
    const { poll, tail, cursor } = f.open();
    const live = poll();
    const call = { id: 'read-1', name: 'read_file', args: { file_path: 'file.txt' } };
    f.append(assistant('2', 'looking'));
    live.push(...poll());
    expect(tail.waitingForTools).toBe(true);
    f.append(assistant('2', 'looking', [{ ...call, status: 'scheduled' }]));
    live.push(...poll());
    expect(tail.waitingForTools).toBe(false);
    const reply = { functionResponse: { id: call.id, response: { output: '🌍' } } };
    f.append(
      assistant('2', 'looking', [{ ...call, status: 'success', result: [reply] }]),
      { type: 'user', id: '3', content: [{ text: hint('also check') }, reply] },
      assistant('4', 'done'),
    );
    live.push(...poll());
    expect(live.some((e) => e.body.t === 'turn.completed')).toBe(false);
    vi.advanceTimersByTime(300);
    live.push(...poll());
    f.append(user('5', hint('one more')), { type: 'info', content: 'Request cancelled.' });
    live.push(...poll());
    const starts = live.filter((e) => e.body.t === 'turn.started');
    expect(starts).toHaveLength(2);
    const prompts = live.flatMap((e) =>
      e.body.t === 'item.completed' && e.body.item.type === 'user_message' ? [[e.body.item.inputSummary, e.turnId]] : [],
    );
    expect(prompts).toEqual([
      ['hello', starts[0]!.turnId],
      ['also check', starts[0]!.turnId],
      ['one more', starts[1]!.turnId],
    ]);
    expect(live.flatMap((e) => (e.body.t === 'turn.completed' ? [e.body.status] : []))).toEqual(['completed', 'interrupted']);
    expect(JSON.stringify(live)).not.toContain('PRIVATE');
    expect(f.open(cursor()).poll()).toEqual([]);
    const d = new RecordDecoder('gemini');
    expect(d.decode(user('6', 'also check'), 'u')[0]?.steering).toBeUndefined();
    expect(d.decode(user('7', hint('also check')), 'u')[0]?.steering).toBe(true);
  });
  it('does not confuse shell denials with tool success or display the SDK shell wrapper', () => {
    const shell = (response: object, status: string) =>
      new RecordDecoder('gemini')
        .decode(assistant('a', '', [{ id: 'c', name: 'run_shell_command', status, result: [{ functionResponse: { id: 'c', response } }] }]), 'a')
        .find((r) => r.k === 'tool');
    expect(shell({ output: '<untrusted_context>\nOutput: 1234\nProcess Group PGID: 15\n</untrusted_context>' }, 'success')?.text).toBe('1234');
    expect(shell({ error: '[Operation Cancelled] Reason: User denied execution.' }, 'cancelled')).toMatchObject({ declined: true });
  });

  it.each(['GOAL', 'ERROR_NO_COMPLETE_TASK_CALL', 'MAX_TURNS'])('follows the linked child and respects termination %s', async (terminateReason) => {
    const tool = {
      name: 'invoke_agent',
      args: { prompt: 'Inspect fixture', agent_name: 'investigator' },
      id: 'call',
      agentId: 'worker',
      status: 'success',
      resultDisplay: { isSubagentProgress: true, terminateReason, result: 'result' },
    };
    const f = fixture(user('1', 'please check'), assistant('2', '', [tool]), assistant('3', 'done'));
    const path = join(dirname(f.file), 'parent', 'worker.jsonl');
    mkdirSync(dirname(path));
    const child = (projectHash: string) =>
      writeFileSync(
        path,
        lines(
          { kind: 'subagent', sessionId: 'worker', projectHash },
          user('internal', 'PRIVATE'),
          assistant('a', '', [
            {
              id: 'r',
              name: 'read_file',
              args: { file_path: 'test.txt' },
              status: 'success',
              result: [{ functionResponse: { id: 'r', response: { output: '🌍' } } }],
            },
          ]),
          assistant('b', 'child response'),
        ),
      );
    child('hash');
    const agent = f
      .open()
      .poll()
      .flatMap((e) => (e.body.t === 'item.completed' && e.body.item.type === 'subagent' ? [e.body.item] : []))[0]!;
    expect(agent.status).toBe(terminateReason === 'GOAL' ? 'completed' : 'failed');
    const read = () => readItemChildren('gemini', f.file, agent.itemId, () => undefined, undefined, true);
    const result = await read();
    expect(result.items[0]?.inputSummary).toBe('Inspect fixture');
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    const file = result.items.find((i) => i.title === 'test.txt')!;
    expect((await readObservedItemFull('gemini', f.file, { nativeId: 'parent', itemId: file.itemId })).result).toBe('🌍');
    child('other');
    expect(JSON.stringify(await read())).not.toContain('test.txt');
  });
  it.each([false, true])('settles the original command across a later turn, notification %s', async (notify) => {
    const f = fixture(user('1', 'start'));
    const dir = join(f.home, '.gemini/tmp/background-processes');
    const pid = 99999999;
    const name = join(dir, 'background-' + pid + '.log');
    mkdirSync(dir);
    writeFileSync(name, 'delayed\n');
    const ack = 'Command moved to background (PID: ' + pid + '). Output hidden. Press Ctrl+B to view.';
    const launch = (id: string) =>
      assistant('launch' + id, '', [
        {
          id,
          name: 'run_shell_command',
          args: { command: 'delayed', is_background: true },
          timestamp: new Date().toISOString(),
          status: 'success',
          resultDisplay: ack,
          result: [{ functionResponse: { id, response: { output: '<untrusted_context>\n' + ack + '\n</untrusted_context>' } } }],
        },
      ]);
    const wake = {
      ...user(
        'u',
        hint(
          '<output> [Background command completed successfully. Output saved to /not-a-real-path/background-processes/background-' +
            pid +
            '.log] shortened </output>',
        ),
      ),
      timestamp: new Date().toISOString(),
    };
    f.append(launch('one'), assistant('2', 'launched'), user('3', 'more'), assistant('4', 'next'));
    if (notify) f.append({ ...wake, timestamp: new Date().toISOString() }, assistant('5', 'finished'));
    const first = f.open();
    const events = first.poll();
    const jobs = events.filter((e) => e.body.t === 'item.completed' && e.body.item.execution?.background);
    expect(jobs).toHaveLength(2);
    expect(jobs.map((e) => e.turnId)).toEqual([events[0]?.turnId, events[0]?.turnId]);
    expect(jobs[0]!.itemId).toBe(jobs[1]!.itemId);
    expect(jobs[1]!.body).toMatchObject({ item: { execution: { run: 'completed' }, result: { preview: 'delayed\n' } } });
    expect(events.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'user_message')).toHaveLength(2);
    if (notify) {
      expect(events.filter((e) => e.body.t === 'turn.started').at(-1)?.body).toMatchObject({ initiator: 'harness' });
      expect(nativeInputLine(new RecordDecoder('gemini').decode(wake, 'answer')[0])).toBeUndefined();
    }
    const full = () => readObservedItemFull('gemini', f.file, { nativeId: 'parent', itemId: jobs[0]!.itemId! });
    expect(await full()).toMatchObject({ input: 'delayed', result: 'delayed\n' });
    f.append(user('later', 'one more'), assistant('6', 'ok'));
    const after = f.open();
    after.poll();
    expect(f.open(after.cursor()).poll()).toEqual([]);
    rmSync(name);
    const outside = join(f.home, 'another.log');
    writeFileSync(outside, 'PRIVATE');
    symlinkSync(outside, name);
    expect(JSON.stringify(await full())).not.toContain('PRIVATE');
  });
});

const editor = (input: string) => ['────────', ' > ' + input, '────────', 'workspace (/directory) sandbox /model', 'work no sandbox gemini'].join('\n');
const box = (...rows: string[]) => ['╭──────────╮', ...rows.map((s) => '│ ' + s + ' │'), '╰──────────╯'].join('\r\n');
const choice = { question: 'Pick a fruit', header: 'Fruit', type: 'choice', options: [{ label: 'Mango' }, { label: 'Pear' }] };
const text = { question: 'Which color?', header: 'Color', type: 'text', placeholder: 'Color name' };
const select = 'Enter to select · ↑/↓ to navigate · Esc to cancel';
const submit = 'Enter to submit · Tab/Shift+Tab to switch questions · Esc to cancel';
function answer(raw: object[], answers: Record<string, string[]>, screens: string[], keys: string[]) {
  const form = geminiForm('ask', raw)!;
  const pane = { read: async () => screens[keys.length], holds: async () => true, key: async () => true, paste: async () => true } as unknown as InputPane;
  return answerGemini({ pane, form, decision: { kind: 'answer', answers }, valid: () => true, journal: (k) => keys.push(k), pollMs: 1, settleMs: 8 });
}
describe('Gemini terminal interaction', () => {
  it('recognizes a working editor only with the live cancel cue and keeps the full draft', () => {
    const placeholder = '  Type your message or @path/to/file';
    expect(readScreen('gemini', editor(placeholder))).toEqual({ kind: 'idle', box: '' });
    const writing = (input: string) => 'Computing (esc to cancel)\n────────\nShift+Tab to accept edits\n' + editor(input);
    expect(readScreen('gemini', writing(placeholder))).toEqual({ kind: 'working' });
    expect(typeableBox('gemini', writing('注意\n   另一行'))?.box).toBe('注意\n另一行');
    expect(typeableBox('gemini', editor(placeholder))).toEqual({ kind: 'idle', box: '' });
    expect(typeableBox('gemini', writing(placeholder) + '\n' + box('Answer Questions', select))).toBeUndefined();
  });
  it('distinguishes command and edit permissions from old scrollback and external editors', () => {
    const shell = box('? Shell print', 'Allow execution of [Shell]?', '● 1. Allow once', '2. Allow for this session', '3. No, suggest changes (esc)');
    const write = box(
      '? WriteFile file.txt',
      'Apply this change?',
      '1. Allow once',
      '● 2. Allow for this session',
      '3. Modify with external editor',
      '4. No, suggest changes (esc)',
    );
    expect(readMenu('gemini', shell)).toMatchObject({ kind: 'permission', target: 'command', denyKey: 'escape' });
    const menu = readMenu('gemini', write)!;
    expect(menu).toMatchObject({ target: 'file', cursor: 2 });
    expect(menu.options.map((o) => o.n)).toEqual([1, 2, 4]);
    expect(readMenu('gemini', shell + '\n' + editor('draft'))).toBeUndefined();
    expect(readMenu('gemini', shell.replace('Allow once', 'Unknown'))).toBeUndefined();
  });
  it('recognizes the double space before Done after a single multi-select question scrolls', async () => {
    const page = (cursor: number, selected = false) =>
      box(
        'Answer Questions',
        'Pick a fruit',
        '(Select all that apply)',
        '▲',
        ...['1. [ ] Mango', '2. [' + (selected ? 'x' : ' ') + '] Pear', '3. [ ] All of the above', '4. [ ] Enter a custom value', ' Done']
          .map((s, i) => (i + 1 === cursor ? '● ' + s : s))
          .slice(cursor === 5 ? 2 : 0),
        '▼',
        select,
      );
    const q = { ...choice, multiSelect: true };
    const keys: string[] = [];
    expect(geminiMenu(page(5, true), geminiForm('f', [q]))?.cursor).toBe(5);
    await answer([q], { q0: ['Pear'] }, [page(1), page(2), page(2, true), page(3, true), page(4, true), page(5, true)], keys);
    expect(keys).toEqual(['down', 'enter', 'down', 'down', 'down', 'enter']);
  });
  it('checks the grouped answer review and leaves an existing text draft alone', async () => {
    const tabs = '← ✓ Fruit │ □ Color │ ≡ Review →';
    const form = (...rows: string[]) => box('Answer Questions', tabs, ...rows);
    const fruit = form('Pick a fruit', '● 1. Mango', '2. Pear', select);
    const color = (value: string) => form('Which color?', '> ' + value, submit);
    const review = (value: string) => form('Review your answers:', 'Fruit → Mango', 'Color → ' + value, submit);
    const run = (pages: string[], keys: string[]) => answer([choice, text], { q0: ['Mango'], q1: ['紫色'] }, [fruit, ...pages], keys);
    const keys: string[] = [];
    await run([color('Color name'), color('紫色'), review('紫色')], keys);
    expect(keys).toEqual(['enter', 'paste', 'enter', 'enter']);
    await expect(run([color('existing')], [])).rejects.toThrow('draft');
    await expect(run([color('Color name'), color('紫色'), review('blue')], [])).rejects.toThrow('review');
  });
});
