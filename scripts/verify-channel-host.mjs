#!/usr/bin/env node
/**
 * 用已安装的 DSH SDK 做离线验收。使用独立 Cordis 实例、本地假模型和临时会话。
 * 不启动桌面，不加载个人 profile、密钥或 Mind 数据库。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHostAdapter } from '../src/host/index.js';
import { createGroupBridgeFromHost } from '../src/host/group-bridge.js';

const dir = process.env.DSH_SDK_ROOT || process.env.DSH_INSTALL_DIR;
if (!dir) throw new Error('请设置 DSH_SDK_ROOT 指向已安装的宿主 SDK 目录');
const base = join(dir, 'package.json');
const sdk = createRequire(base);
const { Context } = sdk('@deepseek-ai/cordis');
const { Loader } = sdk('@deepseek-ai/cordis-plugin-loader');
const { TypertRegistry } = sdk('@deepseek-ai/dsh-typert-registry');
const { LlmAdapter } = sdk('@deepseek-ai/dsh-llm');
const ctx = new Context();
const loader = new Loader(ctx, { baseUrl: pathToFileURL(base).href });
new TypertRegistry(ctx);

const route = { provider: 'local-fixture', model: 'offline' };
let calls = 0;
class Local extends LlmAdapter {
  async listModels() { return [{ provider: route.provider, id: route.model, name: 'synthetic' }]; }
  async *stream() {
    calls++;
    const block = { type: 'text', text: 'Synthetic output' };
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'text-delta', index: 0, text: block.text };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function use(id, config = {}) {
  const mod = sdk('@deepseek-ai/dsh-' + id);
  const fiber = ctx.plugin(mod.default ?? mod, config);
  await fiber;
  if (fiber.error) throw fiber.error;
}

const root = mkdtempSync(join(tmpdir(), 'mind-channel-sdk-'));
try {
  await use('fs-local', { cwd: root });
  await use('session-persistence-jsonl', { root: join(root, 'logs'), compression: 'none' });
  for (const id of ['llm','session-store','session-data-persisted','session-projection','agent','system-prompt',
    'tools','tool-registry-native','agent-loop','agent-preset-registry','working-directory','working-directory-context',
    'subagent-spawn-in-process']) await use(id);
  await loader.root.create({ id: 'subagents', name: '@deepseek-ai/dsh-subagent' });
  await Promise.all(loader.getTasks());
  ctx.llm.registerAdapter([route.provider], new Local());
  const scoped = !process.argv.includes('--global');
  const dispatch = { id: 'dispatch', name: '@deepseek-ai/dsh-tool-subagent',
    config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, agentOptions: { maxTokens: 4321 } } };
  if (scoped) {
    // 桌面版禁用全局工具，同名工具分属各预设，且旧版本可与新版本并存。
    for (const [id, maxTokens] of [['other', 1234], ['selected', 4321]]) {
      await loader.root.create({ id, name: '@deepseek-ai/dsh-agent-preset', config: { id,
        plugins: [{ ...dispatch, config: { ...dispatch.config, agentOptions: { maxTokens } } }] } });
    }
  } else await loader.root.create(dispatch);
  await Promise.all(loader.getTasks());
  const parentSessionId = randomUUID(), childId = randomUUID();
  const handle = await ctx.agents.create({ sessionId: parentSessionId, agentOptions: route, meta: { cwd: root },
    ...(scoped && { setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'selected'); } }) });
  if (scoped) assert.equal(ctx.agentPresets.composedPreset(handle.agent.ctx), 'selected');
  assert.equal(ctx.tools.get('subagent', handle.agent)?.name, 'subagent');
  assert.equal(!!ctx.tools.get('subagent'), !scoped);
  const host = createHostAdapter(ctx);
  let chosen;
  const bridge = createGroupBridgeFromHost({ ...host, dispatchGroupTool(input, launch) {
    return host.dispatchGroupTool(input, (options, signal) => {
      chosen = options;
      return launch(options, signal);
    });
  } });
  const exec = { agent: handle.agent, signal: new AbortController().signal };
  const steps = [];
  let policy = 'ask', choice = 'rejected', admissions = 0, parentTurns = 0;
  ctx.provide('approval', { async request(req) {
    steps.push('ask');
    assert.equal(req.toolName, 'subagent');
    assert.equal(req.agent, handle.agent);
    return choice;
  } });
  ctx.on('session/event', (session, event) => {
    if (session.id === parentSessionId && event.type === 'turn/start') parentTurns++;
  });
  ctx.on('tools/pre-execute', async (call, next) => {
    steps.push('pre');
    if (policy === 'ask') return { kind: 'ask' };
    if (policy === 'deny') return { kind: 'deny', reason: 'rejected' };
    return next();
  });
  ctx.tools.guard(call => {
    steps.push('guard');
    assert.equal(typeof call.deferContext, 'function');
    assert.equal(typeof call.concludeTurn, 'function');
    if (policy === 'guard') return 'no';
  });
  ctx.on('tools/execute', async (call, next) => { steps.push('execute'); return next(); });
  ctx.on('tools/post-execute', async (call, result, next) => { steps.push('post'); return next(); });
  const unsubscribe = bridge.subscribe({ isWorkSession: id => id === childId && admissions === 1 });
  const submit = () => bridge.startWork({ parentSessionId, exec, childId,
    payload: { description: 'test', prompt: 'offline fixture' }, admit() { admissions++; } });
  await assert.rejects(submit);
  assert.deepEqual(steps.splice(0), ['pre','ask','post']);
  policy = 'deny';
  await assert.rejects(submit);
  assert.deepEqual(steps.splice(0), ['pre','post']);
  policy = 'guard';
  await assert.rejects(submit);
  assert.deepEqual(steps.splice(0), ['pre','guard','post']);
  assert.equal(admissions, 0);
  policy = 'ask';
  choice = 'allowed-once';
  const work = await submit();
  assert.equal(chosen.agentOptions.maxTokens, 4321);
  assert.equal(work.childId, childId);
  const outcome = await work.result;
  assert.deepEqual(steps, ['pre','ask','guard','execute','post']);
  assert.equal(admissions, 1);
  assert.equal(calls, 1);
  assert.equal(parentTurns, 0);
  assert.equal(outcome.text, 'Synthetic output');
  unsubscribe();
  await handle.dispose();
  console.log('群派单离线验收通过，' + (scoped ? '双预设' : '全局工具') +
    '，宿主 ' + sdk('./package.json').version + '，3 次拒派，1 次批准，主会话 0 轮');
} finally {
  try { await ctx.fiber.dispose(); }
  finally { rmSync(root, { recursive: true, force: true }); }
}
