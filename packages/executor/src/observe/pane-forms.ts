import { setTimeout as sleep } from 'node:timers/promises';
import type { Decision, RequestQuestion } from '@agents-io/protocol';
import type { InputPane, PaneKey } from './pane.js';

export interface PaneForm {
  id: string;
  fp: string;
  questions: RequestQuestion[];
  placeholders?: string[];
}

export interface FormOptions {
  form: PaneForm;
  decision: Decision;
  pane: InputPane;
  valid: () => boolean;
  journal: (key: PaneKey) => void;
  settleMs: number;
  pollMs: number;
}
export function formRunner<Page>(opts: FormOptions, pageOf: (screen: string, form: PaneForm) => Page | undefined) {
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
  return { answers, read, press };
}
