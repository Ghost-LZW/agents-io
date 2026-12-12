const fields: Record<string, string[]> = {
  'module.connect': ['hello.session', 'hello.sessionKey', 'hello.target.sessionKey', 'hello.command.sessionKey'],
  'session.create': ['dispatchedBy', 'dispatcher.session'],
  'session.role.handover': ['to', 'from'],
  'session.tell': ['from'],
  'session.ask': ['from'],
  'session.retire': ['to'],
  'run.start': ['dispatchedBy', 'upstream.session'],
  'watch.add': ['watch.target.sessionKey', 'watch.source.agentEvent.sessionKey'],
  'schedule.put': ['schedule.target.sessionKey'],
  'appointments.add': ['appointment.delegate.sessionKey', 'appointment.scope.sessions.*'],
  'rules.add': ['rule.when.sessions.*', 'rule.steps.*.target.sessionKey'],
  'rules.test': ['sample.sessionKey', 'sample.upstream.sessionKey'],
  'inbound.redispatch': ['session.key'],
  'bindings.put': ['table.bindings.*.session.key', 'table.bindings.*.fallbackSession.key', 'table.bindings.*.match.agentEvent.sessionKey'],
};

function checkPath(value: unknown, parts: string[], path: string): string | undefined {
  const [name, ...rest] = parts;
  if (!name) return typeof value === 'string' && !value.trim() ? path : undefined;
  if (!value || typeof value !== 'object') return undefined;
  if (name !== '*') return checkPath((value as Record<string, unknown>)[name], rest, path ? `${path}.${name}` : name);
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      const blank = checkPath(entry, rest, `${path}[${index}]`);
      if (blank) return blank;
    }
  }
  return undefined;
}

const legacyKeyOperations = new Set([
  'session.archive', 'session.close', 'session.read', 'session.history', 'session.info', 'session.files',
  'session.config', 'session.item.diff', 'session.item.full', 'session.item.children', 'session.diff.file',
  'session.git.status', 'session.git.diff', 'session.fs.list', 'session.fs.read', 'session.fs.find',
  'subscribe', 'unsubscribe', 'models', 'notices.read',
]);

export function blankSessionKeyField(raw: unknown, operation?: string): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const type = operation ?? (raw as { type?: unknown }).type;
  if (typeof type === 'string' && (legacyKeyOperations.has(type) || type.endsWith('.list'))) return undefined;
  if (type === 'command') {
    const command = (raw as { command?: { type?: unknown } }).command;
    if (command?.type === 'subscribe' || command?.type === 'unsubscribe') return undefined;
  }
  const paths = ['sessionKey', 'command.sessionKey', 'target.session', 'target.sessionKey', 'child.sessionKey', 'waiter.session'];
  if (typeof type === 'string') {
    if (type.startsWith('session.') || type.startsWith('listen.')) paths.push('target');
    if (type.startsWith('listen.')) paths.push('child', 'children.*');
    if (Object.hasOwn(fields, type)) paths.push(...fields[type]!);
  }
  for (const path of paths) {
    const blank = checkPath(raw, path.split('.'), '');
    if (blank) return blank;
  }
  return undefined;
}
