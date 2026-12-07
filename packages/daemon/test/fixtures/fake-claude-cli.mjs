#!/usr/bin/env node
import { appendFileSync, existsSync } from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('2.1.291 (Claude Code)\n');
  process.exit(0);
}

const logFile = process.env.FAKE_CLAUDE_LOG || '';
const finishFile = process.env.FAKE_CLAUDE_FINISH_FILE || '';

function log(entry) {
  if (!logFile) return;
  appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ts: Date.now(), ...entry })}\n`);
}

function flagValue(name) {
  const eq = `--${name}=`;
  const direct = argv.find((a) => a.startsWith(eq));
  if (direct) return direct.slice(eq.length);
  const idx = argv.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
  return undefined;
}

const resumeId = flagValue('resume');
const sessionId = resumeId ?? flagValue('session-id') ?? 'sess-fake-1';

// Parse initial --mcp-config and expand ${VAR} placeholders from process.env (as real Claude CLI does).
function expandEnv(str) {
  return typeof str === 'string' ? str.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => process.env[k] ?? '') : str;
}
function normalizeServer(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const headers = {};
  if (cfg.headers && typeof cfg.headers === 'object') {
    for (const [k, v] of Object.entries(cfg.headers)) headers[k] = expandEnv(v);
  }
  return { ...cfg, url: expandEnv(cfg.url), headers };
}

let mcpServers = {};
const rawMcp = flagValue('mcp-config');
if (rawMcp) {
  try {
    const parsed = JSON.parse(rawMcp);
    const src = parsed.mcpServers ?? parsed;
    for (const [name, cfg] of Object.entries(src ?? {})) {
      mcpServers[name] = normalizeServer(cfg);
    }
  } catch {
    // ignore
  }
}

log({
  kind: 'spawn',
  argv,
  resume: resumeId ?? null,
  sessionId,
  initialMcpUrl: mcpServers.agents_io?.url ?? null,
  hasResumeInterruptedTurnEnv: process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN !== undefined,
});

let seq = 0;
let initialized = false;
const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

// Pending can_use_tool control requests (re-offered on initialize).
const pendingPermissions = new Map(); // requestId -> { controlRequest, resolve }

async function callHostMcpSend(text) {
  const srv = mcpServers.agents_io;
  if (!srv || !srv.url) throw new Error('no agents_io MCP server configured');
  const res = await fetch(srv.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(srv.headers ?? {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++seq,
      method: 'tools/call',
      params: { name: 'send_message', arguments: { route: 'current', text } },
    }),
  });
  const bodyText = await res.text();
  log({ kind: 'mcp_call', url: srv.url, status: res.status, ok: res.ok, body: bodyText.slice(0, 400) });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${bodyText}`);
  return bodyText;
}

async function handleUserMessage(msg) {
  const blocks = msg.message?.content ?? [];
  const text = Array.isArray(blocks) ? blocks.map((b) => (typeof b.text === 'string' ? b.text : '')).join(' ') : String(blocks);
  const userUuid = msg.uuid;

  if (text.includes('APPROVAL_AND_MCP')) {
    write({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working before approval' } },
      parent_tool_use_id: null,
      uuid: 'se-1',
      session_id: sessionId,
    });
    write({
      type: 'assistant',
      message: {
        id: 'm-asst-1',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Working before approval' },
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'echo ok' } },
        ],
      },
      parent_tool_use_id: null,
      uuid: 'asst-1',
      session_id: sessionId,
    });

    const permId = 'perm-1';
    const controlReq = {
      type: 'control_request',
      request_id: permId,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'tu-1',
        input: { command: 'echo ok' },
      },
    };
    const answerPromise = new Promise((resolve) => {
      pendingPermissions.set(permId, { controlRequest: controlReq, resolve });
    });
    write(controlReq);

    const decision = await answerPromise;
    log({ kind: 'perm_answered', requestId: permId, decision });

    write({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }] },
      parent_tool_use_id: null,
      uuid: 'tr-1',
      session_id: sessionId,
    });

    // Call the refreshed host MCP endpoint (proves setMcpServers updated URL + bearer token!).
    let mcpOutcome = 'ok';
    try {
      await callHostMcpSend('mcp-from-adopted-turn');
    } catch (err) {
      mcpOutcome = `err:${err.message}`;
    }

    const finalText = `Done after approval and MCP (${mcpOutcome})`;
    write({
      type: 'assistant',
      message: { id: 'm-asst-2', role: 'assistant', content: [{ type: 'text', text: finalText }] },
      parent_tool_use_id: null,
      uuid: 'asst-2',
      session_id: sessionId,
    });
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 20,
      duration_api_ms: 10,
      num_turns: 1,
      result: finalText,
      stop_reason: 'end_turn',
      total_cost_usd: 0.001,
      usage: { input_tokens: 10, output_tokens: 5 },
      modelUsage: {},
      permission_denials: [],
      errors: [],
      user_message_uuids: userUuid ? [userUuid] : [],
      user_message_uuid: userUuid,
      uuid: 'res-1',
      session_id: sessionId,
    });
    return;
  }

  if (text.includes('FINISH_WHILE_DOWN')) {
    write({
      type: 'assistant',
      message: { id: 'm-fwd-1', role: 'assistant', content: [{ type: 'text', text: 'Started before daemon crash' }] },
      parent_tool_use_id: null,
      uuid: 'asst-fwd-1',
      session_id: sessionId,
    });
    // Wait for external trigger file created while daemon is SIGKILLed.
    while (!finishFile || !existsSync(finishFile)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    write({
      type: 'assistant',
      message: { id: 'm-fwd-2', role: 'assistant', content: [{ type: 'text', text: 'Finished while daemon was down' }] },
      parent_tool_use_id: null,
      uuid: 'asst-fwd-2',
      session_id: sessionId,
    });
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 30,
      duration_api_ms: 10,
      num_turns: 1,
      result: 'Finished while daemon was down',
      stop_reason: 'end_turn',
      total_cost_usd: 0.001,
      usage: { input_tokens: 10, output_tokens: 5 },
      modelUsage: {},
      permission_denials: [],
      errors: [],
      user_message_uuids: userUuid ? [userUuid] : [],
      user_message_uuid: userUuid,
      uuid: 'res-fwd-1',
      session_id: sessionId,
    });
    log({ kind: 'finish_while_down_exit' });
    process.exit(0);
  }

  if (text.includes('CUT_WITH_APPROVAL')) {
    write({
      type: 'assistant',
      message: {
        id: 'm-cut-1',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Waiting on approval before cut' },
          { type: 'tool_use', id: 'tu-cut-1', name: 'Bash', input: { command: 'echo cut' } },
        ],
      },
      parent_tool_use_id: null,
      uuid: 'asst-cut-1',
      session_id: sessionId,
    });
    const permId = 'perm-cut-1';
    const controlReq = {
      type: 'control_request',
      request_id: permId,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'tu-cut-1',
        input: { command: 'echo cut' },
      },
    };
    const p = new Promise((resolve) => {
      pendingPermissions.set(permId, { controlRequest: controlReq, resolve });
    });
    write(controlReq);
    await p;
    return;
  }

  // Normal echo turn (verifies --resume on fresh CLI after cut).
  const reply = `echo(${resumeId ? `resume=${resumeId}` : 'fresh'}): ${text.trim()}`;
  write({
    type: 'assistant',
    message: { id: `m-echo-${++seq}`, role: 'assistant', content: [{ type: 'text', text: reply }] },
    parent_tool_use_id: null,
    uuid: `asst-echo-${seq}`,
    session_id: sessionId,
  });
  write({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 5,
    duration_api_ms: 2,
    num_turns: 1,
    result: reply,
    stop_reason: 'end_turn',
    total_cost_usd: 0.001,
    usage: { input_tokens: 5, output_tokens: 5 },
    modelUsage: {},
    permission_denials: [],
    errors: [],
    user_message_uuids: userUuid ? [userUuid] : [],
    user_message_uuid: userUuid,
    uuid: `res-echo-${++seq}`,
    session_id: sessionId,
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    const pendingList = [...pendingPermissions.values()].map((p) => p.controlRequest);
    log({ kind: 'initialize', pendingCount: pendingList.length });
    write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          commands: [],
          output_style: 'default',
          available_output_styles: ['default'],
          models: [],
          account: {},
        },
        pending_permission_requests: pendingList,
        pending_user_dialog_requests: [],
      },
    });
    if (!initialized) {
      initialized = true;
      write({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        uuid: `init-${++seq}`,
        claude_code_version: '2.1.291',
        cwd: process.cwd(),
        tools: [],
        mcp_servers: [],
        model: 'haiku',
        permissionMode: 'default',
        slash_commands: [],
        output_style: 'default',
        skills: [],
        plugins: [],
        apiKeySource: 'none',
      });
    }
    return;
  }

  if (msg.type === 'control_request' && msg.request?.subtype === 'mcp_set_servers') {
    const servers = msg.request.servers ?? {};
    const next = {};
    for (const [name, cfg] of Object.entries(servers)) {
      next[name] = normalizeServer(cfg);
    }
    mcpServers = next;
    log({
      kind: 'mcp_set_servers',
      serverNames: Object.keys(mcpServers),
      agentsIoUrl: mcpServers.agents_io?.url ?? null,
      hasBearerHeader: Boolean(mcpServers.agents_io?.headers?.Authorization?.startsWith('Bearer ')),
    });
    write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: { added: Object.keys(mcpServers), removed: [], errors: {} },
      },
    });
    return;
  }

  if (msg.type === 'control_response' && msg.response?.request_id) {
    const reqId = msg.response.request_id;
    const entry = pendingPermissions.get(reqId);
    if (entry) {
      pendingPermissions.delete(reqId);
      entry.resolve(msg.response);
    }
    return;
  }

  if (msg.type === 'user') {
    void handleUserMessage(msg);
  }
});

process.on('SIGTERM', () => process.exit(0));
