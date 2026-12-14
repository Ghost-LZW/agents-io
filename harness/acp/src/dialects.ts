// Provider-specific ACP wire formats. The high-level mapping is shared with all other
// agents-io harnesses. See THIRD_PARTY_NOTICES.md for the reference adapters.
import type { AcpFlavor, AcpToolCallView } from './flavors.js';

export type Fields = Record<string, unknown>;
export const obj = (x: unknown): Fields | undefined => x && typeof x === 'object' && !Array.isArray(x) ? x as Fields : undefined;
export const str = (x: unknown): string | undefined => typeof x === 'string' && x.trim() ? x : undefined;
export const natural = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
const text = (...values: unknown[]) => values.map(str).find(Boolean);

type Profile = {
  label: string;
  agent: RegExp;
  asking?: string[];
  compact?: string;
  spawn?: string[];
};

// Match the executable/package identity, not the name of a model supplied by the agent.
const profiles: Record<string, Profile> = {
  opencode: { label: 'OpenCode', agent: /^(?:opencode|open-code)(?:-ai|-v2)?$/, asking: ['build'], spawn: ['task', 'delegate'] },
  kilo: { label: 'Kilo Code', agent: /^kilo(?:-?code)?$/, asking: ['code', 'build'], spawn: ['task', 'new_task'] },
  mimo: { label: 'MiMo', agent: /^mimo(?:-code)?$/, asking: ['build'], spawn: ['task'] },
  gemini: { label: 'Gemini CLI', agent: /^gemini(?:-cli)?$/, asking: ['default'], compact: 'compress', spawn: ['delegate_to_agent', 'invoke_agent', 'codebase_investigator', 'cli_help'] },
  grok: { label: 'Grok Build', agent: /^grok(?:-build|-cli)?$/, spawn: ['task', 'agent', 'spawnsubagent', 'launchsubagent'] },
  cursor: { label: 'Cursor', agent: /^cursor(?:-agent|-cli)?$/, asking: ['ask'], spawn: ['task'] },
  copilot: { label: 'GitHub Copilot', agent: /^(?:github-)?copilot(?:-cli)?$/, asking: ['agent'], spawn: ['task', 'runsubagent'] },
  kimi: { label: 'Kimi CLI', agent: /^kimi(?:-cli|-code)?$/, spawn: ['task', 'agent', 'createsubagent'] },
  codex: { label: 'Codex', agent: /^codex(?:-cli)?$/, asking: ['on-request', 'workspace-write'], spawn: ['spawn_agent', 'spawnagent'] },
  fx: { label: 'fx', agent: /^(?:vercel-)?fx$/, asking: ['ask'], spawn: ['subagent'] },
  muse: { label: 'Muse Code', agent: /^muse(?:-code)?$/, asking: ['onRequest', 'promptUnmatched'], spawn: ['spawn_agent', 'delegate_agent'] },
  kiro: { label: 'Kiro CLI', agent: /^kiro(?:-cli)?(?:-agent)?$/, spawn: ['usesubagent', 'invoke_subagent'] },
  cline: { label: 'Cline', agent: /^cline(?:-cli)?$/, spawn: ['new_task', 'usesubagent'] },
  'qwen-code': { label: 'Qwen Code', agent: /^qwen(?:-code|-cli)?$/, compact: 'compress', spawn: ['task', 'delegate_to_agent'] },
  goose: { label: 'Goose', agent: /^goose(?:-cli)?$/, asking: ['approve'], spawn: ['subagent', 'subagent__execute_task'] },
  droid: { label: 'Factory Droid', agent: /^(?:factory-)?droid(?:-cli)?$/, spawn: ['task', 'subagent'] },
  devin: { label: 'Devin', agent: /^(?:devin(?:-cli)?|affogato)$/, asking: ['ask'], spawn: ['spawn_agent', 'delegate_task'] },
  hermes: { label: 'Hermes', agent: /^hermes(?:-agent)?$/, compact: 'compress', spawn: ['delegate_task', 'spawn_subagent'] },
  omp: { label: 'Oh My Pi', agent: /^(?:omp|oh-my-pi)$/, spawn: ['task', 'subagent'] },
  pi: { label: 'Pi', agent: /^pi(?:-coding-agent)?$/, spawn: ['subagent', 'task'] },
  'qoder-cn': { label: 'Qoder', agent: /^qoder(?:-cn|-cli)?$/, spawn: ['task'] },
  dsh: { label: 'DSH', agent: /^dsh$/, spawn: ['task'] },
  amp: { label: 'Amp', agent: /^amp(?:-cli)?$/, spawn: ['task', 'finder', 'oracle'] },
  auggie: { label: 'Auggie', agent: /^(?:auggie|augment-agent)$/, spawn: ['launch-process-agent', 'sub-agent'] },
  codebuddy: { label: 'CodeBuddy', agent: /^code-?buddy(?:-cli|-code)?$/, spawn: ['task', 'agent'] },
};

function identity(name?: string | null): string {
  return (name?.split('/').pop() ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-')
    .replace(/^(?:acp-)/, '').replace(/(?:-acp(?:-server|-agent)?|-agent-client-protocol)$/, '');
}

export const extraFlavors: Record<string, AcpFlavor> = Object.fromEntries(
  Object.entries(profiles).map(([name, p]) => [name, {
    name, displayName: p.label + ' (ACP)',
    matches: (info) => p.agent.test(identity(info?.name)) || p.agent.test(identity(info?.title)),
    restrictedMode: (modes) => ['default', ...(p.asking ?? [])].find(id => modes.some(m => m.id === id)),
    compactCommand: commands => ['compact', p.compact].find(k => k && commands.some(c => c.name.replace(/^\//, '') === k))?.replace(/^/, '/'),
    compaction: call => ['compact', 'compact_conversation', 'compress_context'].includes(call.name?.toLowerCase() ?? ''),
    subagent: call => call.kind === 'subagent' || call.kind === 'workflow' ||
      ['invoke_subagent', 'spawn_agent', 'run_workflow', 'swarm', ...(p.spawn ?? [])].includes(call.name?.toLowerCase() ?? ''),
  } satisfies AcpFlavor]),
);

export const isOpenCode = (id: string): boolean => ['opencode', 'kilo', 'mimo'].includes(id);

// These extensions advertise read support. They must be sent before initialize reveals agentInfo.
export function extensionCapabilities(name: string): Fields {
  if (isOpenCode(name)) return { _meta: { 'opencode/child-session-updates': true } };
  if (name === 'cursor') return { _meta: { parameterizedModelPicker: true } };
  if (name === 'kiro') return { _meta: { kiro: { hooks: { enabled: true, v2: true } } } };
  return {};
}

export function normalizeCall(provider: string, call: AcpToolCallView): void {
  const meta = call.meta ?? {};
  const fromMeta = text(obj(meta['x.ai/tool'])?.name, meta['codebuddy.ai/toolName'],
    obj(obj(meta.goose)?.toolCall)?.toolName, obj(meta.claudeCode)?.toolName, meta.toolName);
  if (fromMeta) call.name = fromMeta;
  if (!call.name && Object.hasOwn(profiles, provider)) {
    const word = /^([\w.-]+)(?:$|:\s|\()/.exec(call.title ?? '')?.[1];
    if (word) call.name = word;
  }
  const name = call.name?.toLowerCase().replace(/-/g, '_') ?? '';
  if (!call.kind || call.kind === 'other' || call.kind === 'tool') {
    if (/^(bash|shell|execute|terminal|run_command|run_terminal_cmd|execute_command|run_shell_command|shell_command|exec_command|powershell|runcommand|execute_bash|run_in_terminal)$/.test(name)) call.kind = 'execute';
    if (/^(edit|multiedit|write|write_file|edit_file|apply_patch|replace|str_replace|write_to_file|fileedit|filewrite|fs_write|fswrite|replace_in_file)$/.test(name)) call.kind = 'edit';
    if (/^(read|read_file|readfile|cat|view|fs_read|fsread|list_directory|list_files)$/.test(name)) call.kind = 'read';
    if (/^(search|grep|glob|find|search_file_content|codesearch|codebase_search|file_search)$/.test(name)) call.kind = 'search';
    if (/^(webfetch|web_fetch|websearch|web_search|google_web_search|fetch_url)$/.test(name)) call.kind = 'fetch';
  }
  const wrapped = obj(call.rawInput);
  const input = provider === 'fx' ? obj(wrapped?.request) ?? wrapped : wrapped;
  if (!input) return;
  const command = input.command ?? input.cmd ?? input.commandLine ?? input.shell_command ?? input.Command;
  const path = text(input.path, input.file_path, input.filePath, input.target_file, input.absolute_path, input.relative_workspace_path, input.filename, input.file);
  const role = text(input.role, input.subagentType, input.subagent_type, input.agent, input.agent_type);
  const description = text(input.description, input.task, input.goal, input.title, provider === 'fx' ? input.message : undefined);
  call.rawInput = {
    ...input, ...(command !== undefined ? { command } : {}), ...(path ? { path } : {}),
    ...(role ? { role } : {}), ...(description ? { description } : {}),
  };
}

export function normalizeOutput(provider: string, call: AcpToolCallView, output: unknown, content?: string): unknown {
  if (call.kind !== 'execute') return output;
  const o = obj(output) ?? {};
  const m = obj(o.metadata);
  let exit = o.exitCode ?? o.exit_code ?? o.code ?? m?.exit;
  let stdout = text(o.stdout, o.output, o.output_for_prompt, m?.output, o.text, o.result, output);
  const value = stdout ?? content;
  if (value) {
    const tails: Record<string, RegExp> = {
      kimi: /(?:^|\n)Command failed with exit code: (-?\d+)\.$/,
      auggie: /(?:^|\n)Command exited with code (-?\d+)$/,
      droid: /(?:^|\n)\[Process exited with code (-?\d+)\]$/,
      cline: /^\[Command exited with code (-?\d+)\](?:\n|$)/,
      codebuddy: /\nExit Code: (-?\d+)\nSignal: [^\n]*$/,
      copilot: /(?:^|\n)<shellId: [^>\n]+ completed with exit code (-?\d+)>\s*$/,
      gemini: /(?:^|\n)Exit Code: (-?\d+)(?:\nSignal: [^\n]*)?(?:\nProcess Group PGID: \d+)?$/,
    };
    const trailer = tails[provider]?.exec(value);
    if (trailer) {
      exit ??= Number(trailer[1]);
      stdout = value.replace(trailer[0], '');
    }
  }
  if (exit === undefined && stdout === undefined) return output;
  const data = { ...o };
  // Grok reserves -1 for a command that has not yet produced an exit status.
  if (provider === 'grok' && exit === -1) { delete data.exit_code; delete data.exitCode; exit = undefined; }
  return { ...data, ...(stdout !== undefined ? { stdout } : {}), ...(Number.isSafeInteger(exit) ? { exitCode: exit } : {}) };
}

/** Keep the provider's error visible, including when it refuses a turn before any assistant text. */
export function promptFailure(error: unknown): { code: string; message: string; retryable: boolean } {
  const e = obj(error);
  const data = obj(e?.data);
  const reason = str(data?.errorName) ?? '';
  const status = e?.code ?? data?.status;
  const message = error instanceof Error ? error.message : str(e?.message) ?? String(error);
  const quota = status === 429 || data?.status === 429 || /rate[_ .-]?limit|usage[_ .-]?limit|quota(?: exceeded| exhausted)?/i.test(reason + ' ' + message);
  const login = status === -32000 || status === 401 || data?.status === 401 || /authentication required|not signed in|invalid api key/i.test(message);
  const retry = natural(data?.retryAfterMs);
  const reset = natural(data?.resetsAt) ?? (retry !== undefined ? Date.now() + retry : undefined);
  const when = reset && reset > Date.now() && reset < 8640000000000000 ? ' (resets ' + new Date(reset).toISOString() + ')' : '';
  return { code: quota ? 'rate_limit' : login ? 'authentication_required' : 'prompt_failed', message: message + (quota ? when : ''), retryable: quota };
}
