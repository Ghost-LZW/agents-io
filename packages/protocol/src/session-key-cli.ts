export function blankSessionArgument(cmd: string, rest: string[], options: Record<string, unknown>): string | undefined {
  const [sub, arg] = rest;
  const list = sub === 'list' || sub === 'ls';
  const flags = ['session', 'delegate'];
  if (cmd !== 'wait' || !list) flags.push('waiter', 'child');
  if (cmd !== 'dispatched') flags.push('by', 'of');
  if (cmd !== 'listen' || !(list || (sub === 'timer' && arg === 'list'))) flags.push('target');
  if (['tell', 'ask', 'role'].includes(cmd)) flags.push('from');
  if (['role', 'retire'].includes(cmd)) flags.push('to');
  const blank = (value: unknown) => typeof value === 'string' && !value.trim();
  for (const name of flags) {
    const value = options[name];
    if (blank(value) || (Array.isArray(value) && value.some(blank))) return `--${name}`;
  }
  if (cmd === 'listen') {
    if (sub === 'add' && typeof options.child === 'string' && options.child.split(',').some(blank)) return '--child';
    if (blank(sub) || (['add', 'next', 'wait', 'status'].includes(sub ?? '') && blank(arg))) return 'session key';
    if (sub === 'hold' && blank(arg === 'on' || arg === 'off' ? rest[2] : arg)) return 'session key';
    if (sub === 'consent' && blank(rest[2])) return 'session key';
    if (sub === 'timer' && ['add', 'set'].includes(arg ?? '') && options.target === undefined && options.session === undefined && blank(rest[2])) return 'session key';
  }
  if (cmd === 'unarchive' && rest.some(blank)) return 'session key';
  if (['tell', 'ask', 'answer', 'rename', 'wait'].includes(cmd) && blank(sub)) return 'session key';
  if ((cmd === 'session' && !['read', 'history'].includes(sub ?? '')) || (cmd === 'role' && sub !== 'handover') || (cmd === 'wait' && (sub === 'stop' || sub === 'remove'))) {
    if (blank(arg)) return 'session key';
  }
  return undefined;
}
