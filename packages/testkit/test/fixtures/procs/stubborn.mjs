// A child that ignores SIGTERM and leaves a detached grandchild (its own process group, stdio
// ignored, SIGTERM ignored too) behind it: what a keeper, an executor or a fixture server does.
// Prints `GRANDCHILD <pid>` once the grandchild runs.
import { spawn } from 'node:child_process';

process.on('SIGTERM', () => {});
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 60_000);"], {
  detached: true,
  stdio: 'ignore',
  env: process.env,
});
grandchild.unref();
process.stdout.write(`GRANDCHILD ${grandchild.pid}\n`);
setInterval(() => {}, 60_000);
