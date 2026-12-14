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

// Older agents sometimes publish an instruction in place of authenticate.
// Use the known subcommand of that launcher. Never execute description text.
function setup(provider: string | undefined, m: Record<string, unknown>) {
  if (m.type) return;
  if (provider === 'auggie' && m.id === 'auggie-login') return ['login', '--headless'];
  if (provider === 'goose' && m.id === 'goose-provider') return ['configure'];
  if (provider === 'kilo' && m.id === 'kilo-login') return ['auth', 'login'];
  if (provider === 'cursor' && m.id === 'cursor_login') return ['login'];
  if (provider === 'kiro' && m.id === 'kiro-login') return ['login'];
}

export function signInCommand(provider: string, raw: unknown, launcher: readonly string[]): [string[], Record<string, string>, boolean?] {
  const command = setup(provider, obj(raw) ?? {});
  if (!command) return terminalArgs(raw);
  // Preserve a possible wrapper prefix, e.g. node /path/to/cli.js acp.
  const at = launcher.findIndex(arg => arg === 'acp' || arg === '--acp');
  return [[...launcher.slice(0, at < 0 ? launcher.length : at), ...command], {}, true];
}

export function methodsFrom(raw: unknown, provider?: string): AcpAccountMethod[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x): AcpAccountMethod[] => {
    const m = obj(x), id = str(m?.id);
    if (!m || !id) return [];
    const vars = Array.isArray(m.vars) ? m.vars.flatMap(v => str(obj(v)?.name) ?? []) : [];
    if (provider === 'qwen-code' && id === 'openai' && !m.type && /\bOPENAI_API_KEY\b/.test(str(m.description) ?? '')) {
      return [{ id, name: str(m.name) ?? id, description: str(m.description), type: 'env_var', vars: ['OPENAI_API_KEY'] }];
    }
    const type = setup(provider, m) ? 'terminal'
      : m.type === 'terminal' || m.type === 'env_var' ? m.type : 'agent';
    return [{ id, name: str(m.name) ?? id, description: str(m.description), type, ...(vars.length ? { vars } : {}), link: webLink(m.link) }];
  });
}

export function terminalArgs(method: unknown): [string[], Record<string, string>] {
  const m = obj(method);
  const args = Array.isArray(m?.args) ? m.args.filter((s): s is string => typeof s === 'string') : [];
  const env = Object.fromEntries(Object.entries(obj(m?.env) ?? {}).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));
  return [args, env];
}
