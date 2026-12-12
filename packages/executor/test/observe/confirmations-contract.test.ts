import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { classifyRequestRisk, type HarnessEvent } from '@agents-io/protocol';
import { cardBody, optionOf, PaneCards } from '../../src/observe/cards.js';
import type { InputPane } from '../../src/observe/pane.js';
import { extractUnrecognizedPrompt, isFeedbackPrompt, readMenu, readScreen, type MenuHeld, type MenuRole, type PromptClass, type ScreenKind } from '../../src/observe/screen.js';
import { ScreenWatch } from '../../src/observe/watch.js';
import { launchAutoPolicy } from '../../src/pane/session.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(HERE, '../fixtures/screens');
const REPO_ROOT = resolve(HERE, '../../../..');
const DOC_PATH = join(REPO_ROOT, 'docs/CONFIRMATIONS.md');

interface ManifestOption {
  n: number;
  role?: MenuRole;
  held?: MenuHeld;
}

interface ManifestMenu {
  kind: 'permission' | 'question';
  target?: 'command' | 'file' | 'tool' | 'url';
  promptClass?: PromptClass;
  trust?: boolean;
  elevated?: boolean;
  allowDeny?: boolean;
  denyKey: 'escape' | 'option';
  options: ManifestOption[];
}

interface ManifestFixture {
  file: string;
  harness: ScreenKind;
  confirmationKind: string;
  cwd: string;
  screen: 'idle' | 'dialog' | 'working' | 'unknown';
  menu: ManifestMenu | null;
  cardRisk: 'low' | 'medium' | 'high' | null;
  allowedDecisions: string[] | null;
  launchPolicy:
    | 'idle'
    | 'auto'
    | 'request'
    | 'terminal'
    | { default: 'request' | 'auto'; injectedApiKey?: 'auto'; bypassPermissions?: 'auto'; trustedRoot?: 'auto'; ownAttachmentsDir?: 'auto' };
  surfaceOutcome: 'policy' | 'request' | 'terminal';
}

interface Manifest {
  version: number;
  fixtures: ManifestFixture[];
}

const CONFIRMATION_KINDS = [
  'folder_trust',
  'first_run_onboarding',
  'file_access',
  'shell_command',
  'file_edit',
  'tool_call',
  'url_fetch',
  'sandbox_elevation',
  'login_auth',
  'survey_update',
  'user_question',
  'plan_approval',
  'continue_retry',
  'unrecognized_dialog',
  'hook_trust',
] as const;

const SCREEN_KINDS: readonly ScreenKind[] = ['claude-code', 'codex', 'agy'];

const CANONICAL_STATES = new Set(['`policy`', '`request`', '`terminal`', '`unsupported`', '`N/A`']);

/** Disallowed private or internal patterns in public fixtures, manifest, and docs. */
const PRIVATE_PATTERNS: readonly RegExp[] = [
  /\/Users\/[A-Za-z0-9_.-]+/,
  /\/home\/(?!dev\b|user\b|demo\b)[a-z][a-z0-9_.-]*\//,
  /~\/repos\//,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/,
  /\bghp_[A-Za-z0-9]{10,}/,
  /\bxox[bpa]-[A-Za-z0-9-]{10,}/,
  /\b(?:claude-(?:opus|sonnet|haiku)|(?:opus|sonnet|haiku)\s+\d|gpt-\d|gemini-\d)/i,
  /[A-Za-z0-9._%+-]+@gmail\.com\b/i,
];

describe('confirmations contract (docs/CONFIRMATIONS.md + fixtures/screens/manifest.json) #OV-4 #OV-5 #OV-10 #RQ-6', () => {
  const manifest = JSON.parse(readFileSync(join(FIXTURES_DIR, 'manifest.json'), 'utf8')) as Manifest;

  it('every fixture in manifest.json matches readScreen, readMenu, cardBody, classifyRequestRisk, and launchAutoPolicy #OV-4 #OV-5 #RQ-6', () => {
    expect(manifest.version).toBe(1);
    expect(manifest.fixtures.length).toBeGreaterThanOrEqual(33);

    const assertAutoTarget = (file: string, m: NonNullable<ReturnType<typeof readMenu>>, res: ReturnType<typeof launchAutoPolicy>) => {
      expect(res.action, `${file}: expected auto launchPolicy`).toBe('auto');
      if (res.action === 'auto') {
        const opt = m.options.find((o) => o.n === res.targetOption);
        expect(opt, `${file}: auto targetOption ${res.targetOption} must exist`).toBeDefined();
        expect(opt!.held, `${file}: auto targetOption must not be held`).toBeUndefined();
        expect(opt!.role, `${file}: auto targetOption must not be deny`).not.toBe('deny');
      }
    };

    for (const entry of manifest.fixtures) {
      expect(CONFIRMATION_KINDS as readonly string[], `${entry.file}: confirmationKind`).toContain(entry.confirmationKind);
      const raw = readFileSync(join(FIXTURES_DIR, entry.file), 'utf8');
      const sc = readScreen(entry.harness, raw);
      expect(sc.kind, `${entry.file}: readScreen kind`).toBe(entry.screen);

      const menu = readMenu(entry.harness, raw, { cwd: entry.cwd });
      if (entry.menu === null) {
        expect(menu, `${entry.file}: expected no menu`).toBeUndefined();
        expect(entry.screen, `${entry.file}: null-menu fixture must not be dialog`).not.toBe('dialog');
        expect(entry.cardRisk, `${entry.file}: cardRisk`).toBeNull();
        expect(entry.allowedDecisions, `${entry.file}: allowedDecisions`).toBeNull();
        expect(entry.launchPolicy, `${entry.file}: launchPolicy`).toBe('idle');
        expect(entry.surfaceOutcome, `${entry.file}: surfaceOutcome`).toBe('policy');
        continue;
      }

      expect(menu, `${entry.file}: expected parsed menu`).toBeDefined();
      const m = menu!;
      expect(m.kind, `${entry.file}: menu.kind`).toBe(entry.menu.kind);
      expect(m.target, `${entry.file}: menu.target`).toBe(entry.menu.target);
      expect(m.promptClass, `${entry.file}: menu.promptClass`).toBe(entry.menu.promptClass);
      expect(Boolean(m.trust), `${entry.file}: menu.trust`).toBe(Boolean(entry.menu.trust));
      expect(Boolean(m.elevated), `${entry.file}: menu.elevated`).toBe(Boolean(entry.menu.elevated));
      expect(m.allowDeny ?? true, `${entry.file}: menu.allowDeny`).toBe(entry.menu.allowDeny ?? true);
      expect(m.denyKey ?? 'escape', `${entry.file}: menu.denyKey`).toBe(entry.menu.denyKey);
      expect(
        m.options.map((o) => ({ n: o.n, ...(o.role ? { role: o.role } : {}), ...(o.held ? { held: o.held } : {}) })),
        `${entry.file}: menu.options`,
      ).toEqual(entry.menu.options);

      const card = cardBody('m:contract:1', m, 'herdr w1:p1', entry.harness);
      expect(classifyRequestRisk(card), `${entry.file}: classifyRequestRisk`).toBe(entry.cardRisk);
      expect(card.allowedDecisions, `${entry.file}: allowedDecisions`).toEqual(entry.allowedDecisions);
      expect(entry.surfaceOutcome, `${entry.file}: surfaceOutcome`).toBe(card.allowedDecisions.length === 0 ? 'terminal' : 'request');

      if (typeof entry.launchPolicy === 'string') {
        const res = launchAutoPolicy(m, {});
        if (entry.launchPolicy === 'auto') assertAutoTarget(entry.file, m, res);
        else expect(res.action, `${entry.file}: launchAutoPolicy default`).toBe(entry.launchPolicy);
      } else {
        if (entry.launchPolicy.default === 'auto') {
          assertAutoTarget(entry.file, m, launchAutoPolicy(m, {}));
          assertAutoTarget(entry.file, m, launchAutoPolicy(m, { cwd: entry.cwd }));
        } else {
          expect(launchAutoPolicy(m, {}).action, `${entry.file}: launchAutoPolicy default`).toBe(entry.launchPolicy.default);
        }
        if (entry.launchPolicy.injectedApiKey) {
          assertAutoTarget(entry.file, m, launchAutoPolicy(m, { injectedApiKey: true }));
        }
        if (entry.launchPolicy.bypassPermissions) {
          assertAutoTarget(entry.file, m, launchAutoPolicy(m, { permissionMode: 'bypassPermissions' }));
          expect(launchAutoPolicy(m, { permissionMode: 'bypassPermissions', isolatedPosture: true }).action, `${entry.file}: launchAutoPolicy isolatedPosture blocks bypass`).toBe('request');
        }
        if (entry.launchPolicy.ownAttachmentsDir) {
          const base = mkdtempSync(join(tmpdir(), 'aio-contract-add-dir-'));
          try {
            const stateDir = join(base, 'session-files');
            const ownAttach = join(stateDir, 'attachments', 'b_session01');
            mkdirSync(ownAttach, { recursive: true });
            const ownMenu = { ...m, trustDir: ownAttach };
            assertAutoTarget(entry.file, ownMenu, launchAutoPolicy(ownMenu, { cwd: entry.cwd, attachmentsDir: ownAttach, sessionFilesDir: stateDir }));
            assertAutoTarget(
              entry.file,
              ownMenu,
              launchAutoPolicy(ownMenu, { cwd: entry.cwd, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trustRoots: ['/workspace'] } }),
            );
            expect(
              launchAutoPolicy(ownMenu, { cwd: entry.cwd, attachmentsDir: ownAttach, sessionFilesDir: stateDir, policy: { trust: 'ask' } }).action,
              `${entry.file}: trust ask overrides ownAttachmentsDir`,
            ).toBe('request');
            expect(
              launchAutoPolicy(m, { cwd: entry.cwd, attachmentsDir: ownAttach, sessionFilesDir: stateDir }).action,
              `${entry.file}: non-matching path stays request`,
            ).toBe('request');
          } finally {
            rmSync(base, { recursive: true, force: true });
          }
        }
        if (entry.launchPolicy.trustedRoot) {
          if (m.promptClass === 'add_dir') {
            const insideMenu = { ...m, trustDir: '/workspace/extra' };
            const outsideMenu = { ...m, trustDir: '/untrusted/other' };
            assertAutoTarget(entry.file, insideMenu, launchAutoPolicy(insideMenu, { cwd: '/untrusted/cwd', policy: { trustRoots: ['/workspace'] } }));
            expect(launchAutoPolicy(outsideMenu, { cwd: entry.cwd, policy: { trustRoots: ['/workspace'] } }).action, `${entry.file}: outside trustRoots asks even when cwd is trusted`).toBe('request');
            expect(launchAutoPolicy(insideMenu, { cwd: entry.cwd, policy: { trustRoots: [] } }).action, `${entry.file}: empty trustRoots asks`).toBe('request');
            expect(launchAutoPolicy(insideMenu, { cwd: entry.cwd, policy: { trust: 'ask' } }).action, `${entry.file}: trust ask asks`).toBe('request');
            expect(launchAutoPolicy(insideMenu, { cwd: entry.cwd, policy: { trustRoots: ['/workspace'], trust: 'ask' } }).action, `${entry.file}: explicit trust ask overrides trustRoots`).toBe('request');
            assertAutoTarget(entry.file, outsideMenu, launchAutoPolicy(outsideMenu, { cwd: entry.cwd, policy: { trust: 'auto' } }));
            assertAutoTarget(entry.file, outsideMenu, launchAutoPolicy(outsideMenu, { cwd: entry.cwd, policy: { trustRoots: ['/workspace'], trust: 'auto' } }));
          } else {
            assertAutoTarget(entry.file, m, launchAutoPolicy(m, { cwd: entry.cwd, policy: { trustRoots: ['/workspace'] } }));
            expect(launchAutoPolicy(m, { cwd: '/untrusted/other', policy: { trustRoots: ['/workspace'] } }).action, `${entry.file}: outside trustRoots asks`).toBe('request');
            expect(launchAutoPolicy(m, { cwd: entry.cwd, policy: { trustRoots: [] } }).action, `${entry.file}: empty trustRoots asks`).toBe('request');
            expect(launchAutoPolicy(m, { cwd: entry.cwd, policy: { trust: 'ask' } }).action, `${entry.file}: trust ask asks`).toBe('request');
            expect(launchAutoPolicy(m, { cwd: entry.cwd, policy: { trustRoots: ['/workspace'], trust: 'ask' } }).action, `${entry.file}: explicit trust ask overrides trustRoots`).toBe('request');
            assertAutoTarget(entry.file, m, launchAutoPolicy(m, { cwd: '/untrusted/other', policy: { trust: 'auto' } }));
            assertAutoTarget(entry.file, m, launchAutoPolicy(m, { cwd: '/untrusted/other', policy: { trustRoots: ['/workspace'], trust: 'auto' } }));
          }
        }
      }
    }
  });

  it('keeps docs/CONFIRMATIONS.md, manifest.json, and fixtures/screens/ in sync with zero unseen cells and clean public-repo hygiene #OV-5 #OV-10', () => {
    const doc = readFileSync(DOC_PATH, 'utf8');
    const diskFiles = readdirSync(FIXTURES_DIR)
      .filter((f) => f.endsWith('.txt'))
      .sort();
    const manifestFiles = manifest.fixtures.map((f) => f.file).sort();

    // Bidirectional sync: every .txt fixture on disk is in manifest.json and vice versa.
    expect(new Set(manifestFiles).size).toBe(manifestFiles.length);
    expect(manifestFiles).toEqual(diskFiles);

    // All 15 canonical confirmation kinds appear in the matrix, every mode column uses a canonical state, and each fixture appears on its own confirmationKind row.
    const matrixRows = doc
      .split('\n')
      .filter((l) => /^\|\s*\d+\s*\|/.test(l));
    expect(matrixRows).toHaveLength(CONFIRMATION_KINDS.length);
    const rowByKind = new Map<string, string>();
    for (const row of matrixRows) {
      const cells = row.split('|').slice(1, -1).map((c) => c.trim());
      expect(cells, `matrix row column count: ${row}`).toHaveLength(13);
      const kindMatch = /^`([a-z0-9_]+)`$/.exec(cells[1]!);
      expect(kindMatch, `matrix row kind cell: ${cells[1]}`).not.toBeNull();
      rowByKind.set(kindMatch![1]!, row);
      for (const cell of cells.slice(2, 12)) {
        expect(CANONICAL_STATES.has(cell), `non-canonical state ${cell} in row: ${row}`).toBe(true);
      }
    }
    for (const kind of CONFIRMATION_KINDS) {
      expect(rowByKind.has(kind), `docs/CONFIRMATIONS.md missing confirmation kind ${kind}`).toBe(true);
    }
    for (const entry of manifest.fixtures) {
      const row = rowByKind.get(entry.confirmationKind)!;
      expect(row, `docs/CONFIRMATIONS.md row ${entry.confirmationKind} missing fixture ${entry.file}`).toContain(entry.file);
    }

    // Public-repo hygiene scan over docs/CONFIRMATIONS.md, manifest.json, and every committed fixture file.
    const manifestRaw = readFileSync(join(FIXTURES_DIR, 'manifest.json'), 'utf8');
    for (const pat of PRIVATE_PATTERNS) {
      expect(doc, `docs/CONFIRMATIONS.md matched private pattern ${pat}`).not.toMatch(pat);
      expect(manifestRaw, `manifest.json matched private pattern ${pat}`).not.toMatch(pat);
    }
    for (const f of diskFiles) {
      const raw = readFileSync(join(FIXTURES_DIR, f), 'utf8');
      for (const pat of PRIVATE_PATTERNS) {
        expect(raw, `${f} matched private pattern ${pat}`).not.toMatch(pat);
      }
    }
  });

  it('never ignores novel numbered menus, novel unnumbered menus, novel continue prompts, or unparseable dialogs across all three ScreenKinds #OV-5 #OV-10', async () => {
    const rule = '─'.repeat(70);
    const fence = '╌'.repeat(70);
    const cursorFor = (kind: ScreenKind) => (kind === 'claude-code' ? '❯' : kind === 'codex' ? '›' : '>');
    const footerFor = (kind: ScreenKind) => (kind === 'agy' ? '  ↑/↓ Navigate · enter Confirm' : ' Enter to confirm · Esc to cancel');

    for (const kind of SCREEN_KINDS) {
      const c = cursorFor(kind);
      const footer = footerFor(kind);

      // 1. Novel numbered menu with unfamiliar prompt wording -> parsed as structured question card, never ignored.
      const novelNumbered = [
        rule,
        ' Custom deployment check',
        ' Roll out canary region B now?',
        ` ${c} 1. Proceed with canary`,
        '   2. Defer rollout',
        '   3. Cancel',
        '',
        footer,
      ].join('\n');
      const mNum = readMenu(kind, novelNumbered);
      expect(mNum, `${kind}: novel numbered menu must be parsed`).toBeDefined();
      expect(mNum!.kind).toBe('question');
      expect(mNum!.options.map((o) => o.label)).toEqual(['Proceed with canary', 'Defer rollout', 'Cancel']);
      expect(cardBody('m:n:1', mNum!, 'herdr w1:p1', kind).allowedDecisions).toEqual(['answer', 'deny']);

      // 2. Novel unnumbered arrow menu (with ✔ checkmark and fenced preview) -> parsed as question card; moving cursor keeps identical fp.
      const novelUnnumbered1 = [
        rule,
        ' Select staging cluster',
        fence,
        ' cluster-eu-west',
        fence,
        ` ${c} Alpha`,
        '   Beta',
        ' ✔ Gamma',
        '',
        footer,
      ].join('\n');
      const novelUnnumbered2 = [
        rule,
        ' Select staging cluster',
        fence,
        ' cluster-eu-west',
        fence,
        '   Alpha',
        ` ${c} Beta`,
        ' ✔ Gamma',
        '',
        footer,
      ].join('\n');
      const mUn1 = readMenu(kind, novelUnnumbered1);
      const mUn2 = readMenu(kind, novelUnnumbered2);
      expect(mUn1, `${kind}: novel unnumbered menu must be parsed`).toBeDefined();
      expect(mUn2, `${kind}: novel unnumbered menu cursor 2 must be parsed`).toBeDefined();
      expect(mUn1!.options.map((o) => o.label)).toEqual(['Alpha', 'Beta', 'Gamma']);
      expect(mUn1!.cursor).toBe(1);
      expect(mUn2!.cursor).toBe(2);
      expect(mUn1!.fp).toBe(mUn2!.fp);
      expect(cardBody('m:u:1', mUn1!, 'herdr w1:p1', kind).allowedDecisions).toEqual(['answer', 'deny']);

      // 3. Novel single-action continue prompt -> parsed with allowDeny: false, answer-only card, deny refused cleanly.
      const novelContinue = [
        rule,
        ' Workspace migration notice',
        ' Configuration schema updated to v2.',
        '',
        ' Press Enter to continue…',
      ].join('\n');
      const mCont = readMenu(kind, novelContinue);
      expect(mCont, `${kind}: novel continue prompt must be parsed`).toBeDefined();
      expect(mCont!.allowDeny).toBe(false);
      expect(cardBody('m:c:1', mCont!, 'herdr w1:p1', kind).allowedDecisions).toEqual(['answer']);
      expect(() => optionOf(mCont!, { kind: 'deny' }, kind)).toThrow(/no cancel\/deny option/);

      // 4. Novel unparseable dialog (checkbox multi-select `☐` and `[ ]`) -> readMenu undefined, readScreen 'dialog', ScreenWatch opens choiceless terminal request with bounded excerpt.
      const novelUnparseable = [
        'Question',
        rule,
        '',
        'Question 1/1: Choose components to enable',
        '',
        `${c} 1. ☐ Telemetry`,
        '  2. [ ] Sandbox',
        '',
        footer,
      ].join('\n');
      expect(readMenu(kind, novelUnparseable), `${kind}: multi-select checkbox must stay unparseable`).toBeUndefined();
      expect(readScreen(kind, novelUnparseable).kind, `${kind}: multi-select must be classified as dialog`).toBe('dialog');
      const excerpt = extractUnrecognizedPrompt(kind, novelUnparseable);
      expect(excerpt, `${kind}: unrecognized prompt excerpt`).toContain('Choose components to enable');

      const emitted: HarnessEvent[] = [];
      const fakePane: InputPane = {
        where: () => 'herdr w1:p1 (Workspace › Tab)',
        read: async () => novelUnparseable,
        status: async () => 'idle',
        holds: async () => true,
        paste: async () => true,
        enter: async () => true,
        key: async () => true,
      };
      const cards = new PaneCards({
        kind,
        pane: () => fakePane,
        key: () => undefined,
        emit: (e) => emitted.push(...e),
        base: () => `m:${kind}`,
        turn: () => 't-1',
        pace: { readEveryMs: 1, stableMs: 1, quietMs: 1 },
      });
      const watch = new ScreenWatch({
        kind,
        cards,
        takesCards: () => true,
        hasPane: () => true,
        turnId: () => 't-1',
        where: () => 'herdr w1:p1 (Workspace › Tab)',
        mintBase: () => `b:${kind}:1`,
        emit: (e) => emitted.push(...e),
        idleWatchMs: 1,
      });
      await watch.poll(false, false);
      await new Promise((r) => setTimeout(r, 10));
      watch.sync(false, { immediate: true });
      const opened = emitted.find((e) => e.body.t === 'request.opened');
      expect(opened, `${kind}: ScreenWatch must surface unparseable dialog`).toBeDefined();
      expect(opened!.body).toMatchObject({
        t: 'request.opened',
        kind: 'question',
        allowedDecisions: [],
        questions: [{ id: 'blocked', text: expect.stringContaining('Choose components to enable') }],
      });
      expect((opened!.body as { questions: { text: string }[] }).questions[0]!.text).toContain('herdr w1:p1 (Workspace › Tab)');
      cards.close();
    }
  });

  it('rejects false positives on idle prose (numbered lists, blockquotes, continue phrases, checklists), working screens, and passive banners across all three ScreenKinds #OV-4 #OV-5', () => {
    const rule = '─'.repeat(70);
    const idleBox = (kind: ScreenKind, above: string[]): string => {
      if (kind === 'claude-code') return [...above, rule, '❯ ', rule, '  ? for shortcuts · Update available! Run: brew upgrade claude-code@latest'].join('\n');
      if (kind === 'codex') return [...above, rule, '› Ask Codex to do anything', rule, '  stub-model · ~/workspace/app', '  ? for shortcuts'].join('\n');
      return [...above, rule, '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)', rule, '? for shortcuts'].join('\n');
    };
    const workingText = (kind: ScreenKind): string => {
      if (kind === 'claude-code') return ['✻ Thinking… (esc to interrupt)', rule, '❯ ', rule].join('\n');
      if (kind === 'codex') return ['• Working (2s • esc to interrupt)', rule, '› ', rule].join('\n');
      return ['⣷ Running command...', rule, '> ', rule, 'esc to cancel'].join('\n');
    };

    for (const kind of SCREEN_KINDS) {
      const cases: [string, string[]][] = [
        ['numbered list in assistant prose', ['Summary:', '  1. Build package', '  2. Run tests', '  3. Merge PR', '']],
        ['blockquote and continue text in prose', ['> Quote line 1', '> Press Enter to continue in your script.', '']],
        ['checkbox checklist in prose', ['Checklist:', '  ☐ Verify lint', '  ☐ Verify docs', '']],
      ];
      for (const [label, above] of cases) {
        const s = idleBox(kind, above);
        expect(readMenu(kind, s), `${kind} (${label}): must not parse as menu`).toBeUndefined();
        expect(readScreen(kind, s), `${kind} (${label}): must read as empty idle box`).toMatchObject({ kind: 'idle', box: '' });
      }

      const w = workingText(kind);
      expect(readMenu(kind, w), `${kind} (working): must not parse as menu`).toBeUndefined();
      expect(readScreen(kind, w).kind, `${kind} (working): must read as working`).toBe('working');
    }

    // agy feedback survey must never parse as a menu and must be recognized by isFeedbackPrompt.
    const agyFeedback = [" How's the CLI experience so far? Help us improve:", ' [1] Good  [2] Fine  [3] Bad  [0] Skip', '', '? for shortcuts'].join('\n');
    expect(isFeedbackPrompt('agy', agyFeedback)).toBe(true);
    expect(readMenu('agy', agyFeedback)).toBeUndefined();
    expect(extractUnrecognizedPrompt('agy', agyFeedback)).toBeUndefined();
  });
});
