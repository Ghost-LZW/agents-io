/*
 * The plain parts of a machine's maintenance (`machine.state.set`, `aio machine down|up`): what a notice, a refusal
 * and the CLIs say of it, and the `--until` the CLIs take. No schema here (`@agents-io/protocol/lite`).
 */

/** A maintenance as these read it (`MachineMaintenance`). */
export type MaintenanceFacts = { why: string; until?: number; by: string };

/** `<machine> is in maintenance: <why>; expected back <ISO> (set by <by>)`: what a notice and a refusal say. */
export function maintenanceText(machine: string, m: MaintenanceFacts): string {
  const until = m.until !== undefined ? `; expected back ${new Date(m.until).toISOString()}` : '';
  return `${machine} is in maintenance: ${m.why}${until} (set by ${m.by})`;
}

/**
 * `--until` as `aio machine down` takes it: a duration from now (`90s`, `30m`, `2h`, `1d`), an ISO time, or epoch
 * ms. Undefined for anything else.
 */
export function parseUntil(raw: string, now: number): number | undefined {
  const s = raw.trim();
  const d = /^([0-9]+)(s|m|h|d)$/.exec(s);
  if (d) return now + Number(d[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[d[2] as 's' | 'm' | 'h' | 'd'];
  if (/^[0-9]{12,}$/.test(s)) return Number(s);
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(s)) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}
