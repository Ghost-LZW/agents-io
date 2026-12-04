import { randomUUID } from 'node:crypto';
import { Type, type Static, type TObject } from '@sinclair/typebox';
import type {
  InputCause,
  KernelContext,
  ModuleManifest,
  ModuleToolDef,
} from '@agents-io/protocol';
import { NativeDispatchRouter, type NativeDispatchConfig } from './router.js';
import type { AgentKind } from './types.js';

const FEATURE = 'native.dispatch';
const TOOL_LIST_SESSIONS = 'native_sessions_list';
const TOOL_SEND = 'native_session_send';

const Closed = { additionalProperties: false } as const;

const NativeToggleMap = Type.Object(
  {
    codex: Type.Optional(Type.Boolean()),
    'claude-code': Type.Optional(Type.Boolean()),
    antigravity: Type.Optional(Type.Boolean()),
    acp: Type.Optional(Type.Boolean()),
    other: Type.Optional(Type.Boolean()),
  },
  Closed,
);

/** The keys of the `nativeDispatch` section (the daemon adds and owns `enabled`). */
const NativeDispatchKeys = {
  /** Per-agent-kind native toggle (set e.g. `{ codex: false }` to force fallback). */
  native: Type.Optional(NativeToggleMap),
  codex: Type.Optional(
    Type.Object(
      {
        enabled: Type.Optional(Type.Boolean()),
        socketPath: Type.Optional(Type.String({ minLength: 1 })),
        codexPath: Type.Optional(Type.String({ minLength: 1 })),
        idleDelivery: Type.Optional(Type.Union([Type.Literal('turn_start'), Type.Literal('queue')])),
        resumeIfUnloaded: Type.Optional(Type.Boolean()),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 300_000 })),
      },
      Closed,
    ),
  ),
  claude: Type.Optional(
    Type.Object(
      {
        enabled: Type.Optional(Type.Boolean()),
        claudePath: Type.Optional(Type.String({ minLength: 1 })),
        model: Type.Optional(Type.String({ minLength: 1 })),
        cwd: Type.Optional(Type.String({ minLength: 1 })),
        configDir: Type.Optional(Type.String({ minLength: 1 })),
        settings: Type.Optional(Type.String({ minLength: 1 })),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 300_000 })),
      },
      Closed,
    ),
  ),
  herdr: Type.Optional(
    Type.Object(
      {
        enabled: Type.Optional(Type.Boolean()),
        herdrPath: Type.Optional(Type.String({ minLength: 1 })),
        mode: Type.Optional(Type.Union([Type.Literal('agent_prompt'), Type.Literal('pane_run')])),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 300_000 })),
      },
      Closed,
    ),
  ),
  loopGuard: Type.Optional(
    Type.Object(
      {
        maxHops: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
        maxTurns: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
        windowMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 86_400_000 })),
      },
      Closed,
    ),
  ),
};

export type NativeDispatchSection = Static<TObject<typeof NativeDispatchKeys>> & { enabled?: boolean };

const NATIVE_DISPATCH_TOOLS: readonly ModuleToolDef[] = [
  {
    name: TOOL_LIST_SESSIONS,
    description:
      'List manually opened local agent sessions discoverable via native channels (Codex shared daemon threads, Claude Code active peer sessions) along with whether each is natively addressable.',
    input: Type.Object(
      {
        kind: Type.Optional(Type.String({ minLength: 1 })),
      },
      Closed,
    ),
    readOnly: true,
    needsTurn: false,
  },
  {
    name: TOOL_SEND,
    description:
      'Send a message to a manually opened agent session using native channels first (Codex daemon queue/turn_start, Claude Code peer SendMessage) with automatic herdr fallback, receipt/failure reason, loop-guard enforcement, and untrusted-reply framing.',
    input: Type.Object(
      {
        targetKind: Type.String({ minLength: 1 }),
        target: Type.String({ minLength: 1 }),
        text: Type.String({ minLength: 1 }),
        fallbackTarget: Type.Optional(Type.String({ minLength: 1 })),
        waitForReply: Type.Optional(Type.Boolean()),
        replyTimeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 300_000 })),
        allowFallback: Type.Optional(Type.Boolean()),
        deliverReplyToSession: Type.Optional(Type.String({ minLength: 1 })),
      },
      Closed,
    ),
    needsTurn: true,
  },
];

function toolError(msg: string): Error {
  const err = new Error(msg);
  err.name = 'ToolError';
  return err;
}

function substituteString(ctx: { substitute: (v: unknown, where: string) => unknown }, value: string, where: string): string {
  const res = ctx.substitute(value, where);
  return typeof res === 'string' ? res : String(res);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Reuse `configDir`, `settings` (path only), and `executable` from a configured `claude-code`
 * harness entry when `nativeDispatch.claude` omits them, so native peer discovery shares the
 * exact `CLAUDE_CONFIG_DIR` and gateway settings path without duplicating configuration.
 */
function findClaudeHarnessDefaults(ctx: {
  valueAt: (path: string) => unknown;
  path: (p: string) => string;
}): { configDir?: string; settings?: string; claudePath?: string } {
  const harnesses = ctx.valueAt('harnesses');
  if (!isRecord(harnesses)) return {};
  const defaultName = typeof ctx.valueAt('defaultHarness') === 'string' ? (ctx.valueAt('defaultHarness') as string) : undefined;
  const ordered: Record<string, unknown>[] = [];
  if (defaultName && isRecord(harnesses[defaultName])) {
    ordered.push(harnesses[defaultName] as Record<string, unknown>);
  }
  for (const [name, entry] of Object.entries(harnesses)) {
    if (name === defaultName || !isRecord(entry)) continue;
    ordered.push(entry);
  }
  const match = ordered.find((e) => e.use === 'claude-code');
  if (!match) return {};
  const out: { configDir?: string; settings?: string; claudePath?: string } = {};
  const rawConfigDir =
    typeof match.configDir === 'string' && match.configDir.trim()
      ? match.configDir.trim()
      : isRecord(match.env) && typeof match.env.CLAUDE_CONFIG_DIR === 'string' && match.env.CLAUDE_CONFIG_DIR.trim()
        ? match.env.CLAUDE_CONFIG_DIR.trim()
        : undefined;
  if (rawConfigDir && !rawConfigDir.startsWith('env:')) {
    out.configDir = ctx.path(rawConfigDir);
  }
  if (typeof match.settings === 'string' && match.settings.trim() && !match.settings.startsWith('env:')) {
    out.settings = ctx.path(match.settings.trim());
  }
  if (typeof match.executable === 'string' && match.executable.trim()) {
    const exe = match.executable.trim();
    out.claudePath = exe.startsWith('~') || exe.startsWith('.') || exe.includes('/') ? ctx.path(exe) : exe;
  }
  return out;
}

/**
 * Built-in feature module for native-first cross-session dispatch with herdr fallback.
 * Off by default; enable via `nativeDispatch: { enabled: true, ... }` in `aio.config.json`.
 */
export const nativeDispatchModule: ModuleManifest<NativeDispatchConfig> = {
  id: 'native-dispatch',
  kind: 'feature',
  config: {
    section: 'nativeDispatch',
    defaultEnabled: false,
    schema: NativeDispatchKeys,
    resolve: (raw, ctx) => {
      const c = (raw ?? {}) as NativeDispatchSection;
      const out: NativeDispatchConfig = {};
      if (c.native !== undefined) {
        out.native = { ...c.native } as Partial<Record<AgentKind, boolean>>;
      }
      if (c.codex !== undefined) {
        out.codex = {
          ...(c.codex.enabled !== undefined ? { enabled: c.codex.enabled } : {}),
          ...(c.codex.socketPath !== undefined ? { socketPath: ctx.path(substituteString(ctx, c.codex.socketPath, 'nativeDispatch.codex.socketPath')) } : {}),
          ...(c.codex.codexPath !== undefined ? { codexPath: substituteString(ctx, c.codex.codexPath, 'nativeDispatch.codex.codexPath') } : {}),
          ...(c.codex.idleDelivery !== undefined ? { idleDelivery: c.codex.idleDelivery } : {}),
          ...(c.codex.resumeIfUnloaded !== undefined ? { resumeIfUnloaded: c.codex.resumeIfUnloaded } : {}),
          ...(c.codex.timeoutMs !== undefined ? { timeoutMs: c.codex.timeoutMs } : {}),
        };
      }
      const inheritedClaude = findClaudeHarnessDefaults(ctx);
      const explicitClaude = c.claude;
      if (explicitClaude !== undefined || Object.keys(inheritedClaude).length > 0) {
        out.claude = {
          ...(inheritedClaude.claudePath ? { claudePath: inheritedClaude.claudePath } : {}),
          ...(inheritedClaude.configDir ? { configDir: inheritedClaude.configDir } : {}),
          ...(inheritedClaude.settings ? { settings: inheritedClaude.settings } : {}),
          ...(explicitClaude?.enabled !== undefined ? { enabled: explicitClaude.enabled } : {}),
          ...(explicitClaude?.claudePath !== undefined ? { claudePath: substituteString(ctx, explicitClaude.claudePath, 'nativeDispatch.claude.claudePath') } : {}),
          ...(explicitClaude?.model !== undefined ? { model: substituteString(ctx, explicitClaude.model, 'nativeDispatch.claude.model') } : {}),
          ...(explicitClaude?.cwd !== undefined ? { cwd: ctx.path(substituteString(ctx, explicitClaude.cwd, 'nativeDispatch.claude.cwd')) } : {}),
          ...(explicitClaude?.configDir !== undefined ? { configDir: ctx.path(substituteString(ctx, explicitClaude.configDir, 'nativeDispatch.claude.configDir')) } : {}),
          ...(explicitClaude?.settings !== undefined ? { settings: ctx.path(substituteString(ctx, explicitClaude.settings, 'nativeDispatch.claude.settings')) } : {}),
          ...(explicitClaude?.timeoutMs !== undefined ? { timeoutMs: explicitClaude.timeoutMs } : {}),
        };
      }
      if (c.herdr !== undefined) {
        out.herdr = {
          ...(c.herdr.enabled !== undefined ? { enabled: c.herdr.enabled } : {}),
          ...(c.herdr.herdrPath !== undefined ? { herdrPath: substituteString(ctx, c.herdr.herdrPath, 'nativeDispatch.herdr.herdrPath') } : {}),
          ...(c.herdr.mode !== undefined ? { mode: c.herdr.mode } : {}),
          ...(c.herdr.timeoutMs !== undefined ? { timeoutMs: c.herdr.timeoutMs } : {}),
        };
      }
      if (c.loopGuard !== undefined) {
        out.loopGuard = { ...c.loopGuard };
      }
      return out;
    },
  },
  mcpTools: NATIVE_DISPATCH_TOOLS,
  setup: (kernel: KernelContext, cfg: NativeDispatchConfig) => {
    const router = new NativeDispatchRouter(cfg);

    return {
      tools: {
        [TOOL_LIST_SESSIONS]: async ({ args }) => {
          const kind = typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : undefined;
          return router.listSessions(kind);
        },
        [TOOL_SEND]: async ({ sessionKey, turn, args }) => {
          const targetKind = typeof args.targetKind === 'string' ? args.targetKind.trim() : '';
          const target = typeof args.target === 'string' ? args.target.trim() : '';
          const text = typeof args.text === 'string' ? args.text : '';
          if (!targetKind || !target || !text) {
            throw toolError('targetKind, target, and text are required');
          }

          // Carry the highest cause hop from the calling turn's inputs so agent-to-agent
          // chains never reset their hop count and never receive human-input exemption.
          let inheritedCause: InputCause | undefined;
          for (const inp of turn?.inputs ?? []) {
            if (inp.cause && (!inheritedCause || (inp.cause.hop ?? 0) > (inheritedCause.hop ?? 0))) {
              inheritedCause = inp.cause;
            }
          }

          const sender = `agent:${sessionKey}`;
          const res = await router.dispatch({
            targetKind,
            target,
            text,
            ...(typeof args.fallbackTarget === 'string' && args.fallbackTarget.trim() ? { fallbackTarget: args.fallbackTarget.trim() } : {}),
            waitForReply: args.waitForReply === true,
            ...(typeof args.replyTimeoutMs === 'number' ? { replyTimeoutMs: args.replyTimeoutMs } : {}),
            ...(typeof args.allowFallback === 'boolean' ? { allowFallback: args.allowFallback } : {}),
            senderSessionKey: sessionKey,
            senderId: sender,
            ...(inheritedCause ? { cause: inheritedCause } : {}),
          });

          kernel.log(
            res.ok ? 'info' : 'warn',
            `native-dispatch: ${sender} -> ${targetKind}:${target} via ${res.channelUsed} ok=${res.ok}` +
              (res.receiptId ? ` receipt=${res.receiptId}` : '') +
              (res.nativeFallbackReason ? ` fallbackReason=${res.nativeFallbackReason}` : '') +
              (res.error ? ` error=${res.error}` : ''),
          );

          // If a peer reply arrived and caller asked to deliver it into a lane, inject with strict peer origin
          // (never human, never owner, never LoopGuard-exempt) and incremented cause hop.
          const deliverTo = typeof args.deliverReplyToSession === 'string' ? args.deliverReplyToSession.trim() : undefined;
          if (res.reply && deliverTo) {
            const replyCause: InputCause = {
              chain: inheritedCause?.chain ?? `nd:${randomUUID()}`,
              hop: res.hop + 1,
              peer: res.reply.origin.principal?.id ?? `external:native-dispatch:${targetKind}:${target}`,
              basis: 'recovered',
            };
            await kernel.lanes.input(deliverTo, {
              inputId: `native-reply:${randomUUID()}`,
              content: [{ type: 'text', text: res.reply.framedText }],
              origin: res.reply.origin,
              replyRoute: null,
              channelContext: {
                nativeChannel: res.reply.channel,
                targetKind,
                untrustedPeer: true,
                ownerAuthorization: false,
              },
              cause: replyCause,
            });
          }

          return res;
        },
      },
      features: () => [FEATURE],
      status: () => ({
        enabled: true,
        nativeEnabled: {
          codex: router.isNativeEnabled('codex'),
          'claude-code': router.isNativeEnabled('claude-code'),
          antigravity: false,
          acp: false,
        },
        recentDispatches: router.recentAudit().slice(-20),
      }),
    };
  },
};
