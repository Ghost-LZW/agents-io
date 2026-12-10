import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { staticImportGraph } from '@agents-io/testkit';
import { describe, expect, it } from 'vitest';
import { builtinHarnesses, builtinModules } from '../src/bundle.js';
import { isOwnCommand } from '../src/cli.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));

/** What a small command may load: the light entries and the keeper (whose own imports are held to the same). */
function lightOnly(specifier: string): string | undefined {
  const lite = /^@agents-io\/(protocol|kernel|session)\/lite$/.exec(specifier);
  if (lite) return `${root}packages/${lite[1]}/src/lite.ts`;
  if (specifier === '@agents-io/keeper') return `${root}packages/keeper/src/index.ts`;
  return undefined;
}

describe('aio: a small command starts light', () => {
  it('the CLI loads no schema, no gateway and no module before a command runs (only node:, its own files and the light entries)', () => {
    const { files, external } = staticImportGraph(`${root}packages/daemon/src/cli.ts`, lightOnly);
    const heavy = [...external].filter(([spec]) => !spec.startsWith('node:'));
    expect(heavy.map(([spec, from]) => `${spec} (from ${from.slice(root.length)})`)).toEqual([]);
    for (const f of ['bundle.ts', 'defaults.ts', 'host-cmd.ts', 'serve-keeper.ts', 'tenants.ts']) {
      expect(files).not.toContain(`${root}packages/daemon/src/${f}`);
    }
    expect(files.every((f) => existsSync(f))).toBe(true);
  });

  it('no built-in harness kind or feature module adds a command under a name of the CLI\'s own (those are dispatched without loading them)', () => {
    const kinds = builtinHarnesses.kinds.flatMap((k) => Object.keys(builtinHarnesses.get(k)?.cli ?? {}));
    const modules = builtinModules.cliCommands().map((c) => c.name);
    expect(kinds.length + modules.length).toBeGreaterThan(0);
    expect([...kinds, ...modules].filter(isOwnCommand)).toEqual([]);
  });
});
