import { describe, expect, it } from 'vitest';
import { automaticTitleFor, sessionTabLabel, UNTITLED_TAB } from '../src/index.js';

// A core-only fixture. The daemon and executor exercise the actual registered modules.
const automaticTitle = automaticTitleFor([
  { defaults: { skillDirs: [{ program: 'codex', subdir: 'skills' }] } },
  { declares: { displayName: 'Claude Code' } },
]);

describe('standalone title candidates', () => {
  it('uses only the first meaningful human heading, with deterministic Unicode bounds #SI-2', () => {
    expect(automaticTitle(' \n[Image #1]  Make  the  list faster\nprivate second line')).toBe('Make the list faster');
    expect(automaticTitle('为什么搜索很慢？')).toBe('为什么搜索很慢？');
    expect(automaticTitle('プレビューの遅延を調べる')).toBe('プレビューの遅延を調べる');
    expect(automaticTitle('a'.repeat(78) + '🍎long')).toBe('a'.repeat(78) + '…');
    expect(sessionTabLabel('b'.repeat(38) + '🍎long')).toBe('b'.repeat(38) + '…');
    expect(automaticTitle('Fix the release pipeline', 'assistant', true)).toBe('Fix the release pipeline');
    expect(automaticTitle('assistant', 'Assistant', true)).toBeUndefined();
    expect(automaticTitle(' CUSTOM-NAME ', 'custom-name')).toBeUndefined();
    expect(sessionTabLabel('xm')).toBe('xm');
    expect(sessionTabLabel(UNTITLED_TAB)).toBe('Untitled');
  });

  it('never falls through an unsafe first line to a transcript, setup text, command or spinner #SI-2', () => {
    for (const raw of [
      'You are the reviewer', '# AGENTS.md instructions', '# Task: launch-17', 'Role: helper',
      '你是代码助手', 'あなたは開発者', 'Read /tmp/job.md', 'follow TASK.md', 'Read ./private.md',
      'git status', 'cd /tmp && run', 'codex resume 1234', 'env TEST=123', '/compact', 'bash -lc echo',
      'ssh user@server', 'echo do not display', 'x --args hello', 'agent@host:~$', '[Pasted text #1 +20 lines]',
      'User: pasted', '[assistant] pasted', '{"role":"user"}', '<system-reminder>', '### System prompt: do this',
      '⠋ Thinking', '• Working (3s • esc to interrupt)', 'Loading…', 'Waiting for input', 'Untitled', 'Claude Code',
    ]) {
      expect(automaticTitle(raw), raw).toBeUndefined();
      if (!raw.startsWith('[Pasted')) expect(automaticTitle(raw + '\nprivate body'), raw).toBeUndefined();
    }
    expect(automaticTitle('Heading\nBody', 'agent', true)).toBeUndefined();
  });

  it('rejects likely secrets before clipping either a name or a tab label #SI-2', () => {
    for (const raw of ['password=made-up', 'API key is sample', 'Bearer example-value', 'use https://person:example@invalid/',
      'Do not show ' + 'a'.repeat(100) + ' TOKEN: example', 'key sk-fake', 'explain \u001b[31mred', '密码：示例']) {
      expect(automaticTitle(raw)).toBeUndefined();
      expect(sessionTabLabel(raw)).toBeUndefined();
    }
    expect(sessionTabLabel('--focus')).toBeUndefined();
  });

  it('matches whole default names and command tokens, keeping ordinary topics and explicit labels #SI-2', () => {
    const title = automaticTitleFor([{
      declares: { displayName: 'Sample Assistant' },
      defaults: { skillDirs: [{ program: 'sample', subdir: 'skills' }], titleAliases: { programs: ['sample-cli'], names: ['Sample Tool'] } },
    }]);
    for (const line of ['SAMPLE', 'Sample   Assistant', 'sample TOOL', 'sample hello', 'sample-cli run test',
      'Sample ReSuMe 1234', 'prepare;sample exec test', 'sample|cat', 'prepare && sample-cli', 'command sample hello',
      '"sample-cli" review', 'Sample.EXE review', 'sample>output']) {
      expect(title(line + '\nprivate body'), line).toBeUndefined();
      expect(title(line, undefined, true), line).toBeUndefined();
    }
    for (const line of ['Roadmap', 'Source Code', 'sampled requests', 'Sample Assistant settings', 'please check Codex',
      'Codex configuration', '请检查 Codex 的日志', 'Codex 为什么会超时？']) {
      expect(automaticTitle(line), line).toBe(line);
      expect(title(line, undefined, true), line).toBe(line);
    }
    expect(sessionTabLabel('Sample Assistant')).toBe('Sample Assistant');
    expect(sessionTabLabel('sample exec test')).toBe('sample exec test');
  });
});

it('distinguishes worker messages, terminal controls and shell actions from ordinary requests #SI-2', () => {
  for (const line of [
    '[agents-io wake: 1 item]', '[from worker] changed files', 'Worker task: title',
    'You have been assigned a branch', 'Follow these instructions carefully', '# Brief for the worker',
    '请阅读 /tmp/task.md', '❯ npm install', 'make test', 'find . -name file', 'kill 123',
    'Reconnecting…', '◒ Something', 'example_key_0123456789abcdef', String.raw`\x1b[31mnoise`,
  ]) expect(automaticTitle(line), line).toBeUndefined();
  expect(automaticTitle('Explain basic caching\rprivate transcript')).toBe('Explain basic caching');
  expect(automaticTitle('Question\u2028transcript')).toBe('Question');
  for (const line of ['make this dialog shorter', 'find the source of the delay', 'Git merge conflicts']) {
    expect(automaticTitle(line)).toBe(line);
  }
});
