import type { BodyOf, Decision } from '@agents-io/protocol';

export interface AsyncQuestion {
  id: string;
  title: string;
  options: string[];
}

export function asyncQuestions(itemId: string, questions: unknown): AsyncQuestion[] {
  if (!itemId || !Array.isArray(questions)) return [];
  return questions.flatMap((question, index) => {
    if (typeof question?.title !== 'string' || !question.title.trim()) return [];
    const options = question.options ?? [];
    if (!Array.isArray(options) || !options.every(label => typeof label === 'string' && label.trim())) return [];
    return [{ id: JSON.stringify(['request_user_input_async', itemId, index]), title: question.title, options }];
  });
}

export function questionCard(requestId: string, question: AsyncQuestion): BodyOf<'request.opened'> {
  return {
    t: 'request.opened', requestId, kind: 'question', title: question.title, risk: {},
    questions: [{ id: 'answer', text: question.title, ...(question.options.length ? { options: question.options.map(label => ({ label })) } : {}) }],
    allowedDecisions: ['answer'], allowAlways: false, defaultDeny: false,
  };
}

export function questionAnswer(decision: Decision): string {
  const answer = decision.kind === 'answer' && decision.answers.answer;
  if (typeof answer !== 'string' || !answer.trim()) throw Object.assign(new Error('Expected one written or selected answer'), { code: 'decision_unavailable' });
  return answer;
}

export function questionReply(question: AsyncQuestion, answer: string): string {
  const title = Buffer.from(question.title).subarray(0, 512).toString().replace(/\uFFFD$/, '').replace(/[\r\n]/g, ' ');
  const body = JSON.stringify([{ answer, question: title, questionItemId: question.id }]);
  return `<send_user_message_question_reply>\n${body}\n</send_user_message_question_reply>`;
}

export function questionReplies(text: string): { questionItemId: string; answer: string }[] {
  const trimmed = text.trim();
  const request = trimmed.startsWith('# Context from my IDE setup:\n') ? trimmed.split('\n## My request for Codex:\n').at(-1)!.trim() : trimmed;
  const match = /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/.exec(request);
  if (!match) return [];
  try {
    const values = JSON.parse(match[1]!);
    return (Array.isArray(values) ? values : [values]).filter(value => typeof value?.questionItemId === 'string' && typeof value.question === 'string' && typeof value.answer === 'string');
  } catch {
    return [];
  }
}
