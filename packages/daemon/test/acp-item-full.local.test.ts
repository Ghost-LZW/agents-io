import { expect, it, vi } from 'vitest';
import { AcpHarness } from '@agents-io/harness-acp';
import { cleanups, daemon, until } from './helpers.js';

const server = String.raw`
const send=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));
require('node:readline').createInterface({input:process.stdin}).on('line',s=>{
  const {method,id}=JSON.parse(s);
  if(method==='initialize')return send({id,result:{protocolVersion:1,agentCapabilities:{}}});
  if(method==='session/new')return send({id,result:{sessionId:'native'}});
  if(method==='session/prompt'){
    send({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'tool_call',toolCallId:'same',
      kind:'execute',title:'run',status:'completed',rawInput:{command:'echo test'},rawOutput:'🌐'.repeat(5000)+'end'}}});
    return send({id,result:{stopReason:'end_turn'}});
  }
  send({id,result:{}});
});
`;

it('serves the current ACP call over the local client after authorization without logging the full tool body', async () => {
  const w = await daemon({ single: true });
  const h = new AcpHarness({ command: process.execPath, args: ['-e', server] });
  cleanups.push(() => h.dispose());
  vi.spyOn(w.harness, 'open').mockImplementation(args => h.open({ ...args, run: { ...args.run, profile: 'default', model: '' } }));
  const client = await w.client();
  const sessionKey = 's:local-acp';
  await client.createSession({ sessionKey });
  await client.input(sessionKey, 'hello');
  const events = () => w.gw.hub.log.read(sessionKey, 0);
  await until(() => events().some(e => e.body.t === 'turn.completed'));
  expect(events().find(e => e.body.t === 'item.completed')?.body).toMatchObject({ item: { full: { result: 20003 } } });
  expect(JSON.stringify(events())).not.toContain('🌐'.repeat(3000));
  const q = { sessionKey, itemId: 'same', part: 'result' as const };
  const stranger: import('@agents-io/protocol').Origin = { kind: 'peer', principal: { id: 'other', labels: [] }, evidence: 'shared_secret' };
  expect(await w.gw.sessionItemFullQuery(q, stranger)).toMatchObject({ ok: false, code: 'forbidden' });
  expect(await client.sessionItemFull({ ...q, maxChars: 399 })).toMatchObject({ bytes: 20003, text: '🌐'.repeat(199), next: 398 });
  expect(await client.sessionItemFull({ ...q, offset: 10000 })).toMatchObject({ text: 'end' });
});
