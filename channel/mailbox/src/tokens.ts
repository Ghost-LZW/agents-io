import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/*
 * The tokens this side presents to its pals (docs/design/agent-mailbox §3.2): one per pal, in
 * `<stateDir>/tokens.json`, mode 0600 (SE-2). The tokens this side checks are only hashed, in
 * `module_mailbox_pals`. SECRET: never logged, never in a message.
 */
export class TokenFile {
  private readonly path: string;
  private tokens: Record<string, string>;

  constructor(private readonly dir: string) {
    this.path = join(dir, 'tokens.json');
    let t: Record<string, string> = {};
    try {
      const v = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) t = Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string')) as Record<string, string>;
    } catch {
      // none yet
    }
    this.tokens = t;
  }

  get(pal: string): string | undefined {
    return this.tokens[pal];
  }

  set(pal: string, token: string | undefined): void {
    const next = { ...this.tokens };
    if (token === undefined) delete next[pal];
    else next[pal] = token;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
    this.tokens = next;
  }
}
