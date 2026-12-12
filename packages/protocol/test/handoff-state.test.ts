import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handoffStateOf, readHandoffState, retireAnswerLine, retireParkFields } from '../src/index.js';

const OPEN = `---
workstream: pets
status: open
updated: 2026-12-12
---

## Landed
- picked the feeder

## Left, in order
1. wire it
2. test it

## Waiting on the owner
- buy the feeder (recommended: the cheaper one)
`;

const CLOSED = `---
workstream: docs
status: closed
---

## Landed
- README

## Left, in order
Nothing.

## Waiting on the owner
- none
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('a handoff file says whether work is left (session.retire.park) #PL-14', () => {
  it('open: a status not closed, or items under Left or Waiting on the owner; closed otherwise; unread when not a handoff #PL-14', () => {
    expect(handoffStateOf(OPEN)).toEqual({ state: 'open', status: 'open', left: ['wire it', 'test it'], waiting: ['buy the feeder (recommended: the cheaper one)'] });
    expect(handoffStateOf(CLOSED)).toEqual({ state: 'closed', status: 'closed' });
    expect(handoffStateOf(CLOSED.replace('status: closed', 'status: blocked on owner'))).toMatchObject({ state: 'open', status: 'blocked on owner' });
    // Closed in its front matter, yet something is left: open.
    expect(handoffStateOf(CLOSED.replace('Nothing.', '- release it'))).toMatchObject({ state: 'open', left: ['release it'] });
    expect(handoffStateOf('# Notes\n\nsome text\n')).toMatchObject({ state: 'unread' });
  });

  it('reads a repo:path@commit pointer at that commit, a path, and says why it cannot #PL-14', () => {
    const root = mkdtempSync(join(tmpdir(), 'aio-handoff-'));
    dirs.push(root);
    const repo = join(root, 'handoffs');
    mkdirSync(repo);
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' }).trim();
    git('init', '-q');
    writeFileSync(join(repo, 'pets.md'), OPEN);
    git('add', 'pets.md');
    git('commit', '-qm', 'open');
    const openAt = git('rev-parse', '--short', 'HEAD');
    writeFileSync(join(repo, 'pets.md'), CLOSED);
    git('commit', '-qam', 'closed');
    const env = { AIO_HANDOFF_REPOS: root };
    expect(readHandoffState(`handoffs:pets.md@${openAt}`, { env })).toMatchObject({ state: 'open' });
    expect(readHandoffState('handoffs:pets.md', { env })).toMatchObject({ state: 'closed' });
    expect(readHandoffState(join(repo, 'pets.md'), { env })).toMatchObject({ state: 'closed' });
    expect(readHandoffState('pets.md', { cwd: repo, env })).toMatchObject({ state: 'closed' });
    expect(readHandoffState(`${join(repo, 'pets.md')}@${openAt}`, { env })).toMatchObject({ state: 'open' });
    expect(readHandoffState('nowhere:pets.md', { env })).toMatchObject({ state: 'unread', why: expect.stringContaining('no repository nowhere') });
    expect(readHandoffState('handoffs:gone.md', { env })).toMatchObject({ state: 'unread', why: expect.stringContaining('no such file') });
  });

  it('the options, and the line the agent gets says which happened #PL-14', () => {
    expect(() => retireParkFields({ done: true, park: 'x' })).toThrow(/not both/);
    expect(() => retireParkFields({ waitsOn: 'owner' })).toThrow(/goes with --park/);
    expect(() => retireParkFields({ park: 'x', waitsOn: 'someone' })).toThrow(/owner or event/);
    expect(retireParkFields({ park: 'a reply', waitsOn: 'event' })).toEqual({ park: 'a reply', waitsOn: 'event' });
    const handoff = { to: 'owner', basis: 'upstream' as const, delivery: 'inbox' as const };
    expect(retireAnswerLine({ sessionKey: 's:a', state: 'retired', handoff, archivedAt: 1 })).toBe("retired s:a (done): handoff in the owner's inbox; archived");
    expect(
      retireAnswerLine({ sessionKey: 's:a', state: 'parked', handoff, parked: { at: 1, line: 'l', waitsOn: 'owner', what: 'the purchase', because: 'handoff_open', letterId: 'x' } }),
    ).toBe(
      "parked s:a (its handoff is open: work is left): not archived, waits on the owner: the purchase; a letter is in the owner's inbox; the owner's reply or the event resumes this conversation. If nothing is left after all: close the handoff, then aio retire --done",
    );
  });
});
