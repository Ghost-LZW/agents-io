// The fake herdr's pane "shell": waits for the line `pane run` hands it, then runs it as a shell
// would (`sh -c`, the same process), so a line that starts with `exec` keeps this pid.
import { existsSync, readFileSync, rmSync } from 'node:fs';

const lineFile = process.argv[2];
const timer = setInterval(() => {
  if (!existsSync(lineFile)) return;
  const line = readFileSync(lineFile, 'utf8');
  rmSync(lineFile);
  clearInterval(timer);
  process.execve('/bin/sh', ['sh', '-c', line], process.env);
}, 50);
setTimeout(() => process.exit(0), 120_000).unref();
