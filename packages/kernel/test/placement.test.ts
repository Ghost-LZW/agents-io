import { describe, expect, it } from 'vitest';
import type { Placement } from '@agents-io/protocol';
import { placementColumn, shortenHome, tabPlaceText, whereLine } from '../src/placement.js';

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
  startedBy: 'host',
};

describe('placement as people read it', () => {
  it('a path under this machine\'s home is shortened to ~, any other is as it is #PL-1', () => {
    expect(shortenHome('/home/u/src/app', '/home/u')).toBe('~/src/app');
    expect(shortenHome('/home/u', '/home/u/')).toBe('~');
    expect(shortenHome('/home/user2/x', '/home/u')).toBe('/home/user2/x');
    expect(shortenHome('/srv/x', '/home/u')).toBe('/srv/x');
    expect(shortenHome('/srv/x', '/')).toBe('/srv/x');
  });

  it('the aio sessions column: machine:directory, kind, the chosen model and effort; a preset by name; a terminal in a pane with its pane, whoever started it #PL-1', () => {
    expect(placementColumn(remote)).toBe('box-a:~/src/app claude-code fast/high');
    expect(placementColumn({ machine: 'local', self: true, cwd: '~/repo', harness: { kind: 'codex', instance: 'cx' }, model: 'deep', modelSource: 'preset', profile: 'deep', startedBy: 'host' })).toBe('local:~/repo codex (preset deep)');
    // Decision 68: one column for a pane whoever started it.
    const pane = { mux: 'herdr', server: 'default', id: 'w1:p1' };
    expect(placementColumn({ machine: 'box-a', self: false, cwd: '~/src/app', pane, hosting: 'pane', harness: { kind: 'claude-code', instance: 'observe' }, startedBy: 'person' })).toBe('box-a:~/src/app claude-code · pane herdr w1:p1');
    expect(placementColumn({ machine: 'box-a', self: false, cwd: '~/src/app', pane, hosting: 'pane', harness: { kind: 'claude-code', instance: 'observe' }, startedBy: 'host' })).toBe('box-a:~/src/app claude-code · pane herdr w1:p1');
    // Not known yet: a question mark, nothing guessed.
    expect(placementColumn({ machine: 'box-b', self: false })).toBe('box-b:?');
  });

  it('the /status line: machine and directory, kind with the instance on that machine, what the harness reported running; a pane, and away; the chosen model and effort not repeated #PL-1', () => {
    expect(whereLine(remote)).toBe('Where: box-a ~/src/app · claude-code (claude)');
    expect(whereLine({ ...remote, modelId: 'claude-x' })).toBe('Where: box-a ~/src/app · claude-code (claude) · running claude-x');
    expect(whereLine({ machine: 'local', self: true, cwd: '~/repo', harness: { kind: 'codex', instance: 'cx' }, model: 'gpt-y', modelSource: 'id', startedBy: 'host' })).toBe('Where: local ~/repo · codex (cx)');
    expect(whereLine({ machine: 'box-a', self: false, state: 'away', cwd: '~/x', harness: { instance: 'observe', kind: 'claude-code' }, modelId: 'model-x', pane: { mux: 'herdr', id: 'w1:p1' }, hosting: 'pane', startedBy: 'person' })).toBe(
      'Where: box-a ~/x · claude-code (observe) · running model-x · in herdr w1:p1 (started by hand) · away',
    );
  });

  it('multiplexer workspace and tab labels render as "workspace › tab" in placementColumn and whereLine when present #SI-1 #OV-8', () => {
    expect(tabPlaceText({ mux: 'herdr', server: 'default', id: 't1', workspaceLabel: 'Core', label: 'API' })).toBe('Core › API');
    expect(tabPlaceText({ mux: 'herdr', server: 'default', id: 't1', workspaceLabel: 'Core' })).toBe('Core');
    expect(tabPlaceText({ mux: 'herdr', server: 'default', id: 't1', label: 'API' })).toBe('API');
    expect(tabPlaceText({ mux: 'herdr', server: 'default', id: 't1' })).toBeUndefined();

    const obs: Placement = {
      machine: 'box-a',
      self: false,
      cwd: '~/src/app',
      pane: { mux: 'herdr', server: 'default', id: 'w1:p1' },
      tab: { mux: 'herdr', server: 'default', id: 't1', pane: 'w1:p1', workspaceId: 'w1', workspaceLabel: 'Core', label: 'API' },
      harness: { kind: 'claude-code', instance: 'observe' },
      hosting: 'pane',
      running: true,
      startedBy: 'person',
    };
    expect(placementColumn(obs)).toBe('box-a:~/src/app claude-code · pane herdr w1:p1 (Core › API)');
    expect(whereLine(obs)).toBe('Where: box-a ~/src/app · claude-code (observe) · in herdr w1:p1 (Core › API) (started by hand)');

    const hostedPane: Placement = {
      machine: 'box-a',
      self: false,
      cwd: '~/src/app',
      pane: { mux: 'herdr', server: 'default', id: 'w1:p3' },
      tab: { mux: 'herdr', server: 'default', id: 't3', pane: 'w1:p3', workspaceId: 'w1', workspaceLabel: 'Release', label: 'Tests' },
      harness: { kind: 'claude-code', instance: '@box-a/cc', target: 'cc' },
      model: 'fast',
      hosting: 'pane',
      running: true,
      startedBy: 'host',
    };
    expect(placementColumn(hostedPane)).toBe('box-a:~/src/app claude-code fast · pane herdr w1:p3 (Release › Tests)');
    expect(whereLine(hostedPane)).toBe('Where: box-a ~/src/app · claude-code (cc) · in herdr w1:p3 (Release › Tests) (started by agents-io)');
  });
});
