import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join as pathJoin } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execInviteLink, type ExecJoinRequest } from '@agents-io/protocol';
import { join, JoinError } from '../src/join.js';
import { loadConfig } from '../src/config.js';
import { sha256hex } from '../src/ids.js';
import { joinsDir, tokenPath } from '../src/paths.js';
import { HOST_ID, MACHINE_ID, TOKEN, quietLog, tmp } from './helpers.js';

let servers: Server[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

const CODE = `aioi_${'k'.repeat(26)}`;
const DIAL = `aiod_${'D'.repeat(43)}`;

/** A join endpoint: the `n`th post (from 1) gets `answer(n, url)`; `onPost` runs before it answers. */
function joinServer(answer: (n: number, url: string) => [number, unknown], onPost?: (n: number) => void) {
  const posts: ExecJoinRequest[] = [];
  let url = '';
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      posts.push(JSON.parse(body));
      onPost?.(posts.length);
      const [status, out] = answer(posts.length, url);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    });
  });
  servers.push(server);
  const ready = new Promise<string>((r) => server.listen(0, '127.0.0.1', () => r((url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`))));
  return { posts, ready };
}

const pending = [202, { machineId: MACHINE_ID, hostId: HOST_ID, state: 'pending' }] as [number, unknown];
const granted = (url: string) => [200, { machineId: MACHINE_ID, hostId: HOST_ID, wsUrl: `${url.replace('http', 'ws')}/executor`, token: TOKEN, dialToken: DIAL }] as [number, unknown];


function machine() {
  const base = tmp();
  const bin = pathJoin(base, 'bin');
  mkdirSync(bin);
  // An installed `claude`, no `codex`.
  writeFileSync(pathJoin(bin, 'claude'), '#!/bin/sh\n');
  chmodSync(pathJoin(bin, 'claude'), 0o755);
  return { stateDir: pathJoin(base, 'state'), configPath: pathJoin(base, 'config', 'config.json'), path: bin, log: quietLog(), hostname: 'box-a', retryMs: { min: 10, max: 50 } };
}

describe('aio-exec join (host-executor §4.1)', () => {
  it('posts the nonce, waits while pending, stores the token 0600 before dropping the nonce, writes a starter config', async () => {
    const m = machine();
    let nonceAtGrant: string | undefined;
    const recFile = () => pathJoin(joinsDir(m.stateDir), sha256hex(CODE));
    const s = joinServer(
      (n, url) => (n < 3 ? pending : granted(url)),
      (n) => {
        if (n === 3) nonceAtGrant = readFileSync(recFile(), 'utf8');
      },
    );
    const url = await s.ready;

    const joined = await join(execInviteLink(url, CODE), m);
    expect(joined).toEqual({ hostId: HOST_ID, machineId: MACHINE_ID, already: false });
    // One nonce for every poll; what the card shows.
    expect(new Set(s.posts.map((p) => p.joinNonce)).size).toBe(1);
    expect(s.posts[0]).toMatchObject({ hostname: 'box-a', harnesses: ['claude'], exec: { version: expect.any(String) } });
    expect(JSON.parse(nonceAtGrant!)).toEqual({ joinNonce: s.posts[0]!.joinNonce });

    // The token, owner-only; the nonce gone, the host it joined kept.
    expect(readFileSync(tokenPath(m.stateDir, HOST_ID), 'utf8')).toBe(TOKEN);
    expect(statSync(tokenPath(m.stateDir, HOST_ID)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(recFile(), 'utf8'))).toEqual({ hostId: HOST_ID, machineId: MACHINE_ID, wsUrl: `${url.replace('http', 'ws')}/executor` });
    expect(readFileSync(pathJoin(m.stateDir, 'hosts', HOST_ID, 'dial.sha256'), 'utf8')).toBe(sha256hex(DIAL));

    // The starter config: this host, the installed harnesses, `/` and home; it loads with no edits.
    const cfg = JSON.parse(readFileSync(m.configPath, 'utf8'));
    expect(cfg).toEqual({ hosts: { [HOST_ID]: { url: `${url.replace('http', 'ws')}/executor` } }, harnesses: { claude: { use: 'claude-code' } }, cwdRoots: ['/'], defaultCwd: '~' });
    const loaded = await loadConfig(m.configPath);
    expect([...loaded.instances.keys()]).toEqual(['claude']);

    // Joining again with the same link asks nothing.
    const before = s.posts.length;
    expect(await join(execInviteLink(url, CODE), m)).toEqual({ hostId: HOST_ID, machineId: MACHINE_ID, already: true });
    expect(s.posts.length).toBe(before);
    // The config lost: joining again with the same link puts the host back, still asking nothing.
    rmSync(m.configPath);
    expect(await join(execInviteLink(url, CODE), m)).toMatchObject({ already: true });
    expect(JSON.parse(readFileSync(m.configPath, 'utf8'))).toEqual(cfg);
    expect(s.posts.length).toBe(before);
  });

  it('a re-run before approval continues the same join (same nonce)', async () => {
    const m = machine();
    const ctl = new AbortController();
    const s = joinServer(
      () => pending,
      (n) => n === 2 && ctl.abort(),
    );
    const url = await s.ready;
    await expect(join(execInviteLink(url, CODE), { ...m, signal: ctl.signal })).rejects.toBeInstanceOf(JoinError);
    const first = s.posts[0]!.joinNonce;
    const s2 = joinServer((_, u) => granted(u));
    const url2 = await s2.ready;
    await join(execInviteLink(url2, CODE), m);
    expect(s2.posts[0]!.joinNonce).toBe(first);
    expect(existsSync(tokenPath(m.stateDir, HOST_ID))).toBe(true);
  });

  it('every refusal ends the join with its reason; nothing is stored but the nonce', async () => {
    for (const [status, code] of [
      [404, 'unknown_code'],
      [409, 'code_used'],
      [410, 'expired'],
      [403, 'rejected'],
    ] as const) {
      const m = machine();
      const s = joinServer(() => [status, { error: { code, message: code } }]);
      const url = await s.ready;
      const err = await join(execInviteLink(url, CODE), m).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(JoinError);
      expect((err as JoinError).code).toBe(code);
      expect(existsSync(pathJoin(m.stateDir, 'hosts'))).toBe(false);
      // Turned away: the next run is a new join the owner can approve; otherwise the nonce stays.
      expect(readdirSync(joinsDir(m.stateDir))).toHaveLength(code === 'rejected' ? 0 : 1);
    }
  });

  it('a server error is asked again, not taken for a refusal', async () => {
    const m = machine();
    const s = joinServer((n, u) => (n === 1 ? [500, { error: { code: 'internal', message: 'busy' } }] : granted(u)));
    const url = await s.ready;
    expect(await join(execInviteLink(url, CODE), m)).toMatchObject({ already: false });
    expect(s.posts).toHaveLength(2);
  });

  it('adds a host to an existing config without touching its harnesses', async () => {
    const m = machine();
    mkdirSync(pathJoin(m.configPath, '..'), { recursive: true });
    writeFileSync(m.configPath, JSON.stringify({ hosts: {}, harnesses: { mine: { use: 'bridge', command: 'x' } }, cwdRoots: ['/srv'] }));
    const s = joinServer((_, u) => granted(u));
    const url = await s.ready;
    await join(execInviteLink(url, CODE), m);
    const cfg = JSON.parse(readFileSync(m.configPath, 'utf8'));
    expect(cfg.harnesses).toEqual({ mine: { use: 'bridge', command: 'x' } });
    expect(cfg.cwdRoots).toEqual(['/srv']);
    expect(Object.keys(cfg.hosts)).toEqual([HOST_ID]);
  });

  it('refuses a link that is not an invite link', async () => {
    await expect(join('http://host.example/elsewhere', machine())).rejects.toMatchObject({ code: 'bad_link' });
  });
});
