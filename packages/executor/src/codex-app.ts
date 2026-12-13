import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { assertPrivateSocket, connectUnix, RpcClient } from '@agents-io/harness-codex';

/** The Desktop launcher and observer share only this user's dedicated server for this Codex home.
 * Never attach to a TUI daemon or infer a writer from a rollout, a title or the most recent thread.
 * No socket path or local launch metadata crosses the executor link. */
export function codexAppPaths(home: string) {
  const canonical = realpathSync(home);
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 20);
  const stateDir = join(homedir(), '.agents-io', 'codex-app', hash);
  return { home: canonical, stateDir, socket: join(stateDir, 'app.sock') };
}

export type AppServer = ReturnType<typeof codexAppPaths> & { pid: number };

export function recordedAppServer(home: string): AppServer | undefined {
  try {
    const paths = codexAppPaths(home);
    if (!existsSync(paths.socket)) return;
    const state = JSON.parse(readFileSync(join(paths.stateDir, 'server.json'), 'utf8'));
    if (!Number.isSafeInteger(state?.pid) || state.pid <= 0 || state.socket !== paths.socket) return;
    return { ...paths, pid: state.pid };
  } catch {
    return;
  }
}

export type AppThread = {
  id: string;
  cwd: string;
  path: string;
  startedAt: number;
  state: 'idle' | 'running' | 'requires_action';
  version?: string;
};

interface Thread {
  id: string;
  source: unknown;
  threadSource: unknown;
  canAcceptDirectInput: boolean;
  ephemeral: boolean;
  parentThreadId?: string;
  attachedToThreadId?: string;
  path?: string;
  cwd?: string;
  cliVersion?: string;
  createdAt: number;
  status?: { type: string; activeFlags?: string[] };
}

export async function withAppServer<T>(server: AppServer, fn: (rpc: RpcClient) => Promise<T>, timeout = 3000): Promise<T> {
  assertPrivateSocket(server.socket);
  const rpc = new RpcClient(await connectUnix(server.socket, timeout), timeout);
  try {
    // An observer must never decline a request directed to the Desktop client.
    rpc.onServerRequest(() => {});
    const init = await rpc.request<{ codexHome?: string }>('initialize', {
      clientInfo: { name: 'agents_io', version: '1' },
      capabilities: { experimentalApi: true },
    });
    if (init.codexHome && realpathSync(init.codexHome) !== server.home) throw new Error('Codex App Server uses a different CODEX_HOME');
    rpc.notify('initialized');
    return await fn(rpc);
  } finally {
    rpc.close();
  }
}

/** thread/list omits fields needed to distinguish an ordinary user chat from an auxiliary one.
 * Reading metadata never resumes an idle writer and never subscribes to the conversation. */
async function readThread(rpc: RpcClient, home: string, id: string): Promise<AppThread | undefined> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return;
  const { thread: t } = await rpc.request<{ thread: Thread }>('thread/read', { threadId: id, includeTurns: false });
  if (t?.id !== id || t.ephemeral !== false || t.parentThreadId || t.attachedToThreadId ||
      t.threadSource !== 'user' || t.canAcceptDirectInput !== true || (t.source !== 'vscode' && t.source !== 'appServer') ||
      !t.path || !t.cwd || !isAbsolute(t.cwd) || !Number.isSafeInteger(t.createdAt) || t.createdAt < 0) return;
  const status = t.status;
  if (!status || (status.type !== 'idle' && status.type !== 'active')) return;
  const path = realpathSync(t.path);
  if (!path.startsWith(join(home, 'sessions') + sep) || !path.endsWith(`-${id}.jsonl`) || !statSync(path).isFile()) return;
  const state = status.type === 'idle' ? 'idle' : status.activeFlags?.some(f => f === 'waitingOnApproval' || f === 'waitingOnUserInput') ? 'requires_action' : 'running';
  return { id, cwd: realpathSync(t.cwd), path, startedAt: t.createdAt * 1000, state, ...(typeof t.cliVersion === 'string' ? { version: t.cliVersion.slice(0, 64) } : {}) };
}

/** Only the threads actually loaded by this server. Stored history from other clients is not live.
 * Small batches keep a large Desktop from serializing a whole executor scan. */
export async function appThreads(server: AppServer): Promise<AppThread[]> {
  return withAppServer(server, async (rpc) => {
    const threads: AppThread[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page: { data: string[]; nextCursor?: string } = await rpc.request('thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      const batch = page.data.filter(id => typeof id === 'string' && !seen.has(id) && seen.add(id));
      for (let i = 0; i < batch.length; i += 8) {
        const rows = await Promise.all(batch.slice(i, i + 8).map(id => readThread(rpc, server.home, id).catch(() => undefined)));
        for (const row of rows) if (row) threads.push(row);
      }
      cursor = page.nextCursor;
      if (!cursor || cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (true);
    return threads;
  });
}

export type AppTarget = { server: AppServer; thread: AppThread };

/** Re-prove the exact live writer and the original project just before a command. No resume or
 * launch overrides. In particular, an unavailable owner must never cause a new thread or a retry. */
export async function appCommand<T>(target: AppTarget, fn: (rpc: RpcClient, current: AppThread) => Promise<T>): Promise<T> {
  const { server, thread } = target;
  const unavailable = () => Object.assign(new Error('Open this conversation in Codex App started with aio exec codex-app start'), { code: 'input_unavailable' });
  if (recordedAppServer(server.home)?.pid !== server.pid) throw unavailable();
  return withAppServer(server, async rpc => {
    const current = await readThread(rpc, server.home, thread.id);
    if (!current || current.path !== thread.path || current.cwd !== thread.cwd) throw unavailable();
    return fn(rpc, current);
  }, 6000);
}
