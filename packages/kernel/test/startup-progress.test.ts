import { expect, it } from 'vitest';
import { Hub, SqliteSessionLog } from '@agents-io/session';
import { FakeHarness } from '@agents-io/testkit';
import { resolveConfig } from '../src/config.js';
import { coreRegistries } from '../src/core.js';
import { Gateway } from '../src/gateway.js';
import { cleanups, tmp } from './helpers.js';

it('reports completed session recovery before the next adoption', async () => {
  const dir = tmp();
  const reg = coreRegistries();
  const config = resolveConfig({ dataDir: dir, local: { principal: 'me' }, cwd: dir }, { env: {}, baseDir: dir, cwd: dir, ...reg });
  const log = new SqliteSessionLog({ path: config.logPath });
  const hub = new Hub(log);
  const n = 3;
  for (let i = 0; i < n; i++) {
    const turnId = 't' + i;
    hub.append('s:' + i, { ts: Date.now(), harness: 'fake', turnId, level: 'primary', audience: 'status', durability: 'durable',
      body: { t: 'turn.started', turnId, inputIds: [], replyRoute: null } });
  }
  log.close();
  const events: string[] = [];
  const harness = Object.assign(new FakeHarness(), { adopts: true });
  const open = harness.open.bind(harness);
  harness.open = async (args) => {
    events.push('open');
    const session = await open(args);
    events.push('opened');
    return session;
  };
  const gw = await Gateway.start({ config, ...reg, listen: false, harness, logger: () => {},
    onStartupProgress: (phase: string) => events.push(phase),
  });
  cleanups.push(() => gw.stop().then(() => undefined));
  expect(gw.startupRestoreFailures).toEqual([]);
  const start = events.indexOf('open');
  expect(events.slice(start, events.indexOf('initial sessions processed'))).toEqual(
    Array.from({ length: n }, () => ['open', 'opened', 'session processed']).flat(),
  );
  expect(harness.sessions).toHaveLength(n);
});
