import { afterEach, describe, expect, it } from 'vitest';
import { AcpHarness, acpChoices, flavorFor } from '../src/index.js';
import { normalizeCall, normalizeOutput, promptFailure } from '../src/dialects.js';
import { methodsFrom, signInCommand } from '../src/inspect.js';
import { agySelection } from '../src/agy-options.js';
import { readQuestion } from '../src/questions.js';
import { completed, events, input, openArgs, run } from './acp-helpers.js';

// Exercise the JSON-RPC bindings over a real pipe. The peer echoes answers only to
// the synthetic thread which asked the question, allowing us to check native IDs.
const server = String.raw`
const lines = require('node:readline').createInterface({ input: process.stdin });
const provider = process.argv[1];
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...obj })+'\n');
const note = (method,params) => send({method,params});
const update = obj => note('session/update',{sessionId:'s',update:obj});
let promptId, model, effort;
function done(response) {
  update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({model,effort,response})}});
  send({id:promptId,result:{stopReason:'end_turn'}});
}
lines.on('line', raw => {
  const {id,method,params,result}=JSON.parse(raw);
  if (method === 'initialize') return send({id,result:{protocolVersion:1,
    agentInfo:{name:provider,version:'1'},agentCapabilities:{loadSession:true}}});
  if (method === 'session/new') return send({id,result:{sessionId:'s',
    models:{currentModelId:'first',availableModels:[{modelId:'first',name:'First'},{modelId:'second',name:'Second'}]},
    configOptions:[{id:'reasoning',type:'select',category:'thought_level',currentValue:'low',
      options:[{group:'effort',options:[{value:'high',name:'High'}]}]}]}});
  if (method === 'session/set_model') {model=params.modelId;return send({id,result:{}});}
  if (method === 'session/set_config_option') {effort=params.value;return send({id,result:{}});}
  if (!method && id === 80) return done(result);
  if (method !== 'session/prompt') return;
  promptId=id;
  if (provider === 'opencode') {
    const child = d => note('_opencode/session/child_update',{rootSessionId:'s',parentSessionId:'s',childSessionId:'a',...d});
    child({type:'status',status:'running',title:'research'});
    for (const [sessionUpdate,text] of [['user_message_chunk','Read this'],['agent_message_chunk','child '],['agent_message_chunk','report']])
      child({type:'update',update:{sessionUpdate,content:{type:'text',text}}});
    child({type:'update',update:{sessionUpdate:'tool_call',toolCallId:'read',title:'Read',kind:'read'}});
    child({type:'update',update:{sessionUpdate:'tool_call_update',toolCallId:'read',status:'completed'}});
    child({type:'status',status:'completed'});
    child({type:'status',status:'running',_meta:{isReplay:true}});
    update({sessionUpdate:'tool_call',toolCallId:'job',title:'bash',kind:'execute',rawInput:{command:'echo sample'}});
    update({sessionUpdate:'tool_call_update',toolCallId:'job',status:'completed',rawOutput:{metadata:{shellID:'b',status:'running'}}});
    done('ok');
    return;
  }
  if (provider === 'grok') {
    note('_x.ai/task_backgrounded',{sessionId:'s',update:{sessionUpdate:'task_backgrounded',task_id:'bg',command:'compile'}});
    note('x.ai/session_notification',{sessionId:'s',update:{sessionUpdate:'subagent_spawned',subagent_id:'agent',description:'Review'}});
    done('ok');
    setTimeout(()=>{
      note('x.ai/task_completed',{sessionId:'s',update:{sessionUpdate:'task_completed',task_snapshot:{task_id:'bg',exit_code:2,error:'build failed'}}});
      note('x.ai/session/update',{sessionId:'s',update:{sessionUpdate:'subagent_finished',subagent_id:'agent',status:'completed',output:'clear'}});
    },20);
    return;
  }
  if (provider === 'cursor-agent') return send({id:80,method:'cursor/ask_question',params:{
    questions:[{id:'theme',prompt:'Theme?',options:[{id:'d',label:'Dark'},{id:'l',label:'Light'}]}]}});
  done('ok');
});
`;

const launched: AcpHarness[] = [];
afterEach(async () => { for (const h of launched.splice(0)) await h.dispose(); });
async function open(provider: string) {
  const h = new AcpHarness({ command: process.execPath, args: ['-e', server, provider] });
  launched.push(h);
  const session = await h.open(openArgs());
  const ev = events(session);
  await session.startTurn('turn', [input('a', 'start')], { ...run, model: 'second', effort: 'high' });
  return { h, session, ev };
}

describe('provider wire dialects', () => {
  it('resolves agy display labels and full variants only against offered legacy models', () => {
    const old = acpChoices({ models: { availableModels: [
      { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    ] } });
    expect(agySelection(old, { model: 'Gemini 4 Neon (XHigh)', effort: 'high' })).toEqual({ model: 'gemini-4-neon-high' });
    expect(agySelection(old, { model: 'gemini-4-neon' })).toEqual({ model: 'gemini-4-neon-high' });
    expect(agySelection(old, { model: 'gemini-4-neon', effort: 'xhigh' })).toEqual({ model: 'gemini-4-neon-xhigh' });
    expect(agySelection(old, { model: 'new-id' })).toEqual({ model: 'new-id' });
  });

  it('re-reads agy thought_level on model change, resets overrides, and accepts only live parent usage between turns', async () => {
    const agy = `
      const lines = require('node:readline').createInterface({ input: process.stdin });
      const send = o => console.log(JSON.stringify({jsonrpc:'2.0',...o}));
      let model='gemini-4-neon', effort='high', writes=[];
      const options = ids => ids.map(value => ({value,name:value}));
      const choices = () => [
        {type:'select',id:'model',currentValue:model,options:[
          {value:'gemini-4-neon',name:'Gemini 4 Neon'},...options(['gemini-4-carbon','gemini-pro-orchestrator'])]},
        ...(model === 'gemini-pro-orchestrator' ? [] : [{type:'select',id:'thought_level',currentValue:effort,
          options:options(model === 'gemini-4-neon' ? ['high','xhigh'] : ['low','medium','high'])}])
      ];
      lines.on('line', line => {
        const {id,method,params}=JSON.parse(line);
        if(id === undefined) return;
        const reply=result => send({id,result});
        if(method === 'initialize') return reply({protocolVersion:1,agentInfo:{name:'agy',version:'1'},agentCapabilities:{}});
        if(method === 'session/new') return reply({sessionId:'s',configOptions:choices()});
        if(method === 'session/set_config_option') {
          writes.push([params.configId,params.value]);
          if(params.configId==='model') { model=params.value; effort='high'; }
          else effort=params.value;
          return reply({configOptions:choices()});
        }
        if(method === 'session/prompt') {
          const push=(sessionId,update)=>send({method:'session/update',params:{sessionId,update}});
          push('s',{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(writes.splice(0))}});
          reply({stopReason:'end_turn'});
          const meter={sessionUpdate:'usage_update',size:1048576,used:75724};
          setTimeout(()=>{
            push('s',{...meter,used:9,_meta:{isReplay:true}});
            push('other',{...meter,used:11});
            push('s',meter);
          },10);
          return;
        }
        reply({});
      });
    `;
    const h = new AcpHarness({ command: process.execPath, args: ['-e', agy], flavor: 'agy' });
    launched.push(h);
    const session = await h.open(openArgs());
    const ev = events(session);
    const change = async (key: string, model: string, effort?: string) => {
      await session.startTurn(key, [input(key, 'go')], { ...run, model, effort });
      await ev.until(completed(key));
      return JSON.parse(ev.of('text.snapshot').at(-1)!.text);
    };
    expect(await change('one', 'Gemini 4 Neon (XHigh)')).toEqual([['thought_level', 'xhigh']]);
    await ev.until(e => e.body.t === 'usage' && e.body.context?.used === 75724);
    expect(ev.of('usage')).toMatchObject([{ context: { used: 75724, limit: 1048576, limitSource: 'harness' } }]);
    expect(await change('two', 'gemini-4-carbon')).toEqual([['model', 'gemini-4-carbon'], ['thought_level', 'medium']]);
    expect(await change('three', 'gemini-4-carbon', 'low')).toEqual([['thought_level', 'low']]);
    expect(await change('four', 'gemini-4-carbon')).toEqual([['thought_level', 'medium']]);
    expect(await change('five', 'gemini-pro-orchestrator')).toEqual([['model', 'gemini-pro-orchestrator']]);
    expect((await h.probe()).caps.switchEffortMidSession).toBe(true);
    expect(await change('six', 'gemini-4-neon-xhigh')).toEqual([['model', 'gemini-4-neon'], ['thought_level', 'xhigh']]);
  });

  it('uses Amp execution selection for fresh chats only, separately from permissions', async () => {
    const amp = `
      const lines = require('node:readline').createInterface({input: process.stdin});
      const send = o => console.log(JSON.stringify({jsonrpc:'2.0',...o}));
      const choices = value => [
        { type:'select', id:'execution-environment', category:'mode', name:'Where', currentValue:value, options:[{value:'local',name:'Local'},{value:'orb',name:'Orb'}] },
        { type:'select', id:'permissions', category:'mode', name:'Permissions', currentValue:'default', options:[{value:'default',name:'Default'},{value:'bypass',name:'Bypass'}] }
      ];
      let n = 0, writes = [];
      lines.on('line', line => {
        const {id,method,params} = JSON.parse(line);
        if (id === undefined) return;
        const reply = result => send({id,result});
        if (method === 'initialize') return reply({protocolVersion:1, agentInfo:{name:'amp-acp',version:'1'},agentCapabilities:{loadSession:true}});
        if (method === 'session/new') return reply({ sessionId:'new'+(++n), configOptions:choices('local') });
        if (method === 'session/load') return reply({ configOptions:choices('local') });
        if (method === 'session/set_config_option') {
          writes.push([params.sessionId,params.configId,params.value]);
          return reply({configOptions:choices(params.value)});
        }
        if (method === 'session/prompt') {
          send({ method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(writes)}}}});
          return reply({stopReason:'end_turn'});
        }
        reply({});
      });
    `;
    const h = new AcpHarness({ command: process.execPath, args: ['-e', amp], executionEnvironment: 'orb' });
    launched.push(h);
    expect(await h.inspect(openArgs().cwd)).toMatchObject({ flavor: 'amp', state: 'ready',
      choices: [{kind:'execution', current:'local'}, {kind:'mode', current:'default'}] });
    for (const key of ['fresh', 'resumed']) {
      const s = await h.open(openArgs({ sessionKey: key, resume: key === 'fresh' ? undefined : 'saved' }));
      const ev = events(s);
      await s.startTurn(key, [input(key, 'hello')], run);
      await ev.until(completed());
      const writes = JSON.parse(ev.of('text.snapshot').at(-1)!.text);
      expect(writes).toEqual([[expect.stringMatching(/^new/), 'execution-environment', 'orb']]);
    }
  });

  it('preserves child progress, isolates replay, and leaves the background shell running after end_turn', async () => {
    const { h, ev } = await open('opencode');
    await ev.until(completed());
    expect((await h.probe()).caps.switchEffortMidSession).toBe(true);
    expect(ev.of('text.snapshot').at(-1)?.text).toBe('{"model":"second","effort":"high","response":"ok"}');
    expect(ev.of('item.completed').filter(x => x.item.type === 'subagent').map(x => x.item.detail)).toMatchObject([
      { agentId: 'a', run: 'running' }, { agentId: 'a', run: 'completed', report: { text: 'child report' } },
    ]);
    expect(ev.all.flatMap(x => x.parentItemId === 'opencode-child-a' && x.body.t === 'item.completed' ? [x.body.item] : [])).toMatchObject([
      { type: 'user_message', inputSummary: 'Read this' },
      { type: 'agent_message', result: { preview: 'child report' } }, { title: 'Read' },
    ]);
    expect(ev.of('item.completed').at(-1)?.item.execution).toEqual({ jobId: 'b', run: 'running', background: true });
  });

  it('pairs Grok task and agent updates with their original turn after the prompt has finished', async () => {
    const { ev } = await open('grok');
    await ev.until(e => e.body.t === 'item.completed' && e.body.item.detail?.kind === 'subagent' && e.body.item.detail.run === 'completed');
    const rows = ev.of('item.completed').map(x => x.item);
    expect(rows[0]?.execution).toMatchObject({ jobId: 'bg', run: 'running' });
    expect(rows[2]).toMatchObject({ itemId: rows[0]!.itemId, execution: { exitCode: 2, run: 'failed' } });
    expect(rows[3]?.detail).toMatchObject({ agentId: 'agent', report: { text: 'clear' } });
    expect(ev.all.at(-1)?.turnId).toBe('turn');
  });

  it('round trips Cursor question IDs through the actual ACP transport', async () => {
    const { session, ev } = await open('cursor-agent');
    await ev.until(e => e.body.t === 'request.opened');
    const request = ev.of('request.opened')[0]!;
    expect(request.kind).toBe('question');
    await session.respond(request.requestId, { kind: 'answer', answers: { theme: 'Dark' } });
    await ev.until(completed());
    expect(JSON.parse(ev.of('text.snapshot').at(-1)!.text).response).toEqual({
      outcome: { outcome: 'answered', answers: [{ questionId: 'theme', selectedOptionIds: ['d'] }] },
    });
  });

  it('keeps native questions separate from approvals and uses the requesting tool’s answer format', () => {
    const qwen = readQuestion('qwen-code', { toolCall: { _meta: {
      qwenInteractionKind: 'user_question', qwenQuestions: [{ question: 'Which?', options: [{ label: 'q' }] }],
    } } }, true)!;
    expect(qwen.reply({ kind: 'answer', answers: { 0: 'q' } })).toMatchObject({ answers: { 0: 'q' } });
    const agy = readQuestion('agy', { toolCall: { toolCallId: 'interaction_1' }, options: [{ name: 'Pick', optionId: 'choice' }] }, true)!;
    expect(agy.reply({ kind: 'answer', answers: { 0: 'Pick' } })).toMatchObject({ outcome: { optionId: 'choice' } });
    expect(agy.reply({ kind: 'allow_once' })).toEqual({ outcome: { outcome: 'cancelled' } });
    const grok = readQuestion('grok', { questions: [{ question: 'Which?', options: [{ label: 'X' }] }] }, false)!;
    expect(grok.reply({ kind: 'answer', answers: { 0: 'free text' } })).toMatchObject({ annotations: { 'Which?': { notes: 'free text' } } });
  });


  it('selects the asking modes actually offered by Kilo, Goose and Devin', () => {
    for (const [name, ids, target] of [
      ['Kilo', ['code','ask','plan'], 'code'], ['goose',['auto','approve','smart_approve'],'approve'],
      ['affogato',['accept-edits','smart','ask','plan','bypass'],'ask'],
    ] as const) expect(flavorFor({ name }).restrictedMode?.(ids.map(id => ({ id })))).toBe(target);
  });

  it('maps setup-only auth methods to native commands, respecting explicit terminal and key methods', () => {
    for (const [provider, id, args] of [
      ['goose','goose-provider',['configure']], ['kilo','kilo-login',['auth','login']],
      ['cursor','cursor_login',['login']], ['kiro','kiro-login',['login']], ['auggie','auggie-login',['login','--headless']],
    ] as const) {
      const raw = { id, description:'ignored' };
      expect(methodsFrom([raw],provider)[0]?.type).toBe('terminal');
      expect(signInCommand(provider,raw,['launcher.js','acp','--stdio'])).toEqual([['launcher.js', ...args],{},true]);
      expect(signInCommand(provider,{ ...raw, type:'terminal', args:['--login'] },['acp'])).toEqual([['--login'],{}]);
      expect(methodsFrom([raw],'generic')[0]?.type).toBe('agent');
    }
    expect(methodsFrom([{ id:'openai', description:'set OPENAI_API_KEY first' }],'qwen-code')).toMatchObject([{type:'env_var',vars:['OPENAI_API_KEY']}]);
  });

  it('keeps the Goose provider setup available after an empty configuration fails to open a session', async () => {
    const script = String.raw`
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {id,method}=JSON.parse(line);
        if(id===undefined)return;
        const body=method==='initialize'?{result:{protocolVersion:1,agentInfo:{name:'goose',version:'1'},agentCapabilities:{},authMethods:[{id:'goose-provider',name:'Configure Provider'}]}}:
          {error:{code:-32603,message:'Internal error',data:'Failed to resolve provider and model: Configuration value not found: GOOSE_PROVIDER'}};
        console.log(JSON.stringify({jsonrpc:'2.0',id,...body}));
      });
    `;
    let prompted = false;
    const h = new AcpHarness({ command: process.execPath, args: ['-e',script,'acp'], login: {
      url: async () => false,
      async terminal(args, _env, replace) {
        expect(args).toEqual(['-e',script,'configure']);
        expect(replace).toBe(true);
        prompted = true;
      }
    } });
    launched.push(h);
    await expect(h.inspect(process.cwd(),'goose-provider')).resolves.toMatchObject({
      state:'login',failure:'provider_configuration_required',methods:[{id:'goose-provider',type:'terminal'}] });
    expect(prompted).toBe(true);
  });

  it('uses native model IDs and command metadata, never model names as provider identity', () => {
    for (const name of ['gemini-cli','grok-build','opencode','cursor-agent','kimi-cli','kiro-cli','muse','muse-code','qwen-code','github-copilot','droid','goose','hermes','omp','cline','devin','dsh','codebuddy','auggie','qoder-cn','pi']) {
      expect(flavorFor({ name }).name).not.toBe('generic');
    }
    const muse = flavorFor({ name: 'muse' });
    expect(muse.restrictedMode?.(['allowAll', 'promptUnmatched', 'onRequest', 'denyUnmatched'].map(id => ({ id })))).toBe('onRequest');
    expect(flavorFor({ name: 'example-gemini-model' }).name).toBe('generic');
    expect(acpChoices({ models: { availableModels: [{ modelId: 'x', name: 'X' }] } })[0]?.options[0]?.value).toBe('x');
    const call = { toolCallId: 'cmd', meta: { 'x.ai/tool': { name: 'Bash' } } };
    normalizeCall('grok', call);
    expect(call).toMatchObject({ kind: 'execute' });
    expect(normalizeOutput('kimi', call, 'hello\nCommand failed with exit code: 3.')).toMatchObject({ exitCode: 3, stdout: 'hello' });
    expect(normalizeOutput('opencode', call, { metadata: { exit: 0, output: 'ok' } })).toMatchObject({ exitCode: 0, stdout: 'ok' });
    expect(promptFailure({ data: { errorName: 'provider.rate-limit' } }).code).toBe('rate_limit');
  });
});

it('stops a single Grok job or agent by its verified launch and validates the returned native id', async () => {
  const sample = server.replace("if (method !== 'session/prompt') return;", [
    "if (method==='_x.ai/task/kill'||method==='_x.ai/subagent/cancel'){",
    " if (!params.sessionId)return send({id,error:{code:-32602,message:'missing argument'}});",
    " if(params.sessionId!=='s')throw Error('wrong conversation');",
    " if(params.taskId==='bg')return send({id,result:{result:{taskId:'bg',outcome:'killed'}}});",
    " if(params.subagentId==='agent')return send({id,result:{result:{subagentId:'agent',cancelled:true}}});",
    " return send({id,result:{result:{taskId:'wrong-id',outcome:'killed'}}});",
    "}",
    "if (method !== 'session/prompt') return;",
  ].join('\n')).replace("done('ok');\n    setTimeout", [
    "note('_x.ai/task_backgrounded',{sessionId:'s',update:{sessionUpdate:'task_backgrounded',task_id:'other',command:'stay'}});",
    "done('ok'); return;\n    setTimeout",
  ].join('\n'));
  const h = new AcpHarness({ command: process.execPath, args: ['-e', sample, 'grok'] });
  launched.push(h);
  const s = await h.open(openArgs());
  const ev = events(s);
  await s.startTurn('t', [input('q', 'work')]);
  await ev.until(completed());
  const inspect = (itemId: string, turnId = 't') => s.activity!({ action: 'inspect', itemId, turnId });
  const stop = (itemId: string, token?: string) => s.activity!({ action: 'stop', itemId, turnId: 't', token });
  const task = await inspect('job-bg');
  const child = await inspect('grok-child-agent');
  expect(task).toMatchObject({ state: 'available', stop: true });
  expect(child.stop).toBe(true);
  expect(await inspect('job-bg', 'other')).toEqual({ state: 'gone' });
  expect(await stop('job-bg', child.token)).toEqual({ state: 'gone' });
  expect(await stop('job-bg', task.token)).toEqual({ state: 'stopped' });
  expect(await stop('job-bg', task.token)).toEqual({ state: 'gone' });
  expect(await stop('job-other', (await inspect('job-other')).token)).toEqual({ state: 'unconfirmed' });
  expect((await inspect('job-other')).stop).toBe(true);
  expect(await stop('grok-child-agent', child.token)).toEqual({ state: 'stopped' });
  expect(ev.of('item.completed').slice(-2)).toMatchObject([
    { item: { itemId: 'job-bg', execution: { run: 'killed' } } },
    { item: { itemId: 'grok-child-agent', detail: { run: 'killed' } } },
  ]);
  expect(ev.of('turn.completed')).toHaveLength(1);
});
