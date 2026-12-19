import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { Journal } from '../../src/journal.js';
import { PaneInput, type InputStep, type StageAttachmentFn } from '../../src/observe/input.js';
import { codexInputLine, CodexTranscriptParser } from '../../src/observe/parse-codex.js';
import { readCodexScreen, typeableBox, visibleTail } from '../../src/observe/screen.js';
import { bid, input as message, run, tmp } from '../helpers.js';

const spinner = '• Working (3s • esc to interrupt)';
const footer = '  sample-model medium · ~/work/app';
const composer = (text = 'Ask Codex to do anything') => [spinner, `› ${text.replaceAll('\n', '\n  ')}`, footer, '  tab to queue message'].join('\n');
const prompt = (text: string, id: string, turn = 'active') => ({ type: 'item_completed', turn_id: turn, item: { type: 'UserMessage', id, content: [{ type: 'text', text }] } });

function fixture(receiptMs = 150, opened = true, stageAttachment?: StageAttachmentFn) {
  const parser = new CodexTranscriptParser({ fileKey: 'synthetic' });
  const events: HarnessEvent[] = [];
  const steps: InputStep[] = [];
  const state = { screen: composer(), status: 'working' as 'working' | 'blocked' | 'idle', offset: 0, holds: true };
  const paste = vi.fn(async (text: string) => {
    state.screen = composer(text);
    return true;
  });
  const enter = vi.fn(async () => true);
  const input = new PaneInput({
    kind: 'codex',
    inputLine: codexInputLine,
    ...(stageAttachment && { stageAttachment }),
    rolloutOffset: () => state.offset,
    pane: () => ({ where: () => 'fake', read: async lines => visibleTail(state.screen, lines).join('\n'), status: async () => state.status, holds: async () => state.holds, paste, enter, key: async () => true }),
    step: step => steps.push(step),
    emit: batch => events.push(...batch),
    pace: { delayMs: [5, 5, 5], receiptMs, resumeMs: receiptMs, unknownRetries: 0 },
  });
  const line = (payload: object, offset = state.offset++, type = 'event_msg') => {
    const value = { type, payload };
    events.push(...input.lineEvents(value, offset, parser.line(value)));
  };
  if (opened) {
    line({ type: 'task_started', turn_id: 'active' });
    line(prompt('original', 'first'));
  }
  events.length = 0;
  const start = (text: string, id = 'ahead') => input.start(id, [message(`in-${id}`, text)], state.offset);
  const submitted = async (count = 1) => vi.waitFor(() => expect(enter).toHaveBeenCalledTimes(count), { interval: 5 });
  const consumed = () => events.filter(event => event.body.t === 'input.consumed').map(event => event.body);
  return { state, events, steps, paste, enter, input, line, start, submitted, consumed };
}

describe('Codex 0.177.1 tall idle paste', () => {
  const rows = Array.from({ length: 10 }, (_, num) => [
    `段落${num} 混合 ASCII 示例内容`, `> 引用${num} Sample quoted text`, '> 第二行 CJK 测试 example', '',
  ]).flat().concat('done');
  const text = rows.join('\n');
  const rule = '─'.repeat(100);
  const frame = (body: string[]) => [rule, `\x1b[1m›\x1b[0m ${body.join('\n  ')}`, rule, footer, '  ⚠ 1 warning · f2 to view'].join('\n');
  const pasted = async (body = rows) => {
    const test = fixture(8000, false);
    test.state.status = 'idle';
    test.state.screen = frame(['']);
    await test.start(body.join('\n'));
    test.state.screen = frame(body);
    return test;
  };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([37, 38, 41, 45])('proves the entire visible %i-row paste without changing general screen classification', async count => {
    const body = [...rows, ...rows].slice(0, count - 1).concat('done');
    const test = await pasted(body);
    expect(readCodexScreen(test.state.screen).kind).toBe(count === 37 ? 'idle' : 'unknown');
    await vi.advanceTimersByTimeAsync(5);
    expect(test.enter).toHaveBeenCalledTimes(1);
    expect(test.paste).toHaveBeenCalledTimes(1);
    test.input.close();
  });

  it('never re-enters an extended proof on a later length-only match', async () => {
    const test = await pasted();
    await vi.advanceTimersByTimeAsync(5);
    test.state.screen = frame([`[Pasted Content ${text.length} chars]`]);
    await vi.advanceTimersByTimeAsync(15000);
    expect(test.enter).toHaveBeenCalledTimes(1);
    expect(test.paste).toHaveBeenCalledTimes(1);
    test.input.close();
  });

  it.each(['24 rows', 'suffix', 'edited', 'extra', 'missing rule', 'no footer', 'dialog', 'pending', 'working', 'blocked', 'replaced', 'transition', 'other input', 'rewrite', 'exit', 'cleared'])('does not enter: %s', async change => {
    const test = await pasted();
    const { state } = test;
    if (change === '24 rows') state.screen = `\n${rule}\n› ${rows.slice(20).join('\n  ')}\n${rule}`;
    if (change === 'suffix') state.screen = frame(rows.slice(4));
    if (change === 'edited') state.screen = frame(rows).replace('引用0', '引用X');
    if (change === 'extra') state.screen = frame(['my draft', ...rows]);
    if (change === 'missing rule') state.screen = frame(rows).slice(rule.length);
    if (change === 'no footer') state.screen = frame(rows).split(footer)[0]!;
    if (change === 'dialog') state.screen += '\n  Press enter to confirm';
    if (change === 'pending') state.screen += '\n  ⇧← pending question';
    if (change === 'working') state.screen = `${spinner}\n${state.screen}`;
    if (change === 'blocked') state.status = 'blocked';
    if (change === 'replaced') state.holds = false;
    if (change === 'transition') test.line({ type: 'task_started', turn_id: 'terminal' });
    if (change === 'other input') test.line({ type: 'user_message', message: 'mine' });
    if (change === 'rewrite') test.input.rolloutRewritten(false);
    if (change === 'exit') test.input.exited('fake');
    if (change === 'cleared') test.input.cleared('fake', 'switched');
    await vi.advanceTimersByTimeAsync(15000);
    expect(test.enter).not.toHaveBeenCalled();
    expect(test.paste).toHaveBeenCalledTimes(1);
    test.line(prompt(text, 'late', 'terminal'));
    expect(test.consumed()).toEqual([]);
    test.input.close();
  });
});

describe('Codex working composer #IN-11', () => {
  describe('submitted during a long tool', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    const submit = async (text: string) => {
      const test = fixture(8000);
      await test.start(text);
      await vi.advanceTimersByTimeAsync(5);
      expect(test.enter).toHaveBeenCalledTimes(1);
      test.state.screen = `${spinner}\nMessages to be submitted after next tool call\n↳ ${text}`;
      return test;
    };

    it.each([false, true])('keeps an image with its caption while steering beside a sidebar (focus moved: %s)', async moved => {
      const path = '/workspace/session-files/attachments/' + 'a'.repeat(56) + '/screenshot.png';
      const stage = vi.fn(async () => ({ path, mime: 'image/png' }));
      const test = fixture(8000, true, stage);
      const frame = (rows: string[], focused: boolean) =>
        [spinner, ...rows, footer, '  tab to queue message'].map((row, i) =>
          row.padEnd(90) + '│' + (i === rows.length + 2 ? focused ? ' enter open · esc back' : ' ⌃x s focus sidebar' : ''),
        ).join('\n');
      test.state.screen = frame(['›'], false);
      const msg = message('in-ahead', 'look at this');
      msg.content.push({ type: 'image', ref: 'sha256:' + 'a'.repeat(64), mime: 'image/png' });
      await test.input.start('ahead', [msg], test.state.offset);
      const note = '[Attached image (image/png): ' + path + ']';
      const text = 'look at this\n\n' + note;
      expect(stage).toHaveBeenCalledTimes(1);
      expect(test.paste).toHaveBeenCalledWith(text);
      test.state.screen = frame(['› look at this', '', '  ' + note.slice(0, 74), '  ' + note.slice(74)], moved);
      await vi.advanceTimersByTimeAsync(5);
      expect(test.enter).toHaveBeenCalledTimes(moved ? 0 : 1);
      if (!moved) {
        test.line(prompt('look at this', 'caption-only'));
        expect(test.consumed()).toHaveLength(0);
        test.line(prompt(text, 'image-and-caption'));
        expect(test.consumed()).toHaveLength(1);
      }
      test.input.close();
    });

    it.each(['Pursuing goal (7s)', 'Goal achieved (6h 36m)', 'Goal unmet (2m 1s)', 'Goal paused (/goal resume)', 'Goal stalled (/goal resume)', 'Goal hit usage limits (/goal resume)', 'Goal abandoned'])('submits once when Tab shares a row with %s', async goal => {
      const test = fixture();
      const text = '现在立即发送消息。';
      const bar = '  \x1b[1mtab\x1b[0m to queue message' + ' '.repeat(142) + '\x1b[38;5;5m' + goal + '\x1b[0m';
      const shade = (s: string) => '\x1b[48;2;65;69;76m' + s.padEnd(210) + '\x1b[0m';
      const frame = (value: string, hints: string) => [spinner, shade(''), shade('› ' + value), shade(''), footer, hints].join('\n');
      test.state.screen = frame('', '  ← for agents · ? for shortcuts       ' + goal + ' · ⚠ 1 warning · f2 to view');
      await test.start(text);
      test.state.screen = frame(text, bar);
      await vi.advanceTimersByTimeAsync(5);
      expect(test.steps.map(s => s.step)).toEqual(['intent', 'pasted', 'entered']);
      expect(test.consumed()).toEqual([]);
      test.line(prompt(text, 'receipt'));
      await vi.advanceTimersByTimeAsync(9000);
      expect(test.enter).toHaveBeenCalledTimes(1);
      expect(test.paste).toHaveBeenCalledTimes(1);
      expect(test.consumed()).toHaveLength(1);
    });

    it.each(['Goal achieved (6h)  Press enter to confirm', 'Pursuing goal (1m)  unknown', 'Goal paused (/goal resume) │ other', 'Goal unknown'])('does not submit under unrecognised queue text: %s', async tail => {
      const test = fixture();
      await test.start('example');
      test.state.screen = composer('example') + '          ' + tail;
      await vi.advanceTimersByTimeAsync(5);
      expect(test.enter).not.toHaveBeenCalled();
    });

    it('recognises a delimited composer when Tab is the only visible hint', () => {
      const rule = '─'.repeat(60);
      const frame = [spinner, rule, '› new input', rule, '  tab to queue message'].join('\n');
      expect(typeableBox('codex', frame)?.box).toBe('new input');
      expect(typeableBox('codex', frame.replaceAll(rule, ''))).toBeUndefined();
    });

    it.each(['check this', '> first\n> second\ncheck this', '/compact/logs/ check this'])('waits for the rollout, not the queue banner: %s', async text => {
      const test = await submit(text);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(test.events).toEqual([]);
      expect(test.input.busy).toBe(true);
      test.line({ type: 'item_completed', turn_id: 'active', item: { type: 'CommandExecution', id: 'tool', status: 'completed' } });
      test.line({ type: 'token_count' });
      expect(test.consumed()).toEqual([]);
      test.line(prompt(text, 'receipt'));
      test.line({ type: 'user_message', message: text });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(test.consumed()).toHaveLength(1);
      expect(test.events.filter(event => event.body.t === 'item.completed' && event.body.item.type === 'user_message')).toEqual([]);
      expect(test.events.filter(event => event.body.t === 'turn.completed').map(event => event.body)).toEqual([{ t: 'turn.completed', turnId: 'ahead', status: 'completed' }]);
      expect(test.enter).toHaveBeenCalledTimes(1);
      expect(test.paste).toHaveBeenCalledTimes(1);
    });

    it('expires even if the original task keeps producing events without a receipt', async () => {
      const test = await submit('missing');
      for (let minute = 0; minute < 8; minute += 1) {
        await vi.advanceTimersByTimeAsync(60_000);
        test.line({ type: 'token_count' });
        expect(test.input.busy).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(test.input.busy).toBe(false);
      expect(test.events.at(-1)).toMatchObject({ body: { turnId: 'ahead', status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false } }, native: { input: { state: 'unconfirmed' } } });
      test.line(prompt('missing', 'late'));
      expect(test.consumed()).toEqual([]);
      expect(test.enter).toHaveBeenCalledTimes(1);
      expect(test.paste).toHaveBeenCalledTimes(1);
    });

    it('maps a delayed steer only at the immediately following opening', async () => {
      const test = await submit('handoff');
      await vi.advanceTimersByTimeAsync(12_000);
      test.line({ type: 'task_complete', turn_id: 'active' });
      await vi.advanceTimersByTimeAsync(7000);
      test.line({ type: 'task_started', turn_id: 'next' });
      test.line({ type: 'token_count' });
      expect(test.consumed()).toEqual([]);
      test.line(prompt('handoff', 'next-item', 'next'));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(test.input.hostOf('o:next')).toBe('ahead');
      expect(test.consumed()).toHaveLength(1);
      expect(test.events.filter(event => event.body.t === 'turn.completed').map(event => event.turnId)).toEqual(['o:active']);
      expect(test.enter).toHaveBeenCalledTimes(1);
    });

    it.each(['task_complete', 'turn_aborted'])('allows only a short opening window after %s', async type => {
      const test = await submit('lost');
      await vi.advanceTimersByTimeAsync(12_000);
      test.line({ type, turn_id: 'active' });
      expect(test.input.busy).toBe(true);
      await vi.advanceTimersByTimeAsync(8000);
      expect(test.input.busy).toBe(false);
      expect(test.events.at(-1)?.body).toMatchObject({ turnId: 'ahead', status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false } });
      test.line({ type: 'task_started', turn_id: 'later' });
      test.line(prompt('lost', 'later', 'later'));
      expect(test.consumed()).toEqual([]);
      expect(test.enter).toHaveBeenCalledTimes(1);
    });

    it.each(['close', 'rotation', 'exit'])('cancels the wait once on %s', async reason => {
      const test = await submit('cancel');
      await vi.advanceTimersByTimeAsync(12_000);
      expect(test.input.busy).toBe(true);
      if (reason === 'close') test.input.close();
      if (reason === 'rotation') test.input.rolloutRewritten(false);
      if (reason === 'exit') test.input.exited('fake');
      expect(test.input.busy).toBe(false);
      test.line(prompt('cancel', 'late'));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(test.events.filter(event => event.turnId === 'ahead').map(event => event.body)).toEqual([expect.objectContaining({ t: 'turn.completed', status: 'ambiguous' })]);
      expect(test.enter).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])('replays an entered steer without renewing its budget: receipt=%s', async received => {
      const test = await submit('reconnect');
      const intent = test.steps.find(step => step.step === 'intent')!;
      await vi.advanceTimersByTimeAsync(480_000);
      expect(test.input.busy).toBe(true);
      test.input.close();
      const replay = fixture(8000, false);
      replay.input.resume([{ ...intent, step: 'entered' }]);
      replay.line({ type: 'task_started', turn_id: 'active' });
      replay.line(prompt('original', 'first'));
      await vi.advanceTimersByTimeAsync(12_000);
      replay.line(prompt('reconnect', 'stale'), 1);
      expect(replay.input.busy).toBe(true);
      if (received) replay.line(prompt('reconnect', 'fresh'));
      await vi.advanceTimersByTimeAsync(48_000);
      expect(replay.input.busy).toBe(false);
      expect(replay.events.at(-1)?.body).toMatchObject({ t: 'turn.completed', turnId: 'ahead', status: received ? 'completed' : 'ambiguous' });
      expect(replay.consumed()).toHaveLength(received ? 1 : 0);
      expect(replay.enter).not.toHaveBeenCalled();
      expect(replay.paste).not.toHaveBeenCalled();
    });
  });

  it('refuses drafts, commands, unknown screens, and contradictory busy state before typing', async () => {
    for (const [screen, text] of [[composer('draft'), 'hi'], [composer(), '/compact'], [composer(), '/'], ['unknown', 'hi'], [`›\n${footer}`, 'hi']] as const) {
      const test = fixture();
      test.state.screen = screen;
      await expect(test.start(text)).rejects.toMatchObject({ code: 'agent_blocked' });
      expect(test.steps).toEqual([]);
      expect(test.paste).not.toHaveBeenCalled();
    }
  });

  it.each(['draft', 'overlay', 'blocked', 'missing spinner', 'new turn'])('rechecks before Enter: %s after paste', async change => {
    const test = fixture();
    await test.start('hello');
    if (change === 'draft') test.state.screen = composer('hello extra');
    if (change === 'overlay') test.state.screen += '\n  esc to dismiss';
    if (change === 'blocked') test.state.status = 'blocked';
    if (change === 'missing spinner') test.state.screen = `› hello\n${footer}`;
    if (change === 'new turn') {
      test.line({ type: 'task_started', turn_id: 'changed' });
      test.line(prompt('other', 'other', 'changed'));
    }
    await vi.waitFor(() => expect(test.input.busy).toBe(false));
    expect(test.events.at(-1)?.body).toMatchObject({ t: 'turn.completed', turnId: 'ahead', status: 'failed', error: { retryable: false } });
    expect(test.enter).not.toHaveBeenCalled();
  });

  it('maps the following real task when the old turn ends first', async () => {
    const test = fixture();
    await test.start('next');
    await test.submitted();
    test.line({ type: 'task_complete', turn_id: 'active' });
    test.line(prompt('next', 'late', 'active'));
    expect(test.events.map(event => event.body.t)).toEqual(['turn.completed']);
    test.line({ type: 'task_started', turn_id: 'new' });
    test.line({ type: 'task_complete', turn_id: 'active' });
    test.line(prompt('next', 'new-message', 'new'));
    expect(test.events.filter(event => event.body.t === 'turn.started').map(event => event.body)).toEqual([expect.objectContaining({ turnId: 'ahead', initiator: 'host', nativeTurnId: 'new' })]);
    expect(test.consumed()).toHaveLength(1);
    expect(test.events.filter(event => event.body.t === 'turn.completed').map(event => event.turnId)).toEqual(['o:active']);
    test.line({ type: 'task_complete', turn_id: 'new' });
    expect(test.events.at(-1)?.turnId).toBe('ahead');
  });

  it('does not accept matching text replayed by a rewritten rollout', async () => {
    const test = fixture();
    await test.start('check');
    await test.submitted();
    test.input.rolloutRewritten(true);
    test.line({ type: 'task_started', turn_id: 'active' });
    test.line(prompt('check', 'copy'));
    expect(test.consumed()).toEqual([]);
    expect(test.events[0]?.body).toMatchObject({ t: 'turn.completed', turnId: 'ahead', status: 'ambiguous' });
    expect(test.enter).toHaveBeenCalledTimes(1);
  });

  it('never retries an ambiguous Enter or claims late text on another turn', async () => {
    const test = fixture();
    await test.start('ambiguous');
    await test.submitted();
    test.line({ type: 'task_complete', turn_id: 'active' });
    test.line({ type: 'task_started', turn_id: 'different' });
    test.line(prompt('other', 'other', 'different'));
    expect(test.input.busy).toBe(false);
    test.line(prompt('ambiguous', 'not-ours', 'different'));
    test.line(prompt('ambiguous', 'stale', 'active'));
    expect(test.events.filter(event => event.turnId === 'ahead').map(event => event.body)).toEqual([expect.objectContaining({ t: 'turn.completed', status: 'ambiguous', error: expect.objectContaining({ code: 'delivery_unconfirmed', retryable: false }) })]);
    expect(test.consumed()).toEqual([]);
    expect(test.enter).toHaveBeenCalledTimes(1);
    expect(test.paste).toHaveBeenCalledTimes(1);
  });

  it('resumes only the entered receipt past the journaled watermark; never types again', async () => {
    const test = fixture();
    const text = `${'prefix '.repeat(15)}\nmatch`;
    await test.start(text);
    test.line(prompt(text, 'pre-enter'));
    await test.submitted();
    test.input.close();
    const dir = tmp('steer-journal-');
    const binding = bid('c');
    try {
      const journal = Journal.open(dir);
      journal.append({ k: 'bind', bid: binding, esid: `e_${'c'.repeat(26)}`, gen: 1, he: 1, harness: 'codex', open: { harness: 'codex', run } });
      for (const step of test.steps) journal.append({ k: 'input', bid: binding, ...step }, true);
      journal.close();
      const reopened = Journal.open(dir);
      const saved = reopened.bindings.get(binding)!.inputs.get('ahead')!;
      reopened.close();
      expect(saved).toMatchObject({ offset: 3, step: 'entered', steer: { turn: 'o:active' } });
      for (const step of ['pasted', 'entered'] as const) {
        const replay = fixture();
        replay.input.resume([{ ...saved, step }]);
        replay.line(prompt(text, 'pre-enter'));
        replay.line(prompt(`${text} other`, 'not-matching'));
        expect(replay.consumed()).toEqual([]);
        replay.line(prompt(text, 'fresh'));
        replay.line(prompt(text, 'fresh'));
        expect(replay.consumed()).toHaveLength(step === 'entered' ? 1 : 0);
        expect(replay.paste).not.toHaveBeenCalled();
        expect(replay.enter).not.toHaveBeenCalled();
        replay.input.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires a clean composer, not a spinner, side panel, menu, approval, question or overlay', () => {
    expect(typeableBox('codex', composer())?.box).toBe('');
    expect(typeableBox('codex', composer('a draft'))?.box).toBe('a draft');
    const side = composer().split('\n').map(row => row.padEnd(60) + '│').join('\n');
    for (const screen of [spinner, side, `${composer()}\n  esc to cancel`, `${composer()}\n  unknown popup`, ...['Select Model', 'Would you like to run a command?', 'Question 1/1', '› 1. Yes', 'T R A N S C R I P T', '⇧← pending question'].map(title => `${title}\n${composer()}`)]) {
      expect(typeableBox('codex', screen), screen).toBeUndefined();
    }
  });

  it('consumes the matching follow-up once without opening or closing the running turn or echoing the input', async () => {
    const test = fixture();
    const text = `${'same prefix '.repeat(8)}\nsecond line`;
    await test.start(text);
    test.line(prompt(text, 'before-enter'));
    expect(test.consumed()).toEqual([]);
    await test.submitted();
    test.line({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }, undefined, 'response_item');
    test.line({ type: 'item_completed', turn_id: 'active', item: { type: 'AgentMessage', id: 'assistant', content: [{ type: 'Text', text }] } });
    test.line(prompt(text, 'early'), 1);
    test.line(prompt(text, 'wrong', 'old'));
    test.line(prompt(`${text} extra`, 'unrelated'));
    test.line(prompt(text.replace('\n', ' '), 'one-line'));
    expect(test.consumed()).toEqual([]);
    test.events.length = 0;
    test.line(prompt(text, 'receipt'));
    test.line({ type: 'user_message', message: text });
    expect(test.consumed()).toEqual([{ t: 'input.consumed', turnId: 'ahead', inputIds: ['in-ahead'] }]);
    expect(test.events.filter(event => event.body.t === 'turn.started' || event.body.t === 'item.completed')).toEqual([]);
    expect(test.events.filter(event => event.body.t === 'turn.completed').map(event => event.turnId)).toEqual(['ahead']);
    test.state.screen = composer();
    await test.start(text, 'again');
    await test.submitted(2);
    test.line(prompt(text, 'receipt'));
    expect(test.consumed()).toHaveLength(1);
    test.line(prompt(text, 'another'));
    expect(test.consumed().at(-1)).toEqual({ t: 'input.consumed', turnId: 'again', inputIds: ['in-again'] });
    test.line({ type: 'task_complete', turn_id: 'active' });
    expect(test.events.at(-1)?.body).toMatchObject({ t: 'turn.completed', turnId: 'o:active' });
  });
});
