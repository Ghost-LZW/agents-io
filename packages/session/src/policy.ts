import {
  routeKey,
  type BodyOf,
  type IdentifyArgs,
  type Identity,
  type InboundEnvelope,
  type Origin,
  type Policy,
  type ReplyRoute,
  type Resolver,
  type RunSpec,
  type TurnContext,
  type TurnDraft,
  type ControlArgs,
  type Evidence,
  type InputRecord,
  type WakeStanding,
  type Watch,
  type WatchAgentEventSource,
  type WatchSource,
  type ContactArgs,
} from '@agents-io/protocol';
import { IdentityMap, OWNER_LABEL, ownerIdentities } from './identity.js';

export type { ControlArgs };

/** Default maximum number of active watches per target session (undefined = unlimited). */
export const DEFAULT_WATCH_LIMIT: number | undefined = undefined;

/** One `policy.watchAllowlist` entry. */
export type WatchAllowlistEntry = Partial<
  Pick<WatchSource, 'channel' | 'account' | 'conversation' | 'conversationKind' | 'provider' | 'webhook' | 'schedule'>
> & { agentEvent?: WatchAgentEventSource };

/** The protocol `Policy`; kept as an alias for existing imports. */
export type SessionPolicy = Policy;

/**
 * Every hook filled in, except `admit`: routing is the `Router`'s binding tables.
 * `admit` is legacy and only present when a host app set it (see `RouterOptions.legacyAdmit`).
 */
export type FullPolicy = Required<Omit<SessionPolicy, 'admit' | 'watchLimit'>> & Pick<SessionPolicy, 'admit' | 'watchLimit'>;

export interface DefaultPolicyOptions {
  /** Owners as `${channel}:${channelUserId}`. Nobody else is identified. */
  owners: string[];
  /** This deployment's own bot accounts (`${channel}:${channelUserId}`): their messages are echoes, marked `self`. */
  selfAccounts?: string[];
  /** Agent accounts whose adapter-declared identity is accepted. */
  agentAccounts?: string[];
  /** Declared identities (from trusted agent accounts) that belong to this deployment, e.g. `runner:me/`. */
  isSelfDeclared?: (declared: string) => boolean;
  /** RunSpec base for every turn (profile is decided by the policy). */
  run?: Omit<RunSpec, 'profile'>;
  /** Route keys the owner preregistered as allowed outbound destinations. */
  routes?: string[];
  /**
   * Not used by the policy any more: owner DMs go to this session through the
   * default binding table (`ownersTable({ ownerSessionKey })`). Kept so existing
   * option objects still type-check.
   */
  ownerSessionKey?: string;
  /**
   * Evidence an input must carry to be recognised as an owner. Default
   * `platform_signed` and `dkim_pass`: an unsigned mail claiming the owner's address is a stranger.
   */
  ownerEvidence?: Evidence[];
  /**
   * Sources an agent may watch without asking anyone. Each entry matches when every
   * field it sets equals the watch's source (channel, account, conversation, conversationKind,
   * provider, webhook, schedule, agentEvent).
   */
  watchAllowlist?: WatchAllowlistEntry[];
  /** Maximum active watches per target session (default 20). */
  watchLimit?: number;
  /**
   * Which agent may contact which (`Policy.contact`): `from` / `to` are agent names or `*`,
   * `ops` limits the operations (default all). Nothing listed: every contact is denied.
   */
  agentContacts?: AgentContactRule[];
  /**
   * Agent-tenant mode (`policy.agentOwner`, TN-7): non-owner turns stay restricted and route
   * eligible approvals/questions to human/agent-rule owners (`routes: []`) when an active
   * reach path exists.
   */
  agentOwner?: boolean;
  /** Effective owner principal IDs (`policy.owners` + `identities` with `'owner'` label). */
  ownerPrincipals?: () => readonly string[];
  /** Whether an active non-default owner reach path exists for the request (black-hole guard for `agentOwner`). */
  hasOwnerReach?: (req: BodyOf<'request.opened'>, ctx: TurnContext) => boolean;
}

/** One `policy.agentContacts` entry. */
export interface AgentContactRule {
  from: string;
  to: string;
  ops?: ContactArgs['op'][];
}

/** `Policy.contact` from `policy.agentContacts`: allowed only by a matching rule (none: deny). */
export function contactAllowed(rules: readonly AgentContactRule[], a: ContactArgs): boolean {
  const name = (x: string, want: string) => want === '*' || want === x;
  return rules.some((r) => name(a.from.agent, r.from) && name(a.to.agent, r.to) && (r.ops === undefined || r.ops.includes(a.op)));
}

const OWNER = OWNER_LABEL;

export function conversationRouteKey(env: InboundEnvelope): string {
  return routeKey({
    channel: env.channel,
    account: env.account,
    conversationId: env.conversation.id,
    ...(env.conversation.threadId !== undefined ? { threadId: env.conversation.threadId } : {}),
  });
}

const isOwner = (o: Origin | undefined) => !!o?.principal?.labels.includes(OWNER);

/**
 * Read kernel-stamped wake standing ONLY on trusted `system` timer/schedule inputs (`ID-3`, `ID-6`, `WN-3`).
 * Any `wakeStanding` field on a non-system or non-timer/schedule input is ignored.
 */
export function trustedWakeStanding(i: InputRecord | undefined): WakeStanding | undefined {
  if (!i?.wakeStanding) return undefined;
  if (i.origin.kind !== 'system') return undefined;
  if (i.origin.adapter !== 'timer' && i.origin.adapter !== 'schedule') return undefined;
  return i.wakeStanding;
}

const hasOwnerStanding = (i: InputRecord) => isOwner(i.origin) || trustedWakeStanding(i)?.kind === 'owner';

/**
 * Defaults for "one owner using it for themselves" (POSITIONING §4). Every hook
 * is meant to be overridden by spreading: `{ ...defaultPolicy(o), resolve }`.
 */
export function defaultPolicy(o: DefaultPolicyOptions): FullPolicy {
  const ids = new IdentityMap([ownerIdentities(o.owners, o.ownerEvidence)], {
    ...(o.selfAccounts ? { selfAccounts: o.selfAccounts } : {}),
    ...(o.agentAccounts ? { agentAccounts: o.agentAccounts } : {}),
    ...(o.isSelfDeclared ? { isSelfDeclared: o.isSelfDeclared } : {}),
  });
  const routes = new Set(o.routes ?? []);

  return {
    async identify(a: IdentifyArgs): Promise<Identity> {
      return ids.identify(a);
    },

    async plan(turn: TurnDraft): Promise<RunSpec> {
      const base = o.run ?? turn.previous ?? { harness: 'default', model: 'default' };
      const allOwner = turn.inputs.length > 0 && turn.inputs.every(hasOwnerStanding);
      let profile: string;
      if (allOwner) {
        profile = 'bypass';
      } else if (turn.inputs.length > 0 && turn.inputs.every((i) => trustedWakeStanding(i)?.kind === 'self')) {
        // Fail closed to `'restricted'` when `profile` is absent so a self-wake can never inherit a later owner turn's profile.
        const profiles = new Set(turn.inputs.map((i) => trustedWakeStanding(i)?.profile ?? 'restricted'));
        profile = profiles.size === 1 ? [...profiles][0]! : 'restricted';
      } else {
        profile = 'restricted';
      }
      if (o.agentOwner && !allOwner) {
        profile = 'restricted';
      }
      return {
        harness: base.harness,
        model: base.model,
        ...(base.effort !== undefined ? { effort: base.effort } : {}),
        profile,
      };
    },

    async resolve(req: BodyOf<'request.opened'>, ctx: TurnContext): Promise<Resolver> {
      const effectiveOwners = (): string[] => [...new Set(o.ownerPrincipals ? o.ownerPrincipals() : o.owners)];
      const ownerInputs = ctx.inputs.length > 0 && ctx.inputs.every(hasOwnerStanding);
      // Explicit human-gated requests (e.g. credential proxy `approval: 'ask'`) must NEVER be
      // auto-allowed on `bypass` and must NEVER route to a stranger/guest.
      if (req.requireHuman === true) {
        if (o.agentOwner && !ownerInputs && o.hasOwnerReach && !o.hasOwnerReach(req, ctx)) {
          return {
            kind: 'auto',
            decision: { kind: 'deny', message: 'No active owner reach path is configured for agent-owner turn.' },
          };
        }
        const principals = new Set<string>(effectiveOwners());
        for (const i of ctx.inputs) {
          if (isOwner(i.origin) && i.origin.principal?.id) {
            principals.add(i.origin.principal.id);
          }
        }
        const route = ownerInputs ? (ctx.live?.controlRoute ?? ctx.replyRoute) : null;
        return {
          kind: 'human',
          principals: [...principals],
          routes: route ? [routeKey(route)] : [],
        };
      }
      // A question needs an actual answer from the turn's person. Auto-approving it gives
      // neither Codex nor Claude Code an answer and leaves their native request unresolved.
      if (req.kind === 'question') {
        if (ctx.live?.startedBy) {
          return {
            kind: 'human',
            principals: [ctx.live.startedBy],
            routes: ctx.live.controlRoute ? [routeKey(ctx.live.controlRoute)] : [],
          };
        }
        if (o.agentOwner && !ownerInputs) {
          if (o.hasOwnerReach && !o.hasOwnerReach(req, ctx)) {
            return {
              kind: 'auto',
              decision: { kind: 'deny', message: 'No active owner reach path is configured for agent-owner turn.' },
            };
          }
          const principals = effectiveOwners();
          return principals.length > 0
            ? { kind: 'human', principals, routes: [] }
            : { kind: 'auto', decision: { kind: 'deny', message: 'No reachable person can answer this question.' } };
        }
        const principal = ctx.owner ?? ctx.inputs.find((i) => i.origin.principal)?.origin.principal?.id;
        const route = ctx.live?.controlRoute ?? ctx.replyRoute;
        return principal && route
          ? { kind: 'human', principals: [principal], routes: [routeKey(route)] }
          : { kind: 'auto', decision: { kind: 'deny', message: 'No reachable person can answer this question.' } };
      }
      if (ctx.run.profile === 'bypass' && !(o.agentOwner && !ownerInputs)) return { kind: 'auto', decision: { kind: 'allow_once' } };
      // A turn carrying a live's delegation (decision 11 amendment): the speaker was not the owner,
      // or could not be told. Not denied outright: asked of whoever started the live, in the chat
      // they started it from, where the request's card shows up. No identified starter: nobody to ask.
      const live = ctx.live;
      if (live?.startedBy) {
        return { kind: 'human', principals: [live.startedBy], routes: live.controlRoute ? [routeKey(live.controlRoute)] : [] };
      }
      if (o.agentOwner) {
        if (o.hasOwnerReach && !o.hasOwnerReach(req, ctx)) {
          return {
            kind: 'auto',
            decision: { kind: 'deny', message: 'No active owner reach path is configured for agent-owner turn.' },
          };
        }
        const principals = effectiveOwners();
        if (principals.length > 0) {
          return { kind: 'human', principals, routes: [] };
        }
      }
      return { kind: 'auto', decision: { kind: 'deny', message: 'not allowed in restricted profile' } };
    },

    async outbound({ from, to }: { from: TurnContext | null; to: ReplyRoute }): Promise<'allow' | 'deny'> {
      const k = routeKey(to);
      if (routes.has(k)) return 'allow';
      if (!from) return 'deny';
      // A turn every triggering input of which is from an owner (plan's bypass test) can already reach
      // anything through its harness; holding back its sends and lives would cost function without
      // containing risk (decisions 4, 5). The test is on the inputs, not on `run.profile`: a turn whose
      // profile its inputs do not justify (e.g. a live delegation folded into an owner's bypass turn) is
      // not the owner speaking, and stays limited to its own reply routes and the preregistered ones.
      if (from.inputs.length > 0 && from.inputs.every(hasOwnerStanding)) return 'allow';
      const own = [from.replyRoute, ...from.inputs.map((i) => i.replyRoute)];
      return own.some((r) => r && routeKey(r) === k) ? 'allow' : 'deny';
    },

    async control({ origin, turn, op, holder }: ControlArgs): Promise<'allow' | 'deny'> {
      const owner = turn?.owner ?? null;
      const p = origin.principal;
      if (!p) return 'deny';
      if (isOwner(origin) || (owner !== null && p.id === owner)) return 'allow';
      // A session's run config (feature `session.config`): also the principal that holds it, the only
      // one that has had turns there (`ControlArgs.holder`; what it may choose is the agent's `sessionParams.models`).
      const config = op === 'set_model' || op === 'set_effort';
      return config && holder !== undefined && p.id === holder ? 'allow' : 'deny';
    },

    async escalate(_req: BodyOf<'request.opened'>, ctx: TurnContext): Promise<Resolver> {
      const ownerPrincipals = [...new Set(o.ownerPrincipals ? o.ownerPrincipals() : o.owners)];
      const ownerSet = new Set(ownerPrincipals);
      const isOwnerTurn =
        ctx.inputs.length > 0
          ? ctx.inputs.every(hasOwnerStanding)
          : ctx.owner !== undefined && ctx.owner !== null && ownerSet.has(ctx.owner);
      if (o.agentOwner && !isOwnerTurn) {
        const principals = ownerPrincipals.length > 0 ? ownerPrincipals : ctx.owner ? [ctx.owner] : [];
        return {
          kind: 'human',
          principals,
          routes: [],
        };
      }
      const owner = ctx.owner ?? null;
      return {
        kind: 'human',
        principals: owner ? [owner] : [],
        routes: ctx.replyRoute ? [routeKey(ctx.replyRoute)] : [],
      };
    },

    ...(o.watchLimit !== undefined ? { watchLimit: o.watchLimit } : {}),

    async watch({ watch, by }: { watch: Watch; by: Origin }): Promise<'allow' | 'deny'> {
      if (isOwner(by)) return 'allow';
      if (by.kind !== 'agent' && by.kind !== 'system') return 'deny';
      const src = watch.source;
      const ok = (o.watchAllowlist ?? []).some((a) => {
        if (!(['channel', 'account', 'conversation', 'conversationKind', 'provider', 'webhook', 'schedule'] as const).every((k) => a[k] === undefined || a[k] === src[k])) {
          return false;
        }
        if (a.agentEvent !== undefined) {
          if (!src.agentEvent) return false;
          return (['event', 'agent', 'sessionKey', 'machineId'] as const).every((k) => a.agentEvent![k] === undefined || a.agentEvent![k] === src.agentEvent![k]);
        }
        return true;
      });
      return ok ? 'allow' : 'deny';
    },

    async triage({ watch }: { watch: Watch; input: InputRecord }): Promise<'drop' | 'context' | 'trigger'> {
      return watch.mode === 'trigger' ? 'trigger' : 'context';
    },

    async contact(a: ContactArgs): Promise<'allow' | 'deny'> {
      return contactAllowed(o.agentContacts ?? [], a) ? 'allow' : 'deny';
    },
  };
}

/** Fill missing hooks from `defaultPolicy({ owners: [] })`. */
export function withDefaults(p: SessionPolicy = {}): FullPolicy {
  const d = defaultPolicy({ owners: [] });
  return {
    identify: p.identify?.bind(p) ?? d.identify,
    ...(p.admit ? { admit: p.admit.bind(p) } : {}),
    plan: p.plan?.bind(p) ?? d.plan,
    resolve: p.resolve?.bind(p) ?? d.resolve,
    outbound: p.outbound?.bind(p) ?? d.outbound,
    control: p.control?.bind(p) ?? d.control,
    escalate: p.escalate?.bind(p) ?? d.escalate,
    watch: p.watch?.bind(p) ?? d.watch,
    ...(p.watchLimit !== undefined ? { watchLimit: p.watchLimit } : d.watchLimit !== undefined ? { watchLimit: d.watchLimit } : {}),
    triage: p.triage?.bind(p) ?? d.triage,
    contact: p.contact?.bind(p) ?? d.contact,
  };
}
