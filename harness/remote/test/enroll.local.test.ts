import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EXEC_JOIN, execMachineToken, parseExecInviteLink } from '@agents-io/protocol';
import { Enrollment, EnrollError } from '../src/enroll.js';
import { sha256 } from '../src/ids.js';
import { ensureTables } from '../src/tables.js';
import { codeOf, joinReq, newHost, NONCE } from './helpers.js';

/*
 * Enrollment on the host (docs/design/host-executor §4.1, §4.2, §13 "Invite"): every join answer,
 * approve and reject, the token minted at the answer, checked at the upgrade.
 */

const bearer = (t: string) => `Bearer ${t}`;

/** An enrollment on its own clock. */
function clocked() {
  const db = new DatabaseSync(':memory:');
  ensureTables(db);
  const clock = { now: 1_000_000 };
  const e = new Enrollment(db, { hostId: () => 'h_aaaaaaaaaaaaaaaa', publicUrl: () => 'http://host.example:7443', now: () => clock.now });
  return { db, e, clock };
}

describe('enrollment: invite, join, approve, token (host-executor §4.1, §4.2)', () => {
  it('invite → join (202 pending) → approve → the next poll gets the tokens; only hashes are stored #HX-1', async () => {
    const { host, db, audits } = newHost();
    const inv = host.enroll.invite('box-a');
    const parsed = parseExecInviteLink(inv.link)!;
    expect(parsed.joinUrl).toBe(`http://host.example:7443/executor/join/${parsed.code}`);
    const a1 = await host.enroll.join(parsed.code, joinReq(), '10.0.0.2', { pollMs: 0 });
    expect(a1).toEqual({ status: 202, body: { machineId: inv.machineId, hostId: host.hostId, state: 'pending', name: 'box-a' } });
    expect(host.enroll.list()).toMatchObject([{ name: 'box-a', state: 'pending', hostname: 'box-a.lan', address: '10.0.0.2' }]);

    // A long poll waits for the owner's answer and gets the tokens as soon as it comes.
    const polling = host.enroll.join(parsed.code, joinReq(), '10.0.0.2', { pollMs: 10_000 });
    await new Promise((r) => setTimeout(r, 20));
    expect(host.enroll.approve('box-a', 'owner')).toMatchObject({ machineId: inv.machineId, hostname: 'box-a.lan', address: '10.0.0.2' });
    const a2 = await polling;
    expect(a2.status).toBe(200);
    if (a2.status !== 200) return;
    expect(a2.body).toMatchObject({ machineId: inv.machineId, hostId: host.hostId, wsUrl: 'ws://host.example:7443/executor' });
    expect(a2.body.token.startsWith(`aiom_${inv.machineId}_`)).toBe(true);

    // Only hashes: neither the code nor the token is in the database.
    const dump = JSON.stringify([db.prepare('SELECT * FROM module_executors_invites').all(), db.prepare('SELECT token_hash FROM module_executors_tokens').all()]);
    expect(dump).not.toContain(parsed.code);
    expect(dump).not.toContain(a2.body.token);
    expect(dump).toContain(sha256(a2.body.token));
    expect(audits.map((x) => x.what)).toEqual(['invited', 'joined', 'approved']);

    // The token checks out at the upgrade; that uses the invite up.
    expect(host.enroll.authenticate(bearer(a2.body.token))).toMatchObject({ ok: true, machine: { machine_id: inv.machineId, name: 'box-a', state: 'approved' } });
    expect(await host.enroll.join(parsed.code, joinReq(), '10.0.0.2', { pollMs: 0 })).toMatchObject({ status: 409, body: { error: { code: 'code_used' } } });
  });

  it('answers 404 for an unknown code and 409 for a second machine; Reject turns one away and frees the link for the right one', async () => {
    const { host } = newHost();
    const code = codeOf(host.enroll.invite('box-a').link);
    expect(await host.enroll.join(`aioi_${'z'.repeat(26)}`, joinReq(), '10.0.0.2', { pollMs: 0 })).toMatchObject({ status: 404, body: { error: { code: 'unknown_code' } } });

    const intruder = 'i'.repeat(22);
    expect((await host.enroll.join(code, joinReq(intruder, 'intruder'), '10.0.0.66', { pollMs: 0 })).status).toBe(202);
    expect(await host.enroll.join(code, joinReq(NONCE), '10.0.0.2', { pollMs: 0 })).toMatchObject({ status: 409, body: { error: { code: 'code_used' } } });
    expect(host.enroll.list()[0]).toMatchObject({ hostname: 'intruder', address: '10.0.0.66', state: 'pending' });

    // The intruder's waiting poll gets 403 as soon as the owner rejects.
    const waiting = host.enroll.join(code, joinReq(intruder, 'intruder'), '10.0.0.66', { pollMs: 10_000 });
    await new Promise((r) => setTimeout(r, 20));
    host.enroll.reject('box-a', 'owner');
    expect(await waiting).toMatchObject({ status: 403, body: { error: { code: 'rejected' } } });
    expect(host.enroll.list()[0]).toMatchObject({ state: 'invited' });

    // The same link works for the right machine; the rejected one stays out.
    expect((await host.enroll.join(code, joinReq(NONCE), '10.0.0.2', { pollMs: 0 })).status).toBe(202);
    expect((await host.enroll.join(code, joinReq(intruder, 'intruder'), '10.0.0.66', { pollMs: 0 })).status).toBe(403);
    host.enroll.approve('box-a');
    expect((await host.enroll.join(code, joinReq(NONCE), '10.0.0.2', { pollMs: 0 })).status).toBe(200);
  });

  it('a lost token answer: the re-poll gets fresh tokens and the lost one is refused #HX-1', async () => {
    const { host } = newHost();
    const code = codeOf(host.enroll.invite('box-a', { approved: true }).link);
    // `--approved`: no pending state, the first join gets its token at once.
    const lost = await host.enroll.join(code, joinReq(), '10.0.0.2', { pollMs: 0 });
    const again = await host.enroll.join(code, joinReq(), '10.0.0.2', { pollMs: 0 });
    if (lost.status !== 200 || again.status !== 200) throw new Error('expected tokens');
    expect(again.body.token).not.toBe(lost.body.token);
    expect(host.enroll.authenticate(bearer(lost.body.token))).toEqual({ ok: false, status: 401, machineId: lost.body.machineId });
    expect(host.enroll.authenticate(bearer(again.body.token)).ok).toBe(true);
  });

  it('refuses a malformed, unknown or wrong token with 401 and a revoked machine with 403, changing nothing #HX-1', async () => {
    const { host, db } = newHost();
    const code = codeOf(host.enroll.invite('box-a', { approved: true }).link);
    const a = await host.enroll.join(code, joinReq(), '10.0.0.2', { pollMs: 0 });
    if (a.status !== 200) throw new Error('expected tokens');
    const before = JSON.stringify([db.prepare('SELECT * FROM module_executors_machines').all(), db.prepare('SELECT * FROM module_executors_tokens').all()]);
    expect(host.enroll.authenticate(undefined)).toEqual({ ok: false, status: 401 });
    expect(host.enroll.authenticate('Basic abc')).toEqual({ ok: false, status: 401 });
    expect(host.enroll.authenticate(bearer('aiom_short'))).toEqual({ ok: false, status: 401 });
    expect(host.enroll.authenticate(bearer(execMachineToken(`m_${'q'.repeat(20)}`, 'S'.repeat(43))))).toEqual({ ok: false, status: 401 });
    expect(host.enroll.authenticate(bearer(execMachineToken(a.body.machineId, 'W'.repeat(43))))).toEqual({ ok: false, status: 401, machineId: a.body.machineId });
    expect(JSON.stringify([db.prepare('SELECT * FROM module_executors_machines').all(), db.prepare('SELECT * FROM module_executors_tokens').all()])).toBe(before);
    db.prepare("UPDATE module_executors_machines SET state = 'revoked', revoked_at = 1").run();
    expect(host.enroll.authenticate(bearer(a.body.token))).toEqual({ ok: false, status: 403, machineId: a.body.machineId });
  });

  it('an invite expires after 7 days: polls get 410 and approval is refused; inviting again keeps the machine id', async () => {
    const { e, clock } = clocked();
    const first = e.invite('box-a');
    const code = codeOf(first.link);
    expect((await e.join(code, joinReq(), '10.0.0.2', { pollMs: 0 })).status).toBe(202);
    clock.now += EXEC_JOIN.inviteTtlMs;
    expect(await e.join(code, joinReq(), '10.0.0.2', { pollMs: 0 })).toMatchObject({ status: 410, body: { error: { code: 'expired' } } });
    expect(() => e.approve('box-a')).toThrow(EnrollError);
    expect(() => e.approve('box-a')).toThrow(/expired; run aio executor invite box-a again/);
    const second = e.invite('box-a');
    expect(second).toMatchObject({ machineId: first.machineId, rejoin: true });
    expect(() => e.approve('nobody')).toThrow(/no machine is called nobody/);
    expect(() => e.approve('box-a')).toThrow(/nothing waits for approval/);
    expect(() => e.invite('bad name')).toThrow(EnrollError);
  });

  it('a machine that joined with an earlier link of two is the one approve and list find', async () => {
    const { e } = clocked();
    const first = e.invite('box-a');
    e.invite('box-a'); // the owner lost the first output and asked again
    expect((await e.join(codeOf(first.link), joinReq(), '10.0.0.2', { pollMs: 0 })).status).toBe(202);
    expect(e.list()[0]).toMatchObject({ name: 'box-a', state: 'pending', pendingSince: expect.any(Number) });
    expect(e.approve('box-a')).toMatchObject({ machineId: first.machineId, hostname: 'box-a.lan' });
    expect((await e.join(codeOf(first.link), joinReq(), '10.0.0.2', { pollMs: 0 })).status).toBe(200);
  });
});
