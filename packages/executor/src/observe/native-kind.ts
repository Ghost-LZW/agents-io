import { basename } from 'node:path';

/** Names of interactive programs. Generic "agent", "code" and "cursor" alone also run
 * unrelated programs and GUI helpers. The Cursor launcher has its own path signature. */
export const PROGRAMS = {
  opencode: ['opencode'],
  gemini: ['gemini', 'gemini-cli'],
  'qwen-code': ['qwen', 'qwen-code'],
  grok: ['grok'],
  cursor: ['cursor-agent'],
  kimi: ['kimi', 'kimi-code'],
  copilot: ['copilot'],
  pi: ['pi'],
  omp: ['omp'],
  droid: ['droid'],
  hermes: ['hermes'],
  kiro: ['kiro-cli', 'kiro-cli-chat'],
  muse: ['muse'],
  kilo: ['kilo', 'kilocode'],
  goose: ['goose'],
  cline: ['cline'],
  codebuddy: ['codebuddy', 'codebuddy-code'],
  'qoder-cn': ['qodercli', 'qoder-cn'],
  auggie: ['auggie'],
  devin: ['devin'],
  amp: ['amp'],
} as const;
export const sessionStores = ['opencode', 'kilo', 'goose', 'devin', 'hermes'] as const;
export type SessionStore = (typeof sessionStores)[number];
export const sqlStore = (value: string): value is SessionStore => sessionStores.some((k) => k === value);
export const openCodeStore = (value: string): value is 'opencode' | 'kilo' => value === 'opencode' || value === 'kilo';
export type NativeKind = keyof typeof PROGRAMS;
export const NATIVE_KINDS = Object.keys(PROGRAMS) as NativeKind[];
export function nativeKind(value: unknown): value is NativeKind {
  return typeof value === 'string' && Object.hasOwn(PROGRAMS, value);
}

const executable = new Map<string, NativeKind>(NATIVE_KINDS.flatMap((k) => PROGRAMS[k].map((p) => [p, k] as const)));
const scripts: [RegExp, NativeKind][] = [
  [/@augmentcode\/auggie\/augment\.mjs$/, 'auggie'],
  [/@sourcegraph\/amp\/(?:dist|bin)\/amp(?:\.[cm]?js)?$/, 'amp'],
  [/@qoder-ai\/qodercli\/bundle\/qodercli\.[cm]?js$/, 'qoder-cn'],
  [/@tencent-ai\/codebuddy-code\/bin\/codebuddy(?:\.[cm]?js)?$/, 'codebuddy'],
  [/@google\/gemini-cli\/(?:dist\/(?:src\/)?)?(?:gemini|index)\.[cm]?js$/, 'gemini'],
  [/@qwen-code\/qwen-code\/(?:dist\/)?(?:cli|index)\.[cm]?js$/, 'qwen-code'],
  [/@github\/copilot\/(?:npm-loader|index|cli)\.[cm]?js$/, 'copilot'],
  [/@mariozechner\/pi-coding-agent\/dist\/cli\.js$/, 'pi'],
  [/@oh-my-pi\/pi-coding-agent\/.+\.[cm]?js$/, 'omp'],
  [/(?:^|\/)(?:\.cursor-agent|cursor-agent)\/(?:versions\/)?[^/]+\/(?:index\.js|agent|cursor-agent)$/, 'cursor'],
  [/@xai-official\/grok\/(?:dist\/)?(?:cli|index)\.[cm]?js$/, 'grok'],
  [/@moonshot-ai\/kimi-code\/(?:dist\/)?(?:cli|index)\.[cm]?js$/, 'kimi'],
];
const commands =
  /^(?:acp|mcp|mcp-server|stdio|serve|server|web|run|exec|print|auth|login|logout|models|export|import|upgrade|update|completion|completions|help|plugins|extensions|config|doctor|debug|version|init|install|uninstall|sdk|agent-host|agent-host-daemon|list|status|gateway|daemon)$/;
const nonInteractive = /^(?:--(?:acp|experimental-acp|headless|stdio|server|version|help|list-sessions|list-models|print|output-format)|-v|-V|-h)(?:=|$)/;

export function terminalKind(program: string, args: readonly string[]): NativeKind | undefined {
  const name = basename(program).replace(/\.exe$/i, '');
  const kind = executable.get(name) ?? scripts.find(([pattern]) => pattern.test(program))?.[1];
  if (!kind || commands.test(args[0] ?? '') || args.some((a) => nonInteractive.test(a) || (kind !== 'opencode' && a === '-p'))) return;
  if (
    kind === 'kiro' &&
    (/^(agent|whoami|profile|settings|diagnostic|issue|crew|powers|quit|update|integrations|translate)$/.test(args[0] ?? '') ||
      args.includes('--no-interactive') ||
      args.includes('-l'))
  )
    return;
  if (kind === 'amp' && (args.some(a => /^(?:-x|--execute|--stream-json)(?:=|$)/.test(a)) ||
    /^(?:tools|permissions|usage|review|workspace|skills|tasks|doctor)$/.test(args[0] ?? '') ||
    (args[0] === 'threads' && args[1] !== 'continue'))) return;
  if (kind === 'auggie' && (/^(?:token|model|account|context|command|tools|analytics|sessions)$/.test(args[0] ?? '') ||
    (args[0] === 'session' && !['continue','resume'].includes(args[1] ?? '')))) return;
  if (kind === 'muse' && /^(trace|model-profile|skills|voice|sandbox|schema|session-message|sessions|usage)$/.test(args[0] ?? '')) return;
  if (kind === 'devin' && (/^(?:ls|rm|cloud|ssh|forward|provider|providers|plugins|doctor|settings)$/.test(args[0] ?? '') || args.includes('--cloud')))
    return;
  if (
    (kind === 'codebuddy' || kind === 'qoder-cn' || kind === 'cline') &&
    /^(?:resume-list|migrate|upgrade|config|whoami|update|auth|status)$/.test(args[0] ?? '')
  )
    return;
  if (
    kind === 'cline' &&
    (/^(connect|history|h|hook|hub|kanban|schedule|skills)$/.test(args[0] ?? '') || args.some((a) => ['--json', '--zen', '-z'].includes(a)))
  )
    return;
  if (kind === 'grok' && args[0] === 'agent' && args.includes('stdio')) return;
  if ((kind === 'gemini' || kind === 'qwen-code') && args.some((a) => /^--prompt(?:=|$)/.test(a))) return;
  if ((kind === 'pi' || kind === 'omp') && args.includes('--mode') && (args.includes('rpc') || args.includes('json'))) return;
  if (kind === 'goose' && args[0] && !args[0].startsWith('-')) {
    if (!['session', 's', 'term'].includes(args[0])) return;
    if (/^(list|remove|export|import|rename|archive|unarchive|delete|search|show)$/.test(args[1] ?? '')) return;
  }
  return kind;
}

export function nativeHint(command: string, kind: NativeKind): string | undefined {
  const args = command.split(/\s+/);
  for (let i = 1; i < args.length; i++) {
    const [flag, inline] = args[i]!.split('=', 2);
    if (
      flag === '--session' ||
      flag === '--session-id' ||
      flag === '--resume' ||
      (flag === '-s' && (openCodeStore(kind) || kind === 'kimi')) ||
      (flag === '-r' && ['gemini', 'qwen-code', 'qoder-cn', 'codebuddy', 'devin', 'hermes', 'auggie'].includes(kind)) ||
      (flag === '--id' && kind === 'cline') ||
      (flag === '--resume-id' && kind === 'kiro') ||
      (flag === 'continue' && kind === 'amp' && args[i-1] === 'threads') ||
      (flag === 'resume' && ['auggie', 'grok', 'cursor', 'muse', 'cline'].includes(kind))
    ) {
      const id = inline ?? args[i + 1];
      if (id && /^[\w-]{6,128}$/.test(id) && !['latest', 'continue', 'previous'].includes(id)) return id;
    }
  }
  return;
}
