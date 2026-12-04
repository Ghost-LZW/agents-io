import { createHash } from 'node:crypto';
import type { BodyOf, KernelContext } from '@agents-io/protocol';

/*
 * "Always allow" from the hub's clients, kept here and never in the harness's own permission files
 * (the host keeps "always", not the harness). The human resolver the hub's clients answer carries
 * `allowSessionAs: "allow_once"`: a client's `allow_session` reaches the harness as a plain allow,
 * so none of the harness's own suggestions is applied (Claude Code offers a rule for a settings
 * file on disk, or a mode that stops asking about every edit). What the client meant is kept here
 * instead: the same call (the same tool with the same input) asked again in the same
 * session is allowed without asking.
 *
 * In memory only, per session and per harness binding (the log's `generation`): forgotten when the
 * plugin or the daemon restarts, and when the session's harness session is opened anew (a reset,
 * another harness, a terminal taking it over); that is also how an "always" is taken back. Each one
 * kept, and each call it allows, is in the daemon's log. Per session, not per hub user: the call is
 * allowed before anyone is asked. The same command is the same call wherever the shell is by then
 * (Claude Code's shell keeps the directory a `cd` moved it to), as the CLI's own rules have it.
 *
 * What the harness says the call is: Claude Code its tool and exact input (`native.toolName`,
 * `native.input`; a shell command's prose `description` aside); Codex a command approval's command, directory and network host. Anything else is
 * never remembered: "always" is then allow once.
 */

/** Requests asked and not answered yet, remembered (the newest). */
const ASKED_MAX = 2000;
/** Calls remembered per session, and sessions with any (the newest). */
const CALLS_MAX = 500;
const SESSIONS_MAX = 500;

/** A call a request asks about, as the harness says it. */
export interface HubCall {
  /** A digest of the request's kind, the tool and its exact input. */
  id: string;
  tool: string;
}

/** The same value with every object's keys in order: two equal inputs read the same whatever order they were written in. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}

const CODEX_COMMAND = 'item/commandExecution/requestApproval';

/**
 * Fields of a shell call that say why, not what: Claude Code's model writes a new `description` for
 * every call of the same command ("Create a.txt", then "Create a.txt again"), and it never changes
 * what runs. Only for these tools: another tool's `description` (an MCP tool's) may be what it
 * writes. Nothing else is left out (a timeout, the background flag, the sandbox switch stay).
 */
const PROSE_FIELDS: Record<string, ReadonlySet<string>> = {
  Bash: new Set(['description']),
  PowerShell: new Set(['description']),
};

/** The tool and its input as the harness gives them with the request (`native`), or undefined. */
function toolOf(native: unknown): { tool: string; input: object } | undefined {
  if (!native || typeof native !== 'object') return undefined;
  const n = native as { toolName?: unknown; input?: unknown; method?: unknown; params?: unknown };
  // Claude Code: `{ toolName, input, suggestions, … }`.
  if (typeof n.toolName === 'string' && n.toolName) {
    if (!n.input || typeof n.input !== 'object' || Array.isArray(n.input)) return undefined;
    const prose = PROSE_FIELDS[n.toolName];
    const input = prose ? Object.fromEntries(Object.entries(n.input).filter(([k]) => !prose.has(k))) : n.input;
    return { tool: n.toolName, input };
  }
  // Codex: the JSON-RPC request. A command: what runs, where, and the network host it asks for (not the ids of this turn).
  if (n.method === CODEX_COMMAND && n.params && typeof n.params === 'object') {
    const p = n.params as { kind?: unknown; command?: unknown; cwd?: unknown; environmentId?: unknown; networkApprovalContext?: unknown };
    if (typeof p.command !== 'string' || !p.command) return undefined;
    return { tool: 'command', input: { kind: p.kind ?? null, command: p.command, cwd: p.cwd ?? null, environmentId: p.environmentId ?? null, network: p.networkApprovalContext ?? null } };
  }
  return undefined;
}

/** What a request asks to run, when its harness says exactly (a question, or no tool and input: undefined). */
export function callOf(req: BodyOf<'request.opened'>, native: unknown): HubCall | undefined {
  if (req.kind === 'question' || !req.allowedDecisions.includes('allow_session')) return undefined;
  const t = toolOf(native);
  if (!t) return undefined;
  const id = createHash('sha256').update(JSON.stringify([req.kind, t.tool, canonical(t.input)])).digest('hex');
  return { id, tool: t.tool.slice(0, 80) };
}

/** The line shown with a request the hub's clients may answer "always": what that keeps. */
export function alwaysNote(call: HubCall | undefined): string {
  return call
    ? `Always: this same ${call.tool} call, with the same input, runs without asking again in this session, for every hub user (a command wherever the shell is by then), until the daemon restarts or the session starts over; no rule is written to the agent's settings.`
    : 'Always counts as allow once here: no rule is kept for this request, and none is written to the agent\'s settings.';
}

export class HubAlways {
  /** Session key → the harness binding they were allowed in, and the calls. */
  private readonly allowed = new Map<string, { generation: number; calls: Set<string> }>();
  /** Session key and request id → the call it asks about. */
  private readonly asked = new Map<string, HubCall>();

  constructor(private readonly k: Pick<KernelContext, 'events' | 'head' | 'log'>) {}

  /** The request asks for a call allowed "always" in this session's current harness binding (said in the daemon's log). */
  allows(sessionKey: string, requestId: string, call: HubCall): boolean {
    const a = this.allowed.get(sessionKey);
    if (a === undefined || !a.calls.has(call.id) || a.generation !== this.generation(sessionKey)) return false;
    this.k.log('info', `xm hub: request ${requestId} of session ${sessionKey} (${call.tool}) allowed: a hub client answered "always" to the same call`);
    return true;
  }

  /** A request asked of the hub's clients that "always" would keep. */
  asking(sessionKey: string, requestId: string, call: HubCall): void {
    const at = `${sessionKey}\n${requestId}`;
    this.asked.delete(at);
    this.asked.set(at, call);
    if (this.asked.size > ASKED_MAX) this.asked.delete(this.asked.keys().next().value!);
  }

  /** A client answered the request `allow_session`, and the session took the answer. */
  granted(sessionKey: string, requestId: string): void {
    const at = `${sessionKey}\n${requestId}`;
    const call = this.asked.get(at);
    this.asked.delete(at);
    const generation = this.generation(sessionKey);
    if (call === undefined || generation === undefined) return;
    this.k.log('info', `xm hub: "always" kept for the call of request ${requestId} of session ${sessionKey} (${call.tool}), until the session starts over or the daemon restarts`);
    let a = this.allowed.get(sessionKey);
    // Another binding since (a reset, another harness): what was allowed in the last one is gone.
    if (!a || a.generation !== generation) a = { generation, calls: new Set() };
    this.allowed.delete(sessionKey);
    this.allowed.set(sessionKey, a);
    a.calls.delete(call.id);
    a.calls.add(call.id);
    if (a.calls.size > CALLS_MAX) a.calls.delete(a.calls.values().next().value!);
    if (this.allowed.size > SESSIONS_MAX) this.allowed.delete(this.allowed.keys().next().value!);
  }

  clear(): void {
    this.allowed.clear();
    this.asked.clear();
  }

  /** The harness binding the session's log is on now: its last event's. */
  private generation(sessionKey: string): number | undefined {
    const head = this.k.head(sessionKey);
    if (head <= 0) return undefined;
    return this.k.events(sessionKey, head - 1).at(-1)?.generation;
  }
}
