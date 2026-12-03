import {
  normalizeAgentKind,
  stampOutboundPeerMessage,
  type AgentKind,
  type DispatchAuditEntry,
  type DispatchRequest,
  type DispatchResult,
  type NativeChannelOutcome,
  type NativeSessionInfo,
} from './types.js';
import { CodexNativeChannel, type CodexNativeConfig, type CodexNativeDeps } from './codex.js';
import { ClaudeNativeChannel, type ClaudeNativeConfig, type ClaudeNativeDeps } from './claude.js';
import { HerdrFallbackChannel, type HerdrFallbackConfig, type HerdrFallbackDeps } from './herdr.js';

export interface NativeDispatchLoopGuardConfig {
  /** Max agent-to-agent hop depth allowed. Default 8 (matching core LoopGuard). */
  maxHops?: number;
  /** Max dispatches per `(sender, targetKind:target)` pair within `windowMs`. Default 10. */
  maxTurns?: number;
  /** Sliding window duration in ms. Default 15 minutes (900000). */
  windowMs?: number;
}

export interface NativeDispatchConfig {
  /**
   * Per-agent-kind toggle for native channels (default: `true` for `'codex'` and `'claude-code'`,
   * `false` for all other kinds). Setting e.g. `{ codex: false }` or `{ 'claude-code': false }`
   * forces immediate fallback to herdr for that kind.
   */
  native?: Partial<Record<AgentKind, boolean>>;
  codex?: CodexNativeConfig & { enabled?: boolean };
  claude?: ClaudeNativeConfig & { enabled?: boolean };
  herdr?: HerdrFallbackConfig & { enabled?: boolean };
  loopGuard?: NativeDispatchLoopGuardConfig;
}

export interface NativeDispatchDeps {
  codex?: CodexNativeDeps;
  claude?: ClaudeNativeDeps;
  herdr?: HerdrFallbackDeps;
  now?: () => number;
  maxAuditEntries?: number;
}

const DEFAULT_MAX_HOPS = 8;
const DEFAULT_MAX_TURNS = 10;
const DEFAULT_WINDOW_MS = 15 * 60_000;

/**
 * Selects the delivery channel by target agent kind:
 * 1. Codex -> shared daemon (`turn/start` when idle, `codex queue` when busy).
 * 2. Claude Code -> official non-bare peer session (`SendMessage`, `crossSessionInbound: "accept"`).
 * 3. Other harnesses (Antigravity, ACP, etc.) -> always fallback.
 * 4. When native is disabled, unsupported, or unreachable -> fallback to `herdr`.
 *
 * Enforces agent-to-agent loop guard (no human-input exemption) and stamps provenance on every message.
 */
export class NativeDispatchRouter {
  private readonly cfg: NativeDispatchConfig;
  private readonly codex: CodexNativeChannel;
  private readonly claude: ClaudeNativeChannel;
  private readonly herdr: HerdrFallbackChannel;
  private readonly now: () => number;
  private readonly maxHops: number;
  private readonly maxTurns: number;
  private readonly windowMs: number;
  private readonly maxAuditEntries: number;
  private readonly pairWindows = new Map<string, number[]>();
  private readonly auditLog: DispatchAuditEntry[] = [];

  constructor(cfg: NativeDispatchConfig = {}, deps: NativeDispatchDeps = {}) {
    this.cfg = cfg;
    this.codex = new CodexNativeChannel(cfg.codex, deps.codex);
    this.claude = new ClaudeNativeChannel(cfg.claude, deps.claude);
    this.herdr = new HerdrFallbackChannel(cfg.herdr, deps.herdr);
    this.now = deps.now ?? Date.now;
    this.maxHops = Math.max(1, cfg.loopGuard?.maxHops ?? DEFAULT_MAX_HOPS);
    this.maxTurns = Math.max(1, cfg.loopGuard?.maxTurns ?? DEFAULT_MAX_TURNS);
    this.windowMs = Math.max(1000, cfg.loopGuard?.windowMs ?? DEFAULT_WINDOW_MS);
    this.maxAuditEntries = Math.max(10, deps.maxAuditEntries ?? 200);
  }

  /** Whether native delivery is enabled for `kind` by configuration. */
  isNativeEnabled(kind: AgentKind): boolean {
    if (this.cfg.native?.[kind] === false) return false;
    if (kind === 'codex') {
      return this.cfg.codex?.enabled !== false;
    }
    if (kind === 'claude-code') {
      return this.cfg.claude?.enabled !== false;
    }
    return false;
  }

  /** Recent dispatch audit records (channel used, receipts, fallback reasons). */
  recentAudit(): readonly DispatchAuditEntry[] {
    return this.auditLog;
  }

  private recordAudit(entry: DispatchAuditEntry): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.splice(0, this.auditLog.length - this.maxAuditEntries);
    }
  }

  /**
   * Enforce loop guard for agent-to-agent dispatches.
   * Agent-to-agent messages NEVER receive human-input exemptions.
   */
  private checkLoopGuard(sender: string, targetKind: AgentKind, target: string, hop: number): string | undefined {
    if (hop > this.maxHops) {
      return `loop_guard_max_hops: hop ${hop} exceeds limit ${this.maxHops}`;
    }
    const key = `${sender} -> ${targetKind}:${target}`;
    const t = this.now();
    const cutoff = t - this.windowMs;
    const prev = (this.pairWindows.get(key) ?? []).filter((ts) => ts > cutoff);
    if (prev.length >= this.maxTurns) {
      this.pairWindows.set(key, prev);
      return `loop_guard_pair_limit: ${prev.length} agent dispatches to ${targetKind}:${target} within ${Math.round(this.windowMs / 1000)}s (limit ${this.maxTurns})`;
    }
    prev.push(t);
    this.pairWindows.set(key, prev);
    return undefined;
  }

  /** Enumerate native sessions across enabled kinds (or a specific kind). */
  async listSessions(kind?: AgentKind | string): Promise<{
    sessions: NativeSessionInfo[];
    sources: Record<string, { enabled: boolean; available: boolean; reason?: string }>;
  }> {
    const requested = kind ? normalizeAgentKind(kind) : undefined;
    const sessions: NativeSessionInfo[] = [];
    const sources: Record<string, { enabled: boolean; available: boolean; reason?: string }> = {};

    if (!requested || requested === 'codex') {
      if (!this.isNativeEnabled('codex')) {
        sources.codex = { enabled: false, available: false, reason: 'native_disabled_for_kind' };
      } else {
        const res = await this.codex.listSessions();
        sources.codex = { enabled: true, available: res.available, ...(res.reason ? { reason: res.reason } : {}) };
        sessions.push(...res.sessions);
      }
    }

    if (!requested || requested === 'claude-code') {
      if (!this.isNativeEnabled('claude-code')) {
        sources['claude-code'] = { enabled: false, available: false, reason: 'native_disabled_for_kind' };
      } else {
        const res = await this.claude.listSessions();
        sources['claude-code'] = { enabled: true, available: res.available, ...(res.reason ? { reason: res.reason } : {}) };
        sessions.push(...res.sessions);
      }
    }

    if (requested && requested !== 'codex' && requested !== 'claude-code') {
      sources[requested] = { enabled: false, available: false, reason: 'unsupported_agent_kind' };
    }

    return { sessions, sources };
  }

  /** Deliver a message natively when available & enabled, falling back to `herdr` otherwise. */
  async dispatch(req: DispatchRequest): Promise<DispatchResult> {
    const targetKind = normalizeAgentKind(req.targetKind);
    const sender = req.senderId?.trim() || (req.senderSessionKey ? `agent:${req.senderSessionKey}` : 'agent:unknown');
    const hop = (req.cause?.hop ?? 0) + 1;
    const target = req.target.trim();
    const fallbackTarget = (req.fallbackTarget?.trim() || target);
    const allowFallback = req.allowFallback !== false && this.cfg.herdr?.enabled !== false;

    if (!target) {
      return {
        ok: false,
        channelUsed: 'none',
        nativeAttempted: false,
        error: 'invalid_request: target is required',
        hop,
        sender,
      };
    }

    // 1. Loop guard check (applies to ALL agent-to-agent messages; NEVER falls back to bypass).
    const loopErr = this.checkLoopGuard(sender, targetKind, target, hop);
    if (loopErr) {
      const blocked: DispatchResult = {
        ok: false,
        channelUsed: 'none',
        nativeAttempted: false,
        error: loopErr,
        hop,
        sender,
      };
      this.recordAudit({
        at: this.now(),
        sender,
        targetKind,
        target,
        channelUsed: 'none',
        nativeAttempted: false,
        ok: false,
        error: loopErr,
        hop,
      });
      return blocked;
    }

    const stampedText = stampOutboundPeerMessage({
      text: req.text,
      sender,
      hop,
      ...(req.cause?.chain ? { chainId: req.cause.chain } : {}),
    });

    const waitForReply = req.waitForReply === true;
    const replyTimeoutMs = Math.max(1000, req.replyTimeoutMs ?? 60_000);

    // 2. Attempt native channel if supported and enabled for this agent kind.
    let nativeAttempted = false;
    let nativeFallbackReason: string | undefined;

    if (targetKind !== 'codex' && targetKind !== 'claude-code') {
      nativeFallbackReason = `unsupported_agent_kind: ${targetKind}`;
    } else if (!this.isNativeEnabled(targetKind)) {
      nativeFallbackReason = `native_disabled_for_kind: ${targetKind}`;
    } else {
      nativeAttempted = true;
      let outcome: NativeChannelOutcome;
      if (targetKind === 'codex') {
        outcome = await this.codex.deliver({ target, stampedText, waitForReply, replyTimeoutMs });
      } else {
        outcome = await this.claude.deliver({ target, stampedText, waitForReply, replyTimeoutMs });
      }

      if (outcome.delivered && outcome.channelUsed) {
        const res: DispatchResult = {
          ok: true,
          channelUsed: outcome.channelUsed,
          nativeAttempted: true,
          ...(outcome.receiptId ? { receiptId: outcome.receiptId } : {}),
          ...(outcome.reply ? { reply: outcome.reply } : {}),
          hop,
          sender,
        };
        this.recordAudit({
          at: this.now(),
          sender,
          targetKind,
          target,
          channelUsed: outcome.channelUsed,
          nativeAttempted: true,
          ok: true,
          ...(outcome.receiptId ? { receiptId: outcome.receiptId } : {}),
          hop,
        });
        return res;
      }

      nativeFallbackReason = outcome.fallbackReason;
      if (!outcome.canFallback) {
        const failed: DispatchResult = {
          ok: false,
          channelUsed: 'none',
          nativeAttempted: true,
          nativeFallbackReason,
          error: nativeFallbackReason,
          hop,
          sender,
        };
        this.recordAudit({
          at: this.now(),
          sender,
          targetKind,
          target,
          channelUsed: 'none',
          nativeAttempted: true,
          nativeFallbackReason,
          ok: false,
          error: nativeFallbackReason,
          hop,
        });
        return failed;
      }
    }

    // 3. Fallback to herdr when native was disabled, unsupported, or unreachable.
    if (!allowFallback) {
      const err = nativeFallbackReason ?? 'native_delivery_unavailable_and_fallback_disabled';
      const res: DispatchResult = {
        ok: false,
        channelUsed: 'none',
        nativeAttempted,
        ...(nativeFallbackReason ? { nativeFallbackReason } : {}),
        error: err,
        hop,
        sender,
      };
      this.recordAudit({
        at: this.now(),
        sender,
        targetKind,
        target,
        channelUsed: 'none',
        nativeAttempted,
        ...(nativeFallbackReason ? { nativeFallbackReason } : {}),
        ok: false,
        error: err,
        hop,
      });
      return res;
    }

    const fb = await this.herdr.deliver({ target: fallbackTarget, stampedText });
    const res: DispatchResult = {
      ok: fb.ok,
      channelUsed: 'fallback:herdr',
      nativeAttempted,
      ...(nativeFallbackReason ? { nativeFallbackReason } : {}),
      ...(fb.receiptId ? { receiptId: fb.receiptId } : {}),
      ...(fb.error ? { error: fb.error } : {}),
      hop,
      sender,
    };
    this.recordAudit({
      at: this.now(),
      sender,
      targetKind,
      target,
      channelUsed: 'fallback:herdr',
      nativeAttempted,
      ...(nativeFallbackReason ? { nativeFallbackReason } : {}),
      ok: fb.ok,
      ...(fb.receiptId ? { receiptId: fb.receiptId } : {}),
      ...(fb.error ? { error: fb.error } : {}),
      hop,
    });
    return res;
  }
}
