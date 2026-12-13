import { stripVTControlCharacters } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Decision, RequestQuestion } from '@agents-io/protocol';
import { digest, listOf, stringOf } from './native-records.js';
import type { InputPane, PaneKey } from './pane.js';
import type { PaneMenu } from './screen.js';

export interface OpenCodeForm {
  id: string;
  fp: string;
  questions: RequestQuestion[];
}

export function formOf(id: string, input: unknown): OpenCodeForm | undefined {
  const questions = listOf(input).map((q, i) => ({
    id: 'q' + i,
    header: stringOf(q.header),
    text: stringOf(q.question),
    options: listOf(q.options).map((o) => ({ label: stringOf(o.label), description: stringOf(o.description) })),
    multiSelect: q.multiple === true,
  }));
  if (!questions.length || questions.some((q) => !q.text || !q.options.length || q.options.some((o) => !o.label))) return;
  return { id, fp: digest(JSON.stringify([id, questions])).slice(0, 16), questions };
}

function frame(screen: string) {
  const raw = screen.replace(/\r/g, '').split('\n');
  const lines = raw.map((x) =>
    stripVTControlCharacters(x)
      .replace(/\u00a0/g, ' ')
      .trim(),
  );
  let end = lines.length;
  while (end > 0 && !lines[end - 1]) end--;
  if (!end || lines[end - 1] !== '┃') return;
  let start = end;
  while (start > 0 && lines[start - 1]?.startsWith('┃')) start--;
  const body = lines
    .slice(start, end)
    .map((line, i) => ({ line: line.slice(1).trim(), raw: raw[i + start]! }))
    .filter((r) => r.line);
  return body.length ? body : undefined;
}

// Follow the terminal's own highlight. Compare colours relative to adjacent options,
// including custom themes, without depending on a particular RGB value.
function colours(raw: string, offset: number) {
  let fg = '',
    bg = '',
    at = 0;
  for (const chunk of raw.split(/(\x1b\[[\d;]*m)/)) {
    if (chunk.startsWith('\x1b[')) {
      const seq = chunk.slice(2, -1);
      if (!seq || seq === '0') {
        fg = '';
        bg = '';
      } else if (/^(?:38;|3[0-7]$|9[0-7]$)/.test(seq)) fg = seq;
      else if (/^(?:48;|4[0-7]$|10[0-7]$)/.test(seq)) bg = seq;
    } else {
      at += chunk.length;
      if (at > offset) return { fg, bg };
    }
  }
  return { fg: '', bg: '' };
}

export function openCodePermission(screen: string): PaneMenu | undefined {
  const body = frame(screen);
  if (!body || !/^(?:△\s*)?Permission required$/i.test(body[0]!.line)) return;
  const { line, raw } = body.at(-1)!;
  if (!/^Allow once\s+Always allow\s+Reject\b.*⇆\s*select\s+enter confirm$/i.test(line)) return;
  const buttons = ['Allow once', 'Always allow', 'Reject'];
  const plain = stripVTControlCharacters(raw);
  const background = buttons.map((label) => colours(raw, plain.indexOf(label)).bg);
  const cursor = background.findIndex((col) => !!col && background.filter((c) => c === col).length === 1);
  if (cursor < 0 || new Set(background).size !== 2) return;
  const preview = body
    .slice(1, -1)
    .map((x) => x.line)
    .join('\n');
  if (!preview || /^This will always allow\b/i.test(preview)) return;
  const target = preview.startsWith('$') ? 'command' : /^(?:edit|write|patch)\b/i.test(preview) ? 'file' : 'tool';
  return {
    kind: 'permission',
    target,
    title: 'Permission required',
    preview,
    denyKey: 'option',
    horizontal: true,
    cursor: cursor + 1,
    fp: digest('oc:permission:' + preview).slice(0, 16),
    options: [
      { n: 1, label: buttons[0]!, role: 'allow_once' },
      // This button changes the stored rules. It is not a session-only grant.
      { n: 2, label: buttons[1]!, held: 'persists' },
      { n: 3, label: buttons[2]!, role: 'deny' },
    ],
  };
}

type Page = { index: number; cursor: number; choices: Set<number>; values: string[]; editor?: string };
const compact = (s: string) => s.replace(/\s+/gu, '');
const same = (a: string, b: string) => compact(a) === compact(b);

function pageOf(screen: string, form: OpenCodeForm): Page | undefined {
  const body = frame(screen);
  if (!body || body[0]?.line !== 'Questions') return;
  const footer = body.at(-1)!.line;
  if (!/enter (?:submit|confirm|toggle)\s+esc (?:dismiss|close)$/.test(footer)) return;
  const qs = form.questions;
  const tabs = qs.length > 1 || qs.some((q) => q.multiSelect);
  if (tabs && !same(body[1]?.line ?? '', qs.map((q) => q.header).join(' ') + ' Submit')) return;
  const rows = body.slice(tabs ? 2 : 1, -1);
  if (tabs && !footer.includes('select') && /enter submit/.test(footer)) {
    return { index: qs.length, cursor: -1, choices: new Set(), values: rows.map((r) => r.line) };
  }
  const first = rows.findIndex((r) => /^1\.\s/.test(r.line));
  const title = rows
    .slice(0, first)
    .map((x) => x.line)
    .join(' ');
  const index = qs.findIndex((q) => same(q.text, title));
  if (index < 0 || first < 1) return;
  const options = qs[index]!.options ?? [];
  const choices = new Set<number>();
  const values: string[] = [];
  const cursors: number[] = [];
  for (const { line, raw } of rows.slice(first)) {
    const match = /^(\d+)\.\s+(?:\[([✓ x])\]\s*)?(.*)$/.exec(line);
    if (!match) continue;
    const n = Number(match[1]) - 1;
    if (n !== values.length || n > options.length) return;
    const label = match[3]!;
    if (n < options.length && !same(options[n]!.label, label)) return;
    if (match[2]?.trim()) choices.add(n);
    const plain = stripVTControlCharacters(raw);
    const number = colours(raw, plain.indexOf(match[1] + '.')).fg;
    if (number && number === colours(raw, plain.lastIndexOf(label)).fg) cursors.push(n);
    values.push(label);
  }
  if (values.length < options.length) return;
  const editor = /esc close/.test(footer);
  const cursor = cursors.length === 1 ? cursors[0]! : -1;
  if (!editor && cursor < 0) return;
  const custom = values[options.length] ?? '';
  return { index, cursor, choices, values, ...(editor ? { editor: custom === 'Type your own answer' ? '' : custom } : {}) };
}

export function openCodeMenu(screen: string, form?: OpenCodeForm): PaneMenu | undefined {
  const permission = openCodePermission(screen);
  if (permission) return permission;
  if (!form) return;
  const page = pageOf(screen, form);
  if (!page || page.editor !== undefined) return;
  return { kind: 'question', title: form.questions[0]!.text, cursor: page.cursor + 1, fp: form.fp, options: [], form };
}

export async function answerOpenCode(opts: {
  form: OpenCodeForm;
  decision: Decision;
  pane: InputPane;
  valid: () => boolean;
  journal: (key: PaneKey) => void;
  settleMs: number;
  pollMs: number;
}) {
  const { form, pane, decision } = opts;
  const qs = form.questions;
  const answers = qs.map((q) => {
    if (decision.kind === 'deny') return [];
    if (decision.kind !== 'answer') throw new Error('a question needs an answer');
    const raw = decision.answers[q.id] ?? (qs.length === 1 ? Object.values(decision.answers)[0] : undefined);
    const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
    if (!values.length || (!q.multiSelect && values.length !== 1) || values.some((v) => !v.trim() || /[\x00-\x1f\x7f]/.test(v)))
      throw new Error('incomplete answer');
    const options = q.options ?? [];
    if (values.filter((v) => !options.some((o) => o.label === v)).length > 1) throw new Error('only one custom answer can be entered');
    return [...new Set(values)];
  });
  const read = async (matches: (p: Page) => boolean) => {
    const until = Date.now() + opts.settleMs;
    for (;;) {
      const raw = await pane.read(40);
      const page = raw && pageOf(raw, form);
      if (!opts.valid()) throw new Error('the question changed');
      if (page && matches(page)) return page;
      if (Date.now() >= until) throw new Error('the displayed answers changed');
      await sleep(opts.pollMs);
    }
  };
  const press = async (key: PaneKey, text?: string) => {
    if (!(await pane.holds()) || !opts.valid()) throw new Error('the pane changed');
    opts.journal(key);
    if (!(await (key === 'paste' ? pane.paste(text!) : pane.key(key)))) throw new Error('the key was not acknowledged');
  };
  let page = await read((p) => p.editor === undefined);
  if (decision.kind === 'deny') return press('escape');
  while (page.index > 0) {
    const goal = page.index - 1;
    await press('left');
    page = await read((p) => p.index === goal);
  }
  const move = async (i: number, n: number) => {
    while (page.cursor !== n) {
      if (page.cursor < 0 || n >= page.values.length) throw new Error('the selected answer is not visible');
      const dir = n > page.cursor ? 1 : -1;
      const cursor = page.cursor + dir;
      await press(dir > 0 ? 'down' : 'up');
      page = await read((p) => p.index === i && p.cursor === cursor);
    }
  };
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]!,
      options = q.options ?? [],
      selected = answers[i]!;
    if (page.index !== i || page.editor !== undefined) throw new Error('the question changed');
    const custom = selected.find((label) => !options.some((o) => o.label === label));
    if (q.multiSelect) {
      for (let n = 0; n < options.length; n++) {
        const wanted = selected.includes(options[n]!.label);
        if (page.choices.has(n) === wanted) continue;
        await move(i, n);
        await press('enter');
        page = await read((p) => p.index === i && p.cursor === n && p.choices.has(n) === wanted);
      }
    }
    if (custom) {
      await move(i, options.length);
      await press('enter');
      await read((p) => p.index === i && p.editor === '');
      await press('paste', custom);
      await read((p) => p.index === i && p.editor === custom);
      await press('enter');
      if (q.multiSelect) page = await read((p) => p.index === i && p.editor === undefined && p.choices.has(options.length));
    } else if (!q.multiSelect) {
      await move(
        i,
        options.findIndex((o) => o.label === selected[0]),
      );
      await press('enter');
    }
    if (q.multiSelect) await press('right');
    else if (qs.length === 1) return;
    page = await read((p) => p.index === i + 1);
  }
  // Verify the review tab before committing a group. Terminal ordering, including for
  // multi-select, can be different from the order chosen in chat.
  const review = await read((p) => p.index === qs.length);
  for (const [i, q] of qs.entries()) {
    const prefix = q.header + ':';
    const row = review.values[i];
    if (!row?.startsWith(prefix)) throw new Error('missing answer on review tab');
    const text = row.slice(prefix.length).trim();
    const expected = answers[i]!;
    const ordered = (q.options ?? []).map((o) => o.label).filter((v) => expected.includes(v));
    ordered.push(...expected.filter((v) => !ordered.includes(v)));
    if (!same(text, expected.join(', ')) && !same(text, ordered.join(', '))) throw new Error('review does not match the requested answers');
  }
  await press('enter');
}
