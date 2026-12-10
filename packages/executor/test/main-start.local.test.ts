import { fileURLToPath } from 'node:url';
import { staticImportGraph } from '@agents-io/testkit';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../..', import.meta.url));

describe('aio-exec and the executor\'s aio: a small command starts light', () => {
  it('main loads no harness, no config schema and no protocol schema before a command runs (only node:, its own light files, the keeper and the light protocol)', () => {
    const { files, external } = staticImportGraph(`${root}packages/executor/src/main.ts`, (spec) => {
      if (spec === '@agents-io/protocol/lite') return `${root}packages/protocol/src/lite.ts`;
      if (spec === '@agents-io/keeper') return `${root}packages/keeper/src/index.ts`;
      return undefined;
    });
    const heavy = [...external].filter(([spec]) => !spec.startsWith('node:'));
    expect(heavy.map(([spec, from]) => `${spec} (from ${from.slice(root.length)})`)).toEqual([]);
    for (const f of ['executor.ts', 'config.ts', 'join.ts', 'serve-keeper.ts', 'agent-tools.ts']) {
      expect(files).not.toContain(`${root}packages/executor/src/${f}`);
    }
  });
});
