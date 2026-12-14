import { obj, str, type Fields } from './dialects.js';

export interface AcpChoice {
  kind: 'mode' | 'model' | 'effort' | 'execution';
  id: string;
  current?: string;
  options: { value: string; label: string }[];
  legacy?: boolean;
}

function rows(raw: unknown): Fields[] {
  return Array.isArray(raw) ? raw.flatMap(x => obj(x) ? [obj(x)!] : []) : [];
}

/** v1 agents use models/modes; newer agents publish select controls, sometimes grouped
 * by model vendor. Persist the native value, not the possibly localized label. */
export function acpChoices(value: unknown): AcpChoice[] {
  const info = obj(value);
  if (!info) return [];
  const found: AcpChoice[] = [];
  for (const option of rows(info.configOptions)) {
    const id = str(option.id);
    if (option.type !== 'select' || !id) continue;
    const key = String(option.category ?? id).replace(/[-_]/g, '').toLowerCase();
    // Amp groups its local/Orb selector with permissions under category=mode.
    // It is never an approval profile and must not receive session mode writes.
    const kind = id === 'execution-environment' ? 'execution' : key === 'model' || key === 'mode' ? key :
      ['effort', 'reasoning', 'reasoningeffort', 'thoughtlevel', 'thinkinglevel', 'thinking'].includes(key) ? 'effort' : undefined;
    if (!kind) continue;
    const values = rows(option.options).flatMap(x => Array.isArray(x.options) ? rows(x.options) : [x]);
    const options = values.flatMap(x => str(x.value) ? [{ value: str(x.value)!, label: str(x.name) ?? str(x.value)! }] : []);
    if (options.length) found.push({ kind, id, current: str(option.currentValue), options });
  }
  for (const kind of ['model', 'mode'] as const) {
    if (found.some(x => x.kind === kind)) continue;
    const list = obj(info[kind + 's']);
    if (!list) continue;
    const noun = kind === 'model' ? 'Model' : 'Mode';
    const options = rows(list['available' + noun + 's']).flatMap(r => {
      const key = str(r.modelId ?? r.id);
      return key ? [{ value: key, label: str(r.name) ?? key }] : [];
    });
    // pi-acp mirrors thought_level in the legacy mode selector for old clients.
    // "Thinking: off" is not a permission mode or a profile.
    const effort = found.find(o => o.kind === 'effort');
    if (kind === 'mode' && effort && options.every(o => /^Thinking:\s/i.test(o.label) && effort.options.some(v => v.value === o.value))) continue;
    if (options.length) found.push({ kind, id: kind, current: str(list['current' + noun + 'Id']), options, legacy: true });
  }
  return found;
}

export function acpChoiceValue(provider: string, opt: AcpChoice, wanted: string): string | undefined {
  const direct = opt.options.find(x => x.value === wanted);
  if (direct) return direct.value;
  if (opt.kind === 'model' && provider === 'cursor' && wanted === 'auto')
    return opt.options.find(o => o.value === 'default')?.value;
  const labels = opt.options.filter(x => x.label.toLowerCase() === wanted.toLowerCase());
  return labels.length === 1 ? labels[0]!.value : undefined;
}
