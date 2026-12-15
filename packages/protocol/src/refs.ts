import { Type, type Static } from '@sinclair/typebox';
import { READ_PAGE_LIMIT_MAX } from './constants.js';

/*
 * References between sessions (docs/design/session-references; docs/HOSTS.md §4.28; INVARIANTS RF).
 * What a reader names (`RefTarget`), why a read is refused (`RefReason`), and what a read answers
 * (`SessionReadAnswer`). A brief is a bounded, deterministic, model-free reduction of a session's
 * turns (§3): its prompts, labelled by speaker class, and its final answers; never a tool call,
 * a tool result or reasoning.
 */

/**
 * What a reference or a read names: a hosted session (`session`, its key), a harness's own session
 * on a machine (`machine` agents-io's machine name, `kind` the harness kind, `nativeId` its id), the
 * agent bound to a multiplexer pane on a machine (`pane`), or an observed entry (`observed`, its
 * `d_…` ref). A hosted session needs no machine: the host knows where it runs.
 */
export const RefTarget = Type.Union([
  Type.Object({ session: Type.String({ maxLength: 512 }) }),
  Type.Object({ machine: Type.String({ minLength: 1, maxLength: 128 }), kind: Type.String({ minLength: 1, maxLength: 64 }), nativeId: Type.String({ minLength: 1, maxLength: 256 }) }),
  Type.Object({ machine: Type.String({ minLength: 1, maxLength: 128 }), pane: Type.Object({ server: Type.Optional(Type.String({ maxLength: 256 })), id: Type.String({ minLength: 1, maxLength: 256 }) }) }),
  Type.Object({ machine: Type.String({ minLength: 1, maxLength: 128 }), observed: Type.String({ minLength: 1, maxLength: 128 }) }),
]);
export type RefTarget = Static<typeof RefTarget>;

/**
 * One enum for every refusal of the design (§2.2). A read answers its reason as the result's error
 * `code` (`detail.reason` the same): `not_allowed` (the reader may not read it, or it does not
 * exist: the two are not told apart), `not_found` (only for a reader who may read every session),
 * `not_yet` (its machine's executor cannot read it yet), `away`, `failed`, and the rest as the design lists.
 */
export const RefReason = Type.Union([
  Type.Literal('away'),
  Type.Literal('not_yet'),
  Type.Literal('failed'),
  Type.Literal('budget'),
  Type.Literal('not_allowed'),
  Type.Literal('shared_session'),
  Type.Literal('other_io'),
  Type.Literal('no_executor'),
  Type.Literal('self'),
  Type.Literal('not_found'),
  Type.Literal('pane_input'),
  Type.Literal('not_hosted'),
  Type.Literal('not_running'),
  Type.Literal('wait_cycle'),
  Type.Literal('unsupported'),
  Type.Literal('ask_depth'),
  Type.Literal('ask_cap'),
  Type.Literal('ask_timeout'),
  Type.Literal('loop_guard'),
]);
export type RefReason = Static<typeof RefReason>;

/** A handle: `rf_` and 10 base32 characters (Crockford's alphabet, lower case). */
export const REF_HANDLE = /^rf_[0-9a-hjkmnp-tv-z]{10}$/;

export { READ_PAGE_LIMIT_MAX, READ_PAGE_LIMIT_DEFAULT } from './constants.js';

/**
 * What `session.read` asks: a handle (`ref`) or a `target`, and which part: the brief (default), literal
 * search (`search`, optionally `before` and `limit`), a page of whole turns (`before`: turns `before - limit … before - 1`;
 * `limit` 1-20, default 10; `before` absent with `limit`: the newest), or one turn in full (`turn`).
 */
export const SessionReadFields = {
  ref: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  target: Type.Optional(RefTarget),
  /** Literal, case-sensitive search. before is exclusive and limit counts matching turns. */
  search: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  before: Type.Optional(Type.Integer({ minimum: 1 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: READ_PAGE_LIMIT_MAX })),
  turn: Type.Optional(Type.Integer({ minimum: 1 })),
};
export const SessionReadQuery = Type.Object(SessionReadFields);
export type SessionReadQuery = Static<typeof SessionReadQuery>;

/**
 * `session.read`'s answer: the reader's handle (`ref`), the text (a brief, page, search or turn: a
 * header line, every body line quoted with `| `, an end line), which turns it holds (`first`..`last`
 * of `total` ended turns; `asOf` the time the last ended turn ended, or started when its source does
 * not say when it ended; `first`/`last` absent when it
 * shows none), `more` when older turns are not in it, the `target` as resolved (a native id a hosted
 * session is bound to resolves to that session), and the `source` it was built from (`log`: the host's
 * session log; `transcript`: the harness's own transcript on its machine).
 */
export const SessionReadAnswer = Type.Object(
  {
    ref: Type.String(),
    text: Type.String(),
    mode: Type.Union([Type.Literal('brief'), Type.Literal('page'), Type.Literal('turn'), Type.Literal('search')]),
    /** In search mode turns.first..last is the scanned range, including misses. */
    hits: Type.Optional(Type.Array(Type.Object({
      turn: Type.Integer({ minimum: 1 }),
      field: Type.Union([Type.Literal('prompt'), Type.Literal('answer')]),
      quote: Type.String({ maxLength: 226 }),
      /** Time of the answer in the matched turn, in epoch ms. Absent without an answer timestamp. */
      answerAt: Type.Optional(Type.Integer({ minimum: 1 })),
    }), { maxItems: READ_PAGE_LIMIT_MAX })),
    next: Type.Optional(Type.Integer({ minimum: 1 })),
    partial: Type.Optional(Type.Literal(true)),
    turns: Type.Object({ total: Type.Number(), first: Type.Optional(Type.Number()), last: Type.Optional(Type.Number()), asOf: Type.Optional(Type.Number()) }, { additionalProperties: true }),
    more: Type.Optional(Type.Boolean()),
    target: RefTarget,
    source: Type.Union([Type.Literal('log'), Type.Literal('transcript'), Type.Literal('kept')]),
    /** A session still in a turn: that turn is not in the text (it has not ended). */
    working: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: true },
);
export type SessionReadAnswer = Static<typeof SessionReadAnswer>;
