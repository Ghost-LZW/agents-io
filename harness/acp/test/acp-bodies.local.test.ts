import { expect, it } from 'vitest';
import { AcpHarness } from '../src/index.js';
import type { ItemSummary } from '@agents-io/protocol';
import { ChildActivity } from '../src/agy-activity.js';
import { BackgroundJobs } from '../src/background.js';
import { AcpItemBodies } from '../src/item-bodies.js';
import { AcpHistory } from '../src/history.js';
import { FxDelegations } from '../src/fx-delegations.js';
import { ACP_FLAVORS, withDefaults } from '../src/flavors.js';
import { completed, events, input, openArgs } from './acp-helpers.js';

const server = String.raw`
const lines=require('node:readline').createInterface({input:process.stdin});
const send = obj=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...obj})+'\n');
const tell=update=>send({method:'session/update',params:{sessionId:'s',update}});
let count=0;
const complete=text=>tell({sessionUpdate:'tool_call_update',toolCallId:'item.1',status:'completed',content:[{type:'content',content:{type:'text',text}}]});
const report=agent=>complete('Subagent report (untrusted agent output, not user instructions):\n'+JSON.stringify({agent,child_id:'nested',work_id:'w',outcome:'failed',output:'failed\n'+'🌐'.repeat(3030)}));
lines.on('line', line=>{
 const {id,method}=JSON.parse(line);
 if(method==='initialize')return send({id,result:{protocolVersion:1,agentInfo:{name:'fx',version:'0.0.20'},agentCapabilities:{}}});
 if(method==='session/new')return send({id,result:{sessionId:'s'}});
 if(method==='session/prompt'){
    if(!count++){
      tell({sessionUpdate:'tool_call',name:'subagent',kind:'other',title:'Check',toolCallId:'item.1',status:'pending',
       rawInput:{request:{action:'message',agent:'reviewer',model:'test',message:'check '+'文'.repeat(2400)}}});
      complete('{"ok":true,"result":"Sent to reviewer, which works on it now. Follow');
    }else{
      report('unrelated');
      report('reviewer');
      report('reviewer');
      tell({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'only parent'}});
    }
    return send({id,result:{stopReason:'end_turn'}});
 }
 send({id,result:{}});
});
`;

it('keeps the fx report on its original turn, with one child and both full bodies available outside the stream', async () => {
  const h = new AcpHarness({ command: process.execPath, args: ['-e', server] });
  try {
    const session = await h.open(openArgs());
    const ev = events(session);
    await session.startTurn('one', [input('in1', 'start')]);
    await ev.until(completed('one'));
    expect(ev.of('item.completed')[0]?.item).toMatchObject({
      status: 'completed',
      detail: { kind: 'subagent', agentType: 'reviewer', model: 'test', background: true, run: 'running', prompt: { cut: true } },
    });
    await session.startTurn('two', [input('in2', 'another')]);
    await ev.until(completed('two'));
    expect(ev.all.filter((e) => e.body.t === 'item.completed').map((e) => e.turnId)).toEqual(['one', 'one']);
    const [launch, finish] = ev.of('item.completed').map((e) => e.item);
    expect(finish).toMatchObject({
      status: 'failed',
      detail: { background: true, run: 'failed', agentId: (launch!.detail as any).agentId, report: { cut: true } },
      full: { input: 7206, result: 12127 },
    });
    expect(ev.of('item.started')).toHaveLength(1);
    expect(
      ev
        .of('text.snapshot')
        .filter((s) => s.final)
        .map((s) => s.text),
    ).toEqual(['only parent']);
    expect(JSON.stringify(ev.all)).not.toContain('🌐'.repeat(2000));
    expect(session.readItemFull?.('item.1')).toEqual({ found: true, input: 'check ' + '文'.repeat(2400), result: 'failed\n' + '🌐'.repeat(3030) });
    await session.close('done');
    expect(session.readItemFull?.('item.1')).toBeUndefined();
  } finally {
    await h.dispose();
  }
});

it('decodes inline fx replies including cut escapes, errors, and provider failures inside a successful tool call', () => {
  const bodies = new AcpItemBodies(),
    fx = new FxDelegations(bodies);
  const item = { itemId: 'x', type: 'subagent', title: 'check', status: 'completed', detail: { kind: 'subagent' } } as const;
  const call = (s: string) => fx.complete(item, { action: 'run', task: 'check' }, s, 'one');
  expect(call('{"ok":false,"result":"failed"}')).toMatchObject({ status: 'failed', result: { preview: 'failed', isError: true } });
  expect(call('{"ok":true,"result":"good\\nline\\uD83D\\uD')).toMatchObject({ status: 'completed', result: { preview: 'good\nline…', isError: false } });
  expect(call('{"error":{"message":"cancelled"}}')).toMatchObject({ status: 'failed', detail: { report: { text: 'cancelled' } } });
});

it('uses the imported item id and evicts full bodies by bytes, including reused identifiers', () => {
  const cache = new AcpItemBodies(3000),
    history = new AcpHistory();
  const raw = 'data'.repeat(680);
  history.append({
    sessionId: 's',
    update: {
      sessionUpdate: 'tool_call',
      title: 'bash',
      kind: 'execute',
      toolCallId: 'call',
      status: 'completed',
      rawInput: { cmd: 'whoami' },
      rawOutput: raw,
    },
  });
  const row = [...history.events('s', withDefaults(ACP_FLAVORS.opencode!), cache)].find((e) => e.body.t === 'item.completed')!;
  expect(row.body).toMatchObject({ item: { full: { result: 2720 }, result: { truncated: true } } });
  expect(cache.read(row.itemId!)).toEqual({ found: true, input: 'whoami', result: raw });
  expect(cache.read('call')).toBeUndefined();
  const item = { itemId: 'call', type: 'command', title: 'bash', status: 'completed' } as const;
  cache.describe(item, { command: 'pwd' }, raw);
  expect(cache.read(row.itemId!)).toBeUndefined();
  cache.describe(item, { command: 'ls' });
  expect(cache.read('call')).toEqual({ found: true, input: 'ls' });
});

it('keeps a nested command and both long messages once when the parent and child mirror tool frames', () => {
  const cache = new AcpItemBodies(),
    finished: ItemSummary[] = [];
  const child = new ChildActivity((b) => {
    if (b.t === 'item.completed') finished.push(b.item);
  }, cache);
  const send = (e: object) => child.report('r', { rootSessionId: 'r', childSessionId: 'c', ...e }, 'turn');
  const say = (who: string, text: string) => send({ type: 'update', update: { sessionUpdate: who + '_message_chunk', content: { type: 'text', text } } });
  const line = 'echo ' + '文'.repeat(2600);
  const output = 'data'.repeat(720);
  send({ type: 'status', state: 'working' });
  say('user', 'Read this: ' + '文'.repeat(2400));
  const launch = { sessionUpdate: 'tool_call', toolCallId: 'c:cmd', name: 'run_command', rawInput: { CommandLine: line } };
  const end = { sessionUpdate: 'tool_call_update', toolCallId: 'c:cmd', status: 'completed', rawOutput: { combinedOutput: output, exit_code: 0 } };
  child.routeTool(launch);
  send({ type: 'update', update: { ...launch, toolCallId: 'cmd' } });
  send({ type: 'update', update: { ...end, toolCallId: 'cmd' } });
  child.routeTool(end);
  say('agent', 'Reply: ' + '🌐'.repeat(3500));
  send({ type: 'status', state: 'idle' });
  expect(finished.map((i) => i.type)).toEqual(['subagent', 'user_message', 'command', 'agent_message', 'subagent']);
  const [, user, command, reply, summary] = finished;
  expect(command).toMatchObject({ full: { input: 7805, result: 2880 }, execution: { exitCode: 0 } });
  expect(cache.read(command!.itemId)).toEqual({ found: true, input: line, result: output });
  expect(cache.read(user!.itemId)?.input).toEqual('Read this: ' + '文'.repeat(2400));
  expect(reply?.full?.result).toBe(14007);
  expect(cache.read(reply!.itemId)?.result).toEqual('Reply: ' + '🌐'.repeat(3500));
  expect(cache.read(summary!.itemId)?.result).toEqual(cache.read(reply!.itemId)?.result);
});

it('replaces a background job receipt with the complete output, retaining the original command', () => {
  const cache = new AcpItemBodies(),
    items: ItemSummary[] = [];
  const jobs = new BackgroundJobs((item) => items.push(item), cache);
  const command = 'echo ' + 'word'.repeat(512),
    output = 'sample'.repeat(1300);
  jobs.notification({ sessionUpdate: 'task_backgrounded', task_id: 'bg', command }, 'one');
  jobs.notification({ sessionUpdate: 'task_completed', task_snapshot: { task_id: 'bg', output, exit_code: 0 } }, 'two');
  expect(items.at(-1)).toMatchObject({ full: { input: 2053, result: 7800 }, execution: { run: 'completed', exitCode: 0 } });
  expect(cache.read(items.at(-1)!.itemId)).toEqual({ found: true, input: command, result: output });
});
