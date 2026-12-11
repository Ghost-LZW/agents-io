import type { Instance, PaneSettings } from './config.js';
import type { ObservedKind } from './observe/bind.js';
import { PANE_DRIVERS, type PaneDriver } from './pane/drivers.js';

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/** Where the harnesses keep their transcripts: the config's dirs (absent: each harness's defaults). */
export type TranscriptDirs = Pick<PaneSettings, 'claudeConfigDirs' | 'codexHomes' | 'agyHomes'>;

/** A conversation's transcript on this machine and the format it is written in. */
export interface TranscriptHit {
  path: string;
  kind: ObservedKind;
}

/**
 * A conversation's transcript on this machine by its native id and harness kind (a driver's
 * `kind` or the `transcriptKind` it writes), or undefined (an unknown kind, no such transcript).
 * Subagent transcripts are never returned.
 */
export type TranscriptLocator = (nativeId: string, kind: string, cwd?: string) => TranscriptHit | undefined;

/**
 * One locator for every harness that writes a transcript here, keyed by data each driver declares
 * (its `kind` and its `transcriptKind`) and searching the dirs `driver.dataDirs` names for these
 * settings, plus each instance's own (its config dir in its launch or env). Dirs are resolved on
 * each lookup, so a config dir made after start is found.
 */
export function transcriptLocator(
  dirs: TranscriptDirs,
  env: Readonly<Record<string, string | undefined>> = process.env,
  instances: () => Iterable<Instance> = () => [],
): TranscriptLocator {
  // Built on first use: `pane/drivers` and `observe/discover` import each other through here.
  let table: Map<string, PaneDriver> | undefined;
  return (nativeId, kind, cwd) => {
    if (!SESSION_ID.test(nativeId)) return undefined;
    table ??= driverTable();
    const driver = table.get(kind);
    if (!driver) return undefined;
    const own = [...instances()].filter((i) => i.kind === driver.kind).flatMap((i) => driver.dataDirs(i, env, dirs));
    const path = driver.findTranscript([...new Set([...driver.dataDirs(undefined, env, dirs), ...own])], nativeId, cwd);
    return path ? { path, kind: driver.transcriptKind } : undefined;
  };
}

/** The transcript kinds the drivers write, in their order (a lookup that names no kind tries each). */
export function transcriptKinds(): ObservedKind[] {
  return [...new Set(Object.values(PANE_DRIVERS).map((d) => d.transcriptKind))];
}

function driverTable(): Map<string, PaneDriver> {
  const t = new Map<string, PaneDriver>();
  for (const d of Object.values(PANE_DRIVERS)) {
    t.set(d.kind, d);
    t.set(d.transcriptKind, d);
  }
  return t;
}
