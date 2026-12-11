# IO Rules: Unified Event Routing, Timed Escalation, and Session Delivery (`io-rules`)

> Status: Stage 0 Design Note (Revised after adversarial review)  
> 2026-12-11, decision 86: the appointed-agent machinery described here is merged into the ordinary answering tool. Who answers is decided by IO rules only; an appointment is an ordinary rule; review tokens, `request.appointed.reply`, MCP `reply_appointed_request`, `aio request reply` and `aio appoint` are removed (INVARIANTS RQ-8, IR-3, IR-5; docs/HOSTS.md §4.46).  
> Scope: Replaces three separate event-routing mechanisms (`feed.routes`, `policy.requests`, and `policy.appointments` / `AppointedAgentManager`) with one generic, composable **IO Rules** engine (`rules`, feature `io.rules`), while remaining 100% backwards-compatible with existing deployments, wire frames, `KernelContext` plugins, and SQLite rollbacks (`TS-7`, `MIN_READER_VERSION = 1`).  
> Related invariants: `RQ-1`–`RQ-8`, `FD-1`–`FD-5`, `WN-3`, `WN-9`, `RF-16`, `RF-17`, `RS-6`, `RS-7`, `LN-11`, `CF-6`, `ID-10`, `PB-1`, `PB-7`, `TS-1`–`TS-10`.

---

## Goal & Unified Mental Model

Today, three independent subsystems in `agents-io` decide where an event goes, when it escalates, and who may answer it:

1. **`feed.routes`** (`FeedDeliverer`) routes requests and notices to out-of-band channels with a binary `push: 'immediate' | 'on_reminder'` flag.
2. **`policy.requests`** (plus `agents.<name>.requests` and `bindings[].requests`) configures fixed-shape reminder delays (`10m`, `2h`), declared question default delays (`10m`), and expiry/parking (`24h`) inside `Lane`.
3. **`policy.appointments`** (`AppointedAgentManager`, active `Lane` agent-review orchestration, `request.appointed.reply`, `request_appointments`, `appointed_decisions`, `reply_appointed_request`) builds a parallel orchestration subsystem, a custom single-use token RPC, and two dedicated SQLite tables just to let one agent session answer another session's request.

All three are instances of **one** general question:

> **When event `E` occurs matching condition `C`, deliver it to target `T` after delay `D` with standing `S` (observe or answer), or apply a lifecycle action (`default_answer`, `expire`) if it remains unanswered.**

**IO Rules** collapses all three into one declarative mechanism:

- **One rule model (`rules`)**: A rule names the events (`on`), optional filters (`when`), and an ordered sequence of timed steps (`steps`).
- **Any chat channel is just a delivery target**: Keeping a request quiet in the owner's inbox at `0s`, pushing to `chat-channel` after `30s` unanswered, reminding once more at `2h`, and expiring/parking at `24h` are plain rule steps — zero hardcoded channel timings.
- **An agent session is just a delivery target (no second inbox, no special manager)**: Delivering an event to an agent session uses the existing session inbox (`listen_items`) and hosted `system` input wake path (`WN-3` / `RF-16`). When the step grants `standing: 'answer'`, the agent answers (or passes on) using the **ordinary answering tool** (`aio answer`, `command { command: { type: 'resolve', ... } }`, or opt-in MCP `answer_request`), authorized strictly by a server-side single-request standing grant derived from the rule that delivered it.
- **Zero breakage**: Existing `feed.routes`, `policy.requests`, `policy.appointments`, wire frames, `OpenRequest`/`FeedDelivery` fields, `KernelContext` surfaces, and external relay plugins keep working unchanged via deterministic lowering and thin compatibility aliases.

---

## Composition Map & Architectural Accounting

Every capability in `io-rules` is composed from existing general primitives before adding anything new.

### Composition Map

| Capability | Composed From (Existing General Primitives) | What Is Added (Minimal & General) |
|---|---|---|
| Event stream & session log | `Hub`, `Lane`, `events`, `session_requests` (`SqliteSessionLog`) | Nothing new (`Lane` emits standard `request.opened`, `request.resolved`, notices, `turn.completed`) |
| Agent inbox & session delivery | `ListenManager`, `listen_items`, `Gateway.deliverListenSystemInput` (`WN-3` atomic `Hub.batch`), `RS-6` durable FIFO queue, `Lane.take(..., 'withdrawn')`, `Lane.pump` away gate, `RF-17`/`OV-4` pane line (no consent since decision 85) | Additive `ListenKind` `'request'`, nullable `meta_json` on `listen_items` (carrying `delegationChain`, deterministic `inputId`, rule metadata), and `onDeliverRuleItem` direct-delivery hook in `ListenManager` (same pattern as `onDeliverTimer`) |
| Ordinary answering command | `Lane.resolveCommand`, `Lane.settle`, `ClientFrame` `command { command: { type: 'resolve', ... } }`, CLI `aio answer` (`cli.ts` + `reach-cli.ts`), `HostTools` (`CF-6` opt-in catalog) | Session-token RPC admission of `command` when `raw.command?.type === 'resolve'`; discriminated `passOn: true` resolve variant; additive `note` field; opt-in MCP tool `answer_request` |
| Out-of-band channel delivery & cross-surface close | `FeedDeliverer`, `feed_deliveries` (`feed_deliveries_dedupe`), `Outbox` (`DL-1`/`DL-2`), `matchTextReply` (`shortNum` dedup), `closeReceipts` (`FD-5`) | Parameterize `FeedDeliverer` delivery calls by rule step (`ruleId`, `stepKey`, destination, per-destination `stage`) instead of reading only `config.feed.routes` |
| Durable step scheduling, single-request grants, audit & overturns | `RequestWaitStore` (`request_wait_state` on `records.db`), `Lane.serial()` milestone timer + `RS-7` confirmation gate, `DispatchStore` | Boundary-clean `RequestScheduleDriver` injected into `LaneOptions`; additive nullable columns on `request_wait_state` (`rule_step_index`, `executed_steps_json`, `grant_scope_json`, `answered_by_json`, `decision_json`, `answer_note`, `overturn_*`), exempting `answered_by_json IS NOT NULL` from 30-day `prune()` |
| Policy, risk classification, & standing | `classifyRequestRisk` (`RQ-6`), `Policy.resolve`, `ResolvedBy`, `ID-10` origin checks, `PB-1`/`PB-7` frame allowlists | Rule validation + owner-eligibility gate + server-side grant check in `Gateway` + existing hard checks in `Lane.settle` |
| Rule storage, planner, & compat shims | `Config` (`packages/kernel/src/config.ts`), `LocalServer`, `KernelContext` | One general SQLite table `io_rules` (runtime rules + config revocations) split cleanly across `io-rules-plan.ts` (pure planner/lowering), `io-rules.ts` (`IoRuleStore` + `IoRuleEngine`), and `io-rules-compat.ts` (thin `v1` legacy aliases) |

### Added vs Removed / Replaced Accounting

| Category | Removed / Replaced | Added | Net Simplification / Justification |
|---|---|---|---|
| Kernel managers | **Removed**: `AppointedAgentManager` (`packages/kernel/src/appointed.ts`, ~1,700 LOC) | **Added**: Pure `io-rules-plan.ts`, general `io-rules.ts` (`IoRuleStore` + `IoRuleEngine`), and isolated `io-rules-compat.ts` (`v1` shims) | One general rule engine handles inbox, timed channel pushes, expiry/default steps, and agent delegation; deprecated shims are isolated for clean removal in `v2.0` |
| `Lane` (`packages/session/src/lane.ts`) | **Removed**: `LaneOptions.agentReviewer`, `startAgentReview`, `armAgentTimeout`, `escalateFromAgent`, `passUpPendingAgentRequests`, hardcoded reminder-stage coupling | **Added**: Generic `LaneOptions.requestScheduler` (`RequestScheduleDriver`), `Lane.reopenRequest(requestId, resolver, opts)`, and optional `byOverride` on `resolveCommand` | `Lane` retains zero agent-review orchestration and zero channel/rule knowledge while owning `Lane.serial()` timing, `RS-7` confirmation, and `settle()` safety invariants |
| Protocol `Resolver` (`AgentResolver`) | **Active orchestration removed; passive marker kept** | Additive `ruleId?` and `stepIndex?` on `AgentResolver` (`resolver.kind === 'agent'`) | **Why kept instead of reusing `{ kind: 'host' }`**: Reusing `{ kind: 'host' }` breaks owner preemption (`lane.ts:4885` rejects `origin.kind !== 'system'`), breaks `OpenRequest.answerable` (`gateway.ts:8941`), fires human-waiting timers prematurely (`lane.ts:3860`), collides with real `callouts.resolve` `{ kind: 'host' }` requests, and breaks `SIGKILL` hydration escalation (`lane.ts:3663`). Keeping `resolver.kind === 'agent'` strictly as a **passive state marker** preserves `Attention` (`LN-11`), owner preemption, host isolation, and `SIGKILL` escalation with zero new `Resolver` variants and zero active agent machinery in `Lane`. |
| SQLite tables | **Stopped creating**: `request_appointments`, `appointed_decisions` (existing tables on upgraded DBs are read-migrated idempotently on boot and left untouched on disk for `TS-7` rollback safety) | **Added**: 1 table `io_rules` + additive nullable columns on `request_wait_state` and `listen_items` | Net **-1** SQLite table on fresh deployments; strictly `MIN_READER_VERSION = 1` rollback-safe (see §5.2 for exact rollback visibility boundary) |
| Protocol frames & tools | **Deprecated (thin aliases in `io-rules-compat.ts`)**: `appointments.list\|add\|remove`, `request.appointed.reply`, `aio appoint`, `aio request reply`, MCP `reply_appointed_request` | **Added**: `rules.list\|add\|remove\|test`, `aio rules list\|add\|remove\|test`, session-RPC `command { command: { type: 'resolve', ... } }`, opt-in MCP `answer_request` | All new callers use one rules surface + one `resolve` command; legacy frames/tools stay functional until `v2.0` |

---

## 1. The Rule

### 1.1 Canonical Config Shape (`rules`)

IO rules live at the top-level **`rules`** key in `aio.config.json`, matching existing top-level plural collections (`agents`, `bindings`, `channels`, `modules`, `watches`, `schedules` in `packages/kernel/src/config.ts`). There is no extra `io` wrapper object in config; the wire feature name is `'io.rules'`.

```ts
// packages/protocol/src/rules.ts (TypeBox schemas + Static types)

/**
 * Duration literal: non-negative integer milliseconds OR compact duration string
 * matching /^(\d+)(ms|s|m|h|d)$/ (e.g. "0s", "30s", "10m", "2h", "24h", "7d").
 * Normalized to integer milliseconds at load/add time.
 */
export const RuleDuration = Type.Union([
  Type.Integer({ minimum: 0 }),
  Type.String({ pattern: '^[0-9]+(ms|s|m|h|d)$' }),
]);

/** User-authored rule IDs (`rules[]` in config and `rules.add`): no `:` allowed (reserves `default:` / `legacy:`). */
export const USER_RULE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';

/** Stored/returned rule IDs (`IoRule.id` and `rules.remove`): permits system-reserved `default:` and `legacy:` namespaces up to 128 chars. */
export const STORED_RULE_ID_PATTERN =
  '^(?:(?:default|legacy):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$';

export const IoEventKind = Type.Union([
  Type.Literal('request'),   // matches all request kinds (approval + question + elicitation)
  Type.Literal('approval'),  // tool_approval | file_change | permissions
  Type.Literal('question'),  // question | elicitation
  Type.Literal('failed'),    // turn.failed | delivery_uncertain | turn_cut
  Type.Literal('finished'),  // turn.completed (subject to minDurationMs)
  Type.Literal('letter'),    // mailbox / tell letter notices
  Type.Literal('stalled'),   // agent.needs_you stalled notices
  Type.Literal('notice'),    // general owner notices (incl. request lifecycle notices)
]);

export const IoRuleCondition = Type.Object(
  {
    /** Exact session keys or `prefix*` wildcards (e.g. "worker-agent:*"). */
    sessions: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    /** Agent names. */
    agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    /** Binding IDs matched via `router.explain(firstInputId)` (supports static and host bindings). */
    bindings: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    /** Specific request kinds (only meaningful when `on` includes request/approval/question). */
    kinds: Type.Optional(Type.Array(RequestKind, { minItems: 1 })),
    /** Inclusive risk bounds evaluated against `classifyRequestRisk(req)` (`RQ-6`). */
    minRisk: Type.Optional(RequestRiskLevel),
    maxRisk: Type.Optional(RequestRiskLevel),
    /** Minimum live turn duration in ms for `finished` events (requires `'finished'` in `on`). */
    minDurationMs: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export const IoRuleTarget = Type.Union([
  /** Owner's durable inbox (`requests.list` / `notices.read` / northbound display surfaces). */
  Type.Object({ kind: Type.Literal('inbox') }, { additionalProperties: false }),
  /** Out-of-band channel destination delivered via `FeedDeliverer` + `Outbox`. */
  Type.Object(
    {
      kind: Type.Literal('channel'),
      channel: Type.String({ minLength: 1 }),
      account: Type.Optional(Type.String({ minLength: 1 })),
      conversationId: Type.Optional(Type.String({ minLength: 1 })),
      threadId: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: false },
  ),
  /** Another agent session, delivered via `listen_items` + `WN-3` hosted `system` input. */
  Type.Object(
    {
      kind: Type.Literal('agent'),
      sessionKey: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  /** Terminal step: assume validated declared defaults on eligible non-high-risk `question` requests. */
  Type.Object({ kind: Type.Literal('default_answer') }, { additionalProperties: false }),
  /** Terminal step: expire an unanswered request and park its turn (never synthesize `deny`). */
  Type.Object({ kind: Type.Literal('expire') }, { additionalProperties: false }),
]);

export const IoRuleStanding = Type.Union([
  Type.Literal('observe'),
  Type.Literal('answer'),
]);

export const IoRuleStep = Type.Object(
  {
    /** Delay relative to the current phase clock (default 0 ms; MUST be 0 for `agent` `answer` steps). */
    after: Type.Optional(RuleDuration),
    target: IoRuleTarget,
    /**
     * What the target may do with the delivered event:
     * - `inbox`: defaults to `'answer'` on request events, `'observe'` on notices.
     * - `channel`: defaults to `'answer'` on request events, `'observe'` on notices.
     * - `agent`: REQUIRED (explicit over implicit — `'observe'` or `'answer'`).
     * - `default_answer` / `expire`: MUST be omitted.
     */
    standing: Type.Optional(IoRuleStanding),
    /**
     * Time limit for `target.kind === 'agent'` with `standing === 'answer'` only.
     * Bounds: [5s, 15m] (5_000..900_000 ms); default "2m" (120_000 ms).
     * Expiry always passes on to subsequent steps — NEVER answers.
     */
    timeout: Type.Optional(RuleDuration),
  },
  { additionalProperties: false },
);

export const IoRuleDraft = Type.Object(
  {
    id: Type.Optional(Type.String({ pattern: USER_RULE_ID_PATTERN })),
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    enabled: Type.Optional(Type.Boolean()), // default true
    priority: Type.Optional(Type.Integer({ minimum: -1000, maximum: 1000 })), // default 0
    on: Type.Array(IoEventKind, { minItems: 1 }),
    when: Type.Optional(IoRuleCondition),
    steps: Type.Array(IoRuleStep, { minItems: 1, maxItems: 16 }),
    ttlMs: Type.Optional(Type.Integer({ minimum: 1_000 })),
    expiresAt: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

export const IoRule = Type.Object(
  {
    id: Type.String({ pattern: STORED_RULE_ID_PATTERN }),
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    enabled: Type.Boolean(),
    priority: Type.Integer(),
    on: Type.Array(IoEventKind, { minItems: 1 }),
    when: Type.Optional(IoRuleCondition),
    steps: Type.Array(IoRuleStep, { minItems: 1, maxItems: 16 }),
    source: Type.Union([
      Type.Literal('runtime'),
      Type.Literal('config'),
      Type.Literal('legacy'),
      Type.Literal('default'),
    ]),
    createdBy: Type.String({ minLength: 1 }),
    createdAt: Type.Number(),
    expiresAt: Type.Optional(Type.Number()),
    revokedAt: Type.Optional(Type.Number()),
    revokedBy: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: true },
);
```

#### Static & Runtime Validation Rules (Config Load & `rules.add`)

1. **IDs**: User-authored IDs MUST match `USER_RULE_ID_PATTERN` (rejects `default:` / `legacy:` prefixes). Unique across config rules; runtime `rules.add` generates `rule_<hex>` if omitted and rejects collisions with existing active or revoked static/legacy rules (`conflict`, matching `appointed.ts:535`).
2. **Channel targets**: `target.channel` rejects whitespace/control chars and `CORE_CHANNEL_IDS`; config values run `substituteEnv` on `account`, `conversationId`, `threadId` (identical to `resolveFeed`).
3. **Agent targets**:
   - `standing` is **required** when `target.kind === 'agent'`.
   - When `target.kind === 'agent'` and `standing === 'answer'`:
     - `after` MUST be `0` (or omitted): rejecting `after > 0` keeps phase semantics simple and prevents ambiguous `open -> pending_agent` reverse transitions.
     - `target.sessionKey` MUST pass full `validateDelegateSession` at `rules.add` time (non-empty, not `run:*`, not an observed session, not a shared session, not an isolated module session — exact parity with `appointed.ts:459-467, 543-547`) and is re-checked at delivery time.
     - At least one of `when.sessions`, `when.agents`, or `when.bindings` MUST be non-empty (prevents accidental wildcard delegation of every session).
     - `when.kinds` (if specified) MUST NOT contain `'permissions'`; if omitted, effective allowed kinds default to `['tool_approval', 'file_change', 'question', 'elicitation']` intersected with `on` (never `'permissions'`).
     - `when.maxRisk` defaults to `'low'` if omitted and MUST be `'low'` or `'medium'` — `'high'` is **rejected at validation time** (`high_risk_human_only`, `RQ-6`).
     - `timeout` is bounded to `[5_000, 900_000]` ms (default `120_000`).
     - `on` MUST contain at least one request event (`'request'`, `'approval'`, or `'question'`).
   - When `target.kind === 'agent'` and `standing === 'observe'`:
     - `target.sessionKey` MUST NOT be a shared or isolated session (`RF-16`, refused at `rules.add` and re-checked at delivery time).
4. **Condition coherence**:
   - `when.minDurationMs` is rejected (`bad_request`) unless `on` includes `'finished'`.
   - If `on` contains only notice events (`failed`, `finished`, `letter`, `stalled`, `notice`), steps MUST have `after === 0`, MUST NOT use `standing: 'answer'`, and MUST NOT use `expire` or `default_answer`.
5. **Time bounds**:
   - `expire.after`: `[1_000, 7 * 86_400_000]` ms (`1s` to `7d`).
   - `default_answer.after`: `[1_000, 7 * 86_400_000 - 1]` ms; if the same rule also contains `expire`, `default_answer.after < expire.after`.
   - Channel/inbox `after`: `>= 0` and `< 7 * 86_400_000`.

### 1.2 Runtime Management, CLI, Frames, and `KernelContext`

IO rules are strictly **owner-only** (`ID-10`): owners (`origin.kind === 'human'` with owner principal, local CLI, or authorized non-backend read-write host connection) may list, add, remove, and test rules. Agents (session tokens), peers, non-owner humans, backend keys (`PB-1`), and read-only host keys (`PB-7`) are refused with `code: 'forbidden'`.

| Surface | Operations | Authorization |
|---|---|---|
| **CLI** (`packages/daemon/src/cli.ts`) | `aio rules list [--all] [--json]`<br>`aio rules add --file <json> \| --on <events> ... [--json]`<br>`aio rules remove <id> [--json]`<br>`aio rules test --event <kind> [--session <k>] [--agent <a>] [--binding <b>] [--req-kind <k>] [--risk <lvl>] [--duration-ms <n>] [--secret] [--json]` | Local owner CLI (not exposed in `REACH_CLI_COMMANDS` for session tokens) |
| **Local / Host Wire Frames** (`packages/protocol/src/client.ts`, `packages/kernel/src/local-server.ts`) | `rules.list { includeAll? }` → `{ rules: IoRule[] }`<br>`rules.add { rule: IoRuleDraft }` → `{ rule: IoRule }`<br>`rules.remove { ruleId }` → `{ removed: boolean, rule?: IoRule }`<br>`rules.test { sample: IoRuleTestSample }` → `{ matched: IoRuleTestMatch[], plan: IoRuleExecutionPlan, notes?: string[] }` | Owner / non-backend read-write host; **ALL four `rules.*` frames** are excluded from both `PB-1` (`BACKEND_FRAMES`, `host.ts:1200`) and `PB-7` (`READ_FRAMES`, `host.ts:1178`, `local-server.ts:537-543`) |
| **`KernelContext.rules`** (`packages/protocol/src/module.ts`, `packages/kernel/src/modules.ts`) | `list(origin, opts?)`<br>`add(origin, draft)`<br>`remove(origin, ruleId)`<br>`test(origin, sample)` | Non-builtin modules enforce `moduleOriginRefusal` + strict owner standing (`origin.kind === 'human'` & owner principal) |

**Built-in `default:*` rules cannot be removed**: `rules.remove('default:...')` returns `code: 'forbidden'` (`cannot_remove_default`). Operators override default timings or behavior by adding higher-precedence `config` or `runtime` rules.

**Mid-grant revocation (`rules.remove`)**: If a removed/revoked rule currently holds active `pending_agent` grant(s), `IoRuleEngine` immediately revokes those grants, withdraws any unstarted queued review inputs via `lane.take((i) => i.inputId === inputId, 'withdrawn')`, settles their `DispatchStore` entries as `'cancelled'`, and calls `lane.reopenRequest(..., humanResolver, { passUp: { reason: 'rule_revoked' }, waitingSince: now })` — never stranding them until timeout.

**Dry-run simulation (`aio rules test` / `rules.test`)**:
```ts
export const IoRuleTestSample = Type.Object(
  {
    event: IoEventKind,
    sessionKey: Type.Optional(Type.String({ minLength: 1 })),
    agent: Type.Optional(Type.String({ minLength: 1 })),
    bindingId: Type.Optional(Type.String({ minLength: 1 })),
    requestKind: Type.Optional(RequestKind),
    riskLevel: Type.Optional(RequestRiskLevel),
    hasSecretQuestion: Type.Optional(Type.Boolean()),
    isObservedScreenCard: Type.Optional(Type.Boolean()), // accepted and ignored since decision 68
    answeredInTerminal: Type.Optional(Type.Boolean()), // answers `none`, or a card without choices
    hasDeclaredDefaults: Type.Optional(Type.Boolean()),
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    delegationChain: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    isOwner: Type.Optional(Type.Boolean()),
    principals: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  { additionalProperties: false },
);
```
`rules.test` is strictly read-only, runs the exact same pure planner (`io-rules-plan.ts`) used at runtime, consults live daemon session/wait-graph state read-only when `sessionKey` is provided (defaulting `isOwner: true` with an explicit note in `notes[]` when omitted in synthetic CLI dry-runs), and returns matched rules, skipped agent steps with exact refusal codes, and the compiled timeline without mutating state or sending any message.

**Runtime storage (`io_rules` SQLite table)**:
- One new table on `records.db` (`CREATE TABLE IF NOT EXISTS io_rules (...) WITHOUT ROWID`), storing runtime-added rules AND revocation tombstones for static/legacy config rules (`source = 'config'` / `'legacy'` revoked via `rules.remove` stays disabled across restarts).
- `MIN_READER_VERSION` remains `1` (`TS-7`): older binaries ignore `io_rules` cleanly.

### 1.3 Owner-Eligibility Gate, Ordering, Combining, and Precedence

**Owner-eligibility gate (`ID-10`)**:
- Request IO rules evaluate **ONLY** for owner-eligible requests (`hasOwnerPrincipal(resolver) || observedOwnerSession(sessionKey)` — exact parity with `feed-deliverer.ts:611-616` and `gateway.ts:1258-1299`). Non-owner, guest, peer, or shared-room requests NEVER match owner IO rules and NEVER leak to owner channels or agent targets.

When an eligible event occurs, `IoRuleEngine.plan(event)` evaluates all active enabled rules (excluding disabled, revoked, or `expiresAt <= now` rules):

1. **Deterministic rule ordering** (highest precedence first):
   1. `priority` descending (default `0`),
   2. Specificity tier: exact `when.sessions` (`10_000`) > `prefix*` `when.sessions` (`2_000 + prefix.length`) > `when.bindings` (`1_500`) > `when.agents` (`1_000`) > wildcard (`0`),
   3. Source tier: `runtime` (`3`) > native `config` (`2`) > `legacy` (`1`) > `default` (`0`),
   4. Declaration / `createdAt` order.
2. **Combining multiple matching rules**:
   - **Inbox target (`{ kind: 'inbox' }`)**: Owner-eligible requests always have inbox visibility once in human waiting (`requests.list` / `Attention: needs_you`); an explicit `inbox` step makes that intent declarative and controls whether notice events write wait-free owner feed rows (`WaitNotice`). Multiple `inbox` steps at the same time collapse to one.
   - **Channel targets (`{ kind: 'channel', ... }`)**: **Additive across all matching rules.** If Rule A pushes to `chat-channel` at `30s` and Rule B pushes to `bot-channel` at `10m`, both steps run on schedule.
   - **Channel step deduplication**: Two matching steps targeting the **exact same destination** `(channel, account, conversationId, threadId)` at the **exact same `afterMs`** collapse to one scheduled delivery (keeping the highest-precedence `ruleId`). Distinct `afterMs` (e.g. `30s` and `2h`) are distinct stages and each fires once if still unanswered.
   - **Agent `observe` steps**: Additive (each distinct `target.sessionKey` receives at most one `listen_items` entry per event via deterministic `client_id`).
   - **Agent `answer` steps (plan-time skip vs runtime fallback)**:
     - At **plan time**, rules are scanned in precedence order. If the highest-precedence rule's `agent` `answer` candidate is ineligible (self-target, ended/unavailable, observed/shared/isolated/`run:*`, cycle, or `maxDelegationDepth` exceeded), the planner skips it and evaluates the next matching rule's candidate (emitting an escalation notice if every candidate was refused for cycle/depth — exact parity with `appointed.ts:740-767`).
     - At **runtime**, at most **one** agent holds `standing: 'answer'` for a request at a time. If that active agent passes on, times out, or fails, any remaining eligible `agent` `answer` step in the **same rule** runs next (bounded by the rule's step list, distinct from causal `maxDelegationDepth` across nested turns `A -> B -> C`!), carrying a concise combined `passUp` summary (capped at 1000 chars). Once that rule's agent steps conclude without answering, the request enters the Human-Waiting Phase (`waitingSince = now`).
   - **Single-valued lifecycle steps (`expire`, `default_answer`)**: The **highest-precedence** matching rule that includes an `expire` step sets `expireAfterMs` (and likewise for `default_answer`). Harness-supplied `req.expiresAt` and host `HumanResolver.timeoutMs` remain hard upper bounds that rules can shorten but never extend. If no explicit rule specifies `expire` (or `default_answer`), the built-in default (`24h` / `10m`) applies.
   - **Headless black-hole guard (empty-config safe)**: A headless owner turn with no `replyRoute` upgrades default-deny (`auto: deny` without custom `policy.resolve`) requests to human-waiting or agent-review **ONLY** when at least one **non-default** active rule (`source !== 'default'`) provides:
     1. a reachable running `channel` `answer` step before `effectiveExpireAt` (preserving the `push: 'on_reminder'` + `remindAfterMs: []` black-hole guard and startup warning), OR
     2. an eligible `agent` `answer` step (matching `gateway.ts:1277-1300`), OR
     3. an explicitly operator-authored (`source: 'config' | 'runtime'`) `inbox` `answer` rule.
     Built-in `default:request-lifecycle` (`source: 'default'`) **NEVER** triggers headless default-deny upgrades!
   - **Critical recovery notices**: Preserving `FeedDeliverer.ruleMatches` (`feed-deliverer.ts:2144-2146`), critical recovery notices (`delivery_uncertain`, `turn_cut`, `request.expired_parked`, `request.default_assumed`, `request.answered_by_agent`) match any active rule whose `on` includes `'notice'` (as well as the notice's primary category) and are never suppressed as `mirrored`.
   - **Completed-turn notices (`finished` + `when.minDurationMs`)**: `Gateway.maybeWriteTurnFeedNotice` (`gateway.ts:8787-8855`) computes the effective minimum `minDurationMs` across active `finished` rules matching `(sessionKey, agent)`:
     - When `waits.turnNoticeAfterMs > 0` OR a matching `finished` rule with an `inbox` step satisfies `elapsed >= minDurationMs`, `Gateway` writes the `turn.completed` `WaitNotice` (passing `durationMs` so `IoRuleEngine` evaluates each rule's own `minDurationMs`).
     - When a matching `finished` rule has ONLY `channel` / `agent` steps (no `inbox` step) and `waits.turnNoticeAfterMs === 0`, `Gateway` dispatches directly to `IoRuleEngine` without writing an unsolicited `WaitNotice` into the owner's inbox.

### 1.4 Built-In Defaults (Zero Behavior Change Without New Config)

When `rules` is omitted (or empty) in `aio.config.json`:

1. **Built-in default rule (`id: 'default:request-lifecycle'`, `source: 'default'`)**:
   - `on: ['request']`
   - `steps`:
     - `{ after: '0s', target: { kind: 'inbox' }, standing: 'answer' }`
     - `{ after: '10m', target: { kind: 'default_answer' } }` (activates only on eligible non-high-risk `question` requests whose questions all declare valid `defaultAnswer`)
     - `{ after: '24h', target: { kind: 'expire' } }`
2. **Built-in default notice rule (`id: 'default:owner-inbox'`, `source: 'default'`)**:
   - `on: ['failed', 'letter', 'stalled', 'notice']` (plus `'finished'` with `when.minDurationMs = waits.turnNoticeAfterMs` when `> 0`)
   - `steps: [{ after: '0s', target: { kind: 'inbox' }, standing: 'observe' }]`
3. **Proof of exact backwards compatibility**:
   - **Empty config (no `rules`, `feed.routes`, `policy.requests`, or `policy.appointments`)**: Because `source: 'default'` never triggers headless default-deny upgrades (§1.3), headless restricted turns still auto-deny as today. Interactive human requests enter the owner's inbox at `0s`, eligible questions assume declared defaults at `10m`, unanswered requests expire & park at `24h`, and zero channels are pushed — **100% identical to today**.
   - **Deployment with `feed.routes` and nothing else**: Each `feed.routes` entry lowers (§1.5) into a `source: 'legacy'` rule using the effective legacy reminder schedule (default `[10m, 2h]`):
     - `push: 'immediate'` (default): channel pushes at `0s` (`stage: 'initial'`, respecting `isMirrored`), `10m` (`:rem:1`), `2h` (`:rem:2`).
     - `push: 'on_reminder'`: quiet at `0s`, channel pushes at `10m` (`:rem:1`), `2h` (`:rem:2`).
     - Notice categories (`failed`, `letter`, `finished`, `stalled`, `notice`): immediate `0s` channel `observe` steps.
     - Combined with `default:request-lifecycle`, **every timestamp, `item_key`, and behavior is 100% identical to today**.

### 1.5 Deterministic Lowering of Legacy Config Forms & Deprecation Policy

All three legacy config blocks continue to be parsed, validated with existing bounds/error codes, and **deterministically lowered into canonical `IoRule` objects** (`source: 'legacy'`):

| Legacy Config Form | Deterministic Lowering to `IoRule` (`source: 'legacy'`) | Precedence & Exact Inheritance Parity |
|---|---|---|
| `policy.requests`, `agents.<name>.requests`, `bindings[].requests` (and dynamic host bindings via `router.hostTable()`) | Lowered into scoped legacy lifecycle rules:<br>• `legacy:policy:requests` (`priority: 0`)<br>• `legacy:agent:<name>:requests` (`when: { agents: [name] }`)<br>• `legacy:binding:<norm>:requests` (`when: { bindings: [id] }`, plus ephemeral `legacy:host-binding:<norm>:requests` synthesized from live `router.hostTable()` at plan time; arbitrary `Binding.id` strings are sanitized/hashed into `<norm>` so every synthesized ID strictly satisfies `STORED_RULE_ID_PATTERN` while `when.bindings` matches the raw `Binding.id`)<br>Each rule carries only the fields actually set on its layer (`default_answer`, `expire`, and legacy reminder metadata `legacyRemindAfterMs?`). | At plan time, partial fields merge in exact `policy → agent → binding` order — **100% identical to `gateway.ts:9234-9259`** (including per-agent or per-binding `remindAfterMs: []` disabling legacy reminders). Native `rules` (`config` / `runtime`) take precedence over `source: 'legacy'` when both match. |
| `feed.routes[i]` (`id`, `when`, `agents`, `to`, `label`, `push`, `enabled`) | Rule `id: 'legacy:feed:' + route.id` (preserving `legacyRouteId: route.id` so `feed_deliveries.rule_id` stays unchanged):<br>• Request categories: `push === 'immediate'` adds a `0s` channel step; timed reminder steps are expanded dynamically at plan time from the merged legacy `remindAfterMs` for `(sessionKey, agent, bindingId)` (default `[10m, 2h]`; `[]` produces zero reminder steps!).<br>• Notice categories: `0s` channel `observe` steps. | Preserves per-agent and per-binding `remindAfterMs` overrides identically to `gateway.ts:9251-9258` while emitting exact `:rem:<k>` `item_key`s and `stage: 'reminder'` metadata. |
| `policy.appointments[i]` (`id`, `appointedBy`, `delegate`, `scope`, `timeoutMs`, `enabled`) | Rule `id: 'legacy:appoint:' + apt.id` (preserving `legacyAppointmentId: apt.id`):<br>• `on: ['request']`<br>• `when: { sessions: scope.sessions, agents: scope.agents, kinds: scope.kinds, maxRisk: scope.maxRisk }`<br>• `steps: [{ after: 0, target: { kind: 'agent', sessionKey: delegate.sessionKey }, standing: 'answer', timeout: timeoutMs }]` | Exact same specificity score, precedence, and refusal semantics as before. Bidirectional ID mapping: `appointments.remove(X)` resolves runtime rule `X` first, then `'legacy:appoint:' + X`. |

**Deprecation policy**:
- `feed.routes`, `policy.requests` (`agents.<name>.requests`, `bindings[].requests`), and `policy.appointments` are **deprecated** upon `io.rules` landing (`v1.x`).
- They remain fully supported and tested throughout `v1.x` with one concise startup deprecation note when present; `aio rules list` clearly displays `source: legacy` alongside `config` / `runtime` / `default`.
- Removal is scheduled **no earlier than `v2.0`**.

---

## 2. Time in a Rule

### 2.1 Unified Timed Steps Model & Harness Deadline Clamping

There are **no** hardcoded `10m` / `2h` / `24h` timers in `Lane`, `FeedDeliverer`, or `Gateway` outside the built-in default rule (§1.4). Every timed transition is a step in `IoRule.steps`:

- **Agent-Answer Phase (`waitState = 'pending_agent'`, passive `resolver.kind === 'agent'`)**:
  - Starts at `openedAt` (`after === 0`) when an eligible `agent` `answer` step begins.
  - Bounded strictly by **both** step `timeout` and harness-supplied `req.expiresAt`:
    `agent_deadline_at = req.expiresAt !== undefined ? Math.min(now + timeoutMs, req.expiresAt) : now + timeoutMs`.
  - If `req.expiresAt !== undefined && req.expiresAt <= now` at open or upon pass-on, the request expires & parks immediately (`0` agent wake, `0` channel pushes).
  - If the agent answers, the request settles (`answered`) and **no** later human-waiting steps run.
  - If the agent passes on, hits `agent_deadline_at`, finishes its turn without answering, fails, or is unavailable, the grant is revoked and the request enters the **Human-Waiting Phase** (`Lane.reopenRequest(..., humanResolver, { waitingSince: now, passUp })`, preserving immutable `openedAt`).
- **Human-Waiting Phase (`waitState = 'open'` → `'reminded'`, `resolver.kind === 'human'`)**:
  - All remaining steps (`inbox`, `channel`, `agent` with `standing: 'observe'`, `default_answer`, `expire`) are anchored to `waitingSince`:
    - `fireAt = waitingSince + step.afterMs`
    - `effectiveExpireAt = req.expiresAt !== undefined ? Math.min(waitingSince + expireAfterMs, req.expiresAt) : waitingSince + expireAfterMs` (also capped by host `HumanResolver.timeoutMs` if present). Any step with `fireAt >= effectiveExpireAt` is skipped.
    - `default_answer` activates ONLY on eligible non-high-risk `question` requests whose questions all declare valid `defaultAnswer` (clamped by asker's `req.defaultAfterMs` if present, strictly `< effectiveExpireAt`).
    - **Pane cards (`observe.answers === 'screen'`)** arm `expire` and `default_answer` as any request does (decision 68); the answer, the default and the park are pressed in the pane (OV-5). Only a request **answered in its terminal only** (`answers: 'none'`, or a card without choices; sample `answeredInTerminal`, skip code `answered_in_terminal`) arms neither, nor an agent's answer, while timed `channel` notification steps may still run (no parking countdown).
- **Per-destination rendering `stage`**:
  - For native rules, the **first** channel push delivered to a destination `(channel, account, conversationId, threadId)` for a request renders as `stage: 'initial'` (clean request card without `"Reminder #1"` prefix — so a `30s` first push looks clean, and a `2h` second push to that same destination renders as `stage: 'reminder'`, `reminderIndex: 1`).
  - For legacy lowered `feed.routes` with `push: 'on_reminder'`, timed steps preserve `stage: 'reminder'` + 1-based `reminderIndex` for 100% compatibility with existing delivery tests.
- **Cancelling future steps on settlement**:
  - As soon as the request settles on any surface, `Lane.settle` clears `p.timer` inside `Lane.serial()` and commits terminal `request_wait_state` before/with `request.resolved` — any future channel push (e.g. `30s` or `2h`) **never fires**.

### 2.2 Worked Example: Quiet Inbox → 30s Chat Channel → 2h Reminder → 24h Park

```json
{
  "rules": [
    {
      "id": "owner-requests",
      "label": "Inbox first, then chat channel",
      "on": ["request"],
      "steps": [
        { "after": "0s",  "target": { "kind": "inbox" }, "standing": "answer" },
        { "after": "30s", "target": { "kind": "channel", "channel": "chat-channel" }, "standing": "answer" },
        { "after": "2h",  "target": { "kind": "channel", "channel": "chat-channel" }, "standing": "answer" },
        { "after": "24h", "target": { "kind": "expire" } }
      ]
    },
    {
      "id": "owner-notices",
      "on": ["failed", "letter", "finished"],
      "when": { "minDurationMs": 300000 },
      "steps": [
        { "after": "0s", "target": { "kind": "inbox" }, "standing": "observe" },
        { "after": "0s", "target": { "kind": "channel", "channel": "chat-channel" }, "standing": "observe" }
      ]
    },
    {
      "id": "helper-low-risk",
      "label": "Helper agent triages low-risk worker requests",
      "on": ["request"],
      "when": {
        "agents": ["worker-agent"],
        "kinds": ["tool_approval", "file_change", "question"],
        "maxRisk": "low"
      },
      "steps": [
        {
          "after": "0s",
          "target": { "kind": "agent", "sessionKey": "helper-agent:main" },
          "standing": "answer",
          "timeout": "2m"
        }
      ]
    }
  ]
}
```

Trace of a **high-risk** `tool_approval` from `worker-agent`:
1. `t = 0s`: `helper-low-risk` is skipped (`high` > `low`, `RQ-6`). `owner-requests` places the request in the owner's inbox (`requests.list`, `Attention: needs_you`). `chat-channel` stays silent.
2. If the owner answers at `t = 12s`: request settles, `30s` / `2h` / `24h` steps are cancelled, `chat-channel` receives **zero** messages.
3. If still unanswered at `t = 30s`: step 1 pushes once to `chat-channel` (`stage: 'initial'`, clean interactive buttons or numbered DM choices).
4. If still unanswered at `t = 2h`: step 2 pushes once more to `chat-channel` (`stage: 'reminder'`, reusing the same `shortNum` on buttonless DM channels).
5. If still unanswered at `t = 24h`: step 3 commits `request.resolved { decision: null, by: 'timeout', reason: 'expired_parked' }`, interrupts/parks the turn cleanly (never sends `deny`), closes all open `chat-channel` receipts (`FD-5`), and posts one idempotent `request.expired_parked` notice with resume instructions.

Trace of a **low-risk** `tool_approval` from `worker-agent`:
1. `t = 0s`: `helper-low-risk` activates (`waitState: 'pending_agent'`, `deadlineAt = min(t + 2m, req.expiresAt)`), delivers the request to `helper-agent:main`, and grants single-request standing. `chat-channel` is silent.
2. If `helper-agent:main` runs `aio answer <sessionKey> <requestId> --allow --note "safe read"`: request settles with `by.kind = 'agent'`, `owner-requests` channel steps never fire.
3. If `helper-agent:main` runs `aio answer ... --pass-on --note "ambiguous path"` at `t = 18s` (or hits `2m` timeout): grant is revoked, `Lane.reopenRequest` sets `waitingSince = 18s` and emits `resolver: human`, and `owner-requests` runs from `waitingSince`: inbox at `18s` (with `passUp` note), `chat-channel` at `48s`, reminder at `2h18s`, expire & park at `24h18s`.

### 2.3 Boundary-Clean Scheduler Ownership, `SIGKILL` Safety, and Two-Slot Handover (`TS-7`)

Because `packages/session` (`Lane`) cannot import `packages/kernel` (`IoRuleEngine`) per `scripts/boundaries.json`, scheduler ownership is split cleanly across ONE narrow interface (`RequestScheduleDriver` on `LaneOptions`):

```ts
// packages/session/src/lane.ts (zero kernel imports)
export interface RequestNextMilestone {
  action: 'deliver_steps' | 'default_assume' | 'expire_park';
  at: number;
  token?: string;
  meta?: { nextAction: RequestNextAction; nextReminderIndex?: number; defaultAt?: number; expiresAt?: number };
}

export interface RequestScheduleDriver {
  nextMilestone(ctx: RequestMilestoneQuery): RequestNextMilestone | undefined;
  fireSteps(ctx: RequestStepFireArgs): Promise<{ delivered: boolean }>;
}
```

- **`Lane` owns execution & serialization**:
  - Every `arm()`, timer callback (`deliver_steps` / `default_assume` / `expire_park`), `reopenRequest()`, and `settle()` runs inside **`Lane.serial()`** and is gated by **`p.confirmed !== false`** (`RS-7` — hydrated requests on adopting harnesses never fire steps before harness confirmation!).
  - **`Lane.settle()` eliminates settlement-vs-push TOCTOU**: Inside `Lane.serial()`, `settle()` clears `p.timer` and updates `request_wait_state` to its terminal state **synchronously before / inside `Hub.batch`** with `request.resolved`, so no timer callback can ever observe an already-answered request as `'open'` or `'reminded'`.
  - **Initial `after: 0s` channel steps run through the exact same `fireSteps` path** (`executed_steps_json` + `feed_deliveries_dedupe`), guaranteeing that `Lane.reopenRequest()` re-emitting `request.opened` never double-fires initial channel pushes!
- **Atomic step commit (zero duplicate pushes, zero lost steps)**:
  - Turn-scoped `item_key` in `feed_deliveries` (zero DDL changes to `feed_deliveries`, `TS-7`):
    - Initial (`after === 0`): `req:<sessionKey>/<turnKey>/<requestId>` (preserves `isMirrored` at `t = 0`).
    - Legacy reminders (`source === 'legacy'`, `after > 0`, 1-based index `k`): `req:<sessionKey>/<turnKey>/<requestId>:rem:<k>`.
    - Native rule timed steps (`after > 0`): `req:<sessionKey>/<turnKey>/<requestId>:step:<ruleId>:<stepIndex>`.
  - Inside **one SQLite `SAVEPOINT` transaction** on shared `records.db`:
    1. Re-check `request_wait_state.state IN ('open', 'reminded')` (abort if already settled).
    2. Insert `'sending'` row(s) into `feed_deliveries`.
    3. Append executed step key(s) to `request_wait_state.executed_steps_json`, advance `reminder_stage` / `state = 'reminded'`, and update `next_action` / `next_action_at`.
  - Dispatch `Outbox.send` after commit. `SIGKILL` before commit rolls back both (next boot fires once); `SIGKILL` after commit leaves `'sending'` + `executed_steps_json`, which `Outbox.recoverAsync()` (`DL-1`/`DL-2`) + `FeedDeliverer.reconcileSending()` settle without duplicates.
- **Overdue catch-up precedence after downtime (zero bursts, multi-destination safe)**:
  - Once confirmed (`RS-7`), `requestScheduler.nextMilestone(...)` evaluates overdue milestones in strict order:
    1. `effectiveExpireAt !== undefined && now >= effectiveExpireAt` → `expire_park` immediately (`0` channel pushes).
    2. `defaultAt !== undefined && now >= defaultAt` → `default_assume` immediately (`0` channel pushes).
    3. One or more overdue timed `channel` steps across one or more destinations → groups overdue unexecuted steps by destination `(channel, account, conversationId, threadId)`, marks earlier overdue steps for each destination skipped in `executed_steps_json`, and delivers **at most one** push (the latest overdue step) **per destination** (so after 3h downtime with `chat-channel@2h` and `bot-channel@10m` both overdue, each destination gets its single latest push with zero bursts and zero dropped destinations!).
- **Reused-`requestId` turn scoping, buttonless DM `shortNum` dedup, & cross-surface close (`FD-5`)**:
  - `request_wait_state` PK `(session_key, turn_key, request_id)` and `feed_deliveries.item_key` embed `turnKey` (`turnId` or immutable `idle:<openedAt>`, preserved in `foldSnapshot` across re-emissions). Reusing `requestId` in Turn 2 gets fresh steps and clears stale `expiredByRequest`.
  - All pushes for the same `(session_key, turnKey, request_id)` in a buttonless DM reuse the same `shortNum` (`FeedDeliverer.matchTextReply`); settling on any surface closes all open receipts (`caps.edit` in-place or at most one follow-up per destination).
- **Two-slot handover (`TS-1`–`TS-10`, `MIN_READER_VERSION = 1`)**:
  - In Phase A of `Gateway.stop({ handover: true })`, `IoRuleEngine.passOnAllPendingAgent('host_handover')` calls `lane.reopenRequest` on every active `pending_agent` request before lane drain, so the replacement slot adopts a clean human-waiting request with durable `executed_steps_json` intact.

---

## 3. An Agent as a Target & Answering with the Ordinary Tool

### 3.1 Delivery Mechanism: Composing `listen_items` + `WN-3` Hosted `system` Input

We reuse the session inbox and delivery pipeline built in `agent-reach` §13–§14 and `self-wake` (`WN-3`, `RF-16`, `RF-17`):

- **Single inbox store (`listen_items`)**:
  - Add `'request'` to `ListenKind` (`packages/protocol/src/reach.ts`) and add one nullable `meta_json TEXT` column to `listen_items` (`ALTER TABLE listen_items ADD COLUMN meta_json TEXT`, `MIN_READER_VERSION = 1`).
  - `meta_json` stores `{ ruleId, stepIndex, inputId, delegationChain, standing }`.
  - Rule enqueues pass `skipRateCheck: true`, protect `kind = 'request'` from `pendingCap` eviction (same `AND kind != 'timer' AND kind != 'request'` guard as `self-wake`), and allow bounded system rule prompts up to `16_384` chars in `listen_items.body` and the `ListenItem.body` TypeBox schema (`packages/protocol/src/reach.ts`), leaving `LISTEN_LIMITS.bodyMaxChars = 4096` unchanged on `SessionTellRequest.body` and `SessionAskRequest.body`.
- **Dedicated direct rule-item delivery hook (`onDeliverRuleItem`) — zero `listen.next` puller race**:
  - `ListenManagerOptions` adds `onDeliverRuleItem?: (item: ListenItem, meta: RuleListenItemMeta, markDelivered: () => void) => Promise<PushDeliveryOutcome>` (parallel to `onDeliverTimer` in `packages/session/src/listen.ts:132`), checked in `selectNextDelivery` (`listen.ts:898-903`).
  - On hosted targets (`isHosted(target) && onDeliverRuleItem !== undefined`), `kind === 'request'` items with `standing === 'answer'` are **excluded** from `claimBatch` (`listen.ts:1188-1196`) and generic `selectPushDelivery` (`listen.ts:885`) — so `aio listen next` pullers can **never** steal a pending agent-answer delivery before `input.admitted` commits!
- **Atomic `WN-3` delivery + causal `delegationChain` + review-turn ownership**:
  - `Gateway.deliverRuleSystemInput` shares the atomic `Hub.batch` admission helper with `deliverListenSystemInput` (`gateway.ts:10330-10383`), committing `input.admitted` + `listen_items.state = 'delivered'` in one SQLite transaction with:
    - deterministic `inputId = meta.inputId` (`rule:<ruleId>:<stepIndex>:<sha256(sessionKey/turnKey/requestId).slice(0,20)>`),
    - `delegationChain: [...meta.delegationChain]` (`[...(askingTurn.delegationChain ?? []), askingSessionKey]`),
    - `origin: { kind: 'system', principal: { id: 'system:rule', labels: ['system'] }, evidence: 'device_only', via: 'rule:' + meta.ruleId, adapter: 'rule' }` (and `'rule'` is added to the trusted hosted-pane system adapters in `Lane.observedRefusal` alongside `'listen' | 'timer' | 'schedule' | 'host'`),
    - `source: { kind: 'inbox_wake', hop: maxHop + 1 }`.
  - **Nested review-turn ownership (preserving `gateway.ts:1249-1264`)**: When a rule-woken turn (`isRuleReviewTurn`: all turn inputs have `origin.adapter === 'rule' && origin.principal?.id === 'system:rule'`) opens its own request, `Gateway`'s `policy.resolve` rewrites `principals: ['system:rule']` (or `auto: deny`) to the deployment's `owners` (never leaving `'system:rule'` as the sole principal) and evaluates `IoRuleEngine.plan` with the propagated `ctx.delegationChain` — ensuring 2-cycle/3-cycle and `maxDelegationDepth` checks fire accurately and any un-delegated or high-risk nested request escalates directly to the owner!
- **Concurrent requests & `DispatchStore` accounting**:
  - Under Decision 56, concurrent `answer` steps targeting the same agent session rely on **`Lane`'s existing durable FIFO `queue`** (no extra in-memory `delegateQueue` map). Each active grant is keyed independently by `(askingSessionKey, turnKey, requestId)` in `request_wait_state`; if a queued step hits `agent_deadline_at` before its turn starts, it is withdrawn cleanly via **`await lane.take((i) => i.inputId === inputId, 'withdrawn')`** (matching `gateway.ts:9110`).
  - Every active agent-answer step records a `DispatchStore` entry (`dispatches.record({ kind: 'request', ... })`, stored in `request_wait_state.dispatch_id`) and settles it via `dispatches.settleById(...)` on answer (`completed`), timeout (`timeout`), or pass-on/revocation/restart/handover (`cancelled`).

#### Target Session State Matrix

| Target Session State | `standing: 'answer'` | `standing: 'observe'` |
|---|---|---|
| **Idle hosted** (local headless, hosted pane `origin === 'pane'`, online remote headless) | Enqueues `listen_items (kind: 'request')` and immediately delivers one queued `system` input (`WN-3`) starting a turn; `IoRuleEngine` watches `hub.onEvent` for that `inputId`'s turn. | Same `WN-3` hosted delivery (`expect: 'none'`); no grant, no timeout, no turn watcher. |
| **Busy hosted** (turn currently running) | Queued via `mode: 'queue'` (`RS-6` durable FIFO, never interrupts the running turn). Step `timeout` ticks from step start; if it fires before `turn.started`, `lane.take((i) => i.inputId === inputId, 'withdrawn')` withdraws the queued input and the rule passes on cleanly. | Queued via `mode: 'queue'` (`RS-6` durable); runs when current turn finishes. |
| **Ended / closed / archived / unknown** | Checked via `canResumeForTimer` / `isSessionEnded` / `knownTarget` before admission → **refused immediately** (`delegate_unavailable`), grant cleared, advances to next step with zero delay. | Marked `'dropped'` in `listen_items`; emits at most one owner notice if appropriate. |
| **Offline remote executor** (`RemoteHarness.availability === 'away'`) | Admitted to `Lane.queue` and held by `Lane.pump` away gate. If the executor reconnects before `agent_deadline_at`, the turn runs normally; if `agent_deadline_at` fires while still away, `lane.take(..., 'withdrawn')` withdraws the queued input and the rule passes on (`agent_timeout`) so the owner is never blocked on an offline machine. | Held by `Lane.pump` away gate up to `AWAY_EXPIRE_MS`, identical to `self-wake`. |
| **Observed hand-opened terminal** (`isObservedSession === true`) | Eligible like any session (decision 68): the item stays `'pending'` in `listen_items` for `aio listen next` pull (answered with `aio answer`), or is typed as one framed line by a push listener (no consent, decision 85; `RF-17`); the step timeout passes it on if nobody answers. | Follows `RF-17` / `OV-4` and decision 85: typed as one framed ≤ 200-char line into the idle pane while its lane is open on a live machine, within `linePerHour`; otherwise it stays `'pending'` for `aio listen next` pull. |
| **Shared / group / isolated module / `run:*` session** | **Strictly refused** (`delegate_ineligible`) at `rules.add` and at delivery — advances immediately to next step. | **Strictly refused** for shared/isolated sessions (`RF-16`) at `rules.add` and delivery. |

### 3.2 Structured Context Delivered to the Agent Session (and `secret` Redaction)

- **For `standing: 'answer'`**: Requests with `secret: true` questions are `high`-risk (`RQ-6`) and never delivered. The `system` input text carries structured, bounded context:
  - Request identity: `sessionKey`, `requestId`, `turnId`, `kind`, `riskLevel`, `title`, asking `agent` / `machine` / `cwd`.
  - Details: bounded `inputPreview`, `questions` (labels, options, multiSelect, declared defaults), `allowedDecisions` (filtered to exclude `allow_session` and `native`).
  - Rule & deadline: `ruleId`, `stepIndex`, `timeoutSec`, deadline timestamp, and explicit guidance (**if unsure, pass on — never guess**).
  - Exact ordinary answering commands: `aio answer <sessionKey> <requestId> (--allow | --deny "<why>" | --choose <n> | --text "<ans>" | --pass-on) [--note "<why>"]`, plus `answer_request` MCP tool syntax when enabled on that agent.
  - Legacy `review_token` is minted and included **only** when the rule was lowered from `policy.appointments` / `appointments.add` OR when the target agent explicitly enables the deprecated `reply_appointed_request` MCP tool — canonical native rules never mint or emit a review token.
- **For `standing: 'observe'`**: If any question in the request has `secret: true`, all secret question prompts, options, previews, and answers are **redacted** (`[redacted secret question]`) before writing to `listen_items` or delivering to the observing agent session — never leaking secret content across sessions.

### 3.3 Extending the Ordinary Answering Tool to Session Callers

There is **one** answering command across humans and agents, using the exact `ClientFrame` wire shape (`packages/protocol/src/client.ts:321`):

1. **Discriminated `ResolveCommand` in `packages/protocol/src/client.ts`** (zero weakening of owner/host validation!):
   ```ts
   // Variant 1: Answer a request (`decision` REQUIRED — keeps `ClientCommand` open so full `Command`
   // with `origin` stays valid; `passOn` is disallowed on Variant 1 and rejected in `Gateway.command`)
   Type.Object({
     type: Type.Literal('resolve'),
     sessionKey: Type.String({ minLength: 1 }),
     requestId: Type.String({ minLength: 1 }),
     decision: Decision,
     note: Type.Optional(Type.String({ maxLength: 1000 })),
     onBehalfOf: Type.Optional(Type.String()), // host connections only; forbidden for session callers
   }),
   // Variant 2: Pass on a rule-delegated request (session callers ONLY; `decision` & `onBehalfOf` disallowed)
   Type.Object(
     {
       type: Type.Literal('resolve'),
       sessionKey: Type.String({ minLength: 1 }),
       requestId: Type.String({ minLength: 1 }),
       passOn: Type.Literal(true),
       note: Type.Optional(Type.String({ maxLength: 1000 })),
     },
     { additionalProperties: false },
   ),
   ```
   - **Exact wire framing**: `ClientFrame` wraps commands as `{ v, type: 'command', id, command: ClientCommand }`. `LocalServer.onFrame` (`local-server.ts:516-518`) passes `op = 'command'` and `body = { command: { type: 'resolve', ... } }` to `Gateway.handleSessionRpc`.
   - `Gateway.handleSessionRpc` handles `case 'command'` **strictly gated** to `isPlainObject(raw.command) && raw.command.type === 'resolve'` (all other `ClientCommand` types remain `forbidden`), validates against the two resolve variants, and **rejects `onBehalfOf !== undefined`** with `code: 'forbidden'`.
   - `Gateway.command` (non-session owner/host callers) **rejects `'passOn' in cmd && cmd.passOn === true`** with `code: 'bad_request'` before reaching `Lane`.

2. **CLI (`aio answer`)**:
   - **Owner CLI** (`packages/daemon/src/cli.ts`):
     `aio answer <sessionKey|runId> <requestId> (--allow [--always] | --always | --deny [msg] | --choose <n[,m]> | --text <ans>) [--note <text>] [--json]`
     Sends `client.command({ type: 'resolve', sessionKey, requestId, decision, note? })` (unchanged for owners; `--pass-on` rejected with usage error).
   - **Agent Session CLI** (`packages/executor/src/reach-cli.ts`, replacing today's stub in `case 'answer'`):
     `aio answer <sessionKey> <requestId> (--allow | --deny [msg] | --choose <n[,m]> | --text <ans> | --pass-on) [--note <text>] [--json]`
     - Rejects `--always` (`allow_session`) client-side AND server-side (`decision_not_allowed`, exit `65`).
     - Supports `--choose <n[,m]>` and `--text <ans>` via the same server-side `'*choose'` / `'*'` normalization against the live `OpenRequest.questions`.
     - Sends `client.call('command', { command: { type: 'resolve', ... } })` over the session-token connection (`session.hello` locally or `ExecRpc` remotely).
     - `mapCodeToExit` in both `reach-cli.ts` and `daemon/src/cli.ts` maps `self_resolution_forbidden` → `77`, and `review_expired`, `grant_expired`, `out_of_appointment_scope`, `out_of_rule_scope`, `decision_not_allowed`, `high_risk_human_only` → `65`.

3. **Opt-in Host MCP Tool (`answer_request`, `CF-6` compliant)**:
   - Added to `OPT_IN_TOOL_DEFS` in `packages/host-mcp/src/defs.ts` (never included in default `tools: true` catalog, preserving the exact `CF-6` 18-tool default fixture!).
   - Agents explicitly listing `answer_request` in `agents.<name>.tools` invoke the exact same kernel `resolve` handler:
     `answer_request({ session_key, request_id, action?: 'answer' | 'pass_on', decision?, note? })`.
   - `reply_appointed_request` stays in `OPT_IN_TOOL_DEFS` only as a thin deprecated alias forwarding into the same handler.

### 3.4 Single-Request Server-Side Standing Grant

An agent session has **zero standing** to answer arbitrary requests. Standing exists **only** through a server-side grant created when a rule step with `standing: 'answer'` delivers a specific request to that session:

- **Grant key & state** (stored on `request_wait_state` for `(session_key, turn_key, request_id)`):
  - `state = 'pending_agent'`
  - `agent_session_key = targetSessionKey`
  - `appointment_id = rule.id` (canonical rule ID)
  - `appointed_by = rule.createdBy` (owner principal)
  - `rule_step_index = stepIndex`
  - `agent_deadline_at = deadlineAt`
  - `grant_scope_json = { ruleId, stepIndex, kinds, maxRisk }`
- **Every session-caller `command { command: { type: 'resolve', ... } }` checks atomically**:
  1. Caller session `S` is verified by `sessionTokens.verify` (or `HostMcpServer` session binding).
  2. Active grant exists in `request_wait_state` for `(askingSessionKey, currentTurnKey, requestId)` with `state === 'pending_agent'`, `now < agent_deadline_at`, and `agent_session_key === S`. Otherwise returns `code: 'grant_expired'` (if previously granted and settled/timed out, exit `65`) or `code: 'forbidden'`.
  3. `S !== askingSessionKey` (`self_resolution_forbidden`, exit `77`).
  4. `S` still passes `validateDelegateSession(S)` (not observed, shared, isolated, `run:*`, ended).
  5. Originating rule `ruleId` is still enabled and unrevoked (`out_of_rule_scope`, exit `65`).
  6. If `passOn === true`: revokes the grant, records `passUp` note (`reason: 'agent_pass_up'`), settles `DispatchStore` (`completed`), and advances the rule to its next step (or human waiting via `Lane.reopenRequest` — never answers!).
  7. If answering: verifies `riskLevel !== 'high'`, `kind !== 'permissions'`, no `secret` question, `kind` in `grant.kinds`, `riskRank(riskLevel) <= riskRank(grant.maxRisk)`, `decision.kind` in `['allow_once', 'deny', 'answer']`, and `isDecisionAllowed(req, decision)`. Then settles via `Lane.resolveCommand(..., { byOverride: { kind: 'agent', id: 'session:' + S, where: 'rule:' + ruleId, ruleId, appointedBy, appointmentId: ruleId } })`!
- **Atomic invalidation**: The grant is cleared immediately (and `DispatchStore` settled) upon:
  - first settlement (by the agent OR by owner preemption),
  - explicit `--pass-on`,
  - target agent turn finishing (`turn.completed`) without calling `resolve` (`reason: 'agent_no_reply'`, carrying clipped response text as `passUp.note`),
  - target input rejection/cancellation (`agent_turn_failed`),
  - step `timeout` expiry (`agent_timeout`, withdrawing any unstarted queued input via `lane.take`),
  - rule removal/revocation (`rules.remove`, `rule_revoked`),
  - daemon restart (`cleanupAfterRestart`, `host_restarted`),
  - two-slot handover (`stop({ handover: true })`, `host_handover`).

---

## 4. Preserved Safety & Honesty Properties

Every safety invariant from waiting-requests and appointed-agent delegation remains **100% enforced**, now as intrinsic properties of the rule engine, the ordinary answering tool, and `Lane.settle`:

| Safety Property | Enforcement Layers (Defense in Depth) |
|---|---|
| **1. High-risk requests are human-only (`RQ-6` fail-closed)** | (a) Rule validation rejects `maxRisk: 'high'` and `kinds: ['permissions']` on `agent` `answer` steps.<br>(b) `IoRuleEngine.plan` skips `agent` `answer` steps and `default_answer` whenever `classifyRequestRisk(req) === 'high'`, `req.kind === 'permissions'`, or any question has `secret: true`.<br>(c) Session-caller `resolve` re-checks `classifyRequestRisk(req) !== 'high'`.<br>(d) `Lane.settle` unconditionally refuses non-deny decisions from `agent` / `default` / `timeout` on `high`-risk requests. |
| **2. No self-answering** | `IoRuleEngine` skips any `agent` `answer` step where `target.sessionKey === askingSessionKey`; session-caller `resolve` refuses `S === askingSessionKey` with `self_resolution_forbidden` (CLI exit `77`). |
| **3. No cycles & bounded delegation depth** | `IoRuleEngine` propagates `delegationChain = [...(ctx.delegationChain ?? []), askingSessionKey]` via `listen_items.meta_json` → `InputRecord.delegationChain`, checks `delegationChain.includes(target)`, checks live wait-graph reachability via `requestWait.hasPendingAgentPath(target, askingSessionKey)`, and enforces `delegationChain.length < policy.maxDelegationDepth` (default `3`, bounds `[1, 6]`). |
| **4. Step timeout always passes on — never answers** | When `agent_deadline_at` fires (or turn fails / ends with no reply / rule revoked / daemon restarts / handover), `IoRuleEngine` revokes the grant, withdraws any unstarted queued input via `lane.take(..., 'withdrawn')`, and advances to the next step (or human waiting via `Lane.reopenRequest`), attaching `passUp` metadata. It **never** settles with `allow` or `deny`. |
| **5. Honest agent attribution with rule provenance** | `ResolvedBy` records `{ kind: 'agent', id: 'session:<S>', where: 'rule:<ruleId>', ruleId, appointedBy, appointmentId }`. Session callers **never** produce `by.kind = 'human'` and **never** use `onBehalfOf`. |
| **6. Durable agent-answer audit & honest overturn** | Every agent-settled request writes `answered_by_json`, `decision_json`, and `answer_note` onto its `request_wait_state` row (explicitly **exempted** from `requestWait.prune()` via `AND answered_by_json IS NULL`, indexed by `request_wait_state_agent_answers`) and emits one `request.answered_by_agent` owner notice. Owners list them via `aio requests --by-agent` (`requests.appointed.list`) and overturn via `aio requests overturn` (`requests.overturn`), running `inspectExecutionState` to return exact per-kind outcomes: `overturned`, `overturned_interrupted`, or `post_hoc_correction_only` (plus optional rule revocation via `revokeAppointment` / `revokeRule`). |
| **7. Screen cards (`observe.answers === 'screen'`) follow the same answer rules as every request** | A followed terminal or a pane session is one more session (decision 68): `standing: 'answer'` matches its cards under guards 1-3 and 8 (high-risk, `permissions`, `secret`, `requireHuman` stay human-only), and the agent's decision is pressed as keys in the pane exactly as the owner's (`Lane.settle` → `prepareRespond`/`respond`). `expire` and `default_answer` are still never armed on screen cards. |
| **8. Additional preserved guards** | • `allow_session` and `native` decisions are forbidden for agent callers (`decision_not_allowed`, CLI exit `65`).<br>• Eligible non-high-risk `question` defaults settle honestly as `by: { kind: 'default', where: 'timeout' }`, `reason: 'default_assumed'`.<br>• Owners can **always** preempt an active `pending_agent` request (`OpenRequest.answerable = true`, `Lane.resolveCommand` allows owner `origin.kind === 'human'` and host `onBehalfOf` on passive `resolver.kind === 'agent'`), immediately revoking the agent's grant.<br>• Non-owner, shared/group, isolated module, and `run:*` sessions are strictly refused as `standing: 'answer'` targets (at `rules.add` and delivery) and cannot call `resolve`.<br>• `secret: true` questions are redacted on `standing: 'observe'` and blocked on `standing: 'answer'`. |

---

## 5. Migration, Compatibility & Disposition of Legacy Machinery

### 5.1 Artifact Disposition Table

| Legacy Artifact | Disposition | Why & How It Works After Refactor |
|---|---|---|
| `AppointedAgentManager` (`packages/kernel/src/appointed.ts`) | **Removed** | Replaced by `io-rules-plan.ts`, `io-rules.ts` (`IoRuleStore` + `IoRuleEngine`), and `io-rules-compat.ts`. |
| `Lane` active agent-review orchestration (`agentReviewer`, `startAgentReview`, `armAgentTimeout`, `escalateFromAgent`, `passUpPendingAgentRequests`) | **Removed from `Lane`** | `Lane` retains only the **passive** `resolver.kind === 'agent'` marker (preserving `Attention`, owner preemption, host callout isolation, and `SIGKILL` escalation), plus generic `reopenRequest(...)` and `byOverride` on `resolveCommand`. |
| Host `callouts.resolve` returning `{ kind: 'agent', ... }` | **Preserved via `io-rules-compat.ts`** | `Gateway` continues intercepting host `callouts.resolve` `{ kind: 'agent' }` responses via `IoRuleEngine.validateHostAgentResolver(r, req, ctx)` (preserving all `RQ-6`/`RQ-8` guards, active rule/appointment verification, and `timeoutMs` + `req.expiresAt` clamping); valid responses enter the matching agent rule step, invalid responses log a warning and fall back to `human` (`hostForcedHuman = true`, matching `gateway.ts:1228-1230`). |
| `request_appointments` & `appointed_decisions` SQLite tables | **Replaced (not created on new DBs)** | Replaced by `io_rules` and prune-exempt `answered_by_json` columns on `request_wait_state`. On startup, if legacy tables exist on disk, rows are idempotently migrated into `io_rules` / `request_wait_state` without dropping old tables (`TS-7` rollback-safe). |
| `feed.routes`, `policy.requests`, `agents.<name>.requests`, `bindings[].requests`, `policy.appointments` | **Deprecated; kept as config lowering until `v2.0`** | Deterministically lowered into canonical `IoRule` objects (`source: 'legacy'`) with exact `policy → agent → binding` partial-field inheritance. |
| Wire frames `appointments.list`, `appointments.add`, `appointments.remove` & `KernelContext.appointments` | **Deprecated; kept as thin aliases in `io-rules-compat.ts` until `v2.0`** | • `appointments.list` projects each rule with an `agent` `answer` step into an `Appointment` (for multi-agent-step native rules, projects the first `agent` `answer` step; computes `scope.kinds` from `when.kinds` intersected with `AppointmentRequestKind` or defaults from `on`: `'request'` → all 4, `'approval'` → `['tool_approval', 'file_change']`, `'question'` → `['question', 'elicitation']`).<br>• `appointments.add` writes a canonical runtime `IoRule` into `io_rules` (returning `conflict` on collision with active or revoked static/legacy rules) and returns the projected `Appointment`.<br>• `appointments.remove(X)` revokes runtime rule `X` or `'legacy:appoint:' + X`. |
| Wire frames `requests.appointed.list`, `requests.overturn` & `KernelContext.requests.{appointedList,overturn}` | **Kept (backed by prune-exempt `request_wait_state` + `IoRuleEngine`)** | Queries `request_wait_state WHERE answered_by_json IS NOT NULL` (merging any pre-upgrade `appointed_decisions` rows) and runs honest overturn logic; `AppointedDecision` carries additive `ruleId` alongside `appointmentId` (`= ruleId`). `RequestOverturnArgs` accepts additive `revokeRule?: boolean` as synonym for `revokeAppointment`. |
| Wire frame `request.appointed.reply`, MCP `reply_appointed_request`, CLI `aio appoint` / `aio request reply` | **Deprecated; kept as thin aliases until `v2.0`** | Maps legacy `reviewToken` (minted only for legacy-lowered appointments or agents explicitly enabling `reply_appointed_request`) to `(askingSessionKey, requestId)` and delegates straight into the canonical `resolve` handler. |
| Feature flags `'requests.waiting'`, `'requests.appointed'`, `'feed.deliveries'` | **Kept** (plus new `'io.rules'`) | External display/relay plugins gating on any of these flags continue seeing them in `FEATURES` and `KernelContext.features()`. |
| `OpenRequest` & `FeedDelivery` fields | **100% preserved (strictly additive)** | `OpenRequest` continues populating `riskLevel`, `waitState` (including `'pending_agent'`), `reminderStage`, `nextAction`, `nextActionAt`, `nextReminderIndex`, `waitingSince`, `defaultAt`, `declaredDefaults`, `passUp`, and `appointed` (plus additive `activeRule`). `FeedDelivery` keeps all fields unchanged. `ResolvedBy` keeps `appointedBy`/`appointmentId` and adds `ruleId`. |

### 5.2 Zero-Break Guarantee & `TS-7` Rollback Visibility Boundary

- **External relay/display plugins and channel adapters**: Every `KernelContext` method (`requests`, `appointments`, `deliveries`, `features`), every wire frame, every event notice (`request.expired_parked`, `request.default_assumed`, `request.answered_by_agent`, `request_appointed_escalated`), and every `OpenRequest`/`FeedDelivery` field is preserved additively — **zero external plugin or channel adapter code or tests require changes**.
- **Two-slot rollback boundary (`TS-7`, `MIN_READER_VERSION = 1`)**:
  - Rolling back from an `io-rules` binary to a prior `v1` binary succeeds with zero schema errors and zero corruption (`io_rules` and nullable `ALTER TABLE` columns are ignored by older readers; pre-existing `request_appointments` and `appointed_decisions` tables are never dropped).
  - Open `pending_agent` requests were transitioned cleanly to human-waiting during Phase A handover (`host_handover`), so the older slot adopts them with zero stuck reviews.
  - **Documented rollback boundary**: Runtime rules created exclusively in `io_rules` and new agent-answer audit rows written exclusively to `request_wait_state.answered_by_json` after upgrade are not read by the older binary's legacy `AppointedAgentManager` until rolling forward again (pre-upgrade rows remain intact in the untouched legacy tables).

---

## 6. Phased Implementation Plan & Verification Gates

Implemented in four sequential parts with non-overlapping responsibilities. `packages/keeper` is untouched; `scripts/boundaries.json` is respected at every commit.

### Part A — Protocol, Pure Planner/Lowering, Rule Store, and Management Surfaces

- **Files**:
  - `packages/protocol/src/rules.ts` (new: `IoRule`, `IoRuleDraft`, `IoRuleStep`, `IoRuleTarget`, `IoRuleCondition` incl. `bindings`, `IoRuleTestSample`, `IoRuleTestMatch`, `IoRuleExecutionPlan`, `USER_RULE_ID_PATTERN`, `STORED_RULE_ID_PATTERN`, duration parser/validator)
  - `packages/protocol/src/requests.ts` (additive `ruleId` / `stepIndex` on `AgentResolver`, `ruleId` on `ResolvedBy` & `AppointedDecision`, `activeRule` on `OpenRequest`, `revokeRule` on `RequestOverturnArgs`)
  - `packages/protocol/src/client.ts` (`rules.list|add|remove|test` frames; discriminated `passOn: true` resolve variant + additive `note` on `ClientCommand`)
  - `packages/protocol/src/host.ts`, `packages/protocol/src/module.ts`, `packages/protocol/src/index.ts` (`KernelContext.rules`, exports)
  - `packages/kernel/src/config.ts` (`rules` config section, static validation incl. `minDurationMs`, deterministic lowering of `feed.routes`, `policy.requests`/`agents.*.requests`/`bindings[].requests`, `policy.appointments`, built-in default rules)
  - `packages/kernel/src/io-rules-plan.ts` (new: pure rule validation, legacy lowering incl. `policy → agent → binding` partial-field merge & host-binding synthesis, condition matching, dry-run `test()` planner)
  - `packages/kernel/src/io-rules.ts` (new: `IoRuleStore` with `io_rules` SQLite table + legacy `request_appointments` read-migration + `validateDelegateSession` enforcement)
  - `packages/kernel/src/host.ts`, `packages/kernel/src/local-server.ts`, `packages/kernel/src/client.ts`, `packages/kernel/src/modules.ts`, `packages/kernel/src/gateway.ts` (wire `rules.*`, feature `'io.rules'`, `ID-10`/`PB-1`/`PB-7` enforcement excluding all 4 `rules.*` frames from `BACKEND_FRAMES` and `READ_FRAMES`)
  - `packages/daemon/src/cli.ts` (`aio rules list|add|remove|test [--json]`)
- **Tests**: Schema validation (`USER_RULE_ID_PATTERN` vs `STORED_RULE_ID_PATTERN`, `minDurationMs`, `after > 0` agent refusal), built-in default equivalence (including empty-config headless auto-deny!), lowering of all 3 legacy configs + dynamic host bindings + per-agent/per-binding `remindAfterMs: []`, `rules.test` simulation, owner-only `ID-10`/`PB-1`/`PB-7` refusals, `TS-7` rollback check, and updating exact `FEATURES`/`KERNEL_HELLO` assertions in `packages/daemon/test/modules.local.test.ts`.

### Part B — Boundary-Clean Timed-Step Scheduler, Durability, and Channel Delivery

- **Files**:
  - `packages/kernel/src/request-wait.ts` (additive nullable columns `rule_step_index`, `executed_steps_json`, `grant_scope_json`, `answered_by_json`, `decision_json`, `answer_note`, `overturn_*` via `ALTER TABLE ADD COLUMN`; exempt `answered_by_json IS NOT NULL` from `prune()`; add `request_wait_state_agent_answers` partial index)
  - `packages/session/src/lane.ts` (add `LaneOptions.requestScheduler: RequestScheduleDriver`, drive all timed milestones inside `Lane.serial()` after `p.confirmed !== false`, commit terminal `request_wait_state` synchronously with/before `request.resolved` inside `Lane.settle()`, preserve observed screen card no-expiry and park-never-deny)
  - `packages/kernel/src/io-rules.ts` (`IoRuleEngine` implementing `RequestScheduleDriver`: overdue catch-up precedence `expire > default > latest per destination`, single-tx `SAVEPOINT` step commit, `finished` + `minDurationMs` integration)
  - `packages/kernel/src/feed-deliverer.ts` (accept rule-step deliveries `(ruleId, stepKey, destination, perDestinationStage)`, preserve critical-notice matching, `isMirrored`, `shortNum` dedup, and `FD-5` cross-surface close)
  - `packages/kernel/src/gateway.ts` (wire `IoRuleEngine` `requestScheduler` into `Lane`, update `maybeWriteTurnFeedNotice` for `finished` + `minDurationMs` rules)
- **Tests**:
  - Worked example with short second-level timers (`0s` inbox, `1s` `chat-channel` rendering as `stage: 'initial'`, `2s` reminder rendering as `stage: 'reminder'`, `4s` expire/park); verify answering at `0.5s` cancels channel push completely.
  - Multi-destination overdue catch-up test (after downtime, `chat-channel@2h` and `bot-channel@10m` each deliver once with zero bursts).
  - `SIGKILL` crash-recovery e2e across step boundaries (`RS-7` confirmation gate, before/after commit, reused-`requestId` Turn 2 scoping, buttonless DM `shortNum` dedup, cross-surface close, zero settlement-vs-push TOCTOU race).
  - Two-slot handover (`stop({ handover: true })`) continuity test.

### Part C — Agent Target Delivery, Ordinary Answering Tool, & Removal of `AppointedAgentManager`

- **Files**:
  - `packages/protocol/src/reach.ts` (additive `ListenKind` `'request'`)
  - `packages/session/src/listen.ts`, `packages/kernel/src/listen.ts` (nullable `meta_json` on `listen_items`, `onDeliverRuleItem` direct-delivery hook excluding hosted `standing: 'answer'` items from `claimBatch` pullers & generic `selectPushDelivery`, `pendingCap` protection for `kind = 'request'`)
  - `packages/session/src/lane.ts` (remove `agentReviewer`, `startAgentReview`, `armAgentTimeout`, `escalateFromAgent`, `passUpPendingAgentRequests`; keep passive `resolver.kind === 'agent'` handling for `Attention`, owner preemption, and `SIGKILL` hydration escalation; add `reopenRequest(requestId, resolver, opts)`, `byOverride` on `resolveCommand`, and `'rule'` in hosted-pane `observedRefusal`)
  - `packages/kernel/src/io-rules.ts` (agent target executor via `ListenManager` + `WN-3` + `DispatchStore`, `lane.take(..., 'withdrawn')`, grant creation/validation/revocation, `rules.remove` mid-grant escalation, `hub.onEvent` turn watcher, `listAgentAnswers`, `overturn`, `secret` redaction on `observe`)
  - `packages/kernel/src/io-rules-compat.ts` (new: thin `v1` adapters for `appointments.*`, `request.appointed.reply`, and `callouts.resolve` `{ kind: 'agent' }` validation)
  - `packages/kernel/src/appointed.ts` (**deleted**)
  - `packages/kernel/src/gateway.ts` (remove `AppointedAgentManager`; enable `case 'command'` for `raw.command?.type === 'resolve'` in `handleSessionRpc` rejecting `onBehalfOf`; reject `passOn: true` in `Gateway.command`; generalize `isRuleReviewTurn` nested request ownership; wire `IoRuleEngine` & `io-rules-compat.ts`)
  - `packages/host-mcp/src/defs.ts`, `packages/host-mcp/src/tools.ts`, `packages/host-mcp/src/server.ts` (add opt-in `answer_request` preserving `CF-6`; forward legacy `reply_appointed_request` through the same handler)
  - `packages/executor/src/reach-cli.ts` (implement `aio answer` sending `command { command: { type: 'resolve', ... } }`, update `mapCodeToExit` with `grant_expired` & `out_of_rule_scope` → `65`; keep `aio request reply` as thin alias)
  - `packages/daemon/src/cli.ts` (add `--note` / `--json` to owner `aio answer`, update exit-code map; keep `aio appoint` / `aio request reply` as thin aliases)
- **Tests**:
  - Real two-session e2e: `worker-agent` opens low-risk request → `IoRuleEngine` wakes `helper-agent` via `listen_items` + `WN-3` → `helper-agent` answers via `aio answer` (and via opt-in `answer_request`) → settles with `by.kind = 'agent'` + `ruleId`; second test where `helper-agent` runs `--pass-on` or hits timeout → passes on to owner inbox & timed channel push.
  - Exhaustive safety tests: high-risk human-only (`RQ-6`), `permissions` refused, `secret` question blocked on `answer` and redacted on `observe`, self-answer refused (`exit 77`), 2-cycle & 3-cycle detection (verifying `delegationChain` propagation through `listen_items` + nested review-turn owner resolution), `maxDelegationDepth`, `allow_session`/`native` refused (`exit 65`), owner preemption revoking grant, observed screen card human-only, shared/isolated/observed/`run:*` target refusal, busy/ended/offline-remote target behavior (`lane.take` withdrawal on timeout), `req.expiresAt` clamping, `rules.remove` mid-grant escalation, `DispatchStore` recording/settlement, `requestWait.prune()` preserving agent answers, honest overturn (`overturned`, `overturned_interrupted`, `post_hoc_correction_only`), `callouts.resolve` `{ kind: 'agent' }` compat, and `SIGKILL` / two-slot handover passing on active agent steps cleanly.
  - Backwards-compatibility tests: all behavioral/protocol `appointments.*`, `requests.appointed.list`, `requests.overturn`, `request.appointed.reply`, `feed.routes`, and `policy.requests` tests pass (updating only the two internal white-box SQL assertions in `packages/daemon/test/appointed-agent.test.ts` that query `request_appointments` directly).

### Part D — Invariants, Host Contract Docs, and Authoring Guide

- **Files**:
  - `docs/INVARIANTS.md` (update `RQ-6`, `RQ-7`, `RQ-8`, `FD-1`–`FD-5`, `RF-16`, `WN-3` implementation references and add `IR-1`–`IR-5` IO Rules invariants with matching test tags)
  - `docs/HOSTS.md` (document `rules` config, `rules.list|add|remove|test` frames, `KernelContext.rules`, session-caller `command { command: { type: 'resolve', ... } }`, and legacy deprecation notices)
  - `docs/writing-io-rules.md` (new concise operator guide with generic-name examples including the quiet-inbox → `30s` `chat-channel` → `2h` reminder → `24h` park setup and bounded `helper-agent` triage)

### Verification Gates (Required Before Each Part Merges)

1. `pnpm schema` — regenerated JSON schemas clean and in sync.
2. `pnpm build` — full TypeScript monorepo builds cleanly with zero errors.
3. `pnpm boundaries:check` — zero package-boundary violations and zero vendor words in core packages.
4. `pnpm invariants:check` — every invariant referenced in `docs/INVARIANTS.md` matches live tests and line references.
5. Full unit, integration, `SIGKILL`, and two-slot handover test suites across `packages/protocol`, `packages/session`, `packages/host-mcp`, `packages/kernel`, `packages/executor`, `packages/daemon`, and `packages/daemon-e2e`.
6. External relay/display plugin and channel adapter regression suites pass with zero breaking changes.
