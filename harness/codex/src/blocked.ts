import type { NoticeBlocked } from '@agents-io/protocol';

/*
 * Codex's own blocks, read from what it writes (feature `notice.blocked`): the same rules for a hosted
 * session (app-server items) and a followed one (rollout lines). Shapes, as Codex 0.15x writes them:
 *
 * - Its auto review (the guardian) rejected a call: the call's output (or a failed MCP call's result)
 *   reads `… Rejected("This action was rejected due to unacceptable risk.\nReason: <why>\n…")`;
 *   the app-server also says `item/autoApprovalReview/completed` with `review.status: "denied"`.
 * - Its exec policy rejected a command: `Rejected("`<cmd>` rejected: <why>")`.
 * - A tool's own safety policy: "Computer Use is not allowed to use the app '<id>' for safety
 *   reasons.", "Browser Use rejected this action due to browser security policy. Reason: …".
 * - The sandbox: no field says it; a command that failed with "Operation not permitted" (EPERM) while
 *   a sandbox is on.
 * - The model's provider: a turn failed with `cyberPolicy`, `bioPolicy` or
 *   `misalignmentPolicyViolation` (`map.ts` `turnEnd`: `declined`).
 */

const unescape = (s: string): string => s.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\\\"/g, '"').replace(/\\"/g, '"');

const RISK = /This action was rejected due to unacceptable risk\.\s*(?:\\+n|\n)\s*Reason:\s*([\s\S]*?)(?:\\+n|\n|"\)|$)/;
const EXEC_POLICY = /Rejected\(\\*"`([^`]+)` rejected:\s*([\s\S]*?)(?:\\*"\)|$)/;
const COMPUTER_USE = /^(Computer Use is not allowed to use the app [^\n]*? for safety reasons\.)/m;
const BROWSER = /(Browser Use rejected this action due to browser security policy\.[^\n]*)/;
const EPERM = /\b(?:Operation not permitted|EPERM)\b/;

/** Codex's policy errors that are the model's provider refusing (`map.ts` `DECLINED_ERRORS`). */
export const CODEX_POLICY_ERRORS: ReadonlySet<string> = new Set(['cyberPolicy', 'bioPolicy', 'misalignmentPolicyViolation', 'cyber_policy', 'bio_policy', 'misalignment_policy_violation']);

/**
 * The block a failed call's output says Codex's side made (`what`, `itemId`, `title` are the caller's);
 * undefined when it is none. `sandboxed`: a sandbox was on for the call (only then is an EPERM the
 * sandbox's).
 */
export function codexOutputBlock(output: string, o: { sandboxed?: boolean } = {}): Pick<NoticeBlocked, 'by' | 'kind' | 'reason'> | undefined {
  if (!output) return undefined;
  const risk = RISK.exec(output);
  if (risk) return { by: 'harness', kind: 'auto review', ...(risk[1]?.trim() ? { reason: unescape(risk[1]).trim() } : {}) };
  const policy = EXEC_POLICY.exec(output);
  if (policy) return { by: 'harness', kind: 'exec policy', reason: unescape(policy[2] ?? '').trim() || `${unescape(policy[1]!)} rejected` };
  const computer = COMPUTER_USE.exec(output);
  if (computer) return { by: 'harness', kind: 'computer use', reason: computer[1]! };
  const browser = BROWSER.exec(output);
  if (browser) return { by: 'harness', kind: 'browser use', reason: browser[1]!.trim() };
  if (o.sandboxed && EPERM.test(output)) {
    const line = output.split('\n').find((l) => EPERM.test(l))?.trim();
    return { by: 'sandbox', ...(line ? { reason: line.slice(0, 300) } : {}) };
  }
  return undefined;
}

/** Whether a sandbox mode (or a `sandbox_policy.type`) puts commands in a sandbox: anything but full access. */
export function codexSandboxed(mode: unknown): boolean | undefined {
  if (typeof mode !== 'string' || !mode) return undefined;
  return !/danger|full[-_]?access|disabled|none/i.test(mode);
}
