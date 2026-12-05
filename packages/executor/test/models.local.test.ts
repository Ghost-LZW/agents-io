import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid } from '@agents-io/protocol';
import { readConfigFile, splitCommand } from '../src/config.js';
import { runExecutor } from '../src/executor.js';
import { main } from '../src/main.js';
import { FakeHost, bid, calls, fakeHarness, loader, quietLog, setup, tmp } from './helpers.js';

/*
 * Feature paths of the model source on an executor (docs/design/session-placement §2.3): a harness
 * that takes a resolved model on a process of its own (`modelLaunch: 'own-process'`, Codex over
 * stdio), and `aio exec models` writing the owner's resolver into this machine's config.
 */

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => undefined);
  cleanup = [];
});

function stub(resolved: unknown) {
  const dir = tmp('aio-resolver-stub-');
  writeFileSync(join(dir, 'stub.mjs'), `const [cmd] = process.argv.slice(2);\nprocess.stdout.write(JSON.stringify(cmd === 'list' ? [{ name: 'gw', harness: 'bridge' }] : ${JSON.stringify(resolved)}));\n`);
  return { list: [process.execPath, join(dir, 'stub.mjs'), 'list'], resolve: [process.execPath, join(dir, 'stub.mjs'), 'resolve', '{name}'] };
}

describe('model names on an executor', () => {
  it("own-process: a binding with a resolved model gets a harness process of its own, with the model's variables and allowlisted arguments; it ends with the binding", async () => {
    const host = new FakeHost();
    cleanup.push(() => host.close());
    const url = await host.ready();
    const declares = { modelLaunch: 'own-process', modelArgs: [{ flag: '-c', key: 'model_x', to: 'launch' }] };
    const s = setup(url, { models: stub({ harness: 'bridge', env: { FOO: 'from-resolver' }, args: ['-c', 'model_x=1'] }) });
    const cfg = JSON.parse(readFileSync(s.configPath, 'utf8'));
    cfg.harnesses.fake = { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: s.record, DECLARES: JSON.stringify(declares) } };
    writeFileSync(s.configPath, JSON.stringify(cfg));
    const exec = await runExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(), timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 } });
    cleanup.push(() => exec.stop());
    await host.hello();
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
    const B = bid('o');
    expect(await host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'fake', run: { harness: 'h', model: 'm', profile: 'default' }, namedModel: 'gw' })).toMatchObject({ ok: true });
    const open = calls(s.record).find((c) => c.call === 'open')!;
    const own = calls(s.record).find((c) => c.call === 'start' && c.pid === open.pid)!;
    expect(own).toMatchObject({ foo: 'from-resolver' });
    expect(own.argv.slice(-2)).toEqual(['-c', 'model_x=1']);
    // Its env went into that process, not into the open.
    expect(open.env).toBeUndefined();
    expect(await host.cmd({ cid: execCid.close(B, 1, 1), n: 2, op: 'close', bid: B, gen: 1, he: 1, reason: 'done' })).toMatchObject({ ok: true });
    await host.waitFor(() => calls(s.record).some((c) => c.call === 'exit' && c.pid === open.pid));
  });

  it('aio exec models set writes the commands into the config (0600), as argv split without a shell; show prints them; clear removes them', async () => {
    const s = setup('ws://127.0.0.1:1/executor');
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => (out.push(String(c)), true)) as typeof process.stdout.write;
    try {
      expect(await main(['models', 'set', '--list', "catalog list --json", '--resolve', "catalog 'resolve it' {name} --json", '--timeout', '3000', '--config', s.configPath])).toBe(0);
      expect(readConfigFile(s.configPath).models).toEqual({ list: ['catalog', 'list', '--json'], resolve: ['catalog', 'resolve it', '{name}', '--json'], timeoutMs: 3000 });
      expect(statSync(s.configPath).mode & 0o777).toBe(0o600);
      expect(await main(['models', '--config', s.configPath])).toBe(0);
      expect(out.join('')).toContain("resolve: catalog 'resolve it' {name} --json");
      // A resolve without {name}, or a timeout past the query deadline, is refused and nothing is written.
      expect(await main(['models', 'set', '--list', 'c', '--resolve', 'c', '--config', s.configPath])).toBe(1);
      expect(await main(['models', 'set', '--list', 'c', '--resolve', 'c {name}', '--timeout', '20000', '--config', s.configPath])).toBe(1);
      expect(readConfigFile(s.configPath).models?.timeoutMs).toBe(3000);
      expect(await main(['models', 'clear', '--config', s.configPath])).toBe(0);
      expect(readConfigFile(s.configPath).models).toBeUndefined();
    } finally {
      process.stdout.write = write;
    }
    expect(splitCommand(`a "b c" 'd e' f\\ g`)).toEqual(['a', 'b c', 'd e', 'f g']);
  });
});
