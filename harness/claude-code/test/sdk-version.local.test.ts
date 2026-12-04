import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CLAUDE_AGENT_SDK_VERSION, readSdkVersion } from '../src/adapter.js';

/*
 * The SDK version the probe reports is a constant (a single-file executor build has no
 * node_modules to read it from, docs/design/executor-packaging §3 #2). It must be the version this
 * package pins and the one installed: bump the three together.
 */

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const SDK = '@anthropic-ai/claude-agent-sdk';

describe('the baked Claude Agent SDK version', () => {
  it('is the exact version package.json pins', () => {
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(pkg.dependencies[SDK]).toBe(CLAUDE_AGENT_SDK_VERSION);
  });

  it('is the version installed, and what the probe reads, without touching node_modules', () => {
    const entry = createRequire(join(pkgDir, 'package.json')).resolve(SDK);
    let dir = dirname(entry);
    // The SDK's entry may sit below its package root: walk up to the package.json naming it.
    for (;;) {
      try {
        const m = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version: string };
        if (m.name === SDK) {
          expect(m.version).toBe(CLAUDE_AGENT_SDK_VERSION);
          break;
        }
      } catch {
        // no package.json here
      }
      const up = dirname(dir);
      if (up === dir) throw new Error(`no package.json of ${SDK} above ${entry}`);
      dir = up;
    }
    expect(readSdkVersion()).toBe(CLAUDE_AGENT_SDK_VERSION);
  });
});
