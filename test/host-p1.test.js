/**
 * P1a 宿主契约回归：
 * A. 工具返回契约唯一化：textBlocks/toolOutput 是唯一 render 生成点；用隔离 fakeHost 启动 apply
 *    捕获全部 15 个已注册工具，逐工具断言 output.render 返回宿主可读的 ContentBlock[]，
 *    可在返回值上调用 .some(...) 不抛、文本可无损 JSON.parse。
 * B. invokeSubagent 纯适配：只发当前宿主 ToolBatchInput batch 形状（arguments 为 JSON 字符串），
 *    按唯一 callId 认领回执并归一化；缺工具、抛错、畸形回执、isError 全部返回可读失败。
 *
 * 只使用内存/临时目录；不触碰真实数据根或真库。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { apply } from '../src/index.js';
import { textBlocks, toolOutput } from '../src/host/tool-contract.js';
import { invokeSubagent } from '../src/host/delegate.js';
import { createTempDir } from './helpers/temp-dir.js';

const ENV_KEYS = [
  'MIND_INDEX_DB', 'MIND_POSTS_DIR', 'DSH_HOME',
  'MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY',
];

const EXPECTED_TOOLS = [
  'artifact', 'correct', 'delegate', 'discussion', 'document', 'forget', 'intent', 'org',
  'promote', 'recall', 'remember', 'report', 'skill_mine', 'status', 'work_plan',
];

/** 每个工具一份有代表性的 lossless JSON 返回值（覆盖中文、嵌套对象/数组/null/布尔/有限数）。 */
const REPRESENTATIVE_VALUES = {
  recall: {
    items: [{ id: 'i-1', title: '召回标题', body: '正文', score: 1.25, stage: 'concluded' }],
    total: 1, detail: 'full',
  },
  remember: { ok: true, id: 'i-1', kind: 'fact', scope: 'org', pinned: false, deduped: false },
  forget: { ok: true, id: 'i-1', forgotten: true },
  correct: { ok: true, id: 'i-1', superseded: 'i-2', corrected: true },
  status: {
    ok: true, callerSession: 'session-fixture-root', db: 'D:/tmp/mind-index.db', items: 3,
    embedding: { enabled: false, pending: 0 }, access: { total: 0 }, health: { ok: true },
  },
  discussion: {
    ok: true, action: 'list', projectId: 'p',
    entries: [{ seq: 1, kind: 'discussion', body: '你好', intentState: null }],
  },
  org: {
    ok: true, action: 'list',
    seats: [{ seatId: 'repos/art-p1', postId: 'plugin-eng', state: 'active' }],
  },
  intent: {
    ok: true, action: 'show', id: 't-1', state: 'open',
    attempts: [{ attempt: 1, result: '产物', artifacts: [{ ref: 'docs/a.md', kind: 'file' }] }],
  },
  artifact: { ok: false, reason: 'use_intent_artifacts', hint: 'intent { action: "submit" }' },
  delegate: { ok: false, reason: 'use_intent_delegate', hint: 'intent { action: "delegate" }' },
  document: { ok: true, id: 'doc-1', title: '文档标题', body: '正文', created: true },
  promote: { ok: true, action: 'promote', promoted: 2, items: [{ id: 'i-1', scope: 'project:repos' }] },
  report: { ok: true, node: 'submitted', markdown: '## 到哪一步\n\n- 已交卷' },
  skill_mine: { ok: true, candidates: [{ id: 'c-1', title: '候选', kind: 'lesson' }], accepted: 0 },
  work_plan: {
    ok: true, action: 'plan', planId: 'wp_1',
    plan: { id: 'wp_1', status: 'active', rootSessionId: 'session-fixture-root' },
    slices: [{ id: 'ws_1', title: '切片' }], events: [], gaps: [],
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 最小假宿主：捕获工具注册、日志与 section；校验 output.render 存在。 */
function createHost() {
  const tools = new Map();
  const logs = [];
  const effects = [];
  const services = {
    systemPrompt: { section() { return () => {}; } },
  };
  const ctx = {
    get(name) { return services[name]; },
    tools: {
      register(def) {
        if (!def?.name) throw new Error('tool needs a name');
        if (tools.has(def.name)) throw new Error(`duplicate tool ${def.name}`);
        if (!def.output || typeof def.output.render !== 'function') {
          throw new TypeError(`tool "${def.name}" must declare output { schema, render }`);
        }
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    on() { return () => {}; },
    inject() {},
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return fn;
    },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  return { ctx, tools, logs, effects, services };
}

/** 建临时库/岗位卡目录/DSH_HOME 后启动 apply；cleanup 关库、还原 env，临时目录由共享 helper 在文件结束时统一删。 */
function isolatedBoot() {
  const root = createTempDir('mind-host-p1-');
  const dbDir = join(root, 'db');
  const postsDir = join(root, 'posts');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(dbDir);
  mkdirSync(postsDir);
  mkdirSync(dshHome);

  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  delete process.env.MIND_EMBED_ENDPOINT;
  delete process.env.MIND_EMBED_MODEL;
  delete process.env.MIND_EMBED_KEY;
  process.env.MIND_INDEX_DB = join(dbDir, 'mind-index.db');
  process.env.MIND_POSTS_DIR = postsDir;
  process.env.DSH_HOME = dshHome;

  const host = createHost();
  let applied = false;
  const cleanup = () => {
    try {
      if (applied) {
        for (const dispose of [...host.effects].reverse()) {
          try { dispose(); } catch { /* 收尾时逐项释放，不让一个失败挡住其他释放 */ }
        }
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };
  try {
    apply(host.ctx);
    applied = true;
  } catch (error) {
    cleanup();
    throw error;
  }
  return { host, root, dbDir, postsDir, dshHome, dbPath: process.env.MIND_INDEX_DB, cleanup };
}

test('host-p1 工具返回契约：textBlocks 永远产出合法 text 块，toolOutput 复用同一 render', () => {
  const output = toolOutput();
  assert.deepEqual(output.schema, { type: 'object' });
  assert.equal(typeof output.render, 'function');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
  const custom = toolOutput(schema);
  assert.equal(custom.schema, schema);
  assert.deepEqual(custom.render({}, { ok: true }), textBlocks({ ok: true }));

  assert.deepEqual(textBlocks('原文'), [{ type: 'text', text: '原文' }]);
  const sample = { title: '中文', nested: { values: [1, true, null, 'x'] } };
  const blocks = textBlocks(sample);
  assert.equal(blocks.length, 1);
  assert.deepEqual(Object.keys(blocks[0]).sort(), ['text', 'type']);
  assert.equal(blocks[0].type, 'text');
  assert.equal(typeof blocks[0].text, 'string');
  assert.deepEqual(JSON.parse(blocks[0].text), sample);
  assert.equal(blocks[0].text, JSON.stringify(sample), '模型结果按紧凑 JSON 传输');

  // 危险标量 / 结构：都不能产生 text:undefined 或非字符串块。
  for (const [label, value] of [
    ['undefined', undefined],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['object with undefined', { keep: 1, drop: undefined }],
    ['bigint', 10n],
  ]) {
    const [block] = textBlocks(value);
    assert.equal(block.type, 'text', label);
    assert.equal(typeof block.text, 'string', `${label} 的 text 必须是 string`);
    assert.ok(block.text.length > 0, `${label} 的 text 不应为空`);
  }
  assert.deepEqual(JSON.parse(textBlocks(Number.NaN)[0].text), null, '非有限数按 JSON 语义落为 null，文本仍可解析');
  assert.deepEqual(JSON.parse(textBlocks({ keep: 1, drop: undefined })[0].text), { keep: 1 },
    'undefined 属性被 JSON 省略，文本仍可解析');
  const cyclic = { name: 'cycle' };
  cyclic.self = cyclic;
  const [cyclicBlock] = textBlocks(cyclic);
  assert.equal(cyclicBlock.type, 'text');
  assert.equal(typeof cyclicBlock.text, 'string');
  assert.ok(cyclicBlock.text.length > 0);

  // 病理值：JSON.stringify 与 String 都会抛（自引用且无原型）；兜底必须仍返回合法 text 块。
  const pathological = Object.create(null);
  pathological.self = pathological;
  let pathologicalBlocks;
  assert.doesNotThrow(() => { pathologicalBlocks = textBlocks(pathological); });
  assert.equal(pathologicalBlocks.length, 1);
  assert.equal(pathologicalBlocks[0].type, 'text');
  assert.equal(typeof pathologicalBlocks[0].text, 'string');
  assert.ok(pathologicalBlocks[0].text.length > 0);
});

test('host-p1 工具返回契约：apply 注册的 15 个工具 render 均为宿主可读 ContentBlock[] 且 JSON 无损', async () => {
  const b = isolatedBoot();
  try {
    await sleep(20);
    const names = [...b.host.tools.keys()].sort();
    assert.deepEqual(names, EXPECTED_TOOLS, '应捕获全部已注册工具（15 个）');
    assert.equal(names.length, 15);
    for (const name of EXPECTED_TOOLS) {
      const def = b.host.tools.get(name);
      assert.ok(def, `${name} 应已注册`);
      assert.equal(typeof def.execute, 'function', `${name} 缺 execute`);
      assert.equal(typeof def.output?.render, 'function', `${name} 缺 output.render`);
      assert.ok(def.output.schema && typeof def.output.schema === 'object', `${name} 缺 output.schema`);
      const value = REPRESENTATIVE_VALUES[name];
      assert.ok(value !== undefined, `缺少 ${name} 的代表值`);

      const rendered = def.output.render({ action: 'status' }, value);
      assert.ok(Array.isArray(rendered), `${name} output.render 必须返回数组`);
      assert.ok(rendered.length >= 1, `${name} output.render 至少返回一个块`);
      for (const block of rendered) {
        assert.deepEqual(Object.keys(block).sort(), ['text', 'type'], `${name} 的块只含 type/text`);
        assert.equal(block.type, 'text', `${name} 的块类型必须是 text`);
        assert.equal(typeof block.text, 'string', `${name} 的块 text 必须是 string`);
      }
      // 宿主 spill-policy 会对 render 返回值直接调用 content.some(...)；裸字符串这里会抛。
      assert.doesNotThrow(() => rendered.some((block) => block.type === 'image'),
        `${name} 的 render 返回值必须能调用 .some()`);
      const joined = rendered
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
      const parsed = JSON.parse(joined);
      assert.deepEqual(parsed, value, `${name} 的渲染文本必须无损还原代表值`);
    }
  } finally {
    await sleep(20);
    b.cleanup();
  }
});

test('invokeSubagent：只发送当前宿主 ToolBatchInput（arguments 为 JSON 字符串，agent/signal 原样透传）', async () => {
  const seen = [];
  const signal = new AbortController().signal;
  const agent = { session: { id: 'session-parent-fixture' } };
  const tools = {
    async execute(input) {
      // faithful 桩：直接解构 calls.map；旧平铺形状会在这里立刻 TypeError。
      const results = input.calls.map((call) => {
        assert.equal(typeof call.arguments, 'string');
        return {
          callId: call.id,
          result: { isError: false, value: { kind: 'activation', name: 'agent-1' } },
        };
      });
      seen.push(input);
      return { results };
    },
  };
  const payload = { description: 'repos/art-p1 · 只读评估', prompt: '任务正文\n第二行' };
  const out = await invokeSubagent(tools, payload, { agent, signal });
  assert.deepEqual(out, { ok: true, value: { kind: 'activation', name: 'agent-1' } });
  assert.equal(seen.length, 1);

  const input = seen[0];
  assert.deepEqual(Object.keys(input).sort(), ['agent', 'calls', 'signal'], '只发 ToolBatchInput 的三个字段');
  assert.equal(input.agent, agent, 'agent 原样透传');
  assert.equal(input.signal, signal, 'signal 原样透传');
  assert.ok(!('toolSet' in input), '不传 toolSet');
  assert.ok(!('parent' in input) && !('rootCallId' in input) && !('callId' in input), '不再有旧平铺字段');
  assert.equal(input.calls.length, 1);
  const call = input.calls[0];
  assert.deepEqual(Object.keys(call).sort(), ['arguments', 'id', 'name']);
  assert.match(String(call.id), /^mind-delegate-/);
  assert.equal(call.name, 'subagent');
  assert.equal(typeof call.arguments, 'string', 'calls[].arguments 必须是 JSON 字符串');
  assert.deepEqual(JSON.parse(call.arguments), payload, 'arguments 只含 description + prompt');
  assert.ok(!('cwd' in JSON.parse(call.arguments)), '不替宿主猜 cwd');
});

test('invokeSubagent：options.callId 可用于测试，成功只返回 {ok:true, value}', async () => {
  let seenId = null;
  const tools = {
    async execute(input) {
      seenId = input.calls[0].id;
      return {
        results: [{
          callId: seenId,
          result: { isError: false, value: { kind: 'activation', name: 'agent-custom', extra: 'kept' } },
        }],
      };
    },
  };
  const out = await invokeSubagent(
    tools,
    { description: 'd', prompt: 'p' },
    { callId: 'call-fixture-42', agent: { id: 'agent-handle' }, signal: 'signal-handle' },
  );
  assert.equal(seenId, 'call-fixture-42');
  assert.deepEqual(out, { ok: true, value: { kind: 'activation', name: 'agent-custom', extra: 'kept' } });
});

test('invokeSubagent：payload 无法 JSON 序列化时返回可读失败，不 reject、不调 tools.execute', async () => {
  let executeCalls = 0;
  const tools = {
    async execute() {
      executeCalls += 1;
      return { results: [] };
    },
  };
  const cyclic = { label: 'cycle' };
  cyclic.self = cyclic;
  for (const [label, payload] of [
    ['BigInt', { description: 'bad', prompt: 10n }],
    ['循环引用', { description: 'bad', prompt: cyclic }],
  ]) {
    let out;
    await assert.doesNotReject(async () => { out = await invokeSubagent(tools, payload, {}); }, label);
    assert.equal(out.ok, false, label);
    assert.match(out.error, /^派发参数无法序列化：/, label);
    assert.ok(out.error.length > '派发参数无法序列化：'.length, `${label} 应带可读原因`);
  }
  assert.equal(executeCalls, 0, '序列化失败时不得调用宿主 tools.execute');
});

test('invokeSubagent：缺工具/抛错/畸形回执/isError 全部返回可读失败，不猜成功', async () => {
  const payload = { description: 'd', prompt: 'p' };
  for (const tools of [undefined, null, {}, { execute: null }, { execute: 'nope' }]) {
    assert.deepEqual(await invokeSubagent(tools, payload, {}), {
      ok: false,
      error: '宿主未提供 tools.execute（无法走官方 subagent 工具）',
    });
  }

  const throwing = {
    async execute(input) {
      assert.ok(Array.isArray(input.calls));
      throw new Error('transport down');
    },
  };
  assert.deepEqual(await invokeSubagent(throwing, payload, {}), {
    ok: false,
    error: '派发失败：transport down',
  });
  const throwingString = {
    async execute(input) {
      input.calls.map(() => {});
      throw 'plain-failure';
    },
  };
  assert.deepEqual(await invokeSubagent(throwingString, payload, {}), {
    ok: false,
    error: '派发失败：plain-failure',
  });

  const makeTools = (rawFactory) => ({
    async execute(input) {
      assert.ok(Array.isArray(input.calls), 'execute 必须收到 calls 数组');
      assert.equal(typeof input.calls[0].arguments, 'string', 'arguments 必须是字符串');
      return typeof rawFactory === 'function' ? rawFactory(input) : rawFactory;
    },
  });
  const callIdOf = (input) => input.calls[0].id;
  const okResult = { isError: false, value: { kind: 'activation', name: 'agent-1' } };
  const reliableResult = (resultFactory) => makeTools((input) => ({
    results: [{ callId: callIdOf(input), result: resultFactory(input) }],
  }));
  const unreliable = '宿主 subagent 工具未返回可靠成功：回执形状不可靠（results 长度不为 1 或 callId 对不上）';

  const malformedCases = [
    ['results 长度为 0', makeTools({ results: [] })],
    ['results 长度为 2', makeTools((input) => ({
      results: [
        { callId: callIdOf(input), result: okResult },
        { callId: callIdOf(input), result: okResult },
      ],
    }))],
    ['callId 不匹配', makeTools((input) => ({
      results: [{ callId: `${callIdOf(input)}-other`, result: okResult }],
    }))],
    ['旧的顶层回执', makeTools({ isError: false, value: { sessionId: 'must-not-use' } })],
    ['raw 为 null', makeTools(null)],
    ['raw 为 undefined', makeTools(undefined)],
    ['匹配 callId 但 result 为 undefined', makeTools((input) => ({
      results: [{ callId: callIdOf(input), result: undefined }],
    }))],
  ];
  for (const [label, tools] of malformedCases) {
    assert.deepEqual(
      await invokeSubagent(tools, payload, { callId: 'call-fixture-malformed' }),
      { ok: false, error: unreliable },
      label,
    );
  }

  assert.deepEqual(
    await invokeSubagent(
      reliableResult(() => ({ isError: true, error: { message: 'permission denied' }, value: { sessionId: 'ignored' } })),
      payload,
      {},
    ),
    { ok: false, error: '宿主 subagent 工具未返回可靠成功：permission denied' },
    'isError:true 优先使用 error.message 原文',
  );

  const summary = await invokeSubagent(
    reliableResult(() => ({ isError: true, content: [{ type: 'text', text: 'denied' }] })),
    payload,
    {},
  );
  assert.equal(summary.ok, false);
  assert.match(summary.error, /^宿主 subagent 工具未返回可靠成功：\{/);
  assert.ok(summary.error.includes('"isError":true'), '没有 error.message 时回退到 JSON 摘要');
  assert.ok(summary.error.includes('denied'));

  const missingFlag = await invokeSubagent(
    reliableResult(() => ({ value: { kind: 'activation', name: 'agent-1' } })),
    payload,
    {},
  );
  assert.equal(missingFlag.ok, false, 'isError 必须显式为 false 才算成功');
  assert.match(missingFlag.error, /^宿主 subagent 工具未返回可靠成功：\{/);

  assert.deepEqual(
    await invokeSubagent(reliableResult(() => null), payload, {}),
    { ok: false, error: '宿主 subagent 工具未返回可靠成功：null' },
  );
});
