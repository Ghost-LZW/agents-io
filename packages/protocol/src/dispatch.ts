import { Type, type Static } from '@sinclair/typebox';
import { DISPATCH_LIMIT_MAX } from './constants.js';

/*
 * Durable dispatch records (feature `dispatches`, docs/HOSTS.md §4.37, INVARIANTS EX-9):
 * who dispatched whom, who waits on it, and how it ended. Queryable forward (`by`), reverse (`of`),
 * and by orphan state (`orphaned`: active dispatches waited on by nobody).
 */

export const DispatchKind = Type.Union([
  Type.Literal('run'),
  Type.Literal('session'),
  Type.Literal('request'),
  Type.Literal('subagent'),
]);
export type DispatchKind = Static<typeof DispatchKind>;

export const DispatchState = Type.Union([
  Type.Literal('active'),
  Type.Literal('completed'),
  Type.Literal('failed'),
  Type.Literal('cancelled'),
  Type.Literal('timeout'),
  Type.Literal('orphaned'),
]);
export type DispatchState = Static<typeof DispatchState>;

export const DispatchWaiter = Type.Union([
  Type.Object({ session: Type.String() }),
  Type.Object({ person: Type.String(), route: Type.Optional(Type.String()) }),
]);
export type DispatchWaiter = Static<typeof DispatchWaiter>;

export const DispatchOutcome = Type.Object({
  status: Type.String(),
  exitCode: Type.Optional(Type.Integer()),
  error: Type.Optional(Type.String()),
});
export type DispatchOutcome = Static<typeof DispatchOutcome>;

export const DispatchRecord = Type.Object({
  id: Type.String(),
  kind: DispatchKind,
  /** Parent session/native id for harness-spawned subagents (equals `by.sessionKey` when set). */
  parent: Type.Optional(Type.String()),
  by: Type.Object({
    sessionKey: Type.Optional(Type.String()),
    principal: Type.Optional(Type.String()),
  }),
  target: Type.Object({
    sessionKey: Type.String(),
    runId: Type.Optional(Type.String()),
    label: Type.Optional(Type.String()),
  }),
  waitId: Type.Optional(Type.String()),
  waiter: Type.Union([DispatchWaiter, Type.Null()]),
  state: DispatchState,
  orphaned: Type.Boolean(),
  outcome: Type.Optional(DispatchOutcome),
  createdAt: Type.Number(),
  endedAt: Type.Optional(Type.Number()),
});
export type DispatchRecord = Static<typeof DispatchRecord>;

export { DISPATCH_LIMIT_DEFAULT, DISPATCH_LIMIT_MAX } from './constants.js';

export const DispatchedQueryFields = {
  by: Type.Optional(Type.String()),
  of: Type.Optional(Type.String()),
  orphaned: Type.Optional(Type.Boolean()),
  active: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: DISPATCH_LIMIT_MAX })),
};

export const DispatchedQuery = Type.Object(DispatchedQueryFields);
export type DispatchedQuery = Static<typeof DispatchedQuery>;

export const DispatchedAnswer = Type.Object({
  dispatches: Type.Array(DispatchRecord),
});
export type DispatchedAnswer = Static<typeof DispatchedAnswer>;
