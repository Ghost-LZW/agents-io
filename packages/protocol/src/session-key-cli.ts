export function blankSessionArgument(cmd: string, rest: string[], options: Record<string, unknown>): string | undefined {
  const flags = ['session', 'waiter', 'child', 'target', 'by', 'of', 'delegate'];
  if (['tell', 'ask', 'role'].includes(cmd)) flags.push('from');
  if (['role', 'retire'].includes(cmd)) flags.push('to');
  const blank = (value: unknown) => typeof value === 'string' && !value.trim();
  for (const name of flags) {
    const value = options[name];
    if (blank(value) || (Array.isArray(value) && value.some(blank))) return `--${name}`;
  }
  const [sub, arg] = rest;
  if (cmd === 'listen') {
    if (sub === 'add' && typeof options.child === 'string' && options.child.split(',').some(blank)) return '--child';
    if (blank(sub) || (['add', 'next', 'wait', 'status', 'list', 'ls'].includes(sub ?? '') && blank(arg))) return 'session key';
    if (sub === 'hold' && blank(arg === 'on' || arg === 'off' ? rest[2] : arg)) return 'session key';
    if (sub === 'consent' && blank(rest[2])) return 'session key';
    if (sub === 'timer' && ['add', 'set', 'list'].includes(arg ?? '') && options.target === undefined && options.session === undefined && blank(rest[2])) return 'session key';
  }
  if (['archive', 'unarchive', 'close'].includes(cmd) && rest.some(blank)) return 'session key';
  if (['tell', 'ask', 'answer', 'info', 'files', 'item', 'diff', 'rename', 'wait'].includes(cmd) && blank(sub)) return 'session key';
  if (['session', 'git', 'fs', 'requests'].includes(cmd) || (cmd === 'role' && sub !== 'handover') || (cmd === 'wait' && (sub === 'stop' || sub === 'remove'))) {
    if (blank(arg)) return 'session key';
  }
  if (cmd === 'timer' && sub === 'list' && blank(arg)) return 'session key';
  return undefined;
}
