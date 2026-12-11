import { maintenanceText, parseUntil, type MachineMaintenance } from '@agents-io/protocol';

export { maintenanceText, parseUntil };

/*
 * A machine's maintenance (`machine.state.set`, `aio machine down|up`): kept as a daemon flag per machine
 * (`machine.maintenance:<name>`, JSON `MachineMaintenance`) so it survives a restart. Pure helpers only: the
 * gateway sets and clears it, lists it with the machines and routes its `machine` event through the IO rules.
 */

/** The flag name prefix a machine's maintenance is kept under (`DaemonRecords.flag`). */
export const MAINTENANCE_FLAG = 'machine.maintenance:';

/** The longest `why` kept. */
export const MAINTENANCE_WHY_MAX = 500;

/** A kept maintenance, or undefined for none or anything unreadable. */
export function parseMaintenance(raw: string | undefined): MachineMaintenance | undefined {
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (!v || typeof v !== 'object' || typeof v.why !== 'string' || !v.why || typeof v.by !== 'string' || !v.by || typeof v.at !== 'number') return undefined;
    return { why: v.why, by: v.by, at: v.at, ...(typeof v.until === 'number' && Number.isFinite(v.until) ? { until: v.until } : {}) };
  } catch {
    return undefined;
  }
}

/** A `why` as kept: one line, at most `MAINTENANCE_WHY_MAX` characters; undefined when nothing is left. */
export function cleanWhy(why: string | undefined): string | undefined {
  if (why === undefined) return undefined;
  // eslint-disable-next-line no-control-regex
  const s = why.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  return [...s].length > MAINTENANCE_WHY_MAX ? [...s].slice(0, MAINTENANCE_WHY_MAX - 1).join('') + '…' : s;
}

/** `<machine> is back from maintenance (set by <by>)`. */
export function readyText(machine: string, by: string, was: MachineMaintenance | undefined): string {
  return `${machine} is back from maintenance${was ? ` (${was.why})` : ''} (set by ${by})`;
}
