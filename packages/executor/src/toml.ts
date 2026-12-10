/*
 * Enough of TOML to read a harness's own config file (Codex's `config.toml`) for what this machine
 * reports of it (decision 84): tables and arrays of tables (`[a.b."c"]`, `[[x]]`), dotted and quoted
 * keys, basic and literal strings (multi-line too), numbers, booleans, dates as strings, arrays and
 * inline tables. Nothing is written back. A line it cannot read throws with its line and column, never its text.
 */

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseToml(text: string): Table {
  const root: Table = {};
  let cur: Table = root;
  let i = 0;
  let line = 1;
  const n = text.length;
  // Where, never what: the file may hold keys, and the message is reported (`broken`).
  const fail = (why: string): never => {
    throw new Error(`config.toml line ${line}, column ${i - text.lastIndexOf('\n', i - 1)}: ${why}`);
  };
  const skipWs = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
  };
  const skipComment = () => {
    if (text[i] === '#') while (i < n && text[i] !== '\n') i++;
  };
  /** Whitespace, newlines and comments (inside arrays and between statements). */
  const skipAll = () => {
    for (;;) {
      skipWs();
      skipComment();
      if (text[i] === '\r') i++;
      if (text[i] === '\n') {
        i++;
        line++;
        continue;
      }
      break;
    }
  };
  const endOfLine = () => {
    skipWs();
    skipComment();
    if (text[i] === '\r') i++;
    if (i < n && text[i] !== '\n') fail('more after a value');
  };
  const basic = (): string => {
    const multi = text.startsWith('"""', i);
    i += multi ? 3 : 1;
    if (multi && text[i] === '\n') {
      i++;
      line++;
    }
    let out = '';
    for (;;) {
      if (i >= n) fail('a string does not end');
      const c = text[i]!;
      if (multi ? text.startsWith('"""', i) : c === '"') {
        i += multi ? 3 : 1;
        // `""""` at the end: the quotes before the last three are the string's.
        while (multi && text[i] === '"') {
          out += '"';
          i++;
        }
        return out;
      }
      if (c === '\n') {
        if (!multi) fail('a string breaks its line');
        line++;
      }
      if (c === '\\') {
        const e = text[i + 1];
        const map: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
        if (e !== undefined && map[e] !== undefined) {
          out += map[e];
          i += 2;
          continue;
        }
        if (e === 'u' || e === 'U') {
          const len = e === 'u' ? 4 : 8;
          out += String.fromCodePoint(parseInt(text.slice(i + 2, i + 2 + len), 16));
          i += 2 + len;
          continue;
        }
        if (multi && (e === '\n' || e === ' ' || e === '\t' || e === '\r')) {
          i++;
          while (i < n && /\s/.test(text[i]!)) {
            if (text[i] === '\n') line++;
            i++;
          }
          continue;
        }
        fail('an unknown escape');
      }
      out += c;
      i++;
    }
  };
  const literal = (): string => {
    const multi = text.startsWith("'''", i);
    i += multi ? 3 : 1;
    if (multi && text[i] === '\n') {
      i++;
      line++;
    }
    const end = text.indexOf(multi ? "'''" : "'", i);
    if (end < 0) fail('a string does not end');
    const s = text.slice(i, end);
    if (!multi && s.includes('\n')) fail('a string breaks its line');
    line += (s.match(/\n/g) ?? []).length;
    i = end + (multi ? 3 : 1);
    return s;
  };
  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      skipWs();
      const c = text[i];
      if (c === '"') parts.push(basic());
      else if (c === "'") parts.push(literal());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i, i + 256));
        if (!m) fail('a key is expected');
        parts.push(m![0]);
        i += m![0].length;
      }
      skipWs();
      if (text[i] !== '.') return parts;
      i++;
    }
  };
  const value = (): unknown => {
    skipWs();
    const c = text[i];
    if (c === '"') return basic();
    if (c === "'") return literal();
    if (c === '[') {
      i++;
      const out: unknown[] = [];
      for (;;) {
        skipAll();
        if (text[i] === ']') {
          i++;
          return out;
        }
        out.push(value());
        skipAll();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return out;
        }
        fail('an array is not closed');
      }
    }
    if (c === '{') {
      i++;
      const t: Table = {};
      skipWs();
      if (text[i] === '}') {
        i++;
        return t;
      }
      for (;;) {
        const k = key();
        if (text[i] !== '=') fail('= is expected');
        i++;
        setPath(t, k, value());
        skipWs();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return t;
        }
        fail('an inline table is not closed');
      }
    }
    const m = /^[^\s,\]}#]+/.exec(text.slice(i, i + 128));
    if (!m) fail('a value is expected');
    const w = m![0];
    i += w.length;
    if (w === 'true') return true;
    if (w === 'false') return false;
    if (/^[+-]?(inf|nan)$/.test(w)) return Number(w.replace('inf', 'Infinity').replace('nan', 'NaN'));
    const num = w.replace(/_/g, '');
    if (/^[+-]?(0x[0-9a-f]+|0o[0-7]+|0b[01]+)$/i.test(num)) return Number(num.replace(/^\+/, ''));
    if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(num)) return Number(num);
    // A date or a time: kept as it is written.
    if (/^\d{4}-\d{2}-\d{2}|^\d{2}:\d{2}/.test(w)) {
      const rest = /^[ T]\d{2}:\d{2}[^\s,\]}#]*/.exec(text.slice(i, i + 64));
      if (rest && /^\d{4}-\d{2}-\d{2}$/.test(w)) {
        i += rest[0].length;
        return w + rest[0];
      }
      return w;
    }
    i -= w.length;
    return fail('a value it cannot read');
  };
  const setPath = (t: Table, path: string[], v: unknown) => {
    let at = t;
    for (const p of path.slice(0, -1)) {
      if (!isTable(at[p])) at[p] = {};
      at = at[p] as Table;
    }
    at[path[path.length - 1]!] = v;
  };
  const tableAt = (path: string[], array: boolean): Table => {
    let at = root;
    path.forEach((p, idx) => {
      const last = idx === path.length - 1;
      if (last && array) {
        if (!Array.isArray(at[p])) at[p] = [];
        const t: Table = {};
        (at[p] as unknown[]).push(t);
        at = t;
        return;
      }
      const v = at[p];
      if (Array.isArray(v) && v.length && isTable(v[v.length - 1])) at = v[v.length - 1] as Table;
      else {
        if (!isTable(v)) at[p] = {};
        at = at[p] as Table;
      }
    });
    return at;
  };
  while (i < n) {
    skipAll();
    if (i >= n) break;
    if (text[i] === '[') {
      const array = text[i + 1] === '[';
      i += array ? 2 : 1;
      const k = key();
      if (text[i] !== ']' || (array && text[i + 1] !== ']')) fail('a table header is not closed');
      i += array ? 2 : 1;
      cur = tableAt(k, array);
      endOfLine();
      continue;
    }
    const k = key();
    if (text[i] !== '=') fail('= is expected');
    i++;
    setPath(cur, k, value());
    endOfLine();
  }
  return root;
}
