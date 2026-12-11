import type { NoticeBlocked } from '@agents-io/protocol';

/*
 * Claude Code's own blocks, read from what it writes (feature `notice.blocked`): the same rules for a
 * hosted session (the SDK's messages) and a followed one (its transcript lines), so both say the same
 * block the same way. Shapes, as Claude Code 2.1 writes them:
 *
 * - A tool call denied by Claude Code's side: its `tool_result` is an error, and the line carries
 *   `toolDenialKind` (`permission-rule`, `automode-*`; `user-rejected` is a person's own "no",
 *   `interrupted` a stop) and `permissionDecision {decision, source, reasonType, reasonCode,
 *   circuitBreaker}`: `source: "hook"` a PreToolUse hook (its text "PreToolUse:Bash hook error: …"),
 *   `source: "config"` a deny rule or its built-in safety check ("Permission for this command was
 *   denied by a built-in Claude Code safety check, not by the user. …"), `source: "classifier"` /
 *   `automode-*` its auto mode. `source: "user_reject"` is a permission callback's or a person's
 *   answer (agents-io's own, for a hosted session): not the harness's block. Older lines have only
 *   the text: "Permission to use …", "Permission for this …", "PreToolUse:…".
 * - A refusal: an assistant message with `stop_reason: "refusal"` and `stop_details {category,
 *   explanation}`; then Claude Code goes on once (`system` `informational`), falls back to another
 *   model (`system` `model_refusal_fallback`, `fallbackModel`, `apiRefusalCategory`,
 *   `apiRefusalExplanation`), or gives up (`model_refusal_no_fallback`, then a synthetic "API Error:
 *   … safeguards flagged this message" and the turn's end).
 */

type Rec = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const recOf = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined);

const HOOK_ERROR = /^(PreToolUse(?::[^\s]+)?) hook error:\s*([\s\S]*)$/;
const HARNESS_DENIED = /^(?:Permission to use |Permission for this |Claude requested permissions to )/;
const SAFETY_CHECK = /^Permission for this [\s\S]*?built-in Claude Code safety check/;
const FLAGGED = /What was flagged:\s*([\s\S]+)$/;
const AUTO_MODE = /auto[- ]mode|classifier/i;
const SANDBOX = /\bsandbox\b/i;

/** The first sentence of a text (up to its first ". " or line), for words written to the model, not a person. */
function firstSentence(s: string): string {
  const line = s.split('\n')[0]!;
  const m = /^(.+?[.!?])(?:\s|$)/.exec(line);
  return (m ? m[1]! : line).trim();
}

export interface ClaudeToolBlockInput {
  /** The result's text as the model got it. */
  text: string;
  isError: boolean;
  /** The line's `toolDenialKind`, when the transcript has it. */
  denialKind?: unknown;
  /** The line's `permissionDecision`, when the transcript has it. */
  decision?: unknown;
}

/**
 * The block a tool result says Claude Code's side made, without the item (`what`, `itemId`, `title`
 * are the caller's); undefined when it is none: a success, a failure of the tool itself, a person's
 * own "no", a permission callback's answer (agents-io's, already its request's), an interrupt.
 */
export function claudeToolBlock(r: ClaudeToolBlockInput): Pick<NoticeBlocked, 'by' | 'kind' | 'reason'> | undefined {
  if (!r.isError) return undefined;
  const text = r.text.trim().replace(/^Error:\s*/, '');
  const denial = typeof r.denialKind === 'string' ? r.denialKind : undefined;
  const d = recOf(r.decision);
  const source = str(d?.source);
  const decision = str(d?.decision);
  if (denial === 'user-rejected' || denial === 'interrupted' || denial === 'cancelled') return undefined;
  const hook = HOOK_ERROR.exec(text);
  if (source === 'hook' || hook) {
    const name = hook?.[1] ?? str(d?.reasonCode)?.replace(/^hook:/, '') ?? 'PreToolUse';
    return { by: 'hook', kind: `${name} hook`, ...(hook?.[2]?.trim() ? { reason: hook[2].trim() } : text && !hook ? { reason: text } : {}) };
  }
  if (source === 'sandbox' || (d && SANDBOX.test(`${str(d.reasonType) ?? ''} ${str(d.reasonCode) ?? ''}`))) {
    return { by: 'sandbox', ...(str(d?.reasonCode) ? { kind: str(d?.reasonCode) } : {}), ...(text ? { reason: firstSentence(text) } : {}) };
  }
  if (source === 'user_reject') return undefined;
  // An explicit accept/allow means the harness let the call run. A non-zero exit or a tool
  // error after it (a failing test suite, signal 139, …) is the tool's own failure, not a
  // permission block. Claude Code 2.1 stamps every bypass-mode result — successes and
  // failures alike — with `{decision:'accept', source:'config', reasonType:'mode'}`, so keying
  // off `source === 'config'` alone turned ordinary command failures into false "permission
  // rule" cards (and their long ids into the bad-ev poison frames). Explicit denial markers
  // still win over an accept-shaped record.
  const accepted = decision === 'accept' || decision === 'allow' || decision === 'allowed';
  if (accepted && denial === undefined && !HARNESS_DENIED.test(text) && !SAFETY_CHECK.test(text)) return undefined;
  const auto = (denial !== undefined && denial.startsWith('automode')) || source === 'classifier' || source === 'mode' || (source === undefined && AUTO_MODE.test(text.slice(0, 200)) && HARNESS_DENIED.test(text));
  const safety = str(d?.reasonType) === 'safetyCheck' || SAFETY_CHECK.test(text);
  if (source === 'config' || source === 'classifier' || source === 'mode' || auto || safety || HARNESS_DENIED.test(text)) {
    const breaker = str(d?.circuitBreaker);
    const kind = auto ? 'auto mode' : safety ? `safety check${breaker ? ` (${breaker})` : ''}` : 'permission rule';
    const flagged = FLAGGED.exec(text)?.[1]?.trim();
    const reason = text ? (flagged ? `${firstSentence(text)} ${flagged}` : firstSentence(text)) : undefined;
    return { by: 'harness', kind, ...(reason ? { reason } : {}) };
  }
  return undefined;
}

/** A refused assistant message's own words for why (`stop_details`): its category and explanation. */
export function claudeRefusalDetails(message: unknown): { kind?: string; reason?: string } {
  const sd = recOf(recOf(message)?.stop_details);
  const kind = str(sd?.category);
  const reason = str(sd?.explanation);
  return { ...(kind ? { kind } : {}), ...(reason ? { reason } : {}) };
}

/**
 * A `system` line (or SDK system message) about a refusal: `model_refusal_fallback` (another model
 * answers: the harness went on), `model_refusal_no_fallback` (it gave up), or another
 * `model_refusal_*`. Undefined for anything else.
 */
export function claudeRefusalSystem(m: Rec): NoticeBlocked | undefined {
  const sub = str(m.subtype);
  if (!sub?.startsWith('model_refusal_')) return undefined;
  const kind = str(m.apiRefusalCategory) ?? str(m.api_refusal_category) ?? str(m.category);
  const explanation = str(m.apiRefusalExplanation) ?? str(m.api_refusal_explanation) ?? str(m.explanation);
  const content = str(m.content);
  const to = str(m.fallbackModel) ?? str(m.fallback_model);
  if (sub === 'model_refusal_fallback') {
    // Its own words say what it did ("… Switched to Opus 4.8."); else the provider's explanation, and the model it went on with.
    const said = content ? content.split('\n\n')[0] : undefined;
    const reason = said ?? (explanation ? `${explanation}${to ? ` Switched to ${to}.` : ''}` : to ? `Switched to ${to}.` : undefined);
    return { by: 'policy', what: 'reply', ...(kind ? { kind } : {}), ...(reason ? { reason } : {}), remedy: 'none', wentOn: true };
  }
  const reason = explanation ?? (content ? content.split('\n\n')[0] : undefined);
  return { by: 'policy', what: 'reply', ...(kind ? { kind } : {}), ...(reason ? { reason } : {}), ...(sub === 'model_refusal_no_fallback' ? { stopped: true } : {}) };
}
