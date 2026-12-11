import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  check,
  ExecSkillSetReport,
  formatSkillSetReport,
  installSkillSet,
  shortSkillSetVersion,
  SkillSetContent,
  skillSetProblem,
  skillSetReport,
  skillSetVersion,
  type SkillSetSkill,
} from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';

/*
 * The hosts' skill sets on this machine (feature `skills`). Each host this executor serves may send
 * its set (`skills.set`); it is kept in the state directory (`skillSetCachePath`, one file per host:
 * the set and the last report) and installed into the same skills folders as the aio skill (the
 * bases `keepAgentTools` found), with the install record `skillSetRecordPath` saying which host's
 * set wrote each folder. At each start (so after each update) every kept set is installed again,
 * into the folders found then; a host that sends another version gets it installed at once. What
 * became of it goes to that host (`hello.skills`, `skills.status`) and to the log.
 */

/** The install record of the hosts' skill sets: which host's set wrote each skill folder, and what. */
export const skillSetRecordPath = (stateDir: string): string => join(stateDir, 'agent-tools', 'skill-sets.json');
/** Where the set of `hostId` is kept, with the last report of its install. */
export const skillSetCachePath = (stateDir: string, hostId: string): string => join(stateDir, 'agent-tools', 'skill-sets', `${hostId}.json`);

interface Cached {
  version: string;
  skills: SkillSetSkill[];
  report?: ExecSkillSetReport;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function writeAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The set kept for `hostId`, if one is and it is whole (a damaged file is none). */
export function readCachedSkillSet(stateDir: string, hostId: string): Cached | undefined {
  try {
    const raw = JSON.parse(readFileSync(skillSetCachePath(stateDir, hostId), 'utf8')) as Partial<Cached>;
    if (typeof raw.version !== 'string' || !check(SkillSetContent, { skills: raw.skills })) return undefined;
    return { version: raw.version, skills: raw.skills!, ...(raw.report && check(ExecSkillSetReport, raw.report) ? { report: raw.report } : {}) };
  } catch {
    return undefined;
  }
}

export interface ExecutorSkillSetsOptions {
  stateDir: string;
  /** The home directory the reports name (paths read as `~/…`). */
  home?: string;
  log?: ExecLog;
  /** Tests: the clock. */
  now?: () => number;
}

export class ExecutorSkillSets {
  private bases: string[] | undefined;
  private readonly basesReady: Promise<void>;
  private markBasesReady!: () => void;
  /** One install at a time: every host's set shares the install record. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: ExecutorSkillSetsOptions) {
    this.basesReady = new Promise((r) => (this.markBasesReady = r));
  }

  /** The skills folders to install into (the aio skill's, found at the start); installs wait for the first. */
  setBases(bases: readonly string[]): void {
    this.bases = [...bases];
    this.markBasesReady();
  }

  hasBases(): boolean {
    return this.bases !== undefined;
  }

  /** What `hello.skills` says to `hostId`: the last report of its set's install (absent: none of its sets is here). */
  reportFor(hostId: string): ExecSkillSetReport | undefined {
    const c = readCachedSkillSet(this.o.stateDir, hostId);
    if (!c) return undefined;
    // Kept but never installed (stopped before it was): `pending`, installed at this start.
    return c.report ?? { version: c.version, at: 0, state: 'pending', counts: {}, targets: [] };
  }

  /**
   * Take `hostId`'s set: checked (its content, and that `version` is its hash), kept, installed.
   * A set that fails the check is not kept: the report says why, with the version installed before.
   */
  apply(hostId: string, set: { version: string; skills: SkillSetSkill[] }): Promise<ExecSkillSetReport> {
    const problem = skillSetProblem({ skills: set.skills }) ?? (skillSetVersion({ skills: set.skills }) !== set.version ? 'its version is not the hash of its content' : undefined);
    if (problem) {
      const before = readCachedSkillSet(this.o.stateDir, hostId);
      this.o.log?.('warn', `skill set of host ${hostId}: refused (${problem})`);
      return Promise.resolve(skillSetReport({ ...(before ? { version: before.version } : {}), at: this.now(), error: `the host's set ${shortSkillSetVersion(set.version)} was refused: ${problem}` }));
    }
    try {
      writeAtomic(skillSetCachePath(this.o.stateDir, hostId), { version: set.version, skills: set.skills });
    } catch (e) {
      this.o.log?.('warn', `skill set of host ${hostId}: could not keep it (${messageOf(e)}); installing it anyway`);
    }
    return this.install(hostId, set);
  }

  /** Install the set kept for `hostId` again (at a start); undefined when none is kept. */
  async reinstall(hostId: string): Promise<ExecSkillSetReport | undefined> {
    const c = readCachedSkillSet(this.o.stateDir, hostId);
    if (!c) return undefined;
    return this.install(hostId, c);
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private install(hostId: string, set: { version: string; skills: SkillSetSkill[] }): Promise<ExecSkillSetReport> {
    const run = async (): Promise<ExecSkillSetReport> => {
      await this.basesReady;
      let report: ExecSkillSetReport;
      try {
        const targets = installSkillSet({ owner: hostId, skills: set.skills, bases: this.bases ?? [], recordFile: skillSetRecordPath(this.o.stateDir) });
        report = skillSetReport({ version: set.version, at: this.now(), targets, ...(this.o.home ? { home: this.o.home } : {}) });
      } catch (e) {
        report = skillSetReport({ version: set.version, at: this.now(), error: messageOf(e) });
      }
      // The report is kept beside the set, for the next hello (even after a restart).
      const cached = readCachedSkillSet(this.o.stateDir, hostId);
      if (cached?.version === set.version) {
        try {
          writeAtomic(skillSetCachePath(this.o.stateDir, hostId), { ...cached, report });
        } catch {
          // the next start installs it again and reports then
        }
      }
      this.logReport(hostId, report);
      return report;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private logReport(hostId: string, r: ExecSkillSetReport): void {
    const log = this.o.log;
    if (!log) return;
    log(r.state === 'ok' ? 'info' : 'warn', `skill set ${shortSkillSetVersion(r.version)} of host ${hostId}: ${formatSkillSetReport(r)}`);
    for (const t of r.targets) if (t.state === 'conflict' || t.state === 'modified' || t.state === 'unsafe' || t.state === 'failed') log('warn', `skill set: left ${t.path} (${t.state}${t.note ? `: ${t.note}` : ''})`);
  }
}
