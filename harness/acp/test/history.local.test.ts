import { expect, it } from 'vitest';
import { AcpHarness } from '../src/index.js';
import { completed, events, input, openArgs } from './acp-helpers.js';

const server = String.raw`
const send = m => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const update = update => send({method:'session/update',params:{sessionId:'previous',update,_meta:{isReplay:true}}});
const chunk = text => ({type:'text',text});
require('node:readline').createInterface({input:process.stdin}).on('line', s => {
  const {id,method,params} = JSON.parse(s);
  if (method==='initialize') return send({id,result:{protocolVersion:1,agentInfo:{name:'opencode'},agentCapabilities:{loadSession:true}}});
  if (method==='session/load') {
    if(params.sessionId!=='previous')return send({id,error:{code:-32001,message:'not found'}});
    for(const text of ['re','view'])update({sessionUpdate:'user_message_chunk',content:chunk(text)});
    update({sessionUpdate:'agent_thought_chunk',content:chunk('not visible')});
    update({sessionUpdate:'tool_call',toolCallId:'call',title:'Read file',kind:'read',locations:[{path:'README.md'}]});
    update({sessionUpdate:'tool_call_update',toolCallId:'call',status:'completed'});
    for(const text of ['changes',' ready'])update({sessionUpdate:'agent_message_chunk',content:chunk(text)});
    update({sessionUpdate:'user_message_chunk',content:chunk('second')});
    update({sessionUpdate:'agent_message_chunk',content:chunk('done')});
    return send({id,result:{}});
  }
  if (method==='session/prompt') {
    const count=params.prompt.filter(b=>b.text?.includes('Be concise.')).length;
    send({method:'session/update',params:{sessionId:'previous',update:{sessionUpdate:'agent_message_chunk',content:chunk('prefixes '+count)}}});
    return send({id,result:{stopReason:'end_turn'}});
  }
  send({id,result:{sessionId:'unexpected'}});
});
`;

it('imports only the requested ACP replay, folds chunks and keeps ordinary reconnects quiet', async () => {
  const h = new AcpHarness({ command: process.execPath, args: ['-e', server], instructionFallback: 'prompt' });
  try {
    const args = openArgs({ resume: 'previous', importHistory: true, instructions: 'Be concise.' });
    const s = await h.open(args);
    const e = events(s);
    await e.until(v => v.body.t === 'text.snapshot' && v.body.text === 'done');
    expect(e.of('turn.started').length).toBe(2);
    expect(e.of('item.completed').map(v => [v.item.type, v.item.title, v.item.status])).toEqual([
      ['user_message', 'review', 'completed'], ['tool', 'Read file', 'completed'], ['user_message', 'second', 'completed'],
    ]);
    expect(e.of('item.completed')[1]?.item.detail).toMatchObject({ kind: 'read', files: [{ path: 'README.md' }] });
    expect(e.of('text.snapshot').map(v => v.text)).toEqual(['changes ready', 'done']);
    expect(JSON.stringify(e.all)).not.toContain('not visible');
    await s.startTurn('t1', [input('i1', 'go')]); await e.until(completed('t1'));
    await s.startTurn('t2', [input('i2', 'more')]); await e.until(completed('t2'));
    expect(e.of('text.snapshot').filter(v => v.final).slice(-2).map(v => v.text)).toEqual(['prefixes 1', 'prefixes 0']);
    await s.close('done');
    const reopened = await h.open(openArgs({ resume: 'previous' }));
    const re = events(reopened);
    await reopened.startTurn('t3', [input('i3', 'continue')]); await re.until(completed('t3'));
    expect(re.of('turn.started')).toHaveLength(1);
    expect(re.of('text.snapshot').filter(v => v.final).map(v => v.text)).toEqual(['prefixes 0']);
    await reopened.close('done');
    await expect(h.open({ ...args, resume: 'missing' })).rejects.toThrow('not found');
  } finally { await h.dispose(); }
});
