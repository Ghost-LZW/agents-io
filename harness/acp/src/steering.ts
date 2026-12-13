import type { ContentBlock, InitializeResponse } from '@agentclientprotocol/sdk';
import type { SteerResult } from '@agents-io/protocol';
import { obj, str } from './dialects.js';
import type { AcpFlavor } from './flavors.js';
import type { AcpLink } from './session.js';

export type SteeringMode = 'prompt' | 'extension' | 'kiro' | 'fx';

export function steeringMode(flavor: AcpFlavor, init: InitializeResponse): SteeringMode | undefined {
  if (flavor.promptSteers) return 'prompt';
  // This extension is shared by Claude, Codex, Pi and OMP. Discover it on
  // the actual connection, including adapters with a different program name.
  if (obj(obj(init._meta)?.steering)?.supported === true) return 'extension';
  const meta = obj(init.agentCapabilities?._meta);
  if (flavor.name === 'fx' && obj(meta?.fx)?.steering === true) return 'fx';
  if (flavor.name === 'kiro' && (/^v?3\./.test(init.agentInfo?.version ?? '') || obj(meta?.kiro)?.steering === true)) return 'kiro';
  return;
}

// Sent and read are distinct. A terminal response to the original prompt
// can race the extension's response. Keep both on the same turn until the
// outstanding requests settle. No notification carries input to a new turn.
export class SteeringReceipts {
  private pending = new Set<Promise<SteerResult>>();
  private queued = new Map<string, string>();
  private early = new Set<string>();
  private known = new Set<string>();
  private sending = 0;

  constructor(
    private link: AcpLink,
    private sessionId: string,
    private read: (inputId: string) => void,
  ) {}

  inject(mode: 'kiro' | 'extension', inputId: string, prompt: ContentBlock[]): Promise<SteerResult> {
    const reply = this.request(mode, inputId, prompt);
    this.pending.add(reply);
    void reply.then(() => this.pending.delete(reply));
    return reply;
  }

  async settle() {
    if (this.pending.size) await Promise.all(this.pending);
  }

  private async request(mode: 'kiro' | 'extension', inputId: string, prompt: ContentBlock[]): Promise<SteerResult> {
    const sessionId = this.sessionId;
    this.sending++;
    try {
      if (mode === 'extension') {
        // Without idleBehavior some agents start a detached turn if the
        // running prompt just ended. Only the host owns that fallback.
        const result = obj(
          await this.link.request(
            '_session/steering',
            {
              sessionId,
              prompt,
              _meta: { steering: { idleBehavior: 'promptRequired' } },
            },
            5_000,
          ),
        );
        if (result?.outcome === 'injected') {
          this.read(inputId);
          return 'steered';
        }
        if (result?.outcome === 'promptRequired' || result?.outcome === 'failed') return 'not_steerable';
        return 'unconfirmed';
      }
      const message = prompt.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
      const result = obj(await this.link.request('_session/steer', { sessionId, message }, 5000));
      const id = str(result?.messageId);
      if (result?.queued === false) return 'not_steerable';
      if (result?.queued !== true || !id || this.known.has(id)) return 'unconfirmed';
      this.known.add(id);
      if (this.early.delete(id)) {
        this.read(inputId);
        return 'steered';
      }
      this.queued.set(id, inputId);
      // Kiro acknowledged enqueue only. Wait for the matching injected
      // notification. A missing receipt never gives permission to resend.
      return 'unconfirmed';
    } catch (err) {
      const code = obj(err)?.code;
      return code === -32601 || code === -32602 ? 'not_steerable' : 'unconfirmed';
    } finally {
      if (!--this.sending) this.early.clear();
    }
  }

  kiroUpdate(raw: unknown) {
    const update = obj(raw);
    const id = str(update?.messageId);
    if (update?.kind !== 'steering_injected' || !id) return;
    const input = this.queued.get(id);
    if (input) {
      this.queued.delete(id);
      this.read(input);
    } else if (this.sending && !this.known.has(id) && this.early.size < 128) this.early.add(id);
  }
}
