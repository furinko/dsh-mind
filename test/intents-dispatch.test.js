import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { openIndex } from '../src/db.js';
import { openSeat } from '../src/org.js';
import { delegateIntent, openIntent } from '../src/intents.js';
import { checkSubagentContext, createHostAdapter } from '../src/host/index.js';

function fixture(t) {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  openSeat(db, { seat_id: 'dev', post_id: 'fixture', project_id: 'fixture' });
  const { id } = openIntent(db, { callerIsLead: true, title: '检查派单', criteria: '仅一次' });
  const exec = { agent: { id: 'fixture' }, signal: new AbortController().signal };
  const dispatch = (tools, { exec: context = exec, ...overrides } = {}) => {
    const env = { get: name => name === 'tools' ? tools : undefined };
    const host = createHostAdapter(env);
    return delegateIntent(db, {
      callerIsLead: true, id, seatId: 'dev', hasSkills: false,
      checkDispatch: () => checkSubagentContext(env, context),
      delegate: payload => host.invokeSubagent(payload, context), ...overrides,
    });
  };
  const row = () => db.prepare('SELECT * FROM b_intents WHERE id = ?').get(id);
  return { db, id, dispatch, exec, row };
}

const activation = { isError: false, value: { kind: 'activation', name: 'fixture-child' } };
const batch = (callId, result = activation) => ({ results: [{ callId, result }], additionalContexts: [], concluded: false });

test('根注册表批次：工具和命令都只派一次，沿用 agent、signal 和本轮 toolStep', async (t) => {
  for (const modelStep of [true, false]) {
    const { id, dispatch, exec, row } = fixture(t);
    if (modelStep) exec.toolStep = { declares() {} };
    const calls = [];
    const tools = {
      // 工具入口即使只拿到 execute 和步骤也须走批次；命令入口没有步骤。
      ...(!modelStep ? { setRoot() { assert.fail('不得改写宿主根注册表'); } } : {}),
      async execute(input) {
        calls.push(input);
        return batch(input.calls[0].id);
      },
    };
    const r = await dispatch(tools);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.child, null, 'activation.name 不是会话 id');
    assert.equal(row().state, 'delegated');
    assert.equal(row().child_session_id, null);
    assert.ok(row().submit_token);
    assert.equal((await dispatch(tools)).ok, false);
    assert.equal(calls.length, 1);
    const [input] = calls;
    assert.equal(input.agent, exec.agent);
    assert.equal(input.signal, exec.signal);
    assert.equal(input.toolStep, exec.toolStep);
    assert.deepEqual(Object.keys(input).sort(), modelStep ? ['agent', 'calls', 'signal', 'toolStep'] : ['agent', 'calls', 'signal']);
    assert.equal(input.calls.length, 1);
    const [block] = input.calls;
    assert.equal(block.type, 'tool-call');
    assert.equal(block.name, 'subagent');
    assert.match(block.id, /^mind-delegate-/);
    const args = JSON.parse(block.arguments);
    assert.deepEqual(Object.keys(args).sort(), ['description', 'prompt']);
    assert.ok(args.prompt.includes(id) && args.prompt.includes(row().submit_token));
  }
});

test('当前批次缺调用环境或已取消：不派单，不预占任务', async (t) => {
  const { dispatch, exec, row } = fixture(t);
  let calls = 0;
  const tools = { setRoot() {}, async execute() { calls++; } };
  for (const context of [{ agent: exec.agent }, { signal: exec.signal }, { ...exec, signal: AbortSignal.abort() }]) {
    const r = await dispatch(tools, { exec: context });
    assert.equal(r.ok, false);
    assert.equal(row().state, 'open');
    assert.equal(row().submit_token, null);
    assert.equal(row().seat_id, null);
  }
  assert.equal(calls, 0);
});

const batchError = partial => Object.assign(new Error('Tool batch execution failed'), {
  name: 'ToolBatchExecutionError', partial,
});

test('当前批次拒绝、抛错、错配或无效成功均不能当成已启动，也不换协议重试', async (t) => {
  for (const [reply, expected] of [
    [() => { throw batchError({ results: [] }); }, /Tool batch execution failed/],
    [() => { throw batchError(batch('not-mine')); }, /回执形状不可靠/],
    [id => batch(id, { isError: true, error: { message: 'denied' } }), /denied/],
    [() => batch('not-mine'), /回执形状不可靠/],
    [id => ({ results: [...batch(id).results, ...batch(id).results] }), /回执形状不可靠/],
    [id => batch(id, { value: activation.value }), /未返回可靠成功/],
    [id => batch(id, { isError: false, value: { kind: 'activation', name: '' } }), /缺少有效的 activation/],
    [id => batch(id, { isError: false, value: { kind: 'other', name: 'ignored' } }), /缺少有效的 activation/],
  ]) {
    const { dispatch, row } = fixture(t);
    let calls = 0;
    const r = await dispatch({ setRoot() {}, async execute(input) { calls++; return reply(input.calls[0].id); } });
    assert.equal(calls, 1);
    assert.equal(r.ok, false);
    assert.equal(row().state, 'open');
    assert.equal(row().submit_token, null);
    assert.match(row().last_error, expected);
  }
});

test('ToolBatchExecutionError.partial 已提交本次 activation 时不可回滚后再派', async (t) => {
  const { dispatch, row } = fixture(t);
  let calls = 0;
  const tools = {
    setRoot() {},
    async execute(input) {
      calls++;
      throw batchError(batch(input.calls[0].id));
    },
  };
  assert.equal((await dispatch(tools)).woken, true);
  assert.equal(row().state, 'delegated');
  assert.ok(row().submit_token);
  assert.equal((await dispatch(tools)).ok, false);
  assert.equal(calls, 1);
});

test('另一调用抢先占用 open 任务后，不得再进入宿主派单', async (t) => {
  const { db, id, dispatch, row } = fixture(t);
  let calls = 0;
  const r = await dispatch({ setRoot() {}, async execute() { calls++; } }, {
    makeToken() {
      db.prepare("UPDATE b_intents SET state='delegated', submit_token='winner' WHERE id=?").run(id);
      return 'loser';
    },
  });
  assert.equal(r.ok, false);
  assert.equal(calls, 0);
  assert.equal(row().submit_token, 'winner');
});

// 在 Desktop 的 Electron Node 模式单独运行本文件时，再过真实 SDK 的批处理和步骤准入。
// 全新内存容器只注册占位工具，既不连接运行中的 Host，也没有可创建子代理的 provider。
if (process.versions.electron && process.env.DSH_INSTALL_DIR) {
  test('离线 SDK：真实 ToolsService 只执行当前 ToolStep 声明的占位工具', async (t) => {
    const require = createRequire(import.meta.url);
    const sdk = name => require(require.resolve(`@deepseek-ai/${name}`, { paths: [process.env.DSH_INSTALL_DIR] }));
    const { Context } = sdk('cordis');
    const { ToolsService, defineTool } = sdk('dsh-tools');
    const { NativeToolRegistry, ToolStep } = sdk('dsh-tools/pipeline');
    const ctx = new Context();
    ctx.provide('systemPrompt');
    ctx.set('systemPrompt', { tools() {} });
    const tools = new ToolsService(ctx);
    tools.setRoot(new NativeToolRegistry());
    const { dispatch, exec } = fixture(t);
    exec.toolStep = ToolStep.capture(tools, exec.agent);
    let calls = 0;
    tools.register(defineTool({
      name: 'subagent', description: 'fixture',
      parameters: { description: { type: 'string', required: true }, prompt: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          kind: { type: 'string', const: 'activation', required: true }, name: { type: 'string', required: true },
        } },
        render: () => [{ type: 'text', text: 'fixture' }],
      },
      async execute(args, inner) {
        calls++;
        assert.equal(inner.agent, exec.agent);
        assert.equal(inner.toolStep, exec.toolStep);
        inner.signal.throwIfAborted();
        assert.match(args.prompt, /org bind/);
        return activation.value;
      },
    }));
    const denied = await dispatch(ctx.get('tools'));
    assert.equal(denied.ok, false, '不允许绕过还未声明工具的旧步骤');
    assert.match(denied.reason, /unknown tool.*subagent/i);
    assert.equal(calls, 0);
    exec.toolStep = ToolStep.capture(tools, exec.agent);
    const started = await dispatch(ctx.get('tools'));
    assert.equal(started.ok, true, started.reason);
    assert.equal(calls, 1);
  });
}
