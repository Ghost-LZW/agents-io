// Resolve hooks for scripts/source-loader.mjs (they run on the loader thread).
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dirs = {
  protocol: 'packages/protocol',
  testkit: 'packages/testkit',
  session: 'packages/session',
  'host-mcp': 'packages/host-mcp',
  kernel: 'packages/kernel',
  console: 'packages/console',
  daemon: 'packages/daemon',
  executor: 'packages/executor',
  'native-dispatch': 'packages/native-dispatch',
  'persona-runtime': 'packages/persona-runtime',
  'channel-alertmanager': 'channel/alertmanager',
  'channel-http-webhook': 'channel/http-webhook',
  'channel-jsonl-bridge': 'channel/jsonl-bridge',
  'channel-lark-bot': 'channel/lark-bot',
  'channel-mail': 'channel/mail',
  'channel-mailbox': 'channel/mailbox',
  'channel-persona': 'channel/persona',
  'channel-provider': 'channel/provider',
  'harness-acp': 'harness/acp',
  'harness-claude-code': 'harness/claude-code',
  'harness-codex': 'harness/codex',
  'harness-jsonl-bridge': 'harness/jsonl-bridge',
  'harness-persona': 'harness/persona',
  'harness-remote': 'harness/remote',
};
let root = '';

export function initialize(data) {
  root = data?.root ?? root;
}

export async function resolve(specifier, context, next) {
  // `@agents-io/<pkg>` is its src/index.ts; a light entry, `@agents-io/<pkg>/lite`, its src/lite.ts.
  const [, pkg, sub] = /^@agents-io\/([^/]+)(?:\/(lite))?$/.exec(specifier) ?? [];
  if (pkg && dirs[pkg] && root) return next(new URL(`${dirs[pkg]}/src/${sub ?? 'index'}.ts`, pathToFileURL(root.endsWith('/') ? root : `${root}/`)).href, context);
  if (specifier.endsWith('.js') && (specifier.startsWith('.') || specifier.startsWith('file:')) && context.parentURL) {
    const url = new URL(specifier, context.parentURL);
    if (url.protocol === 'file:' && !existsSync(fileURLToPath(url))) {
      const ts = new URL(url.href.replace(/\.js$/, '.ts'));
      if (existsSync(fileURLToPath(ts))) return next(ts.href, context);
    }
  }
  return next(specifier, context);
}
