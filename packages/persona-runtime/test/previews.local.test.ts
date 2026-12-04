import { describe, expect, it } from 'vitest';
import type { BodyOf } from '@agents-io/protocol';
import { extractCommandPreview, matchShellGateTool, matchesDenyReadPaths, type HubTool } from '../src/index.js';

/*
 * An approval's `inputPreview` is written for a person: Claude Code's carries a plan, the head of
 * what is written or a small diff. The command gate and the inbox's restricted paths read the
 * structured input the harness gives (`native`) and never take the words of such a preview for a
 * command run or a path read.
 */

const req = (title: string, inputPreview?: string, kind: BodyOf<'request.opened'>['kind'] = 'tool_approval'): BodyOf<'request.opened'> => ({
  t: 'request.opened',
  requestId: 'r1',
  kind,
  title,
  risk: {},
  ...(inputPreview !== undefined ? { inputPreview } : {}),
  allowedDecisions: ['allow_once', 'deny'],
  allowAlways: false,
  defaultDeny: false,
});

const gate: HubTool[] = [{ name: 'gh_tool', description: 'GitHub', shell: { command: 'gh' } }];

describe('approval previews in the persona runtime gates', () => {
  it('the command gate reads a shell command, never the words of a plan or of an MCP tool\'s fields', () => {
    const plan = req('Plan: open the PR', '# Plan: open the PR\n\nUse gh to open the PR.');
    expect(extractCommandPreview(plan, { toolName: 'ExitPlanMode', input: { plan: '# Plan: open the PR\n\nUse gh to open the PR.' } })).toBeUndefined();
    const mcp = req('notes.add: run gh auth login', 'text: run gh auth login');
    expect(matchShellGateTool(extractCommandPreview(mcp, { toolName: 'mcp__notes__add', input: { text: 'run gh auth login' } }), gate)).toBeUndefined();
    // A shell's command is still gated, from its input or, without one, from the preview (another harness's).
    expect(matchShellGateTool(extractCommandPreview(req('Bash: gh pr create', 'gh pr create\n# Open the PR'), { toolName: 'Bash', input: { command: 'gh pr create' } }), gate)?.matched).toBe('gh');
    expect(matchShellGateTool(extractCommandPreview(req('Run: gh pr list', 'gh pr list (in /w)')), gate)?.matched).toBe('gh');
  });

  it('a restricted path is read from the structured input, not from the words of what is written', () => {
    const deny = ['/secret/**'];
    const write = req('Write: notes.md', 'notes.md\n+see /secret/config for the keys', 'file_change');
    expect(matchesDenyReadPaths(write.inputPreview, write.title, deny, '/w', { toolName: 'Write', input: { file_path: '/w/notes.md', content: 'see /secret/config for the keys' } })).toBeUndefined();
    expect(matchesDenyReadPaths(undefined, 'Read: /secret/config', deny, '/w', { toolName: 'Read', input: { file_path: '/secret/config' } })).toBe('/secret/**');
    // Without a structured input the preview is all there is: its words are still checked.
    expect(matchesDenyReadPaths('cat /secret/config', 'Run: cat', deny, '/w')).toBe('/secret/**');
  });
});
