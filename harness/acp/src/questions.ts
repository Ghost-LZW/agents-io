// Provider questions are answered by the person even if approvals are automatic.
// Each round-trip maps only labels offered by this specific request back to IDs.
import type { RequestQuestion, Decision } from '@agents-io/protocol';
import { obj, str, type Fields } from './dialects.js';

export type AgentQuestion = {
  questions: RequestQuestion[];
  caption: string;
  reply(d?: Decision): unknown;
};

export const cancelled = (provider: string) => provider === 'grok' ? { outcome: 'cancelled' } : { outcome: { outcome: 'cancelled' } };

export function readQuestion(provider: string, p: Fields, permission: boolean): AgentQuestion | undefined {
  const call = obj(p.toolCall);
  const meta = obj(call?._meta);
  const options = Array.isArray(p.options) ? p.options.map(obj) : [];
  const choice = permission && ((provider === 'agy' && str(call?.toolCallId)?.startsWith('interaction_')) ||
    (provider === 'cursor' && options.some(o => o?.optionId === '__ask_question_skip__')));
  const qwen = permission && provider === 'qwen-code' && meta?.qwenInteractionKind === 'user_question';
  const title = str(call?.title ?? p.title);
  const content = Array.isArray(call?.content) && call.content.map(c => str(obj(obj(c)?.content)?.text)).find(Boolean);
  const source = choice ? [{ question: content || title || 'Question', options: options.map(o => ({ id: o?.optionId, label: o?.name })) }]
    : qwen ? meta.qwenQuestions : !permission ? p.questions : undefined;
  if (!Array.isArray(source) || !source.length) return;
  const questions: RequestQuestion[] = [];
  const maps = new Map<string, Map<string, string>>();
  for (const [i, row] of source.entries()) {
    const raw = obj(row);
    const text = str(raw?.prompt ?? raw?.question);
    if (!text || !raw) return;
    const id = str(raw.id) ?? String(i);
    const map = new Map<string, string>();
    if (maps.has(id)) return;
    maps.set(id, map);
    const offered: NonNullable<RequestQuestion['options']> = [];
    for (const entry of Array.isArray(raw.options) ? raw.options : []) {
      const op = obj(entry);
      const label = str(op?.label);
      if (!label || !op) continue;
      const key = str(op.id) ?? label;
      const visible = map.has(label) ? label + ' (' + (offered.length + 1) + ')' : label;
      map.set(visible, key);
      offered.push({ label: visible, ...(str(op.description) ? { description: str(op.description) } : {}) });
    }
    if ((choice || provider === 'cursor') && !offered.length) return;
    questions.push({ id, text, ...(str(raw.header) ? { header: str(raw.header) } : {}),
      ...(offered.length ? { options: offered } : {}), multiSelect: raw.multiSelect === true || raw.allowMultiple === true });
  }
  return {
    questions, caption: title ?? questions[0]!.text,
    reply(decision) {
      if (decision?.kind !== 'answer') return cancelled(provider);
      const responses = questions.map(q => {
        const v = decision.answers[q.id];
        const values = (Array.isArray(v) ? v : [v]).filter((value): value is string => !!str(value));
        const choices = maps.get(q.id)!;
        const selected = values.filter(label => choices.has(label));
        const typed = values.filter(label => !choices.has(label));
        if (!values.length || (!q.multiSelect && selected.length > 1) || ((choice || provider === 'cursor') && typed.length))
          throw new Error('Select the offered answer for ' + q.text);
        return { q, selected, typed, values, ids: selected.map(v => choices.get(v)!) };
      });
      if (choice) return { outcome: { outcome: 'selected', optionId: responses[0]!.ids[0] } };
      if (qwen) return { outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: Object.fromEntries(responses.map(({ q, values }) => [q.id, values.join(', ')])) };
      if (provider === 'cursor') return { outcome: { outcome: 'answered',
        answers: responses.map(({ q, ids }) => ({ questionId: q.id, selectedOptionIds: ids })) } };
      const notes = responses.filter(x => x.typed.length);
      return { outcome: 'accepted',
        answers: Object.fromEntries(responses.map(({ q, selected }) =>
          [q.text, q.multiSelect ? (selected.length ? selected : ['Other']) : selected[0] ?? 'Other'])),
        ...(notes.length ? { annotations: Object.fromEntries(notes.map(x => [x.q.text, { notes: x.typed.join(', ') }])) } : {}) };
    },
  };
}
