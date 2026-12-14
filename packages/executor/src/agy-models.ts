import { basename } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { agyDefaults } from '@agents-io/harness-acp';
import type { ProviderModel } from '@agents-io/protocol';

/** Ask the same command the instance uses. Other ACP tools have their own menus. */
export function agyCommand(launch: unknown): string | undefined {
  const { flavor, command } = (launch ?? {}) as { flavor?: unknown; command?: unknown };
  const cmd = typeof command === 'string' && command.trim() ? command : undefined;
  if (flavor === 'agy') return cmd ?? 'agy';
  if (flavor !== undefined || !cmd) return undefined;
  return /^(agy|antigravity-cli)(?:\.[cm]?js|\.exe)?$/i.test(basename(cmd)) ? cmd : undefined;
}

const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Older catalogs name an effort variant (e.g. gemini-4-neon-high). agy
 * rejects that variant with --effort low. Strip it only for an explicit
 * override on a known adjustable model, leaving unrelated suffixes intact.
 */
export function agyModelForEffort(model: string): string {
  const raw = model.trim().toLowerCase();
  const match = /^(.*?)(?:-([a-z]+)| \(([a-z]+)\))$/.exec(raw);
  if (!match || !levels.includes(match[2] ?? match[3]!)) return model;
  const base = match[3] ? match[1]!.replace(/[ .]/g, '-') : match[1]!;
  return agyDefaults(base)?.effort ? base : model;
}

/**
 * agy models prints legacy variant IDs, one per line. The CLI and ACP config options
 * take a base ID plus effort. Only fold a suffix the display label also calls an effort.
 * For example, the three Orchestrators are distinct, non-adjustable models.
 */
export function agyMenu(output: string, configured?: string): { ids: ProviderModel[]; effort?: string } {
  const byId = new Map<string, ProviderModel>();
  const saved = configured?.trim().toLowerCase();
  let effort: string | undefined;
  for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9_.:/+-]{0,255})\t+([^\t\x00-\x1f]{1,256})$/i.exec(line.trim());
    if (!match) continue;
    const slug = match[1]!;
    const label = match[2]!;
    const suffix = / \(([a-z]+)\)$/i.exec(label)?.[1]?.toLowerCase();
    const level = suffix && levels.includes(suffix) && slug.toLowerCase().endsWith('-' + suffix) ? suffix : undefined;
    const id = level ? slug.slice(0, -level.length - 1) : slug;
    const name = level ? label.slice(0, -level.length - 3) : label;
    const entry: ProviderModel = byId.get(id) ?? { id, name };
    if (level) {
      if (!(entry.efforts ??= []).includes(level)) entry.efforts.push(level);
    }
    if (saved && [slug, label, id, name].some(x => x.toLowerCase() === saved)) {
      entry.isDefault = true;
      if (level && (saved === slug.toLowerCase() || saved === label.toLowerCase())) effort = level;
    }
    byId.set(id, entry);
  }
  const ids = [...byId.values()].slice(0, 500);
  for (const item of ids) {
    item.efforts?.sort((a, b) => levels.indexOf(a) - levels.indexOf(b));
    const defaults = agyDefaults(item.id);
    if (defaults) item.contextWindow = defaults.contextWindow;
    if (defaults?.effort && item.efforts?.includes(defaults.effort)) item.defaultEffort = defaults.effort;
  }
  return { ids, ...(effort ? { effort } : {}) };
}
