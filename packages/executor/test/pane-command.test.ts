import { describe, expect, it } from 'vitest';
import type { RunSpec } from '@agents-io/protocol';
import type { Instance } from '../src/config.js';
import { claudePaneCommand } from '../src/pane/command.js';

/*
 * The terminal UI's command line in a pane (docs/design/session-placement §5.2): what it is given
 * of the open's run, checked against the interactive CLI's own flags (`claude --help`: `--effort
 * <level>` is one).
 */
const inst = { name: 'claude', kind: 'claude-code', env: {}, profiles: {}, options: {}, run: {}, launch: { claudePath: '/opt/stub/claude' } } as unknown as Instance;
const run = (o: Partial<RunSpec> = {}) => ({ profile: 'restricted', ...o }) as RunSpec;

describe('pane: the Claude Code command line', () => {
  it('an effort Claude Code takes goes as --effort, with nothing noted; one it does not take is left out and named in the note #PL-9', () => {
    const c = claudePaneCommand(inst, { uuid: 'u-1', run: run({ model: 'opus-x', effort: 'high' }), prompt: 'hi' }, {});
    expect(c.argv.slice(0, 7)).toEqual(['/opt/stub/claude', '--session-id', 'u-1', '--model', 'opus-x', '--effort', 'high']);
    expect(c.argv.slice(-2)).toEqual(['--', 'hi']);
    expect(c.note).toBeUndefined();
    const odd = claudePaneCommand(inst, { uuid: 'u-2', run: run({ effort: 'turbo' }) }, {});
    expect(odd.argv).not.toContain('--effort');
    expect(odd.note).toBe('the terminal UI does not take effort turbo');
    expect(claudePaneCommand(inst, { uuid: 'u-3', run: run() }, {}).argv).not.toContain('--effort');
  });
});
