import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeOwnKeeperFingerprint,
  computeSlotKeeperFingerprint,
  evaluateKeeperRestart,
  shortFingerprint,
} from '../src/index.js';

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-fp-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeMockRelease(root: string, opts: { nested?: boolean; keeperBody?: string; releaseVersion?: string; pluginBody?: string; sessionBody?: string } = {}): string {
  const base = opts.nested ? join(root, 'agents-io') : root;
  mkdirSync(join(base, 'packages', 'keeper', 'dist'), { recursive: true });
  mkdirSync(join(base, 'packages', 'protocol', 'dist'), { recursive: true });
  mkdirSync(join(base, 'packages', 'daemon', 'dist'), { recursive: true });
  mkdirSync(join(base, 'packages', 'session', 'dist'), { recursive: true });
  mkdirSync(join(root, 'plugins', 'demo', 'dist'), { recursive: true });

  writeFileSync(join(base, 'packages', 'keeper', 'package.json'), '{"name":"@agents-io/keeper","version":"0.1.0"}\n');
  writeFileSync(join(base, 'packages', 'keeper', 'dist', 'supervisor.js'), opts.keeperBody ?? 'export const x = 1;\n');
  writeFileSync(join(base, 'packages', 'keeper', 'dist', 'supervisor.d.ts'), 'export declare const x: number;\n');
  writeFileSync(join(base, 'packages', 'protocol', 'dist', 'slots.js'), 'export const KEEPER_PROTOCOL_VERSION = 1;\n');
  writeFileSync(join(base, 'packages', 'daemon', 'dist', 'host-cmd.js'), 'export function runHostCommand() {}\n');
  writeFileSync(join(base, 'packages', 'daemon', 'dist', 'release.js'), 'export function readReleaseVersion() {}\n');
  writeFileSync(join(base, 'packages', 'session', 'dist', 'lane.js'), opts.sessionBody ?? 'export const lane = 1;\n');
  writeFileSync(join(root, 'plugins', 'demo', 'dist', 'index.js'), opts.pluginBody ?? 'export const p = 1;\n');
  writeFileSync(join(root, 'release.json'), JSON.stringify({ version: opts.releaseVersion ?? '0.1.1+aaa' }) + '\n');
  return root;
}

describe('keeper fingerprint and restart assessment', () => {
  it('hashes keeper runtime files identically across release stamps and non-keeper changes, and changes when keeper code changes #TS-10', () => {
    const own = computeOwnKeeperFingerprint();
    expect(own).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(shortFingerprint(own!)).toBe(own!.slice(0, 19));

    const root = makeTmp();
    const rel1 = writeMockRelease(join(root, 'rel-1'), {
      releaseVersion: '0.1.20261208030317+aaa',
      pluginBody: 'export const p = "v1";\n',
      sessionBody: 'export const lane = "v1";\n',
    });
    const rel2 = writeMockRelease(join(root, 'rel-2'), {
      releaseVersion: '0.1.20261208032444+bbb',
      pluginBody: 'export const p = "v2";\n',
      sessionBody: 'export const lane = "v2";\n',
    });
    const relNested = writeMockRelease(join(root, 'rel-nested'), {
      nested: true,
      releaseVersion: '0.1.20261208032500+ccc',
    });
    const relKeeperChanged = writeMockRelease(join(root, 'rel-keeper-changed'), {
      releaseVersion: '0.1.20261208032600+ddd',
      keeperBody: 'export const x = 2;\n',
    });
    const emptySlot = join(root, 'empty-slot');
    mkdirSync(emptySlot, { recursive: true });

    const fp1 = computeSlotKeeperFingerprint(rel1);
    const fp2 = computeSlotKeeperFingerprint(rel2);
    const fpNested = computeSlotKeeperFingerprint(relNested);
    const fpChanged = computeSlotKeeperFingerprint(relKeeperChanged);

    expect(fp1).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fp2).toBe(fp1);
    expect(fpNested).toBe(fp1);
    expect(fpChanged).not.toBe(fp1);
    expect(computeSlotKeeperFingerprint(emptySlot)).toBeUndefined();

    // Empty / .d.ts-only dist/ with no src/ must return undefined (never hash package.json alone).
    const emptyDistSlot = join(root, 'empty-dist-slot');
    mkdirSync(join(emptyDistSlot, 'packages', 'keeper', 'dist'), { recursive: true });
    writeFileSync(join(emptyDistSlot, 'packages', 'keeper', 'package.json'), '{"name":"@agents-io/keeper"}\n');
    writeFileSync(join(emptyDistSlot, 'packages', 'keeper', 'dist', 'index.d.ts'), 'export {};\n');
    expect(computeSlotKeeperFingerprint(emptyDistSlot)).toBeUndefined();

    // Symlinked .js files and symlinked companions match regular files, and directory symlink cycles do not hang.
    const symlinkSlot = join(root, 'symlink-slot');
    mkdirSync(join(symlinkSlot, 'packages', 'keeper', 'dist'), { recursive: true });
    mkdirSync(join(symlinkSlot, 'packages', 'protocol', 'dist'), { recursive: true });
    mkdirSync(join(symlinkSlot, 'packages', 'daemon', 'dist'), { recursive: true });
    symlinkSync(join(rel1, 'packages', 'keeper', 'package.json'), join(symlinkSlot, 'packages', 'keeper', 'package.json'));
    symlinkSync(join(rel1, 'packages', 'keeper', 'dist', 'supervisor.js'), join(symlinkSlot, 'packages', 'keeper', 'dist', 'supervisor.js'));
    symlinkSync(join(rel1, 'packages', 'protocol', 'dist', 'slots.js'), join(symlinkSlot, 'packages', 'protocol', 'dist', 'slots.js'));
    symlinkSync(join(rel1, 'packages', 'daemon', 'dist', 'host-cmd.js'), join(symlinkSlot, 'packages', 'daemon', 'dist', 'host-cmd.js'));
    symlinkSync(join(rel1, 'packages', 'daemon', 'dist', 'release.js'), join(symlinkSlot, 'packages', 'daemon', 'dist', 'release.js'));
    symlinkSync(join(symlinkSlot, 'packages', 'keeper', 'dist'), join(symlinkSlot, 'packages', 'keeper', 'dist', 'loop'));
    expect(computeSlotKeeperFingerprint(symlinkSlot)).toBe(fp1);

    // node_modules/@agents-io/keeper layout includes sibling @agents-io/{protocol,daemon} companions.
    const nmSlot = join(root, 'nm-slot');
    mkdirSync(join(nmSlot, 'node_modules', '@agents-io', 'keeper', 'dist'), { recursive: true });
    mkdirSync(join(nmSlot, 'node_modules', '@agents-io', 'protocol', 'dist'), { recursive: true });
    mkdirSync(join(nmSlot, 'node_modules', '@agents-io', 'daemon', 'dist'), { recursive: true });
    writeFileSync(join(nmSlot, 'node_modules', '@agents-io', 'keeper', 'package.json'), '{"name":"@agents-io/keeper","version":"0.1.0"}\n');
    writeFileSync(join(nmSlot, 'node_modules', '@agents-io', 'keeper', 'dist', 'supervisor.js'), 'export const x = 1;\n');
    writeFileSync(join(nmSlot, 'node_modules', '@agents-io', 'protocol', 'dist', 'slots.js'), 'export const KEEPER_PROTOCOL_VERSION = 1;\n');
    writeFileSync(join(nmSlot, 'node_modules', '@agents-io', 'daemon', 'dist', 'host-cmd.js'), 'export function runHostCommand() {}\n');
    writeFileSync(join(nmSlot, 'node_modules', '@agents-io', 'daemon', 'dist', 'release.js'), 'export function readReleaseVersion() {}\n');
    expect(computeSlotKeeperFingerprint(nmSlot)).toBe(fp1);
  });

  it('evaluates keeperRestartNeeded and reason across matching, differing, and fallback cases #TS-10', () => {
    const fpA = `sha256:${'a'.repeat(64)}`;
    const fpB = `sha256:${'b'.repeat(64)}`;

    const noSlot = evaluateKeeperRestart({
      runningVersion: '0.1.0',
      runningFingerprint: fpA,
      currentSlot: null,
    });
    expect(noSlot).toEqual({ needed: false, reason: 'no current slot' });

    const sameCodeDiffVersion = evaluateKeeperRestart({
      runningVersion: '0.1.20261208030317+aaa',
      runningFingerprint: fpA,
      currentSlot: 'a',
      currentVersion: '0.1.20261208032444+aaa',
      currentFingerprint: fpA,
    });
    expect(sameCodeDiffVersion.needed).toBe(false);
    expect(sameCodeDiffVersion.reason).toContain('matches current slot');
    expect(sameCodeDiffVersion.reason).toContain('outside keeper');

    const diffCode = evaluateKeeperRestart({
      runningVersion: '0.1.0',
      runningFingerprint: fpA,
      currentSlot: 'b',
      currentVersion: '0.2.0',
      currentFingerprint: fpB,
    });
    expect(diffCode.needed).toBe(true);
    expect(diffCode.reason).toContain('keeper code differs from slot b');
    expect(diffCode.reason).toContain(shortFingerprint(fpA));
    expect(diffCode.reason).toContain(shortFingerprint(fpB));

    const fallbackDiff = evaluateKeeperRestart({
      runningVersion: '0.0.9',
      runningFingerprint: fpA,
      currentSlot: 'a',
      currentVersion: '0.1.0',
      currentFingerprint: undefined,
    });
    expect(fallbackDiff.needed).toBe(true);
    expect(fallbackDiff.reason).toContain('fingerprint unavailable');

    const fallbackSame = evaluateKeeperRestart({
      runningVersion: '0.1.0',
      runningFingerprint: fpA,
      currentSlot: 'a',
      currentVersion: '0.1.0',
      currentFingerprint: undefined,
    });
    expect(fallbackSame.needed).toBe(false);
    expect(fallbackSame.reason).toContain('fingerprint unavailable');
  });
});
