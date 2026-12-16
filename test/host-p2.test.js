/**
 * P2a/P2b1 宿主适配器核心回归：
 * A. createHostAdapter 的 8 个公开成员（registerTools/registerPromptSections/registerSkills/hasSkills/
 *    invokeSubagent/isSessionLive/listAgents/log）逐项独立单测：顺序与计数、缺失/抛错降级、单卡失败不中断、
 *    现场软取不缓存、日志安全、batch 派活透传与归一化、会话活性/Agent 列表探测。
 * B. 组合根静态不变式：index.js / skills.js / discussions.js 不再直接持有已收口的宿主调用点。
 * C. 隔离装配：缺 systemPrompt、ctx.get 抛错时插件仍能启动并留下日志。
 *
 * 全部使用内存对象或临时目录；不触碰真实数据根、真库与真实插件加载。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostAdapter } from '../src/host/index.js';
import { SKILLS, SKILL_SOURCE } from '../src/skills.js';
import { apply } from '../src/index.js';

const NO_SKILLS = '宿主无 skills 服务';
const NO_PROMPT = '宿主无 systemPrompt 服务';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

test('host-p2 createHostAdapter：只暴露最小能力对象，不泄漏 raw ctx / get', () => {
  const ctx = {
    get() { return undefined; },
    logger: { info() {}, warn() {} },
    tools: { register() {} },
  };
  const host = createHostAdapter(ctx);
  assert.deepEqual(Object.keys(host).sort(), [
    'hasSkills', 'invokeSubagent', 'isSessionLive', 'listAgents', 'log',
    'registerPromptSections', 'registerSkills', 'registerTools',
  ]);
  assert.deepEqual(Object.keys(host.log).sort(), ['info', 'warn']);
  assert.equal(host.ctx, undefined);
  assert.equal(host.get, undefined);
  for (const key of Object.keys(host)) {
    assert.notEqual(host[key], ctx, `${key} 不得直接泄漏 ctx`);
    assert.notEqual(host[key], ctx.get, `${key} 不得泄漏原始 get`);
  }
  assert.notEqual(host.log, ctx.logger);
});

test('host-p2 静态不变式：注册、日志与宿主能力调用点已从 index.js / skills.js / discussions.js 收口', () => {
  const indexSource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  for (const token of ['ctx.tools.register(', 'ctx.logger', 'systemPrompt.section', 'registerMindSkills']) {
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
  assert.match(indexSource, /hasSkills: host\.hasSkills,/);
  assert.match(indexSource, /invokeSubagent: host\.invokeSubagent,/);
  assert.equal((indexSource.match(/ctx\.inject\(/g) ?? []).length, 1, 'agents 注入订阅结构保持不动');

  const discussionsSource = readFileSync(new URL('../src/discussions.js', import.meta.url), 'utf8');
  for (const token of ['env.get', 'host/delegate.js', 'invokeSubagent }']) {
    assert.equal(discussionsSource.includes(token), false, `src/discussions.js 仍含：${token}`);
  }
  assert.ok(discussionsSource.includes('env.hasSkills()'), '讨论层能力只来自 env.hasSkills()');
  assert.ok(discussionsSource.includes('env.invokeSubagent('), '讨论层派活只来自 env.invokeSubagent 端口');
  // skills.js 只保留纯数据（5 张卡 + 来源常量）。
  assert.equal(Object.keys(SKILLS).length, 5);
  assert.equal(SKILL_SOURCE, 'runtime');
});

/** 隔离假宿主：捕获日志、工具、section、effect；可配置缺 systemPrompt / get 全抛。 */
function createHost({ withSystemPrompt = true, getThrows = false, agents, inject } = {}) {
  const tools = new Map();
  const sections = [];
  const logs = [];
  const effects = [];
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
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return fn;
    },
    logger: { info: (msg) => logs.push(msg), warn: (msg) => logs.push(msg) },
  };
  return { ctx, tools, sections, logs, effects, services };
}

const ENV_KEYS = [
  'MIND_INDEX_DB', 'MIND_POSTS_DIR', 'DSH_HOME',
  'MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY',
];

/** 临时库/岗位卡/DSH_HOME + 清空 embed 环境变量后启动 apply；cleanup 关库、还原 env、删临时目录。 */
function isolatedBoot(hostOpts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mind-host-p2-'));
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
  let applied = false;
  const cleanup = () => {
    try {
      if (applied) {
        for (const dispose of [...host.effects].reverse()) {
          try { dispose(); } catch { /* 收尾逐项释放，不让一个失败挡住其他释放 */ }
        }
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  };
  try {
    apply(host.ctx);
    applied = true;
  } catch (error) {
    cleanup();
    throw error;
  }
  return { host, cleanup };
}

test('host-p2 组合根：缺 systemPrompt 且 ctx.get 全部抛错时仍能启动，15 工具与日志照常', async () => {
  const b = isolatedBoot({ withSystemPrompt: false, getThrows: true });
  try {
    await sleep(40);
    assert.equal(b.host.tools.size, 15, '缺可选服务不该影响 15 个工具注册');
    assert.equal(b.host.sections.length, 0, '缺 systemPrompt 时静默跳过三段注册');
    assert.ok(b.host.logs.some((msg) => msg.includes('[mind] 索引库')), '启动应留下索引库日志');
    assert.ok(b.host.logs.some((msg) => msg.includes('自产技能未注册：宿主无 skills 服务')),
      'ctx.get 抛错按无 skills 服务降级，并如实说明');
    assert.equal(b.host.logs.some((msg) => msg.includes('自产技能 5 张')), false);
    assert.ok(b.host.logs.some((msg) => msg.includes('[mind] ready')), '装配应走完并留下 ready 日志');
  } finally {
    await sleep(30);
    b.cleanup();
  }
});

test('host-p2 组合根：agents 注入回调经 host.listAgents 恢复扫描；list 抛错按 [] 降级不炸回调', async () => {
  let injectedNames = null;
  let callbackRan = false;
  const b = isolatedBoot({
    withSystemPrompt: false,
    agents: { list() { throw new Error('agents list down'); } },
    inject(names, cb) {
      injectedNames = names;
      cb();
      callbackRan = true;
    },
  });
  try {
    await sleep(40);
    assert.deepEqual(injectedNames, ['agents']);
    assert.equal(callbackRan, true, '注入回调必须执行完（list 抛错已被适配器归一为 []）');
    assert.ok(b.host.logs.some((msg) => msg.includes('[mind] ready')));
  } finally {
    await sleep(30);
    b.cleanup();
  }
});
