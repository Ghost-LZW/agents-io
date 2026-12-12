import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { carryTranscript, targetHomeOf } from '../src/transcript-copy.js';
import { transcriptLocator } from '../src/transcripts.js';

/*
 * A conversation continued under another provider of the same harness kind (docs/HOSTS.md §4.22): its
 * transcript is copied into the home the open will run under, from whichever home holds it, and nothing
 * else is: never moved, never over a file that is there, no credential.
 */

const dir = () => mkdtempSync(join(tmpdir(), 'aio-carry-'));
const ID = 'c0ffee00-aaaa-4bbb-8ccc-0123456789ab';
const CODEX_ID = '0199aaaa-bbbb-7ccc-8ddd-0123456789ab';

describe('carryTranscript', () => {
  it('Claude Code: the transcript and its folder are copied into the target home under the same project folder; the original stays; no credential is copied; a second call finds it there', () => {
    const base = dir();
    const from = join(base, 'a');
    const to = join(base, 'b');
    mkdirSync(join(from, 'projects', '-srv-app', ID, 'subagents'), { recursive: true });
    mkdirSync(to, { recursive: true });
    writeFileSync(join(from, 'projects', '-srv-app', `${ID}.jsonl`), '{"type":"user"}\n');
    writeFileSync(join(from, 'projects', '-srv-app', ID, 'subagents', 'agent-1.jsonl'), 'sub');
    writeFileSync(join(from, '.credentials.json'), 'secret');
    writeFileSync(join(from, 'settings.json'), '{"env":{"K":"v"}}');
    const locate = transcriptLocator({ claudeConfigDirs: [from, to] }, {});
    const r = carryTranscript({ kind: 'claude-code', nativeId: ID, cwd: '/srv/app', targetHome: to, locate });
    expect(r).toMatchObject({ state: 'copied' });
    expect(readFileSync(join(to, 'projects', '-srv-app', `${ID}.jsonl`), 'utf8')).toBe('{"type":"user"}\n');
    expect(readFileSync(join(to, 'projects', '-srv-app', ID, 'subagents', 'agent-1.jsonl'), 'utf8')).toBe('sub');
    expect(existsSync(join(from, 'projects', '-srv-app', `${ID}.jsonl`))).toBe(true);
    expect(existsSync(join(to, '.credentials.json'))).toBe(false);
    expect(existsSync(join(to, 'settings.json'))).toBe(false);
    expect(carryTranscript({ kind: 'claude-code', nativeId: ID, cwd: '/srv/app', targetHome: to, locate })).toEqual({ state: 'present' });
    // The same home: nothing to do. A conversation nobody holds: said so.
    expect(carryTranscript({ kind: 'claude-code', nativeId: ID, targetHome: from, locate })).toEqual({ state: 'present' });
    expect(carryTranscript({ kind: 'claude-code', nativeId: 'f0f0f0f0-aaaa-4bbb-8ccc-0123456789ab', targetHome: to, locate })).toMatchObject({ state: 'none' });
  });

  it('a file already in the target is never overwritten', () => {
    const base = dir();
    const from = join(base, 'a');
    const to = join(base, 'b');
    mkdirSync(join(from, 'projects', '-p'), { recursive: true });
    mkdirSync(join(to, 'projects', '-p'), { recursive: true });
    writeFileSync(join(from, 'projects', '-p', `${ID}.jsonl`), 'old');
    writeFileSync(join(to, 'projects', '-p', `${ID}.jsonl`), 'newer');
    const locate = transcriptLocator({ claudeConfigDirs: [from, to] }, {});
    expect(carryTranscript({ kind: 'claude-code', nativeId: ID, targetHome: to, locate })).toEqual({ state: 'present' });
    expect(readFileSync(join(to, 'projects', '-p', `${ID}.jsonl`), 'utf8')).toBe('newer');
  });

  it('Codex: the rollout is copied under the same date folders of the target home; agy needs no copy', () => {
    const base = dir();
    const from = join(base, 'a');
    const to = join(base, 'b');
    const day = join(from, 'sessions', '2026', '12', '12');
    mkdirSync(day, { recursive: true });
    mkdirSync(to, { recursive: true });
    const name = `rollout-2026-12-12T08-00-00-${CODEX_ID}.jsonl`;
    writeFileSync(join(day, name), `${JSON.stringify({ type: 'session_meta', payload: { id: CODEX_ID, cwd: '/srv/app' } })}\n`);
    writeFileSync(join(from, 'auth.json'), 'secret');
    const locate = transcriptLocator({ codexHomes: [from, to] }, {});
    expect(carryTranscript({ kind: 'codex', nativeId: CODEX_ID, targetHome: to, locate })).toMatchObject({ state: 'copied' });
    expect(existsSync(join(to, 'sessions', '2026', '12', '12', name))).toBe(true);
    expect(existsSync(join(from, 'sessions', '2026', '12', '12', name))).toBe(true);
    expect(existsSync(join(to, 'auth.json'))).toBe(false);
    expect(carryTranscript({ kind: 'agy', nativeId: CODEX_ID, targetHome: to, locate })).toMatchObject({ state: 'none' });
  });
});

describe('targetHomeOf', () => {
  it('the run\'s variable, else the instance\'s own home, else the executor\'s variable, else the harness\'s default', () => {
    const inst = (launch: unknown, env: Record<string, string | undefined> = {}) => ({ env, launch }) as never;
    expect(targetHomeOf('claude-code', inst({ configDir: '/i' }), { env: { CLAUDE_CONFIG_DIR: '/r' } }, { CLAUDE_CONFIG_DIR: '/e' }, '/h')).toBe('/r');
    expect(targetHomeOf('claude-code', inst({ configDir: '/i' }), {}, { CLAUDE_CONFIG_DIR: '/e' }, '/h')).toBe('/i');
    expect(targetHomeOf('claude-code', inst(undefined, { CLAUDE_CONFIG_DIR: '/ie' }), {}, { CLAUDE_CONFIG_DIR: '/e' }, '/h')).toBe('/ie');
    expect(targetHomeOf('claude-code', inst(undefined), {}, { CLAUDE_CONFIG_DIR: '/e' }, '/h')).toBe('/e');
    expect(targetHomeOf('claude-code', inst(undefined), {}, {}, '/h')).toBe('/h/.claude');
    expect(targetHomeOf('codex', inst({ codexHome: '~/cx' }), {}, {}, '/h')).toBe('/h/cx');
    expect(targetHomeOf('codex', inst(undefined), {}, {}, '/h')).toBe('/h/.codex');
    expect(targetHomeOf('agy', inst(undefined), {}, {}, '/h')).toBeUndefined();
  });
});
