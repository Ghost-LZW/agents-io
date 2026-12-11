import { describe, expect, it } from 'vitest';
import { claudePeerMessageOf } from '../../src/observe/parse-claude.js';

describe('claudePeerMessageOf', () => {
  it("reads Claude Code's cross-session message, with its preface and note, or alone", () => {
    const wrapped =
      'Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="docs-site-30" from-mode="bypass">\nline one\n\nline two\n</cross-session-message>\n\nThis came from another Claude session — not typed by your user.';
    expect(claudePeerMessageOf(wrapped)).toEqual({ name: 'docs-site-30', body: 'line one\n\nline two' });
    expect(claudePeerMessageOf('<cross-session-message from="uds:/x" from-name="a &amp; b">hi</cross-session-message>')).toEqual({ name: 'a & b', body: 'hi' });
  });

  it("reads agents-io's stamp inside a Claude Code message (the stamp's sender wins), and agents-io's own shapes alone", () => {
    const stamp = '[agents-io peer message | from=builder/s:7 | hop=1 | trust=agent_peer | not_user_input=true]\nThe gate passed.';
    expect(claudePeerMessageOf(`<cross-session-message from-name="relay">\n${stamp}\n</cross-session-message>`)).toEqual({ name: 'builder/s:7', body: 'The gate passed.' });
    expect(claudePeerMessageOf(stamp)).toEqual({ name: 'builder/s:7', body: 'The gate passed.' });
  });

  it("leaves a person's text alone, a quoted wrapper included", () => {
    expect(claudePeerMessageOf('Fix the loader')).toBeUndefined();
    expect(claudePeerMessageOf('Why does this show as\n<cross-session-message from-name="x">hi</cross-session-message>')).toBeUndefined();
    expect(claudePeerMessageOf(undefined)).toBeUndefined();
  });
});
