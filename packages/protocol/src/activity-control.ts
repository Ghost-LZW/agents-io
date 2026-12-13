import { randomUUID } from 'node:crypto';

/** A live tool call, never a client-supplied process or provider task ID. */
export type ActivityControl = {
  itemId: string;
  turnId?: string;
  action: 'inspect' | 'stop' | 'background';
  token?: string;
};
export type ActivityReply = {
  state: 'available' | 'unsupported' | 'gone' | 'stopping' | 'stopped' | 'backgrounded' | 'refused' | 'unconfirmed';
  token?: string;
  stop?: true;
  background?: true;
};
export function activityControl(value: unknown): ActivityControl | undefined {
  const v = value as ActivityControl;
  if (!v || !['inspect', 'stop', 'background'].includes(v.action) ||
      typeof v.itemId !== 'string' || !v.itemId || v.itemId.length > 512 ||
      (v.turnId !== undefined && (typeof v.turnId !== 'string' || !v.turnId || v.turnId.length > 512)) ||
      (v.action !== 'inspect' && (typeof v.token !== 'string' || !v.token || v.token.length > 128))) return;
  return { itemId: v.itemId, action: v.action, ...(v.turnId ? { turnId: v.turnId } : {}), ...(v.action !== 'inspect' ? { token: v.token } : {}) };
}

// A fresh call can reuse both a provider task id and a tool call id. The ticket follows the exact
// in-memory launch and expires on rebind, replacement, final status, or successful dispatch.
export class ActivityControls {
  private readonly tickets = new WeakMap<object, string>();
  private readonly pending = new WeakSet<object>();
  async run(
    target: object, request: ActivityControl, can: { stop?: boolean; background?: boolean },
    send: (action: 'stop' | 'background') => Promise<ActivityReply>,
  ): Promise<ActivityReply> {
    if (this.pending.has(target)) return { state: 'unconfirmed' };
    if (!can.stop && !can.background) return { state: 'unsupported' };
    if (request.action === 'inspect') {
      const token = this.tickets.get(target) ?? randomUUID();
      this.tickets.set(target, token);
      return { state: 'available', token, ...(can.stop ? { stop: true } : {}), ...(can.background ? { background: true } : {}) };
    }
    if (!request.token || request.token !== this.tickets.get(target)) return { state: 'gone' };
    if (!can[request.action]) return { state: 'unsupported' };
    this.tickets.delete(target);
    this.pending.add(target);
    try { return await send(request.action); }
    catch { return { state: 'unconfirmed' }; }
    finally { this.pending.delete(target); }
  }
}
