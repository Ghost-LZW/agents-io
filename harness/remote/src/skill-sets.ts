import type { ExecSkillSetReport, KernelDatabase, SkillSetContent, SkillSetSkill } from '@agents-io/protocol';
import { canonicalSkillSet, skillSetBytes, skillSetProblem, skillSetVersion, SkillSetError } from '@agents-io/protocol';
import { ensureTables, TENANT } from './tables.js';

/*
 * The host's skill set (feature `skills`): one per host (per tenant's database), replaced whole by
 * `publish` in one row write, so an executor is sent either the old set or the new one, never a
 * mix. Before anything is published the set is the empty one (its version too), which removes
 * nothing an executor did not install for this host.
 */

export interface HostSkillSet {
  version: string;
  skills: SkillSetSkill[];
  publishedAt?: number;
  publishedBy?: string;
}

export class HostSkillSets {
  private cached: HostSkillSet | undefined;

  constructor(private readonly db: KernelDatabase) {
    ensureTables(db);
  }

  /** The set executors are to have now. */
  current(): HostSkillSet {
    if (this.cached) return this.cached;
    const row = this.db.prepare('SELECT version, skills_json, published_at, published_by FROM module_executors_skill_set WHERE tenant = ?').get(TENANT) as
      | { version: string; skills_json: string; published_at: number; published_by: string | null }
      | undefined;
    const empty = { skills: [] };
    this.cached = row
      ? { version: row.version, skills: (JSON.parse(row.skills_json) as SkillSetContent).skills, publishedAt: row.published_at, ...(row.published_by ? { publishedBy: row.published_by } : {}) }
      : { version: skillSetVersion(empty), skills: [] };
    return this.cached;
  }

  /** Replace the set with `set` (checked first: `SkillSetError` when it is not one). `changed`: its version differs from the one before. */
  publish(set: SkillSetContent, by: string): { version: string; previous: string; changed: boolean } {
    const problem = skillSetProblem(set);
    if (problem) throw new SkillSetError(problem);
    const canonical = canonicalSkillSet(set);
    const version = skillSetVersion(canonical);
    const previous = this.current().version;
    const at = Date.now();
    this.db
      .prepare(
        'INSERT INTO module_executors_skill_set (tenant, version, skills_json, published_at, published_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant) DO UPDATE SET version = excluded.version, skills_json = excluded.skills_json, published_at = excluded.published_at, published_by = excluded.published_by',
      )
      .run(TENANT, version, JSON.stringify(canonical), at, by);
    this.cached = { version, skills: canonical.skills, publishedAt: at, publishedBy: by };
    return { version, previous, changed: version !== previous };
  }

  /** What `machineId`'s executor last said of the set; `undefined` clears it (it has none of this host's). */
  record(machineId: string, report: ExecSkillSetReport | undefined): void {
    if (!report) {
      this.db.prepare('DELETE FROM module_executors_skill_reports WHERE tenant = ? AND machine_id = ?').run(TENANT, machineId);
      return;
    }
    this.db
      .prepare('INSERT INTO module_executors_skill_reports (tenant, machine_id, report_json, at) VALUES (?, ?, ?, ?) ON CONFLICT (tenant, machine_id) DO UPDATE SET report_json = excluded.report_json, at = excluded.at')
      .run(TENANT, machineId, JSON.stringify(report), Date.now());
  }

  reportOf(machineId: string): { report: ExecSkillSetReport; at: number } | undefined {
    const row = this.db.prepare('SELECT report_json, at FROM module_executors_skill_reports WHERE tenant = ? AND machine_id = ?').get(TENANT, machineId) as { report_json: string; at: number } | undefined;
    if (!row) return undefined;
    try {
      return { report: JSON.parse(row.report_json) as ExecSkillSetReport, at: row.at };
    } catch {
      return undefined;
    }
  }

  /** The set's skills as a listing shows them: name, files, bytes. */
  summary(): { name: string; files: number; bytes: number }[] {
    return this.current().skills.map((s) => ({ name: s.name, files: s.files.length, bytes: skillSetBytes({ skills: [s] }) }));
  }
}
