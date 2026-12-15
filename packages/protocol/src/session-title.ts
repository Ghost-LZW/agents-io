import type { HarnessModule } from './harness-module.js';
import { secretLooking } from './model-source.js';
import { withoutPlaceholders } from './title-line.js';

/** A display default. Ownership is recorded at creation, never inferred from this string. */
export const UNTITLED_TAB = 'Untitled';

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
const ESCAPE = /(?:\^\[\[|\\(?:x1b|u001b|033)\[|\[\?(?:2004|1049|1004|25)[hl])/i;
const CREDENTIAL = /(?:\b(?:[\w-]*(?:token|secret|password|passwd|api[ _-]?key|cookie|authorization|credential)s?)["']?\s*(?:[:=：]|\b(?:is|to)\s+)|\bbearer\s+\S{6,}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)\S+|:\/\/[^\s/]+:[^\s/]+@|\b(?:ya29\.|[a-z]+_(?:access|refresh|token|key|secret)_)[\w-]{16,}|-----BEGIN |(?:密码|密钥|令牌|パスワード)\s*[:：=是])/iu;
const SHELL = /^(?:[!$>%@/\x60{<❯›~-]|\.\.?\/|[A-Za-z_]\w*=|[\w.-]+@[\w.-]+[: ]|(?:cd|pwd|ls|cat|echo|rm|mv|cp|mkdir|chmod|grep|rg|ps|exec|env|export|sudo|source|sh|zsh|bash|fish|ssh|curl|wget|git|npm|pnpm|yarn|npx|node|python3?|cargo|docker|herdr|aio)(?:\s|$))/;
// Words that are also ordinary requests ("make it faster", "find the cause") need shell syntax.
const SHELL_ARGS = /^(?:find(?:$|\s+[-./~])|kill\s+[-\d%]|make(?:\s+\S+)?$|make\s+(?:[-./]|\S+\s+[A-Z_]+=))/;
const COMMAND = /(?:^|\s)--?[a-z][\w-]*(?:=|\s|$)|&&|\|\||\$\(|\s[|;>]\s|^\[\s*[{"]|^\[(?:system|assistant|user|tool|agent)\b|^\[\d{2,4}[-:]/i;
const DISPATCH = /^(?:\[(?:from (?:agent|worker)|worker|dispatch|agents-io wake|muster)\b|from (?:agent|worker) \S+\s*:|(?:worker task|assigned task|task brief)\s*[:：]|#+\s*(?:task|brief)\b)/i;
const SETUP = /^(?:#{1,6}\s*)?(?:you (?:are|will act as|have been (?:assigned|dispatched|tasked))|follow these instructions|do not respond to this message|act as|your (?:role|task) is|you continue the work of session|(?:critical rules|instructions|system(?: prompt)?|assistant|developer|user|tool|task|role|context|environment|working directory|session id|cwd|model|usage)\s*[:：]|agents\.md|facts at dispatch|the brief\b|how to answer\b|task notification|a background task finished|a system prompt|a message from another agent|你是|你的角色|请扮演|あなたは)/i;
const POINTER = /^(?:(?:(?:please|pls)\s+)?(?:read|do|implement|open|see|follow|check|review|run|execute|look at)\s+|请?(?:读(?:取)?|阅读|看|查看|按(?:照)?|执行)\s*)?["'\x60]?(?:[a-z][\w+.-]*:\/\/|~?\/|\.\.?\/|[\w.-]+\/[\w.-]+|[\w.-]+\.md(?:\s|$))/i;
const DEFAULT_NAME = /^(?:#?\d+|(?:tab|window)(?:[ _-]*\d+)?|default|untitled|new (?:chat|conversation|session|thread)|(?:ba|z|fi)?sh|terminal|\(empty\)|\[\d+ images?\])$/i;
const STATUS = /(?:[\u2800-\u28ff✢✳✶✻✽⋆⏳◐◓◑◒]|^(?:[●•◦⏺✦]\s*)?(?:working|thinking|loading|running|starting|initializing|connecting|reconnecting|busy|processing|waiting(?: for (?:input|approval|user))?|action required|ready|done|idle|compacting|正在思考|处理中|思考中|実行中)(?:\s*[.·…:|(—-]|\s*$))/iu;

function unsafe(line: string): boolean {
  return CONTROL.test(line) || ESCAPE.test(line) || CREDENTIAL.test(line) || secretLooking(line);
}

/** Limit in UTF-16 units (the wire's bound), keeping surrogate pairs intact. */
function clip(line: string, max: number): string {
  if (line.length <= max) return line;
  return line.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…';
}

export type AutomaticTitle = (text: string, agent?: string, native?: boolean) => string | undefined;

/** Snapshot the registered kinds once. Replay must not depend on live bindings, PATH or instance names. */
export function automaticTitleFor(modules: readonly Pick<HarnessModule, 'defaults' | 'declares'>[]): AutomaticTitle {
  const programs = new Set<string>();
  const names = new Set<string>();
  for (const { defaults, declares } of modules) {
    for (const { program } of defaults?.skillDirs ?? []) if (program) programs.add(program);
    for (const program of defaults?.titleAliases?.programs ?? []) programs.add(program);
    if (declares?.displayName) names.add(declares.displayName.toLowerCase());
    for (const name of defaults?.titleAliases?.names ?? []) names.add(name.toLowerCase());
  }
  for (const program of programs) names.add(program.toLowerCase());

  const isHarnessCommandOrName = (line: string) => {
    if (names.has(line.toLowerCase())) return true;
    if (!programs.size) return false;
    // Match executable tokens only in command position. A capitalized product can start a topic.
    for (const part of line.split(/[;&|]/)) {
      const match = /^(?:(?:command|time|nohup) )?(["']?)([\w.-]+)\1(?:$|[<>]| (\S+))/.exec(part.trim());
      if (!match) continue;
      const program = match[2]!.replace(/\.exe$/i, '');
      if (programs.has(program)) return true;
      if (programs.has(program.toLowerCase()) && (program !== match[2] || /^(?:exec|resume|run)$/i.test(match[3] ?? ''))) return true;
    }
    return false;
  };

  // Inspect the whole candidate before clipping. Never walk into the body of a discarded brief.
  return (text, agent, native = false) => {
    if (typeof text !== 'string' || (native && (text.length > 200 || /[\r\n\u2028\u2029]/.test(text)))) return;
    const raw = withoutPlaceholders(text.slice(0, 4096)).split(/[\r\n\u2028\u2029]/).find(l => l.trim());
    if (!raw || raw.length > 1024 || unsafe(raw)) return;
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(line) || line.toLowerCase() === agent?.trim().toLowerCase() ||
        DEFAULT_NAME.test(line) || SETUP.test(line) || DISPATCH.test(line) ||
        SHELL.test(line) || SHELL_ARGS.test(line) || COMMAND.test(line) ||
        POINTER.test(line) || STATUS.test(line) || isHarnessCommandOrName(line)) return;
    return clip(line, 80);
  };
}

/** A single argv value. Explicit titles may match the agent or a default verbatim. */
export function sessionTabLabel(title: string): string | undefined {
  const line = title.replace(/[\r\n\t]+/g, ' ').trim();
  if (!line || line.startsWith('-') || unsafe(line)) return;
  return clip(line.replace(/\s+/g, ' '), 40);
}
