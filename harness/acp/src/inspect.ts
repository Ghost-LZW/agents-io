import { obj, str } from './dialects.js';
import type { AcpChoice } from './choices.js';

export interface AcpAccountMethod {
  id: string;
  name: string;
  description?: string;
  type: 'agent' | 'terminal' | 'env_var';
  vars?: string[];
  link?: string;
}
export interface AcpInspection {
  flavor: string;
  version: string;
  state: 'ready' | 'login' | 'failed';
  failure?: string;
  methods: AcpAccountMethod[];
  choices: AcpChoice[];
  commands: { name: string; description?: string }[];
  features: string[];
}
export interface AcpAuthHooks {
  url(url: string, signal: AbortSignal, message?: string): Promise<boolean>;
  terminal(args: string[], env: Record<string, string>, replaceAcp?: boolean): Promise<void>;
}

export function webLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return value;
  } catch { /* a provider may supply a label instead of a URL */ }
  return;
}

export function methodsFrom(raw: unknown): AcpAccountMethod[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x): AcpAccountMethod[] => {
    const m = obj(x), id = str(m?.id);
    if (!m || !id) return [];
    const vars = Array.isArray(m.vars) ? m.vars.flatMap(v => str(obj(v)?.name) ?? []) : [];
    const type = m.type === 'terminal' || m.type === 'env_var' ? m.type : 'agent';
    return [{ id, name: str(m.name) ?? id, description: str(m.description), type, ...(vars.length ? { vars } : {}), link: webLink(m.link) }];
  });
}

export function terminalArgs(method: unknown): [string[], Record<string, string>] {
  const m = obj(method);
  const args = Array.isArray(m?.args) ? m.args.filter((s): s is string => typeof s === 'string') : [];
  const env = Object.fromEntries(Object.entries(obj(m?.env) ?? {}).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));
  return [args, env];
}
