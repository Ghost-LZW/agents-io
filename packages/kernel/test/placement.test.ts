import { describe, expect, it } from 'vitest';
import type { Placement } from '@agents-io/protocol';
import { placementColumn, shortenHome, whereLine } from '../src/placement.js';

/*
 * How placement is said (feature `session.placement`, INVARIANTS PL-1): the home shortened to `~`,
 * the `aio sessions` column and the chat `/status` line.
 */

const remote: Placement = {
  machine: 'box-a',
  self: false,
  state: 'ready',
  cwd: '~/src/app',
  harness: { kind: 'claude-code', instance: '@box-a/claude', target: 'claude' },
  model: 'fast',
  modelSource: 'catalog',
  profile: 'claude-code/default',
  effort: 'high',
  observed: false,
};

describe('placement as people read it', () => {
  it('a path under this machine\'s home is shortened to ~, any other is as it is #PL-1', () => {
    expect(shortenHome('/home/u/src/app', '/home/u')).toBe('~/src/app');
    expect(shortenHome('/home/u', '/home/u/')).toBe('~');
    expect(shortenHome('/home/user2/x', '/home/u')).toBe('/home/user2/x');
    expect(shortenHome('/srv/x', '/home/u')).toBe('/srv/x');
    expect(shortenHome('/srv/x', '/')).toBe('/srv/x');
  });

  it('the aio sessions column: machine:directory, kind, the chosen model and effort; a preset by name; an observed one with its pane #PL-1', () => {
    expect(placementColumn(remote)).toBe('box-a:~/src/app claude-code fast/high');
    expect(placementColumn({ machine: 'local', self: true, cwd: '~/repo', harness: { kind: 'codex', instance: 'cx' }, model: 'deep', modelSource: 'preset', profile: 'deep', observed: false })).toBe('local:~/repo codex (preset deep)');
    expect(placementColumn({ machine: 'box-a', self: false, cwd: '~/src/app', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' }, harness: { kind: 'claude-code', instance: 'observe' }, observed: true })).toBe('box-a:~/src/app claude-code (observed, herdr w1:p1)');
    // Not known yet: a question mark, nothing guessed.
    expect(placementColumn({ machine: 'box-b', self: false, observed: false })).toBe('box-b:?');
  });

  it('the /status line: machine and directory, kind with the instance on that machine, what the harness reported running; a pane, and away; the chosen model and effort not repeated #PL-1', () => {
    expect(whereLine(remote)).toBe('Where: box-a ~/src/app · claude-code (claude)');
    expect(whereLine({ ...remote, modelId: 'claude-x' })).toBe('Where: box-a ~/src/app · claude-code (claude) · running claude-x');
    expect(whereLine({ machine: 'local', self: true, cwd: '~/repo', harness: { kind: 'codex', instance: 'cx' }, model: 'gpt-y', modelSource: 'id', observed: false })).toBe('Where: local ~/repo · codex (cx)');
    expect(whereLine({ machine: 'box-a', self: false, state: 'away', cwd: '~/x', harness: { instance: 'observe', kind: 'claude-code' }, modelId: 'model-x', pane: { mux: 'herdr', id: 'w1:p1' }, observed: true })).toBe(
      'Where: box-a ~/x · claude-code (observe) · running model-x · pane herdr w1:p1 · away',
    );
  });
});
