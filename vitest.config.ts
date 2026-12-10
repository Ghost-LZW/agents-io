import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Test tiers (decision 14, docs/TESTING.md). The tier is the file suffix:
//   *.test.ts        core   every test guards a promise in docs/INVARIANTS.md and carries its #ID
//   *.local.test.ts  local  cheap feature-path tests with no promise behind them; delete or rewrite on change
//   *.e2e.test.ts    e2e    real child processes, real timers, cross-layer smoke; before merging
//   *.live.test.ts   live   real platforms and harnesses, gated by env; by hand
const dirs = '{packages,harness,channel,plugin,examples}/*/test/**';
const tiers = ['local', 'e2e', 'live'] as const;
const hermeticGlobalSetup = fileURLToPath(new URL('./scripts/vitest-hermetic-global-setup.mjs', import.meta.url));
const hermeticSetupFile = fileURLToPath(new URL('./scripts/vitest-hermetic-setup.mjs', import.meta.url));
// Every test file owns the processes it starts (packages/testkit/src/procs.ts); after the hermetic setup.
const procsSetupFile = fileURLToPath(new URL('./scripts/vitest-procs-setup.mjs', import.meta.url));
const hermeticProjectTest = {
  globalSetup: [hermeticGlobalSetup],
  setupFiles: [hermeticSetupFile, procsSetupFile],
};

// Workspace packages resolve to their sources, so no tier depends on a prior `pnpm build`.
const src = (dir: string) => fileURLToPath(new URL(`./${dir}/src/index.ts`, import.meta.url));
const alias = [
  // The light entries (`…/lite`) resolve to their sources too: the same modules as the full entries', so a class is one class.
  { find: /^@agents-io\/(protocol|kernel|session)\/lite$/, replacement: fileURLToPath(new URL('./packages/$1/src/lite.ts', import.meta.url)) },
  { find: /^@agents-io\/protocol$/, replacement: src('packages/protocol') },
  { find: /^@agents-io\/persona-runtime$/, replacement: src('packages/persona-runtime') },
  { find: /^@agents-io\/testkit$/, replacement: src('packages/testkit') },
  { find: /^@agents-io\/session$/, replacement: src('packages/session') },
  { find: /^@agents-io\/keeper$/, replacement: src('packages/keeper') },
  { find: /^@agents-io\/host-mcp$/, replacement: src('packages/host-mcp') },
  { find: /^@agents-io\/kernel$/, replacement: src('packages/kernel') },
  { find: /^@agents-io\/console$/, replacement: src('packages/console') },
  { find: /^@agents-io\/daemon$/, replacement: src('packages/daemon') },
  { find: /^@agents-io\/channel-alertmanager$/, replacement: src('channel/alertmanager') },
  { find: /^@agents-io\/channel-http-webhook$/, replacement: src('channel/http-webhook') },
  { find: /^@agents-io\/channel-jsonl-bridge$/, replacement: src('channel/jsonl-bridge') },
  { find: /^@agents-io\/channel-lark-bot$/, replacement: src('channel/lark-bot') },
  { find: /^@agents-io\/channel-mail$/, replacement: src('channel/mail') },
  { find: /^@agents-io\/channel-mailbox$/, replacement: src('channel/mailbox') },
  { find: /^@agents-io\/channel-persona$/, replacement: src('channel/persona') },
  { find: /^@agents-io\/channel-provider$/, replacement: src('channel/provider') },
  { find: /^@agents-io\/harness-acp$/, replacement: src('harness/acp') },
  { find: /^@agents-io\/harness-claude-code$/, replacement: src('harness/claude-code') },
  { find: /^@agents-io\/harness-codex$/, replacement: src('harness/codex') },
  { find: /^@agents-io\/harness-jsonl-bridge$/, replacement: src('harness/jsonl-bridge') },
  { find: /^@agents-io\/harness-persona$/, replacement: src('harness/persona') },
  { find: /^@agents-io\/harness-remote$/, replacement: src('harness/remote') },
];

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'core',
          include: [`${dirs}/*.test.ts`],
          exclude: ['**/node_modules/**', ...tiers.map((t) => `**/*.${t}.test.ts`)],
          ...hermeticProjectTest,
        },
      },
      ...tiers.map((t) => ({
        extends: true,
        test: {
          name: t,
          include: [`${dirs}/*.${t}.test.ts`],
          ...(t === 'live' ? { setupFiles: [procsSetupFile] } : hermeticProjectTest),
        },
      })),
    ],
  },
});
