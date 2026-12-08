import type { TSchema } from '@sinclair/typebox';

/** The `x-credential` mark (`ChannelModule.entry`). */
const marked = (s: TSchema | undefined) => (s as { 'x-credential'?: unknown } | undefined)?.['x-credential'] === true;

/** Keys whose string values are secrets, in the free-form parts of the config (`SE-1`). */
export const SECRET_KEY = /(secret|password|passwd|passphrase|token|api[-_]?key|credential|private[-_]?key|authorization|cookie|bearer)|^pass$/i;

/** Keys that name a variable holding a secret (codex `bearer_token_env_var`, `env_key`): not secrets themselves. */
export const NAMES_A_VARIABLE = /(env_var|env_key|_var|Var|Env)$/;

/** Whether `k` is a secret-looking key name in free-form config (`SE-1`). */
export const isSecretKey = (k: string): boolean => SECRET_KEY.test(k) && !NAMES_A_VARIABLE.test(k);

/**
 * Whether the schema marks the value at `path` under `s` as a credential: a schema marked
 * `x-credential` at the path or above it (a map or array of secrets). Follows object properties,
 * maps (`Type.Record`), array items and every member of a union; a part it cannot follow
 * (`Type.Unknown`, free-form) marks nothing.
 */
export function credentialMark(s: TSchema | undefined, path: readonly string[]): boolean {
  if (!s) return false;
  if (marked(s)) return true;
  const [seg, ...rest] = path;
  if (seg === undefined) return false;
  const x = s as { anyOf?: TSchema[]; properties?: Record<string, TSchema>; patternProperties?: Record<string, TSchema>; additionalProperties?: unknown; items?: unknown };
  if (Array.isArray(x.anyOf)) return x.anyOf.some((m) => credentialMark(m, path));
  if (x.properties && Object.hasOwn(x.properties, seg)) return credentialMark(x.properties[seg], rest);
  if (x.patternProperties) {
    for (const [re, v] of Object.entries(x.patternProperties)) if (new RegExp(re).test(seg)) return credentialMark(v, rest);
  }
  if (x.additionalProperties && typeof x.additionalProperties === 'object') return credentialMark(x.additionalProperties as TSchema, rest);
  if (x.items && typeof x.items === 'object' && !Array.isArray(x.items) && /^\d+$/.test(seg)) return credentialMark(x.items as TSchema, rest);
  return false;
}
