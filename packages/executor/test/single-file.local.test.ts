import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { keepAlive } from '../src/link.js';
import { loader, root } from './helpers.js';

/*
 * The executor ships as one compiled file (docs/design/executor-packaging §3): no node_modules next
 * to it, and its entry's argv[1] and import.meta.url are paths inside the binary. These run under
 * Node and keep the sources fit for that build; CI's executor-binary job runs the binary itself.
 */

/** The sources bundled into the binary: the executor and every workspace package it reaches. */
const GRAPH = ['packages/executor/src', 'packages/keeper/src', 'packages/protocol/src', 'harness/acp/src', 'harness/claude-code/src', 'harness/codex/src', 'harness/jsonl-bridge/src'];

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (/\.(ts|mts|js|mjs)$/.test(name) && !name.endsWith('.d.ts')) yield p;
  }
}

describe('fit for a single-file build', () => {
  it('every dynamic import names a literal module, and nothing resolves files next to the sources', () => {
    const found: string[] = [];
    for (const dir of GRAPH) {
      for (const file of sources(join(root, dir))) {
        const rel = relative(root, file);
        readFileSync(file, 'utf8')
          .split('\n')
          .forEach((line, i) => {
            const at = `${rel}:${i + 1}: ${line.trim()}`;
            // A computed specifier is not bundled: the harness kinds are a map of literal imports (config.ts KINDS).
            if (/(^|[^\w.$])import\(\s*[^'")\s]/.test(line)) found.push(`computed import(): ${at}`);
            if (/\bcreateRequire\(|\brequire\.resolve\(/.test(line)) found.push(`resolves a package on disk: ${at}`);
            if (/import\.meta\.(dirname|filename)\b|\b__dirname\b|\b__filename\b/.test(line)) found.push(`a source-relative path: ${at}`);
            // main.ts compares it with argv[1] to know it is the entry; anywhere else it would point inside the binary.
            if (/import\.meta\.url/.test(line) && rel !== join('packages', 'executor', 'src', 'main.ts')) found.push(`import.meta.url: ${at}`);
          });
      }
    }
    expect(found).toEqual([]);
  });

  it('main.ts loaded with an argv[1] that is no file (a compiled binary\'s) neither throws nor runs', () => {
    const main = pathToFileURL(join(root, 'packages', 'executor', 'src', 'main.ts')).href;
    const code = `process.argv[1] = '/$bunfs/root/aio-exec'; await import(${JSON.stringify(main)}); process.stdout.write('loaded');`;
    const r = spawnSync(process.execPath, [...loader, '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30_000 });
    expect([r.status, r.stdout, r.stderr]).toEqual([0, 'loaded', '']);
  });

  it('keepAlive: an upgrade response without a socket (bun) is no error', () => {
    expect(() => keepAlive({ socket: null })).not.toThrow();
    expect(() => keepAlive({})).not.toThrow();
    const calls: unknown[][] = [];
    keepAlive({ socket: { setKeepAlive: (...a: unknown[]) => void calls.push(a) } });
    expect(calls).toEqual([[true, 15_000]]);
  });
});
