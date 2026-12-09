import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawnTracked } from '../../../src/procs.ts';

const stubborn = fileURLToPath(new URL('./stubborn.mjs', import.meta.url));

/** Starts `stubborn.mjs` with `spawnTracked`; resolves with it and its detached grandchild's pid. */
export async function startStubborn(): Promise<{ child: ChildProcess; grandchild: number }> {
  const child = spawnTracked(process.execPath, [stubborn], { stdio: ['ignore', 'pipe', 'inherit'] });
  const grandchild = await new Promise<number>((resolve, reject) => {
    let out = '';
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      const m = /GRANDCHILD (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    child.once('exit', (code) => reject(new Error(`stubborn.mjs exited (${code}) before its grandchild ran`)));
  });
  return { child, grandchild };
}
