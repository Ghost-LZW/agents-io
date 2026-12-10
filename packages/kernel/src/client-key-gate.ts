import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, relative } from 'node:path';
import type { ClientKeyBounds, ClientKeyScope } from '@agents-io/protocol';
import { refusal, type CreateRefusal } from './session-create.js';

/*
 * Strict default-deny frame scope table and bounds helpers for scoped client keys (CK-2, CK-3, CK-4).
 *
 * Every frame received on a `/ws` connection authenticated with a scoped client key (`aioc_`) passes
 * through `classifyClientKeyFrame` BEFORE any host or client frame handler runs. Anything not
 * explicitly listed here is refused (`forbidden`), regardless of what scopes the key holds.
 */

export type ClientKeyFrameClassification =
  | { kind: 'scoped'; scope: ClientKeyScope; label: string }
  | { kind: 'forbidden'; label: string; reason: string };

/**
 * Map a raw decoded frame to the single `ClientKeyScope` required to execute it, or `forbidden`
 * when no scoped client key may ever send that frame.
 */
export function classifyClientKeyFrame(raw: unknown): ClientKeyFrameClassification {
  if (!raw || typeof raw !== 'object') {
    return { kind: 'forbidden', label: 'invalid', reason: 'malformed frame' };
  }
  const f = raw as { type?: unknown; command?: { type?: unknown }; target?: unknown };
  const type = typeof f.type === 'string' ? f.type : '';
  switch (type) {
    case 'machines':
      return { kind: 'scoped', scope: 'machines:read', label: 'machines' };
    case 'models':
      return { kind: 'scoped', scope: 'models:read', label: 'models' };
    case 'session.create':
      return { kind: 'scoped', scope: 'sessions:create', label: 'session.create' };
    case 'sessions':
    case 'sessions.past':
    case 'session.info':
    case 'session.history':
    case 'session.read':
    case 'session.config':
    case 'requests.list':
      return { kind: 'scoped', scope: 'sessions:read', label: type };
    case 'session.config.set':
    case 'session.archive':
    case 'session.close':
    case 'session.rename':
      return { kind: 'scoped', scope: 'sessions:control', label: type };
    case 'session.files':
    case 'session.item.diff':
    case 'session.diff.file':
    case 'session.git.status':
    case 'session.git.diff':
    case 'session.fs.list':
    case 'session.fs.read':
    case 'session.fs.find':
      return { kind: 'scoped', scope: 'sessions:files', label: type };
    case 'blob.put':
      return { kind: 'scoped', scope: 'blobs:put', label: 'blob.put' };
    case 'wait.add':
    case 'wait.remove':
    case 'wait.resume':
    case 'wait.list':
    case 'notices.read':
    case 'notices.ack':
      return { kind: 'scoped', scope: 'waits', label: type };
    case 'session.tell':
      if (f.target === 'owner') {
        return { kind: 'scoped', scope: 'tell:owner', label: 'session.tell(owner)' };
      }
      return {
        kind: 'forbidden',
        label: 'session.tell',
        reason: 'a scoped client key may only send session.tell with target "owner" (scope tell:owner)',
      };
    case 'command': {
      const cmdType = f.command && typeof f.command === 'object' && typeof f.command.type === 'string' ? f.command.type : '';
      if (cmdType === 'subscribe' || cmdType === 'unsubscribe') {
        return { kind: 'scoped', scope: 'sessions:read', label: `command:${cmdType}` };
      }
      if (cmdType === 'input' || cmdType === 'interrupt' || cmdType === 'control') {
        return { kind: 'scoped', scope: 'sessions:control', label: `command:${cmdType}` };
      }
      if (cmdType === 'resolve') {
        return {
          kind: 'forbidden',
          label: 'command:resolve',
          reason: 'a scoped client key cannot resolve requests on the owner\'s behalf',
        };
      }
      return {
        kind: 'forbidden',
        label: cmdType ? `command:${cmdType}` : 'command',
        reason: `command ${cmdType || '(unknown)'} is not permitted for a scoped client key`,
      };
    }
    default:
      return {
        kind: 'forbidden',
        label: type || '(unknown)',
        reason: `${type || 'this frame'} is not permitted for a scoped client key`,
      };
  }
}

/** Check whether a local path lies under at least one of `roots` (by realpath, expanding leading `~`). */
export function localPathUnderRoots(targetPath: string, roots: readonly string[], home: string = homedir()): boolean {
  const expand = (p: string): string => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);
  const expandedTarget = expand(targetPath);
  if (!isAbsolute(expandedTarget)) return false;
  let real: string;
  try {
    real = realpathSync(expandedTarget);
    if (!statSync(real).isDirectory()) return false;
  } catch {
    return false;
  }
  for (const root of roots) {
    let r: string;
    try {
      r = realpathSync(expand(root));
    } catch {
      continue;
    }
    const rel = relative(r, real);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true;
  }
  return false;
}

/**
 * Normalize a remote POSIX path (`/` or `~` / `~/...`).
 * Rejects empty strings, relative paths, and `~/` paths whose `..` segments escape above `~`.
 */
export function normalizeRemotePath(p: string): string | undefined {
  const trimmed = p.trim();
  if (!trimmed) return undefined;
  if (trimmed === '~') return '~';
  if (trimmed.startsWith('~/')) {
    const rel = posix.normalize(trimmed.slice(2).replace(/^\/+/, ''));
    if (rel === '..' || rel.startsWith('../')) return undefined;
    return rel === '.' || rel === '' ? '~' : `~/${rel}`;
  }
  if (!trimmed.startsWith('/')) return undefined;
  return posix.normalize(trimmed);
}

/** Lexical normalized path prefix check for remote working directories against `bounds.cwdRoots`. */
export function remotePathUnderRoots(targetPath: string, roots: readonly string[]): boolean {
  const nt = normalizeRemotePath(targetPath);
  if (!nt) return false;
  for (const root of roots) {
    const nr = normalizeRemotePath(root);
    if (!nr) continue;
    if (nt === nr) return true;
    const prefix = nr === '/' ? '/' : `${nr}/`;
    if (nt.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Default permission profiles allowed for a scoped client key when `bounds.permissionModes` is unset.
 * Fail closed: a scoped client key never gets `bypass` unless explicitly granted in `bounds.permissionModes`
 * AND permitted by the agent and tenant policy.
 */
export const DEFAULT_CLIENT_KEY_PERMISSION_MODES: readonly string[] = ['restricted'];

/** Check `bounds.agents`, `bounds.machines`, `bounds.models`, `bounds.harnesses`, `bounds.cwdRoots`, and `bounds.permissionModes`. */
export function checkClientKeyCreateBounds(params: {
  clientId: string;
  bounds?: ClientKeyBounds;
  agent: string;
  agentConfigured: boolean;
  machine: string;
  local: boolean;
  effectiveCwd?: string;
  harnessTarget?: string;
  harnessKind?: string;
  requestedModel?: string;
  effectiveProfile: string;
}): CreateRefusal | undefined {
  const { clientId, bounds } = params;
  if (!params.agentConfigured) {
    return refusal('launch_not_allowed', `client key ${clientId} may only create sessions for configured agents`, { fields: ['agent'], agent: params.agent });
  }
  if (bounds?.agents !== undefined && !bounds.agents.includes(params.agent)) {
    return refusal('launch_not_allowed', `client key ${clientId} is not allowed to create sessions for agent ${params.agent}`, {
      fields: ['agent'],
      agent: params.agent,
      allowed: bounds.agents,
    });
  }
  if (bounds?.machines !== undefined && bounds.machines !== '*' && !bounds.machines.includes(params.machine)) {
    return refusal('launch_not_allowed', `client key ${clientId} is not allowed to place sessions on machine ${params.machine}`, {
      fields: ['machine'],
      machine: params.machine,
      allowed: bounds.machines,
    });
  }
  if (bounds?.models !== undefined && params.requestedModel !== undefined) {
    const ok =
      bounds.models === '*'
        ? !params.requestedModel.startsWith('id:')
        : bounds.models.includes(params.requestedModel);
    if (!ok) {
      return refusal('launch_not_allowed', `client key ${clientId} is not allowed to use model ${params.requestedModel}`, {
        fields: ['model'],
        model: params.requestedModel,
      });
    }
  }
  if (bounds?.harnesses !== undefined && params.harnessTarget !== undefined) {
    const allowed = bounds.harnesses.includes(params.harnessTarget) || (params.harnessKind !== undefined && bounds.harnesses.includes(params.harnessKind));
    if (!allowed) {
      return refusal('launch_not_allowed', `client key ${clientId} is not allowed to use harness ${params.harnessTarget}`, {
        fields: ['harness'],
        harness: params.harnessTarget,
        ...(params.harnessKind !== undefined ? { kind: params.harnessKind } : {}),
        allowed: bounds.harnesses,
      });
    }
  }
  if (bounds?.cwdRoots !== undefined) {
    if (!params.effectiveCwd) {
      return refusal('cwd_refused', `client key ${clientId} requires a cwd within its allowed cwdRoots`, {
        fields: ['cwd'],
        machine: params.machine,
      });
    }
    const ok = params.local
      ? localPathUnderRoots(params.effectiveCwd, bounds.cwdRoots)
      : remotePathUnderRoots(params.effectiveCwd, bounds.cwdRoots);
    if (!ok) {
      return refusal('cwd_refused', `cwd ${params.effectiveCwd} is outside client key ${clientId}'s allowed cwdRoots`, {
        fields: ['cwd'],
        path: params.effectiveCwd,
        machine: params.machine,
      });
    }
  }
  const allowedModes = bounds?.permissionModes ?? DEFAULT_CLIENT_KEY_PERMISSION_MODES;
  if (!allowedModes.includes(params.effectiveProfile)) {
    return refusal(
      'launch_not_allowed',
      `client key ${clientId} is not allowed to create a session with permission mode ${params.effectiveProfile} (allowed: ${allowedModes.join(', ') || 'none'})`,
      {
        fields: ['permissionMode'],
        permissionMode: params.effectiveProfile,
        allowed: allowedModes,
      },
    );
  }
  return undefined;
}
