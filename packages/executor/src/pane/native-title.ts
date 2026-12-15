import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { acpHarnessModule } from '@agents-io/harness-acp';
import { claudeCodeHarnessModule } from '@agents-io/harness-claude-code';
import { codexHarnessModule } from '@agents-io/harness-codex';
import { automaticTitleFor } from '@agents-io/protocol';

const automaticTitle = automaticTitleFor([claudeCodeHarnessModule, codexHarnessModule, acpHarnessModule]);

/** Only dedicated name records, never a summary, screen title or a transcript message. */
export function claudeTitle(value: unknown, id: string): { title: string; custom: boolean } | undefined {
  const row = value as Record<string, unknown> | null;
  if (row?.sessionId !== id) return undefined;
  const custom = row.type === 'custom-title';
  const name = custom ? row.customTitle : row.type === 'ai-title' ? row.aiTitle : undefined;
  const title = typeof name === 'string' ? automaticTitle(name, undefined, true) : undefined;
  return title ? { title, custom } : undefined;
}

/** One bounded local metadata read on settlement, in the home of the proven rollout only. */
export async function codexTitle(dirs: readonly string[], rollout: string, id: string): Promise<string | undefined> {
  const home = dirs.find(dir => resolve(rollout).startsWith(resolve(dir, 'sessions') + sep));
  if (!home) return undefined;
  try {
    const file = await open(join(home, 'session_index.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return undefined;
      const size = Math.min(64 * 1024, stat.size);
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await file.read(bytes, 0, size, stat.size - size);
      const lines = bytes.toString('utf8', 0, bytesRead).split('\n');
      if (stat.size > size) lines.shift(); // possibly inside a line
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]?.includes(id)) continue;
        let row: { id?: unknown; thread_name?: unknown };
        try { row = JSON.parse(lines[i]!); } catch { continue; }
        if (row?.id === id) return typeof row.thread_name === 'string' ? automaticTitle(row.thread_name, undefined, true) : undefined;
      }
    } finally {
      await file.close();
    }
  } catch {
    // Absent or unreadable index: the host's first question remains the title.
  }
  return undefined;
}
