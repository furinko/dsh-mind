// 同一宿主夹具供注册工具、认证路由和群聊组件联测。只替换外部服务。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../../src/index.js';
import { createTempDir } from './temp-dir.js';

const project = { project_id: 'fixture', owner_seat_id: 'owner', goal: '隔离验证' };
const bootstrap = { ...project, action: 'project_bootstrap', post_id: 'planner', name: '负责人',
  identity: '负责计划。', rules: ['给出依据。'], skills: ['dsh-doc'] };
const summary = (name, source = 'bundled') => ({ name, provider: source, source, description: name,
  invocation: { modelInvocable: true, userInvocable: false } });

function host(t) {
  const dir = createTempDir('mind-readiness-');
  const prev = { ...process.env };
  Object.assign(process.env, { DSH_HOME: dir, MIND_INDEX_DB: join(dir, 'index.db'),
    MIND_POSTS_DIR: join(dir, 'posts'), MIND_EMBED_MODEL: '', MIND_EMBED_ENDPOINT: '' });
  const agent = { id: 'root', ctx: { scope: {} }, session: { id: 'root', header: { cwd: 'old' } } };
  const definition = { name: 'skill', host: 'independent' };
  const subagent = { name: 'subagent', host: 'independent', parameters: { properties: { provider: {}, model: {} } } };
  const exec = { agent, signal: new AbortController().signal, toolStep: { declares: t => t === definition || t === subagent } };
  const calls = [], events = {}, eventLists = {}, tools = {}, routes = {}, commands = {}, disposers = [];
  const subagentCalls = { starts: [], prompts: [] };
  const sections = {};
  const state = { complete: true, items: [summary('dsh-doc'), summary('runtime-one', 'runtime'),
    summary('local-one', 'user-dsh')], loads: [], snapshots: [] };
  agent.session.surface = { nodes: [0] };
  const entries = state.items.map(({name, description}) => ({name, description}));
  agent.session.eventAt = () => ({ type: 'user/message', data: { source: { kind: 'skill-catalog', form: 'catalog', entries } } });
  const skills = {
    async snapshot(view) {
      state.snapshots.push(view);
      return { complete: state.complete, skills: view?.scope === agent ? state.items : [] };
    },
    async get(name, view) {
      state.loads.push([name, view]);
      const item = state.items.find(x => x.name === name);
      if (view?.scope !== agent || !item) return undefined;
      return { ...item, content: 'fixture' };
    },
  };
  // 只模拟公开 SDK 分段接口。真实 pipeline 的独立离线验证不依赖真库、网络或模型。
  const dispatchConfig = { provider: 'spawn', toolName: 'subagent', modelSelection: true };
  const toolModule = { apply() {} };
  const fiber = { ctx: { scope: agent.ctx.scope }, effectiveConfig: dispatchConfig };
  fiber.entry = { options: { name: '@deepseek-ai/dsh-tool-subagent' }, fiber: { ...fiber } };
  const fibers = [fiber];
  class ToolExecutionPipeline {
    constructor(ctx, source) { this.source = source; }
    async prepare(input) {
      const exec = { ...input, definition: this.source.get(input.name, input.agent, input.toolStep),
        deferContext() {}, concludeTurn() {} };
      const policy = await services.preExecute?.(exec) ?? 'allow';
      if (policy === 'deny' || policy === 'ask' && await services.approval?.request(exec) !== 'allowed-once'
          || services.tools.checkGuards(exec) !== undefined) return { kind: 'post-result', result: { isError: true }, exec };
      return { kind: 'dispatch', exec };
    }
    async dispatch(exec) {
      const value = await exec.definition.execute(exec.arguments, exec);
      return { kind: 'post-result', result: { isError: false, value } };
    }
    async complete(exec, outcome) { return outcome.result; }
  }
  const services = {
    dispatchConfig,
    fibers,
    loader: {
      entries: () => [],
      import: async name => {
        if (name === '@deepseek-ai/dsh-tools/pipeline') return { ToolExecutionPipeline };
        if (name === '@deepseek-ai/dsh-scope') return { scopeOf: ctx => ctx.scope, scopeChainOf: s => [s] };
        if (name === '@deepseek-ai/dsh-tool-subagent') return toolModule;
        throw new Error('unknown SDK import');
      },
    },
    skills,
    agents: { get: id => id === agent.session.id ? agent : undefined, list: () => [agent] },
    subagents: {
      resolveMaxDepth: configured => configured ?? 3,
      getProvider: () => ({ name: 'spawn', continuable: true }),
      startActivation(spec) {
        subagentCalls.starts.push(spec);
        return { childId: spec.childId, result: new Promise(() => {}) };
      },
      async prompt(payload, signal) {
        subagentCalls.prompts.push({ payload, signal });
        return { messageId: `pm-${subagentCalls.prompts.length}` };
      },
      selectModel() {},
      interrupt() {},
    },
    systemPrompt: { section(section) { sections[section.name] = section.text; } },
    workingDirectory: { host: () => undefined, ensure: async () => dir, get: () => dir },
    tools: { setRoot() {}, get: name => name === 'subagent' ? subagent : definition, checkGuards() {}, async execute(batch) {
      calls.push(batch);
      return { results: [{ callId: batch.calls[0].id, result: { isError: false, value: { kind: 'activation', name: 'child' } } }] };
    } },
    webServer: { register(route) { routes[route.path] = route.handler; } },
    commands: { register(command) { commands[command.name] = command.handler; } },
  };
  function install() {
    apply({ get: n => services[n], registry: { get: mod => mod === toolModule ? { fibers } : undefined },
      tools: { register(tool) { tools[tool.name] = tool; } },
      on(n, handler, options) {
        const list = eventLists[n] ??= [];
        if (options?.prepend) list.unshift(handler); else list.push(handler);
        events[n] = (...args) => emitAll(n, ...args);
        return () => { const at = list.indexOf(handler); if (at >= 0) list.splice(at, 1); };
      }, effect(fn) { disposers.push(fn()); } });
  }
  const emitAll = (n, ...args) => {
    for (const fn of [...(eventLists[n] ?? [])]) {
      try { fn(...args); } catch (e) {
        if (n === 'agent/created') throw e;
        t.diagnostic('listener failure ' + e.message);
      }
    }
  };
  function unload() {
    for (const dispose of disposers.splice(0).reverse()) dispose?.();
    for (const list of Object.values(eventLists)) list.length = 0;
  }
  install();
  const db = new DatabaseSync(process.env.MIND_INDEX_DB);
  t.after(() => {
    db.close();
    unload();
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key];
    Object.assign(process.env, prev);
  });
  const org = (input, ctx = exec) => tools.org.execute(input, ctx);
  const intent = (input, ctx = exec) => tools.intent.execute(input, ctx);
  const discussion = input => tools.discussion.execute({ project_id: 'fixture', ...input }, exec);
  const command = async (input, name = 'mind-board') => JSON.parse((await commands[name]({ ...exec, rawInput: JSON.stringify(input) })).text);
  const action = async (input, skillSessionId = 'root') => {
    let value;
    await routes['/mind-board/action']({ method: 'POST', async *[Symbol.asyncIterator]() {
      yield JSON.stringify({ ...input, skillSessionId });
    } }, { writeHead(code) { assert.equal(code, 200); }, end(body) { value = JSON.parse(body); } },
    { principal: { kind: 'owner' } });
    return value;
  };
  const scan = () => org({ action: 'reindex' });
  const owner = async (ctx = exec) => (await org({ action: 'list' }, ctx)).seats.find(s => s.seatId === 'owner');
  const board = async () => {
    let value;
    await routes['/mind-board/snapshot']({ method: 'GET' }, { writeHead() {}, end(body) { value = JSON.parse(body); } });
    assert.ok(value.people, value.error);
    return value;
  };
  const catalog = (ctx = exec) => sections['mind:catalog'](ctx);
  return { db, dir, services, skills, state, calls, subagentCalls, org, owner, exec, intent, discussion, command, action, scan, board, events, emitAll, catalog, tools, sections,
    reload() { unload(); install(); } };
}

async function channel(t, seat = 'peer') {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  assert.ok((await x.org({ action: 'open', project_id: 'fixture', seat_id: 'peer', post_id: 'planner' })).ok);
  const board = (action, extra = {}) => x.action({ action: 'discussion_' + action, project_id: 'fixture', session_id: 'root', ...extra });
  const ref = await board('post', { body: '背景资料', silent: true });
  const post = await board('post', { body: '请修一下保存按钮', seat_ids: [seat], reply_to_seq: ref.entry.seq });
  assert.ok(post.ok, post.reason);
  const child = { agent: { session: { id: x.subagentCalls.starts.at(-1).childId, header: { origin: 'subagent' } } } };
  const propose = (extra = {}, ctx = child) => x.tools.discussion.execute({ action: 'propose', project_id: 'fixture',
    seat_id: 'peer', title: '修复保存按钮', write_scope: '仅 ui/save.js', criteria: '重复点击只保存一次', ...extra }, ctx);
  return { ...x, board, propose, child, post, count: () => x.db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n };
}

export { host, channel, project, bootstrap, summary };
