import type { NativeKind } from './native-kind.js';
import type { PaneScreen } from './screen.js';

// A prompt in earlier scrollback is not the composer. Require its bottom frame or a
// product-specific footer, and keep every line in the box for the post-paste comparison.
const interrupt = /\b(?:esc(?:ape)?|ctrl\+c) (?:again )?(?:to )?(?:interrupt|cancel generation|stop generating|abort)\b/i;
const choose = /(?:enter (?:to )?(?:confirm|accept|select)|esc (?:to )?(?:dismiss|close|cancel|reject)|[↑↓]+ (?:to )?(?:navigate|select))/i;
const asks =
  /\b(?:permission (?:required|request)|(?:do you|would you like to) (?:trust|allow|approve)|allow (?:once|always)|approve this|requires approval|trust (?:this|the) (?:project|directory|folder))\b/i;
const busy = { kind: 'working' } as const;
const unknown = { kind: 'unknown' } as const;

export function openCode(lines: string[], muted: (i: number) => boolean, typing = false): PaneScreen {
  // Empty sessions render the composer above a large gap and the version.
  if (/^\s*\d+\.\d+\.\d+\s*$/.test(lines.at(-1) ?? '')) {
    lines = lines.slice(0, -1);
    while (lines.length && !lines.at(-1)?.trim()) lines.pop();
  }
  const end = lines.findLastIndex((row) => /^\s*╹▀{5,}\s*$/.test(row));
  if (end < 4 || end < lines.length - 4) return unknown;
  const footer = lines.slice(end + 1).join(' ');
  if (!/\b(?:ctrl\+p commands|shift\+tab agents)\b/i.test(footer)) return unknown;
  if (!typing && interrupt.test(footer)) return busy;
  if (typing && (!interrupt.test(footer) || /esc again to interrupt/i.test(footer))) return unknown;
  if (!/^\s*┃\s+\S.*(?:·|\s{2,})\s*\S/.test(lines[end - 1]!) || !/^\s*┃\s*$/.test(lines[end - 2]!)) return unknown;
  let start = end - 2;
  while (start > 0 && /^\s*┃/.test(lines[start - 1]!)) start--;
  if (start >= end - 3 || !/^\s*┃\s*$/.test(lines[start]!)) return unknown;
  const text = lines
    .slice(start + 1, end - 2)
    .map((row) => row.replace(/^\s*┃ {0,2}/, ''))
    .join('\n')
    .trim();
  return { kind: 'idle', box: /^Ask anything(?:\.\.\.|…)/i.test(text) && muted(start + 1) ? '' : text };
}

/** Gemini's Ink UI has a horizontal editor, not the boxed prompt used by older
 * clients. The cancel cue is above both the mode bar and the input. */
export function geminiBox(lines: string[], raw: string[], typing = false): PaneScreen {
  const rule = (line: string) => /^\s*─{8,}\s*$/.test(line);
  const end = lines.findLastIndex(rule);
  if (end < 2 || end < lines.length - 5 || !/(?:workspace\s+\(\/directory\)|\bsandbox\s+\/model\b)/i.test(lines.slice(end + 1).join(' '))) return unknown;
  const start = lines.slice(0, end).findLastIndex(rule);
  if (start < 0 || start >= end - 1 || !/^\s*>\s?/.test(lines[start + 1]!)) return unknown;
  // The line with mode shortcuts lies between the two separators above the prompt.
  const above = lines.slice(Math.max(0, start - 5), start);
  const working = above.some((l) => /\(\s*esc to cancel(?:,\s*[^)]*)?\)\s*$/i.test(l));
  if (working && !typing) return busy;
  if (!working && typing) return unknown;
  const rows = lines.slice(start + 1, end);
  const placeholder =
    rows.length === 1 &&
    /^\s*> {2,}Type your message or @path\/to\/file\s*$/i.test(rows[0]!) &&
    (!raw[start + 1]?.includes('\x1b[') || />\s*\x1b\[(?:0m\x1b\[)?7m \x1b\[0m\s+Type your message/i.test(raw[start + 1]!));
  return {
    kind: 'idle',
    box: placeholder
      ? ''
      : rows
          .map((row, i) => row.replace(i === 0 ? /^\s*> ?/ : /^ {0,3}/, ''))
          .join('\n')
          .trim(),
  };
}

function framed(kind: NativeKind, lines: string[], muted: (i: number) => boolean): PaneScreen {
  const end = lines.findLastIndex((row) => /^\s*[╰└]─{5,}[╯┘]\s*$/.test(row));
  if (end < 2 || end < lines.length - 7) return unknown;
  const start = lines.slice(0, end).findLastIndex((row) => /^\s*[╭┌]─{5,}[╮┐]\s*$/.test(row));
  if (start < 0 || !/^\s*│\s*[>❯›]\s/.test(lines[start + 1]!)) return unknown;
  const rows = lines.slice(start + 1, end);
  if (rows.some((row) => !/^\s*│.*│\s*$/.test(row))) return unknown;
  const text = rows
    .map((row, i) => row.replace(i ? /^\s*│ {0,3}/ : /^\s*│\s*[>❯›] ?/, '').replace(/\s*│\s*$/, ''))
    .join('\n')
    .trim();
  const placeholder = /^(?:Type your message|Type a message|Ask (?:me )?anything|Enter a prompt)\b/i.test(text);
  const status = lines.slice(end + 1).join(' ');
  if (interrupt.test(status + ' ' + lines.slice(Math.max(0, start - 2), start).join(' '))) return busy;
  if (!['gemini', 'qwen-code', 'copilot', 'grok', 'kimi', 'cursor', 'droid'].includes(kind)) return unknown;
  return { kind: 'idle', box: placeholder && muted(start + 1) ? '' : text };
}

function muse(lines: string[]): PaneScreen {
  const bottom = lines.slice(-18).join('\n');
  if (/Do you trust this workspace\?/i.test(bottom) && /Trust and continue/.test(bottom) && /Esc quits\.?$/.test(bottom)) return { kind: 'dialog' };
  const rule = lines.findLastIndex((row) => /^─{8,}$/.test(row));
  if (rule < 2 || rule < lines.length - 4 || rule === lines.length - 1) return unknown;
  const footer = lines.slice(rule + 1).join(' ');
  if (!/ · .+ · \S/.test(footer)) return unknown;
  const top = lines.slice(0, rule).findLastIndex((row) => /^── (?:Voice input|Voice unavailable)\b.*─{4,}$/.test(row) || /^─{8,}$/.test(row));
  if (top < 0 || top + 1 >= rule || !/^❯(?: |$)/.test(lines[top + 1]!)) return unknown;
  if (interrupt.test(footer + ' ' + lines.slice(Math.max(0, top - 2), top).join(' '))) return busy;
  const box = lines
    .slice(top + 1, rule)
    .map((row, i) => row.replace(i ? /^ {1,2}/ : /^❯ ?/, ''))
    .join('\n')
    .trim();
  // This hint also appears undecorated in NO_COLOR. Keep every other draft verbatim.
  return { kind: 'idle', box: box === 'Type @ to search and insert workspace file paths' ? '' : box };
}

export function nativeScreen(kind: NativeKind, lines: string[], muted: (i: number) => boolean): PaneScreen {
  if (kind === 'muse') return muse(lines);
  const bottom = lines.slice(-6).join(' ');
  if (choose.test(bottom)) return asks.test(lines.slice(-16).join(' ')) ? { kind: 'dialog' } : { kind: 'dialog', nav: true };
  if (kind === 'opencode' || kind === 'kilo') return openCode(lines, muted);
  if (kind === 'pi' || kind === 'omp') {
    const bottomRule = /^\s*─{7,}\s*$/;
    const end = lines.findLastIndex((row) => bottomRule.test(row));
    if (end >= 2 && end >= lines.length - 6) {
      const start = lines.slice(0, end).findLastIndex((row) => bottomRule.test(row));
      if (start >= 0 && start + 1 < end && /\b(?:context|tokens?|(?:[0-9.]+)%\/?\d*(?:k|m)?)\b|[↑↓]\d/i.test(lines.slice(end + 1).join(' '))) {
        if (interrupt.test(lines.slice(Math.max(0, start - 4), start).join(' '))) return busy;
        return {
          kind: 'idle',
          box: lines
            .slice(start + 1, end)
            .join('\n')
            .trim(),
        };
      }
    }
  }
  const box = framed(kind, lines, muted);
  return box.kind === 'unknown' && interrupt.test(bottom) ? busy : box;
}
