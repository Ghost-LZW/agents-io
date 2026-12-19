import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { ContentBlock, OutboundStatus, ReplyCheck, ReplyRoute, V } from './common.js';
import { RunSpec } from './run.js';
import { Decision, RequestQuestion, RequestRiskLevel, ResolvedBy, Resolver } from './requests.js';
import { InputRecord } from './inbound.js';
import { TopicChangeReason } from './topic.js';
import { ItemFullSizes } from './item-full.js';

export const Tier = Type.Union([Type.Literal('full'), Type.Literal('card'), Type.Literal('headline'), Type.Literal('final')]);
export type Tier = Static<typeof Tier>;

export const Level = Type.Union([Type.Literal('primary'), Type.Literal('detail'), Type.Literal('debug')]);
export type Level = Static<typeof Level>;

export const ItemMedia = Type.Object({
  kind: Type.Literal('image'),
  mime: Type.Optional(Type.String()),
  path: Type.Optional(Type.String()),
  source: Type.Union([Type.Literal('user'), Type.Literal('read'), Type.Literal('tool')]),
  bytes: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type ItemMedia = Static<typeof ItemMedia>;

export const ItemFileOp = Type.Union([
  Type.Literal('create'),
  Type.Literal('edit'),
  Type.Literal('delete'),
  Type.Literal('move'),
]);
export type ItemFileOp = Static<typeof ItemFileOp>;

export const ItemReadOp = Type.Union([
  Type.Literal('read'),
  Type.Literal('list'),
  Type.Literal('search'),
]);
export type ItemReadOp = Static<typeof ItemReadOp>;

/**
 * One changed file entry inside `ItemDetail` (`kind: 'file'`). `path` and `to` are present at `full`
 * tier (and in the durable log), and stripped by `project()` at `card` tier (INVARIANTS SI-4).
 */
export const ItemFileChange = Type.Object({
  path: Type.Optional(Type.String({ maxLength: 1024 })),
  op: ItemFileOp,
  to: Type.Optional(Type.String({ maxLength: 1024 })),
  added: Type.Optional(Type.Integer({ minimum: 0 })),
  removed: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type ItemFileChange = Static<typeof ItemFileChange>;

/**
 * One read/list/search entry inside `ItemDetail` (`kind: 'read'`). `path` is present at `full` tier
 * (and in the durable log), and stripped by `project()` at `card` tier (INVARIANTS SI-4).
 */
export const ItemFileRead = Type.Object({
  path: Type.Optional(Type.String({ maxLength: 1024 })),
  op: ItemReadOp,
});
export type ItemFileRead = Static<typeof ItemFileRead>;

/** A bounded text (`ItemDetail` kind `subagent`): `cut` when it is not whole, `bytes` the whole's UTF-8 size. */
export const ItemClip = Type.Object(
  { text: Type.String(), cut: Type.Optional(Type.Literal(true)), bytes: Type.Optional(Type.Integer({ minimum: 0 })) },
  { additionalProperties: true },
);
export type ItemClip = Static<typeof ItemClip>;

/**
 * Typed structured detail on `ItemSummary` (docs/design/session-info §4.2, INVARIANTS SI-4).
 * Additional kinds (`subagent`, `command`, …) and fields are additive (`additionalProperties: true`).
 */
export const ItemDetail = Type.Union(
  [
    Type.Object(
      {
        kind: Type.Literal('file'),
        files: Type.Array(ItemFileChange, { maxItems: 100 }),
        cut: Type.Optional(Type.Literal(true)),
      },
      { additionalProperties: true },
    ),
    Type.Object(
      {
        kind: Type.Literal('read'),
        files: Type.Array(ItemFileRead, { maxItems: 100 }),
        cut: Type.Optional(Type.Literal(true)),
      },
      { additionalProperties: true },
    ),
    /**
     * A subagent the agent launched (`type: "subagent"`; feature `item.subagent`, docs/HOSTS.md §4.54):
     * the same shape for every harness (a Claude Code Agent/Task call or a workflow, a Codex spawned
     * agent, an agy subagent). Its own steps are items of their own whose events carry
     * `parentItemId` = this item's id; while it runs, `item.progress` on this item says its latest step
     * (`text`), how long it has run (`elapsedMs`) and how many calls it made (`steps`).
     * `background`: the call returned at once and the run goes on after it; `run` then says how the run
     * stands, sent again (`item.completed` of the same item) when it changes. `prompt` and `report` are
     * bounded (`ItemClip`); the whole of each is `session.item.full` (`input`, `result`).
     */
    Type.Object(
      {
        kind: Type.Literal('subagent'),
        agentType: Type.Optional(Type.String({ maxLength: 200 })),
        phase: Type.Optional(Type.String({ maxLength: 256 })),
        attempt: Type.Optional(Type.Integer({ minimum: 1 })),
        agentId: Type.Optional(Type.String({ maxLength: 256 })),
        description: Type.Optional(Type.String({ maxLength: 1000 })),
        prompt: Type.Optional(ItemClip),
        report: Type.Optional(ItemClip),
        model: Type.Optional(Type.String({ maxLength: 200 })),
        background: Type.Optional(Type.Literal(true)),
        run: Type.Optional(Type.Union([Type.Literal('running'), Type.Literal('completed'), Type.Literal('failed'), Type.Literal('killed')])),
        /** Status observations from a native wait, follow-up or activity feed. Not new launches. */
        updates: Type.Optional(Type.Array(Type.Object({
          agentId: Type.String({ minLength: 1, maxLength: 256 }),
          state: Type.Union([Type.Literal('running'), Type.Literal('exited'), Type.Literal('failed'), Type.Literal('killed')]),
        }), { maxItems: 64 })),
        stats: Type.Optional(
          Type.Object(
            {
              durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
              tokens: Type.Optional(Type.Integer({ minimum: 0 })),
              toolUses: Type.Optional(Type.Integer({ minimum: 0 })),
            },
            { additionalProperties: true },
          ),
        ),
      },
      { additionalProperties: true },
    ),
  ],
  { additionalProperties: true },
);
export type ItemDetail = Static<typeof ItemDetail>;

/**
 * Who sent a `user_message` that another agent wrote (`ItemSummary.from`): a message from another
 * agent session reaching this one (Claude Code's cross-session messages, agents-io's letters and
 * peer messages, `peerMessageOf`). Each field only when known; none of them is proof of who it was.
 */
export const ItemSender = Type.Object({
  kind: Type.Literal('agent'),
  /** Its name as the message gives it (Claude Code's session name, agents-io's sender). */
  name: Type.Optional(Type.String({ maxLength: 200 })),
  /** Its harness's own session id (Claude Code's session uuid), when the sending process is known on this machine. */
  nativeId: Type.Optional(Type.String({ maxLength: 256 })),
  /** Its agents-io session key, when it is one of this deployment's sessions. */
  session: Type.Optional(Type.String({ maxLength: 512 })),
});
export type ItemSender = Static<typeof ItemSender>;

export const ItemSummary = Type.Object({
  itemId: Type.String(),
  /** Original child message ID when a transcript page splits long text into parts. */
  continuationOf: Type.Optional(Type.String()),
  type: Type.Union([
    Type.Literal('command'),
    Type.Literal('file_change'),
    Type.Literal('mcp_tool'),
    Type.Literal('tool'),
    Type.Literal('subagent'),
    Type.Literal('web_search'),
    Type.Literal('hook'),
    Type.Literal('compaction'),
    Type.Literal('user_message'),
    Type.Literal('agent_message'),
    Type.Literal('reasoning'),
  ]),
  title: Type.String(),
  status: Type.Union([
    Type.Literal('running'),
    Type.Literal('completed'),
    Type.Literal('failed'),
    Type.Literal('declined'),
    Type.Literal('skipped'),
  ]),
  inputSummary: Type.Optional(Type.String()),
  result: Type.Optional(
    Type.Object({ preview: Type.String(), truncated: Type.Union([Type.Boolean(), Type.Null()]), isError: Type.Boolean() }),
  ),
  /**
   * Images referenced by this item (by reference only, never raw image bytes; observe-only §15.4):
   * user-attached images, image files opened by read tools, or tool-returned images.
   */
  media: Type.Optional(Type.Array(ItemMedia)),
  /**
   * A prompt's media (`user_message`): its images in the host's blob store, as the blocks an input
   * carries (`ContentBlock` `image` with a `sha256:` `ref`; at most 16). The executor puts the bytes
   * there when it reads the prompt (exec-wire `blob.put`); a prompt the host did not admit is then
   * recorded as the input it is, these blocks in its content (HX-13). An image whose bytes the reader
   * could not get, or a deployment that keeps prompt images by reference (`observe.promptImages:
   * "reference"`), is in `media` instead.
   */
  content: Type.Optional(Type.Array(ContentBlock, { maxItems: 16 })),
  /**
   * An MCP tool call (`type: "mcp_tool"`, docs/HOSTS.md §4.4, INVARIANTS HC-7): the server and the tool
   * as the harness names them; `title` starts with `<server>.<name>`. Every harness adapter sets it;
   * the session log keeps it only while an `outbound.scoped` or `outbound.content` host is declared
   * (feature `item.tool`), so the events of other hosts read as before.
   */
  tool: Type.Optional(Type.Object({ server: Type.String(), name: Type.String() })),
  /**
   * Structured item detail (docs/design/session-info §4.2, INVARIANTS SI-4): file changes (`kind: 'file'`)
   * and reads (`kind: 'read'`). At `card` tier `project()` strips every path and text field, keeping
   * only kinds, operations, and numeric counts.
   */
  detail: Type.Optional(ItemDetail),
  /** Command metadata alongside file reads. No process arguments or environment. */
  execution: Type.Optional(Type.Object({
    jobId: Type.Optional(Type.String({ maxLength: 128 })),
    exitCode: Type.Optional(Type.Integer()),
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    background: Type.Optional(Type.Literal(true)),
    run: Type.Optional(Type.Union([Type.Literal('running'), Type.Literal('completed'), Type.Literal('failed'), Type.Literal('killed')])),
  })),
  /**
   * The parts whose preview here was cut, with the UTF-8 size of each whole (feature
   * `session.item.full`, `ItemFullSizes`): `result` (`result.preview`), `input` (`inputSummary`, or a
   * subagent's `detail.prompt`), `text` (a thinking block's `result.preview`). A client offers to load
   * each with `session.item.full`.
   */
  full: Type.Optional(ItemFullSizes),
  /**
   * A `user_message` another agent sent (not a person's prompt): who sent it. Its `title` and
   * `inputSummary` are then the words it sent, without the harness's wrapper or note.
   */
  from: Type.Optional(ItemSender),
  /**
   * The model that wrote this item, as the harness's transcript names it (Claude Code's
   * `message.model`, the model of a Codex or agy turn): on the agent's own items (its calls, its
   * thinking), never a person's message or a harness note. Absent when the transcript does not say.
   * The id as the transcript writes it (a gateway's route, a dated snapshot): a client compares and
   * names it, never sends it back as a model to run (`withReplyModel`).
   */
  model: Type.Optional(Type.String({ maxLength: 200 })),
});
export type ItemSummary = Static<typeof ItemSummary>;

const T = <K extends string, P extends Record<string, TSchema>>(t: K, props: P) =>
  Type.Object({ t: Type.Literal(t), ...props });

const TurnStatus = Type.Union([
  Type.Literal('completed'),
  Type.Literal('interrupted'),
  Type.Literal('failed'),
  /** Outcome unknown (e.g. harness died mid-turn). Never auto-retried. */
  Type.Literal('ambiguous'),
  /**
   * The turn never began: the harness refused it before anything of it reached the agent (feature
   * `turn.not_started`, INVARIANTS IN-10). Written by the session layer only, for a retryable refusal
   * of that kind (`error.code: "agent_blocked"`: a terminal agent that is working, a dialog, someone
   * typing in its terminal). Not a failed reply: nothing ran, nothing is retried under a new id. Its
   * inputs are queued again (an `input.admitted` with `disposition: "queued"` for each follows) and
   * wait, held, until the agent is free (its next idle signal, or the end of the turn it runs by
   * itself) or until they are withdrawn (`input.cancelled`); `error.message` says why it waits. A
   * reader that does not know this value treats it as neither completed nor failed.
   */
  Type.Literal('not_started'),
]);

/**
 * Why a turn ended (`turn.completed.end`, feature `turn.end`, docs/HOSTS.md §4.49, INVARIANTS HC-11),
 * as the harness reported it (its stop reason, its exit) or the host knows it (an interrupt it
 * issued): never read from what the agent said, never asked of a model. A producer fills what it
 * knows and leaves the rest out; no `end` at all means not known. It says why, `status` says how the
 * turn's work stands (a turn a watchdog interrupted is `failed`, its `end` `interrupted` by `host`).
 * A reader treats a value it does not know as absent.
 */
export const TurnEnd = Type.Object({
  /**
   * `finished`: the agent ended its turn itself. `limit`: a limit stopped it (`limit` says which).
   * `declined`: the model refused to go on. `interrupted`: it was stopped from outside (`by` says
   * who, when known). `failed`: an error ended it (`turn.completed.error` says which).
   */
  reason: Type.Union([Type.Literal('finished'), Type.Literal('limit'), Type.Literal('declined'), Type.Literal('interrupted'), Type.Literal('failed')]),
  /**
   * With `reason: "limit"`: the context window (`context`), the output tokens of one model response
   * (`output`), the model requests or agent turns of one turn (`turns`), a spending budget (`budget`).
   * Absent: the harness did not say which.
   */
  limit: Type.Optional(Type.Union([Type.Literal('context'), Type.Literal('output'), Type.Literal('turns'), Type.Literal('budget')])),
  /**
   * With `reason: "interrupted"`: who stopped it. `person`: a person's interrupt (an input from a
   * `human` origin); `agent`: another agent's; `host`: the host itself (a watchdog, a run's
   * deadline, an expired request parking the turn, a loop guard, the daemon stopping). Absent: not
   * known (e.g. stopped in the harness's own terminal).
   */
  by: Type.Optional(Type.Union([Type.Literal('person'), Type.Literal('agent'), Type.Literal('host')])),
});
export type TurnEnd = Static<typeof TurnEnd>;

/**
 * Who stopped something the agent was doing, when it was the harness's side and not a person's answer
 * (`notice` code `blocked`, feature `notice.blocked`): `policy` the model's provider (a refusal, a
 * usage policy, Codex's cyber or bio policy); `harness` the harness's own permission checks (Claude
 * Code's auto-mode classifier, a deny rule, its own safety check; Codex's auto review; agy's);
 * `hook` a hook the person configured (a PreToolUse deny, a blocking Stop or prompt hook); `sandbox`
 * the operating system's sandbox the harness runs commands in. A reader treats a value it does not
 * know as `harness`.
 */
export const BlockedBy = Type.Union([Type.Literal('policy'), Type.Literal('harness'), Type.Literal('hook'), Type.Literal('sandbox')]);
export type BlockedBy = Static<typeof BlockedBy>;

/**
 * What a person can do about a block (`NoticeBlocked.remedy`), as a code a display words:
 * `rephrase` (ask differently, or use another model), `allow` (approve it where the harness asks,
 * or loosen its permission mode or rules), `change_hook` (the hook decides: change it or its
 * settings), `outside_sandbox` (let it run outside the sandbox, or widen the sandbox), `none`
 * (nothing: the harness went on by itself, e.g. another model answered).
 */
export const BlockedRemedy = Type.Union([Type.Literal('rephrase'), Type.Literal('allow'), Type.Literal('change_hook'), Type.Literal('outside_sandbox'), Type.Literal('none')]);
export type BlockedRemedy = Static<typeof BlockedRemedy>;

/**
 * A block, as every harness reports it (`notice` code `blocked`, feature `notice.blocked`), for hosted
 * and followed sessions alike: what the harness refused to let the agent do, by its own decision.
 * A person's own "no" to a request is not one (that is `request.resolved`). `what` is `reply` (the
 * model's answer itself was refused), `tool` (a tool call: `itemId` names its item, `title` the call),
 * `prompt` (the prompt never reached the model, e.g. a prompt hook) or `stop` (a hook kept the turn
 * from ending). `reason` is the harness's (or hook's) own words, bounded. `stopped`: the turn is
 * known to end because of it (a refusal); `wentOn`: the harness went on by itself (another model
 * answered), so nothing waits for a person. The attention fold puts a `blocked` reason on the session
 * for any other: when its turn ends with no step started after it, the session `needs_you` until the
 * next turn starts (LN-11).
 */
export const NoticeBlocked = Type.Object(
  {
    by: BlockedBy,
    what: Type.Union([Type.Literal('reply'), Type.Literal('tool'), Type.Literal('prompt'), Type.Literal('stop')]),
    /** The blocked tool call's item (`what: "tool"`). Opaque ids are unbounded here, as on the
     * event envelope: some harnesses/proxies (e.g. a signed tool id) emit ids longer than 256. */
    itemId: Type.Optional(Type.String()),
    /** The tool call as its item's title says it (`Bash: rm -rf build`), or the hook's name. */
    title: Type.Optional(Type.String({ maxLength: 300 })),
    /** The harness's own words for it, at most 2000 characters. */
    reason: Type.Optional(Type.String({ maxLength: 2000 })),
    /** The harness's own name for the kind of block (`auto-mode classifier`, `permission-rule`, `cyberPolicy`, `PreToolUse`…). */
    kind: Type.Optional(Type.String({ maxLength: 120 })),
    remedy: Type.Optional(BlockedRemedy),
    stopped: Type.Optional(Type.Literal(true)),
    wentOn: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: true },
);
export type NoticeBlocked = Static<typeof NoticeBlocked>;

/**
 * The pane an observed session runs in, in the multiplexer's own names (`server`: the herdr session
 * name, or the tmux socket; `id`: the pane id), so a display joins its own live terminal of that pane
 * to this session by `(server, id)` (observe-only §2.5, §9).
 */
export const ObservePane = Type.Object({ mux: Type.String(), server: Type.Optional(Type.String()), id: Type.String() }, { additionalProperties: true });
export type ObservePane = Static<typeof ObservePane>;

/**
 * What a session in a terminal offers, whoever started it (a terminal agent adopted through an
 * executor, one resumed by hand, or one agents-io started in a herdr tab; one kind, decision 68): `input` `none` |
 * `pane` | `native`; `answers` `none` | `screen` | `native`; `interrupt` `none` | `keys` | `native`;
 * `fidelity` `transcript` | `appserver`; `where` one line; `pane` when it runs in a pane; `note` the
 * line a client shows (e.g. why it is read only). It is the same for a terminal agents-io started and
 * one a person did (decision 68). An executor still marks the binding it launched itself with
 * `origin: "pane"` (older hosts read it). A host may echo the opaque `labelId` only on that
 * binding. Client presentation never depends on either value.
 */
export const ObserveDeclaration = Type.Object(
  {
    input: Type.String(),
    answers: Type.String(),
    interrupt: Type.String(),
    fidelity: Type.String(),
    /** A desktop client of the observed session, when known. Display only. */
    client: Type.Optional(Type.Literal('codex-app')),
    where: Type.Optional(Type.String()),
    pane: Type.Optional(ObservePane),
    /** Opaque identity of an executor-created, initially neutral tab. Absent for hand-opened or explicitly labelled tabs. */
    labelId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    note: Type.Optional(Type.String()),
    /** A pane-hosted session at a startup screen the person answers in the tab (§5.2 step 6); absent once it is up. */
    starting: Type.Optional(Type.Boolean()),
    /**
     * Its terminal takes a message typed while the agent works and hands it to the agent itself,
     * mid-turn (observe-only §5.8). Only with `input: "pane"`. The lane tries immediate delivery
     * unless the sender requested a hold (IN-11). The executor still types nothing while the
     * pane shows a menu, a permission prompt or a question.
     * Absent: the terminal takes input only when idle (the queue is held, IN-10).
     */
    typeAhead: Type.Optional(Type.Boolean()),
    /** Direct parent conversation identifier when this observed session was spawned by a harness as a subagent/side-chain. */
    parent: Type.Optional(Type.String({ minLength: 1 })),
    /** General session classification reported by the observer (e.g. `'subagent'`). */
    sessionKind: Type.Optional(Type.Literal('subagent')),
    /**
     * The media kinds typed input takes (`image`, `file`, `audio`): each is staged into the session's
     * attachments directory and typed as its path; `[]`: none (no blob store or session files, or no
     * typed input). Absent: an older executor that does not say (`SessionCaps.attachments` is then left out).
     */
    attachments: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    /**
     * What the terminal in this pane takes when typed into (model and effort switch, compact, plan),
     * whoever started it: declared with `input: "pane"`; with `input: "none"` only its `efforts`.
     * Absent: an older executor (no model or effort change from here).
     */
    paneCaps: Type.Optional(
      Type.Object(
        {
          modelSwitch: Type.Optional(Type.Union([Type.Literal('turn'), Type.Literal('none')])),
          effortSwitch: Type.Optional(Type.Union([Type.Literal('turn'), Type.Literal('none')])),
          efforts: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          compact: Type.Optional(Type.String({ minLength: 1 })),
          plan: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);
export type ObserveDeclaration = Static<typeof ObserveDeclaration>;

/** The terminal declaration a session goes by, with the binding generation that declared it. */
export interface BoundDeclaration {
  observe: ObserveDeclaration;
  generation: number;
}

/**
 * The declaration a session goes by after a `session.bound` of binding `generation` (decision 68):
 * the binding that holds the session says what it physically allows, whoever started it. One that
 * declares a terminal replaces the declaration; one that declares none clears it when it is a later
 * binding (the session was opened again without a terminal, e.g. a session a person resumed by hand
 * that the host resumes headless), never when it is the same binding announcing its native id beside
 * its declaration. `cur.generation` undefined (a record from before generations were kept) counts as
 * older than any binding.
 */
export function nextBoundDeclaration(
  cur: { observe: ObserveDeclaration; generation?: number } | undefined,
  generation: number,
  observe: ObserveDeclaration | undefined,
): BoundDeclaration | undefined {
  if (observe) return { observe, generation };
  if (cur === undefined || cur.generation === undefined || generation > cur.generation) return undefined;
  return { observe: cur.observe, generation: cur.generation };
}

/**
 * Where `ContextUsage.limit` came from (feature `session.context.limit`, INVARIANTS SI-8):
 * - `"harness"`: explicitly reported by this session's harness / SDK / transcript (e.g. Claude SDK `modelUsage.contextWindow`, Codex `model_context_window`, agy `context_window`).
 * - `"learned"`: durably learned from an earlier `"harness"` report for the same `(machine, harness kind, exact modelId)` on that machine (never across machines, harness kinds, or model variants, and skipped if `used > limit`).
 * - `"model"`: declared on the model itself (an explicit `[1m]` / `[200k]` window suffix on the model id, or `contextWindow` from the machine's model resolver catalog/resolve contract).
 * - `"config"`: explicitly declared by the operator in agents-io config (`contextWindows` or `harnesses.<name>.contextWindow`).
 */
export const ContextLimitSource = Type.Union([
  Type.Literal('harness'),
  Type.Literal('learned'),
  Type.Literal('model'),
  Type.Literal('config'),
]);
export type ContextLimitSource = Static<typeof ContextLimitSource>;

const MODEL_WINDOW_MARKER = /\[\s*(\d+(?:\.\d+)?)\s*([km])\s*\]/i;

/**
 * Parse an explicit bracketed context-window marker from a model id (e.g. `[1m]` -> `1_000_000`,
 * `[200k]` -> `200_000`). Parses explicit size syntax only — never a model-name lookup table (SI-8).
 */
export function parseModelContextWindow(model: string | undefined): number | undefined {
  if (typeof model !== 'string' || !model) return undefined;
  const m = MODEL_WINDOW_MARKER.exec(model);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const mult = m[2]!.toLowerCase() === 'm' ? 1_000_000 : 1_000;
  const tokens = Math.round(n * mult);
  return tokens >= 1_000 && tokens <= 100_000_000 ? tokens : undefined;
}

/**
 * Latest single-message context window occupancy (feature `session.context`, `session.context.limit`):
 * - `used`: tokens occupying the context window in the latest model call (never a turn or session cumulative sum).
 * - `limit`: context window size in tokens when known from an entitled source; omitted when unknown (never guessed).
 * - `limitSource`: where `limit` came from (`"harness"` | `"learned"` | `"model"` | `"config"`); present whenever `limit` is set, omitted when `limit` is absent.
 * - `updatedAt`: epoch ms when this occupancy reading was recorded.
 */
export const ContextUsage = Type.Object(
  {
    used: Type.Integer({ minimum: 0 }),
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
    limitSource: Type.Optional(ContextLimitSource),
    updatedAt: Type.Optional(Type.Number()),
  },
  { additionalProperties: true },
);
export type ContextUsage = Static<typeof ContextUsage>;

/**
 * Why an input is admitted `queued` (`input.admitted.queuedWhy`), instead of going into the running turn at once:
 *
 * - `harness`: its harness takes a message only between turns (`caps.steer` `none`, and no `caps.typeAhead`).
 * - `asked`: the sender asked for the queue (`mode: "queue"`) on a harness that could take it into the turn.
 * - `blocked`: its terminal shows a menu, a permission prompt or a question; it goes in once that is answered.
 * - `away`: its machine is not connected; it goes in when it is back.
 * - `behind`: another input waits or is being typed ahead of it; it goes in after that one.
 * - `command`: the input or the active turn is a command (see `terminalCommandOf`), so it must run alone.
 * - `starting`: the turn was still starting (or stopping).
 * - `not_owner`: the running turn is not the sender's (one typed in the terminal, or another principal's).
 * - `turn_changed`: the turn it was sent into ended or changed as it was sent.
 * - `profile`: it needs other permissions than the running turn's (permissions are never borrowed).
 * - `other`: anything else.
 *
 * A client that does not know a value treats it as `other`.
 */
export const QueuedWhy = Type.Union([
  Type.Literal('harness'),
  Type.Literal('asked'),
  Type.Literal('blocked'),
  Type.Literal('away'),
  Type.Literal('behind'),
  Type.Literal('command'),
  Type.Literal('starting'),
  Type.Literal('not_owner'),
  Type.Literal('turn_changed'),
  Type.Literal('profile'),
  Type.Literal('other'),
]);
export type QueuedWhy = Static<typeof QueuedWhy>;

/** Event bodies. Unknown harness events go through `native` (full tier only). */
export const Body = Type.Union([
  T('session.state', {
    state: Type.Union([
      Type.Literal('idle'),
      Type.Literal('running'),
      Type.Literal('requires_action'),
      Type.Literal('stalled'),
      Type.Literal('error'),
    ]),
  }),
  T('input.admitted', {
    inputId: Type.String(),
    promoted: Type.Optional(Type.Literal(true)),
    /** Replacement text for a still queued input. Its ID and original admission time do not change. */
    edited: Type.Optional(Type.Literal(true)),
    disposition: Type.Union([
      Type.Literal('new_turn'),
      Type.Literal('steer'),
      Type.Literal('queued'),
      Type.Literal('observe_only'),
    ]),
    principalId: Type.Optional(Type.String()),
    /** The admitted input itself, so a log replay can rebuild the queue. */
    input: Type.Optional(InputRecord),
    /**
     * With `queued`: why it waits instead of going into the running turn now (`QueuedWhy`), for a
     * client to say in its own words. Absent: not said (an older host, or nothing runs ahead of it).
     */
    queuedWhy: Type.Optional(QueuedWhy),
  }),
  /** Reconciled from the harness (Claude user_message_uuids / Codex userMessage.clientId). */
  T('input.consumed', { inputIds: Type.Array(Type.String()), turnId: Type.String() }),
  T('input.cancelled', { inputIds: Type.Array(Type.String()), reason: Type.String() }),
  /**
   * `reason` is a code, optionally `code: detail` (e.g. `start_failed: …`, `lane_closed: …`).
   * `replyRoute`: set when the inputs never reached a turn a renderer shows (still queued,
   * the turn failed to start): renderers tell the sender there. Unset when a turn's own
   * rendering already says how it ended, or the route is not known (`host_restarted`).
   */
  T('input.rejected', { inputIds: Type.Array(Type.String()), reason: Type.String(), replyRoute: Type.Optional(ReplyRoute) }),
  T('turn.started', {
    turnId: Type.String(),
    inputIds: Type.Array(Type.String()),
    replyRoute: Type.Union([ReplyRoute, Type.Null()]),
    /**
     * host: started by startTurn. harness: the harness started it by itself (e.g. a
     * background task finished). foreign: another client of the same native thread.
     * For non-host turns the adapter mints turnId, inputIds may be empty and run may be absent.
     * A turn the session runs that the host did not start (harness or foreign, e.g. one a person
     * typed in the agent's terminal) holds the input queue like the host's own (feature
     * `turn.not_started`, INVARIANTS IN-10): inputs sent meanwhile are admitted `queued` and start
     * a turn once it ends (its `turn.completed`, or the session's next idle signal).
     */
    initiator: Type.Optional(Type.Union([Type.Literal('host'), Type.Literal('harness'), Type.Literal('foreign')])),
    nativeTurnId: Type.Optional(Type.String()),
    run: Type.Optional(RunSpec),
    owner: Type.Optional(Type.String()),
    /**
     * Only while an `outbound.scoped` host's scope is declared (feature `reply.check`): `true` when the
     * reply route is in scope as the turn starts. The answer is then sent once, after the turn, past the
     * host's check; no streaming, no process. `false`: not checked.
     */
    checked: Type.Optional(Type.Boolean()),
  }),
  /**
   * A freshly opened harness session took over a turn that was already running
   * natively (e.g. after the host restarted). Opens the turn in this stream like
   * turn.started; events during the gap were not seen.
   */
  T('turn.adopted', {
    turnId: Type.String(),
    nativeTurnId: Type.Optional(Type.String()),
    inputIds: Type.Array(Type.String()),
    run: Type.Optional(RunSpec),
    /** As `turn.started.checked`. */
    checked: Type.Optional(Type.Boolean()),
  }),
  T('turn.delivery_added', {
    turnId: Type.String(),
    route: ReplyRoute,
    /** approval: a human request of a delegated turn is shown where its resolver's people are (the live's control route). */
    reason: Type.Union([Type.Literal('steer'), Type.Literal('handoff'), Type.Literal('mirror'), Type.Literal('approval')]),
    /** As `turn.started.checked`, for this route (scope as it is added); `true` makes the turn checked from here on. */
    checked: Type.Optional(Type.Boolean()),
  }),
  T('turn.completed', {
    turnId: Type.String(),
    status: TurnStatus,
    usage: Type.Optional(Type.Unknown()),
    error: Type.Optional(Type.Object({ code: Type.String(), retryable: Type.Boolean(), message: Type.Optional(Type.String()) })),
    /** Why it ended, as far as the harness or the host knows (`TurnEnd`); absent: not known. */
    end: Type.Optional(TurnEnd),
  }),
  T('text.delta', {
    delta: Type.String(),
    stream: Type.Union([Type.Literal('answer'), Type.Literal('reasoning'), Type.Literal('command_output')]),
  }),
  /**
   * Cumulative text of the current assistant message (not across tool calls); idempotent within a message, safe to drop intermediate ones.
   * `model`: the model that wrote it, as `ItemSummary.model` (absent when the transcript does not say).
   */
  T('text.snapshot', { text: Type.String(), final: Type.Boolean(), model: Type.Optional(Type.String({ maxLength: 200 })) }),
  T('item.started', { item: ItemSummary }),
  T('item.completed', {
    item: ItemSummary,
    /**
     * The item did not really end here: the rest of it was lost (an executor's buffer dropped it,
     * docs/design/host-executor §6.5), and this closes it so every started item ends.
     */
    truncated: Type.Optional(Type.Literal(true)),
  }),
  /**
   * A running item's progress (passing): `text` what it does now, `elapsedMs` how long it has run;
   * `steps` (a subagent, feature `item.subagent`) how many calls it has made so far.
   */
  T('item.progress', {
    itemId: Type.String(),
    text: Type.Optional(Type.String()),
    elapsedMs: Type.Optional(Type.Number()),
    steps: Type.Optional(Type.Integer({ minimum: 0 })),
  }),
  T('plan.updated', {
    steps: Type.Array(
      Type.Object({
        text: Type.String(),
        status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed')]),
      }),
    ),
  }),
  /**
   * Files changed and their added / removed line counts (never their content). Claude Code and Codex:
   * every file the turn changed so far, sent whole after each change that moves a count (the last one is the turn's);
   * ACP: the files of one tool call (`itemId`).
   */
  T('diff.updated', {
    files: Type.Array(Type.Object({ path: Type.String(), added: Type.Integer({ minimum: 0 }), removed: Type.Integer({ minimum: 0 }) })),
  }),
  /** The harness's own session/thread id became known (persist it for resume). */
  /**
   * `observe` (docs/design/observe-only §2.5): the session is a terminal agent a person started by
   * hand, adopted through an executor; what agents-io can do in it. Re-emitted when it changes.
   */
  T('session.bound', { nativeId: Type.String(), observe: Type.Optional(ObserveDeclaration) }),
  /**
   * Where the session was placed (feature `session.placement`, INVARIANTS PL-6): the agent, the
   * machine (its name, and its id when it is another machine), the working directory (home shortened
   * to `~`), the harness kind and instance it opened on. Written by the daemon once per session, when
   * its first open lane records its first event (what that open chose), so the session index is
   * rebuilt from the log; never written again, never by a harness (the lane drops one an adapter
   * sends). A session made by `session.create` (feature `session.create.place`) gets it at the
   * create, with what was asked and the `title` its creator gave. No content but that title; never withheld.
   */
  T('session.placed', {
    agent: Type.Optional(Type.String()),
    machine: Type.String(),
    machineId: Type.Optional(Type.String()),
    cwd: Type.Optional(Type.String()),
    kind: Type.Optional(Type.String()),
    instance: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    /** Only a new independent session may choose its own automatic title. Never inferred on migration. */
    autoTitle: Type.Optional(Type.Literal(true)),
  }),
  /**
   * What the session's next turns run was changed (feature `session.config`, INVARIANTS PL-4): by
   * `session.config.set`, `control` `set_model` / `set_effort`, `KernelContext.runConfig.set` or the
   * chat's `/model`, `/effort`, `/preset`, `/plan`, `/bypass`; once per change, written by the daemon
   * (never by a harness: the lane drops one an adapter sends). What it says is what the session's
   * `session.config` says after it: the model name as chosen (`model`, `modelSource`, `profile`; null:
   * the agent's own), the model id the next turn passes (`modelId`; null: the harness's default), the
   * effort and mode, the preset, when it applies (`applies`) and who changed it (`by`: a principal
   * id, or `module:<id>`). Names only, never settings; no content, never withheld.
   */
  T('config.changed', {
    model: Type.Union([Type.String(), Type.Null()]),
    modelSource: Type.Optional(Type.String()),
    profile: Type.Optional(Type.String()),
    modelId: Type.Union([Type.String(), Type.Null()]),
    effort: Type.Union([Type.String(), Type.Null()]),
    mode: Type.Union([Type.Literal('default'), Type.Literal('plan')]),
    preset: Type.Union([Type.String(), Type.Null()]),
    applies: Type.Union([Type.Literal('next_turn'), Type.Literal('next_turn_reopen'), Type.Literal('next_turn_new_context')]),
    by: Type.String(),
  }),
  /**
   * The session was put away or back (feature `session.archive`, INVARIANTS PL-11): by
   * `session.archive`, `KernelContext.sessions.archive`, `aio archive` / `aio unarchive` or the chat's
   * `/archive` (`archived: true` / `false`), or back by itself when an input it admitted (`inputId`)
   * found it archived (`archived: false`). Once per change, written by the daemon (never by a
   * harness: the lane drops one an adapter sends); asking for what it is already writes none. The
   * session index keeps `archived_at` (this event's `ts`) from it and from `input.admitted` (any
   * disposition but `observe_only`, carrying its `input`, puts it back: not a failed turn's retry), so
   * it rebuilds from the log. It moves no time of the session (`lastAt`): archiving is not activity. `by`: a principal id,
   * `host:<name>`, `module:<id>`, or the admitted input's principal (else `input`). No content.
   */
  T('session.archived', {
    archived: Type.Boolean(),
    by: Type.String(),
    inputId: Type.Optional(Type.String()),
    /**
     * Why the host put it away by itself (`by: "host:retention"`, INVARIANTS SR-1): `dead_at_start` (its harness is gone
     * and it never completed a turn) or `ended` (its harness is gone and nothing waited on it for the window); `why` says
     * it in a line. Absent on an archive someone asked for.
     */
    reason: Type.Optional(Type.Union([Type.Literal('dead_at_start'), Type.Literal('ended')])),
    why: Type.Optional(Type.String({ maxLength: 500 })),
  }),
  /**
   * The session's title set or cleared by a person (feature `session.rename`, INVARIANTS SI-2): by
   * `session.rename`, `KernelContext.sessions.rename`, `aio rename` or the chat's `/rename`. `title`
   * is the cleaned 1..200 character title, or `null` when cleared; `titleSource` is `explicit` when
   * set, or after a clear the source it fell back to (absent when none). `by`: the principal that
   * renamed (`config.changed.by`). Written by the daemon only (the lane drops one an adapter sends);
   * once per change of title or ownership (a person adopting a self-name). Moves no time (`lastAt`), does not place or
   * unarchive the session. Durable, card tier, never withheld.
   */
  T('session.titled', {
    title: Type.Union([Type.String(), Type.Null()]),
    titleSource: Type.Optional(Type.String()),
    by: Type.String(),
  }),
  /**
   * The session's role set or cleared by the owner (feature `session.role`, INVARIANTS SI-11): by
   * `session.role.set` or `aio role set` / `aio role clear`. `role` is the cleaned 1..40 character
   * label (a free word the owner chooses: "coordinator", "reviewer"; several sessions may share one,
   * none is built in), or `null` when cleared. `by`: the principal that set it. Written by the daemon
   * only (the lane drops one an adapter sends); once per change (the same role again writes none).
   * Moves no time (`lastAt`), does not place or unarchive the session. Durable, card tier, never
   * withheld, never pushed into agent context.
   */
  T('session.role', {
    role: Type.Union([Type.String(), Type.Null()]),
    by: Type.String(),
  }),
  /**
   * What a harness start ran with (feature `session.info`, INVARIANTS SI-3): written by the daemon
   * only (the lane drops one an adapter sends) when a start differs from the session's last recorded
   * one (first open, adoption, pane restart in a new tab, version/model/effort change); an idle
   * reopen with identical fields writes nothing. Moves no time (`lastAt`), does not place or
   * unarchive the session. Durable, card tier, never withheld, never pushed into agent context (SI-6).
   */
  T('session.started', {
    machine: Type.String(),
    machineId: Type.Optional(Type.String()),
    kind: Type.Optional(Type.String()),
    instance: Type.Optional(Type.String()),
    version: Type.Optional(Type.String()),
    versionFrom: Type.Optional(Type.Union([Type.Literal('reported'), Type.Literal('probe'), Type.Literal('transcript')])),
    client: Type.Optional(Type.String()),
    /** `Placement.hosting` when it started (decision 68: the physical fact; an older log may say `terminal` for a pane, and carry `adopted`). */
    hosting: Type.Union([Type.Literal('headless'), Type.Literal('pane'), Type.Literal('terminal')]),
    tab: Type.Optional(
      Type.Object({
        mux: Type.Literal('herdr'),
        server: Type.String(),
        id: Type.String(),
        pane: Type.Optional(Type.String()),
        workspaceId: Type.Optional(Type.String()),
        workspaceLabel: Type.Optional(Type.String()),
        label: Type.Optional(Type.String()),
      }),
    ),
    cwd: Type.Optional(Type.String()),
    modelName: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    modelFrom: Type.Optional(Type.Union([Type.Literal('reported'), Type.Literal('asked')])),
    effort: Type.Optional(Type.String()),
    effortFrom: Type.Optional(Type.Union([Type.Literal('reported'), Type.Literal('asked')])),
    nativeStartedAt: Type.Optional(Type.Number()),
    by: Type.Optional(Type.String()),
    agent: Type.Optional(Type.String()),
    target: Type.Optional(Type.String()),
    modelSource: Type.Optional(Type.String()),
    profile: Type.Optional(Type.String()),
    mode: Type.Optional(Type.String()),
    permissionMode: Type.Optional(Type.String()),
    flags: Type.Optional(Type.Array(Type.String())),
    envKeys: Type.Optional(Type.Array(Type.String())),
    catalog: Type.Optional(Type.Object({ model: Type.String(), rev: Type.Optional(Type.String()), profile: Type.Optional(Type.String()), profileRev: Type.Optional(Type.String()) })),
    launchMaterial: Type.Optional(Type.Object({ v: Type.Number(), rev: Type.String() })),
    restart: Type.Optional(Type.Boolean()),
  }),
  /**
   * The hook point before a session's agent in a terminal is ended, and the herdr tab closed when
   * agents-io opened it (feature `pane.close`, docs/design/session-placement §5.7; decision 68: the
   * same for a terminal a person opened, whose tab stays): written by the executor that runs it, once
   * the close passed every refusal and right before its first signal (`archive`, `close`, `clean`),
   * or when the agent exited by itself and its tab will close after the grace (`exited`). `by`: who
   * asked (a principal id); `transcript`: where the conversation is kept (names only, never a path:
   * the machine as the host names it, the executor's instance, the native id; enough for
   * `sessions.past`); `pane`: the tab's pane. It says a close began, not that it ended the agent:
   * when it then ends nothing (a restart before its signal, the process no longer ours, an agent
   * that does not end) a `notice` in the same session says so; the session's end says it closed. It
   * cannot delay or veto the close; nothing is built on it yet. Durable, card tier, no content.
   */
  T('session.closing', {
    why: Type.Union([Type.Literal('archive'), Type.Literal('close'), Type.Literal('clean'), Type.Literal('exited'), Type.Literal('idle')]),
    by: Type.Optional(Type.String()),
    transcript: Type.Object({ machine: Type.Optional(Type.String()), instance: Type.Optional(Type.String()), nativeId: Type.Optional(Type.String()) }, { additionalProperties: true }),
    pane: Type.Optional(ObservePane),
  }),
  /**
   * Launch material (docs/design/launch-material; INVARIANTS PL-12): what the owner's command or file
   * gave a launch of this session's harness, once per launch that asked it (an open, a rebuild, a
   * pane started again; never a rebound or a follow). `applied`: its `rev`, the byte count of the
   * instructions appended, the names of the answer's fields this version does not take (`ignored`);
   * `skipped`: why (`reason`, one redacted line in `message`), the session started without it (a
   * `notice` with code `launch_material` says so too). Never the text. Written by the process that
   * launched (an executor, whose proxy checks every field again; the daemon for its own sessions).
   * Durable, card tier, no content.
   */
  T('launch.material', {
    state: Type.Union([Type.Literal('applied'), Type.Literal('skipped')]),
    source: Type.Union([Type.Literal('command'), Type.Literal('file')]),
    rev: Type.Optional(Type.String({ maxLength: 128 })),
    bytes: Type.Optional(Type.Integer({ minimum: 0 })),
    ignored: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 16 })),
    reason: Type.Optional(Type.String()),
    message: Type.Optional(Type.String({ maxLength: 300 })),
  }),
  /**
   * The harness is up and took the turn's input (Claude Code: its `system/init`, at the start of each
   * CLI run; a session opened for the turn has booted by then). With the turn's id when one runs.
   * Hosts time a turn's start by it; the native event stays for operators (HC-6).
   */
  T('session.ready', {
    nativeId: Type.Optional(Type.String()), model: Type.Optional(Type.String()), version: Type.Optional(Type.String()),
    /** One verified name from the bound pane's own harness, never a screen or a transcript body. */
    nativeTitle: Type.Optional(Type.Object({
      labelId: Type.String({ minLength: 1, maxLength: 64 }),
      title: Type.String({ minLength: 1, maxLength: 80 }),
    })),
  }),
  /**
   * The turn's model was switched within the turn: by the harness itself (Claude Code's
   * `model_fallback`, a refusal fallback) or by agents-io's own deadlines (`first_byte_timeout`,
   * `idle_timeout`). `trigger` is the harness's reason (HC-6).
   */
  T('model.fallback', {
    from: Type.String(),
    to: Type.String(),
    trigger: Type.String(),
    scope: Type.Optional(Type.String()),
    timeoutMs: Type.Optional(Type.Number()),
  }),
  /** The permission mode the turn runs in (HC-5): at its start, and each tightening within it (HC-6). */
  T('permission.mode', { mode: Type.String(), previous: Type.String(), model: Type.String(), trigger: Type.String() }),
  /**
   * The harness compacted its context window here (feature `session.compacted`, INVARIANTS HC-10):
   * one durable, typed boundary in the session's log at the point where compaction happened, with
   * the same shape across every harness agents-io follows or hosts (Claude Code, Codex, agy, ACP;
   * headless and observed). Running and failed compactions are states (`status`) of the same
   * boundary (paired by `compactionId`). Where the harness wrote a summary, `summary` carries the
   * bounded text (≤ 24,000 chars, ending with `…` when truncated) alongside `summaryTruncated` and
   * `summaryChars` for click-to-unfold display. Events before it remain in the log and are served
   * unchanged by replay and `session.history`.
   */
  T('session.compacted', {
    /** What was compacted. */
    scope: Type.Literal('context'),
    /** Lifecycle state of this compaction boundary: running, completed, or failed. */
    status: Type.Union([Type.Literal('running'), Type.Literal('completed'), Type.Literal('failed')]),
    /** Deterministic id for pairing running → completed/failed states and deduplicating rewrites. */
    compactionId: Type.Optional(Type.String({ maxLength: 128 })),
    /** How compaction was triggered, when the harness reports it. */
    trigger: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('manual')])),
    /** Context tokens before compaction, when reported. */
    preTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Context tokens after compaction, when reported. */
    postTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Bounded compaction summary text (≤ 24,000 chars, ending with `…` when truncated), for click-to-unfold display. */
    summary: Type.Optional(Type.String({ maxLength: 24_000 })),
    /** True when `summary` was truncated (by agents-io's cap or by the harness's transcript exporter). */
    summaryTruncated: Type.Optional(Type.Boolean()),
    /** Size in characters of the compaction summary before truncation (or as reported by the harness). */
    summaryChars: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Compaction duration in milliseconds, when reported. */
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Number of prior turns/messages summarized, when reported. */
    compactedTurns: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Error summary when `status === 'failed'`. */
    error: Type.Optional(Type.String({ maxLength: 300 })),
  }),
  /**
   * Audit record when agents-io types into an observed/adopted terminal pane (INVARIANTS OV-4, RF-17):
   * records why it typed (`listen.line` or `input`), character count, pane identity, and item ids —
   * never raw typed content.
   */
  T('observe.typed', {
    reason: Type.Union([Type.Literal('listen.line'), Type.Literal('input')]),
    chars: Type.Integer({ minimum: 0 }),
    pane: Type.Optional(ObservePane),
    itemIds: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 50 })),
  }),
  /**
   * Folded state for late joiners; sent before live events when the requested
   * fromSeq is no longer retained, or is ahead of the log's head. `seq` on this
   * event is the last folded seq.
   */
  T('session.snapshot', { snapshot: Type.Unknown() }),
  /** One-line status for low-bandwidth ends (speaker, watch, meeting screen). */
  T('headline', { text: Type.String() }),
  T('request.opened', {
    requestId: Type.String(),
    kind: Type.Union([
      Type.Literal('tool_approval'),
      Type.Literal('file_change'),
      Type.Literal('permissions'),
      Type.Literal('question'),
      Type.Literal('elicitation'),
    ]),
    title: Type.String(),
    risk: Type.Object({
      writes: Type.Optional(Type.Boolean()),
      network: Type.Optional(Type.Boolean()),
      elevated: Type.Optional(Type.Boolean()),
    }),
    detailRef: Type.Optional(Type.String()),
    /**
     * What is approved, as text: the command line, a file's path with the head of what is written or a
     * small `-old` / `+new` diff, a plan as written… Multi-line; at most a few KiB per input field, a
     * plan up to 32 KiB (Claude Code). Withheld like `title` (docs/HOSTS.md).
     */
    inputPreview: Type.Optional(Type.String()),
    /**
     * Options the menu offers that cannot be pressed from a client, shown so the person knows to
     * choose them in the terminal (a terminal agent's menu, observe-only §6): `why` is a code a
     * display words: `kept_beyond_session` (a "don't ask again" the harness keeps beyond its session),
     * `free_text` (it opens the harness's own text field), `permission_mode` (it changes the
     * permission mode). When present, `inputPreview` does not list them again.
     */
    heldOptions: Type.Optional(Type.Array(Type.Object({ label: Type.String(), why: Type.Union([Type.Literal('kept_beyond_session'), Type.Literal('free_text'), Type.Literal('permission_mode')]) }))),
    questions: Type.Optional(Type.Array(RequestQuestion)),
    /** Harness-native "always allow" / amendment suggestions, passed back via Decision. */
    suggestions: Type.Optional(Type.Unknown()),
    allowedDecisions: Type.Array(Type.String()),
    allowAlways: Type.Boolean(),
    defaultDeny: Type.Boolean(),
    expiresAt: Type.Optional(Type.Number()),
    /** Optional asker-requested delay (ms, >= 1000) before assuming declared defaults on eligible `question` requests (clamped by policy). */
    defaultAfterMs: Type.Optional(Type.Integer({ minimum: 1000 })),
    /** When true, explicit human approval is required even under permissive profiles (`#CP-1`). */
    requireHuman: Type.Optional(Type.Boolean()),
    /** Authoritative fail-closed risk classification (`RQ-6`, `classifyRequestRisk`); filled by the session layer. */
    riskLevel: Type.Optional(RequestRiskLevel),
    /** Filled by the session layer from Policy.resolve; harness adapters leave it out. */
    resolver: Type.Optional(Resolver),
  }),
  T('request.resolved', {
    requestId: Type.String(),
    decision: Type.Union([Decision, Type.Null()]),
    by: ResolvedBy,
    /** Structured reason when withdrawn or cancelled (e.g. `host_restarted`, `harness_closed`, `executor_restarted`, `executor_revoked`, `lane_closed`). */
    reason: Type.Optional(Type.String()),
  }),
  T('usage', { usage: Type.Unknown(), context: Type.Optional(ContextUsage) }),
  T('notice', {
    queueSteer: Type.Optional(Type.Object({ inputId: Type.String(), pending: Type.Boolean() })),
    /** Queue state from the lane, never from an adapter. An editing token stays in the writer's reply. */
    queueChange: Type.Optional(Type.Object({
      order: Type.Array(Type.String()), paused: Type.Array(Type.String()),
      editing: Type.Array(Type.Object({ inputId: Type.String(), until: Type.Number() })),
    })),
    code: Type.Union([
      Type.Literal('compacting'),
      Type.Literal('api_retry'),
      Type.Literal('rate_limited'),
      Type.Literal('runtime_restart'),
      Type.Literal('auto_review'),
      Type.Literal('continuity'),
      /** An agent-originated input was stopped from starting a turn (hop or same-pair limit); recorded as context. */
      Type.Literal('loop_guard'),
      /** A turn carrying a live's delegation began under a wider profile than its speaker gets; interrupted (decision 11 amendment). */
      Type.Literal('live_profile'),
      /** A task run's `run.start.timeoutMs` elapsed; the run is interrupted and ends `timeout`. */
      Type.Literal('run_timeout'),
      /** The daemon is stopping while a task run goes; the run is interrupted and ends `interrupted` with `daemon_stopping`. */
      Type.Literal('run_stopping'),
      /**
       * The session ended for good, written by the host: an observed terminal agent's session (it exited,
       * or was forgotten; observe-only §2.5), or a task run's end, written before any cleanup. Its waits
       * hear `finished` (feature `waits`).
       */
      Type.Literal('session_ended'),
      /**
       * The harness's machine is not connected: the queue waits for it (docs/design/host-executor §9.3),
       * written by the session layer once per away period; never an executor's own (the proxy rewrites it).
       */
      Type.Literal('executor_away'),
      /** A model resolver's `warn` lines, once at the open that resolved the session's model name (docs/design/session-placement §2.3). */
      Type.Literal('model_warn'),
      /** Launch material was skipped at a launch (docs/design/launch-material): why, never its text; the agent started without it. */
      Type.Literal('launch_material'),
      /** An unanswered request expired and the turn was parked rather than denied (`RQ-7`). */
      Type.Literal('request_expired_parked'),
      /** An eligible non-high-risk question with declared defaults settled automatically (`RQ-7`). */
      Type.Literal('request_default_assumed'),
      /** An appointed-agent delegation was refused or escalated to a person (`RQ-8`). */
      Type.Literal('request_appointed_escalated'),
      /** An owner overturned or recorded a post-hoc correction for an appointed-agent decision (`RQ-8`). */
      Type.Literal('request_overturned'),
      /** The harness's side stopped something the agent did (feature `notice.blocked`): `blocked` says what and why. */
      Type.Literal('blocked'),
      Type.Literal('other'),
    ]),
    message: Type.String(),
    /** IN-11 (`other`): the running terminal turn took the input or the terminal queued it. Delivery only. */
    terminalHandoff: Type.Optional(Type.Union([Type.Literal('taken'), Type.Literal('queued')])),
    /** With `code: "blocked"`: the block (`NoticeBlocked`). */
    blocked: Type.Optional(NoticeBlocked),
    /**
     * The sender to tell as well (`executor_away`: the first input queued in the away period): a
     * renderer that owns the route sends `message` there once, as it does for `input.rejected`.
     */
    replyRoute: Type.Optional(ReplyRoute),
  }),
  T('delivery.settled', {
    operationId: Type.String(),
    route: ReplyRoute,
    result: OutboundStatus,
    replyCheck: Type.Optional(ReplyCheck),
    providerMessageId: Type.Optional(Type.String()),
    /** While an `outbound.content` / `outbound.scoped` host is declared: what was sent (`OutboundKind`), its turn, the card's request. */
    kind: Type.Optional(Type.String()),
    turnId: Type.Optional(Type.String()),
    requestId: Type.Optional(Type.String()),
    /** `held` (and a denied check): why, as given to the agent. */
    reason: Type.Optional(Type.String()),
    /**
     * `rejected` because the exit check answered `deny` (U20; only with `kind`): never sent. Like `held`,
     * a checked turn's text it carried stays withheld from external readers, and the agent is told.
     */
    denied: Type.Optional(Type.Boolean()),
  }),
  T('render.anchor', {
    route: ReplyRoute,
    turnId: Type.String(),
    providerMessageId: Type.String(),
    leaseUntil: Type.Optional(Type.Number()),
  }),
  /**
   * The current topic of a flat conversation changed (decision 6). Appended to
   * the session being left (when there is one) and to the one now current.
   */
  T('topic.changed', {
    /** Route key of the conversation. */
    conversation: Type.String(),
    /** Topic id that was current; absent for the conversation's first topic. */
    from: Type.Optional(Type.String()),
    /** Topic id that is current now. */
    to: Type.String(),
    title: Type.Optional(Type.String()),
    reason: TopicChangeReason,
    /**
     * U20: the agent's `session_rotate` was asked of the `outbound.scoped` host (its title, with the
     * summary of the topic left): `allowed` kept both, `held` kept neither. Absent when nothing was asked.
     */
    check: Type.Optional(Type.Union([Type.Literal('allowed'), Type.Literal('held')])),
  }),
  /** A realtime voice session opened on this session (decision 11). Recorded by the session layer. */
  T('live.started', {
    liveId: Type.String(),
    title: Type.String(),
    /** Where the live happens (the channel's media peer). */
    route: ReplyRoute,
    /** Route of the turn that opened it; delegated turns may send text there. */
    controlRoute: Type.Union([ReplyRoute, Type.Null()]),
    /** Principal id of whoever started it (the owner of the turn that called `live_join`): approvals of delegated turns are asked of them. */
    startedBy: Type.Optional(Type.String()),
  }),
  /** One finished utterance of the live: `user` = the far side (everyone else, mixed), `assistant` = the voice. */
  T('live.transcript', { liveId: Type.String(), role: Type.Union([Type.Literal('user'), Type.Literal('assistant')]), text: Type.String() }),
  /**
   * The voice side delegated to the harness's agent. The harness emits it before the
   * turn it starts (`turn.started{initiator:'harness', inputIds:[inputId]}`); the session
   * layer turns it into an input record.
   */
  T('live.handoff', { liveId: Type.String(), inputId: Type.String(), text: Type.String() }),
  T('live.ended', { liveId: Type.String(), reason: Type.String() }),
  T('native', { name: Type.String() }),
]);
export type Body = Static<typeof Body>;
export type BodyType = Body['t'];
export type BodyOf<K extends BodyType> = Extract<Body, { t: K }>;

export const Audience = Type.Union([
  Type.Literal('answer'),
  Type.Literal('commentary'),
  Type.Literal('status'),
  Type.Literal('approval'),
  Type.Literal('internal'),
]);
export type Audience = Static<typeof Audience>;

/** What a harness adapter emits. The session layer adds `seq` and `sessionKey`. */
export const HarnessEvent = Type.Object({
  /** A re-offered request may only confirm an identical hydrated entry. Never open or answer it. */
  confirmOnly: Type.Optional(Type.Literal(true)),
  ts: Type.Number(),
  turnId: Type.Optional(Type.String()),
  itemId: Type.Optional(Type.String()),
  parentItemId: Type.Optional(Type.String()),
  level: Level,
  audience: Audience,
  durability: Type.Union([Type.Literal('durable'), Type.Literal('ephemeral')]),
  body: Body,
  /** Raw harness event, only forwarded to `full` tier. */
  native: Type.Optional(Type.Unknown()),
  /**
   * Where the event came from, as an opaque cursor its adapter can find again after a restart
   * (an executor's `<jid>:<bid>:<x>`, docs/design/host-executor §6.3). Set by the adapter, never by
   * what it relays; written into the event's own log row, so the cursor commits with the event.
   */
  src: Type.Optional(Type.String()),
});
export type HarnessEvent = Static<typeof HarnessEvent>;

/** The single output stream of a session. */
export const SessionEvent = Type.Composite([
  Type.Object({
    v: V,
    sessionKey: Type.String(),
    /**
     * Assigned by the session log: per-session, monotonic, gapless over durable events.
     * Ephemeral events carry the seq of the last durable event before them (not unique).
     */
    seq: Type.Number(),
    harness: Type.String(),
    /** Harness binding generation; late events from an older generation are dropped. */
    generation: Type.Number(),
    visibility: Type.Union([Type.Literal('participants'), Type.Literal('operators'), Type.Literal('internal')]),
  }),
  HarnessEvent,
]);
export type SessionEvent = Static<typeof SessionEvent>;

const nonNegInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && Number.isSafeInteger(Math.floor(v)) ? Math.floor(v) : undefined;

/** Maximum characters carried in `session.compacted.summary` (same 24 KiB bound as full user prompts). */
export const COMPACTION_SUMMARY_MAX = 24_000;

/** Bound a compaction summary text to `COMPACTION_SUMMARY_MAX`, recording its full size and truncation mark. */
export function clipCompactionSummary(
  raw: string | undefined,
  alreadyTruncated = false,
): { summary: string; summaryChars: number; summaryTruncated?: true } | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const summaryChars = trimmed.length;
  if (summaryChars > COMPACTION_SUMMARY_MAX) {
    return { summary: `${trimmed.slice(0, COMPACTION_SUMMARY_MAX - 1)}…`, summaryChars, summaryTruncated: true };
  }
  return { summary: trimmed, summaryChars, ...(alreadyTruncated ? { summaryTruncated: true } : {}) };
}

/**
 * Validate and rebuild a `session.compacted` body from untrusted input (an executor proxy or a
 * harness adapter, INVARIANTS HC-10). Strips unknown fields and enforces bounded metadata and
 * bounded summary text; returns undefined if `t`, `scope`, or `status` is invalid.
 */
export function checkCompactedBody(raw: unknown): BodyOf<'session.compacted'> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const b = raw as Record<string, unknown>;
  if (b.t !== 'session.compacted') return undefined;
  if (b.scope !== 'context') return undefined;
  const status = b.status === 'running' || b.status === 'completed' || b.status === 'failed' ? b.status : undefined;
  if (status === undefined) return undefined;
  const out: BodyOf<'session.compacted'> = { t: 'session.compacted', scope: 'context', status };
  if (typeof b.compactionId === 'string' && b.compactionId.length > 0 && b.compactionId.length <= 128 && !/[\x00-\x1f\x7f]/.test(b.compactionId)) {
    out.compactionId = b.compactionId;
  }
  if (b.trigger === 'auto' || b.trigger === 'manual') out.trigger = b.trigger;
  const preTokens = nonNegInt(b.preTokens);
  if (preTokens !== undefined) out.preTokens = preTokens;
  const postTokens = nonNegInt(b.postTokens);
  if (postTokens !== undefined) out.postTokens = postTokens;
  if (typeof b.summary === 'string' && b.summary.trim().length > 0) {
    const clipped = clipCompactionSummary(b.summary, b.summaryTruncated === true);
    if (clipped) {
      out.summary = clipped.summary;
      if (clipped.summaryTruncated) out.summaryTruncated = true;
      const reportedChars = nonNegInt(b.summaryChars);
      out.summaryChars = reportedChars !== undefined && reportedChars >= clipped.summaryChars ? reportedChars : clipped.summaryChars;
    }
  } else {
    if (b.summaryTruncated === true) out.summaryTruncated = true;
    const summaryChars = nonNegInt(b.summaryChars);
    if (summaryChars !== undefined) out.summaryChars = summaryChars;
  }
  const durationMs = nonNegInt(b.durationMs);
  if (durationMs !== undefined) out.durationMs = durationMs;
  const compactedTurns = nonNegInt(b.compactedTurns);
  if (compactedTurns !== undefined) out.compactedTurns = compactedTurns;
  if (typeof b.error === 'string' && b.error.trim().length > 0) {
    const err = b.error.replace(/\s+/g, ' ').trim();
    out.error = err.length > 300 ? `${err.slice(0, 299)}…` : err;
  }
  return out;
}
