import { describe, expect, it } from 'vitest';
import { titleLine } from '../src/title-line.js';

describe('titleLine', () => {
  it('drops the harness placeholders and the spaces they leave (the live example)', () => {
    expect(titleLine('现在[Image #1] 新建agent 的逻辑还是非常令人迷惑的')).toBe('现在 新建agent 的逻辑还是非常令人迷惑的');
    expect(titleLine('Fix this [Image #12] and [Pasted text #3 +40 lines] now')).toBe('Fix this and now');
    expect(titleLine('[Pasted text #1] look [Pasted text #2 +1 line]')).toBe('look');
    expect(titleLine('Codex [Pasted Content 1200 chars] paste')).toBe('Codex paste');
  });

  it('skips a line left empty and keeps brackets that are not placeholders', () => {
    expect(titleLine('[Image #1]\n  second line')).toBe('second line');
    expect(titleLine('[Image #1] [Pasted text #2 +3 lines]')).toBeUndefined();
    expect(titleLine('[1 image] [Image] [image #1] [WIP] x')).toBe('[1 image] [Image] [image #1] [WIP] x');
  });

  it('cuts to the length asked', () => {
    expect(titleLine(`[Image #1] ${'a'.repeat(100)}`)).toBe(`${'a'.repeat(79)}…`);
    expect(titleLine('abcdef', 4)).toBe('abc…');
  });
});
