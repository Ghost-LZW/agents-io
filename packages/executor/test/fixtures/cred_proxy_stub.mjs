// Real child-process harness stub for cred-proxy E2E tests.
// Receives `open.env` over JSONL, spawns real child processes (`node` / `curl`) inheriting that env,
// and makes real HTTP requests through `HTTP_PROXY` / `AIO_CRED_PROXY`.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { FakeHarness } from '@agents-io/testkit';
import { serveHarness } from '../../../../harness/jsonl-bridge/src/index.js';

const recordPath = process.env.RECORD;
const record = (entry) => {
  if (recordPath) appendFileSync(recordPath, `${JSON.stringify({ ...entry, pid: process.pid })}\n`);
};
const textOf = (inputs) => inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');

function runChild(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

await serveHarness(() => {
  const openArgsBySession = new Map();
  const fake = new FakeHarness(async (t) => {
    const sessionOpen = [...openArgsBySession.values()].at(-1) ?? {};
    const childEnv = { ...process.env, ...(sessionOpen.env ?? {}) };
    for (const k of sessionOpen.unsetEnv ?? []) delete childEnv[k];
    const text = textOf(t.inputs).trim();
    t.emit({ t: 'session.bound', nativeId: `stub-${t.turnId}` });

    if (text === 'env-dump') {
      t.emit(
        {
          t: 'text.snapshot',
          text: JSON.stringify({
            processEnvKeys: Object.keys(process.env),
            processEnv: process.env,
            openEnv: sessionOpen.env ?? {},
            childEnvProxy: {
              HTTP_PROXY: childEnv.HTTP_PROXY ?? null,
              http_proxy: childEnv.http_proxy ?? null,
              AIO_CRED_PROXY: childEnv.AIO_CRED_PROXY ?? null,
            },
          }),
          final: true,
        },
        { audience: 'answer' },
      );
      return;
    }

    if (text.startsWith('fetch-forward ')) {
      const [, authority, pathAndQuery] = text.split(' ');
      const script = `
        const target = process.env.AIO_CRED_PROXY + '/forward/' + ${JSON.stringify(authority)} + ${JSON.stringify(pathAndQuery)};
        fetch(target).then(async (r) => {
          const body = await r.text();
          process.stdout.write(JSON.stringify({ status: r.status, body }));
        }).catch((err) => {
          process.stderr.write(String(err));
          process.exit(1);
        });
      `;
      const r = await runChild(process.execPath, ['-e', script], childEnv);
      t.emit({ t: 'text.snapshot', text: r.code === 0 ? r.stdout : JSON.stringify({ error: r.stderr, code: r.code }), final: true }, { audience: 'answer' });
      return;
    }

    if (text.startsWith('curl-http ')) {
      const url = text.slice('curl-http '.length).trim();
      const r = await runChild('curl', ['-sS', '-w', '\n__STATUS__:%{http_code}', url], childEnv);
      const marker = '\n__STATUS__:';
      const idx = r.stdout.lastIndexOf(marker);
      const status = idx >= 0 ? Number(r.stdout.slice(idx + marker.length).trim()) : -1;
      const body = idx >= 0 ? r.stdout.slice(0, idx) : r.stdout;
      t.emit({ t: 'text.snapshot', text: JSON.stringify({ code: r.code, status, body, stderr: r.stderr }), final: true }, { audience: 'answer' });
      return;
    }

    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  }, 'cred-proxy-stub');

  return {
    id: 'cred-proxy-stub',
    probe: () => fake.probe(),
    async open(args) {
      record({ call: 'open', sessionKey: args.sessionKey, env: args.env ?? {}, unsetEnv: args.unsetEnv ?? [] });
      openArgsBySession.set(args.sessionKey, args);
      return fake.open(args);
    },
  };
});
