#!/usr/bin/env node
/**
 * Reference poll-mode event-source provider for GitHub Notifications.
 *
 * Zero external dependencies — uses Node's built-in `fetch`.
 *
 * Input (stdin JSON):
 *   { "cursor": string | null, "state": { "lastModified"?: string } | null, "provider": string, "account": string }
 *
 * Environment variables:
 *   GITHUB_TOKEN         - Personal access token or fine-grained token (required; NEVER logged or stored)
 *   GITHUB_API_URL       - Base API URL (default: https://api.github.com)
 *   GITHUB_ALL           - Set to "true" to include read notifications (default: false)
 *   GITHUB_PARTICIPATING - Set to "true" to only fetch directly participating notifications (default: false)
 *   AIO_PROVIDER_ID      - Provider identifier injected by the host runtime
 *   AIO_PROVIDER_CURSOR  - Fallback cursor injected by the host runtime
 *
 * Output (stdout JSONL):
 *   { "type": "inbound", "dedupKey": "<id>:<updated_at>", "envelope": InboundEnvelope }
 *   { "type": "state", "cursor": "<latest updated_at>", "state": { "lastModified": "..." } }
 */

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  }
  const text = chunks.join('').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeJsonLine(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function isNewerIso(candidate, current) {
  if (!candidate || typeof candidate !== 'string') return false;
  if (!current || typeof current !== 'string') return true;
  const a = Date.parse(candidate);
  const b = Date.parse(current);
  if (!Number.isNaN(a) && !Number.isNaN(b)) {
    return a > b;
  }
  return candidate > current;
}

function compareIsoAsc(a, b) {
  const ta = Date.parse(a ?? '');
  const tb = Date.parse(b ?? '');
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) return ta - tb;
  return String(a ?? '').localeCompare(String(b ?? ''));
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    process.stderr.write('github-notifications: GITHUB_TOKEN environment variable is required\n');
    process.exit(1);
  }

  const input = await readStdin();
  const providerId =
    (typeof input.provider === 'string' && input.provider) ||
    process.env.AIO_PROVIDER_ID ||
    'github-notifications';
  const currentCursor =
    typeof input.cursor === 'string' && input.cursor.length > 0
      ? input.cursor
      : process.env.AIO_PROVIDER_CURSOR || null;
  const prevState =
    input.state && typeof input.state === 'object' && !Array.isArray(input.state)
      ? input.state
      : {};
  const prevLastModified =
    typeof prevState.lastModified === 'string' && prevState.lastModified.length > 0
      ? prevState.lastModified
      : null;

  const baseUrl = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const url = new URL(`${baseUrl}/notifications`);
  if (currentCursor) {
    url.searchParams.set('since', currentCursor);
  }
  if (process.env.GITHUB_ALL === 'true') {
    url.searchParams.set('all', 'true');
  }
  if (process.env.GITHUB_PARTICIPATING === 'true') {
    url.searchParams.set('participating', 'true');
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'agents-io-github-notifications-provider',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (prevLastModified) {
    headers['If-Modified-Since'] = prevLastModified;
  }

  let res;
  try {
    res = await fetch(url, { method: 'GET', headers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`github-notifications: request failed: ${msg}\n`);
    process.exit(1);
  }

  const responseLastModified = res.headers.get('last-modified') || prevLastModified;

  if (res.status === 304) {
    await res.body?.cancel();
    writeJsonLine({
      type: 'state',
      cursor: currentCursor,
      state: responseLastModified ? { lastModified: responseLastModified } : {},
    });
    return;
  }

  if (!res.ok) {
    process.stderr.write(
      `github-notifications: API returned HTTP ${res.status} ${res.statusText}\n`,
    );
    process.exit(1);
  }

  let notifications;
  try {
    notifications = await res.json();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`github-notifications: invalid JSON response: ${msg}\n`);
    process.exit(1);
  }

  if (!Array.isArray(notifications)) {
    process.stderr.write('github-notifications: expected JSON array from /notifications\n');
    process.exit(1);
  }

  const sorted = [...notifications].sort((a, b) => compareIsoAsc(a?.updated_at, b?.updated_at));
  let latestCursor = currentCursor;

  for (const item of sorted) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '');
    const updatedAt = typeof item.updated_at === 'string' ? item.updated_at : '';
    if (!id || !updatedAt) continue;

    if (isNewerIso(updatedAt, latestCursor)) {
      latestCursor = updatedAt;
    }

    const repoFullName =
      typeof item.repository?.full_name === 'string' && item.repository.full_name
        ? item.repository.full_name
        : 'unknown/repo';
    const subjectTitle =
      typeof item.subject?.title === 'string' && item.subject.title
        ? item.subject.title
        : '(untitled)';
    const subjectType =
      typeof item.subject?.type === 'string' && item.subject.type
        ? item.subject.type
        : 'Notification';
    const subjectUrl = typeof item.subject?.url === 'string' ? item.subject.url : undefined;
    const reason = typeof item.reason === 'string' ? item.reason : 'subscribed';
    const sentAtMs = Date.parse(updatedAt);

    const dedupKey = `${id}:${updatedAt}`;
    const sourceKind = subjectType === 'PullRequest' ? 'pr_event' : 'extension_event';

    const envelope = {
      v: 1,
      id: `github-notification:${id}:${updatedAt}`,
      channel: 'provider',
      account: providerId,
      conversation: {
        id: `github:${repoFullName}`,
        kind: 'other',
        threadId: id,
      },
      sender: {
        channelUserId: `github:${repoFullName}`,
        displayName: repoFullName,
        evidence: 'none',
      },
      content: [
        {
          type: 'text',
          text: `[${repoFullName}] (${reason}) ${subjectType}: ${subjectTitle}`,
        },
        {
          type: 'event',
          name: 'github.notification',
          data: {
            notificationId: id,
            reason,
            repository: repoFullName,
            subjectType,
            subjectTitle,
            ...(subjectUrl ? { subjectUrl } : {}),
            updatedAt,
            unread: Boolean(item.unread),
          },
        },
      ],
      context: {
        repository: repoFullName,
        reason,
        subjectType,
        subjectTitle,
        notificationId: id,
      },
      replyRoute: null,
      ...(!Number.isNaN(sentAtMs) ? { sentAt: sentAtMs } : {}),
      source: {
        kind: sourceKind,
        title: subjectTitle,
      },
    };

    writeJsonLine({
      type: 'inbound',
      dedupKey,
      envelope,
    });
  }

  writeJsonLine({
    type: 'state',
    cursor: latestCursor,
    state: responseLastModified ? { lastModified: responseLastModified } : {},
  });
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`github-notifications: unexpected error: ${msg}\n`);
  process.exit(1);
});
