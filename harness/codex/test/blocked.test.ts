import { describe, expect, it } from 'vitest';
import { codexOutputBlock, codexSandboxed } from '../src/blocked.js';

/* Codex's own blocks, from what it writes (real wording, feature `notice.blocked`). */
describe('codexOutputBlock', () => {
  it('its auto review, its exec policy, a tool safety policy and the sandbox; an ordinary failure is none', () => {
    expect(
      codexOutputBlock('exec_command failed: CreateProcess { message: "Rejected(\\"This action was rejected due to unacceptable risk.\\\\nReason: Not asked for.\\\\nDo not bypass this rejection.\\")" }'),
    ).toEqual({ by: 'harness', kind: 'auto review', reason: 'Not asked for.' });
    expect(codexOutputBlock('Rejected(\\"`/bin/zsh -lc \'rm -f x\'` rejected: rm -f style commands are not permitted. Use a safer approach\\")')).toEqual({
      by: 'harness',
      kind: 'exec policy',
      reason: 'rm -f style commands are not permitted. Use a safer approach',
    });
    expect(codexOutputBlock('Browser Use rejected this action due to browser security policy. Reason: The site-safety policy blocks this action.')).toMatchObject({ by: 'harness', kind: 'browser use' });
    expect(codexOutputBlock('rm: x: Operation not permitted', { sandboxed: true })).toEqual({ by: 'sandbox', reason: 'rm: x: Operation not permitted' });
    expect(codexOutputBlock('rm: x: Operation not permitted', { sandboxed: false })).toBeUndefined();
    expect(codexOutputBlock('npm ERR! missing script: test')).toBeUndefined();
  });

  it('a sandbox is on for anything but full access', () => {
    expect(codexSandboxed('workspace-write')).toBe(true);
    expect(codexSandboxed('read-only')).toBe(true);
    expect(codexSandboxed('danger-full-access')).toBe(false);
    expect(codexSandboxed('dangerFullAccess')).toBe(false);
    expect(codexSandboxed(undefined)).toBeUndefined();
  });
});
