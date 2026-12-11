import type { TSchema, Static } from '@sinclair/typebox';
import { TypeCompiler, type TypeCheck } from '@sinclair/typebox/compiler';

const cache = new WeakMap<TSchema, TypeCheck<TSchema>>();

function compiled<S extends TSchema>(schema: S): TypeCheck<S> {
  let c = cache.get(schema);
  if (!c) {
    c = TypeCompiler.Compile(schema);
    cache.set(schema, c);
  }
  return c as TypeCheck<S>;
}

export function check<S extends TSchema>(schema: S, value: unknown): value is Static<S> {
  return compiled(schema).Check(value);
}

/**
 * The member of a union of frames (`{ type: <literal>, … }`) that `value.type` names, so a frame that fails the union
 * is reported by the field of its own member (`/target: …`), not as `/: Expected union value`; undefined when
 * `schema` is no such union or `value` names no member or several (variants of one type).
 */
function memberOf(schema: TSchema, value: unknown): TSchema | undefined {
  const members = (schema as { anyOf?: TSchema[] }).anyOf;
  const type = value !== null && typeof value === 'object' ? (value as { type?: unknown }).type : undefined;
  if (!Array.isArray(members) || typeof type !== 'string') return undefined;
  const named = members.filter((m) => (m as { properties?: { type?: { const?: unknown } } }).properties?.type?.const === type);
  return named.length === 1 ? named[0] : undefined;
}

/** Human-readable validation errors, each naming its field (`/line: …`); empty when valid. A frame of a union is checked against the member its `type` names. */
export function errors(schema: TSchema, value: unknown): string[] {
  if (compiled(schema).Check(value)) return [];
  const found = [...compiled(memberOf(schema, value) ?? schema).Errors(value)];
  return found.map((e) => `${e.path || '/'}: ${e.message}`);
}

export function assertValid<S extends TSchema>(schema: S, value: unknown, what = 'value'): asserts value is Static<S> {
  const errs = errors(schema, value);
  if (errs.length) throw new TypeError(`invalid ${what}: ${errs.slice(0, 5).join('; ')}`);
}
