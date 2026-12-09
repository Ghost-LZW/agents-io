import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REACH_SKILL_TEXT } from '@agents-io/protocol';
import { commandHelp, parseCli } from '../src/cli.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

interface ExtractedInvocation {
  raw: string;
  cmd: string;
  sub?: string;
  flags: string[];
}

function extractSkillCliRefs(markdown: string): { invocations: ExtractedInvocation[]; standaloneFlags: string[][] } {
  const spans = [...markdown.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim());
  const invocations: ExtractedInvocation[] = [];
  const standaloneFlags: string[][] = [];

  for (const span of spans) {
    if (span.startsWith('--')) {
      standaloneFlags.push(span.split(/\s+/));
      continue;
    }
    if (!span.startsWith('aio ')) continue;
    const tokens = span.slice(4).trim().split(/\s+/);
    const cmd = tokens[0]!;
    const rest = tokens.slice(1);
    const flags = rest.filter((t) => t.startsWith('--')).map((t) => t.split('=')[0]!);
    const firstArg = rest[0];
    const sub = firstArg && !firstArg.startsWith('-') && !firstArg.startsWith('<') && !firstArg.startsWith('"') ? firstArg : undefined;
    invocations.push({ raw: span, cmd, ...(sub ? { sub } : {}), flags });
  }

  return { invocations, standaloneFlags };
}

function extractReachCliSpec(src: string): { commands: Set<string>; options: Set<string> } {
  const cmdBlock = /export const REACH_CLI_COMMANDS = new Set\(\[([\s\S]*?)\]\);/.exec(src)?.[1] ?? '';
  const commands = new Set([...cmdBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]!));

  // The options `runReachCli` parses (`REACH_CLI_OPTIONS`, which its per-command help also names only from).
  const parseBlock = /export const REACH_CLI_OPTIONS = \{([\s\S]*?)\n\} as const;/.exec(src)?.[1] ?? '';
  const options = new Set([...parseBlock.matchAll(/['"]?([a-z0-9-]+)['"]?\s*:\s*\{/g)].map((m) => m[1]!));

  return { commands, options };
}

function extractDaemonCommands(src: string): Set<string> {
  const line = /const COMMANDS:[^\n]*=\s*\{([\s\S]*?)\};/.exec(src)?.[1] ?? '';
  const names = new Set<string>();
  for (const part of line.split(',')) {
    const key = /^\s*(?:'([^']+)'|"([^"]+)"|([a-zA-Z0-9_-]+))\s*(?::|,|$)/.exec(part.trim());
    const name = key?.[1] ?? key?.[2] ?? key?.[3];
    if (name) names.add(name);
  }
  return names;
}

describe('aio-reach skill CLI consistency #SK-1', () => {
  it('every backticked aio command, subcommand, and flag in REACH_SKILL_TEXT exists in BOTH daemon/src/cli.ts and executor/src/reach-cli.ts #SK-1', () => {
    const daemonCliSrc = readFileSync(join(root, 'packages', 'daemon', 'src', 'cli.ts'), 'utf8');
    const reachCliSrc = readFileSync(join(root, 'packages', 'executor', 'src', 'reach-cli.ts'), 'utf8');
    expect(reachCliSrc, 'runReachCli parses REACH_CLI_OPTIONS').toContain('options: REACH_CLI_OPTIONS,');

    const daemonCommands = extractDaemonCommands(daemonCliSrc);
    const reachCli = extractReachCliSpec(reachCliSrc);
    const { invocations, standaloneFlags } = extractSkillCliRefs(REACH_SKILL_TEXT);

    expect(invocations.length).toBeGreaterThan(0);

    // Check standalone backticked flags like `--json` or `--waiter me` on both CLIs.
    for (const tokens of standaloneFlags) {
      const flag = tokens[0]!.split('=')[0]!;
      const optName = flag.slice(2);
      expect(() => parseCli(['whoami', ...tokens]), `daemon parseCli accepts ${tokens.join(' ')}`).not.toThrow();
      expect(reachCli.options.has(optName), `reach-cli.ts options includes ${flag}`).toBe(true);
    }

    for (const inv of invocations) {
      // 1. Daemon CLI: command registered, help text documents command + subcommand + flags, parseCli accepts flags.
      expect(daemonCommands.has(inv.cmd), `daemon COMMANDS includes ${inv.cmd} (from "${inv.raw}")`).toBe(true);
      const help = commandHelp(inv.cmd);
      expect(help, `daemon commandHelp("${inv.cmd}") exists`).toBeDefined();

      if (inv.sub) {
        expect(help!, `daemon help for ${inv.cmd} documents subcommand ${inv.sub}`).toContain(inv.sub);
      }
      for (const flag of inv.flags) {
        const flagVal = flag === '--for' ? 'tell' : flag === '--ttl' ? '2h' : flag === '--timeout' ? '5m' : flag === '--waiter' ? 'me' : undefined;
        const argv = flagVal ? [inv.cmd, flag, flagVal] : [inv.cmd, flag];
        expect(() => parseCli(argv), `daemon parseCli accepts ${flag} on ${inv.cmd}`).not.toThrow();
        expect(help!, `daemon help for ${inv.cmd} documents ${flag}`).toContain(flag);
      }

      // 2. Executor reach-cli.ts: command in REACH_CLI_COMMANDS, switch case exists, subcommand handled, options parsed.
      expect(reachCli.commands.has(inv.cmd), `reach-cli REACH_CLI_COMMANDS includes ${inv.cmd} (from "${inv.raw}")`).toBe(true);
      expect(reachCliSrc, `reach-cli.ts handles case '${inv.cmd}'`).toContain(`case '${inv.cmd}':`);
      if (inv.sub) {
        expect(reachCliSrc, `reach-cli.ts handles subcommand '${inv.sub}'`).toContain(`case '${inv.sub}':`);
      }
      for (const flag of inv.flags) {
        const optName = flag.slice(2);
        expect(reachCli.options.has(optName), `reach-cli.ts parseArgs options includes ${flag}`).toBe(true);
      }
    }
  });
});
