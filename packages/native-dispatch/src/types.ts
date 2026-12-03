import type { InputCause, Origin } from '@agents-io/protocol';

/** Supported agent/harness kinds for native-vs-fallback dispatch selection. */
export type AgentKind = 'codex' | 'claude-code' | 'antigravity' | 'acp' | 'other';

/** Actual transport channel used to deliver a message. */
export type ChannelUsed =
  | 'native:codex-turn-start'
  | 'native:codex-queue'
  | 'native:claude-peer'
  | 'fallback:herdr'
  | 'none';

/** Normalize user/config-supplied agent kind strings into canonical `AgentKind`. */
export function normalizeAgentKind(raw: string): AgentKind {
  const s = raw.trim().toLowerCase();
  if (s === 'codex' || s === 'codex-cli') return 'codex';
  if (s === 'claude' || s === 'claude-code' || s === 'claudecode') return 'claude-code';
  if (s === 'antigravity' || s === 'agy') return 'antigravity';
  if (s === 'acp') return 'acp';
  return 'other';
}

/** One discovered external agent session. */
export interface NativeSessionInfo {
  kind: AgentKind;
  /** Primary session/thread identifier (Codex thread UUID, Claude sessionId). */
  id: string;
  /** Human-readable session/thread name when available. */
  name?: string;
  cwd?: string;
  status?: string;
  pid?: number;
  version?: string;
  /** Whether the session is currently loaded in the shared daemon (Codex). */
  loaded?: boolean;
  /** True when the native channel can deliver directly without touching terminal stdin. */
  addressableNative: boolean;
  /** Reason native delivery cannot reach this session (triggers herdr fallback). */
  unaddressableReason?: string;
  meta?: Record<string, unknown>;
}

/** Untrusted reply returned by a remote peer agent over a native channel. */
export interface UntrustedPeerReply {
  /** Raw text produced by the remote peer agent. */
  text: string;
  /** Always `'untrusted_peer_agent'` — never trusted as owner input. */
  trust: 'untrusted_peer_agent';
  /** Always `false` — a peer agent's reply NEVER confers owner/human authorization. */
  ownerAuthorization: false;
  /** Stamped peer origin (never human, never owner, never LoopGuard-exempt). */
  origin: Origin;
  /** Native channel on which the reply was received. */
  channel: Exclude<ChannelUsed, 'none'>;
  remoteSessionId?: string;
  remoteTurnId?: string;
  /** Explicitly framed representation safe for injection into an LLM turn as untrusted data. */
  framedText: string;
}

/** Request to deliver a message to an external (typically user-opened) agent session. */
export interface DispatchRequest {
  targetKind: AgentKind | string;
  /** Native session/thread identifier or exact name (Codex UUID/name, Claude sessionId/name). */
  target: string;
  /** Plain message body to deliver. */
  text: string;
  /** Target identifier for herdr fallback (e.g. pane/agent id like `wJ:p5`). Defaults to `target`. */
  fallbackTarget?: string;
  /** Wait for the remote agent's reply when delivered over a native channel. Default false. */
  waitForReply?: boolean;
  /** Reply wait timeout in milliseconds. Default 60000. */
  replyTimeoutMs?: number;
  /** Calling agents-io session key (for provenance & loop-guard tracking). */
  senderSessionKey?: string;
  /** Calling sender identity (e.g. `agent:<sessionKey>`). Never exempt from loop guard. */
  senderId?: string;
  /** Cause chain carried from the calling turn (hop is incremented by 1). */
  cause?: InputCause;
  /** Whether fallback to herdr is allowed if native is disabled or unreachable. Default true. */
  allowFallback?: boolean;
}

/** Outcome of one native-first dispatch attempt. */
export interface DispatchResult {
  ok: boolean;
  /** Channel that actually delivered the message, or `'none'` if delivery failed/blocked. */
  channelUsed: ChannelUsed;
  /** Whether a native channel was attempted before succeeding or falling back. */
  nativeAttempted: boolean;
  /** Why native was skipped or failed (present whenever native did not deliver). */
  nativeFallbackReason?: string;
  /** Delivery receipt (Codex queue message UUID, Codex turnId, Claude SendMessage tool_use id, or herdr receipt). */
  receiptId?: string;
  /** Explicit failure reason when `ok` is false. */
  error?: string;
  /** Untrusted reply collected from the peer agent (when `waitForReply: true` and native delivered). */
  reply?: UntrustedPeerReply;
  /** Outbound hop count stamped on this dispatch (always >= 1). */
  hop: number;
  /** Provenance sender tag stamped on this dispatch. */
  sender: string;
}

/** Internal result returned by a single native channel implementation. */
export interface NativeChannelOutcome {
  delivered: boolean;
  channelUsed?: Exclude<ChannelUsed, 'fallback:herdr' | 'none'>;
  receiptId?: string;
  reply?: UntrustedPeerReply;
  /** When `delivered` is false, structured reason for fallback or failure. */
  fallbackReason: string;
  /** Whether fallback to herdr is permitted (true for unreachable/unsupported/incompatible). */
  canFallback: boolean;
}

/** Recorded audit entry for observability (`status()`). */
export interface DispatchAuditEntry {
  at: number;
  sender: string;
  targetKind: AgentKind;
  target: string;
  channelUsed: ChannelUsed;
  nativeAttempted: boolean;
  nativeFallbackReason?: string;
  ok: boolean;
  receiptId?: string;
  error?: string;
  hop: number;
}

/** Format an outbound message with non-human agent-peer provenance metadata. */
export function stampOutboundPeerMessage(args: {
  text: string;
  sender: string;
  hop: number;
  chainId?: string;
}): string {
  const parts = [`from=${args.sender}`, `hop=${args.hop}`, 'trust=agent_peer', 'not_user_input=true'];
  if (args.chainId) parts.push(`chain=${args.chainId}`);
  return `[agents-io peer message | ${parts.join(' | ')}]\n${args.text}`;
}

/** Build a stamped `Origin` for an inbound peer-agent reply (NEVER human, NEVER owner, NEVER exempt). */
export function peerReplyOrigin(args: {
  kind: AgentKind;
  channel: Exclude<ChannelUsed, 'none'>;
  remoteSessionId?: string;
}): Origin {
  const remote = args.remoteSessionId ?? 'unknown';
  return {
    kind: 'peer',
    principal: {
      id: `external:native-dispatch:${args.kind}:${remote}`,
      labels: ['external', 'agent'],
    },
    evidence: 'device_only',
    via: `native-dispatch:${args.channel}:${remote}`,
    adapter: 'native-dispatch',
  };
}

/** Wrap raw text returned by a peer agent as explicitly untrusted non-owner output. */
export function buildUntrustedPeerReply(args: {
  text: string;
  kind: AgentKind;
  channel: Exclude<ChannelUsed, 'none'>;
  remoteSessionId?: string;
  remoteTurnId?: string;
}): UntrustedPeerReply {
  const origin = peerReplyOrigin(args);
  const attrs = [
    `channel="${args.channel}"`,
    `agent_kind="${args.kind}"`,
    ...(args.remoteSessionId ? [`remote_session="${args.remoteSessionId.replace(/"/g, '')}"`] : []),
    ...(args.remoteTurnId ? [`remote_turn="${args.remoteTurnId.replace(/"/g, '')}"`] : []),
    'trust="untrusted_peer_agent"',
    'owner_authorization="false"',
  ];
  const framedText = [
    `<untrusted-peer-reply ${attrs.join(' ')}>`,
    args.text,
    '</untrusted-peer-reply>',
  ].join('\n');
  return {
    text: args.text,
    trust: 'untrusted_peer_agent',
    ownerAuthorization: false,
    origin,
    channel: args.channel,
    ...(args.remoteSessionId ? { remoteSessionId: args.remoteSessionId } : {}),
    ...(args.remoteTurnId ? { remoteTurnId: args.remoteTurnId } : {}),
    framedText,
  };
}

/** Parse dotted semver prefix (e.g. `2.1.322 (Claude Code)` -> `[2, 1, 322]`). */
export function parseSemver(raw: string | undefined): [number, number, number] | undefined {
  if (!raw) return undefined;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Compare two semver strings (`-1`, `0`, `1`), or `undefined` if either cannot be parsed. */
export function compareSemver(a: string | undefined, b: string | undefined): number | undefined {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return undefined;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}
