import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  buildUntrustedPeerReply,
  compareSemver,
  type NativeChannelOutcome,
  type NativeSessionInfo,
} from './types.js';

/** Minimum Claude Code CLI version that supports cross-session messaging (`ListAgents` / `SendMessage`). */
export const MIN_CLAUDE_CROSS_SESSION_VERSION = '2.1.224';

/** Raw entry returned by `claude agents --json`. */
export interface ClaudeAgentEntry {
  pid?: number;
  cwd?: string;
  kind?: string;
  startedAt?: number;
  sessionId: string;
  name?: string;
  status?: string;
  version?: string;
  bare?: boolean;
  uid?: number;
}

/** Optional metadata read from `~/.claude/sessions/<pid>.json` for version / bare / OS-user eligibility checks (read-only). */
export interface ClaudeSessionMeta {
  pid?: number;
  sessionId?: string;
  version?: string;
  peerProtocol?: number;
  messagingSocketPath?: string;
  entrypoint?: string;
  uid?: number;
}

export interface ClaudePeerSendResult {
  ok: boolean;
  receiptId?: string;
  peerSessionId?: string;
  replyText?: string;
  error?: string;
}

export interface ClaudeNativeConfig {
  /** Path or command name of the `claude` CLI binary (default `'claude'`). */
  claudePath?: string;
  /** Optional model override for the non-bare peer relay session. */
  model?: string;
  /** Working directory for the peer relay session (default `process.cwd()`). */
  cwd?: string;
  /**
   * Claude config directory (`CLAUDE_CONFIG_DIR`, default `$CLAUDE_CONFIG_DIR` or `~/.claude`).
   * Applied to both `claude agents --json` enumeration and the peer `claude -p` worker because
   * Claude Code scopes session discovery/registration to `CLAUDE_CONFIG_DIR`.
   */
  configDir?: string;
  /**
   * Optional path to a Claude Code settings JSON file (e.g. `~/.config/claude/setting.json`).
   * Passed verbatim to `claude --settings <path>` without ever reading, copying, or logging its
   * contents; `crossSessionInbound: "accept"` is then merged via `apply_flag_settings`.
   */
  settings?: string;
  /** Command/send timeout in ms. Default 30000. */
  timeoutMs?: number;
  /** Environment for child `claude` commands. */
  env?: NodeJS.ProcessEnv;
}

export interface ClaudeNativeDeps {
  /** Override `claude agents --json` listing (for deterministic tests). */
  listAgentsJson?: () => Promise<ClaudeAgentEntry[]>;
  /** Override reading local `claude --version` (for deterministic tests). */
  getCliVersion?: () => Promise<string | undefined>;
  /** Override read-only session metadata inspection (for version/bare/uid checks). */
  readSessionMeta?: (pid: number) => Promise<ClaudeSessionMeta | undefined>;
  /** Override current OS user UID (default `process.getuid?.()`). */
  getCurrentUid?: () => number | undefined;
  /** Override process UID lookup for a target PID. */
  getProcessUid?: (pid: number) => Promise<number | undefined>;
  /** Override peer-session SendMessage relay (for deterministic tests). */
  relayViaPeerSession?: (args: {
    targetSessionId: string;
    targetName?: string;
    stampedText: string;
    waitForReply: boolean;
    replyTimeoutMs: number;
  }) => Promise<ClaudePeerSendResult>;
}

function execFileText(
  bin: string,
  args: string[],
  opts: { timeout?: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: opts.timeout ?? 15_000, env: opts.env ?? process.env, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr.trim() || stdout.trim() || err.message));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function defaultGetProcessUid(pid: number): Promise<number | undefined> {
  try {
    const { stdout } = await execFileText('ps', ['-o', 'uid=', '-p', String(pid)], { timeout: 5_000 });
    const parsed = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Extract inbound peer reply text from a Claude Code `stream-json` event frame. */
export function extractInboundPeerReply(
  frame: Record<string, unknown>,
  expectedFrom?: string[],
): { text: string; from?: string; fromSession?: string } | undefined {
  if (frame.type !== 'user') return undefined;
  const origin = frame.origin as Record<string, unknown> | undefined;
  const isPeer =
    origin?.kind === 'peer' ||
    (origin?.kind === 'task-notification' && origin?.subkind === 'peer-send-message');
  if (!isPeer) return undefined;

  const from = typeof origin?.from === 'string' ? origin.from : undefined;
  const fromSession = typeof origin?.fromSession === 'string' ? origin.fromSession : undefined;
  const fromName = typeof origin?.name === 'string' ? origin.name : undefined;
  if (expectedFrom && expectedFrom.length > 0 && (from || fromSession || fromName)) {
    const ok = expectedFrom.some(
      (e) =>
        e === from ||
        e === fromSession ||
        e === fromName ||
        (from !== undefined && from.includes(e)),
    );
    if (!ok) return undefined;
  }

  if (typeof origin?.body === 'string' && origin.body.trim()) {
    return { text: origin.body.trim(), ...(from ? { from } : {}), ...(fromSession ? { fromSession } : {}) };
  }

  const msg = frame.message as { content?: unknown } | undefined;
  if (typeof msg?.content === 'string' && msg.content.trim()) {
    return { text: msg.content.trim(), ...(from ? { from } : {}), ...(fromSession ? { fromSession } : {}) };
  }
  if (Array.isArray(msg?.content)) {
    const parts = msg.content
      .filter((b): b is { type?: string; text?: string } => !!b && typeof b === 'object')
      .map((b) => (typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean);
    const joined = parts.join('\n').trim();
    if (joined) return { text: joined, ...(from ? { from } : {}), ...(fromSession ? { fromSession } : {}) };
  }
  return undefined;
}

/**
 * Official documented Claude Code cross-session peer relay:
 * - Enumerates active sessions via `claude agents --json`.
 * - Verifies version >= 2.1.224, non-bare peer addressability, and same OS user.
 * - Spawns an official non-bare headless Claude Code peer session (`claude -p --input-format stream-json
 *   --output-format stream-json --verbose --settings '{"crossSessionInbound":"accept"}' --allowedTools ListAgents,SendMessage`)
 *   to send via `SendMessage` and optionally receive replies via `crossSessionInbound: "accept"`.
 * - NEVER connects directly to or writes to another session's `/tmp/cc-socks/<pid>.sock`.
 */
function expandHomePath(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export class ClaudeNativeChannel {
  private readonly claudePath: string;
  private readonly model: string | undefined;
  private readonly cwd: string;
  private readonly explicitConfigDir: string | undefined;
  private readonly configDir: string;
  private readonly settingsPath: string | undefined;
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly deps: ClaudeNativeDeps;

  constructor(cfg: ClaudeNativeConfig = {}, deps: ClaudeNativeDeps = {}) {
    this.claudePath = cfg.claudePath ?? 'claude';
    this.model = cfg.model;
    this.cwd = cfg.cwd ? expandHomePath(cfg.cwd) : process.cwd();
    const rawConfigDir = cfg.configDir?.trim() || cfg.env?.CLAUDE_CONFIG_DIR?.trim();
    this.explicitConfigDir = rawConfigDir ? expandHomePath(rawConfigDir) : undefined;
    this.configDir =
      this.explicitConfigDir ??
      (process.env.CLAUDE_CONFIG_DIR?.trim() ? expandHomePath(process.env.CLAUDE_CONFIG_DIR.trim()) : join(homedir(), '.claude'));
    this.settingsPath = cfg.settings?.trim() ? expandHomePath(cfg.settings.trim()) : undefined;
    this.timeoutMs = cfg.timeoutMs ?? 30_000;
    this.env = cfg.env;
    this.deps = deps;
  }

  /** Build child env ensuring `CLAUDE_CONFIG_DIR` is consistently set when configured. */
  private childEnv(): NodeJS.ProcessEnv {
    const base = { ...(this.env ?? process.env) };
    if (this.explicitConfigDir) {
      base.CLAUDE_CONFIG_DIR = this.explicitConfigDir;
    }
    return base;
  }

  private async getLocalCliVersion(): Promise<string | undefined> {
    if (this.deps.getCliVersion) return this.deps.getCliVersion();
    try {
      const { stdout } = await execFileText(this.claudePath, ['--version'], { timeout: 10_000, env: this.childEnv() });
      return stdout.trim();
    } catch {
      return undefined;
    }
  }

  private async readSessionMeta(pid: number): Promise<ClaudeSessionMeta | undefined> {
    if (this.deps.readSessionMeta) return this.deps.readSessionMeta(pid);
    const metaPath = join(this.configDir, 'sessions', `${pid}.json`);
    try {
      const st = statSync(metaPath);
      const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      return {
        ...(typeof raw.pid === 'number' ? { pid: raw.pid } : {}),
        ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
        ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
        ...(typeof raw.peerProtocol === 'number' ? { peerProtocol: raw.peerProtocol } : {}),
        ...(typeof raw.messagingSocketPath === 'string' ? { messagingSocketPath: raw.messagingSocketPath } : {}),
        ...(typeof raw.entrypoint === 'string' ? { entrypoint: raw.entrypoint } : {}),
        uid: st.uid,
      };
    } catch {
      return undefined;
    }
  }

  private async listRawAgents(): Promise<ClaudeAgentEntry[]> {
    if (this.deps.listAgentsJson) return this.deps.listAgentsJson();
    const { stdout } = await execFileText(this.claudePath, ['agents', '--json'], { timeout: this.timeoutMs, env: this.childEnv() });
    const parsed = JSON.parse(stdout.trim() || '[]');
    return Array.isArray(parsed) ? (parsed as ClaudeAgentEntry[]) : [];
  }

  async listSessions(): Promise<{ available: boolean; reason?: string; sessions: NativeSessionInfo[] }> {
    const localVersion = await this.getLocalCliVersion();
    const localCmp = compareSemver(localVersion, MIN_CLAUDE_CROSS_SESSION_VERSION);
    if (localCmp === undefined) {
      return { available: false, reason: 'claude_cli_unavailable', sessions: [] };
    }
    if (localCmp < 0) {
      return { available: false, reason: 'claude_version_below_2_1_224', sessions: [] };
    }

    let entries: ClaudeAgentEntry[];
    try {
      entries = await this.listRawAgents();
    } catch (err) {
      return { available: false, reason: `claude_agents_list_failed: ${(err as Error).message}`, sessions: [] };
    }

    const myUid = this.deps.getCurrentUid ? this.deps.getCurrentUid() : process.getuid?.();
    const sessions: NativeSessionInfo[] = [];

    for (const entry of entries) {
      const meta = entry.pid !== undefined ? await this.readSessionMeta(entry.pid) : undefined;
      const version = entry.version ?? meta?.version ?? localVersion;
      const targetUid =
        entry.uid ??
        meta?.uid ??
        (entry.pid !== undefined ? await (this.deps.getProcessUid ?? defaultGetProcessUid)(entry.pid) : undefined);

      let unaddressableReason: string | undefined;
      const verCmp = compareSemver(version, MIN_CLAUDE_CROSS_SESSION_VERSION);
      if (verCmp !== undefined && verCmp < 0) {
        unaddressableReason = 'claude_version_below_2_1_224';
      } else if (entry.bare === true || (meta && meta.peerProtocol === undefined && !meta.messagingSocketPath)) {
        unaddressableReason = 'claude_bare_session';
      } else if (myUid !== undefined && targetUid !== undefined && targetUid !== myUid) {
        unaddressableReason = 'claude_different_os_user';
      }

      sessions.push({
        kind: 'claude-code',
        id: entry.sessionId,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.cwd ? { cwd: entry.cwd } : {}),
        ...(entry.status ? { status: entry.status } : {}),
        ...(entry.pid !== undefined ? { pid: entry.pid } : {}),
        ...(version ? { version } : {}),
        loaded: true,
        addressableNative: unaddressableReason === undefined,
        ...(unaddressableReason ? { unaddressableReason } : {}),
        meta: {
          kind: entry.kind,
          ...(targetUid !== undefined ? { uid: targetUid } : {}),
        },
      });
    }

    return { available: true, sessions };
  }

  private relayWithOfficialPeerWorker(args: {
    targetSessionId: string;
    targetName?: string;
    targetPid?: number;
    stampedText: string;
    waitForReply: boolean;
    replyTimeoutMs: number;
  }): Promise<ClaudePeerSendResult> {
    if (this.deps.relayViaPeerSession) {
      return this.deps.relayViaPeerSession(args);
    }

    // Official documented peer-session mode:
    // - Non-bare `claude -p` streaming JSON session (NO `--bare`, NO `--dangerously-skip-permissions`)
    //   so it binds its own inbox socket & gets ListAgents/SendMessage.
    // - When `settings` file path is configured, pass `--settings <path>` verbatim (never read/copy it)
    //   and merge `{ crossSessionInbound: "accept" }` via `apply_flag_settings` control request.
    // - Strict least-privilege tools: ONLY ListAgents and SendMessage; no Bash/Edit/Write/Web tools.
    const cliArgs = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--replay-user-messages',
      '--verbose',
      '--permission-mode',
      'default',
      '--settings',
      this.settingsPath ?? JSON.stringify({ crossSessionInbound: 'accept' }),
      '--allowedTools',
      'ListAgents,SendMessage,ToolSearch',
      '--disallowedTools',
      'Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch',
      ...(this.model ? ['--model', this.model] : []),
    ];

    return new Promise<ClaudePeerSendResult>((resolve) => {
      let settled = false;
      let peerSessionId: string | undefined;
      let sendToolUseId: string | undefined;
      let sendConfirmed = false;
      let sendError: string | undefined;
      let stdoutBuf = '';
      let stderrBuf = '';
      let child: ChildProcess;

      try {
        child = spawn(this.claudePath, cliArgs, {
          cwd: this.cwd,
          env: this.childEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({ ok: false, error: `claude_peer_spawn_failed: ${(err as Error).message}` });
        return;
      }

      const cleanup = () => {
        clearTimeout(overallTimer);
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        if (!child.killed) {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          setTimeout(() => {
            if (!child.killed) {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore
              }
            }
          }, 1500).unref();
        }
      };

      const finish = (res: ClaudePeerSendResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      const totalBudget = args.waitForReply ? this.timeoutMs + args.replyTimeoutMs : this.timeoutMs;
      const overallTimer = setTimeout(() => {
        if (sendConfirmed) {
          // Delivery succeeded; reply simply timed out.
          finish({
            ok: true,
            ...(sendToolUseId ? { receiptId: sendToolUseId } : {}),
            ...(peerSessionId ? { peerSessionId } : {}),
          });
        } else {
          finish({ ok: false, error: 'claude_peer_send_timeout' });
        }
      }, totalBudget);
      overallTimer.unref?.();

      const expectedFrom = [
        args.targetSessionId,
        ...(args.targetName ? [args.targetName] : []),
        ...(args.targetPid !== undefined ? [`${args.targetPid}.sock`] : []),
      ];
      const targetAddr = args.targetName || args.targetSessionId;

      const handleFrame = (frame: Record<string, unknown>) => {
        if (frame.type === 'system' && frame.subtype === 'init') {
          if (typeof frame.session_id === 'string') peerSessionId = frame.session_id;
          const tools = Array.isArray(frame.tools) ? (frame.tools as string[]) : [];
          if (!tools.includes('SendMessage')) {
            finish({ ok: false, error: 'claude_peer_missing_send_message_tool' });
          }
          return;
        }

        if (frame.type === 'assistant') {
          const msg = frame.message as { content?: unknown } | undefined;
          if (Array.isArray(msg?.content)) {
            for (const blk of msg.content) {
              if (!blk || typeof blk !== 'object') continue;
              const b = blk as Record<string, unknown>;
              if (b.type === 'tool_use' && b.name === 'SendMessage' && typeof b.id === 'string') {
                sendToolUseId = b.id;
              } else if (b.type === 'text' && typeof b.text === 'string' && /failed to authenticate|oauth/i.test(b.text)) {
                sendError = b.text.trim();
              }
            }
          }
          return;
        }

        if (frame.type === 'user') {
          // 1. Check for tool_result of our SendMessage call.
          const msg = frame.message as { content?: unknown } | undefined;
          if (Array.isArray(msg?.content)) {
            for (const blk of msg.content) {
              if (!blk || typeof blk !== 'object') continue;
              const b = blk as Record<string, unknown>;
              if (b.type === 'tool_result' && sendToolUseId && b.tool_use_id === sendToolUseId) {
                if (b.is_error === true) {
                  const errText = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
                  sendError = `SendMessage error: ${errText}`;
                } else {
                  sendConfirmed = true;
                  if (!args.waitForReply) {
                    finish({
                      ok: true,
                      receiptId: sendToolUseId,
                      ...(peerSessionId ? { peerSessionId } : {}),
                    });
                    return;
                  }
                }
              }
            }
          }

          // 2. Check for inbound peer reply delivered via crossSessionInbound: "accept".
          if (args.waitForReply && sendConfirmed) {
            const inbound = extractInboundPeerReply(frame, expectedFrom);
            if (inbound) {
              finish({
                ok: true,
                ...(sendToolUseId ? { receiptId: sendToolUseId } : {}),
                ...(peerSessionId ? { peerSessionId } : {}),
                replyText: inbound.text,
              });
            }
          }
          return;
        }

        if (frame.type === 'result') {
          if (!sendConfirmed) {
            const errMsg =
              sendError ??
              (typeof frame.result === 'string' && frame.result.trim() ? frame.result.trim() : undefined) ??
              (frame.is_error ? 'claude_peer_turn_failed' : 'claude_peer_did_not_invoke_send_message');
            finish({ ok: false, error: errMsg });
          } else if (!args.waitForReply) {
            finish({
              ok: true,
              ...(sendToolUseId ? { receiptId: sendToolUseId } : {}),
              ...(peerSessionId ? { peerSessionId } : {}),
            });
          }
        }
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            handleFrame(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore non-JSON log lines
          }
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderrBuf += chunk;
        if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-4096);
      });

      child.on('error', (err) => {
        finish({ ok: false, error: `claude_peer_process_error: ${err.message}` });
      });

      child.on('exit', (code) => {
        if (!settled) {
          if (sendConfirmed) {
            finish({
              ok: true,
              ...(sendToolUseId ? { receiptId: sendToolUseId } : {}),
              ...(peerSessionId ? { peerSessionId } : {}),
            });
          } else {
            const detail = sendError ?? (stderrBuf.trim() || `exit code ${code ?? 'unknown'}`);
            finish({ ok: false, error: `claude_peer_exited: ${detail}` });
          }
        }
      });

      const relayPrompt = [
        `Relay the following message verbatim ONLY to peer Claude Code session "${targetAddr}" (sessionId: ${args.targetSessionId}) using the SendMessage tool.`,
        'If needed, call ListAgents first to confirm the exact peer address of that single session, then call SendMessage exactly once to that target with the verbatim payload below.',
        'NEVER message any other session, do not modify the payload, and do not call any other tool.',
        '',
        '--- BEGIN PAYLOAD ---',
        args.stampedText,
        '--- END PAYLOAD ---',
      ].join('\n');

      if (this.settingsPath) {
        // Merge crossSessionInbound: "accept" on top of the configured --settings file path
        // via the official streaming-JSON control request without ever reading the settings file.
        const applySettingsReq = JSON.stringify({
          type: 'control_request',
          request_id: 'nd-cross-session-inbound',
          request: {
            subtype: 'apply_flag_settings',
            settings: { crossSessionInbound: 'accept' },
          },
        });
        child.stdin?.write(applySettingsReq + '\n');
      }

      const userFrame = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: relayPrompt },
      });
      child.stdin?.write(userFrame + '\n');
    });
  }

  async deliver(args: {
    target: string;
    stampedText: string;
    waitForReply: boolean;
    replyTimeoutMs: number;
  }): Promise<NativeChannelOutcome> {
    const listed = await this.listSessions();
    if (!listed.available) {
      return {
        delivered: false,
        canFallback: true,
        fallbackReason: listed.reason ?? 'claude_cli_unavailable',
      };
    }

    const matched = listed.sessions.find((s) => s.id === args.target || (s.name && s.name === args.target));
    if (!matched) {
      // Sessions launched with `--bare` or under another OS user do not appear in `claude agents --json`.
      return {
        delivered: false,
        canFallback: true,
        fallbackReason: 'claude_session_not_found_or_bare',
      };
    }

    if (!matched.addressableNative) {
      return {
        delivered: false,
        canFallback: true,
        fallbackReason: matched.unaddressableReason ?? 'claude_session_not_addressable',
      };
    }

    const res = await this.relayWithOfficialPeerWorker({
      targetSessionId: matched.id,
      ...(matched.name ? { targetName: matched.name } : {}),
      ...(matched.pid !== undefined ? { targetPid: matched.pid } : {}),
      stampedText: args.stampedText,
      waitForReply: args.waitForReply,
      replyTimeoutMs: args.replyTimeoutMs,
    });

    if (!res.ok) {
      return {
        delivered: false,
        canFallback: true,
        fallbackReason: `claude_peer_send_failed: ${res.error ?? 'unknown'}`,
      };
    }

    const reply = res.replyText
      ? buildUntrustedPeerReply({
          text: res.replyText,
          kind: 'claude-code',
          channel: 'native:claude-peer',
          remoteSessionId: matched.id,
        })
      : undefined;

    return {
      delivered: true,
      channelUsed: 'native:claude-peer',
      receiptId: res.receiptId ?? `claude-peer:${matched.id}`,
      ...(reply ? { reply } : {}),
      fallbackReason: '',
      canFallback: false,
    };
  }
}
