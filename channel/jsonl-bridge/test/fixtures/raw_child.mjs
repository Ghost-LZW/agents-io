// A hand-rolled peer that misbehaves on purpose. MODE selects how.
//   noisy  garbage, unknown and invalid frames around valid ones
//   mute   answers hello, then never answers anything
//   die    answers hello, then exits on the first request
//   flap   answers hello, then exits after 20ms
//   flaky  first launch (FLAKY_FILE missing) answers hello and exits after 50ms; later launches
//          answer hello only after 300ms, then stay up
//   fatal  answers hello, then logs `fatal` and keeps running
//   badresult  answers send with an error that lacks `code`
//   newer  declares an optional method this host does not know
//   gated  exits before answering hello until GATE_FILE exists, then behaves normally
// PIDS_FILE=<p> appends each launch's pid, one per line.
// ADAPTER_ID=<id> is the hello's adapterId (default raw). With ID_FILE=<p>, only the first launch
// (the file is missing) uses it; later launches declare ADAPTER_ID_LATER.
// INBOUND=<json> is merged over a valid envelope and sent as inbound `forged` after hello; on a
// retryable refusal (`ok: false`, `error.retryable: true`, e.g. IN-7 `gateway starting`), it
// retries until accepted or permanently refused. With ONE_WRITE=1 the hello's answer and that
// inbound go out in one write (and nothing else a mode sends after hello), so the host reads
// both in one chunk.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { defaultChannelCaps } from '@agents-io/testkit';

const mode = process.env.MODE;
const out = (f) => process.stdout.write((typeof f === 'string' ? f : JSON.stringify(f)) + '\n');
const env = {
  v: 1, id: 'ok-1', channel: 'raw', account: 'default',
  conversation: { id: 'c1', kind: 'dm' },
  sender: { channelUserId: 'u1', evidence: 'none' },
  content: [{ type: 'text', text: 'valid' }],
  replyRoute: null,
};

if (process.env.PIDS_FILE) appendFileSync(process.env.PIDS_FILE, `${process.pid}\n`);
if (mode === 'gated' && !existsSync(process.env.GATE_FILE)) {
  process.stderr.write('gate closed\n');
  process.exit(2);
}
let adapterId = process.env.ADAPTER_ID ?? 'raw';
if (process.env.ID_FILE) {
  if (existsSync(process.env.ID_FILE)) adapterId = process.env.ADAPTER_ID_LATER;
  else writeFileSync(process.env.ID_FILE, 'x');
}
let firstFlaky = false;
if (mode === 'flaky') {
  firstFlaky = !existsSync(process.env.FLAKY_FILE);
  if (firstFlaky) writeFileSync(process.env.FLAKY_FILE, 'x');
}

if (mode === 'noisy') {
  out('this is not json');
  out('[1,2]');
  out({ v: 1, type: 'mystery', id: 'x' });
  out({ v: 1, type: 'inbound', id: 'bad', envelope: { nope: true } });
}

const forged = () => ({ v: 1, type: 'inbound', id: 'forged', envelope: { ...env, id: 'forged-1', ...JSON.parse(process.env.INBOUND) } });

for await (const line of createInterface({ input: process.stdin })) {
  let f;
  try { f = JSON.parse(line); } catch { continue; }
  if (f.type === 'hello') {
    const answer = { v: 1, type: 'result', id: f.id, ok: true, value: { adapterId, caps: defaultChannelCaps, methods: mode === 'newer' ? ['edit', 'react'] : [] } };
    if (process.env.INBOUND && process.env.ONE_WRITE === '1') {
      out(`${JSON.stringify(answer)}\n${JSON.stringify(forged())}`);
      continue;
    }
    const hello = () => out(answer);
    if (mode === 'flaky' && !firstFlaky) setTimeout(hello, 300);
    else hello();
    if (mode === 'flap' || (mode === 'flaky' && firstFlaky)) setTimeout(() => process.exit(1), mode === 'flap' ? 20 : 50);
    if (mode === 'fatal') out({ v: 1, type: 'log', level: 'fatal', msg: 'cannot log in' });
    if (mode === 'noisy') out({ v: 1, type: 'inbound', id: 'good', envelope: env });
    if (process.env.INBOUND) out(forged());
  } else if (f.type === 'result') {
    process.stderr.write(`got-result ${f.id} ok=${f.ok} code=${f.error?.code} accepted=${f.value?.accepted}\n`);
    if (f.id === 'forged' && !f.ok && f.error?.retryable && process.env.INBOUND) {
      setTimeout(() => out(forged()), 50).unref();
    }
  } else if (f.type === 'shutdown') {
    process.exit(0);
  } else if (mode === 'die') {
    process.exit(3);
  } else if (mode === 'badresult' && f.type === 'send') {
    out({ v: 1, type: 'result', id: f.id, ok: false, error: { message: 'not found' } });
  } else if (mode === 'newer' && f.type === 'edit') {
    out({ v: 1, type: 'result', id: f.id, ok: true });
  } else if (mode === 'noisy' && f.type === 'send') {
    out({ v: 1, type: 'result', id: f.id, ok: true, value: { providerMessageId: 'raw-1' } });
  } else if (mode === 'richsend' && f.type === 'send') {
    out({
      v: 1,
      type: 'result',
      id: f.id,
      ok: true,
      value: {
        providerMessageId: 'raw-1',
        providerMessageIds: ['raw-1', 'raw-2'],
        providerThreadId: 'th-1',
        providerConversationId: 'conv-canon',
        providerPerson: { channelUserId: 'u-canon', displayName: 'Ann' },
      },
    });
  }
}
