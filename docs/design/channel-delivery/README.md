# Feed Channel Delivery, Delivery Receipts, and Cross-Surface Resolution

Status: **Approved Design (Feature `feed.deliveries`, Invariants `FD-1`–`FD-5`)**

## 1. Problem & Scope

`agents-io` already maintains:
- A durable owner feed (`wait_notices`, `WN-2`, `WN-9`): wait-backed events (`agent.needs_you`, `turn.completed`, `agent.finished`) and wait-free notices (`code: "tell"`, `code: "turn.failed"`, and opt-in `code: "turn.completed"` when `waits.turnNoticeAfterMs > 0`).
- Open harness requests (`requests.list`, `KernelContext.requests`, `RQ-1`–`RQ-5`) with single-settlement `Lane.resolveCommand` recording `ResolvedBy.where`.
- Channel adapters (interactive card/button channels and plain-text module channels, with or without message editing).

Three gaps prevent the owner's feed from reaching external channels cleanly and staying synchronized across surfaces:

1. **Routing rules (`feed.routes`)**: Today, only explicit `Wait` rows deliver to a single learned `ownerRoute()`. Unwaited owner requests (e.g. from headless or terminal sessions) and wait-free feed notices (`tell`, `turn.failed`, watched `turn.completed` on feed-only waits) never fan out to configured external channels.
2. **Delivery receipts (`feed.deliveries`)**: `Outbox` tracks transport-level `operationId` / `providerMessageId`, not per-feed-item delivery receipts. Display plugins and CLI callers cannot see which channels received a request or notice, or whether the channel copy has been closed.
3. **Cross-surface resolution & closing**:
   - Owner requests whose resolver lists only one owner principal (e.g. `local:owner`), or escalated / screen requests, can reject valid owner actions arriving from another owner channel identity.
   - Buttonless plain-text channels cannot resolve approvals or single-choice questions by replying with a number without duplicating state across every adapter.
   - When a request settles on another surface (CLI, northbound display client, terminal, or another channel), standalone channel cards/messages delivered via the feed need to be edited closed (when `caps.edit === true`) or marked answered with a concise follow-up line (when `caps.edit === false`).

No second inbox store is introduced: `feed.routes` routes items already produced by `request.opened` and the owner feed (`wait_notices`), and `feed_deliveries` records only delivery receipts for those items.

---

## 2. Routing Rule Shape (`feed.routes`)

Additive optional top-level config section `feed`:

```json
{
  "feed": {
    "routes": [
      {
        "id": "primary-chat",
        "when": ["request", "failed", "letter", "finished"],
        "to": {
          "channel": "my-bot",
          "account": "default",
          "conversationId": "chat-or-user-id"
        },
        "label": "bot",
        "enabled": true
      }
    ]
  }
}
```

### Schema (`FeedConfig`, `FeedRouteRule`)

- `feed.routes?: FeedRouteRule[]` (default `[]` — zero change to deployments that omit `feed`).
- Each `FeedRouteRule` (closed object):
  - `id?: string` (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`): stable rule identifier; defaults to `r0`, `r1`, … by index. Duplicate explicit IDs are rejected at config validation.
  - `when?: FeedRouteCategory[]` (non-empty array; default `['request', 'failed', 'letter', 'finished']`):
    - `'request'`: matches any owner-eligible human-resolvable open request (`approval` or `question`).
    - `'approval'`: matches `tool_approval`, `file_change`, `permissions`.
    - `'question'`: matches `question`, `elicitation`.
    - `'failed'`: matches `turn.failed` feed notices, failed `turn.completed` wait notices, and failed `agent.finished` wait notices.
    - `'letter'`: matches `code: "tell"` wait-free owner feed notices.
    - `'finished'`: matches non-failed `turn.completed` and `agent.finished` feed notices. **Quiet default (`FD-3`)**: because `waits.turnNoticeAfterMs` defaults to `0`, unwatched sessions produce no `turn.completed` feed notice, so `finished` only fires for watched/waited conversations (or when the operator explicitly opts into `waits.turnNoticeAfterMs > 0`).
    - `'stalled'`: matches observed-session `agent.needs_you` with `state: "stalled"` (no structured request).
    - `'notice'`: matches any other wait-free owner feed notice (excluding `turn.completed` when `waits.turnNoticeAfterMs === 0`).
  - `agents?: string[]`: optional allowlist of agent names; when set, only items whose resolved session belongs to one of those agents match. For wait-free notices, session key is resolved via `notice.child && notice.child !== 'owner' ? notice.child : (block.event === 'notice' && block.target && block.target !== 'owner' ? block.target : '')`.
  - `to`: destination route object (closed):
    - `channel: string` (required, non-empty syntactic channel ID, not a reserved core ID such as `local` or `agent`). Third-party `type: "module"` and `type: "bridge"` adapters declare their runtime `adapter.id` only after loading, so channel existence is resolved at runtime via `Gateway.channelFor()` (logging a startup warning if an enabled rule names no running channel).
    - `account?: string` (optional; defaults to the running adapter's account, or `"default"`).
    - `conversationId?: string` (optional; if set, delivered directly to that platform target ID. If omitted, resolves lazily from `ownerRoute()` when that route matches `(channel, account)`).
    - `threadId?: string` (optional).
  - `label?: string` (`1..64` chars, no control chars or NUL): short surface label recorded in `FeedDelivery.target` (default: `channel`, or `${channel}:${account}` if `account !== 'default'` and multiple accounts of `channel` are configured).
  - `enabled?: boolean` (default `true`).

### Deduplication & Canonical Conversation IDs

A single feed item must never produce duplicate messages on the same destination:
1. **Primary receipt key**: `(itemKey, channel, account, conversationId, threadId ?? '')` is unique in `feed_deliveries`. If multiple rules resolve to the same destination for the same item, only the first matching rule sends.
2. **Canonical `providerConversationId`**: `SendResult` gains optional `providerConversationId?: string` so adapters that accept a user target ID (e.g. a direct-message user handle) can return the canonical chat ID created/used by the platform. `FeedDeliverer` records `canonical_conversation_id` on the receipt so inbound replies and active-turn deduplication match even when a rule configures a user handle rather than a chat ID.
3. **Active turn mirror / reply route suppression**: When a `request.opened` occurs on a turn whose `replyRoute` or `deliveries` (Compositor mirror) already targets the same destination `(channel, account, conversationId)` (matching either configured or learned canonical chat ID) **and** `Compositor` will render controls there (`resolver.routes.length === 0 || resolver.routes.includes(routeKey(dest))`), `FeedDeliverer` records a receipt (`status: 'sent'`, `meta.mirrored: true`) without sending a second card.
4. **WaitDispatcher deduplication**: Because `WaitDispatcher` notifies the feed (`onNotice`) before invoking `onTold`, `FeedDeliverer` predicts whether `WaitDispatcher` will send a channel line to `dest` by inspecting the active `Wait` record (`waits.routeOf(w)` matching `dest` and `notice.final || isStalled`). When `WaitDispatcher` already covers `dest`, `FeedDeliverer` records the receipt (`meta.viaWait: true`) without sending a duplicate line. Feed-only watches (`route: 'none'`) have no `WaitDispatcher` channel send, so `FeedDeliverer` fans them out to every matching `feed.routes` rule.

---

## 3. Package Placement & Durable Delivery Receipts (`feed_deliveries`)

### Package Boundaries (`scripts/boundaries.json`)

- `packages/protocol/src/deliveries.ts` + `module.ts`: wire schemas (`FeedDelivery`, `FeedDeliveryStatus`, `DeliveriesListAnswer`, `FeedDeliveriesRequest`), `SendResult.providerConversationId`, `KernelContext.deliveries`.
- `packages/session/src/ingress.ts`: single optional `onTextReply` callback on `IngressOptions` (parallel to `onAction` and `onCommand`). No imports from `packages/kernel`.
- `packages/kernel/src/feed-deliverer.ts`: `FeedDeliverer` class + `feed_deliveries` SQLite table sharing `DaemonRecords.db`, wired into `Gateway` (`packages/kernel/src/gateway.ts`), `local-server.ts`, `modules.ts` (`KERNEL_CAPABILITIES`), and `config.ts`.
- `packages/daemon/src/cli.ts`: `aio deliveries [--session <key>] [--request <id>] [--item <key>] [--limit <n>] [--json]`.
- Zero vendor identifiers or external display-client names anywhere in `packages/kernel`, `packages/session`, or `packages/protocol`.

### SQLite Schema (`feed_deliveries`, additive)

```sql
CREATE TABLE IF NOT EXISTS feed_deliveries (
  id TEXT PRIMARY KEY,
  item_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  category TEXT NOT NULL,
  session_key TEXT NOT NULL,
  request_id TEXT,
  notice_seq INTEGER,
  event_id TEXT,
  rule_id TEXT NOT NULL,
  target TEXT NOT NULL,
  channel TEXT NOT NULL,
  account TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  canonical_conversation_id TEXT,
  thread_id TEXT,
  provider_message_id TEXT,
  status TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_where TEXT,
  error TEXT,
  meta_json TEXT
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS feed_deliveries_dedupe
  ON feed_deliveries (item_key, channel, account, conversation_id, IFNULL(thread_id, ''));
CREATE INDEX IF NOT EXISTS feed_deliveries_session ON feed_deliveries (session_key, sent_at);
CREATE INDEX IF NOT EXISTS feed_deliveries_request ON feed_deliveries (session_key, request_id);
CREATE INDEX IF NOT EXISTS feed_deliveries_status ON feed_deliveries (status, sent_at);
```

- `status`: `'sending' | 'sent' | 'closed' | 'failed'`.
  - `'sending'` is written **before** calling `outbox.send()` (using deterministic `operationId = 'feed:' + id`) to prevent in-flight send/resolve races and ensure restart idempotency (`DL-2`).
- `item_key`:
  - Requests: `req:<sessionKey>/<requestId>`
  - Notices: `notice:<wait ?? 'notice'>|<eventId>`
- `meta_json`: bounded metadata needed across restarts for closing or matching numbered replies (`{ title, choices?: [{ index, label, decision }], singleChoiceQuestionId?: string, secret?: boolean, mirrored?: boolean, viaWait?: boolean, readOnly?: boolean, isCard?: boolean }`). Never stores `inputPreview` or secret answers.
- Retention: `closed`/`failed` rows prune alongside `daemon_outbound` (default 30 days); active `sending`/`sent` request rows are never pruned while pending.

### Protocol, `KernelContext`, & ACL (`ID-10`)

- Feature name in `FEATURES`: `'feed.deliveries'`.
- `FeedDelivery` schema (TypeBox, exported from `@agents-io/protocol`, verified by `pnpm schema`):
  `id`, `itemKey`, `kind` (`'request' | 'notice'`), `category`, `sessionKey`, `requestId?`, `noticeSeq?`, `eventId?`, `ruleId`, `target`, `channel`, `account`, `conversationId`, `threadId?`, `providerMessageId?`, `status` (`'sending' | 'sent' | 'closed' | 'failed'`), `sentAt`, `closedAt?`, `closedWhere?`, `error?`.
- Local socket frame `deliveries.list`:
  - Request: `{ v: 1, type: 'deliveries.list', id, itemKey?, sessionKey?, requestId?, noticeSeq?, limit? }` (`limit` 1..500, default 100).
  - Response: `{ v: 1, type: 'deliveries.list.result', id, deliveries: FeedDelivery[] }`.
  - ACL: **owner or host only** (`ownerOrHost`). Backend keys are refused (`backend_key`); non-owner peers/callers are refused (`forbidden`). Feed receipts disclose the owner's channel topology and never leak to non-owners.
- `KernelContext.deliveries` (registered in `KERNEL_CAPABILITIES` as `'deliveries'`):
  - `list(origin: Origin, opts?: { itemKey?: string; sessionKey?: string; requestId?: string; noticeSeq?: number; limit?: number }): Outcome`
  - `onChange(origin: Origin, fn: (receipt: FeedDelivery) => void): () => void`
  - Both enforce `moduleOriginRefusal` (`ID-10`) **and** require owner standing (`origin.kind === 'human'` and owner principal, matching `KernelContext.notices` and `KernelContext.waits`).

---

## 4. Delivering Requests, Answering from Channels, and Closing

### 4.1 Strict Owner Eligibility & Resolver Expansion

1. **Owner-only fan-out**: `FeedDeliverer` represents the owner's feed and delivers a `request.opened` event **only** when:
   - `req.resolver?.kind === 'human'`, AND
   - either `req.resolver.principals.some(p => owners.has(p))`, OR (`req.resolver.principals.length === 0` on an owner-accessible observed session).
   - Non-owner peer or guest requests (whose `principals` contain no owner) are **never** fanned out to `feed.routes`.
2. **Owner principal expansion (`expandOwnerResolver`)**:
   - Applied across `Gateway.policy.resolve` (after `waits.resolveStep`), `Gateway.policy.escalate`, and observed screen-card ownership checks (`buildOpenRequest`): whenever `r.kind === 'human'` and `r.principals` includes at least one owner principal, expand `r.principals` to include **all** `ownerPrincipals()` (every principal carrying `owner` in the effective config and active host identity maps — `policy.owners` overridden by `identities` and any active host table — plus the local owner principal when labelled `owner`). That way `local:owner` and every owner principal (whether named via `policy.owners`, `identities`, or an active host table) can resolve the same owner request through `Lane.resolveCommand`, while non-owners and identities overridden without `owner` remain strictly rejected (`not_eligible`).
3. **Headless owner request upgrade**:
   - Only when `req.kind` is `'question' | 'tool_approval' | 'file_change' | 'permissions'`, `r.kind === 'auto'` with `r.decision.kind === 'deny'` (local `defaultPolicy` denial for lack of a reachable route or restricted-profile headless owner turn — never overriding an explicit connected `host.resolve` denial), `ctx.replyRoute === null` (headless), at least one enabled `feed.routes` rule matches `req` for a running channel, AND `(ctx.inputs.length > 0 ? ctx.inputs.every(i => isOwner(i.origin)) : ctx.owner !== undefined && owners.has(ctx.owner))`:
   - Upgrade `r` to `{ kind: 'human', principals: ownerPrincipals(), routes: [] }`.
4. **Read-only requests**:
   - When `req.allowedDecisions.length === 0` (e.g. an observed session with `answers: 'none'` or non-interactive screen card), deliver as a read-only alert (`meta.readOnly: true`, no buttons or numbered choices, telling the owner to answer in the terminal/client).

### 4.2 Outbox & Boot Ordering

- All feed channel sends and non-editable close lines go through `Outbox.send` with **`from: undefined`**, **`kind: 'notice'`**, and **`exitChecked: true`** (matching `Gateway.sendWaitLine`): operator-configured `feed.routes` do not fail `defaultPolicy.outbound` for lacking a turn and never trigger U20 request cancellation.
- `FeedDeliverer` subscribes **once** to `hub.onEvent` (`visibility !== 'internal'`, `isOurSession`) for `request.opened` and `request.resolved`, and to `waits.onNotice` for owner feed notices.
- `FeedDeliverer.start()` runs **after** `Gateway.startChannels()` so every configured adapter is registered before delivery begins, and reconciles any persisted `sending`/`sent` request receipts from before a restart whose `(sessionKey, requestId)` is no longer pending (closing them cleanly).

### 4.3 Rendering per Channel Capability (Decisive Contract)

All `inputPreview` strings are passed through `redactLine()` and bounded (`<= 800` chars) before rendering.

- **Interactive button channels (`caps.buttons === true`)**:
  - Always send feed request messages as **cards** (using `actions`, `channelData[QUESTION_KEY]`, or `sections: [{ kind: 'status', text }]` for read-only alerts) so every feed request message is a card that edits cleanly across restarts.
  - **Approvals**: card with heading (`agent` / `sessionKey`), `title`, optional redacted preview, and callback buttons (`req:<requestId>:allow_once`, `req:<requestId>:allow_session` when `allowAlways`, `req:<requestId>:deny`). Clicking routes through `Ingress.process` (`actionClick`) → `Lane.resolveCommand` (exact-once settlement, `ResolvedBy.where = <channel>`).
  - **Questions**: native question form card via `channelData['agents-io/question']` (`questionActionId(sessionKey, requestId)`), handled by `Ingress.process` (`ask:...`).
  - **Read-only / non-answerable**: card with `sections: [{ kind: 'status', text: 'Answer in terminal or client.' }]`, no buttons.
- **Plain-text / buttonless channels (`caps.buttons === false`, whether `caps.edit` is `true` or `false`)**:
  - Never attach `channelData['agents-io/question']` (avoids conflicting with adapter-internal question maps and ensures `edit()` patches plain text reliably).
  - **Approvals** (answerable): plain text listing numbered choices (`1. Allow once`, `2. Allow session`, `3. Deny`) + prompt `"Reply with a number (or quote this message with the number):"` (plus `actions` omitted or kept plain so adapters don't drop text).
  - **Single-choice questions** (exactly 1 question, `!secret`, `!multiSelect`, `1..8` options): plain text listing numbered options (`1. <opt1>`, `2. <opt2>`, …).
  - **Multi-question / secret / multi-select / elicitation / read-only**: concise plain-text alert (`meta.readOnly: true`) noting to answer in the client/terminal; never prints secret fields.

### 4.4 Numbered Plain-Text Reply Resolution (`IngressOptions.onTextReply`)

When a human, non-self text message arrives at `Ingress.process` (after `actionClick` / `onAction`, before normal router dispatch):
1. Extract quoted message ID via `env.parentMessageId ?? env.content.find(b => b.type === 'quote' && b.fromMessageId)?.fromMessageId`.
2. **Quoted reply match**:
   - Look up any receipt on `(env.channel, env.account)` matching `providerMessageId === quotedId` (and matching conversation via `conversation_id` or `canonical_conversation_id`).
   - Verify sender eligibility (`isOwner(origin)` or `resolver.principals.includes(origin.principal.id)`). If ineligible, ignore and fall through without disclosing anything.
   - If the receipt is already `closed`, reply concisely `"Already resolved"` (with `via <closedWhere>` when known) and consume the message.
   - If open and text parses a valid choice number `1..N`, resolve via `lane.command({ type: 'resolve', sessionKey, requestId, decision, origin })`.
3. **Unquoted reply match (strict safety against mis-approval)**:
   - Only eligible in **DM / self-chat** (`env.conversation.kind === 'dm'`) and only for an eligible owner/resolver sender.
   - Parse either a bare integer `/^\d{1,2}$/` (e.g. `"1"`) **when exactly one** open interactive (`!readOnly`) receipt exists in that conversation, OR an explicit `#<n> <choice>` selector when multiple receipts are open (each prompt displays `#<shortNum>` when >1 are open in the same chat).
   - If >1 interactive receipts are open and the user sends a bare `"1"`, do **not** guess — reply with a short disambiguation note listing the open `#<n>` items and asking to quote-reply or send `#<n> <choice>`, and consume the bare digit so it does not trigger an unintended agent turn.
   - If 0 open receipts exist, return `undefined` so the message routes normally as conversation input.
4. `Lane.resolveCommand` settles **exactly once** (`RQ-1`) and records `ResolvedBy.where = sanitizeWhere(origin.adapter)`.

### 4.5 Race-Free Cross-Surface Closing

1. `FeedDeliverer` keeps a bounded in-memory `resolvedOutcomes` map keyed by `(sessionKey, requestId)` storing `{ summary, closedWhere, closedAt, isSecret }`.
2. On `request.resolved` (from any surface, timeout, or cancellation):
   - Record outcome in `resolvedOutcomes` (never including answer text if the request was `secret`).
   - Query all receipts for `(sessionKey, requestId)` in `status IN ('sending', 'sent')`:
     - For `status === 'sent'`: immediately run `closeReceipt(receipt, outcome)`.
     - For `status === 'sending'`: the in-flight send completion handler rechecks `resolvedOutcomes` and `!lane?.hasPendingRequest(requestId)` as soon as `outbox.send()` resolves, persists `providerMessageId`, and immediately calls `closeReceipt(...)`.
3. `closeReceipt(receipt, outcome)`:
   - If `meta.mirrored`: `Compositor` owns the card; mark `status = 'closed'`, `closedAt`, `closedWhere`.
   - Else if `adapter.caps().edit === true` and `receipt.providerMessageId`:
     - On card channels (`meta.isCard`): call `adapter.edit` with a clean closed summary card (`sections: [{ kind: 'status', text: outcomeLine }]`, no `actions`, no `QUESTION_KEY`) — works identically before and after daemon restarts.
     - On plain-text editable channels: call `adapter.edit` with closed plain text (`[Resolved] <title> — <outcomeLine>`).
   - Else (`adapter.caps().edit === false`):
     - Send one concise follow-up settlement line via `Outbox` (`operationId: 'feed-close:' + receipt.id`, `from: undefined`, `kind: 'notice'`, `exitChecked: true`): `Resolved: <title> — <outcomeLine>`.
   - Persist `status = 'closed'`, `closedAt`, `closedWhere` and emit `deliveries.onChange(receipt)`.

---

## 5. Invariants (`FD-1`–`FD-5`)

- **`FD-1` Declarative routing & deduplication**: Feed items deliver only to enabled `feed.routes` destinations whose `when` (and optional `agents`) match, strictly for owner-eligible requests and owner feed notices; one `(itemKey, destination)` sends at most once and never duplicates an active turn mirror (where `Compositor` renders controls) or a `WaitDispatcher` channel send on that destination.
- **`FD-2` Durable delivery receipts & owner-only ACL**: Every feed channel delivery persists a durable receipt in `feed_deliveries` (`sending` before send, surviving restarts, idempotent across replays), exposed via `deliveries.list`, `KernelContext.deliveries`, and `aio deliveries --json`, strictly enforcing `ID-10` and owner/host-only access.
- **`FD-3` Quiet default holds in channels**: With default `waits.turnNoticeAfterMs === 0`, completed turns of unwatched conversations never produce a feed notice and never send to any channel; watched conversations (including feed-only waits) and failed turns deliver to matching rules.
- **`FD-4` Exact-once channel resolution & `ResolvedBy.where`**: Approvals and single-choice questions answered via channel buttons or safe plain-text numbered replies resolve through `Lane.resolveCommand` exactly once (`RQ-1`), record `ResolvedBy.where` as the channel adapter ID, expand owner eligibility across all owner principals (including escalations and screen cards), reject non-owners without leaking metadata, and never leak secret answers.
- **`FD-5` Race-free cross-surface closing**: When a request settles on any surface (or during an in-flight send, or across a restart), every open `feed_deliveries` receipt for that request transitions to `closed`: editable channels edit the original card/message to remove actions/forms, and non-editable channels receive a concise settlement line marking it answered.
