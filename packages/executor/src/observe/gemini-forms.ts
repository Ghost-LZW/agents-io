import { stripVTControlCharacters } from 'node:util';
import { digest, listOf, stringOf } from './native-records.js';
import { formRunner, type FormOptions, type PaneForm } from './pane-forms.js';
import type { PaneMenu, MenuOption } from './screen.js';

export function geminiForm(id: string, raw: unknown): PaneForm | undefined {
  const source = listOf(raw);
  if (!source.length || source.length > 4) return;
  const questions = source.map((q, i) => {
    const options =
      q.type === 'yesno'
        ? [{ label: 'Yes' }, { label: 'No' }]
        : q.type === 'text'
          ? []
          : listOf(q.options).map((o) => ({ label: stringOf(o.label), description: stringOf(o.description) }));
    return {
      id: 'q' + i,
      header: stringOf(q.header),
      text: stringOf(q.question),
      ...(options.length ? { options, multiSelect: q.multiSelect === true } : {}),
    };
  });
  if (questions.some((q, i) => !q.text || (!q.options && source[i]?.type !== 'text') || q.options?.some((o) => !o.label))) return;
  return { id, questions, placeholders: source.map((q) => stringOf(q.placeholder)), fp: digest(JSON.stringify([id, questions])).slice(0, 16) };
}

/** Only the outermost, bottom-aligned dialog is actionable. Nested boxes are
 * previews. Prior command output can include examples of the same questions. */
function dialog(screen: string) {
  const lines = stripVTControlCharacters(screen)
    .replace(/\r/g, '')
    .trimEnd()
    .split('\n')
    .map((l) => l.trim());
  if (!/^╰─{6,}╯$/.test(lines.at(-1) ?? '')) return;
  const start = lines.findLastIndex((l) => /^╭─{6,}╮$/.test(l));
  if (start < 0) return;
  const body = lines.slice(start + 1, -1);
  if (body.some((l) => !/^│.*│$/.test(l))) return;
  return body.map((l) => l.slice(1, -1).trim()).filter(Boolean);
}
const numbered = /^(?:(●)\s+)?(\d+)\.\s+(?:\[([ x])\]\s+)?(.*)$/;
function permission(rows: string[]): PaneMenu | undefined {
  if (!/^\?\s+\S/.test(rows[0] ?? '')) return;
  const at = rows.findIndex((line) => /^(?:Apply (?:this change|these changes)\?|Allow execution of \[.+\]\?)$/i.test(line));
  if (at < 1) return;
  const options: MenuOption[] = [];
  let cursor = 0;
  for (const line of rows.slice(at + 1)) {
    const m = numbered.exec(line);
    if (!m) return;
    const n = Number(m[2]),
      label = m[4]!;
    if (m[1]) {
      if (cursor) return;
      cursor = n;
    }
    const role =
      label === 'Allow once'
        ? 'allow_once'
        : label === 'Allow for this session'
          ? 'allow_session'
          : /^No, suggest changes \(esc\)$/i.test(label)
            ? 'deny'
            : undefined;
    if (role) options.push({ n, role, label });
    else if (label !== 'Modify with external editor') return;
  }
  if (!cursor || !options.some((o) => o.role === 'deny') || !options.some((o) => o.role === 'allow_once')) return;
  const title = rows[at]!;
  const preview = rows
    .slice(0, at)
    .map((l) => l.replace(/^\?\s+|^│\s*|\s*│$/g, ''))
    .filter((l) => !/^╭─+╮$|^╰─+╯$/.test(l))
    .join('\n');
  const target = title.startsWith('Apply') ? 'file' : /\[Shell\]/.test(title) ? 'command' : 'tool';
  return {
    kind: 'permission',
    target,
    title,
    preview,
    options,
    cursor,
    denyKey: 'escape',
    fp: digest(JSON.stringify(['gemini', title, preview, options])).slice(0, 16),
  };
}

const compact = (s: string) => s.replace(/\s+/g, '');
type Page = { index: number; cursor: number; selected: boolean; value?: string; review?: string[] };
function pageOf(screen: string, form: PaneForm): Page | undefined {
  const body = dialog(screen);
  if (!body || body[0] !== 'Answer Questions') return;
  const footer = body.at(-1)!;
  if (!/^Enter to (?:submit|select) · .*(?:Esc to cancel)$/i.test(footer)) return;
  const qs = form.questions;
  const group = qs.length > 1;
  const rows = body.slice(group ? 2 : 1, -1);
  const tabs = body[1] ?? '';
  if (group && (!tabs.includes('Review') || !qs.every((q) => q.header && tabs.includes(q.header)))) return;
  if (group && rows[0] === 'Review your answers:') {
    return { index: qs.length, cursor: 0, selected: false, review: rows.slice(1) };
  }
  const start = rows.findIndex((row) => numbered.test(row) || /^>\s*/.test(row) || row === '▲' || row === '(Select all that apply)');
  if (start < 1) return;
  const title = compact(rows.slice(0, start).join(''));
  const index = qs.findIndex((q) => compact(q.text) === title);
  if (index < 0) return;
  const q = qs[index]!,
    options = q.options ?? [];
  const editing = footer.startsWith('Enter to submit');
  if (!options.length) {
    const value = rows.slice(start).join('\n').replace(/^> ?/, '');
    if (!editing) return;
    const placeholder = form.placeholders?.[index];
    return {
      index,
      cursor: 0,
      selected: false,
      value: value === placeholder || (!placeholder && /^Type your answer(?: here)?(?:\.\.\.|…)?$/i.test(value)) ? '' : value,
    };
  }
  let page: Page | undefined;
  for (const row of rows.slice(start)) {
    if (/^●\s+Done$/.test(row) && q.multiSelect) {
      if (page) return;
      page = { index, cursor: options.length + 3, selected: false };
      continue;
    }
    const m = numbered.exec(row);
    if (!m) continue;
    const n = Number(m[2]),
      label = m[4]!;
    const known = options[n - 1];
    if (known && compact(known.label) !== compact(label)) return;
    if (!known && n === options.length + 1 && q.multiSelect && label !== 'All of the above') return;
    if (!m[1]) continue;
    if (page) return;
    page = { index, cursor: n, selected: m[3] === 'x' };
    if (n === options.length + (q.multiSelect ? 2 : 1) && editing)
      page.value = label === (form.placeholders?.[index] || 'Enter a custom value') ? '' : label;
  }
  return page;
}

export function geminiMenu(screen: string, form?: PaneForm): PaneMenu | undefined {
  const rows = dialog(screen);
  if (!rows?.length) return;
  if (!form || rows[0] !== 'Answer Questions') return permission(rows);
  const page = pageOf(screen, form);
  if (page) return { kind: 'question', form, title: form.questions[0]!.text, cursor: page.cursor, fp: form.fp, options: [] };
}

export async function answerGemini(opts: FormOptions) {
  const { form } = opts;
  const { answers, read, press } = formRunner(opts, pageOf);
  const qs = form.questions,
    group = qs.length > 1;
  let page = await read(() => true);
  if (opts.decision.kind === 'deny') return press('escape');
  // A user may already have navigated through some fields. Avoid overwriting a
  // partly entered value or submitting those earlier choices without checking.
  if (page.index !== 0) throw new Error('return to the first question before answering');
  const expected: string[] = [];
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]!,
      options = q.options ?? [],
      selected = answers[i]!;
    const custom = selected.find((label) => !options.some((o) => o.label === label));
    if (page.index !== i) throw new Error('the question changed');
    const move = async (target: number) => {
      while (page.cursor !== target) {
        const delta = target > page.cursor ? 1 : -1;
        const cursor = page.cursor + delta;
        await press(delta > 0 ? 'down' : 'up');
        page = await read((p) => p.index === i && p.cursor === cursor);
      }
    };
    const type = async (value: string) => {
      page = await read((p) => p.index === i && p.cursor === page.cursor && p.value !== undefined);
      if (page.value && page.value !== value) throw new Error('the text field already has a draft');
      if (page.value !== value) {
        await press('paste', value);
        page = await read((p) => p.index === i && p.value === value);
      }
    };
    const values = options.filter((o) => selected.includes(o.label)).map((o) => o.label);
    if (custom) values.push(custom);
    expected.push(q.header + ' → ' + values.join(', '));
    if (q.multiSelect) {
      for (let n = 1; n <= options.length; n++) {
        await move(n);
        const want = selected.includes(options[n - 1]!.label);
        if (page.selected !== want) {
          await press('enter');
          page = await read((p) => p.index === i && p.cursor === n && p.selected === want);
        }
      }
      await move(options.length + 2);
      if (custom) await type(custom);
      else {
        if (page.selected || page.value) throw new Error('a custom selection is present');
        if (!group) await move(options.length + 3);
      }
    } else if (custom) {
      if (options.length) await move(options.length + 1);
      await type(custom);
    } else await move(options.findIndex((o) => o.label === selected[0]) + 1);
    await press(q.multiSelect && group && !custom ? 'right' : 'enter');
    if (!group) return;
    page = await read((p) => p.index === i + 1);
  }
  if (!page.review || compact(page.review.join('')) !== compact(expected.join(''))) throw new Error('review does not match the submitted answers');
  await press('enter');
}
