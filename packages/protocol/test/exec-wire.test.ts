import { describe, expect, it } from 'vitest';
import {
  EXEC_CLOSE,
  EXEC_ERRORS,
  EXEC_EXECUTOR_FRAMES,
  EXEC_HOST_FRAMES,
  EXEC_JOIN_REFUSALS,
  ExecBye,
  ExecEv,
  ExecExecutorFrame,
  ExecHello,
  ExecHostFrame,
  ExecJoinGranted,
  ExecJoinPending,
  ExecJoinRefused,
  ExecJoinRequest,
  ExecMachineToken,
  ExecOpenCmd,
  ExecPing,
  ExecPong,
  ExecResume,
  ExecStartTurnCmd,
  ExecWelcome,
  HarnessAdapterFrame,
  HarnessEvent,
  PlacementMachine,
  ServerFrame,
  SessionEvent,
  check,
  errors,
  execCid,
  execError,
  execInviteLink,
  execMachineToken,
  execRefusedField,
  execSrc,
  parseExecBearer,
  parseExecInviteLink,
  parseExecMachineToken,
  parseExecSrc,
} from '../src/index.js';
import * as wire from '../src/exec-wire.js';

// Ids of the right shapes (§2.2): base32 lowercase without padding; secrets base64url.
const b32 = (n: number, c = 'a') => c.repeat(n);
const hostId = `h_${b32(16)}`;
const machineId = `m_${b32(20, 'q')}`;
const bid = `b_${b32(26, 'b')}`;
const esid = `e_${b32(26, 'e')}`;
const jid = `j_${b32(26, 'j')}`;
const instanceId = `i_${b32(26, 'i')}`;
// 43 base64url characters, with `_` and `-` in them (the parser must not split on `_`).
const secret = 'Ab_-9z'.repeat(7) + 'Q';
const token = `aiom_${machineId}_${secret}`;
const dialToken = `aiod_${'x_Y-'.repeat(10)}abc`;
const code = `aioi_${b32(26, 'k')}`;

const caps = {
  steer: 'native', interrupt: true, approvals: true, questions: true, tokenDeltas: true, cancelQueued: false,
  injectWithoutTurn: false, resume: true, switchModelMidSession: true, switchProfileMidSession: true,
};
const welcome = {
  t: 'welcome', v: 1, hostId, hostEpoch: 42, linkEpoch: 7,
  limits: { maxFrame: 2097152, window: { events: 512, bytes: 8388608 } }, features: ['blobs', 'mcp', 'fs'],
};
const hello = {
  t: 'hello', jid, instanceId, syncN: 118,
  exec: { impl: 'aio-exec', version: '0.1.0', features: [] },
  inventory: [{ name: 'claude', kind: 'claude-code', version: '2.1.3', mode: 'drive', caps, declares: { adopts: false }, methods: [] }],
  defaults: { cwd: '~/work' },
  buffer: { state: 'ok', unackedBytes: 0 },
  bindings: [{ bid, esid, gen: 7, lastX: 1312, ackX: 1300, he: 41, floorN: 12, maxN: 19, turns: [{ turnId: 'turn_7a', n: 18, state: 'running' }] }],
};
const envelope = { t: 'cmd', n: 18, bid, gen: 8, esid, he: 42 };
const startTurn = { ...envelope, cid: execCid.startTurn('turn_7a'), op: 'startTurn', turnId: 'turn_7a', inputs: [], run: { harness: 'claude-a', model: 'm', profile: 'default' } };
const open = { ...envelope, cid: execCid.open(bid, 42, 8), op: 'open', harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'bypass' } };

describe('executor link frames (docs/design/host-executor §3–§5)', () => {
  it('welcome names the host and carries no signature; hello, resume, ack, rack, ev, res and the commands validate #PR-1', () => {
    expect(errors(ExecWelcome, welcome)).toEqual([]);
    expect(check(ExecWelcome, { ...welcome, hostId: undefined })).toBe(false);
    expect(check(ExecWelcome, { ...welcome, hostId: 'h_short' })).toBe(false);
    expect(check(ExecWelcome, { ...welcome, v: 2 })).toBe(false);
    // An unknown field is ignored (a newer host), as on every frame.
    expect(check(ExecWelcome, { ...welcome, sig: 'x' })).toBe(true);

    expect(errors(ExecHello, hello)).toEqual([]);
    expect(check(ExecHello, { ...hello, jid: 'j_x' })).toBe(false);
    const resume = { t: 'resume', acks: { [bid]: 1290 }, racks: { [bid]: 17 }, bindings: { [bid]: 'keep' }, jidKnown: true, syncN: 119 };
    expect(errors(ExecResume, resume)).toEqual([]);
    expect(check(ExecResume, { ...resume, bindings: { [bid]: 'drop' } })).toBe(false);

    const ev = { t: 'ev', bid, esid, gen: 8, x: 1313, e: { ts: 1, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'hi' } } };
    expect(errors(ExecEv, ev)).toEqual([]);
    expect(check(ExecEv, { ...ev, x: 0 })).toBe(false);
    // A passing event (§5.4 eph): no x, never acked; `lossy` marks the first after a drop.
    const eph = { t: 'eph', bid, esid, gen: 8, e: { ts: 1, level: 'detail', audience: 'commentary', durability: 'ephemeral', body: { t: 'item.progress', itemId: 'it_1', text: 'reading', steps: 2 } }, lossy: true };
    expect(errors(ExecExecutorFrame, eph)).toEqual([]);
    expect(check(ExecExecutorFrame, { ...eph, lossy: false })).toBe(false);

    expect(errors(ExecStartTurnCmd, startTurn)).toEqual([]);
    expect(errors(ExecOpenCmd, open)).toEqual([]);
    expect(check(ExecStartTurnCmd, { ...startTurn, he: 0 })).toBe(false);
    expect(check(ExecOpenCmd, { ...open, bid: 'b_1' })).toBe(false);

    for (const f of [welcome, resume, { t: 'ack', a: { [bid]: 3 } }, { t: 'rack', r: { [bid]: 2 } }, startTurn, open, { t: 'ping', ts: 1 }, { t: 'pong', ts: 1 }, { t: 'bye', reason: 'host_stopping' }]) {
      expect(errors(ExecHostFrame, f)).toEqual([]);
    }
    const res = { t: 'res', cid: 't:turn_7a', ok: false, error: execError('cwd_missing', 'no such directory: ~/work/x') };
    for (const f of [hello, ev, res, { t: 'ping', ts: 2 }, { t: 'pong', ts: 2 }, { t: 'bye', reason: 'stale_host_epoch', seen: 43 }]) {
      expect(errors(ExecExecutorFrame, f)).toEqual([]);
    }
  });

  it('validates optional terminal handoffs across executor, harness and session events #IN-11 #PR-1', () => {
    const notice = { t: 'notice', code: 'other', message: 'Received' };
    for (const [hint, valid] of [[undefined, true], ['taken', true], ['queued', true], ['sent', false]] as const) {
      const body = hint === undefined ? notice : { ...notice, terminalHandoff: hint };
      const e = { ts: 1, turnId: 'delivery', level: 'primary', audience: 'status', durability: 'durable', body };
      const session = { v: 1, sessionKey: 's', generation: 1 };
      const event = { ...session, ...e, seq: 1, harness: 'pane', visibility: 'participants' };
      expect(check(HarnessEvent, e)).toBe(valid);
      expect(check(ExecExecutorFrame, { t: 'ev', bid, esid, gen: 1, x: 1, e })).toBe(valid);
      expect(check(HarnessAdapterFrame, { ...session, type: 'event', event: e })).toBe(valid);
      expect(check(SessionEvent, event)).toBe(valid);
      expect(check(ServerFrame, { v: 1, type: 'event', event })).toBe(valid);
    }
  });

  it('a blocked notice keeps the full tool item id, including very long signed/proxy ids', () => {
    // Some harness proxies rewrite tool ids into long signed blobs (observed >2700 chars);
    // capping NoticeBlocked.itemId at 256 made the host close the link with 4400 "bad ev"
    // and the executor replay the same frame forever, so the machine stayed "away".
    const longItemId = `toolu_${'A'.repeat(3000)}__gproxy_tool_sig_v1_${'B'.repeat(2000)}`;
    const blockedEv = {
      t: 'ev', bid, esid, gen: 8, x: 1314,
      e: {
        ts: 1, turnId: 'o_1', itemId: longItemId, level: 'primary', audience: 'status', durability: 'durable',
        body: {
          t: 'notice', code: 'blocked', message: 'blocked by the harness permission check',
          blocked: { by: 'harness', what: 'tool', itemId: longItemId, kind: 'permission rule', reason: 'Exit code 1', remedy: 'allow' },
        },
      },
    };
    expect(errors(ExecEv, blockedEv)).toEqual([]);
    expect(check(ExecEv, blockedEv)).toBe(true);
  });

  it('the frames of each direction and the close codes; a frame of the other direction is refused #PR-1', () => {
    expect(EXEC_HOST_FRAMES).toEqual(['welcome', 'resume', 'ack', 'rack', 'cmd', 'pane.label', 'q', 'rpc.res', 'update.offer', 'update.prestage', 'update.apply', 'update.chunk', 'blob.chunk', 'blob.put.ack', 'skills.set', 'ping', 'pong', 'bye']);
    expect(EXEC_EXECUTOR_FRAMES).toEqual(['starting', 'hello', 'capacity', 'ev', 'eph', 'res', 'qr', 'observed', 'rpc', 'rpc.cancel', 'update.chunk.get', 'update.status', 'blob.chunk.get', 'blob.put', 'skills.status', 'ping', 'pong', 'bye']);
    expect(errors(ExecExecutorFrame, { t: 'starting', stage: 'replaying', bytesDone: 1024, bytesTotal: 4096, records: 42, segmentsDone: 1, segmentsTotal: 2 })).toEqual([]);
    expect(check(ExecExecutorFrame, { t: 'starting', stage: 'bogus' })).toBe(false);
    expect(check(ExecHostFrame, { t: 'hello', v: 1 })).toBe(false);
    expect(check(ExecExecutorFrame, { t: 'cmd', v: 1 })).toBe(false);
    expect(EXEC_CLOSE).toEqual({ handover: 1012, protocol: 4400, revoked: 4403, superseded: 4409, rateLimited: 4429 });
    expect(wire.EXEC_PATH).toBe('/executor');
  });

  it('session-placement additions (docs/design/session-placement §2.3): q and qr, the query feature, a refusal with detail; a q is no executor frame #PR-1 #PL-5', () => {
    expect(wire.EXEC_FEATURES).toEqual({ query: 'query', pane: 'pane', paneStartupPolicy: 'pane.startupPolicy', models: 'models', respond: 'respond', respondDriven: 'respond.driven', steerDriven: 'steer.driven', past: 'past', paneClose: 'pane.close', origin: 'origin', paneTab: 'pane.tab', paneLabel: 'pane.label', pastInfo: 'past.info', listenLine: 'listen.line', itemDiff: 'item.diff', itemDiffOutside: 'item.diff.outside', itemFull: 'item.full', workspace: 'workspace', checkpoint: 'workspace.checkpoint', agentRpc: 'agent.rpc', update: 'update', updatePrestage: 'update.prestage', observeReliable: 'observe.reliable', observeChoose: 'observe.choose', observePanes: 'observe.panes', aliases: 'run.aliases', settings: 'run.settings', providers: 'providers', harnessManage: 'harness.manage', acpHistory: 'acp.history', activity: 'session.activity', providerCandidates: 'providers.candidates', provider: 'run.provider', skills: 'skills', applyRun: 'run.apply', resumeCarry: 'resume.carry' });
    expect(wire.EXEC_QUERY_OPS).toEqual({ 'place.check': 'query', 'models.list': 'models', 'past.list': 'past', 'past.info.get': 'past.info', 'pane.tabs': 'pane.close', 'pane.screen.check': 'listen.line', 'session.item.diff': 'item.diff', 'session.diff.file': 'item.diff', 'session.item.full': 'item.full', 'session.item.children': 'item.full', 'session.activity': 'session.activity', 'workspace.checkpoint': 'workspace.checkpoint', 'workspace.git.status': 'workspace', 'workspace.git.diff': 'workspace', 'workspace.fs.list': 'workspace', 'workspace.fs.read': 'workspace', 'workspace.fs.find': 'workspace', 'observe.choose': 'observe.choose', 'providers.list': 'providers', 'providers.add': 'providers', 'providers.remove': 'providers', 'harness.manage': 'harness.manage', 'providers.candidates': 'providers.candidates' });
    // Feature `past` (§4.5 step 2): this machine's own sessions, a page at most 100, titles a line long.
    expect(wire.EXEC_PAST_LIMITS).toEqual({ maxLimit: 100, titleChars: 200, cwdChars: 4096, idChars: 256, messageChars: 1024, answerBytes: 512 * 1024, versionChars: 64, modelChars: 128, clientChars: 64 });
    expect(errors(ExecHostFrame, { t: 'q', qid: 'q_3', op: 'past.list', args: { cwd: '~/src/app', under: false, before: { lastAt: 1, id: 'claude-code:x' }, limit: 30 } })).toEqual([]);
    const q = { t: 'q', qid: 'q_1', op: 'place.check', args: { cwd: '~/src/app', kind: 'claude-code' } };
    expect(errors(ExecHostFrame, q)).toEqual([]);
    expect(check(ExecExecutorFrame, q)).toBe(false);
    expect(errors(ExecExecutorFrame, { t: 'qr', qid: 'q_1', ok: true, value: { cwd: '~/src/app', target: 'claude', kind: 'claude-code' } })).toEqual([]);
    expect(errors(ExecExecutorFrame, { t: 'qr', qid: 'q_1', ok: false, error: { code: 'cwd_refused', message: 'outside', retryable: false, detail: { reason: 'outside_roots', path: '/etc' } } })).toEqual([]);
    expect(check(ExecHostFrame, { t: 'qr', qid: 'q_1', ok: true })).toBe(false);
  });

  it('pane additions (docs/design/session-placement §5.3, step 1a): open.pane in the closed list with its own closed fields, the open answer with hosting, pane, cwd and paneStart, the three pane codes with detail #PR-1 #PL-9', () => {
    const paneOpen = { ...open, pane: { start: 'turn', label: 'Fix the README', startupPolicy: { trustRoots: ['~/repos'], cosmetic: 'ask' } } };
    expect(errors(ExecHostFrame, paneOpen)).toEqual([]);
    expect(execRefusedField(paneOpen)).toBeUndefined();
    expect(execRefusedField({ ...open, pane: { start: 'now', command: 'sh' } })).toBe('pane.command');
    expect(execRefusedField({ ...open, pane: { start: 'now', env: { A: '1' } } })).toBe('pane.env');
    expect(check(ExecHostFrame, { ...open, pane: { start: 'later' } })).toBe(false);
    expect(check(ExecHostFrame, { ...open, pane: { start: 'now', label: 'x'.repeat(41) } })).toBe(false);
    expect(wire.EXEC_OPEN_FIELDS).toContain('pane');
    expect(wire.EXEC_PANE_FIELDS).toEqual(['server', 'label', 'start', 'startupPolicy']);
    const hint = { t: 'pane.label', bid: open.bid, labelId: 'issued-id', seq: 4, server: 'dev', pane: 'w1:p3', label: 'Parser work' };
    expect(errors(ExecHostFrame, hint)).toEqual([]);
    expect(check(ExecExecutorFrame, hint)).toBe(false);
    expect(check(ExecHostFrame, { ...hint, seq: 0 })).toBe(false);
    expect(check(ExecHostFrame, { ...hint, label: 'x'.repeat(41) })).toBe(false);
    expect(check(ExecHostFrame, { ...hint, labelId: '' })).toBe(false);
    const value = { esid: `e_${'a'.repeat(26)}`, mode: 'opened', hosting: 'pane', pane: { mux: 'herdr', server: 'default', id: 'w1:p3' }, cwd: '~/src/app', paneStart: { state: 'pending' } };
    expect(check(wire.ExecOpenValue, value)).toBe(true);
    expect(check(wire.ExecOpenValue, { ...value, paneStart: { state: 'failed', error: { code: 'pane_start_failed', message: 'x', retryable: false, detail: { step: 'tab' } } } })).toBe(true);
    expect(check(wire.ExecOpenValue, { ...value, paneStart: { state: 'gone' } })).toBe(false);
    for (const code of ['herdr_unavailable', 'pane_unsupported', 'pane_start_failed', 'native_in_use', 'held_unknown'] as const) expect(EXEC_ERRORS[code].retryable).toBe(false);
    expect(execError('pane_start_failed', 'x', { step: 'tab', pane: 'w1:p3' })).toEqual({ code: 'pane_start_failed', message: 'x', retryable: false, detail: { step: 'tab', pane: 'w1:p3' } });
    const res = { t: 'res', cid: 'o:x', ok: false, error: execError('herdr_unavailable', 'herdr is not running', { reason: 'not_running' }) };
    expect(errors(ExecExecutorFrame, res)).toEqual([]);
  });

  it('models additions (docs/design/session-placement §2.3): namedModel on open and startTurn in the closed lists, a name never settings; the five codes, none retried; models.list needs models #PR-1 #PL-2', () => {
    const named = { ...open, namedModel: 'fast' };
    expect(errors(ExecHostFrame, named)).toEqual([]);
    expect(execRefusedField(named)).toBeUndefined();
    expect(errors(ExecHostFrame, { ...startTurn, namedModel: 'gw/deep-1' })).toEqual([]);
    // A name only: no shell word, no settings object.
    expect(check(ExecHostFrame, { ...open, namedModel: 'fast; rm -rf x' })).toBe(false);
    expect(check(ExecHostFrame, { ...open, namedModel: { env: { KEY: 'x' } } })).toBe(false);
    expect(wire.EXEC_OPEN_FIELDS).toContain('namedModel');
    expect(wire.EXEC_START_TURN_FIELDS).toEqual(['turnId', 'inputs', 'run', 'namedModel']);
    expect(wire.EXEC_RUN_FIELDS).not.toContain('namedModel');
    for (const code of ['model_unknown', 'model_unavailable', 'model_source_failed', 'model_source_invalid', 'reopen_needed'] as const) expect(EXEC_ERRORS[code].retryable).toBe(false);
    expect(wire.EXEC_QUERY_OPS['models.list']).toBe(wire.EXEC_FEATURES.models);
    expect(errors(ExecHostFrame, { t: 'q', qid: 'q_2', op: 'models.list', args: {} })).toEqual([]);
  });

  it('observe-only additions (docs/design/observe-only §2.5): the observed frame and hello.observed carry metadata entries, at most 512 (64 for older hosts); the new error codes #PR-1', () => {
    const entry = { ref: 'd_abc', harness: 'observe-claude', kind: 'claude-code', nativeId: '5b1e', bound: true, live: true, startedAt: 1, cwd: '~/src/app', where: { mux: 'herdr', server: 'default', pane: 'w1:p1' }, state: 'requires_action', input: 'none' };
    expect(errors(ExecExecutorFrame, { t: 'observed', rev: 3, list: [entry, { ...entry, bound: false, nativeId: undefined, note: 'two claude in ~/x' }] })).toEqual([]);
    expect(check(ExecExecutorFrame, { t: 'observed', rev: 3, list: Array.from({ length: 512 }, () => entry) })).toBe(true);
    expect(check(ExecExecutorFrame, { t: 'observed', rev: 3, list: Array.from({ length: 513 }, () => entry) })).toBe(false);
    expect(check(wire.ExecHello, { t: 'hello' })).toBe(false);
    expect(wire.EXEC_OBSERVED_LIMITS).toEqual({ maxEntries: 512, minMs: 2000 });
    expect(wire.EXEC_OBSERVED_LEGACY_MAX_ENTRIES).toBe(64);
    expect(wire.EXEC_HOST_FEATURES.observed512).toBe('observed.512');
    expect(wire.OBSERVED_STATES).toEqual(['running', 'idle', 'requires_action', 'unknown']);
    expect(wire.EXEC_ERRORS.observe_gone.retryable).toBe(false);
    expect(wire.EXEC_ERRORS.observe_unavailable.retryable).toBe(true);
    expect(wire.EXEC_ERRORS.input_unavailable.retryable).toBe(false);
    expect(wire.EXEC_UNKNOWN_OUTCOME_CODES).toContain('process_exited');
    // Pane input (increment 4): a pane not ready is retried by the host; too long and an unconfirmed delivery are not.
    expect(wire.EXEC_ERRORS.agent_blocked.retryable).toBe(true);
    expect(wire.EXEC_ERRORS.input_too_long.retryable).toBe(false);
    expect(wire.EXEC_UNKNOWN_OUTCOME_CODES).toContain('delivery_unconfirmed');
  });

  it('cards and stop additions (observe-only §6, increment 5): the respond command with its cid and answer, the respond feature, stale_request and decision_unavailable never retried #PR-1 #OV-5', () => {
    const respond = { ...envelope, cid: execCid.respond('m:k:1a2b3c4d:aabbcc'), op: 'respond', requestId: 'm:k:1a2b3c4d:aabbcc', decision: { kind: 'allow_once' } };
    expect(respond.cid).toBe('r:m:k:1a2b3c4d:aabbcc');
    expect(errors(ExecHostFrame, respond)).toEqual([]);
    expect(errors(ExecHostFrame, { ...respond, decision: { kind: 'answer', answers: { menu: 'Blue' } } })).toEqual([]);
    expect(check(ExecHostFrame, { ...respond, decision: { kind: 'press', key: 'x' } })).toBe(false);
    expect(check(ExecHostFrame, { ...respond, requestId: '' })).toBe(false);
    expect(check(ExecExecutorFrame, respond)).toBe(false);
    expect(check(wire.ExecRespondValue, { state: 'applied' })).toBe(true);
    expect(wire.EXEC_FEATURES.respond).toBe('respond');
    // The host's side: an executor declares cards only to a host whose welcome lists it.
    expect(wire.EXEC_HOST_FEATURES).toMatchObject({ respond: 'respond' });
    expect(EXEC_ERRORS.stale_request.retryable).toBe(false);
    expect(EXEC_ERRORS.decision_unavailable.retryable).toBe(false);
  });

  it('closing what agents-io opened (session-placement §5.7): the paneClose command with its cid and answer, the pane.close feature and pane.tabs query, its error codes never retried; session.closing is an event an executor may send #PR-1 #PL-9', () => {
    const close = { ...envelope, cid: execCid.paneClose('op_1'), op: 'paneClose', why: 'archive', by: 'local:owner' };
    expect(close.cid).toBe('c:op_1');
    expect(errors(ExecHostFrame, close)).toEqual([]);
    expect(errors(ExecHostFrame, { ...close, why: 'clean', force: true, tab: 'o:b_x:1:1' })).toEqual([]);
    expect(check(ExecHostFrame, { ...close, why: 'later' })).toBe(false);
    expect(check(ExecHostFrame, { ...close, why: undefined })).toBe(false);
    expect(check(ExecExecutorFrame, close)).toBe(false);
    for (const state of ['closed', 'not_running', 'closing']) expect(check(wire.ExecPaneCloseValue, { state, pane: 'w1:p3', server: 'default' })).toBe(true);
    expect(check(wire.ExecPaneCloseValue, { state: 'pending' })).toBe(false);
    // Decision 68: a terminal agents-io did not open keeps its tab; the answer says which.
    for (const tab of ['closed', 'kept']) expect(check(wire.ExecPaneCloseValue, { state: 'closed', pane: 'w2:p7', server: 'default', tab })).toBe(true);
    expect(check(wire.ExecPaneCloseValue, { state: 'closed', tab: 'gone' })).toBe(false);
    expect(check(wire.ExecPaneTab, { bid, cid: 'x', server: 'default', pane: 'w1:p3', state: 'exited', closable: true, current: false })).toBe(true);
    expect(check(wire.ExecPaneTab, { bid, cid: 'x', server: 'default', pane: 'w1:p3', state: 'running', closable: false, current: true, humanTyped: true })).toBe(true);
    for (const code of ['session_busy', 'input_pending', 'close_failed'] as const) expect(EXEC_ERRORS[code].retryable).toBe(false);
    const ev = { t: 'ev', bid, esid, gen: 8, x: 3, e: { ts: 1, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.closing', why: 'archive', by: 'me', transcript: { instance: 'claude', nativeId: 'u1' }, pane: { mux: 'herdr', server: 'default', id: 'w1:p3' } } } };
    expect(errors(ExecExecutorFrame, ev)).toEqual([]);
    expect(errors(ExecExecutorFrame, { ...ev, e: { ...ev.e, body: { ...ev.e.body, why: 'idle' } } })).toEqual([]);
    expect(check(ExecExecutorFrame, { ...ev, e: { ...ev.e, body: { ...ev.e.body, why: 'whim' } } })).toBe(false);
  });

  it('driven headless respond additions (host-executor §5.3, §6.7, §9.3): respond.driven feature on both sides, already_resolved state, unknown_request never retried, openRequests on ExecOpenValue #PR-1 #HX-11', () => {
    expect(wire.EXEC_FEATURES.respondDriven).toBe('respond.driven');
    expect(wire.EXEC_HOST_FEATURES.respondDriven).toBe('respond.driven');
    expect(EXEC_ERRORS.unknown_request.retryable).toBe(false);
    expect(check(wire.ExecRespondValue, { state: 'applied' })).toBe(true);
    expect(check(wire.ExecRespondValue, { state: 'already_resolved' })).toBe(true);
    expect(check(wire.ExecRespondValue, { state: 'unknown' })).toBe(false);
    expect(check(wire.ExecOpenValue, { esid, mode: 'rebound', openRequests: ['req_1', 'req_2'] })).toBe(true);
    expect(check(wire.ExecOpenValue, { esid, mode: 'rebound', openRequests: [''] })).toBe(false);
    const driven = { ...envelope, esid, cid: execCid.respond('req_1'), op: 'respond', requestId: 'req_1', decision: { kind: 'allow_once' } };
    expect(errors(ExecHostFrame, driven)).toEqual([]);
  });

  it('launch material (docs/design/launch-material): the host feature launch.material, the error code launch_material_failed never retried, the event launch.material and the notice code launch_material an executor may send to a host that lists it #PR-1 #PL-12', () => {
    expect(wire.EXEC_HOST_FEATURES).toEqual({ questionConfirm: 'question.confirm', inventory: 'inventory', respond: 'respond', respondDriven: 'respond.driven', launchMaterial: 'launch.material', observed512: 'observed.512', compacted: 'session.compacted', agentRpc: 'agent.rpc', agentRpcAs: 'agent.rpc.as', agentRpcRules: 'agent.rpc.rules', update: 'update', blobs: 'blobs', blobPut: 'blob.put', closingIdle: 'closing.idle', taskReceipt: 'task.receipt', agyWake: 'agy.wake', eph: 'eph', skills: 'skills' });
    expect(EXEC_ERRORS.launch_material_failed.retryable).toBe(false);
    const ev = { t: 'ev', bid, esid, gen: 8, x: 4, e: { ts: 1, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'launch.material', state: 'applied', source: 'file', rev: 'sha256:0123456789abcdef', bytes: 12, ignored: ['plugins'] } } };
    expect(errors(ExecExecutorFrame, ev)).toEqual([]);
    expect(errors(ExecExecutorFrame, { ...ev, e: { ...ev.e, body: { t: 'launch.material', state: 'skipped', source: 'command', reason: 'timeout', message: 'the launch material command did not answer within 2000 ms' } } })).toEqual([]);
    expect(check(ExecExecutorFrame, { ...ev, e: { ...ev.e, body: { ...ev.e.body, state: 'maybe' } } })).toBe(false);
    expect(check(ExecExecutorFrame, { ...ev, e: { ...ev.e, body: { ...ev.e.body, ignored: Array.from({ length: 17 }, (_, i) => `n${i}`) } } })).toBe(false);
    expect(errors(ExecExecutorFrame, { ...ev, e: { ...ev.e, body: { t: 'notice', code: 'launch_material', message: 'launch material skipped (file); the agent started without it' } } })).toEqual([]);
  });

  it('ping and pong carry a timestamp; bye names a reason and, for a stale host epoch, the epoch seen #PR-1', () => {
    expect(check(ExecPing, { t: 'ping', ts: 1764800000000 })).toBe(true);
    expect(check(ExecPing, { t: 'ping' })).toBe(false);
    expect(check(ExecPong, { t: 'pong', ts: -1 })).toBe(false);
    expect(check(ExecBye, { t: 'bye', reason: 'stale_host_epoch', seen: 43 })).toBe(true);
    // A reason the other side does not know still parses: it is a plain close.
    expect(check(ExecBye, { t: 'bye', reason: 'something_newer' })).toBe(true);
    expect(check(ExecBye, { t: 'bye', reason: 'stale_host_epoch', seen: 0 })).toBe(false);
    expect(wire.EXEC_BYE_REASONS).toEqual(['host_stopping', 'host_handover', 'executor_stopping', 'executor_handover', 'revoked', 'superseded', 'stale_host_epoch']);
  });

  it('executor update wire frames, welcome.release, hello.update, and PlacementMachine update fields validate cleanly #PR-1 #EU-1 #EU-5', () => {
    const sha = 'a'.repeat(64);
    const release = { version: '0.2.0', format: 'portable-js' as const, sha256: sha, size: 1024, policy: 'offered' as const };
    const report = { managed: true, state: 'staging' as const, targetVersion: '0.2.0', activeSlot: 'a' as const, keeperRestartNeeded: false, progress: { bytesDone: 1024, bytesTotal: 2048, bytesPerSec: 20_480 }, errorCode: 'update_transfer_stalled' };
    expect(wire.EXEC_FEATURES.update).toBe('update');
    expect(wire.EXEC_HOST_FEATURES.update).toBe('update');
    expect(errors(ExecHostFrame, { t: 'welcome', v: 1, hostId: 'h_aaaaaaaaaaaaaaaa', hostEpoch: 1, linkEpoch: 1, limits: { maxFrame: 1024, window: { events: 1, bytes: 1024 } }, features: ['update'], release })).toEqual([]);
    expect(errors(ExecHostFrame, { t: 'update.offer', release })).toEqual([]);
    expect(errors(ExecHostFrame, { t: 'update.apply', id: 'u1', release, force: true, retry: false })).toEqual([]);
    expect(errors(ExecHostFrame, { t: 'update.chunk', id: 'c1', ok: true, offset: 0, size: 4, base64: 'YWJjZA==', eof: true })).toEqual([]);
    expect(errors(ExecHostFrame, { t: 'update.chunk', id: 'c1', ok: false, error: { code: 'bundle_changed', message: 'changed' } })).toEqual([]);
    expect(errors(ExecExecutorFrame, { t: 'update.chunk.get', id: 'c1', sha256: sha, offset: 0, length: 262_144 })).toEqual([]);
    expect(check(ExecExecutorFrame, { t: 'update.chunk.get', id: 'c1', sha256: sha, offset: 0, length: 262_145 })).toBe(false);
    expect(errors(ExecExecutorFrame, { t: 'update.status', report })).toEqual([]);
    expect(check(wire.ExecHello, {
      t: 'hello',
      jid: `j_${'a'.repeat(26)}`,
      instanceId: `i_${'a'.repeat(26)}`,
      syncN: 0,
      exec: { impl: 'aio-exec', version: '0.1.0', features: ['update'] },
      inventory: [],
      defaults: {},
      buffer: { state: 'ok', unackedBytes: 0 },
      bindings: [],
      update: report,
    })).toBe(true);
    expect(check(ExecHostFrame, { t: 'update.offer', release: { ...release, url: 'http://insecure.example/a.tar.gz' } })).toBe(false);
  });

  it('error codes: cwd_missing and resume_missing added, resume_refused gone; resume_missing is retryable #PR-1', () => {
    expect(Object.keys(EXEC_ERRORS)).toEqual(expect.arrayContaining(['cwd_refused', 'cwd_missing', 'resume_missing', 'profile_refused', 'field_refused', 'harness_unknown']));
    expect(EXEC_ERRORS).not.toHaveProperty('resume_refused');
    expect(execError('resume_missing', 'x')).toEqual({ code: 'resume_missing', message: 'x', retryable: true });
    expect(execError('cwd_missing', 'x').retryable).toBe(false);
    expect(execError('cwd_refused', 'x').retryable).toBe(false);
  });

  it('steer.driven binds one input to one executor session and turn, with no run overrides #PR-1', () => {
    const input = {
      inputId: 'in1', origin: { kind: 'human', principal: null, evidence: 'platform_signed', via: 'fake:default:c1', adapter: 'fake' },
      content: [{ type: 'text', text: 'stop after this step' }], replyRoute: null, channelContext: {},
    };
    const steer = { ...envelope, cid: execCid.steer(input.inputId), op: 'steer', turnId: 'turn_7a', inputs: [input] };
    expect(errors(ExecHostFrame, steer)).toEqual([]);
    expect(execRefusedField(steer)).toBeUndefined();
    expect(execRefusedField({ ...steer, run: startTurn.run })).toBe('run');
    expect(check(ExecHostFrame, { ...steer, esid: undefined })).toBe(false);
    expect(check(ExecHostFrame, { ...steer, turnId: '' })).toBe(false);
    expect(check(ExecHostFrame, { ...steer, inputs: [] })).toBe(false);
    expect(check(ExecHostFrame, { ...steer, inputs: [input, input] })).toBe(false);
  });

  it('open and startTurn are closed lists: a field outside them, in run or in options is refused by name #PR-1 #HX-2', () => {
    expect(execRefusedField(open)).toBeUndefined();
    expect(execRefusedField(startTurn)).toBeUndefined();
    expect(execRefusedField({ ...open, env: { A: '1' } })).toBe('env');
    expect(execRefusedField({ ...open, mcp: { url: 'http://h', token: 't' } })).toBe('mcp');
    expect(execRefusedField({ ...open, options: { sdk: {} } })).toBe('options.sdk');
    expect(execRefusedField({ ...open, options: { profiles: {} } })).toBe('options.profiles');
    expect(execRefusedField({ ...open, options: { mcpServers: {} } })).toBe('options.mcpServers');
    // `run.settings` and `run.env` are the owner's own choice for a session (feature `run.settings`); anything else in run is refused.
    expect(execRefusedField({ ...startTurn, run: { profile: 'x', options: {} } })).toBe('run.options');
    expect(execRefusedField({ ...startTurn, run: { profile: 'x', settings: {}, env: {} } })).toBeUndefined();
    expect(execRefusedField({ ...startTurn, cwd: '/' })).toBe('cwd');
    // `run.mode` is a host field (§4.7).
    expect(execRefusedField({ ...open, run: { mode: 'plan' } })).toBeUndefined();
    // Other ops ignore unknown fields, like every frame.
    expect(execRefusedField({ ...envelope, cid: 'i:turn_7a', op: 'interrupt', turnId: 'turn_7a', extra: 1 })).toBeUndefined();
  });

  it('src cursors round-trip and refuse anything else #PR-1 #HX-7', () => {
    const src = execSrc(jid, bid, 1313);
    expect(parseExecSrc(src)).toEqual({ jid, bid, x: 1313 });
    expect(parseExecSrc(`${jid}:${bid}:0`)).toBeUndefined();
    expect(parseExecSrc(`${jid}:${bid}:01`)).toBeUndefined();
    expect(parseExecSrc(`${jid}:${bid}:99999999999999999999`)).toBeUndefined();
    expect(parseExecSrc(`x:${bid}:1`)).toBeUndefined();
  });
});

describe('enrollment: invite link, join, machine token (docs/design/host-executor §4.1, §4.2)', () => {
  it('the machine token parses by fixed lengths, with _ inside both parts #PR-1 #HX-1', () => {
    expect(parseExecMachineToken(token)).toEqual({ machineId, secret });
    expect(check(ExecMachineToken, token)).toBe(true);
    // A machine id containing base32 and the secret containing `_`: never split on `_`.
    const m2 = `m_ab2c${b32(16, 'z')}`;
    const t2 = execMachineToken(m2, `_${'a'.repeat(41)}_`);
    expect(parseExecMachineToken(t2)).toEqual({ machineId: m2, secret: `_${'a'.repeat(41)}_` });
    for (const bad of [
      '',
      `aiom_${machineId}_${secret}x`,           // secret too long
      `aiom_${machineId}_${secret.slice(1)}`,   // too short
      `aiom_${machineId}${secret}`,             // no separator
      `aiom_m_${b32(19)}_${secret}`,             // machine id too short
      `aiom_M_${b32(20)}_${secret}`,             // upper case
      `aiom_${machineId}_${secret.slice(1)}=`,  // padding
      `aiod_${'a'.repeat(43)}`,                  // a dial token
      ` ${token}`,
      `${token}\n`,
    ]) {
      expect(parseExecMachineToken(bad)).toBeUndefined();
      expect(check(ExecMachineToken, bad)).toBe(false);
    }
    expect(() => execMachineToken(machineId, 'short')).toThrow();
    expect(() => execMachineToken('m_x', secret)).toThrow();
  });

  it('the bearer header gives the token; nothing else does #PR-1 #HX-1', () => {
    expect(parseExecBearer(`Bearer ${token}`)).toBe(token);
    expect(parseExecBearer(`bearer ${token}`)).toBe(token);
    expect(parseExecBearer(undefined)).toBeUndefined();
    expect(parseExecBearer(`Basic ${token}`)).toBeUndefined();
    expect(parseExecBearer('Bearer ')).toBeUndefined();
    expect(parseExecBearer(`Bearer ${token} extra`)).toBeUndefined();
  });

  it('an invite link carries the host address and the code, and parses back #PR-1', () => {
    const link = execInviteLink('http://host.example:7443/', code);
    expect(link).toBe(`http://host.example:7443/executor/join/${code}`);
    expect(parseExecInviteLink(link)).toEqual({ joinUrl: link, code });
    // TLS and a path prefix behind a reverse proxy; query and fragment are dropped.
    const behind = execInviteLink('https://proxy.example/aio', code);
    expect(parseExecInviteLink(`${behind}?x=1#y`)).toEqual({ joinUrl: behind, code });
    for (const bad of [
      'not a url',
      `ftp://host.example/executor/join/${code}`,
      `http://host.example/executor/join/aioi_short`,
      `http://host.example/executor/${code}`,
      `http://user:pw@host.example/executor/join/${code}`,
    ]) {
      expect(parseExecInviteLink(bad)).toBeUndefined();
    }
  });

  it('the join request and every answer validate; refusals map to their statuses #PR-1', () => {
    const req = { joinNonce: 'Ab_-'.repeat(5) + 'xy', hostname: 'box-a', os: 'darwin', exec: { version: '0.1.0' }, harnesses: ['claude', 'codex'] };
    expect(errors(ExecJoinRequest, req)).toEqual([]);
    expect(check(ExecJoinRequest, { ...req, joinNonce: 'short' })).toBe(false);
    expect(check(ExecJoinRequest, { ...req, harnesses: undefined })).toBe(false);

    expect(errors(ExecJoinPending, { machineId, hostId, state: 'pending' })).toEqual([]);
    expect(check(ExecJoinPending, { machineId, hostId, state: 'approved' })).toBe(false);

    const granted = { machineId, hostId, wsUrl: 'ws://host.example:7443/executor', token, dialToken };
    expect(errors(ExecJoinGranted, granted)).toEqual([]);
    expect(check(ExecJoinGranted, { ...granted, wsUrl: 'http://host.example:7443/executor' })).toBe(false);
    expect(check(ExecJoinGranted, { ...granted, token: 'aiom_x' })).toBe(false);
    expect(check(ExecJoinGranted, { ...granted, dialToken: token })).toBe(false);

    expect(errors(ExecJoinRefused, { error: { code: 'code_used', message: 'another machine holds this invite' } })).toEqual([]);
    expect(EXEC_JOIN_REFUSALS).toEqual({ unknown_code: 404, code_used: 409, expired: 410, rejected: 403 });
    expect(wire.EXEC_JOIN.inviteTtlMs).toBe(7 * 24 * 3600 * 1000);
    expect(check(wire.ExecInviteCode, code)).toBe(true);
    expect(check(wire.ExecInviteCode, code.toUpperCase())).toBe(false);
  });

  it('remote agent reach additions: ExecSessionToken, reachToken in EXEC_OPEN_FIELDS (not refused), rpc/rpc.cancel/rpc.res frames and limits #PR-1 #HX-2', () => {
    const reachToken = `aios_${hostId}_${secret}`;
    expect(check(wire.ExecSessionToken, reachToken)).toBe(true);
    expect(wire.parseSessionTokenHostId(reachToken)).toBe(hostId);
    expect(wire.parseSessionTokenHostId(`aios_${hostId}_short`)).toBeUndefined();
    expect(wire.parseSessionTokenHostId('aiom_bad')).toBeUndefined();

    const openWithToken = { ...open, reachToken };
    expect(errors(ExecHostFrame, openWithToken)).toEqual([]);
    expect(execRefusedField(openWithToken)).toBeUndefined();
    expect(wire.EXEC_OPEN_FIELDS).toContain('reachToken');
    expect(wire.EXEC_REFUSED_FIELDS).not.toContain('reachToken');

    const rpc = { t: 'rpc', id: 'rpc_1', token: reachToken, op: 'listen.next', body: { timeoutMs: 1000 }, deadlineMs: 5000 };
    expect(errors(ExecExecutorFrame, rpc)).toEqual([]);
    expect(check(ExecHostFrame, rpc)).toBe(false);
    expect(wire.parseExecRpc(rpc)).toEqual({ ok: true, frame: rpc });

    const cancel = { t: 'rpc.cancel', id: 'rpc_1' };
    expect(errors(ExecExecutorFrame, cancel)).toEqual([]);
    expect(wire.parseExecRpcCancel(cancel)).toEqual({ ok: true, frame: cancel });

    const resOk = { t: 'rpc.res', id: 'rpc_1', ok: true, value: { session: 's:a' } };
    const resErr = { t: 'rpc.res', id: 'rpc_1', ok: false, error: { code: 'unauthorized', message: 'bad token', retryable: false } };
    expect(errors(ExecHostFrame, resOk)).toEqual([]);
    expect(errors(ExecHostFrame, resErr)).toEqual([]);
    expect(check(ExecExecutorFrame, resOk)).toBe(false);
    expect(wire.parseExecRpcResult(resOk)).toEqual({ ok: true, frame: resOk });
    expect(wire.parseExecRpcResult(resErr)).toEqual({ ok: true, frame: resErr });
    expect(wire.EXEC_RPC_LIMITS).toEqual({
      maxRequestBytes: 256 * 1024,
      maxResponseBytes: 512 * 1024,
      maxInFlightPerLink: 64,
      defaultDeadlineMs: 15_000,
      maxPollWaitMs: 30_000,
      pollWireMarginMs: 5_000,
      clientConnectTimeoutMs: 5_000,
      clientRpcMarginMs: 5_000,
    });
  });

  it('pane-kinds additions: blob.chunk.get / blob.chunk frames, blob.put / blob.put.ack, EXEC_BLOB_LIMITS, and ObserveDeclaration.paneCaps validate cleanly #PR-1 #HX-13', () => {
    expect(wire.EXEC_BLOB_LIMITS).toEqual({
      maxChunkBytes: 256 * 1024,
      chunkTimeoutMs: 15_000,
      maxBlobBytes: 64 * 1024 * 1024,
      maxPutBytes: 20 * 1024 * 1024,
      maxPutsInFlight: 4,
    });
    const ref = `sha256:${'a'.repeat(64)}`;
    expect(errors(ExecExecutorFrame, { t: 'blob.chunk.get', reqId: 'b1', ref, offset: 0, length: 256 * 1024 })).toEqual([]);
    expect(check(ExecExecutorFrame, { t: 'blob.chunk.get', reqId: 'b1', ref, offset: 0, length: 256 * 1024 + 1 })).toBe(false);
    expect(check(ExecExecutorFrame, { t: 'blob.chunk.get', reqId: 'b1', ref, offset: -1, length: 1 })).toBe(false);
    expect(check(ExecHostFrame, { t: 'blob.chunk.get', reqId: 'b1', ref, offset: 0, length: 10 })).toBe(false);

    expect(errors(ExecHostFrame, { t: 'blob.chunk', reqId: 'b1', ref, offset: 0, totalSize: 4, mime: 'image/png', name: 'shot.png', dataBase64: 'YWJjZA==', eof: true })).toEqual([]);
    expect(errors(ExecHostFrame, { t: 'blob.chunk', reqId: 'b1', ref, error: { code: 'forbidden', message: 'not granted' } })).toEqual([]);
    expect(check(ExecExecutorFrame, { t: 'blob.chunk', reqId: 'b1', ref, offset: 0, totalSize: 4, mime: 'image/png', dataBase64: 'YWJjZA==', eof: true })).toBe(false);
    // HX-13: the push, executor to host, and its ack; neither goes the other way.
    expect(errors(ExecExecutorFrame, { t: 'blob.put', reqId: 'p1', ref, offset: 0, totalSize: 4, mime: 'image/png', dataBase64: 'YWJjZA==', eof: true })).toEqual([]);
    expect(check(ExecHostFrame, { t: 'blob.put', reqId: 'p1', ref, offset: 0, totalSize: 4, mime: 'image/png', dataBase64: 'YWJjZA==', eof: true })).toBe(false);
    expect(errors(ExecHostFrame, { t: 'blob.put.ack', reqId: 'p1', ref, offset: 0, stored: true })).toEqual([]);
    expect(errors(ExecHostFrame, { t: 'blob.put.ack', reqId: 'p1', ref, error: { code: 'bad_ref', message: 'x' } })).toEqual([]);
    expect(check(ExecExecutorFrame, { t: 'blob.put.ack', reqId: 'p1', ref, stored: true })).toBe(false);

    const boundPaneCaps = {
      t: 'ev',
      bid,
      esid,
      gen: 8,
      x: 5,
      e: {
        ts: 1,
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'session.bound',
          nativeId: 'n1',
          observe: {
            input: 'pane',
            answers: 'screen',
            interrupt: 'keys',
            fidelity: 'transcript',
            origin: 'pane',
            paneCaps: {
              modelSwitch: 'turn',
              effortSwitch: 'turn',
              efforts: ['low', 'medium', 'high'],
              compact: '/compact',
              plan: true,
            },
          },
        },
      },
    };
    expect(errors(ExecExecutorFrame, boundPaneCaps)).toEqual([]);
  });

  it('executor limits and activeHarnesses in hello, capacity frame, and PlacementMachine validate cleanly and omit absent fields #PR-1 #PL-1', () => {
    expect(errors(ExecHello, { ...hello, limits: { maxConcurrentHarnesses: 4, maxBindings: 12 }, activeHarnesses: 2 })).toEqual([]);
    expect(errors(ExecHello, { ...hello, limits: { maxConcurrentHarnesses: 4 }, activeHarnesses: 0 })).toEqual([]);
    expect(check(ExecHello, { ...hello, limits: { maxConcurrentHarnesses: 0 } })).toBe(false);
    expect(check(ExecHello, { ...hello, activeHarnesses: -1 })).toBe(false);
    expect(errors(ExecExecutorFrame, { t: 'capacity', activeHarnesses: 3 })).toEqual([]);
    expect(check(ExecExecutorFrame, { t: 'capacity', activeHarnesses: -1 })).toBe(false);
    expect(check(ExecHostFrame, { t: 'capacity', activeHarnesses: 1 })).toBe(false);
    expect(errors(PlacementMachine, { name: 'box-a', self: false, state: 'ready', kinds: ['codex'], limits: { maxConcurrentHarnesses: 6 }, activeHarnesses: 1 })).toEqual([]);
    expect(errors(PlacementMachine, { name: 'box-old', self: false, state: 'ready', kinds: ['codex'] })).toEqual([]);
    expect(check(PlacementMachine, { name: 'box-bad', self: false, state: 'ready', kinds: ['codex'], limits: { maxConcurrentHarnesses: 0 } })).toBe(false);
    expect(check(PlacementMachine, { name: 'box-bad', self: false, state: 'ready', kinds: ['codex'], activeHarnesses: -1 })).toBe(false);
  });
});
