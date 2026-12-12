/**
 * A session key is never empty or blank. Looks at a raw frame before it is parsed and names the field that
 * holds a blank one (`sessionKey`, `command.sessionKey`, `target`, `target.session`), or undefined.
 * `session.archive` / `session.close` with `keyEmpty: true` may name the key "" (the way to put away a
 * session that was created with an empty key before this rule).
 */
export function blankSessionKeyField(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const f = raw as Record<string, unknown>;
  const blank = (v: unknown): boolean => typeof v === 'string' && v.trim() === '';
  const type = f.type;
  const escape = (type === 'session.archive' || type === 'session.close') && f.keyEmpty === true;
  if (blank(f.sessionKey) && !(escape && f.sessionKey === '')) return 'sessionKey';
  if (typeof type === 'string' && type.startsWith('session.') && blank(f.target)) return 'target';
  const t = f.target;
  if (t && typeof t === 'object' && blank((t as { session?: unknown }).session)) return 'target.session';
  if (t && typeof t === 'object' && blank((t as { sessionKey?: unknown }).sessionKey)) return 'target.sessionKey';
  const c = f.command;
  if (c && typeof c === 'object' && blank((c as { sessionKey?: unknown }).sessionKey)) return 'command.sessionKey';
  const ch = f.child;
  if (ch && typeof ch === 'object' && blank((ch as { sessionKey?: unknown }).sessionKey)) return 'child.sessionKey';
  return undefined;
}
