/**
 * 群聊桥接模块（src/host/group-bridge.js）纯内存单测：
 * startSession / continueSession / selectModel / interrupt / isBusy 参数与归一化，
 * 以及 subscribe 的轮次文本追踪、eventSeq 去重、按句柄 WeakSet 的 guard 安装与失败撤回、
 * settled 精确撤回（绝不 clear）与幂等 dispose。全部使用合成 id 与内存对象。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGroupBridge } from '../src/host/group-bridge.js';

function makeBus({ nonFunctionDisposer = false } = {}) {
  const listeners = new Map();
  const removedEvents = [];
  const on = (event, fn, options) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    if (options?.prepend) listeners.set(event, new Set([fn, ...listeners.get(event)]));
    else listeners.get(event).add(fn);
    if (nonFunctionDisposer) return undefined;
    return () => {
      listeners.get(event)?.delete(fn);
      removedEvents.push(event);
    };
  };
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  return {
    on,
    emit,
    preStep: (payload, next) => {
      const handlers = [...(listeners.get('agent/pre-step') ?? [])];
      return handlers.reduceRight((dispatch, handle) => () => handle(payload, dispatch), next)();
    },
    removedEvents,
    count: (event) => listeners.get(event)?.size ?? 0,
  };
}

function makeRoot(id = 'p-a', headerExtra = {}) {
  return { id, session: { id, header: { id, ...headerExtra } } };
}

function makeAgentFixture(id = 's-1', inboxExtra = {}) {
  const removedIds = [];
  const inbox = {
    remove(messageId) {
      removedIds.push(messageId);
      return true;
    },
    ...inboxExtra,
  };
  const agent = { id: `${id}-handle`, session: { id }, inbox };
  return { agent, removedIds };
}

function setup({ services = {}, getService, installGuard, childBusy, nonFunctionDisposer } = {}) {
  const bus = makeBus({ nonFunctionDisposer });
  const guardCalls = [];
  const recordingInstallGuard = (agent, policy) => {
    guardCalls.push({ agent, policy });
    return installGuard ? installGuard(agent, policy) : () => {};
  };
  const bridge = createGroupBridge({
    getService: getService ?? ((name) => services[name]),
    on: bus.on,
    installGuard: recordingInstallGuard,
    childBusy: childBusy ?? (() => undefined),
  });
  return { bridge, bus, guardCalls };
}

test('group-bridge 指定根会话已离线时不能改用其他空闲窗口', () => {
  const root = makeRoot('other');
  const { bridge } = setup({ services: { agents: { list: () => [root], get: id => id === 'other' ? root : null } } });
  assert.equal(bridge.resolveRootSessionId('offline'), null);
  assert.equal(bridge.resolveRootSessionId('other'), 'other');
});

test('group-bridge 插件热重载给现存执行者恢复通信限制，不影响普通会话', () => {
  const work = makeAgentFixture('work').agent;
  const other = makeAgentFixture('ordinary').agent;
  const bus = makeBus();
  const installed = [];
  let released = 0;
  const bridge = createGroupBridge({ on: bus.on, listAgents: () => [other, work],
    installGuard(agent, policy) { installed.push([agent, policy]); return () => { released++; }; } });
  const dispose = bridge.subscribe({ isWorkSession: id => id === 'work' });
  bus.emit('agent/created', { agent: work });
  assert.equal(installed.length, 1);
  assert.equal(installed[0][0], work);
  assert.match(installed[0][1]({ name: 'send_message' }), /项目群/);
  assert.equal(installed[0][1]({ name: 'write' }), undefined);
  dispose();
  assert.equal(released, 1);
});

test('group-bridge rootAgent：仅返回带 session.header 且非 subagent 的活根 Agent，异常安全归 null', () => {
  const root = makeRoot('p-a');
  const sub = makeRoot('s-1', { origin: 'subagent' });
  const noHeader = { session: {} };
  const live = { 'p-a': root, 's-1': sub, 'p-nohdr': noHeader };
  const { bridge } = setup({ services: { agents: { get: (id) => live[id] } } });

  assert.equal(bridge.rootAgent('p-a'), root);
  assert.equal(bridge.rootAgent('s-1'), null);
  assert.equal(bridge.rootAgent('p-nohdr'), null);
  assert.equal(bridge.rootAgent('p-missing'), null);

  const { bridge: throwingGet } = setup({
    services: { agents: { get() { throw new Error('agents store down'); } } },
  });
  assert.equal(throwingGet.rootAgent('p-a'), null);

  const { bridge: throwingService } = setup({ getService() { throw new Error('ctx down'); } });
  assert.equal(throwingService.rootAgent('p-a'), null);

  const headerThrows = { session: { get header() { throw new Error('header down'); } } };
  const { bridge: headerErr } = setup({ services: { agents: { get: () => headerThrows } } });
  assert.equal(headerErr.rootAgent('p-a'), null);
});

test('group-bridge startSession：默认 UUID childId、caller 投递、文本块 prompt 与默认 signal，空 model 不带 agentOptions', async () => {
  const root = makeRoot('p-a');
  const calls = [];
  const subagents = {
    startActivation(payload) {
      calls.push({ self: this, payload });
      return {
        childId: payload.childId,
        name: 'child-name',
        messageId: 'msg-1',
        result: Promise.resolve({
          output: [{ type: 'text', text: '第一段' }, { type: 'reasoning', text: '不取' }, { type: 'text', text: '第二段' }],
          stopReason: 'completed',
          diagnostic: 'diag-ok',
        }),
      };
    },
  };
  const { bridge } = setup({ services: { agents: { get: () => root }, subagents } });

  const out = await bridge.startSession({ parentSessionId: 'p-a', label: '群聊甲', text: '开场' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].self, subagents, 'startActivation 保留 subagents 作为 this');
  const payload = calls[0].payload;
  assert.equal(payload.provider, 'spawn');
  assert.equal(payload.delivery, 'caller');
  assert.equal(payload.childId, out.childId);
  assert.match(out.childId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(payload.label, '群聊甲');
  assert.equal(payload.parent, root);
  assert.deepEqual(payload.prompt, [{ type: 'text', text: '开场' }]);
  assert.ok(payload.signal instanceof AbortSignal);
  assert.equal(payload.signal.aborted, false);
  assert.equal('agentOptions' in payload, false, 'model 未传时不组装 agentOptions');

  assert.deepEqual(await out.result, { text: '第一段第二段', stopReason: 'completed', diagnostic: 'diag-ok' });

  const out2 = await bridge.startSession({ parentSessionId: 'p-a', text: 42, model: { provider: '', model: null, reasoningEffort: '' } });
  assert.equal('agentOptions' in calls[1].payload, false, '字段全为空时不带 agentOptions');
  assert.deepEqual(calls[1].payload.prompt, [{ type: 'text', text: '42' }]);
  await out2.result;
});

test('group-bridge startSession：显式 childId/signal、agentOptions camelCase 非空筛选，且不调用 deliverPrompt', async () => {
  const root = makeRoot('p-a');
  const signal = new AbortController().signal;
  const seen = [];
  let deliverPromptCalls = 0;
  const subagents = {
    deliverPrompt() { deliverPromptCalls += 1; throw new Error('deliverPrompt must not be used'); },
    startActivation(payload) {
      seen.push(payload);
      return {
        childId: payload.childId,
        result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
      };
    },
  };
  const { bridge } = setup({ services: { agents: { get: () => root }, subagents } });

  const model = { provider: 'prov-x', model: 'model-y', reasoningEffort: 'low', reasoning_effort: 'high', extra: 1 };
  const out = await bridge.startSession({
    parentSessionId: 'p-a', childId: 's-fixed', label: '指定席', text: '你好', model, signal,
  });
  assert.equal(out.childId, 's-fixed');
  assert.deepEqual(seen[0].agentOptions, { provider: 'prov-x', model: 'model-y', reasoningEffort: 'low' });
  assert.equal(seen[0].signal, signal);
  assert.equal(seen[0].childId, 's-fixed');
  assert.equal(model.extra, 1, '不改写调用方 model 对象');

  const partial = await bridge.startSession({ parentSessionId: 'p-a', text: 't', model: { reasoningEffort: 'high' } });
  assert.deepEqual(seen[1].agentOptions, { reasoningEffort: 'high' });
  await partial.result;
  assert.deepEqual(await out.result, { text: 'ok', stopReason: 'completed', diagnostic: undefined });
  assert.equal(deliverPromptCalls, 0);
});

test('group-bridge startSession：act.result reject 归一为 error 普通对象不 reject，输出缺失也安全', async () => {
  const root = makeRoot('p-a');
  const longMsg = `故障-${'x'.repeat(300)}`;
  const factories = [
    () => Promise.reject(new Error(longMsg)),
    () => Promise.reject('纯字符串拒绝'),
    () => Promise.resolve({ stopReason: 'completed' }),
  ];
  let idx = 0;
  const subagents = {
    startActivation(payload) {
      const result = factories[idx++]();
      return { childId: payload.childId, result };
    },
  };
  const { bridge } = setup({ services: { agents: { get: () => root }, subagents } });

  const first = await (await bridge.startSession({ parentSessionId: 'p-a', text: 'a' })).result;
  assert.deepEqual(first, { text: '', stopReason: 'error', diagnostic: longMsg.slice(0, 200) });
  assert.equal(first.diagnostic.length, 200);

  const second = await (await bridge.startSession({ parentSessionId: 'p-a', text: 'b' })).result;
  assert.deepEqual(second, { text: '', stopReason: 'error', diagnostic: '纯字符串拒绝' });

  const third = await (await bridge.startSession({ parentSessionId: 'p-a', text: 'c' })).result;
  assert.equal(third.text, '');
  assert.equal(third.stopReason, 'completed');
});

test('group-bridge startSession：非根/不存在/无 header 父会话抛中文错且不调用 startActivation', async () => {
  const startCalls = [];
  const subagents = {
    startActivation(payload) { startCalls.push(payload); return { childId: payload.childId, result: Promise.resolve({}) }; },
  };
  const live = {
    's-sub': makeRoot('s-sub', { origin: 'subagent' }),
    'p-nohdr': { session: {} },
  };
  const { bridge } = setup({ services: { agents: { get: (id) => live[id] }, subagents } });

  for (const parentSessionId of ['s-sub', 'p-missing', 'p-nohdr']) {
    await assert.rejects(
      bridge.startSession({ parentSessionId, text: 'hi' }),
      /父会话.*根会话/,
      `${parentSessionId} 应抛中文根会话错误`,
    );
  }
  assert.equal(startCalls.length, 0, '父会话不合法时绝不调用 startActivation');

  const { bridge: noSvc } = setup({ services: { agents: { get: () => makeRoot('p-a') }, subagents: {} } });
  await assert.rejects(noSvc.startSession({ parentSessionId: 'p-a', text: 'hi' }), /subagents\.startActivation/);
});

test('group-bridge continueSession：delivery queue、requestId、signal 与 messageId 归一', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  let mode = 'obj';
  const subagents = {
    async prompt(payload, sig) {
      calls.push({ self: this, payload, sig });
      if (mode === 'str') return 'msg-str-1';
      if (mode === 'empty') return {};
      return { messageId: 'msg-1' };
    },
  };
  const { bridge } = setup({ services: { subagents } });

  assert.deepEqual(await bridge.continueSession({ childId: 's-1', text: '续聊内容', requestId: 'req-7', signal }), { messageId: 'msg-1' });
  assert.equal(calls[0].self, subagents);
  assert.deepEqual(calls[0].payload, {
    childSessionId: 's-1',
    delivery: 'queue',
    content: [{ type: 'text', text: '续聊内容' }],
    requestId: 'req-7',
  });
  assert.equal(calls[0].sig, signal);

  const autoReq = await bridge.continueSession({ childId: 's-1', text: '再来一条' });
  assert.deepEqual(autoReq, { messageId: 'msg-1' });
  assert.equal(typeof calls[1].payload.requestId, 'string');
  assert.ok(calls[1].payload.requestId.length > 0);
  assert.ok(calls[1].sig instanceof AbortSignal);

  mode = 'str';
  assert.deepEqual(await bridge.continueSession({ childId: 's-1', text: 't', requestId: 'r' }), { messageId: 'msg-str-1' });
  mode = 'empty';
  assert.deepEqual(await bridge.continueSession({ childId: 's-1', text: 't' }), { messageId: null });
});

test('group-bridge continueSession：subagents.prompt 缺失时抛中文可读错误', async () => {
  for (const services of [{ subagents: {} }, { subagents: { prompt: 'not-fn' } }, {}]) {
    const { bridge } = setup({ services });
    await assert.rejects(bridge.continueSession({ childId: 's-1', text: 'hi' }), /subagents.*prompt/);
  }
});

test('group-bridge selectModel / interrupt / isBusy：参数与返回值按要求透传', async () => {
  const selection = { provider: 'prov-2', model: 'm-2', reasoningEffort: 'low' };
  const selectionCalls = [];
  const interruptCalls = [];
  const busyCalls = [];
  const subagents = {
    selectModel(...args) { selectionCalls.push(args); return Promise.resolve(selection); },
    interrupt(...args) { interruptCalls.push(args); return undefined; },
  };
  const busyValues = [true, false, undefined];
  const { bridge } = setup({
    services: { subagents },
    childBusy(id) { busyCalls.push(id); return busyValues.shift(); },
  });

  const modelArg = { provider: 'prov-2', model: 'm-2', reasoningEffort: 'low' };
  const got = await bridge.selectModel('s-1', modelArg);
  assert.equal(got, selection, 'selectModel 结果原样返回');
  assert.equal(selectionCalls.length, 1);
  assert.equal(selectionCalls[0][0], 's-1');
  assert.equal(selectionCalls[0][1], modelArg);
  assert.deepEqual(selectionCalls[0][2], { kind: 'user' });
  assert.ok(selectionCalls[0][3] instanceof AbortSignal);

  bridge.interrupt('s-1');
  assert.deepEqual(interruptCalls, [['s-1', { kind: 'user' }]]);

  assert.equal(bridge.isBusy('s-1'), true);
  assert.equal(bridge.isBusy('s-1'), false);
  assert.equal(bridge.isBusy('s-1'), undefined);
  assert.deepEqual(busyCalls, ['s-1', 's-1', 's-1']);
});

test('group-bridge subscribe：turn/start 重置上轮文本，abort 的新轮 text 为空且错误字段齐全', () => {
  const { bridge, bus } = setup();
  const starts = [];
  const ends = [];
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-1',
    onTurnStart: (sid) => starts.push(sid),
    onTurnEnd: (info) => ends.push(info),
  });

  const session = { id: 'wrong-id', header: { id: 's-1' } };
  bus.emit('session/event', session, { type: 'turn/start', seq: 1 });
  bus.emit('session/event', session, {
    type: 'assistant/message',
    seq: 2,
    data: { message: { content: [{ type: 'text', text: '旧答案' }, { type: 'tool_use' }, { type: 'text', text: '末尾' }] } },
  });
  // 空 assistant 文本不覆盖已有非空文本
  bus.emit('session/event', session, { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: '' }] } } });
  bus.emit('session/event', session, { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } });

  assert.deepEqual(ends[0], {
    sessionId: 's-1', text: '旧答案末尾', reasonKind: 'completed', eventSeq: 4, errorCode: undefined, httpStatus: undefined,
  });

  bus.emit('session/event', session, { type: 'turn/start', seq: 5 });
  bus.emit('session/event', session, { type: 'turn/end', seq: 6, data: { reason: { kind: 'aborted' } } });

  assert.equal(ends.length, 2);
  assert.equal(ends[1].text, '', '新轮未产完整 assistant 消息就被 abort 时 text 必须为空');
  assert.equal(ends[1].reasonKind, 'aborted');
  assert.equal(ends[1].eventSeq, 6);
  assert.deepEqual(starts, ['s-1', 's-1']);

  bus.emit('session/event', session, { type: 'turn/start', seq: 7 });
  bus.emit('session/event', session, { type: 'assistant/message', seq: 8, data: { message: { content: [{ type: 'text', text: '半截' }] } } });
  bus.emit('session/event', session, {
    type: 'turn/end',
    seq: 9,
    data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: '限流' } } },
  });
  assert.equal(ends[2].text, '半截');
  assert.equal(ends[2].reasonKind, 'error');
  assert.equal(ends[2].errorCode, 'RATE_LIMIT');
  assert.equal(ends[2].httpStatus, 429);
  assert.deepEqual(Object.keys(ends[2]).sort(), ['errorCode', 'eventSeq', 'httpStatus', 'reasonKind', 'sessionId', 'text']);
});

test('group-bridge subscribe：turn/end 按 eventSeq 去重、非受管 sid 忽略、非数字 seq 不去重', () => {
  const { bridge, bus } = setup();
  const starts = [];
  const ends = [];
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-1',
    onTurnStart: (sid) => starts.push(sid),
    onTurnEnd: (info) => ends.push(info),
  });

  const managed = { header: { id: 's-1' } };
  const other = { id: 's-other', header: { id: 's-other' } };
  bus.emit('session/event', managed, { type: 'turn/end', seq: 10, data: { reason: { kind: 'completed' } } });
  bus.emit('session/event', managed, { type: 'turn/end', seq: 10, data: { reason: { kind: 'completed' } } });
  bus.emit('session/event', managed, { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } });
  assert.equal(ends.length, 1, '相同或更旧 eventSeq 的 turn/end 被忽略');

  bus.emit('session/event', managed, { type: 'turn/end', seq: 11, data: { reason: { kind: 'completed' } } });
  assert.equal(ends.length, 2);
  assert.equal(ends[1].eventSeq, 11);

  bus.emit('session/event', managed, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  assert.equal(ends.length, 3);
  assert.equal(ends[2].eventSeq, null);

  bus.emit('session/event', other, { type: 'turn/start', seq: 1 });
  bus.emit('session/event', other, { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'x' }] } } });
  bus.emit('session/event', other, { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } });
  assert.equal(starts.length, 0);
  assert.equal(ends.length, 3, '非受管会话完全忽略');
});

test('group-bridge subscribe：guard 按 agent 对象 WeakSet 去重，同 sessionId 冷恢复新句柄重新安装', () => {
  const policy = () => undefined;
  const policyArgs = [];
  const installed = [];
  const { bridge, bus } = setup({
    installGuard: (agent, p) => { installed.push({ agent, p }); return () => {}; },
  });
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-1',
    getGuardPolicy(sid, agent) { policyArgs.push([sid, agent]); return policy; },
  });

  const a1 = makeAgentFixture('s-1').agent;
  bus.emit('agent/created', { agent: a1 });
  bus.emit('agent/inbox/inserted', { agent: a1, message: { id: 'm-3' } });
  bus.emit('agent/inbox/inserted', { agent: a1, message: { id: 'm-4' } });
  assert.equal(installed.length, 1, '同一 agent 对象多次事件只装一次 guard');
  assert.equal(installed[0].agent, a1);
  assert.equal(installed[0].p, policy);
  assert.ok(policyArgs.some(([sid, agent]) => sid === 's-1' && agent === a1), 'getGuardPolicy 收到 (sid, agent)');

  const a2 = makeAgentFixture('s-1').agent;
  bus.emit('agent/inbox/inserted', { agent: a2, message: { id: 'm-5' } });
  assert.equal(installed.length, 2, '同 sessionId 的新 agent 对象（冷恢复）必须重新装 guard');
  assert.equal(installed[1].agent, a2);

  const a3 = makeAgentFixture('s-1').agent;
  bus.emit('agent/created', { agent: a3 });
  assert.equal(installed.length, 3);

  const other = makeAgentFixture('s-unmanaged').agent;
  bus.emit('agent/created', { agent: other });
  bus.emit('agent/inbox/inserted', { agent: other, message: { id: 'm-6' } });
  assert.equal(installed.length, 3, '非受管会话不装 guard');

  assert.equal(a1.session.id, a2.session.id);
  assert.notEqual(a1, a2);
});

test('group-bridge subscribe：getGuardPolicy 返回 null 时不装 guard 也不占用 WeakSet 去重位', () => {
  let policyNow = null;
  const policy = () => undefined;
  const { bridge, bus, guardCalls } = setup({
    installGuard: () => () => {},
  });
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-1',
    getGuardPolicy: () => policyNow,
  });

  const { agent } = makeAgentFixture('s-1');
  bus.emit('agent/inbox/inserted', { agent, message: { id: 'm-1' } });
  bus.emit('agent/created', { agent });
  assert.equal(guardCalls.length, 0, 'policy 为 null 时不安装');

  policyNow = policy;
  bus.emit('agent/inbox/inserted', { agent, message: { id: 'm-2' } });
  assert.equal(guardCalls.length, 1, '后续策略就绪后同一 agent 仍可安装');
});

test('group-bridge subscribe：settled 消息仅在受管 sender 且 shouldSuppressSettled 严格为 true 时 remove(id)', () => {
  const { bridge, bus } = setup();
  const suppressArgs = [];
  let suppressReturn = true;
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-child',
    shouldSuppressSettled(source, agent) { suppressArgs.push([source, agent]); return suppressReturn; },
    getGuardPolicy: () => null,
  });

  const { agent, removedIds } = makeAgentFixture('s-host-view');
  const source = { kind: 'subagent-settled', senderSessionId: 's-child' };
  bus.emit('agent/inbox/inserted', { agent, message: { id: 'm-settle-1', source } });
  assert.deepEqual(removedIds, ['m-settle-1']);
  assert.equal(suppressArgs.length, 1);
  assert.equal(suppressArgs[0][0], source);
  assert.equal(suppressArgs[0][1], agent);

  suppressReturn = false;
  bus.emit('agent/inbox/inserted', { agent, message: { id: 'm-settle-2', source } });
  assert.deepEqual(removedIds, ['m-settle-1'], 'shouldSuppressSettled false 时不删');

  suppressReturn = true;
  const foreignSource = { kind: 'subagent-settled', senderSessionId: 's-stranger' };
  bus.emit('agent/inbox/inserted', { agent, message: { id: 'm-settle-3', source: foreignSource } });
  assert.deepEqual(removedIds, ['m-settle-1'], 'senderSessionId 非受管时不删');

  const normalSource = { kind: 'user', senderSessionId: 's-child' };
  bus.emit('agent/inbox/inserted', { agent, message: { id: 'm-normal', source: normalSource } });
  assert.deepEqual(removedIds, ['m-settle-1'], '用户消息不删');
  bus.emit('agent/inbox/inserted', { agent, message: { id: 'private', source: { ...source, kind: 'agent-message' } } });
  assert.deepEqual(removedIds, ['m-settle-1', 'private'], '群发言会话也不能通过代理私信唤醒父会话');
});

test('group-bridge subscribe：inbox.remove 不存在时绝不调用 inbox.clear()', () => {
  const { bridge, bus } = setup();
  let clearCalls = 0;
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-child',
    shouldSuppressSettled: () => true,
    getGuardPolicy: () => null,
  });

  const agent = {
    session: { id: 's-host-view' },
    inbox: { clear() { clearCalls += 1; } },
  };
  assert.doesNotThrow(() => {
    bus.emit('agent/inbox/inserted', {
      agent,
      message: { id: 'm-settle-x', source: { kind: 'subagent-settled', senderSessionId: 's-child' } },
    });
  });
  assert.equal(clearCalls, 0, '即使 message 满足抑制条件且无 remove，也绝不清空 inbox');
});

test('group-bridge subscribe：installGuard 抛错时撤回当前消息、释放 WeakSet 并回调 onGuardError，后续可重试', () => {
  let failNext = true;
  let installedCount = 0;
  const errors = [];
  const { bridge, bus } = setup({
    installGuard() {
      if (failNext) throw new Error('guard-install-boom');
      installedCount += 1;
      return () => {};
    },
  });
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-1',
    getGuardPolicy: () => () => undefined,
    onGuardError: (sid, err) => errors.push([sid, err]),
  });

  const { agent, removedIds } = makeAgentFixture('s-1');
  assert.doesNotThrow(() => {
    bus.emit('agent/inbox/inserted', { agent, message: { id: 'm-danger-1' } });
  });
  assert.deepEqual(removedIds, ['m-danger-1'], '装 guard 失败时立刻撤回当前 inbox 消息防裸跑');
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], 's-1');
  assert.equal(errors[0][1].message, 'guard-install-boom');

  failNext = false;
  bus.emit('agent/inbox/inserted', { agent, message: { id: 'm-ok-2' } });
  assert.equal(installedCount, 1, '失败后从 WeakSet 移除，同句柄下一次事件能重试安装成功');
  assert.deepEqual(removedIds, ['m-danger-1'], '安装成功后不再撤回新消息');

  // onGuardError 自身抛错、agent.inbox.remove 自身抛错也都不向事件总线外抛
  const bus2 = makeBus();
  const bridge2 = createGroupBridge({
    getService: () => undefined,
    on: bus2.on,
    installGuard() { throw new Error('always-bad'); },
    childBusy: () => false,
  });
  bridge2.subscribe({
    isManagedSession: () => true,
    getGuardPolicy: () => () => undefined,
    onGuardError() { throw new Error('callback-also-bad'); },
  });
  const badAgent = {
    session: { id: 's-9' },
    inbox: { remove() { throw new Error('remove-bad'); } },
  };
  assert.doesNotThrow(() => {
    bus2.emit('agent/inbox/inserted', { agent: badAgent, message: { id: 'm-z' } });
    bus2.emit('agent/created', { agent: badAgent });
  });
});

test('group-bridge subscribe：agent/created 装 guard 失败同样回调 onGuardError 且不抛总线', () => {
  const errors = [];
  const { bridge, bus } = setup({
    installGuard() { throw new Error('created-guard-fail'); },
  });
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-1',
    getGuardPolicy: () => () => undefined,
    onGuardError: (sid, err) => errors.push([sid, err.message]),
  });
  const { agent } = makeAgentFixture('s-1');
  assert.doesNotThrow(() => bus.emit('agent/created', { agent }));
  assert.deepEqual(errors, [['s-1', 'created-guard-fail']]);
});

test('group-bridge subscribe：dispose 注销订阅、调用 guard disposer、清空内部状态且幂等', () => {
  let guardDisposed = 0;
  const { bridge, bus, guardCalls } = setup({
    installGuard() { return () => { guardDisposed += 1; }; },
  });
  const ends = [];
  const starts = [];
  const dispose = bridge.subscribe({
    isManagedSession: (sid) => sid === 's-1',
    getGuardPolicy: () => () => undefined,
    onTurnStart: (sid) => starts.push(sid),
    onTurnEnd: (info) => ends.push(info),
  });

  const { agent } = makeAgentFixture('s-1');
  bus.emit('agent/created', { agent });
  bus.emit('session/event', { header: { id: 's-1' } }, { type: 'turn/start', seq: 1 });
  bus.emit('session/event', { header: { id: 's-1' } }, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } });
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(guardCalls.length, 1);

  bus.emit('agent/disposed', { agent });
  bus.emit('agent/disposed', { agent });
  assert.equal(guardDisposed, 1, '单个句柄释放不等整个插件卸载');
  dispose();
  assert.equal(guardDisposed, 1, 'dispose 时清理已安装的 guard disposer');
  assert.deepEqual(bus.removedEvents.sort(), ['agent/created', 'agent/disposed', 'agent/inbox/inserted', 'agent/pre-step', 'session/event']);

  dispose();
  dispose();
  assert.equal(guardDisposed, 1, 'dispose 幂等，不重复调用 guard disposer');

  bus.emit('session/event', { header: { id: 's-1' } }, { type: 'turn/start', seq: 3 });
  bus.emit('session/event', { header: { id: 's-1' } }, { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } });
  bus.emit('agent/created', { agent: makeAgentFixture('s-1').agent });
  bus.emit('agent/inbox/inserted', { agent: makeAgentFixture('s-1').agent, message: { id: 'm-after' } });
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(guardCalls.length, 1, 'dispose 后事件不再触发回调');
});

test('group-bridge subscribe：on 不返回函数 disposer 时 dispose 仍阻断回调且幂等不抛', () => {
  const { bridge, bus, guardCalls } = setup({ nonFunctionDisposer: true });
  const ends = [];
  const dispose = bridge.subscribe({
    isManagedSession: () => true,
    getGuardPolicy: () => () => undefined,
    onTurnEnd: (info) => ends.push(info),
  });

  dispose();
  assert.doesNotThrow(() => dispose());
  assert.doesNotThrow(() => {
    bus.emit('session/event', { id: 's-1' }, { type: 'turn/end', seq: 1, data: { reason: { kind: 'completed' } } });
    bus.emit('agent/inbox/inserted', { agent: makeAgentFixture('s-1').agent, message: { id: 'm-1' } });
  });
  assert.equal(ends.length, 0);
  assert.equal(guardCalls.length, 0);
});

test('group-bridge subscribe：观察回调抛错与畸形宿主对象均不向事件总线外抛', () => {
  const { bridge, bus } = setup();
  bridge.subscribe({
    isManagedSession: (sid) => sid === 's-1',
    onTurnStart() { throw new Error('observer-boom'); },
    onTurnEnd() { throw new Error('end-boom'); },
  });
  const evilSession = { get header() { throw new Error('header-boom'); } };
  assert.doesNotThrow(() => {
    bus.emit('session/event', evilSession, { type: 'turn/start' });
    bus.emit('session/event', { id: 's-1' }, { type: 'turn/start' });
    bus.emit('session/event', { id: 's-1' }, { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } });
    bus.emit('session/event', null, null);
    bus.emit('agent/created', null);
    bus.emit('agent/inbox/inserted', undefined);
  });
});

test('group-bridge subscribe：model/selection 记录的模型随 turn/end 上报给引擎', () => {
  const { bridge, bus } = setup({});
  const seen = [];
  bridge.subscribe({ isManagedSession: (sid) => sid === 's-model', onTurnEnd: (e) => seen.push(e) });
  bus.emit('session/event', { header: { id: 's-model' } }, { type: 'model/selection', seq: 1, data: { provider: 'prov-z', model: 'model-z', reasoningEffort: 'high' } });
  bus.emit('session/event', { header: { id: 's-model' } }, { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '你好' }] } } });
  bus.emit('session/event', { header: { id: 's-model' } }, { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].model, { provider: 'prov-z', model: 'model-z', reasoningEffort: 'high' });
});

function setupWake() {
  const { bridge, bus } = setup();
  let phase = 'idle';
  const dispose = bridge.subscribe({
    isManagedSession: id => id === 'room',
    isWorkSession: id => id === 'work',
    shouldSuppressSettled: () => true,
  });
  const inbox = { nextStep: [], nextTurn: [], remove(id) {
    for (const queue of [this.nextStep, this.nextTurn]) {
      const index = queue?.findIndex(m => m.id === id) ?? -1;
      if (index >= 0) { queue.splice(index, 1); return true; }
    }
    return false;
  } };
  const agent = { ...makeRoot(), get status() { return phase; }, inbox };
  const insert = (senderSessionId = 'room', kind = 'subagent-settled') => {
    const message = { id: 'notice', source: { kind, senderSessionId } };
    (inbox.nextTurn ?? inbox.nextStep).push(message);
    bus.emit('agent/inbox/inserted', { agent, message });
  };
  const start = (turn = 3) => bus.emit('session/event', agent.session, { type: 'turn/start', data: { turn } });
  const context = { kind: 'enter', messages: ['runtime-context', 'ptc-mode', 'time-context'].map(kind => ({ source: { kind } })) };
  const step = (overrides, next = async () => context) =>
    bus.preStep({ agent, turn: 3, step: 1, messages: [], ...overrides }, next);
  return { insert, start, step, agent, context, dispose, running() { phase = 'running'; } };
}

test('群聊回执撤回后，宿主同步唤起的空首步仅含环境信息时不进入模型', async () => {
  for (const sender of ['room', 'work']) {
    const h = setupWake();
    h.insert(sender);
    h.start();
    // 宿主在 turn/start 与 pre-step 之间异步组装提示词。
    await Promise.resolve();
    let calls = 0;
    const result = await h.step({}, async () => { calls++; return h.context; });
    assert.equal(calls, 1);
    assert.deepEqual(result, { kind: 'enter', messages: [] });
    assert.equal(h.context.messages.length, 3, '不修改下游决定');
    assert.equal(await h.step(), h.context, '同一标记只用一次');
  }
});

test('群聊撤回不影响其它句柄、下一轮、忙碌中、撤回失败和没有同步唤醒的插入', async () => {
  for (const variant of ['other', 'running', 'failed', 'queued', 'subagent', 'expired', 'turn', 'step', 'newHandle', 'noStart', 'missingQueue']) {
    const h = setupWake();
    if (variant === 'running') h.running();
    if (variant === 'failed') h.agent.inbox.remove = () => false;
    if (variant === 'missingQueue') delete h.agent.inbox.nextTurn;
    if (variant === 'queued') h.agent.inbox.nextStep.push({ id: 'pending' });
    if (variant === 'subagent') h.agent.session.header.origin = 'subagent';
    h.insert(variant === 'other' ? 'unmanaged' : 'room');
    h.running();
    h.agent.inbox.nextStep.length = 0;
    if (variant === 'expired') await Promise.resolve();
    if (variant !== 'noStart') h.start();
    const overrides = variant === 'turn' ? { turn: 4 } : variant === 'step' ? { step: 2 }
      : variant === 'newHandle' ? { agent: { ...h.agent } } : {};
    assert.equal(await h.step(overrides), h.context, variant);
  }
});

test('群聊撤回遇到已领取消息、外部注入、守卫拒绝、取消、排队新输入或卸载，保留宿主决定', async () => {
  const user = { source: { kind: 'user' } };
  for (const variant of ['claimed', 'injected', 'unknown', 'reject', 'abort', 'nextTurn', 'nextStep', 'dispose', 'newSeries', 'empty']) {
    const h = setupWake();
    h.insert();
    h.start();
    const controller = new AbortController();
    const decision = variant === 'reject' ? { kind: 'reject' } : h.context;
    if (variant === 'injected') decision.messages.push(user);
    if (variant === 'unknown') decision.messages.push({ source: { kind: 'other-plugin' } });
    if (variant === 'newSeries') decision.startsRequestSeries = true;
    if (variant === 'empty') decision.messages = [];
    const result = await h.step({ messages: variant === 'claimed' ? [user] : [], signal: controller.signal }, async () => {
      await Promise.resolve();
      if (variant === 'abort') controller.abort();
      if (variant === 'nextTurn' || variant === 'nextStep') h.agent.inbox[variant].push(user);
      if (variant === 'dispose') h.dispose();
      return decision;
    });
    assert.equal(result, decision, variant);
    if (variant === 'nextTurn' || variant === 'nextStep') assert.deepEqual(h.agent.inbox[variant], [user]);
  }
});

test('真实队列出队与多监听首步：群单空唤醒不进模型，用户消息和普通代理仍各进一次', async () => {
  const { bridge, bus } = setup();
  const queue = [];
  const inbox = { nextStep: [], nextTurn: queue, remove(id) {
    const index = queue.findIndex(m => m.id === id);
    return index >= 0 && queue.splice(index, 1).length === 1;
  } };
  let phase = 'idle', turns = 0, downstream = 0;
  const calls = [];
  const agent = { ...makeRoot(), get status() { return phase; }, inbox };
  for (const kind of ['skill-catalog','agent-instructions']) {
    bus.on('agent/pre-step', async (_, next) => {
      downstream++;
      const decision = await next();
      return { ...decision, messages: [{ source: { kind } }, ...decision.messages] };
    });
  }
  bridge.subscribe({ isWorkSession: sid => sid === 'worker' });
  async function send(kind, senderSessionId) {
    const message = { id: ++turns, source: { kind, senderSessionId } };
    queue.push(message);
    bus.emit('agent/inbox/inserted', { agent, message });
    phase = 'running';
    bus.emit('session/event', agent.session, { type: 'turn/start', data: { turn: turns } });
    const messages = queue.splice(0);
    const decision = await bus.preStep({ agent, messages, turn: turns, step: 1 }, async () => ({ kind: 'enter', messages }));
    if (decision.kind === 'enter' && decision.messages.length) calls.push(decision.messages.at(-1).source.kind);
    bus.emit('session/event', agent.session, { type: 'turn/end' });
    phase = 'idle';
  }
  await send('subagent-settled', 'worker');
  await send('agent-message', 'worker');
  assert.deepEqual(calls, []);
  assert.equal(downstream, 4);
  await send('user', 'worker');
  await send('agent-message', 'ordinary');
  assert.deepEqual(calls, ['user', 'agent-message']);
});
