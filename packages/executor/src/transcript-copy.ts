import { copyFileSync, cpSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { RunSpec } from '@agents-io/protocol';
import type { Instance } from './config.js';
import type { TranscriptLocator } from './transcripts.js';
import { PANE_DRIVERS } from './pane/drivers.js';

/*
 * A conversation continued under another provider of the same harness kind (docs/HOSTS.md §4.22): the
 * new provider is another config home, which holds none of the conversation, so the harness would not
 * find the native id it is asked to resume. Before such an open the transcript is copied from the home
 * that holds it into the home the open will run under, and only the transcript: Claude Code's
 * `projects/<cwd slug>/<id>.jsonl` with its `<id>/` folder (subagents, tool results), Codex's rollout
 * file under `sessions/`. Nothing is moved or deleted, an existing file is never overwritten, and no
 * credential or settings file is ever read or copied. agy keeps its conversations outside any provider's
 * home, so it needs no copy.
 */

/** What carrying a transcript did: `present` the target already holds it, `copied`, or why `none`. */
export type CarryResult = { state: 'present' | 'copied'; from?: string; to?: string } | { state: 'none'; why: string };

/** The config home an open of `instance` with `run` runs under (the home its harness reads and writes its transcripts in). */
export function targetHomeOf(kind: string, instance: Pick<Instance, 'env' | 'launch'>, run: Pick<RunSpec, 'env'>, env: Readonly<Record<string, string | undefined>>, home = homedir()): string | undefined {
  const launch = (instance.launch ?? {}) as { configDir?: string; codexHome?: string };
  const abs = (p: string) => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : isAbsolute(p) ? resolve(p) : resolve(home, p));
  const pick = (...v: unknown[]) => v.find((x): x is string => typeof x === 'string' && x.trim() !== '');
  if (kind === 'claude-code') return abs(pick(run.env?.CLAUDE_CONFIG_DIR, launch.configDir, instance.env.CLAUDE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR) ?? join(home, '.claude'));
  if (kind === 'codex') return abs(pick(run.env?.CODEX_HOME, launch.codexHome, instance.env.CODEX_HOME, env.CODEX_HOME) ?? join(home, '.codex'));
  return undefined;
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Make the transcript of conversation `nativeId` reachable under `targetHome`: found where this machine
 * holds it (`locate`, every config home it knows) and copied there when the target lacks it. Never
 * throws: a failed copy is `none` with why, and the open goes on (the harness then starts a new
 * conversation or refuses the resume, as it does without the file).
 */
export function carryTranscript(o: { kind: string; nativeId: string; cwd?: string; targetHome: string; locate: TranscriptLocator }): CarryResult {
  const driver = PANE_DRIVERS[o.kind as keyof typeof PANE_DRIVERS];
  if (o.kind !== 'claude-code' && o.kind !== 'codex') return { state: 'none', why: `${o.kind} keeps its conversations outside the provider's home` };
  if (!driver) return { state: 'none', why: `no driver for ${o.kind}` };
  try {
    if (driver.findTranscript([o.targetHome], o.nativeId, o.cwd) !== undefined) return { state: 'present' };
    const hit = o.locate(o.nativeId, o.kind, o.cwd);
    if (!hit) return { state: 'none', why: 'no transcript of that conversation on this machine' };
    if (o.kind === 'claude-code') {
      // <home>/projects/<slug>/<id>.jsonl
      const slugDir = dirname(hit.path);
      const projects = dirname(slugDir);
      if (basename(projects) !== 'projects') return { state: 'none', why: 'its transcript is not under a projects folder' };
      const from = dirname(projects);
      if (real(from) === real(o.targetHome)) return { state: 'present' };
      const dir = join(o.targetHome, 'projects', basename(slugDir));
      const to = join(dir, basename(hit.path));
      mkdirSync(dir, { recursive: true });
      copyFileSync(hit.path, to, 1); // COPYFILE_EXCL: never over a file that is there
      const side = join(slugDir, basename(hit.path, '.jsonl'));
      if (existsSync(side) && statSync(side).isDirectory()) cpSync(side, join(dir, basename(side)), { recursive: true, force: false, errorOnExist: false });
      return { state: 'copied', from: hit.path, to };
    }
    // codex: <home>/sessions/YYYY/MM/DD/rollout-….jsonl
    const marker = `${sep}sessions${sep}`;
    const at = hit.path.lastIndexOf(marker);
    if (at < 0) return { state: 'none', why: 'its rollout is not under a sessions folder' };
    const from = hit.path.slice(0, at);
    if (real(from) === real(o.targetHome)) return { state: 'present' };
    const rel = relative(join(from, 'sessions'), hit.path);
    const to = join(o.targetHome, 'sessions', rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(hit.path, to, 1);
    return { state: 'copied', from: hit.path, to };
  } catch (e) {
    return { state: 'none', why: (e as Error).message };
  }
}
