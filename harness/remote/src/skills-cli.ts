import { resolve } from 'node:path';
import {
  check,
  EXEC_FEATURES,
  formatSkillSetReport,
  readSkillSetDir,
  shortSkillSetVersion,
  SkillSetContent,
  SkillSetError,
  tildePath,
  type ExecSkillSetTarget,
  type KernelOutcome,
  type ModuleCliArgs,
} from '@agents-io/protocol';
import type { ExecutorHost } from './host.js';

/*
 * `aio skills` (feature `skills`): the host's skill set. `publish <dir>` reads the skill folders in
 * `<dir>` (`readSkillSetDir`) and replaces the host's set with them; `clear` publishes the empty set
 * (every executor removes what it installed of this host's); `list` shows the set and, per machine,
 * which version its executor has and what it left (a folder of that name it did not install, one
 * edited since). Through the daemon's socket, as `aio executor` is (`module.connect` of the
 * executors module): whoever may run `aio executor` here may publish.
 */

/** What `aio skills …` sends (`module.connect`'s `hello`). */
export type SkillsCommand = { op: 'skills.list' } | { op: 'skills.publish'; skills: unknown; by?: string };

/** One machine in `aio skills list`. `state`: `current` (it has the host's version), `behind` (another, or not yet), `none` (it has none of this host's yet), `unsupported` (its executor is older), `unknown` (it never connected). */
export interface SkillSetMachineView {
  machine: string;
  live: boolean;
  state: 'current' | 'behind' | 'none' | 'unsupported' | 'unknown';
  version?: string;
  at?: number;
  report?: { state: string; counts: Record<string, number>; error?: string; home?: string; left: ExecSkillSetTarget[] };
}

export interface SkillSetView {
  version: string;
  publishedAt?: number;
  publishedBy?: string;
  skills: { name: string; files: number; bytes: number }[];
  machines: SkillSetMachineView[];
}

const LEFT = new Set(['conflict', 'modified', 'unsafe', 'failed']);

/** What one machine's executor has of the host's set. */
export function machineSkillSet(host: ExecutorHost, m: { machineId: string; name: string }): SkillSetMachineView {
  const cur = host.skillSets.current();
  const live = host.isLive(m.machineId);
  const features = host.execInfo(m.machineId)?.features;
  const rec = host.skillSets.reportOf(m.machineId);
  if (!features) return { machine: m.name, live, state: 'unknown' };
  if (!features.includes(EXEC_FEATURES.skills)) return { machine: m.name, live, state: 'unsupported' };
  if (!rec) return { machine: m.name, live, state: 'none' };
  const r = rec.report;
  return {
    machine: m.name,
    live,
    state: r.version === cur.version ? 'current' : 'behind',
    ...(r.version ? { version: r.version } : {}),
    at: r.at,
    report: { state: r.state, counts: r.counts, ...(r.error ? { error: r.error } : {}), ...(r.home ? { home: r.home } : {}), left: r.targets.filter((t) => LEFT.has(t.state)) },
  };
}

/** `aio executor list`'s part: `skill set: current 1a2b3c4d5e6f (ok: 6 unchanged)`. */
export function formatMachineSkillSet(v: SkillSetMachineView): string {
  if (v.state === 'unknown') return '';
  if (v.state === 'unsupported') return 'skill set: unsupported (older executor)';
  if (v.state === 'none') return 'skill set: none yet';
  const r = v.report;
  return `skill set: ${v.state} ${shortSkillSetVersion(v.version)}${r ? ` (${formatSkillSetReport({ at: 0, state: r.state, counts: r.counts, targets: [], ...(r.error ? { error: r.error } : {}) })})` : ''}`;
}

/** The set and, per approved machine, the version its executor has. */
export function skillSetView(host: ExecutorHost): SkillSetView {
  const cur = host.skillSets.current();
  const machines = host.enroll
    .list()
    .filter((m) => m.state === 'approved')
    .map((m) => machineSkillSet(host, m));
  return {
    version: cur.version,
    ...(cur.publishedAt !== undefined ? { publishedAt: cur.publishedAt } : {}),
    ...(cur.publishedBy ? { publishedBy: cur.publishedBy } : {}),
    skills: host.skillSets.summary(),
    machines,
  };
}

/** Publish `raw` (a `SkillSetContent`) as the host's set; refused (`invalid_skill_set`) when it is not one. */
export function publishSkills(host: ExecutorHost, raw: unknown, by: string): KernelOutcome {
  const set = raw && typeof raw === 'object' ? { skills: (raw as { skills?: unknown }).skills } : undefined;
  if (!check(SkillSetContent, set)) return { ok: false, code: 'invalid_skill_set', message: 'not a skill set: { skills: [{ name, files: [{ path, text }] }] } within the limits' };
  try {
    return { ok: true, value: host.publishSkillSet(set, by) };
  } catch (e) {
    if (e instanceof SkillSetError) return { ok: false, code: 'invalid_skill_set', message: e.message };
    throw e;
  }
}

/** A `module.connect` hello that is `aio skills`'s, answered; undefined for any other. */
export function skillsConnect(host: ExecutorHost, hello: unknown): KernelOutcome | undefined {
  const c = (hello ?? {}) as { op?: unknown; skills?: unknown; by?: unknown };
  if (c.op === 'skills.list') return { ok: true, value: skillSetView(host) };
  if (c.op === 'skills.publish') return publishSkills(host, { skills: c.skills }, typeof c.by === 'string' && c.by ? c.by.slice(0, 128) : 'host (aio skills)');
  return undefined;
}

const kib = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`);
/** A time in this host's local time: `2026-12-12 07:30`. */
const when = (t: number | undefined) => {
  if (!t) return '';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** `aio skills list` as text. */
export function renderSkillSetView(v: SkillSetView): string {
  const lines: string[] = [];
  const head = v.publishedAt ? `published ${when(v.publishedAt)}${v.publishedBy ? ` by ${v.publishedBy}` : ''}` : 'nothing published yet';
  lines.push(`skill set ${shortSkillSetVersion(v.version)}: ${v.skills.length} skill${v.skills.length === 1 ? '' : 's'}, ${head}`);
  const w = Math.max(4, ...v.skills.map((s) => s.name.length));
  for (const s of v.skills) lines.push(`  ${s.name.padEnd(w)}  ${s.files} file${s.files === 1 ? '' : 's'}  ${kib(s.bytes)}`);
  if (!v.machines.length) {
    lines.push('machines: none approved');
    return `${lines.join('\n')}\n`;
  }
  lines.push('machines:');
  const mw = Math.max(7, ...v.machines.map((m) => m.machine.length));
  for (const m of v.machines) {
    const away = m.live ? '' : '  (away: gets the set when it comes back)';
    const what =
      m.state === 'unsupported'
        ? 'unsupported: its executor is older and takes no skill set (update it: aio executor update ' + m.machine + ')'
        : m.state === 'unknown'
          ? 'unknown: it has not connected yet'
          : m.state === 'none'
            ? 'none yet'
            : `${m.state.padEnd(7)} ${shortSkillSetVersion(m.version)}  ${m.report ? formatSkillSetReport({ at: m.at ?? 0, state: m.report.state, counts: m.report.counts, targets: [], ...(m.report.error ? { error: m.report.error } : {}) }) : ''}  ${when(m.at)}`;
    lines.push(`  ${m.machine.padEnd(mw)}  ${what}${away}`);
    for (const t of m.report?.left ?? []) lines.push(`      ${t.state} ${t.skill} at ${tildePath(t.path, m.report?.home)}${t.note ? `: ${t.note}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

type Ask = (socket: string, cmd: SkillsCommand) => Promise<{ ok: true; value: unknown } | { ok: false; code: string; message: string }>;

export const SKILLS_USAGE = 'usage: aio skills publish <dir> [--json] | list [--json] | clear [--json]';

/** `aio skills publish <dir> | list | clear [--json]`. Exit 0; 1 refused; 2 usage or a folder that is not a set; 69 no daemon. */
export async function skillsCli(a: ModuleCliArgs, ask: Ask): Promise<number> {
  const [op, dir, ...more] = a.positionals;
  const json = a.options.json === true;
  const usage = () => (process.stderr.write(`${SKILLS_USAGE}\n`), 2);
  if (more.length) return usage();
  let cmd: SkillsCommand;
  if ((op === undefined || op === 'list') && dir === undefined) cmd = { op: 'skills.list' };
  else if (op === 'clear' && dir === undefined) cmd = { op: 'skills.publish', skills: [], by: 'host (aio skills clear)' };
  else if (op === 'publish' && dir) {
    try {
      cmd = { op: 'skills.publish', skills: readSkillSetDir(resolve(dir)).skills, by: 'host (aio skills publish)' };
    } catch (e) {
      process.stderr.write(`aio skills publish: ${(e as Error).message}\n`);
      return 2;
    }
  } else return usage();
  let socket: string;
  try {
    socket = a.socket();
  } catch (e) {
    process.stderr.write(`aio skills: ${(e as Error).message}\n`);
    return 2;
  }
  const r = await ask(socket, cmd);
  if (!r.ok) {
    process.stderr.write(`aio skills: ${r.code === 'unsupported' ? 'this daemon does not run executors (the executors section of its config)' : r.message}\n`);
    return r.code === 'unreachable' ? 69 : r.code === 'unsupported' ? 2 : 1;
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(r.value, null, 2)}\n`);
    return 0;
  }
  if (cmd.op === 'skills.list') {
    process.stdout.write(renderSkillSetView(r.value as SkillSetView));
    return 0;
  }
  const p = r.value as { version: string; previous: string; changed: boolean; sent: string[] };
  const n = Array.isArray(cmd.skills) ? cmd.skills.length : 0;
  process.stdout.write(
    `${p.changed ? `published skill set ${shortSkillSetVersion(p.version)} (${n} skill${n === 1 ? '' : 's'}; was ${shortSkillSetVersion(p.previous)})` : `skill set ${shortSkillSetVersion(p.version)} is the published one already`}; sent to ${p.sent.length ? p.sent.join(', ') : 'no connected machine'}; a machine that is away gets it when it comes back. aio skills list shows what each has.\n`,
  );
  return 0;
}
