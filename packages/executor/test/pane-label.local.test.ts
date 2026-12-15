import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExecPaneLabel } from '@agents-io/protocol';
import { Journal, tabKey } from '../src/journal.js';
import type { CloseDeps } from '../src/pane/close.js';
import { PaneHerdr } from '../src/pane/herdr.js';
import { TabLabels } from '../src/pane/label.js';
import { claudeTitle, codexTitle } from '../src/pane/native-title.js';
import { fakeHerdr } from './pane/helpers.js';
import { bid, tmp } from './helpers.js';

const id = bid('n');
const hint: ExecPaneLabel = { t: 'pane.label', bid: id, labelId: 'birth', server: 'work', pane: 'w1:p2', seq: 10, label: 'New label' };

async function fixture(managed = true) {
  const dir = tmp();
  const { exec, state } = fakeHerdr({
    servers: [{ name: 'work', default: false, id: 'initial' }, { name: 'default', default: true, id: 'other' }],
    paneTabs: { 'w1:p2': 'w1:t3' }, shellPid: 101,
  });
  const herdr = new PaneHerdr({ exec });
  const d: CloseDeps = {
    herdr, alive: () => true, proc: () => ({ startSec: 42, command: 'test-harness' }), launched: () => true,
    kill: () => { throw new Error('label changes must never send a signal'); },
  };
  await herdr.tabCreate({ name: 'work', isDefault: false }, { cwd: '/test', label: 'Untitled' });
  const j = Journal.open(dir);
  const address = { bid: id, cid: 'open', server: 'work', pane: 'w1:p2', terminal: 'term-3' };
  j.append({ k: 'tab.done', ...address, serverId: 'initial', tab: 'w1:t3', label: 'Untitled', ...(managed ? { labelId: 'birth' } : {}) });
  j.append({ k: 'launch', ...address, pid: 101, start: 42, uuid: 'conversation', launchId: 'test' });
  const tab = j.tabs.get(tabKey(id, 'open'))!;
  const labels = new TabLabels();
  const mirror = (change = hint, current = () => true, proof = async () => true) =>
    labels.mirror(d, j, tab, change, current, proof);
  return { mirror, state, d, j, tab, dir };
}

describe('owned pane title safeguards', () => {
  it.each(['server', 'pane', 'split', 'process', 'start', 'native', 'exited', 'renamed', 'explicit', 'moved', 'retired', 'secret'])(
    'leaves a changed or unowned %s alone', async why => {
      const { d, j, mirror, state, tab } = await fixture(why !== 'explicit');
      try {
        if (why === 'server') state.servers[0]!.id = 'different';
        if (why === 'pane') state.terminals['term-3'] = 'w1:p9';
        if (why === 'split') {
          state.terminals['term-4'] = 'w1:p8';
          state.paneTabs!['w1:p8'] = 'w1:t3';
        }
        if (why === 'process') state.shellPid = 202;
        if (why === 'start') d.proc = () => ({ startSec: 99, command: 'test-harness' });
        if (why === 'exited') state.exited.add('w1:p2');
        if (why === 'renamed') state.tabs[0]!.label = ' Untitled ';
        if (why === 'moved') j.append({ k: 'tab.moved', bid: id, cid: 'open', pane: hint.pane, terminal: 'elsewhere' });
        let current = true;
        await mirror(why === 'secret' ? { ...hint, label: 'password=example' } : hint, () => current, async () => {
          if (why === 'retired') current = false;
          return why !== 'native';
        });
        expect(state.verbs).not.toContain('tab rename');
        expect(state.tabs[0]?.label).toBe(why === 'renamed' ? ' Untitled ' : 'Untitled');
        if (['explicit', 'renamed', 'moved', 'server', 'pane', 'split'].includes(why)) expect(tab.labelId).toBeUndefined();
      } finally {
        j.close();
      }
    });

  it('supersedes an in-flight read, serializes the newer write and never repeats a stale or same label', async () => {
    const { d, j, mirror, state, tab } = await fixture();
    try {
      let next: Promise<void> | undefined;
      await mirror(hint, () => true, async () => {
        next = mirror({ ...hint, seq: 12, label: 'Owner choice' });
        return true;
      });
      await next;
      const reads = d.herdr.calls.length;
      await mirror({ ...hint, seq: 11 });
      await mirror({ ...hint, seq: 12 });
      await mirror({ ...hint, seq: 13, label: 'Owner choice' });
      expect(d.herdr.calls).toHaveLength(reads);
      expect(tab.labelSeq).toBe(13);
      expect(state.tabs[0]?.label).toBe('Owner choice');
      expect(d.herdr.calls.filter(c => c.includes('rename'))).toEqual([['--session', 'work', 'tab', 'rename', 'w1:t3', 'Owner choice']]);
    } finally {
      j.close();
    }
  });

  it('does not reacquire a tab externally customized and changed back, even after journal replay', async () => {
    const { j, mirror, state, dir } = await fixture();
    state.tabs[0]!.label = 'My own label';
    try { await mirror(); } finally { j.close(); }
    state.tabs[0]!.label = 'Untitled';
    const again = Journal.open(dir);
    try {
      expect(again.tabs.get(tabKey(id, 'open'))?.labelId).toBeUndefined();
      expect(state.verbs).not.toContain('tab rename');
    } finally { again.close(); }
  });

  it('filters default names and executable lines before a native name can take precedence', () => {
    const title = (customTitle: string) => claudeTitle({ type: 'custom-title', sessionId: 'ours', customTitle }, 'ours');
    for (const line of ['Claude Code', 'OpenAI Codex', 'Antigravity CLI', 'codex resume 1234', 'claude review', 'opencode run test']) {
      expect(title(line), line).toBeUndefined();
    }
    expect(title('Claude Code startup time')).toEqual({ title: 'Claude Code startup time', custom: true });
  });

  it('reads only the bound Codex thread name in the rollout home and rejects status and body text', async () => {
    const home = tmp();
    const elsewhere = tmp();
    mkdirSync(join(home, 'sessions'));
    const path = join(home, 'sessions', 'rollout.jsonl');
    const index = join(home, 'session_index.jsonl');
    const row = (id: string, thread_name: string) => JSON.stringify({ id, thread_name }) + '\n';
    writeFileSync(path, JSON.stringify({ text: 'private body' }));
    writeFileSync(join(elsewhere, 'session_index.jsonl'), row('ours', 'Wrong home'));
    writeFileSync(index, row('ours', 'Older title') + row('ours', 'Settled heading') + row('other', 'Wrong session'));
    expect(await codexTitle([elsewhere, home], path, 'ours')).toBe('Settled heading');
    expect(await codexTitle([elsewhere], path, 'ours')).toBeUndefined();
    writeFileSync(index, row('ours', 'Working…'));
    expect(await codexTitle([home], path, 'ours')).toBeUndefined();
    writeFileSync(index, row('ours', 'OpenAI Codex'));
    expect(await codexTitle([home], path, 'ours')).toBeUndefined();
    writeFileSync(index, row('ours', 'please check Codex'));
    expect(await codexTitle([home], path, 'ours')).toBe('please check Codex');
  });
});

it('relinquishes a tab on conflicting live metadata or a change of native conversation', async () => {
  const { d, j, state, tab, mirror } = await fixture();
  try {
    d.herdr.panes = async () => [{ pane: hint.pane, terminal: 'term-3', tab: 'w1:t3', tabLabel: 'Someone else' }];
    await mirror();
    expect(tab.labelId).toBeUndefined();
    expect(state.verbs).not.toContain('tab rename');
    const key = { bid: id, cid: 'next' };
    j.append({ k: 'tab.done', ...key, server: 'work', tab: 'w1:t5', pane: 'w1:p6', terminal: 'term-6', label: 'Untitled', labelId: 'another-id' });
    j.append({ k: 'pane.native', ...key, uuid: 'original' });
    expect(j.tabs.get(tabKey(id, 'next'))?.labelId).toBe('another-id');
    j.append({ k: 'pane.native', ...key, uuid: 'new-conversation' });
    expect(j.tabs.get(tabKey(id, 'next'))?.labelId).toBeUndefined();
  } finally {
    j.close();
  }
});
