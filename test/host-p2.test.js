/**
 * P2a/P2b1/P2b2a 宿主适配器核心回归：
 * A. createHostAdapter 的 10 个公开成员（registerTools/registerPromptSections/registerSkills/
 *    registerCommands/effect/hasSkills/invokeSubagent/isSessionLive/listAgents/log）逐项独立单测：
 *    顺序与计数、缺失/抛错降级、单卡/单条命令失败不中断、现场软取不缓存、日志安全、
 *    batch 派活透传与归一化、会话活性/Agent 列表探测、Host 命令生命周期归属、effect 委托/拒绝。
 * B. 组合根静态不变式：index.js / skills.js / discussions.js 不再直接持有已收口的宿主调用点。
 * C. 隔离装配：可选服务降级、缺 effect 拒绝启动、卸载时的命令与在途回填清理。
 *
 * 全部使用内存对象或临时目录；不触碰真实数据根、真库与真实插件加载。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { openIndex } from '../src/db.js';
import { configureEmbedder, getEmbedder, resetEmbedRuntime } from '../src/embed.js';
import { write } from '../src/memory.js';
import { createHostAdapter } from '../src/host/index.js';
import { SKILLS, SKILL_SOURCE } from '../src/skills.js';
import { apply } from '../src/index.js';
import { createTempDir } from './helpers/temp-dir.js';

const NO_SKILLS = '宿主无 skills 服务';
const NO_PROMPT = '宿主无 systemPrompt 服务';
const NO_COMMANDS = '宿主无 commands 服务';
const NO_EFFECT = '宿主无 effect 生命周期';

test('host-p2 registerTools：按顺序逐个调用 ctx.tools.register，返回 {registered,names}；空数组不调用', () => {
  const calls = [];
  const ctx = {
    tools: {
      register(def) {
        calls.push({ self: this, def });
        return () => {};
      },
    },
  };
  const host = createHostAdapter(ctx);
  const alpha = { name: 'alpha' };
  const beta = { name: 'beta' };
  const gamma = { name: 'gamma' };

  assert.deepEqual(host.registerTools([alpha, beta, gamma]), {
    registered: 3,
    names: ['alpha', 'beta', 'gamma'],
  });
  assert.deepEqual(calls.map((call) => call.def), [alpha, beta, gamma], '注册顺序必须与传入顺序一致');
  assert.ok(calls.every((call) => call.self === ctx.tools), '必须保留 ctx.tools.register 的 this 调用上下文');

  const solo = { name: 'solo' };
  assert.deepEqual(host.registerTools([solo]), { registered: 1, names: ['solo'] });
  assert.equal(calls.length, 4);
  assert.equal(calls[3].def, solo);

  assert.deepEqual(host.registerTools([]), { registered: 0, names: [] });
  assert.equal(calls.length, 4, '空数组一次也不调用宿主 register');
});

test('host-p2 registerTools：缺 ctx.tools / register 时显式抛错（含空数组）', () => {
  const tool = { name: 'alpha' };
  for (const ctx of [undefined, null, {}, { tools: {} }, { tools: { register: null } }, { tools: { register: 'nope' } }]) {
    const host = createHostAdapter(ctx);
    assert.throws(() => host.registerTools([tool]), /宿主无 tools\.register 服务/);
    assert.throws(() => host.registerTools([]), /宿主无 tools\.register 服务/, '空数组也先校验宿主 tools 服务');
  }
});

test('host-p2 registerPromptSections：原样透传三段定义（含 interpolate:false）并返回 registered:3', () => {
  const captured = [];
  const gets = [];
  const services = {
    systemPrompt: {
      section(def) {
        captured.push(def);
        return () => {};
      },
    },
  };
  const host = createHostAdapter({
    get(name) {
      gets.push(name);
      return services[name];
    },
  });
  const defs = [
    { name: 'mind:workflow', order: 45, interpolate: false, text: () => 'workflow' },
    { name: 'mind:catalog', order: 50, interpolate: false, text: () => 'catalog' },
    { name: 'mind:extract', order: 60, interpolate: false, text: () => 'extract' },
  ];

  assert.deepEqual(host.registerPromptSections(defs), { registered: 3 });
  assert.deepEqual(gets, ['systemPrompt'], '每次注册现场软取一次 systemPrompt');
  assert.equal(captured.length, 3);
  captured.forEach((def, i) => {
    assert.equal(def, defs[i], '必须原样传入调用方定义（不复制、不改写）');
    assert.equal(def.interpolate, false);
  });
  assert.deepEqual(captured.map((def) => [def.name, def.order, typeof def.text]), [
    ['mind:workflow', 45, 'function'],
    ['mind:catalog', 50, 'function'],
    ['mind:extract', 60, 'function'],
  ]);
});

test('host-p2 registerPromptSections：无服务/无 section/ctx.get 抛错均不抛，降级为 registered:0 + reason', () => {
  const defs = [{ name: 'mind:workflow', order: 45, interpolate: false, text: () => 'workflow' }];
  const brokenCtxs = [
    undefined,
    null,
    {},
    { get: () => undefined },
    { get: () => null },
    { get: () => ({}) },
    { get: () => ({ section: null }) },
    { get: () => ({ section: 'not-a-function' }) },
    { get() { throw new Error('cannot get property "systemPrompt" without inject'); } },
  ];
  for (const ctx of brokenCtxs) {
    const host = createHostAdapter(ctx);
    let result;
    assert.doesNotThrow(() => { result = host.registerPromptSections(defs); });
    assert.deepEqual(result, { registered: 0, reason: NO_PROMPT });
  }

  // 现场软取：先前没有服务，后到的服务下一次就能接上（不缓存启动快照）。
  let available = false;
  const sectionCalls = [];
  const host = createHostAdapter({
    get(name) {
      assert.equal(name, 'systemPrompt');
      return available ? { section(def) { sectionCalls.push(def); return () => {}; } } : undefined;
    },
  });
  assert.deepEqual(host.registerPromptSections(defs), { registered: 0, reason: NO_PROMPT });
  available = true;
  assert.deepEqual(host.registerPromptSections(defs), { registered: 1 });
  assert.equal(sectionCalls.length, 1);
  assert.equal(sectionCalls[0], defs[0]);
});

test('host-p2 registerPromptSections：宿主 section 抛错时原样外传并停止注册后续段', () => {
  const attempted = [];
  const defs = [
    { name: 'first', order: 1, interpolate: false, text: () => '1' },
    { name: 'boom', order: 2, interpolate: false, text: () => '2' },
    { name: 'never', order: 3, interpolate: false, text: () => '3' },
  ];
  const host = createHostAdapter({
    get: () => ({
      section(def) {
        attempted.push(def.name);
        if (def.name === 'boom') throw new Error('section registration failed');
        return () => {};
      },
    }),
  });
  assert.throws(
    () => host.registerPromptSections(defs),
    /section registration failed/,
    '宿主 section 注册失败必须原样外传，不静默吞掉',
  );
  assert.deepEqual(attempted, ['first', 'boom'], '抛错后不得继续注册后续段');
});

test('host-p2 registerSkills：有服务时 5 张卡全部登记，字段齐全；source 仅接受非空字符串否则回退 runtime', () => {
  const registered = [];
  const gets = [];
  const services = {
    skills: {
      register(def) {
        registered.push(def);
        return () => {};
      },
    },
  };
  const host = createHostAdapter({
    get(name) {
      gets.push(name);
      return services[name];
    },
  });

  assert.equal(Object.keys(SKILLS).length, 5, '自产技能应保持 5 张');
  assert.deepEqual(host.registerSkills(SKILLS, SKILL_SOURCE), { registered: 5 });
  assert.deepEqual(gets, ['skills']);
  assert.equal(registered.length, 5);
  assert.deepEqual(registered.map((def) => def.name).sort(), [
    'mind-change-safety', 'mind-memory', 'mind-org', 'mind-verify', 'mind-workflow',
  ]);
  for (const def of registered) {
    assert.deepEqual(Object.keys(def).sort(), ['content', 'description', 'name', 'source', 'whenToUse']);
    const src = SKILLS[def.name];
    assert.equal(def.description, src.description);
    assert.equal(def.whenToUse, src.whenToUse);
    assert.equal(def.content, src.content);
    assert.equal(def.source, 'runtime', 'source 必须是宿主可校验的非空字符串');
  }
  const orgSkill = registered.find(def => def.name === 'mind-org');
  assert.match(orgSkill.description, /岗位经验/);
  assert.match(orgSkill.whenToUse, /独立复验/);
  assert.match(orgSkill.content, /no_new_lesson=true/);
  assert.equal(typeof SKILLS['mind-memory'].content, 'string');
  assert.equal('source' in SKILLS['mind-memory'], false, '不允许把 source 写回 SKILLS 数据');

  // 第二参数省略时默认 source 也是 'runtime'。
  registered.length = 0;
  assert.deepEqual(host.registerSkills(SKILLS), { registered: 5 });
  assert.ok(registered.every((def) => def.source === 'runtime'));

  // 显式传空串/null/空白/非字符串都不能原样下发：一律回退 'runtime'。
  for (const badSource of ['', null, undefined, '   ', 0, false, {}]) {
    registered.length = 0;
    assert.deepEqual(host.registerSkills(SKILLS, badSource), { registered: 5 });
    assert.equal(registered.length, 5);
    assert.ok(
      registered.every((def) => def.source === 'runtime'),
      `非法 source ${String(badSource)} 必须回退 runtime`,
    );
  }

  // 合法非空字符串 source 原样保留。
  registered.length = 0;
  assert.deepEqual(
    host.registerSkills({ custom: { description: 'd', whenToUse: 'w', content: 'c' } }, 'custom-source'),
    { registered: 1 },
  );
  assert.equal(registered[0].source, 'custom-source');

  // 带 name 的定义数组同样可用（名字取自 def.name，而不是数组下标）。
  registered.length = 0;
  const arrayDefs = [
    { name: 'array-a', description: 'da', whenToUse: 'wa', content: 'ca' },
    { name: 'array-b', description: 'db', whenToUse: 'wb', content: 'cb' },
  ];
  assert.deepEqual(host.registerSkills(arrayDefs, SKILL_SOURCE), { registered: 2 });
  assert.deepEqual(registered.map((def) => def.name), ['array-a', 'array-b']);
  assert.ok(registered.every((def) => def.source === 'runtime'));
});

test('host-p2 registerSkills：单张失败只 warn 不中断其余；无服务/无 register/ctx.get 抛错降级不抛', () => {
  const attempted = [];
  const succeeded = [];
  const logs = [];
  const host = createHostAdapter({
    get(name) {
      assert.equal(name, 'skills');
      return {
        register(def) {
          attempted.push(def.name);
          if (def.name === 'bad') throw new Error('bad skill body');
          succeeded.push(def.name);
          return () => {};
        },
      };
    },
    logger: {
      info: (msg) => logs.push({ level: 'info', msg }),
      warn: (msg) => logs.push({ level: 'warn', msg }),
    },
  });
  const defs = {
    ok1: { description: 'd1', whenToUse: 'w1', content: 'c1' },
    bad: { description: 'd2', whenToUse: 'w2', content: 'c2' },
    ok2: { description: 'd3', whenToUse: 'w3', content: 'c3' },
  };

  assert.deepEqual(host.registerSkills(defs), { registered: 2 });
  assert.deepEqual(attempted, ['ok1', 'bad', 'ok2'], '失败一张后必须继续后续卡片');
  assert.deepEqual(succeeded, ['ok1', 'ok2']);
  assert.deepEqual(logs, [{ level: 'warn', msg: '[mind] 技能注册失败 bad：bad skill body' }]);

  // 某张失败时 logger.warn 自己也抛：仍不能让注册中断或把异常带出调用方。
  const loggerThrows = createHostAdapter({
    get: () => ({ register(def) { if (def.name === 'bad') throw new Error('bad skill body'); } }),
    logger: { warn() { throw new Error('logger down'); } },
  });
  assert.deepEqual(
    loggerThrows.registerSkills({ bad: defs.bad, ok2: defs.ok2 }),
    { registered: 1 },
  );

  const brokenCtxs = [
    undefined,
    null,
    {},
    { get: () => undefined },
    { get: () => null },
    { get: () => ({}) },
    { get: () => ({ register: null }) },
    { get: () => ({ register: 'not-a-function' }) },
    { get() { throw new Error('no skills service yet'); } },
  ];
  for (const ctx of brokenCtxs) {
    const h = createHostAdapter(ctx);
    let result;
    assert.doesNotThrow(() => { result = h.registerSkills(defs); });
    assert.deepEqual(result, { registered: 0, reason: NO_SKILLS });
  }
  assert.equal(attempted.length, 3, '无服务时不得触碰宿主 register');
});

test('host-p2 hasSkills：每次现场软取不缓存；晚到/消失即时反映；ctx.get 抛错返回 false', () => {
  const services = {};
  const gets = [];
  const host = createHostAdapter({
    get(name) {
      gets.push(name);
      return services[name];
    },
  });

  assert.equal(host.hasSkills(), false);
  assert.deepEqual(gets, ['skills']);
  services.skills = { register() {} };
  assert.equal(host.hasSkills(), true);
  assert.deepEqual(gets, ['skills', 'skills'], '每次调用都必须重新走 ctx.get');
  services.skills = { list() {} };
  assert.equal(host.hasSkills(), true, '只要有 skills 服务对象即为真（不要求 register）');
  delete services.skills;
  assert.equal(host.hasSkills(), false, '服务消失后必须立即变回 false');
  assert.equal(gets.length, 4);
  assert.ok(gets.every((name) => name === 'skills'));

  const throwing = createHostAdapter({ get() { throw new Error('without inject'); } });
  assert.equal(throwing.hasSkills(), false);
  assert.equal(createHostAdapter({}).hasSkills(), false);
  assert.equal(createHostAdapter(undefined).hasSkills(), false);
});

const okBatchReceipt = (input) => ({
  results: input.calls.map((call) => ({
    callId: call.id,
    result: { isError: false, value: { kind: 'activation', name: 'activation-fixture' } },
  })),
});

test('host-p2 invokeSubagent：通过 tools 服务发 batch 调用，agent/signal/callId/arguments 正确并返回成功', async () => {
  const seen = [];
  const tools = {
    async execute(input) {
      seen.push({ self: this, input });
      return okBatchReceipt(input);
    },
  };
  const gets = [];
  const host = createHostAdapter({
    get(name) { gets.push(name); return name === 'tools' ? tools : undefined; },
  });
  const agent = { session: { id: 'parent-session' } };
  const signal = new AbortController().signal;
  const payload = { description: 'reader · 只读回复', prompt: '只依据原文回复' };

  const out = await host.invokeSubagent(payload, { agent, signal, callId: 'call-fixed-1' });
  assert.deepEqual(out, { ok: true, value: { kind: 'activation', name: 'activation-fixture' } });
  assert.deepEqual(gets, ['tools'], '每次调用现场软取一次 tools');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].self, tools, '必须保留 tools 作为 execute 的 this');
  const input = seen[0].input;
  assert.deepEqual(Object.keys(input).sort(), ['agent', 'calls', 'signal'], '只发当前 ToolBatchInput 形状');
  assert.equal(input.agent, agent, 'agent 原样透传');
  assert.equal(input.signal, signal, 'signal 原样透传');
  assert.equal(input.calls.length, 1);
  const call = input.calls[0];
  assert.deepEqual(Object.keys(call).sort(), ['arguments', 'id', 'name']);
  assert.equal(call.id, 'call-fixed-1', 'callId 原样生效');
  assert.equal(call.name, 'subagent');
  assert.equal(typeof call.arguments, 'string');
  assert.deepEqual(JSON.parse(call.arguments), {
    description: payload.description,
    prompt: payload.prompt,
  });

  // 未给 callId 时生成可识别的默认 id；每次调用生成新的批次。
  await host.invokeSubagent(payload, {});
  assert.equal(seen.length, 2);
  assert.match(seen[1].input.calls[0].id, /^mind-delegate-/);
  assert.deepEqual(gets, ['tools', 'tools']);
});

test('host-p2 invokeSubagent：缺 tools/ctx.get 抛错/execute 抛错/畸形回执均归一为 {ok:false,error} 不 reject；不缓存 tools', async () => {
  const payload = { description: 'd', prompt: 'p' };
  const missingToolsCtxs = [
    undefined,
    null,
    {},
    { get: () => undefined },
    { get: () => null },
    { get: () => ({}) },
    { get: () => ({ execute: null }) },
    { get: () => ({ execute: 'not-a-function' }) },
    { get() { throw new Error('cannot get property "tools" without inject'); } },
  ];
  for (const ctx of missingToolsCtxs) {
    const host = createHostAdapter(ctx);
    let out;
    await assert.doesNotReject(async () => { out = await host.invokeSubagent(payload, {}); });
    assert.equal(out.ok, false);
    assert.match(out.error, /宿主未提供 tools\.execute/);
  }

  const throwingTools = [
    { execute() { throw new Error('execute exploded'); } },
    { async execute() { throw new Error('execute exploded'); } },
  ];
  for (const tools of throwingTools) {
    const host = createHostAdapter({ get: () => tools });
    let out;
    await assert.doesNotReject(async () => { out = await host.invokeSubagent(payload, {}); });
    assert.equal(out.ok, false);
    assert.match(out.error, /^派发失败：execute exploded/);
  }

  // tools/回执是抛错 getter 或 Proxy 时，delegate.js 可能 reject；适配器层必须归一为可读失败，不 reject。
  const hostileTools = new Proxy({}, {
    get() { throw new Error('tools proxy execute trap'); },
  });
  const proxyHost = createHostAdapter({ get: () => hostileTools });
  let proxyOut;
  await assert.doesNotReject(async () => { proxyOut = await proxyHost.invokeSubagent(payload, {}); });
  assert.equal(proxyOut.ok, false);
  assert.match(proxyOut.error, /^派发失败：tools proxy execute trap/);

  const receiptGetterThrows = {
    async execute() {
      return {
        get results() { throw new Error('receipt results getter down'); },
      };
    },
  };
  const receiptHost = createHostAdapter({ get: () => receiptGetterThrows });
  let receiptOut;
  await assert.doesNotReject(async () => { receiptOut = await receiptHost.invokeSubagent(payload, {}); });
  assert.equal(receiptOut.ok, false);
  assert.match(receiptOut.error, /^派发失败：receipt results getter down/);

  const malformed = [
    async () => ({}),
    async () => null,
    async () => ({ results: [] }),
    async () => ({ results: [{ callId: 'wrong-call-id', result: { isError: false, value: {} } }] }),
    async (input) => ({ results: [{ callId: input.calls[0].id, result: { isError: true, error: { message: 'denied' } } }] }),
    async (input) => ({ results: [{ callId: input.calls[0].id, result: { isError: 'no', value: {} } }] }),
  ];
  for (const execute of malformed) {
    const host = createHostAdapter({ get: () => ({ execute }) });
    let out;
    await assert.doesNotReject(async () => { out = await host.invokeSubagent(payload, {}); });
    assert.equal(out.ok, false);
    assert.match(out.error, /^宿主 subagent 工具未返回可靠成功：/);
  }
  const denied = createHostAdapter({
    get: () => ({
      execute: async (input) => ({
        results: [{ callId: input.calls[0].id, result: { isError: true, error: { message: 'denied' } } }],
      }),
    }),
  });
  assert.match((await denied.invokeSubagent(payload, {})).error, /denied/);

  // 不缓存 tools：服务晚到、替换、消失都在下一次调用立即生效。
  const services = {};
  const gets = [];
  const host = createHostAdapter({ get(name) { gets.push(name); return services[name]; } });
  assert.equal((await host.invokeSubagent(payload, {})).ok, false);
  const firstCalls = [];
  services.tools = {
    async execute(input) { firstCalls.push(input); return okBatchReceipt(input); },
  };
  assert.equal((await host.invokeSubagent(payload, {})).ok, true);
  assert.equal(firstCalls.length, 1);
  const secondCalls = [];
  services.tools = {
    async execute(input) { secondCalls.push(input); return okBatchReceipt(input); },
  };
  assert.equal((await host.invokeSubagent(payload, {})).ok, true);
  assert.equal(firstCalls.length, 1, '被替换的旧 tools 不再被调用');
  assert.equal(secondCalls.length, 1, '新 tools 立即生效');
  delete services.tools;
  assert.equal((await host.invokeSubagent(payload, {})).ok, false, '服务消失后回缺 tools 失败');
  assert.deepEqual(gets, ['tools', 'tools', 'tools', 'tools']);
});

test('host-p2 isSessionLive：缺服务/无 get/任一抛错均 undefined；存在 true/不存在 false；动态即时反映且保留 this', () => {
  const broken = [
    undefined,
    null,
    {},
    { get: () => undefined },
    { get: () => null },
    { get: () => ({}) },
    { get: () => ({ get: null }) },
    { get: () => ({ get: 'not-a-function' }) },
    { get() { throw new Error('cannot get property "agents" without inject'); } },
    { get: () => ({ get() { throw new Error('agents service down'); } }) },
    { get: () => ({ get get() { throw new Error('agents.get getter down'); } }) },
    { get: () => new Proxy({}, { get() { throw new Error('agents proxy get trap'); } }) },
  ];
  for (const ctx of broken) {
    const host = createHostAdapter(ctx);
    assert.doesNotThrow(() => assert.equal(host.isSessionLive('s-live'), undefined));
  }

  const live = new Set(['s-live']);
  const calls = [];
  const agents = {
    get(id) {
      calls.push({ self: this, id });
      return live.has(id) ? { id } : undefined;
    },
  };
  const services = { agents };
  const gets = [];
  const host = createHostAdapter({ get(name) { gets.push(name); return services[name]; } });

  assert.equal(host.isSessionLive('s-live'), true);
  assert.equal(host.isSessionLive('s-gone'), false);
  assert.deepEqual(calls.map((call) => call.id), ['s-live', 's-gone']);
  assert.ok(calls.every((call) => call.self === agents), '必须保留 agents 作为 get 的 this');
  assert.deepEqual(gets, ['agents', 'agents'], '每次调用现场软取 agents');

  // 动态变化即时反映：会话集、agents 服务替换、服务消失都不缓存。
  live.delete('s-live');
  live.add('s-new');
  assert.equal(host.isSessionLive('s-live'), false);
  assert.equal(host.isSessionLive('s-new'), true);
  services.agents = { get: (id) => (id === 's-new' ? { id } : undefined) };
  assert.equal(host.isSessionLive('s-live'), false);
  assert.equal(host.isSessionLive('s-new'), true);
  delete services.agents;
  assert.equal(host.isSessionLive('s-new'), undefined);
  assert.equal(gets.length, 7);
  assert.ok(gets.every((name) => name === 'agents'));
});

test('host-p2 childBusy：运行中或 inbox 非空为 true，空闲且无待处理或无活 Agent 为 false，异常/缺服务 undefined', () => {
  for (const bad of [undefined, null, {}, { get() { throw new Error('boom'); } }]) {
    const host = createHostAdapter({ get: () => bad });
    assert.equal(host.childBusy('s-1'), undefined);
  }
  assert.equal(createHostAdapter({ get: () => ({ get: () => ({}) }) }).childBusy(''), undefined);

  const map = new Map([
    ['running', { status: 'running', inbox: { nextTurn: [], nextStep: [] } }],
    ['queued', { status: 'idle', inbox: { nextTurn: [{ id: 'm1' }], nextStep: [] } }],
    ['step-queued', { status: 'idle', inbox: { nextTurn: [], nextStep: [{ id: 'm2' }] } }],
    ['idle', { status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
  ]);
  let selfOk = true;
  const agents = {
    get(id) { if (this !== agents) selfOk = false; return map.get(id); },
  };
  const services = { agents };
  const host = createHostAdapter({ get: (n) => services[n] });
  assert.equal(host.childBusy('running'), true);
  assert.equal(host.childBusy('queued'), true);
  assert.equal(host.childBusy('step-queued'), true);
  assert.equal(host.childBusy('idle'), false);
  assert.equal(host.childBusy('gone'), false);
  assert.equal(selfOk, true, 'agents.get 调用保留 agents 作为 this');
  services.agents = undefined;
  assert.equal(host.childBusy('idle'), undefined, '服务消失即时反映，不缓存');
});

test('host-p2 listAgents：缺服务/非函数/list 抛错返回 []；正常原样返回同一数组并保留 this；动态不缓存', () => {
  const broken = [
    undefined,
    null,
    {},
    { get: () => undefined },
    { get: () => null },
    { get: () => ({}) },
    { get: () => ({ list: null }) },
    { get: () => ({ list: 'not-a-function' }) },
    { get() { throw new Error('cannot get property "agents" without inject'); } },
    { get: () => ({ list() { throw new Error('agents service down'); } }) },
    { get: () => ({ get list() { throw new Error('agents.list getter down'); } }) },
    { get: () => new Proxy({}, { get() { throw new Error('agents proxy get trap'); } }) },
  ];
  for (const ctx of broken) {
    const host = createHostAdapter(ctx);
    assert.doesNotThrow(() => assert.deepEqual(host.listAgents(), []));
  }

  const a1 = { id: 'a1' };
  const listRef = [a1];
  const calls = [];
  const agents = {
    list() {
      calls.push(this);
      return listRef;
    },
  };
  const services = { agents };
  const gets = [];
  const host = createHostAdapter({ get(name) { gets.push(name); return services[name]; } });

  const returned = host.listAgents();
  assert.equal(returned, listRef, '原样返回同一数组引用（不复制、不修改）');
  assert.deepEqual(returned, [a1]);
  assert.equal(listRef.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], agents, '必须保留 agents 作为 list 的 this');

  // list 返回 null/undefined 归一为 []；替换服务/数组、服务消失都即时反映。
  services.agents = { list: () => null };
  assert.deepEqual(host.listAgents(), []);
  services.agents = { list: () => undefined };
  assert.deepEqual(host.listAgents(), []);
  services.agents = { list: () => 'not-an-array' };
  assert.deepEqual(host.listAgents(), [], 'truthy 非数组不得原样返回（否则 for-of 会抛）');
  services.agents = { list: () => ({ length: 1, 0: a1 }) };
  assert.deepEqual(host.listAgents(), [], '类数组/普通对象同样归一为 []');
  const next = [a1, { id: 'a2' }];
  services.agents = { list() { calls.push(this); return next; } };
  assert.equal(host.listAgents(), next);
  assert.equal(next.length, 2);
  const empty = [];
  services.agents = { list: () => empty };
  assert.equal(host.listAgents(), empty);
  delete services.agents;
  assert.deepEqual(host.listAgents(), []);
  assert.equal(gets.length, 8);
  assert.ok(gets.every((name) => name === 'agents'), '每次调用现场软取 agents');
});

test('host-p2 registerCommands：有 commands 时按顺序经 ctx.effect 注册两条，原样传 definition 并保留 label/this', () => {
  const registered = [];
  const effectCalls = [];
  const gets = [];
  const disposers = new Map();
  const registry = {
    register(def) {
      const active = effectCalls[effectCalls.length - 1];
      registered.push({ self: this, def, activeLabel: active?.label ?? null });
      const dispose = () => { disposers.delete(def.name); };
      disposers.set(def.name, dispose);
      return dispose;
    },
  };
  const services = { commands: registry };
  const ctx = {
    get(name) { gets.push(name); return services[name]; },
    effect(fn, label) {
      const record = { self: this, fn, label, result: undefined };
      effectCalls.push(record);
      record.result = fn();
      return { effectToken: label };
    },
  };
  const host = createHostAdapter(ctx);
  const discussion = {
    name: 'mind-discussion',
    description: 'Project 讨论区操作（JSON：list / post / reply）',
    input: { hint: '{"action":"list"}' },
    handler() {},
  };
  const board = {
    name: 'mind-board',
    description: '心智看板写操作（JSON：close / reopen）',
    input: { hint: '{"action":"close"}' },
    handler() {},
  };

  assert.deepEqual(host.registerCommands([
    { label: 'mind-discussion-command', definition: discussion },
    { label: 'mind-board-command', definition: board },
  ]), { registered: 2 });
  assert.deepEqual(gets, ['commands'], '每次调用现场软取一次 commands');
  assert.deepEqual(registered.map((call) => call.def), [discussion, board], 'definition 原样透传且顺序保持');
  assert.ok(registered.every((call) => call.self === registry), '保留 commands registry 作为 register 的 this');
  assert.deepEqual(effectCalls.map((call) => call.label), [
    'mind-discussion-command', 'mind-board-command',
  ], '每条命令各走一次 ctx.effect 并保留 label');
  assert.ok(effectCalls.every((call) => call.self === ctx), '保留 ctx 作为 effect 的 this');
  assert.deepEqual(registered.map((call) => call.activeLabel), [
    'mind-discussion-command', 'mind-board-command',
  ], 'registry.register 必须发生在对应 ctx.effect 内');
  assert.ok(effectCalls.every((call) => typeof call.fn === 'function'));
  assert.equal(effectCalls[0].result, disposers.get('mind-discussion'), 'registry 的 disposer 原样交给 ctx.effect');
  assert.equal(effectCalls[1].result, disposers.get('mind-board'));

  // 空列表不触碰任何服务注册/effect，也不报失败。
  effectCalls.length = 0;
  registered.length = 0;
  assert.deepEqual(host.registerCommands([]), { registered: 0 });
  assert.equal(effectCalls.length, 0);
  assert.equal(registered.length, 0);
});

test('host-p2 registerCommands：服务晚到/替换/消失即时生效（不缓存），新服务接管 this', () => {
  const services = {};
  const gets = [];
  const effectLabels = [];
  const firstCalls = [];
  const secondCalls = [];
  const host = createHostAdapter({
    get(name) { gets.push(name); return services[name]; },
    effect(fn, label) { effectLabels.push(label); return fn(); },
  });
  const entries = [
    { label: 'mind-discussion-command', definition: { name: 'mind-discussion' } },
    { label: 'mind-board-command', definition: { name: 'mind-board' } },
  ];

  assert.deepEqual(host.registerCommands(entries), { registered: 0, reason: NO_COMMANDS });
  assert.equal(effectLabels.length, 0, '无服务时不调用 ctx.effect');
  const first = {
    register(def) { firstCalls.push({ self: this, def }); return () => {}; },
  };
  services.commands = first;
  assert.deepEqual(host.registerCommands(entries), { registered: 2 });
  assert.deepEqual(firstCalls.map((call) => call.def.name), ['mind-discussion', 'mind-board']);
  assert.ok(firstCalls.every((call) => call.self === first));
  const second = {
    register(def) { secondCalls.push({ self: this, def }); return () => {}; },
  };
  services.commands = second;
  assert.deepEqual(host.registerCommands([entries[0]]), { registered: 1 });
  assert.equal(firstCalls.length, 2, '被替换的旧 commands 服务不再被调用');
  assert.equal(secondCalls.length, 1, '替换后的新服务立即生效');
  assert.equal(secondCalls[0].self, second);
  assert.equal(secondCalls[0].def, entries[0].definition);
  delete services.commands;
  assert.deepEqual(host.registerCommands(entries), { registered: 0, reason: NO_COMMANDS }, '服务消失立即降级');
  assert.deepEqual(gets, ['commands', 'commands', 'commands', 'commands']);
  assert.deepEqual(effectLabels, [
    'mind-discussion-command', 'mind-board-command', 'mind-discussion-command',
  ]);
});

test('host-p2 registerCommands：无服务/无 register/非函数/ctx.get 抛错均不抛，返回 registered:0 + reason', () => {
  const entries = [{ label: 'mind-discussion-command', definition: { name: 'mind-discussion' } }];
  const brokenCtxs = [
    undefined,
    null,
    {},
    { get: () => undefined },
    { get: () => null },
    { get: () => ({}) },
    { get: () => ({ register: null }) },
    { get: () => ({ register: 'not-a-function' }) },
    { get() { throw new Error('cannot get property "commands" without inject'); } },
  ];
  for (const ctx of brokenCtxs) {
    const host = createHostAdapter(ctx);
    let result;
    assert.doesNotThrow(() => { result = host.registerCommands(entries); });
    assert.deepEqual(result, { registered: 0, reason: NO_COMMANDS });
  }
});

test('host-p2 registerCommands：单条注册抛错只 warn 并继续，失败不计成功；logger 抛错不中断', () => {
  const attempted = [];
  const succeeded = [];
  const logs = [];
  const registry = {
    register(def) {
      attempted.push(def.name);
      if (def.name === 'bad') throw new Error('bad command body');
      if (def.name === 'bad2') throw 'string failure';
      succeeded.push(def.name);
      return () => {};
    },
  };
  const host = createHostAdapter({
    get: () => registry,
    effect(fn, label) { assert.ok(label); return fn(); },
    logger: {
      info(msg) { logs.push({ level: 'info', msg }); },
      warn(msg) { logs.push({ level: 'warn', msg }); },
    },
  });
  const entries = [
    { label: 'cmd-ok1', definition: { name: 'ok1' } },
    { label: 'cmd-bad', definition: { name: 'bad' } },
    { label: 'cmd-ok2', definition: { name: 'ok2' } },
  ];

  assert.deepEqual(host.registerCommands(entries), { registered: 2, failed: ['cmd-bad'] });
  assert.deepEqual(attempted, ['ok1', 'bad', 'ok2'], '单条抛错后必须继续后续命令');
  assert.deepEqual(succeeded, ['ok1', 'ok2'], '失败命令不得计入成功');
  assert.deepEqual(logs, [{ level: 'warn', msg: '[mind] 命令注册失败 cmd-bad：bad command body' }]);

  // 全部失败时 registered 必须是 0，failed 保留所有 label 与顺序。
  logs.length = 0;
  assert.deepEqual(host.registerCommands([
    { label: 'cmd-bad', definition: { name: 'bad' } },
    { label: 'cmd-bad2', definition: { name: 'bad2' } },
  ]), { registered: 0, failed: ['cmd-bad', 'cmd-bad2'] });
  assert.deepEqual(logs.map((entry) => entry.msg), [
    '[mind] 命令注册失败 cmd-bad：bad command body',
    '[mind] 命令注册失败 cmd-bad2：string failure',
  ]);

  // warn 自己抛错也不能中断后续命令或把失败报成成功。
  const loggerThrows = createHostAdapter({
    get: () => ({
      register(def) {
        if (def.name === 'bad') throw new Error('boom');
        return () => {};
      },
    }),
    effect(fn) { return fn(); },
    logger: { warn() { throw new Error('logger down'); } },
  });
  assert.deepEqual(loggerThrows.registerCommands([
    { label: 'cmd-bad', definition: { name: 'bad' } },
    { label: 'cmd-ok', definition: { name: 'ok' } },
  ]), { registered: 1, failed: ['cmd-bad'] });
});

test('host-p2 registerCommands：缺 ctx.effect 不无主注册并逐条记 failed；ctx.effect 自身抛错只失败该条', () => {
  const direct = [];
  const logs = [];
  const hostNoEffect = createHostAdapter({
    get: () => ({ register(def) { direct.push(def.name); return () => {}; } }),
    logger: { warn(msg) { logs.push(msg); } },
  });
  const entries = [
    { label: 'mind-discussion-command', definition: { name: 'mind-discussion' } },
    { label: 'mind-board-command', definition: { name: 'mind-board' } },
  ];
  assert.deepEqual(hostNoEffect.registerCommands(entries), {
    registered: 0,
    failed: ['mind-discussion-command', 'mind-board-command'],
  });
  assert.deepEqual(direct, [], '缺生命周期时不得直接调用 registry.register 留下无主命令');
  assert.deepEqual(logs, [
    `[mind] 命令注册失败 mind-discussion-command：${NO_EFFECT}`,
    `[mind] 命令注册失败 mind-board-command：${NO_EFFECT}`,
  ]);
  assert.deepEqual(hostNoEffect.registerCommands([]), { registered: 0 }, '空列表缺 effect 不算失败');

  // ctx.effect 在调用 fn 之前抛错：该条失败且不触碰 registry.register，后续条继续。
  const attempted = [];
  const logs2 = [];
  const hostEffectThrows = createHostAdapter({
    get: () => ({ register(def) { attempted.push(def.name); return () => {}; } }),
    effect(fn, label) {
      if (label === 'cmd-a') throw new Error('effect install down');
      return fn();
    },
    logger: { warn(msg) { logs2.push(msg); } },
  });
  assert.deepEqual(hostEffectThrows.registerCommands([
    { label: 'cmd-a', definition: { name: 'a' } },
    { label: 'cmd-b', definition: { name: 'b' } },
  ]), { registered: 1, failed: ['cmd-a'] });
  assert.deepEqual(attempted, ['b']);
  assert.deepEqual(logs2, ['[mind] 命令注册失败 cmd-a：effect install down']);

  // 缺 label 时失败名回退 definition.name。
  const fallbackLogs = [];
  const hostFallbackLabel = createHostAdapter({
    get: () => ({ register() { throw new Error('nope'); } }),
    effect(fn) { return fn(); },
    logger: { warn(msg) { fallbackLogs.push(msg); } },
  });
  assert.deepEqual(hostFallbackLabel.registerCommands([
    { definition: { name: 'name-only-command' } },
  ]), { registered: 0, failed: ['name-only-command'] });
  assert.deepEqual(fallbackLogs, ['[mind] 命令注册失败 name-only-command：nope']);
});

test('host-p2 effect：有 ctx.effect 时原样委托 fn/label/返回值/this，不吞 fn/effect/cleanup 异常', () => {
  const calls = [];
  const token = { token: true };
  const ctx = {
    effect(fn, label) {
      calls.push({ self: this, fn, label, argc: arguments.length });
      return token;
    },
  };
  const host = createHostAdapter(ctx);
  let called = 0;
  const fn = () => { called += 1; return () => { called += 10; }; };
  assert.equal(host.effect(fn, 'stop-resource'), token, '原样返回 ctx.effect 的返回值');
  assert.equal(called, 0, '有 ctx.effect 时 host.effect 不自行执行 fn');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].self, ctx, '调用 ctx.effect 时必须保留 ctx 作为 this');
  assert.equal(calls[0].fn, fn);
  assert.equal(calls[0].label, 'stop-resource');
  assert.equal(calls[0].argc, 2);
  assert.equal(host.effect(fn), token);
  assert.equal(calls[1].label, undefined);
  assert.equal(calls[1].argc, 2, '无 label 时仍原样委托 ctx.effect(fn, undefined)');
  assert.equal(calls[1].fn, fn);
  assert.equal(called, 0);

  const logs = [];
  const propagating = createHostAdapter({
    effect(innerFn) { return innerFn(); },
    logger: { warn(msg) { logs.push(msg); } },
  });
  const fnError = new Error('fn exploded');
  assert.throws(
    () => propagating.effect(() => { throw fnError; }, 'boom'),
    (error) => error === fnError,
    '有 ctx.effect 时 fn 抛错必须原样外传，不吞成 undefined',
  );
  assert.deepEqual(logs, [], '正常委托路径不额外记 warn');
  const cleanupError = new Error('cleanup exploded');
  let dispose;
  assert.doesNotThrow(() => {
    dispose = propagating.effect(() => () => { throw cleanupError; }, 'cleanup');
  });
  assert.equal(typeof dispose, 'function', 'ctx.effect 的返回值原样返回（此处是 disposer）');
  assert.throws(
    () => dispose(),
    (error) => error === cleanupError,
    'disposer 清理异常在 owner 调用时原样外传，host.effect 不拦截',
  );
  const effectError = new Error('effect exploded');
  const effectThrows = createHostAdapter({ effect() { throw effectError; } });
  assert.throws(
    () => effectThrows.effect(() => () => {}, 'boom'),
    (error) => error === effectError,
    'ctx.effect 自身抛错同样原样外传',
  );
});

test('host-p2 effect：缺生命周期仍能构造适配器，但 effect 必须拒绝且不执行工厂', () => {
  for (const ctx of [undefined, null, {}, { effect: null }, { effect: 'not-a-function' }]) {
    const host = createHostAdapter(ctx);
    let ran = 0;
    assert.throws(() => host.effect(() => { ran++; return () => {}; }, 'resource'), /effect/);
    assert.equal(ran, 0, '不创建无人接管的资源');
  }
});

test('host-p2 log：缺 logger 不抛；有 logger 原样转发并保留 this；logger 抛错被吞且不影响后续', () => {
  for (const ctx of [{}, { logger: null }, { logger: {} }, { logger: { info: null, warn: undefined } }]) {
    const host = createHostAdapter(ctx);
    assert.doesNotThrow(() => host.log.info('hello'));
    assert.doesNotThrow(() => host.log.warn('warning'));
  }

  const records = [];
  const logger = {
    info(msg) { records.push({ level: 'info', msg, self: this }); },
    warn(msg) { records.push({ level: 'warn', msg, self: this }); },
  };
  const host = createHostAdapter({ logger });
  host.log.info('信息原文 {{literal}}');
  host.log.warn('警告原文');
  assert.deepEqual(records.map((r) => [r.level, r.msg]), [
    ['info', '信息原文 {{literal}}'],
    ['warn', '警告原文'],
  ]);
  assert.ok(records.every((r) => r.self === logger), '日志方法必须以 logger 为 this');

  let calls = 0;
  const faulty = createHostAdapter({
    logger: {
      info() { calls += 1; throw new Error('logger down'); },
      warn() { calls += 1; throw new Error('logger down'); },
    },
  });
  assert.doesNotThrow(() => faulty.log.info('x'));
  assert.doesNotThrow(() => faulty.log.warn('y'));
  assert.equal(calls, 2);
  assert.doesNotThrow(() => faulty.log.info('after'));
  assert.equal(calls, 3, '一次日志失败不应永久禁用日志');

  const getterThrows = { get logger() { throw new Error('logger unavailable'); } };
  const guarded = createHostAdapter(getterThrows);
  assert.doesNotThrow(() => guarded.log.info('z'));
  assert.doesNotThrow(() => guarded.log.warn('z'));
});

test('host-p2/P3 createHostAdapter：只暴露 20 个最小能力成员，不泄漏 raw ctx / get', () => {
  const ctx = {
    get() { return undefined; },
    logger: { info() {}, warn() {} },
    tools: { register() {} },
  };
  const host = createHostAdapter(ctx);
  assert.deepEqual(Object.keys(host).sort(), [
    'agentEffect', 'childBusy', 'dispatchGroupTool', 'effect', 'getService', 'hasSkills', 'inject', 'installAgentGuard',
    'invokeSubagent', 'isSessionLive', 'listAgents', 'log', 'on', 'pendingInboxMessages',
    'registerCommands', 'registerPromptSections', 'registerRoutes', 'registerSkills',
    'registerTools', 'withdrawInboxMessage',
  ]);
  assert.equal(Object.keys(host).length, 20);
  assert.deepEqual(Object.keys(host.log).sort(), ['info', 'warn']);
  assert.equal(host.ctx, undefined);
  assert.equal(host.get, undefined);
  for (const key of Object.keys(host)) {
    assert.notEqual(host[key], ctx, `${key} 不得直接泄漏 ctx`);
    assert.notEqual(host[key], ctx.get, `${key} 不得泄漏原始 get`);
  }
  assert.notEqual(host.log, ctx.logger);
});

test('host-p2 静态不变式：注册、日志、命令与清理调用点已从 index.js / skills.js / discussions.js 收口', () => {
  const indexSource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  for (const token of [
    'ctx.tools.register(', 'ctx.logger', 'systemPrompt.section', 'registerMindSkills',
    "env.get('commands')", "env.get?.('commands')", 'commandRegistry',
  ]) {
    assert.equal(indexSource.includes(token), false, `src/index.js 仍含：${token}`);
  }
  for (const token of [
    'sessionLiveOf',
    "env.get?.('agents')", "env.get?.('tools')",
    "env.get('agents')", "env.get('tools')",
    "Boolean(env.get?.('skills'))",
    "from './host/delegate.js'",
  ]) {
    assert.equal(indexSource.includes(token), false, `src/index.js 仍含：${token}`);
  }
  const skillsSource = readFileSync(new URL('../src/skills.js', import.meta.url), 'utf8');
  for (const token of ['ctx.get', 'ctx.logger', 'registerMindSkills']) {
    assert.equal(skillsSource.includes(token), false, `src/skills.js 仍含：${token}`);
  }
  // 业务定义留在组合根：一次工具批注册、一次提示段批注册、一次自产技能注册；
  // 现场 hasSkills 4 次调用 + env 注入引用 1 次；派活/活性/Agent 列表全部经 host 能力。
  assert.equal((indexSource.match(/host\.registerTools\(/g) ?? []).length, 1);
  assert.equal((indexSource.match(/host\.registerPromptSections\(/g) ?? []).length, 1);
  assert.equal((indexSource.match(/host\.registerSkills\(/g) ?? []).length, 1);
  assert.equal((indexSource.match(/host\.hasSkills\(\)/g) ?? []).length, 4);
  assert.equal((indexSource.match(/host\.hasSkills\b/g) ?? []).length, 5);
  assert.equal((indexSource.match(/host\.invokeSubagent\(/g) ?? []).length, 1);
  assert.equal((indexSource.match(/host\.invokeSubagent\b/g) ?? []).length, 2);
  assert.equal((indexSource.match(/host\.isSessionLive\(/g) ?? []).length, 3);
  assert.equal((indexSource.match(/host\.listAgents\(/g) ?? []).length, 1);
  assert.equal((indexSource.match(/host\.registerCommands\(/g) ?? []).length, 1);
  assert.match(indexSource, /hasSkills: host\.hasSkills,/);
  assert.match(indexSource, /invokeSubagent: host\.invokeSubagent,/);
  // P3：events / inject / agent guard / agent lifecycle / 路由注册全部改走适配层能力；
  // 原始 ctx 与 agent.ctx 访问在 index.js（去注释后）为零，细则由 host-p3 静态不变式与负控覆盖。
  const indexCode = indexSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const token of ['ctx.get', 'ctx.on', 'ctx.inject', 'ctx.effect', 'ctx.tools', 'ctx.logger', 'agent.ctx', 'agent?.ctx', 'agent.inbox', 'agent?.inbox']) {
    assert.equal(indexCode.includes(token), false, `src/index.js 去注释后仍含：${token}`);
  }
  assert.equal((indexSource.match(/host\.on\(/g) ?? []).length, 6, '事件订阅全部经 host.on');
  assert.equal((indexSource.match(/host\.inject\(/g) ?? []).length, 1, 'agents 注入经 host.inject');
  assert.equal((indexSource.match(/host\.getService\b/g) ?? []).length, 2, 'env.get 与看板注册各引用同一软取端口');
  assert.equal((indexSource.match(/host\.installAgentGuard\(/g) ?? []).length, 1);
  assert.equal((indexSource.match(/host\.agentEffect\(/g) ?? []).length, 1);
  assert.equal((indexSource.match(/host\.pendingInboxMessages\(/g) ?? []).length, 1);
  assert.equal((indexSource.match(/host\.withdrawInboxMessage\(/g) ?? []).length, 1);
  // P4：开席的 snapshot 能力探测移入 src/host/skill-view.js hasSkillSnapshot(env)，组合根直接
  // env.get?.('skills') 从 2 处收紧为 1 处（仅列表分支）；仍固定精确计数，新增直取/改回 raw ctx.get 都会变红。
  assert.equal((indexSource.match(/env\.get\?\.\('skills'\)/g) ?? []).length, 1, '仅列表分支保留直接软取；开席经 hasSkillSnapshot(env)，岗位创建和重扫经会话技能视图');
  assert.equal((indexSource.match(/hasSkillSnapshot\(env\)/g) ?? []).length, 1, '开席 snapshot 探测必须经 host helper');
  assert.ok(indexSource.indexOf("name: 'mind-discussion'") < indexSource.indexOf("name: 'mind-board'"),
    '两条命令定义顺序保持 mind-discussion 在前、mind-board 在后');

  const discussionsSource = readFileSync(new URL('../src/discussions.js', import.meta.url), 'utf8');
  for (const token of ['env.get', 'host/delegate.js', 'invokeSubagent }']) {
    assert.equal(discussionsSource.includes(token), false, `src/discussions.js 仍含：${token}`);
  }
  assert.match(discussionsSource, /env\?\.roomService/, '讨论门面统一委托 env.roomService（群聊房间服务）');
  for (const token of ['invokeSubagent', 'openIntent', 'delegateIntent', 'submitIntent', 'host.invokeSubagent']) {
    assert.equal(discussionsSource.includes(token), false, `src/discussions.js 门面不得直调旧派单/工单路径：${token}`);
  }
  const roomSource = readFileSync(new URL('../src/room.js', import.meta.url), 'utf8');
  assert.match(roomSource, /hasSkillsNow\(\)/, '房间引擎在房间层统一检查 hasSkills 能力');
  assert.match(indexSource, /env\.roomService\s*=\s*roomService/, '组合根把唯一 roomService 挂到 env');
  assert.match(indexSource, /seatReadyError:/, '组合根为房间席位核验注入现场 seatReadyError');
  // skills.js 只保留纯数据（5 张卡 + 来源常量）。
  assert.equal(Object.keys(SKILLS).length, 5);
  assert.equal(SKILL_SOURCE, 'runtime');
});

/** 隔离假宿主：捕获日志、工具、section、effect；可配置缺 systemPrompt / get 全抛。 */
function createHost({ withSystemPrompt = true, getThrows = false, agents, inject, extraServices } = {}) {
  const tools = new Map();
  const sections = [];
  const logs = [];
  const warnings = [];
  const effects = [];
  const effectCalls = [];
  const services = {};
  if (withSystemPrompt) {
    services.systemPrompt = {
      section(def) {
        sections.push(def);
        return () => {};
      },
    };
  }
  if (agents !== undefined) services.agents = agents;
  if (extraServices) Object.assign(services, extraServices);
  const ctx = {
    get(name) {
      if (getThrows) throw new Error(`cannot get property "${name}" without inject`);
      return services[name];
    },
    tools: {
      register(def) {
        assert.ok(def?.name, '注册的工具必须有 name');
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    on() { return () => {}; },
    inject(names, cb) {
      if (typeof inject === 'function') inject(names, cb);
    },
    effect(fn, label) {
      const dispose = fn();
      effectCalls.push({ label, dispose });
      if (typeof dispose === 'function') effects.push(dispose);
      return fn;
    },
    logger: { info: (msg) => logs.push(msg), warn: (msg) => warnings.push(msg) },
  };
  return { ctx, tools, sections, logs, warnings, effects, effectCalls, services };
}

const ENV_KEYS = [
  'MIND_INDEX_DB', 'MIND_POSTS_DIR', 'DSH_HOME',
  'MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY',
];

/** 隔离环境先交给测试准备；只运行真实 apply 登记的清理器，不预设其个数或位置。 */
function isolatedHost(t, hostOpts = {}) {
  const root = createTempDir('mind-host-p2-');
  const dbDir = join(root, 'db');
  const postsDir = join(root, 'posts');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(dbDir);
  mkdirSync(postsDir);
  mkdirSync(dshHome);

  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[key];
  process.env.MIND_INDEX_DB = join(dbDir, 'mind-index.db');
  process.env.MIND_POSTS_DIR = postsDir;
  process.env.DSH_HOME = dshHome;

  const host = createHost(hostOpts);
  const previous = getEmbedder();
  const unload = () => Promise.all(host.effects.splice(0).map(async (dispose) => dispose()));
  t.after(async () => {
    try {
      if (host.effects.length) await unload();
    } finally {
      configureEmbedder(previous);
      resetEmbedRuntime();
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  return { ...host, unload };
}

test('host-p2 组合根：缺 ctx.effect 时在开库和注册工具前直接报错', (t) => {
  const host = isolatedHost(t);
  delete host.ctx.effect;
  // 负控：旧版若已开库，在第一条 SQL 截断，由 openIndex 的异常路径回收连接。
  const exec = t.mock.method(DatabaseSync.prototype, 'exec', () => { throw new Error('unexpected SQL'); });
  assert.throws(() => apply(host.ctx), /effect/);
  assert.equal(exec.mock.callCount(), 0);
  assert.equal(existsSync(process.env.MIND_INDEX_DB), false);
  assert.equal(host.tools.size, 0);
});

test('host-p2 组合根：工具注册失败原样抛错，立即关库，宿主卸载不重复关库', async (t) => {
  const host = isolatedHost(t);
  process.env.MIND_INDEX_DB = ':memory:';
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  const failure = new Error('tools register down');
  host.ctx.tools.register = () => { throw failure; };
  assert.throws(() => apply(host.ctx), (error) => error === failure);
  assert.equal(close.mock.callCount(), 1, '装配失败不能等宿主卸载才关库');
  assert.equal(close.mock.calls[0].this.isOpen, false);
  await host.unload();
  assert.equal(close.mock.callCount(), 1);
});

test('host-p2 组合根：缺 systemPrompt 且 ctx.get 全部抛错时仍能启动，缺 commands 仅记 info', (t) => {
  const host = isolatedHost(t, { withSystemPrompt: false, getThrows: true });
  apply(host.ctx);
  assert.equal(host.tools.size, 15);
  assert.equal(host.sections.length, 0);
  assert.ok(host.logs.some((msg) => msg.includes('[mind] 索引库')));
  assert.ok(host.logs.some((msg) => msg.includes('自产技能未注册：宿主无 skills 服务')));
  assert.equal(host.logs.some((msg) => msg.includes('自产技能 5 张')), false);
  assert.ok(host.logs.includes('[mind] 讨论命令未注册：宿主无 commands 服务；agent discussion 工具仍可用'));
  assert.equal(host.warnings.some((msg) => msg.includes(NO_COMMANDS)), false);
  assert.equal(host.effectCalls.some(({ label }) => label === 'mind-discussion-command'
    || label === 'mind-board-command'), false, '无 commands 服务时不走命令 effect');
  assert.ok(host.logs.some((msg) => msg.includes('[mind] ready')));
});

test('host-p2 组合根：未启用 embed 时同步关库，两条命令按原 label 注册并各释放一次', async (t) => {
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  const registered = [];
  const released = [];
  const host = isolatedHost(t, {
    extraServices: { commands: {
      register({ name }) { registered.push(name); return () => released.push(name); },
    } },
  });
  apply(host.ctx);
  await setImmediate();
  assert.deepEqual(registered, ['mind-discussion', 'mind-board']);
  const labels = host.effectCalls.map((call) => call.label);
  assert.ok(labels.includes('mind-discussion-command'));
  assert.ok(labels.includes('mind-board-command'));
  assert.equal([...host.logs, ...host.warnings].some((msg) => /讨论命令未注册|命令注册失败/.test(msg)), false);
  assert.deepEqual(released, []);
  assert.equal(close.mock.callCount(), 0);
  const done = host.unload();
  assert.equal(close.mock.callCount(), 1, '未配置 embed 必须同步关库');
  await done;
  assert.equal(close.mock.callCount(), 1);
  assert.equal(close.mock.calls[0].this.isOpen, false);
  assert.deepEqual(released.sort(), registered.sort());
});

for (const failures of [['mind-discussion'], ['mind-discussion', 'mind-board']]) {
  test(`host-p2 组合根：${failures.length} 条命令注册失败逐条 warn，不误报缺 commands`, (t) => {
    const attempted = [];
    const host = isolatedHost(t, { extraServices: { commands: {
      register({ name }) {
        attempted.push(name);
        if (failures.includes(name)) throw new Error('register down');
        return () => {};
      },
    } } });
    apply(host.ctx);
    assert.deepEqual(attempted, ['mind-discussion', 'mind-board']);
    assert.deepEqual(host.warnings.filter((msg) => msg.includes('命令注册失败')),
      failures.map((name) => `[mind] 命令注册失败 ${name}-command：register down`));
    assert.equal([...host.logs, ...host.warnings].some((msg) => msg.includes(NO_COMMANDS)), false);
    assert.ok(host.logs.some((msg) => msg.includes('[mind] ready')));
  });
}

test('host-p2 旧模型配置开启仍不安排整理，不碰历史批次与未处理记录', async t => {
  const models = t.mock.fn(() => ({ provider: 'fixture', model: 'fixture' }));
  const host = isolatedHost(t, { extraServices: { subagentModelSelection: { defaultRoute: models } } });
  const file = process.env.MIND_INDEX_DB;
  const seed = openIndex(file);
  const snapshot = db => [
    db.prepare('SELECT * FROM b_learning_runs').all(),
    db.prepare('SELECT * FROM b_learning_events').all(),
    db.prepare("SELECT * FROM b_mind_settings WHERE key='learning.v1'").get(),
  ];
  let original;
  try {
    seed.exec(`INSERT INTO b_mind_settings(key,value,updated_at)
      VALUES('learning.v1','{"enabled":true,"model":"fixture","provider":"fixture","sharing":true}',1);
      INSERT INTO b_learning_runs(id,started_at,lease_until,status,model,event_count)
      VALUES('legacy',1,2,'running','fixture',1);
      INSERT INTO b_learning_events(dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,created_at,eligible_at)
      VALUES('old','project','post','seat','task',1,'done',1,1);`);
    original = snapshot(seed);
  } finally { seed.close(); }
  const timer = t.mock.method(globalThis, 'setInterval', tick => ({ tick }));
  apply(host.ctx);
  await setImmediate();
  await host.unload();
  assert.equal(timer.mock.callCount(), 0);
  assert.equal(models.mock.callCount(), 0);
  const after = new DatabaseSync(file, { readOnly: true });
  try { assert.deepEqual(snapshot(after), original); }
  finally { after.close(); }
});

test('host-p2 组合根：卸载先停定时器，等在途回填或取消，不启动下一批、不碰已关库', async (t) => {
  const released = [];
  const host = isolatedHost(t, { extraServices: { commands: {
    register({ name }) { return () => released.push(name); },
  } } });
  const seed = openIndex(process.env.MIND_INDEX_DB);
  try {
    for (let i = 0; i < 33; i++) {
      assert.equal(write(seed, { kind: 'fact', sourceType: 'verified', scope: 'project:fixture',
        title: `启动回填条目 ${i}`, evidence: '隔离夹具', ifWrong: '回填数量不匹配', supports: [] }).action, 'added');
    }
  } finally { seed.close(); }

  const gate = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    await gate.promise;
    return { ok: true, json: async () => ({ data: JSON.parse(body).input.map(() => ({ embedding: [1, 0] })) }) };
  });
  process.env.MIND_EMBED_ENDPOINT = 'https://fixture.invalid/v1';
  process.env.MIND_EMBED_MODEL = 'fixture';
  const timer = t.mock.method(globalThis, 'setInterval', (tick) => ({ tick }));
  const cleared = t.mock.method(globalThis, 'clearInterval', () => {});
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  const afterClose = [];
  for (const method of ['prepare', 'exec']) {
    const original = DatabaseSync.prototype[method];
    t.mock.method(DatabaseSync.prototype, method, function (...args) {
      if (!this.isOpen) afterClose.push(method);
      return original.apply(this, args);
    });
  }
  let done;
  let settled = false;
  try {
    apply(host.ctx);
    await setImmediate(); // 空岗位目录的启动扫描与首批回填均已进入各自的异步断点。
    assert.ok(host.logs.some((msg) => msg.startsWith('[mind] 岗位卡 ')));
    assert.equal(fetch.mock.callCount(), 1);
    const { body, signal } = fetch.mock.calls[0].arguments[1];
    assert.equal(JSON.parse(body).input.length, 32, '至少还有一批未发出');
    const handles = timer.mock.calls.map(c => c.result);
    assert.deepEqual(timer.mock.calls.map(c => c.arguments[1]), [300_000],
      '完整模式只启动向量回填定时器');
    for (const handle of handles) handle.tick();
    assert.equal(close.mock.callCount(), 0);
    done = host.unload().then(() => { settled = true; });
    assert.equal(cleared.mock.callCount(), 1);
    for (const handle of handles) assert.ok(cleared.mock.calls.some(c => c.arguments[0] === handle));
    await setImmediate();
    if (!signal.aborted) {
      assert.equal(close.mock.callCount(), 0, '请求尚未返回，不得提前关库');
      assert.equal(settled, false, '宿主要能等待资源清理完成');
    }
  } finally {
    gate.resolve();
    await done;
    await setImmediate();
  }
  for (const call of timer.mock.calls) call.result.tick(); // 已排队的回调也不得再碰关闭的库。
  assert.deepEqual(afterClose, []);
  assert.equal(fetch.mock.callCount(), 1, '关停后不再发起后续批次或排队的回填');
  assert.equal(close.mock.callCount(), 1);
  assert.equal(close.mock.calls[0].this.isOpen, false);
  assert.deepEqual(released.sort(), ['mind-board', 'mind-discussion']);
});

test('host-p2 组合根：agents 注入回调经 host.listAgents 恢复扫描；list 抛错按 [] 降级不炸回调', (t) => {
  let injectedNames = null;
  let callbackRan = false;
  const host = isolatedHost(t, {
    withSystemPrompt: false,
    agents: { list() { throw new Error('agents list down'); } },
    inject(names, cb) {
      injectedNames = names;
      cb();
      callbackRan = true;
    },
  });
  apply(host.ctx);
  assert.deepEqual(injectedNames, ['agents']);
  assert.equal(callbackRan, true, '注入回调必须执行完（list 抛错已被适配器归一为 []）');
  assert.ok(host.logs.some((msg) => msg.includes('[mind] ready')));
});
