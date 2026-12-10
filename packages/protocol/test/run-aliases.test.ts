import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { RunAliases, RunSpec, SessionCreateArgs, ModelEntry, isRoleModelId, runAliasEnv, EXEC_RUN_FIELDS, execRefusedField } from '../src/index.js';

/*
 * Feature `session.create.aliases`: the models a harness uses inside a session for its own roles.
 * Claude Code reads them from CLAUDE_CODE_SUBAGENT_MODEL and ANTHROPIC_DEFAULT_<ALIAS>_MODEL; no
 * other harness has such roles. A role is a short lower-case word, a model id has no control
 * character; they go to an executor in `run` only.
 */
/** A harness module's `roleVariable`, as Claude Code's reads them. */
const roleVariable = (role: string): string => (role === 'subagent' ? 'CLAUDE_CODE_SUBAGENT_MODEL' : `ANTHROPIC_DEFAULT_${role.toUpperCase()}_MODEL`);

describe('run aliases', () => {
  it('the module\'s variable for each role; none for a harness without roles; what has another shape is left out #HS-2', () => {
    expect(runAliasEnv(roleVariable, { subagent: 'claude-haiku-x', opus: 'claude-opus-x', sonnet: 's', haiku: 'h', fable: 'f' })).toEqual({
      CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-x',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-x',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 's',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'h',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'f',
    });
    expect(runAliasEnv(undefined, { opus: 'x' })).toEqual({});
    expect(runAliasEnv(roleVariable, undefined)).toEqual({});
    expect(runAliasEnv(roleVariable, { 'Bad Role': 'x', opus: 'a\nb', sonnet: '' })).toEqual({});
    expect(isRoleModelId('vendor/some-model-v1')).toBe(true);
    expect(isRoleModelId('x'.repeat(257))).toBe(false);
    expect(isRoleModelId('a\u007fb')).toBe(false);
  });

  it('the schema: on session.create and RunSpec, at most 8 roles; on an executor\'s open and startTurn run; shown on a catalog name of models #HS-2', () => {
    expect(Value.Check(RunAliases, { opus: 'claude-opus-x', subagent: 'y' })).toBe(true);
    expect(Value.Check(RunAliases, { Opus: 'x' })).toBe(false);
    expect(Value.Check(RunAliases, { opus: 'a\nb' })).toBe(false);
    expect(Value.Check(RunAliases, Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`r${i}`, 'x'])))).toBe(false);
    expect(Value.Check(SessionCreateArgs, { aliases: { opus: 'x' } })).toBe(true);
    expect(Value.Check(RunSpec, { harness: 'h', model: 'm', profile: 'p', aliases: { opus: 'x' } })).toBe(true);
    expect(EXEC_RUN_FIELDS).toContain('aliases');
    const open = { t: 'cmd', cid: 'c1', n: 1, op: 'open', bid: 'b_1', gen: 1, harness: 'claude', run: { harness: 'h', model: 'm', profile: 'p', aliases: { opus: 'x' } } };
    expect(execRefusedField(open)).toBeUndefined();
    expect(execRefusedField({ ...open, run: { ...open.run, mcp: { url: 'x' } } })).toBe('run.mcp');
    expect(Value.Check(ModelEntry, { name: 'fable', source: 'catalog', harness: 'claude-code', ready: true, provider: { kind: 'endpoint', name: 'home gateway' }, aliases: { opus: 'x' } })).toBe(true);
  });
});
