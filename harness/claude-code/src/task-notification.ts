/** What a `<task-notification>` says: the call it ends, how it ended, its summary and its result. */
export function claudeTaskNotification(text: string): { toolUseId: string; taskId?: string; status?: string; summary?: string; result?: string } | undefined {
  if (!text.includes('<task-notification>')) return undefined;
  const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim();
  const toolUseId = tag('tool-use-id');
  if (!toolUseId) return undefined;
  // Decode one XML layer after locating the tags. A literal "&amp;lt;"
  // in code must survive as "&lt;", and an escaped end tag is report text.
  const decode = (s?: string) => s?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&(?:apos|#39|#x27);/g, "'").replace(/&amp;/g, '&');
  const taskId = tag('task-id');
  const status = tag('status');
  const summary = decode(tag('summary'));
  const result = decode(tag('result'));
  return { toolUseId, ...(taskId ? { taskId } : {}), ...(status ? { status } : {}), ...(summary ? { summary } : {}), ...(result ? { result } : {}) };
}

/** Preserve explicit cancellation separately from a tool failure. */
export const notificationRun = (status: string | undefined): 'completed' | 'failed' | 'killed' =>
  status === 'stopped' || status === 'killed' ? 'killed' : status === 'completed' || status === undefined ? 'completed' : 'failed';
