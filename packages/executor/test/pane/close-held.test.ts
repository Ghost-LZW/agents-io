import { describe, expect, it } from 'vitest';
import { PaneHerdr } from '../../src/pane/herdr.js';
import { closeHeldPane, type CloseDeps, type CloseTarget } from '../../src/pane/close.js';
import { fakeHerdr, type FakeHerdrState } from './helpers.js';

/*
 * A retire's or an archive's tab step for a terminal a person opened (decision 85): once its agent
 * ended, the pane (and with it its tab) closes only when nothing else is in it.
 */

const SHELL = 4100;
const AGENT = 4101;

function deps(state: Partial<FakeHerdrState>, o: { alive?: number[]; kids?: number[] | undefined; noChildren?: boolean } = {}): { d: CloseDeps; f: FakeHerdrState } {
  const f = fakeHerdr({ terminals: { 'term-hand': 'w2:p7' }, paneTabs: { 'w2:p7': 'w2:t1' }, paneProc: { 'w2:p7': { shell: SHELL } }, ...state });
  const d: CloseDeps = {
    herdr: new PaneHerdr({ exec: f.exec }),
    alive: (pid) => (o.alive ?? []).includes(pid),
    proc: () => undefined,
    launched: () => false,
    kill: () => undefined,
    ...(o.noChildren ? {} : { children: async () => ('kids' in o ? o.kids : []) }),
  };
  return { d, f: f.state };
}

const held: CloseTarget = { bid: 'b_1', cid: `held:${AGENT}:300`, server: 'default', pane: 'w2:p7', terminal: 'term-hand', tab: '', pid: AGENT, start: 300, held: true };

describe('closeHeldPane (decision 85)', () => {
  it('closes the pane when its tab holds nothing else and its shell is back at its prompt with no job #PL-9', async () => {
    const { d, f } = deps({});
    expect(await closeHeldPane(d, held)).toEqual({ result: 'closed', pane: 'w2:p7' });
    expect(f.closed).toEqual(['w2:p7']);
  });

  it('never closes a pane shared with other work: another pane in its tab, a job under its shell, another program in its foreground, the agent still running, or a tab herdr does not name #PL-9', async () => {
    const other = deps({ terminals: { 'term-hand': 'w2:p7', 'term-2': 'w2:p8' }, paneTabs: { 'w2:p7': 'w2:t1', 'w2:p8': 'w2:t1' } });
    expect(await closeHeldPane(other.d, held)).toMatchObject({ result: 'kept', why: 'its tab holds other panes' });
    const job = deps({}, { kids: [5000] });
    expect(await closeHeldPane(job.d, held)).toMatchObject({ result: 'kept', why: 'its shell still runs a process' });
    const fg = deps({ paneProc: { 'w2:p7': { shell: SHELL, fg: 5001 } } });
    expect(await closeHeldPane(fg.d, held)).toMatchObject({ result: 'kept', why: 'another program runs in its foreground' });
    const alive = deps({}, { alive: [AGENT] });
    expect(await closeHeldPane(alive.d, held)).toMatchObject({ result: 'kept', why: 'the agent still runs there' });
    const untabbed = deps({ paneTabs: {} });
    expect(await closeHeldPane(untabbed.d, held)).toMatchObject({ result: 'kept', why: 'herdr does not say which tab it is in' });
    const unread = deps({}, { kids: undefined });
    expect(await closeHeldPane(unread.d, held)).toMatchObject({ result: 'kept' });
    const noKids = deps({}, { noChildren: true });
    expect(await closeHeldPane(noKids.d, held)).toMatchObject({ result: 'kept' });
    for (const x of [other, job, fg, alive, untabbed, unread, noKids]) expect(x.f.closed).toEqual([]);
  });

  it('a pane that went with its agent is closed already; one herdr says exited is closed; a pane in another tab with the same id but another terminal is never touched #PL-9', async () => {
    const gone = deps({ terminals: {} });
    expect(await closeHeldPane(gone.d, held)).toEqual({ result: 'closed', pane: 'w2:p7' });
    expect(gone.f.closed).toEqual([]);
    const exited = deps({ exited: new Set(['w2:p7']), paneProc: {} }, { kids: [1] });
    expect(await closeHeldPane(exited.d, held)).toEqual({ result: 'closed', pane: 'w2:p7' });
    expect(exited.f.closed).toEqual(['w2:p7']);
    const renumbered = deps({ terminals: { 'term-other': 'w2:p7' } });
    expect(await closeHeldPane(renumbered.d, held)).toEqual({ result: 'closed', pane: 'w2:p7' });
    expect(renumbered.f.closed).toEqual([]);
  });

  it('only a held terminal in a herdr pane #PL-9', async () => {
    const { d, f } = deps({});
    const { held: _held, ...plain } = held;
    expect(await closeHeldPane(d, plain)).toMatchObject({ result: 'kept' });
    expect(await closeHeldPane(d, { ...held, pane: '' })).toMatchObject({ result: 'kept' });
    expect(f.closed).toEqual([]);
  });
});
