import { describe, expect, it } from 'vitest';
import { formatListenLine, formatListenSystemInput, type ListenItem } from '../src/index.js';
import { peerBodyOf, peerMessageOf } from '../src/peer-message.js';

const item = (over: Partial<ListenItem>): ListenItem =>
  ({ id: 'li_1', target: 'b/s:1', kind: 'tell', expect: 'none', from: 'a/s:1', summary: 'build is green', createdAt: 0, state: 'pending', ...over }) as ListenItem;

describe('peerMessageOf', () => {
  it("reads Claude Code's cross-session message, with its preface and note, or alone", () => {
    const wrapped =
      'Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="docs-site-30" from-mode="bypass">\nline one\n\nline two\n</cross-session-message>\n\nThis came from another Claude session — not typed by your user.';
    expect(peerMessageOf(wrapped)).toEqual({ name: 'docs-site-30', body: 'line one\n\nline two' });
    expect(peerMessageOf('<cross-session-message from="uds:/x" from-name="a &amp; b">hi</cross-session-message>')).toEqual({ name: 'a & b', body: 'hi' });
  });

  it("reads agents-io's stamp, also inside a Claude Code message (the stamp's sender wins)", () => {
    const stamp = '[agents-io peer message | from=builder/s:7 | hop=1 | trust=agent_peer | not_user_input=true]\nThe gate passed.';
    expect(peerMessageOf(stamp)).toEqual({ name: 'builder/s:7', body: 'The gate passed.' });
    expect(peerMessageOf(`<cross-session-message from-name="relay">\n${stamp}\n</cross-session-message>`)).toEqual({ name: 'builder/s:7', body: 'The gate passed.' });
    expect(peerBodyOf(stamp, 'relay')).toEqual({ name: 'builder/s:7', body: 'The gate passed.' });
    expect(peerBodyOf(' plain words ', 'docs-site-30')).toEqual({ name: 'docs-site-30', body: 'plain words' });
  });

  it("reads agents-io's wake input and wake line as their producers write them", () => {
    expect(peerMessageOf(formatListenSystemInput([item({ body: 'first\nsecond' })]))).toEqual({ name: 'a/s:1', body: 'first\nsecond' });
    expect(peerMessageOf(formatListenSystemInput([item({}), item({ id: 'li_2', summary: 'and docs too' })]))).toEqual({ name: 'a/s:1', body: 'build is green\n\nand docs too' });
    expect(peerMessageOf(formatListenSystemInput([item({}), item({ id: 'li_2', from: 'c/s:2', kind: 'ask', expect: 'reply', summary: 'ready?' })]))).toEqual({ body: 'a/s:1: build is green\n\nc/s:2: ready?' });
    expect(peerMessageOf(formatListenLine([item({})]))).toEqual({ name: 'a/s:1', body: 'build is green' });
    // A timer's wake is not a message from an agent.
    expect(peerMessageOf(formatListenSystemInput([item({ kind: 'timer', from: 'timer' })]))).toBeUndefined();
  });

  it("leaves a person's text alone, a quoted wrapper included", () => {
    expect(peerMessageOf('Fix the loader')).toBeUndefined();
    expect(peerMessageOf('Why does this show as\n<cross-session-message from-name="x">hi</cross-session-message>')).toBeUndefined();
    expect(peerMessageOf('see [agents-io peer message | from=x]\nhi')).toBeUndefined();
    expect(peerMessageOf(undefined)).toBeUndefined();
  });
});
