import { stripVTControlCharacters } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AsyncQuestion } from '@agents-io/harness-codex';
import type { InputPane, PaneKey } from './pane.js';
import { SCREEN_LINES, type PaneMenu } from './screen.js';

/** Only the digest and random request id go into the executor journal. */
export interface QuestionCursor {
  fp: string;
  requestId: string;
  state: 'pending' | 'screen' | 'transcript';
}

export interface PaneQuestion extends AsyncQuestion {
  fp: string;
  /** Reproduce the transcript resolution on replay so the turn event count stays exact. */
  transcriptResolution?: boolean;
  requestId?: string;
  done?: boolean;
}

const compact = (text: string) => text.replace(/\s+/gu, '');
const rendered = (text: string) => text.replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g, '$1$2');
const visible = (raw: string) => stripVTControlCharacters(raw).replace(/\r/g, '').trimEnd();

export function confirmsNote(raw: string, menu: PaneMenu, note: string): boolean {
  const screen = visible(raw);
  const footer = /\n\s*(?:tab or esc to clear notes \| )?enter to submit (?:answer|all)\b[^\n]*$/.exec(screen);
  if (!footer || !menu.header) return false;
  const body = screen.slice(0, footer.index).trimEnd();
  const rows = menu.options.map(option => `${option.n === menu.cursor ? '›' : ''}${option.n}. ${option.label}`);
  return compact(body).endsWith(compact([menu.header, menu.title, ...rows, `› ${note}`].join('\n')));
}

function collapsed(raw: string, count: number): boolean {
  const match = /^\s*\? (\d+) questions?(?: · \d+s)?\s*⇧← to answer\s*$/m.exec(raw);
  return Number(match?.[1]) === count;
}

function editor(raw: string, queue: PaneQuestion[], draft?: string) {
  const footer = /\n\s*enter\s+submit\s+⌃\]\s+skip\b[^\n]*(?:\n\s*⇧[^\n]*)*$/i.exec(raw);
  if (!footer) return;
  const body = raw.slice(0, footer.index).trimEnd();
  const progress = [...body.matchAll(/^\s*(\d+) of (\d+)\s*$/gm)].at(-1);
  const index = queue.length === 1 ? 0 : Number(progress?.[1]) - 1;
  if ((progress || queue.length > 1) && Number(progress?.[2]) !== queue.length) return;
  const question = queue[index];
  if (!question) return;
  const labels = question.options;
  const other = labels.length ? labels.some(label => /^other$/i.test(label)) ? 'Other (write an answer)' : 'Other' : 'Type your answer';
  const rows = [...labels, draft ?? other];
  const cursor = labels.length ? Number([...body.matchAll(/^\s*›\s*(\d+)\. /gm)].at(-1)?.[1]) : 1;
  if (!(cursor >= 1 && cursor <= rows.length)) return;
  const options = rows.map((label, position) => labels.length ? `${position + 1 === cursor ? '›' : ''}${position + 1}. ${label}` : label);
  const expected = [question.title, ...options];
  const painted = expected.map((row, position) => position <= labels.length ? rendered(row) : row);
  if (![expected, painted].some(lines => compact(body).endsWith(compact(lines.join('\n'))))) return;
  return { index, cursor };
}

export function showsQuestions(raw: string, queue: PaneQuestion[]): boolean {
  if (!queue.length) return false;
  const screen = visible(raw);
  return collapsed(screen, queue.length) || !!editor(screen, queue);
}

export function hasQuestionEditor(raw: string): boolean {
  return /⇧← to answer|enter\s+submit\s+⌃\]\s+skip/i.test(visible(raw));
}

export async function answerInEditor(opts: {
  pane: InputPane; queue: PaneQuestion[]; question: PaneQuestion; answer: string;
  current: () => boolean; journal: (key: PaneKey) => void; settleMs: number; pollMs: number;
}): Promise<void> {
  const { pane, queue, question, answer } = opts;
  const target = queue.indexOf(question);
  const selected = question.options.indexOf(answer);
  const goal = selected < 0 ? question.options.length + 1 : selected + 1;
  const stale = () => Object.assign(new Error('Codex question or answer editor changed; check the terminal'), { code: 'stale_request' });
  if (target < 0 || /[\x00-\x08\x0b-\x1f\x7f]/.test(answer)) throw stale();
  let expectedIndex: number | undefined;
  let expectedCursor: number | undefined;
  let pasted = false;
  let deadline = 0;
  for (let step = 0; step < queue.length + question.options.length + 4;) {
    if (!opts.current() || !(await pane.holds())) throw stale();
    const raw = visible(await pane.read(SCREEN_LINES) ?? '');
    if (!opts.current()) throw stale();
    const state = editor(raw, queue, pasted ? answer : undefined);
    let key: PaneKey;
    if (step === 0 && !state && collapsed(raw, queue.length)) key = 'shift-left';
    else if (!state || (expectedIndex !== undefined && state.index !== expectedIndex) || (expectedCursor !== undefined && state.cursor !== expectedCursor)) {
      if (Date.now() >= deadline) throw stale();
      await sleep(opts.pollMs);
      continue;
    } else if (state.index !== target) {
      key = state.index < target ? 'shift-left' : 'shift-right';
      expectedIndex = state.index + (state.index < target ? 1 : -1);
    } else if (state.cursor !== goal) {
      key = state.cursor < goal ? 'down' : 'up';
      expectedIndex = target;
      expectedCursor = state.cursor + (state.cursor < goal ? 1 : -1);
    } else if (selected < 0 && !pasted) {
      key = 'paste';
      expectedIndex = target;
      expectedCursor = goal;
      pasted = true;
    } else key = 'enter';
    opts.journal(key);
    if (!(await (key === 'paste' ? pane.paste(answer) : pane.key(key)))) throw stale();
    if (key === 'enter') return;
    deadline = Date.now() + opts.settleMs;
    step++;
  }
  throw stale();
}
