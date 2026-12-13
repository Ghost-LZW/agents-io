import { afterEach, describe, expect, it } from 'vitest';
import { AcpHarness, acpChoices, flavorFor } from '../src/index.js';
import { completed, events, input, openArgs } from './acp-helpers.js';

// Synthetic peer. The transport, SessionNotification dispatch and delayed
// prompt completion run through the production SDK and harness.
const server = String.raw`
const lines = require('node:readline').createInterface({ input: process.stdin });
const [name, fixture] = process.argv.slice(1);
const send = obj => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...obj})+'\n');
const update = (update,sessionId='s') => send({method:'session/update',params:{sessionId,update}});
const chunk = text => update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
let original;
const finish=()=>send({id:original,result:{stopReason:'end_turn'}});
lines.on('line',raw=>{
 const {method,params,id}=JSON.parse(raw);
 if(method==='initialize') return send({id,result:{protocolVersion:1,
  agentInfo:{name,version:'3.10.2'},
  agentCapabilities:name==='fx'?{_meta:{fx:{steering:true}}}:{},
  ...(!['fx','Kiro CLI Agent'].includes(name)&&fixture!=='unsupported'?{_meta:{steering:{supported:true}}}:{})
 }});
 if(method==='session/new')return send({id,result:{sessionId:'s'}});
 if(method==='session/cancel')return send({id:original,result:{stopReason:'cancelled'}});
 if(method==='session/prompt'){
  if(!original){original=id;return chunk('Started');}
  if(name==='fx'&&params._meta?.fx?.steer===true){
   finish();
   return send({id,result:{stopReason:'end_turn',_meta:{fx:{steering:fixture}}}});
  }
  return send({id,error:{code:-32600,message:'Prompt in progress'}});
 }
 if(method==='_session/steering'){
   const valid=params.sessionId==='s'&&params.prompt[0].text.includes('append')&&params._meta?.steering?.idleBehavior==='promptRequired';
   if(fixture==='race')finish();
   if(fixture==='invalid')send({id,error:{code:-32602,message:'invalid'}});
   else if(fixture==='lost')send({id,error:{code:-32603,message:'unknown'}});
   else send({id,result:{outcome:valid?(fixture==='race'?'injected':fixture):'invalid'}});
   if(fixture!=='race')finish();
 }
 if(method==='_session/steer'){
   if(params.sessionId!=='s'||!params.message.includes('append'))return send({id,result:{queued:false}});
   const notice=(kind='steering_injected',messageId='m',sessionId='s')=>update({sessionUpdate:'session_info_update',_meta:{kiro:{kind,messageId}}},sessionId);
   notice('steering_queued');
   notice('steering_injected','foreign');
   notice('steering_injected','m','another');
   if(fixture==='early')notice();
   send({id,result:{queued:true,messageId:'m'}});
   if(fixture==='late')setTimeout(()=>{notice();notice();finish()},40);
   else finish();
 }
});
`;
const active: AcpHarness[] = [];
afterEach(async () => {
  await Promise.all(active.splice(0).map((h) => h.dispose()));
});
async function open(name: string, fixture: string) {
  const h = new AcpHarness({ command: process.execPath, args: ['-e', server, name, fixture] });
  active.push(h);
  const session = await h.open(openArgs());
  const ev = events(session);
  await session.startTurn('turn', [input('first', 'begin')]);
  await ev.until((e) => e.body.t === 'text.delta');
  return { session, ev, h };
}

describe('negotiated ACP steering', () => {
  it.each([
    ['@agentclientprotocol/codex-acp', 'injected', 'steered'],
    ['@agentclientprotocol/claude-agent-acp', 'race', 'steered'],
    ['omp', 'promptRequired', 'not_steerable'],
    ['pi-acp', 'failed', 'not_steerable'],
    ['custom', 'invalid', 'not_steerable'],
    ['custom', 'lost', 'unconfirmed'],
    ['custom', 'unrecognized', 'unconfirmed'],
  ])('asks %s for an owned idle fallback and handles %s', async (name, fixture, want) => {
    const { session, ev, h } = await open(name, fixture);
    expect((await h.probe()).caps.steer).toBe('native');
    expect(await session.steerQueued!([input('second', 'append')], 'turn')).toBe(want);
    await ev.until(completed());
    expect(ev.of('turn.started')).toHaveLength(1);
    expect(ev.of('input.consumed').map((e) => e.inputIds)).toEqual(want === 'steered' ? [['first'], ['second']] : [['first']]);
  });
  it('respects a negative handshake despite recognizing the program', async () => {
    const { session, h } = await open('pi-acp', 'unsupported');
    expect((await h.probe()).caps.steer).toBe('none');
    expect(await session.steer([input('b', 'append')], 'turn')).toBe('unsupported');
    await session.interrupt('turn');
  });
  it.each(['early', 'late', 'unread'])('requires a matching Kiro injection notice (%s)', async (timing) => {
    const { session, ev } = await open('Kiro CLI Agent', timing);
    expect(await session.steer([input('second', 'append')], 'turn')).toBe(timing === 'early' ? 'steered' : 'unconfirmed');
    await ev.until(completed());
    expect(ev.of('input.consumed').map((e) => e.inputIds)).toEqual(timing === 'unread' ? [['first']] : [['first'], ['second']]);
  });
  it.each(['absorbed', 'dropped'])('marks fx steering and honors %s', async (outcome) => {
    const { session, ev } = await open('fx', outcome);
    expect(await session.steer([input('second', 'append')], 'turn')).toBe('steered');
    await ev.until(completed());
    expect(ev.of('turn.started')).toHaveLength(1);
    expect(ev.of('input.consumed').map((e) => e.inputIds)).toEqual(outcome === 'absorbed' ? [['first'], ['second']] : [['first']]);
  });
  it('assigns permission modes separately from the Pi legacy thinking selector', () => {
    expect(flavorFor({ name: '@agentclientprotocol/codex-acp' }).restrictedMode?.([{ id: 'agent-full-access' }, { id: 'workspace-write' }])).toBe(
      'workspace-write',
    );
    expect(flavorFor({ name: 'fx' }).restrictedMode?.([{ id: 'auto' }, { id: 'ask' }])).toBe('ask');
    const selectors = acpChoices({
      modes: { currentModeId: 'off', availableModes: [{ id: 'off', name: 'Thinking: off' }] },
      configOptions: [
        { id: 'thinking', category: 'thought_level', type: 'select', currentValue: 'off', options: [{ value: 'off', name: 'Thinking: off' }] },
      ],
    });
    expect(selectors.map((x) => x.kind)).toEqual(['effort']);
  });
});
