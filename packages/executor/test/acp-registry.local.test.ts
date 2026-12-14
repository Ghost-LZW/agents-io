import { createHash } from 'node:crypto';
import { readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { execCid } from '@agents-io/protocol';
import { loadConfig } from '../src/config.js';
import { catalogRow, installTool, parseRegistry, registryPlatform, withRegistryRequest } from '../src/acp-tools.js';
import { FakeHost, bid, input, quietLog, setup, startExecutor, tmp } from './helpers.js';

const source = [
  "const fs=require('node:fs'), lines=require('node:readline').createInterface({input:process.stdin});",
  "const [flag, version, auth]=process.argv.slice(2);",
  "const send = obj => console.log(JSON.stringify({jsonrpc:'2.0',...obj}));",
  "let call; lines.on('line',line=>{",
  "if(auth==='terminal'){fs.writeFileSync(flag,'OK');process.exit(0)}",
  "const {id,method,params,result}=JSON.parse(line);",
  "if(method==='initialize')return send({id,result:{protocolVersion:1,agentInfo:{name:'opencode',version},agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}},authMethods:[{id:'web',name:'Web'},...(params.clientCapabilities?.auth?.terminal?[{id:'cli',name:'CLI',type:'terminal',args:['terminal']}]:[])]}});",
  "if(method==='authenticate'){call=id;return send({method:'elicitation/create',id:999,params:{mode:'url',message:'Visit',url:'https://example.invalid/sign-in',elicitationId:'example'}})}",
  "if(id===999){if(result.action==='accept')fs.writeFileSync(flag,'OK');return send({id:call,result:{}})}",
  "if(method==='session/new'&&!fs.existsSync(flag))return send({id,error:{code:-32000,message:'Authentication required'}});",
  "if(method==='session/new')return send({id,result:{sessionId:'s',configOptions:[{type:'select',name:'Where',id:'execution-environment',category:'mode',currentValue:'local',options:[{value:'local',name:'Local'},{value:'orb',name:'Orb'}]}],models:{currentModelId:'m',availableModels:[{modelId:'m',name:'Model'}]}}});",
  "if(method==='session/load'){ for(const [type,text] of [['user','previous question'],['agent','previous answer']])send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:type+'_message_chunk',content:{type:'text',text}}}});return send({id,result:{}}); }",
  "if(method==='session/list')return send({id,result:{sessions:[{sessionId:'saved',cwd:params.cwd,title:'Earlier work'}]}});",
  "if(method==='session/prompt'){fs.appendFileSync(flag,version);send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'tool_call',toolCallId:'same',name:'bash',title:'bash',rawInput:{command:'echo test'},status:'completed',content:[{type:'content',content:{type:'text',text:version+'中'.repeat(4300)}}]}}});return send({id,result:{stopReason:'end_turn'}})}",
  "send({id,result:{}}); });",
  "if(auth==='terminal')console.log('Enter code');",
].join('\n');

describe('ACP registry on an executor', () => {
  it('installs a literal command, signs in and updates inventory without changing the process serving an old session', async () => {
    const host = new FakeHost();
    host.features.push('inventory');
    const s = setup(await host.ready(), { harnesses: {} });
    const flag = join(s.work, 'sign-in'), script = join(s.work, 'mock app.cjs');
    writeFileSync(script, source);
    const logs: string[] = [];
    const executor = await startExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(logs) });
    const name = 'my-code';
    let q = 0;
    const ask = async (action: string, params: Record<string, unknown> = {}) => {
      const qid = 'q' + (++q);
      host.send({ t: 'q', qid, op: 'harness.manage', args: { action, params: { name, ...params } } });
      const frame = await host.waitFor(() => host.link.frames.find(f => f.t === 'qr' && f.qid === qid));
      expect(frame.ok, JSON.stringify(frame.error)).toBe(true);
      return frame.value;
    };
    async function complete(action: string, params: Record<string, unknown> = {}, reject = false) {
      let r = await ask(action, params);
      for (let i = 0; i < 200 && r.pending; i++) {
        await delay(15);
        if (r.interaction && !r.interaction.opened) {
          if (r.interaction.type === 'browser') expect(r.interaction).toMatchObject({ url: 'https://example.invalid/sign-in', message: 'Visit' });
          else if (!r.interaction.output.includes('Enter code')) { r = await ask('status', { operation: r.operation }); continue; }
          const reply = await ask('reply', { operation: r.operation, text: 'synthetic-reply' });
          if (r.interaction.type === 'browser') expect(reply.interaction).toMatchObject({ message: 'Visit', opened: true });
        }
        r = await ask('status', { operation: r.operation });
      }
      expect(r.pending).toBe(false);
      expect(r.interaction).toBeUndefined();
      if (reject) expect(r.error).toBeTruthy();
      else expect(r.error).toBeUndefined();
      return r;
    }
    const openThread = async (b: string) => {
      const opened = await host.cmd({ cid: execCid.open(b, 1, 1), n: 1, op: 'open', bid: b, gen: 1, he: 1, harness: name, run: { harness: name, model: 'm', profile: 'default' } });
      expect(opened.ok, JSON.stringify(opened.error)).toBe(true);
      for (const [gen, state] of [[1, 'unsupported'], [2, 'gone']] as const) {
        const qid = 'q' + (++q);
        host.send({ t: 'q', qid, op: 'session.activity', args: {
          bid: b, gen, esid: (opened.value as { esid: string }).esid, action: 'inspect', itemId: 'call',
        } });
        const reply = await host.waitFor(() => host.link.frames.find(f => f.t === 'qr' && f.qid === qid));
        expect(reply.value).toEqual({ state });
      }
      return async (turnId: string) => {
        const res = await host.cmd({ cid: execCid.startTurn(turnId), n: 2, op: 'startTurn', bid: b, gen: 1, he: 1,
          esid: (opened.value as { esid: string }).esid, turnId, inputs: [input('in_' + turnId, 'run')] });
        expect(res.ok).toBe(true);
        await host.waitFor(() => host.evs(b).find(f => f.e.body.t === 'turn.completed'));
      };
    };
    try {
      expect((await host.hello()).exec.features).toContain('harness.manage');
      host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
      const local = (v: string) => complete('local', { command: process.execPath, args: [script, flag, v], env: { TEST_KEY: 'synthetic-private-value' } });
      expect((await local('a')).info.state).toBe('login');
      const login = await complete('login', { methodId: 'web' });
      expect(login.info).toMatchObject({ state: 'ready', flavor: 'opencode', choices: [{ kind: 'execution', current: 'local' }, { kind: 'model', current: 'm' }] });
      const saved = () => JSON.parse(readFileSync(join(s.stateDir, 'acp/installed/my-code.json'), 'utf8'));
      await complete('execution', { value: 'orb' });
      expect(saved().executionEnvironment).toBe('orb');
      await complete('execution', { value: 'unavailable' }, true);
      expect(saved().executionEnvironment).toBe('orb');
      await complete('execution', { value: null });
      expect(saved().executionEnvironment).toBeUndefined();
      expect((await complete('sessions')).sessions).toMatchObject([{ id: 'saved' }]);
      const past = bid('p');
      const imported = await host.cmd({ cid: execCid.open(past, 1, 1), n: 1, op: 'open', bid: past, gen: 1, he: 1,
        harness: name, resume: 'saved', importHistory: true, instructions: 'Use the supplied context.', run: { harness: name, model: 'm', profile: 'default' } });
      expect(imported.ok, JSON.stringify(imported.error)).toBe(true);
      await host.waitFor(() => host.evs(past).find(f => f.e.body.t === 'turn.completed'));
      expect(host.evs(past).filter(f => f.e.body.t === 'text.snapshot').map(f => f.e.body)).toMatchObject([{ text: 'previous answer' }]);
      expect(readFileSync(flag, 'utf8')).toBe('OK');
      const one = await openThread(bid('a'));
      await local('b');
      await host.waitFor(() => host.link.frames.find(f => f.t === 'inventory' && f.inventory[0]?.version === 'opencode b'));
      const two = await openThread(bid('b'));
      const config = await loadConfig(s.configPath, process.env, { stateDir: s.stateDir });
      expect(config.instances.has(name)).toBe(true);
      const sessionPage = config.registry!.manage('h1', 'sessions', { name }, config);
      expect(config.registry!.manage('h2', 'installed', {}, config).running).toEqual([]);
      for (const action of ['status', 'reply', 'cancel', 'import']) {
        expect(() => config.registry!.manage('h2', action, { operation: sessionPage.operation, name, nativeId: 'saved' }, config)).toThrow();
      }
      while (config.registry!.manage('h1', 'status', { operation: sessionPage.operation }, config).pending) await delay(10);
      expect(config.registry!.manage('h1', 'import', { operation: sessionPage.operation, name, nativeId: 'saved' }, config)).toMatchObject({ name, nativeId: 'saved' });
      expect(statSync(join(s.stateDir, 'acp/installed/my-code.json')).mode & 0o777).toBe(0o600);
      rmSync(flag);
      if (process.platform !== 'win32') expect((await complete('login', { methodId: 'cli' })).info.state).toBe('ready');
      expect(JSON.stringify([logs, host.link.frames])).not.toContain('synthetic-private-value');
      expect(JSON.stringify(logs)).not.toContain('synthetic-reply');
      expect((await complete('remove')).installed).toHaveLength(0);
      await one('one');
      await two('two');
      expect(readFileSync(flag, 'utf8')).toBe('OKab');
      // Old and new adapters have identical native session and item IDs. Read by binding
      // after removal from the catalog. Only the selected instance serves its response.
      for (const [slot, found] of [['a', true], ['b', true], ['p', false]] as const) {
        const qid = 'q' + (++q);
        host.send({ t: 'q', qid, op: 'session.item.full', args: {
          bid: bid(slot), itemId: 'same', part: 'result', maxChars: 201,
        } });
        const answer = await host.waitFor(() => host.link.frames.find(f => f.t === 'qr' && f.qid === qid));
        expect(answer.value).toMatchObject(found ? { available: true, text: slot + '中'.repeat(200), next: 201, bytes: 12901 } : { available: false });
      }
      expect((await loadConfig(s.configPath, process.env, { stateDir: s.stateDir })).instances.has(name)).toBe(false);
    } finally {
      await executor.stop();
      await host.close();
      rmSync(s.base, { recursive: true, force: true });
    }
  }, 25_000);

  it('uses only the executor proxy for registry downloads and honors NO_PROXY without changing global fetch', async () => {
    const root = tmp();
    const globalFetch = globalThis.fetch;
    const tunnels: string[] = [];
    const server = createServer((_, res) => res.end('catalog'));
    server.on('connect', (req, socket) => {
      tunnels.push(req.url!);
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no local proxy');
      const url = 'http://127.0.0.1:' + address.port;
      const env = { ALL_PROXY: url, NO_PROXY: '127.0.0.1' };
      const spec = { archive: 'https://package.invalid/agent', cmd: './agent', args: ['acp'] };
      const [agent] = parseRegistry({ agents: [{ id: 'test', name: 'Test', version: '2', distribution: { binary: { [registryPlatform()]: spec } } }] });
      await expect(installTool(root, agent!, env)).rejects.toThrow();
      expect(tunnels).toEqual(['package.invalid:443']);
      expect(await withRegistryRequest(env, undefined, async f => (await f(url)).text())).toBe('catalog');
      expect(tunnels).toHaveLength(1);
      expect(globalThis.fetch).toBe(globalFetch);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('selects this platform, checks the archive before activation, and rejects escaping paths', async () => {
    const root = tmp();
    const body = '#!/bin/sh\nexit 0\n';
    const hash = createHash('sha256').update(body).digest('hex');
    const request = async () => new Response(body);
    const spec = { archive: 'https://example.invalid/agent', cmd: './tool', sha256: hash, args: ['acp'] };
    const [agent] = parseRegistry({ agents: [{ id: 'test', name: 'Test', version: '2', distribution: { binary: { [registryPlatform()]: spec } } }, { id: '../hidden', name: '', version: '2', distribution: {} }] });
    try {
      symlinkSync(root, join(root, 'other'));
      await expect(installTool(root, { ...agent!, id: 'other' }, {}, request)).rejects.toThrow('symlink');
      expect(catalogRow(agent!)).toMatchObject({ distribution: 'binary', checksum: true });
      const tool = await installTool(root, agent!, {}, request);
      expect(readFileSync(tool.command, 'utf8')).toBe(body);
      spec.sha256 = '0'.repeat(64);
      await expect(installTool(root, agent!, {}, request)).rejects.toThrow('SHA-256');
      spec.cmd = '../elsewhere';
      await expect(installTool(root, agent!, {}, request)).rejects.toThrow('Invalid path');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
