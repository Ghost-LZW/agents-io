import type { ItemClip, ItemSummary, NativeItemFull } from '@agents-io/protocol';
import { obj, str } from './dialects.js';
import { clip, inputText, resultPreview } from './map.js';

const part = (text: string): ItemClip => (text.length <= 2000 ? { text } : { text: clip(text, 2000), cut: true, bytes: Buffer.byteLength(text) });

/** A subagent's task is the prompt. The surrounding tool JSON also contains routing and permission metadata. */
export function delegatedPrompt(input: unknown): string | undefined {
  if (typeof input === 'string') return input;
  const o = obj(input);
  if (!o) return;
  return str(o.prompt) ?? str(o.message) ?? str(o.task) ?? str(o.Prompt) ?? str(o.instruction) ?? str(o.goal) ?? str(o.description);
}

/** ACP has no generic method for reading an earlier tool's result by ID. Keep only recent bodies
 * on the live session. Never share a lookup table between sessions or include a body in the journal. */
export class AcpItemBodies {
  private items = new Map<string, { body: NativeItemFull; bytes: number }>();
  private bytes = 0;
  constructor(private budget = 16 * 1024 * 1024) {}

  read(itemId: string) {
    const stored = this.items.get(itemId);
    if (stored) return { ...stored.body };
  }

  clear() {
    this.items.clear();
    this.bytes = 0;
  }

  private remove(id: string) {
    this.bytes -= this.items.get(id)?.bytes ?? 0;
    this.items.delete(id);
  }

  /** A fresh call replaces both parts even if the adapter reused the ID. */
  describe(item: ItemSummary, rawInput: unknown, output?: string): ItemSummary {
    const detail = item.detail?.kind === 'subagent' ? item.detail : undefined;
    const prompt = detail && delegatedPrompt(rawInput);
    const input = prompt ?? inputText(rawInput);
    const { full: _old, ...next } = item;
    if (prompt) next.inputSummary = clip(prompt);
    if (item.type === 'user_message' && input) next.inputSummary = clip(input, 2000);
    if (item.type === 'agent_message' && output !== undefined)
      next.result = { preview: clip(output, 2000), truncated: output.length > 2000, isError: item.status === 'failed' };
    else if (output !== undefined) next.result = resultPreview(output, item.status === 'failed');
    if (detail) {
      next.detail = { ...detail, ...(prompt ? { prompt: part(prompt) } : {}), ...(output && !detail.background ? { report: part(output) } : {}) };
    }

    this.remove(item.itemId);
    const size = { input: input ? Buffer.byteLength(input) : 0, result: output ? Buffer.byteLength(output) : 0 };
    const bytes = size.input + size.result;
    const full = {
      ...(input && (prompt ? prompt.length > 2000 : next.inputSummary && next.inputSummary !== input) ? { input: size.input } : {}),
      ...(output && next.result?.truncated ? { result: size.result } : {}),
    };
    if (bytes && bytes <= this.budget) {
      while (this.items.size >= 256 || this.bytes + bytes > this.budget) this.remove(this.items.keys().next().value!);
      this.items.set(item.itemId, {
        body: { found: true, ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { result: output } : {}) },
        bytes,
      });
      this.bytes += bytes;
      if (full.input || full.result) return { ...next, full };
    }
    return next;
  }

  finish(item: ItemSummary, output: string) {
    const prompt = this.read(item.itemId)?.input;
    const updated = this.describe(item, prompt, output);
    if (updated.detail?.kind === 'subagent' && output) updated.detail = { ...updated.detail, report: part(output) };
    return updated;
  }
}
