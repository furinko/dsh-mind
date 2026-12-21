/**
 * P3 宿主边界收口回归：
 * A. 适配器新增能力逐项单测：getService / on / inject / registerRoutes /
 *    installAgentGuard / agentEffect / pendingInboxMessages / withdrawInboxMessage。
 * B. 静态不变式：raw Cordis ctx 访问只在 src/host/**；index.js 只剩 apply(ctx) 接线；
 *    board.js / discussion-readonly.js 不接触宿主原始对象。
 * C. 隔离装配：生产入口覆盖看板双路由与降级、讨论只读 guard 的安装/放行/拒绝/
 *    释放/失败撤回/恢复、agents 注入恢复、session/event 与 skills/change。
 *
 * 全部使用内存对象与 %TEMP% 下的临时目录；不触碰真实数据根、真库与真实插件加载。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHostAdapter } from '../src/host/index.js';
import {
  discussionIntentFromMessage, discussionIntentFromPendingMessages, discussionReadOnlyGuard,
} from '../src/discussion-readonly.js';
import { apply } from '../src/index.js';
import { openIndex } from '../src/db.js';
import { formatPostCard } from '../src/posts.js';
import { configureEmbedder, getEmbedder, resetEmbedRuntime } from '../src/embed.js';

// ════════════════════════════════════════════════════════════════════
// A. 适配器新增能力单测
// ════════════════════════════════════════════════════════════════════

test('host-p3 getService：现场软取保留 this，缺失/抛错归一 undefined，晚到与替换不缓存', () => {
  const calls = [];
  const first = { version: 1 };
  const second = { version: 2 };
  const services = { skills: undefined };
  const ctx = {
    get(name) { calls.push({ name, self: this }); return services[name]; },
  };
  const host = createHostAdapter(ctx);
  const { getService } = host;

  assert.equal(getService('skills'), undefined, '服务缺失返回 undefined');
  services.skills = first;
  assert.equal(getService('skills'), first, '晚到的服务下一次即可见');
  services.skills = second;
  assert.equal(getService('skills'), second, '替换后的服务立即可见，不缓存旧对象');
  services.skills = undefined;
  assert.equal(getService('skills'), undefined, '消失后不残留旧引用');
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => call.name === 'skills' && call.self === ctx), '每次现场读取且保留 ctx 作为 this');

  // get 抛错一次后恢复：错误归一 undefined，下一次仍现场读取成功。
  let attempts = 0;
  const flaky = createHostAdapter({
    get(name) {
      attempts += 1;
      if (attempts === 1) throw new Error(`cannot get ${name} without inject`);
      return first;
    },
  });
  assert.equal(flaky.getService('tools'), undefined);
  assert.equal(flaky.getService('tools'), first);
  assert.equal(attempts, 2);

  // get 缺失 / 非函数 / getter 自身抛错 / ctx 缺失：一律 undefined 且不抛。
  for (const broken of [undefined, null, {}, { get: null }, { get: 'nope' }, { get get() { throw new Error('getter down'); } }]) {
    const h = createHostAdapter(broken);
    assert.doesNotThrow(() => assert.equal(h.getService('skills'), undefined));
  }

  // 适配器创建后宿主才装上 get：动态读取，不缓存「没有 get」。
  const lateCtx = {};
  const lateHost = createHostAdapter(lateCtx);
  assert.equal(lateHost.getService('skills'), undefined);
  lateCtx.get = function get(name) { return name === 'skills' ? second : undefined; };
  assert.equal(lateHost.getService('skills'), second);

  assert.equal(host.get, undefined, '适配器不暴露名为 get 的原始口');
  assert.equal(host.ctx, undefined, '适配器不暴露 raw ctx');
  assert.notEqual(getService, ctx.get);
});

test('host-p3 on：原样转发事件与处理器、保留 this 与返回值、不吞异常；缺失抛错、替换即时生效', () => {
  const delivered = [];
  const token = { disposer: true };
  const ctx = {
    on(event, handler) {
      delivered.push({ event, handler, self: this });
      return token;
    },
  };
  const host = createHostAdapter(ctx);
  const first = () => 'first';
  assert.equal(host.on('session/event', first), token, '原样返回宿主 on 的返回值');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].event, 'session/event');
  assert.equal(delivered[0].handler, first, '传同一函数引用，不包装');
  assert.equal(delivered[0].self, ctx, '保留 ctx 作为 this');

  const failure = new Error('handler exploded');
  const second = () => { throw failure; };
  assert.equal(host.on('skills/change', second), token);
  assert.throws(() => delivered[1].handler(), (e) => e === failure, 'adapter 不吞 handler 异常');
  host.on('agent/created', () => {});
  assert.deepEqual(delivered.map((x) => x.event), ['session/event', 'skills/change', 'agent/created'], '注册顺序保持调用顺序');

  const onFailure = new Error('on unavailable');
  assert.throws(() => createHostAdapter({ on() { throw onFailure; } }).on('x', first), (e) => e === onFailure, '宿主 on 抛错原样外传');
  for (const broken of [undefined, null, {}, { on: null }, { on: 'nope' }]) {
    assert.throws(() => createHostAdapter(broken).on('x', first), /事件订阅/, '缺 ctx.on 显式抛错，不静默丢订阅');
  }

  const lateCtx = {};
  const lateHost = createHostAdapter(lateCtx);
  assert.throws(() => lateHost.on('x', first), /事件订阅/);
  let generation = 0;
  lateCtx.on = function on(event, handler) { generation += 1; return `${event}:${generation}`; };
  assert.equal(lateHost.on('skills/change', first), 'skills/change:1');
  assert.equal(lateHost.on('skills/change', first), 'skills/change:2', '每次现场读取 ctx.on，替换/晚到都生效');
});

test('host-p3 inject：原样转发 names/callback 并保留 this 与返回值；缺失静默跳过，抛错外传', () => {
  const calls = [];
  let invoked = 0;
  const callback = () => { invoked += 1; };
  const token = { injected: true };
  const ctx = {
    inject(names, cb) {
      calls.push({ names, cb, self: this });
      cb();
      return token;
    },
  };
  const host = createHostAdapter(ctx);
  assert.equal(host.inject(['agents'], callback), token);
  assert.equal(invoked, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].names, ['agents']);
  assert.equal(calls[0].cb, callback);
  assert.equal(calls[0].self, ctx);

  for (const broken of [undefined, null, {}, { inject: null }, { inject: 'nope' }]) {
    assert.doesNotThrow(() => assert.equal(createHostAdapter(broken).inject(['agents'], callback), undefined));
  }

  const injectFailure = new Error('inject down');
  assert.throws(() => createHostAdapter({ inject() { throw injectFailure; } }).inject(['agents'], callback), (e) => e === injectFailure);
  const callbackFailure = new Error('callback down');
  const invokesCallback = { inject(names, cb) { return cb(); } };
  assert.throws(() => createHostAdapter(invokesCallback).inject(['agents'], () => { throw callbackFailure; }), (e) => e === callbackFailure);

  const lateCtx = {};
  const lateHost = createHostAdapter(lateCtx);
  assert.equal(lateHost.inject(['agents'], callback), undefined);
  lateCtx.inject = function inject(names, cb) { return names.join(',') + ':' + (cb === callback); };
  assert.equal(lateHost.inject(['agents'], callback), 'agents:true');
  lateCtx.inject = () => 'replaced';
  assert.equal(lateHost.inject(['agents'], callback), 'replaced', '替换后的 inject 即时生效，不缓存');
});

test('host-p3 registerRoutes：按序注册并保留 this，disposer 合并交给 ctx.effect(label)，缺 effect 直接挂载', () => {
  const events = [];
  const registered = [];
  const ws = {
    register(route) {
      assert.equal(this, ws, 'webServer.register 的 this 必须是 webServer');
      events.push(`register:${route.path}`);
      registered.push(route);
      return () => events.push(`dispose:${route.path}`);
    },
  };
  const ctx = {
    get(name) { events.push(`get:${name}`); return name === 'webServer' ? ws : undefined; },
    effect(fn, label) {
      assert.equal(this, ctx, 'ctx.effect 的 this 必须是 ctx');
      events.push(`effect:${label}`);
      assert.equal(typeof fn, 'function');
      return fn();
    },
  };
  const host = createHostAdapter(ctx);
  const routeA = { kind: 'exact', path: '/a' };
  const routeB = { kind: 'exact', path: '/b' };
  assert.deepEqual(host.registerRoutes([routeA, routeB], 'mind-board-route'), { registered: true });
  assert.deepEqual(events, ['get:webServer', 'effect:mind-board-route', 'register:/a', 'register:/b']);
  assert.equal(registered[0], routeA);
  assert.equal(registered[1], routeB);

  // 同一适配器第二次调用重新软取，独立注册与清理。
  const cleanups = [];
  let currentRoutes = [];
  const ctx2 = {
    get(name) { return name === 'webServer' ? { register(route) { currentRoutes.push(route.path); return () => cleanups.push(route.path); } } : undefined; },
    effect(fn, label) { assert.equal(label, 'mind-board-route'); return fn(); },
  };
  const host2 = createHostAdapter(ctx2);
  assert.deepEqual(host2.registerRoutes([routeA, routeB], 'mind-board-route'), { registered: true });
  assert.deepEqual(currentRoutes, ['/a', '/b']);

  // 无 ctx.effect：沿用旧看板语义直接挂载，不抛，路由仍可用。
  const fallbackRoutes = [];
  const fallbackWs = { register(route) { fallbackRoutes.push(route.path); return () => {}; } };
  assert.deepEqual(createHostAdapter({ get: () => fallbackWs }).registerRoutes([routeA], 'mind-board-route'), { registered: true });
  assert.deepEqual(fallbackRoutes, ['/a']);

  // 合并 disposer：单条清理抛错不阻断其余释放。
  const disposed = [];
  let cleanup;
  const ws3 = {
    register(route) {
      if (route.path === '/a') return () => { disposed.push('/a'); throw new Error('dispose a failed'); };
      return () => disposed.push(route.path);
    },
  };
  const host3 = createHostAdapter({ get: () => ws3, effect(fn) { cleanup = fn(); return fn; } });
  assert.deepEqual(host3.registerRoutes([routeA, routeB], 'lab'), { registered: true });
  assert.doesNotThrow(() => cleanup());
  assert.deepEqual(disposed, ['/a', '/b']);
  assert.doesNotThrow(() => cleanup());
  assert.deepEqual(disposed, ['/a', '/b', '/a', '/b'], '清理函数可重复调用，各自调用所有 disposer');
});

test('host-p3 registerRoutes：缺服务/软取抛错/注册抛错归一失败结果；失败回滚部分注册', () => {
  const routeA = { path: '/a' };
  const routeB = { path: '/b' };
  const noServer = { registered: false, reason: '宿主无 webServer 服务' };
  for (const broken of [undefined, null, {}, { get: () => undefined }, { get: () => null }, { get: () => ({}) }, { get: () => ({ register: 'nope' }) }]) {
    assert.deepEqual(createHostAdapter(broken).registerRoutes([routeA], 'lab'), noServer);
  }

  let effectCalled = false;
  let attempted = 0;
  const softGet = createHostAdapter({
    get(name) { throw new Error(`cannot get required service "${name}" in inactive context`); },
    effect() { effectCalled = true; },
  });
  assert.deepEqual(softGet.registerRoutes([routeA], 'lab'), {
    registered: false, reason: '读取 webServer 失败：cannot get required service "webServer" in inactive context',
  });
  assert.equal(effectCalled, false, '软取抛错时不进入注册/生命周期');
  assert.deepEqual(createHostAdapter({ get get() { throw new Error('getter down'); } }).registerRoutes([routeA]), {
    registered: false, reason: '读取 webServer 失败：getter down',
  });

  // 第一条 route 就抛：第二条不再尝试。
  const oneBoom = new Error('duplicate exact route "/a"');
  const firstAttempts = [];
  const firstHost = createHostAdapter({
    get: () => ({ register(route) { firstAttempts.push(route.path); if (route.path === '/a') throw oneBoom; return () => {}; } }),
    effect(fn) { return fn(); },
  });
  assert.deepEqual(firstHost.registerRoutes([routeA, routeB], 'lab'), { registered: false, reason: '注册失败：duplicate exact route "/a"' });
  assert.deepEqual(firstAttempts, ['/a']);

  // 第二条抛：已挂上的第一条立即回滚；回滚清理再抛也不影响其余清理与原始错误。
  const registered = [];
  const disposed = [];
  let effectLabel;
  const secondHost = createHostAdapter({
    get: () => ({
      register(route) {
        if (route.path === '/b') throw new Error('duplicate exact route "/b"');
        registered.push(route.path);
        return () => { disposed.push(route.path); throw new Error('rollback dispose failed'); };
      },
    }),
    effect(fn, label) { effectLabel = label; return fn(); },
  });
  assert.deepEqual(secondHost.registerRoutes([routeA, routeB, { path: '/c' }], 'mind-board-route'), {
    registered: false, reason: '注册失败：duplicate exact route "/b"',
  });
  assert.deepEqual(registered, ['/a']);
  assert.deepEqual(disposed, ['/a'], '失败前已注册的 route 被回滚');
  assert.equal(effectLabel, 'mind-board-route');

  // ctx.effect 自身在挂载后抛错：已挂路由回滚，不报 registered:true。
  const rolledBack = [];
  const effectAfterMount = createHostAdapter({
    get: () => ({ register(route) { return () => rolledBack.push(route.path); } }),
    effect(fn) { fn(); throw new Error('effect failed after mount'); },
  });
  assert.deepEqual(effectAfterMount.registerRoutes([routeA, routeB], 'lab'), { registered: false, reason: '注册失败：effect failed after mount' });
  assert.deepEqual(rolledBack, ['/a', '/b']);

  // ctx.effect 在挂载前就抛：一条都不注册。
  let neverRegistered = 0;
  const effectBeforeMount = createHostAdapter({
    get: () => ({ register() { neverRegistered += 1; return () => {}; } }),
    effect() { throw new Error('effect failed before mount'); },
  });
  assert.deepEqual(effectBeforeMount.registerRoutes([routeA], 'lab'), { registered: false, reason: '注册失败：effect failed before mount' });
  assert.equal(neverRegistered, 0);
});

test('host-p3 registerRoutes：webServer 晚到/替换/消失即时反映，不缓存服务', () => {
  const seen = [];
  const cleanups = [];
  let current;
  const ctx = {
    get(name) { assert.equal(name, 'webServer'); return current; },
    effect(fn, label) { seen.push(['effect', label]); return fn(); },
  };
  const host = createHostAdapter(ctx);
  assert.deepEqual(host.registerRoutes([{ path: '/x' }], 'l0'), { registered: false, reason: '宿主无 webServer 服务' });

  const wsA = {
    register(route) { seen.push(['A', route.path, this === wsA]); return () => seen.push(['disposeA', route.path]); },
  };
  current = wsA;
  assert.deepEqual(host.registerRoutes([{ path: '/x' }], 'l1'), { registered: true });

  const wsB = {
    register(route) { seen.push(['B', route.path, this === wsB]); return () => seen.push(['disposeB', route.path]); },
  };
  current = wsB;
  assert.deepEqual(host.registerRoutes([{ path: '/y' }], 'l2'), { registered: true });

  current = undefined;
  assert.deepEqual(host.registerRoutes([{ path: '/z' }], 'l3'), { registered: false, reason: '宿主无 webServer 服务' });

  assert.deepEqual(seen, [
    ['effect', 'l1'], ['A', '/x', true],
    ['effect', 'l2'], ['B', '/y', true],
  ]);
});

test('host-p3 installAgentGuard：在目标 tools 上保留 this 调 guard 并原样返回 disposer；缺失/抛错外传、不缓存', () => {
  const host = createHostAdapter({});
  const calls = [];
  const policy = (execution) => (execution?.name === 'write' ? 'deny' : undefined);
  const dispose = () => { calls.push(['dispose']); };
  const tools = {
    guard(rule) {
      calls.push({ self: this, rule });
      return dispose;
    },
  };
  const agent = { id: 'agent-a', session: { id: 'session-a' }, ctx: { tools } };
  const got = host.installAgentGuard(agent, policy);
  assert.equal(got, dispose, '原样返回宿主的 disposer');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].self, tools, 'tools.guard 的 this 必须是目标 Agent 的 tools');
  assert.equal(calls[0].rule, policy);
  assert.equal(calls[0].rule({ name: 'write' }), 'deny');
  got();
  assert.deepEqual(calls[1], ['dispose']);

  // 缺失：undefined/null/无 ctx/无 tools/无 guard/guard 非函数 都显式抛错。
  for (const broken of [undefined, null, {}, { id: 'no-ctx' }, { ctx: {} }, { ctx: { tools: {} } }, { ctx: { tools: { guard: 'nope' } } }]) {
    assert.throws(() => host.installAgentGuard(broken, policy), /没有 Agent 级 tools\.guard/);
  }
  assert.throws(() => host.installAgentGuard({ session: { id: 'session-z' }, ctx: { tools: {} } }, policy), /讨论子代理 session-z 没有 Agent 级 tools\.guard/);

  // guard 调用抛错 / 属性读取抛错：原样外传，不吞、不伪装成功。
  const guardFailure = new Error('guard install failed');
  assert.throws(() => host.installAgentGuard({ ctx: { tools: { guard() { throw guardFailure; } } } }, policy), (e) => e === guardFailure);
  const getterFailure = new Error('tools getter failed');
  assert.throws(() => host.installAgentGuard({ ctx: { get tools() { throw getterFailure; } } }, policy), (e) => e === getterFailure);

  // 晚到/替换：每次现场读取目标 Agent 当前的 tools，不缓存第一次的 guard。
  const dynamic = { session: { id: 'dynamic' }, ctx: {} };
  assert.throws(() => host.installAgentGuard(dynamic, policy), /tools\.guard/);
  const seen = [];
  const toolsLater = { guard(rule) { seen.push(['later', this === toolsLater, rule]); return () => {}; } };
  dynamic.ctx = { tools: toolsLater };
  assert.equal(typeof host.installAgentGuard(dynamic, policy), 'function');
  const toolsReplaced = { guard(rule) { seen.push(['replaced', this === toolsReplaced, rule]); return () => {}; } };
  dynamic.ctx.tools = toolsReplaced;
  assert.equal(typeof host.installAgentGuard(dynamic, policy), 'function');
  assert.deepEqual(seen, [['later', true, policy], ['replaced', true, policy]]);
});

test('host-p3 agentEffect：原样委托 agent.ctx.effect 并保留 this/返回值；缺能力返回 undefined，抛错外传', () => {
  const host = createHostAdapter({});
  const calls = [];
  const cleanup = () => {};
  const fn = () => cleanup;
  const agentCtx = {
    effect(rule, label) {
      calls.push({ self: this, rule, label });
      return cleanup;
    },
  };
  const agent = { ctx: agentCtx };
  assert.equal(host.agentEffect(agent, fn, 'mind-discussion-readonly'), cleanup, '原样返回宿主 effect 的返回值');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].self, agentCtx, 'agent.ctx.effect 的 this 必须是 agent.ctx');
  assert.equal(calls[0].rule, fn);
  assert.equal(calls[0].label, 'mind-discussion-readonly');

  // 缺能力：可选链语义，返回 undefined 且不抛。
  for (const broken of [undefined, null, {}, { ctx: undefined }, { ctx: {} }, { ctx: { effect: null } }, { ctx: { effect: 'nope' } }]) {
    assert.doesNotThrow(() => assert.equal(host.agentEffect(broken, fn, 'lab'), undefined));
  }

  const effectFailure = new Error('agent effect failed');
  assert.throws(() => host.agentEffect({ ctx: { effect() { throw effectFailure; } } }, fn, 'lab'), (e) => e === effectFailure);
  const cleanupFailure = new Error('cleanup failed');
  assert.throws(() => host.agentEffect({ ctx: { effect(rule) { return rule(); } } }, () => { throw cleanupFailure; }, 'lab'), (e) => e === cleanupFailure);

  // 晚到/替换：每次现场读取目标 Agent 当前的 ctx/effect。
  const dynamic = {};
  assert.equal(host.agentEffect(dynamic, fn, 'lab'), undefined);
  dynamic.ctx = { effect() { calls.push('late'); return 'late-result'; } };
  assert.equal(host.agentEffect(dynamic, fn, 'lab'), 'late-result');
  dynamic.ctx = { effect() { calls.push('replaced'); return 'new-result'; } };
  assert.equal(host.agentEffect(dynamic, fn, 'lab'), 'new-result');
  assert.deepEqual(calls.slice(1), ['late', 'replaced']);
});

test('host-p3 pendingInboxMessages：只读拼接 nextTurn 再 nextStep，缺能力归一 []，读取抛错外传，不缓存', () => {
  const host = createHostAdapter({});
  const turn1 = { id: 'turn-1' };
  const turn2 = { id: 'turn-2' };
  const step1 = { id: 'step-1' };
  const inbox = { nextTurn: [turn1, turn2], nextStep: [step1] };
  const messages = host.pendingInboxMessages({ inbox });
  assert.deepEqual(messages, [turn1, turn2, step1], '先 nextTurn 后 nextStep，保持原顺序与同一引用');
  assert.equal(messages[0], turn1);
  assert.equal(messages[2], step1);
  assert.deepEqual(inbox.nextTurn, [turn1, turn2], '不修改宿主队列');
  assert.deepEqual(inbox.nextStep, [step1]);

  assert.deepEqual(host.pendingInboxMessages({ inbox: { nextTurn: undefined, nextStep: [step1] } }), [step1]);
  assert.deepEqual(host.pendingInboxMessages({ inbox: { nextTurn: [turn1], nextStep: null } }), [turn1]);
  for (const empty of [undefined, null, {}, { inbox: undefined }, { inbox: null }, { inbox: {} }, { inbox: { nextTurn: [], nextStep: [] } }]) {
    assert.deepEqual(host.pendingInboxMessages(empty), []);
  }

  // 读取抛错 / 队列不可迭代：原样外传——agent/created 必须因此阻断，不能当成没有待办。
  const inboxFailure = new Error('inbox getter failed');
  assert.throws(() => host.pendingInboxMessages({ get inbox() { throw inboxFailure; } }), (e) => e === inboxFailure);
  const turnFailure = new Error('nextTurn getter failed');
  assert.throws(() => host.pendingInboxMessages({ inbox: { get nextTurn() { throw turnFailure; } } }), (e) => e === turnFailure);
  assert.throws(() => host.pendingInboxMessages({ inbox: { nextTurn: [turn1], get nextStep() { throw turnFailure; } } }), (e) => e === turnFailure);
  assert.throws(() => host.pendingInboxMessages({ inbox: { nextTurn: 42 } }), TypeError);

  // 晚到/追加/替换：每次现场读取，不缓存旧数组。
  const live = { inbox: { nextTurn: [turn1], nextStep: [] } };
  assert.deepEqual(host.pendingInboxMessages(live), [turn1]);
  live.inbox.nextTurn.push(turn2);
  assert.deepEqual(host.pendingInboxMessages(live), [turn1, turn2]);
  live.inbox = { nextTurn: [step1], nextStep: [turn1] };
  assert.deepEqual(host.pendingInboxMessages(live), [step1, turn1]);

  // 纯解析函数与宿主读取解耦：只吃已读出的消息数组。
  const promptOf = (id) => ({ content: [{ type: 'text', text: `你被派了一件事：任务 id ${id}；要做：只读回复；判据：通过` }] });
  assert.equal(discussionIntentFromPendingMessages(host.pendingInboxMessages({ inbox: { nextTurn: [turn1], nextStep: [promptOf('i_step')] } })), 'i_step');
  assert.equal(discussionIntentFromPendingMessages([promptOf('i_turn')]), 'i_turn');
  assert.equal(discussionIntentFromPendingMessages([]), null);
  assert.equal(discussionIntentFromPendingMessages(undefined), null);
  assert.equal(discussionIntentFromMessage(promptOf('i_direct')), 'i_direct');
  assert.equal(discussionIntentFromMessage({ content: [{ type: 'text', text: '普通任务' }] }), null);
  assert.equal(typeof discussionReadOnlyGuard('i_1')({ name: 'write', arguments: {} }), 'string');
});

test('host-p3 withdrawInboxMessage：remove 保留 this，假值/缺失兜底 clear；缺能力不抛，remove/clear 抛错外传', () => {
  const host = createHostAdapter({});

  // remove 命中：不再调用 clear。
  const hitCalls = [];
  const hitInbox = {
    remove(id) { hitCalls.push(['remove', id, this]); return true; },
    clear() { hitCalls.push(['clear', this]); },
  };
  assert.equal(host.withdrawInboxMessage({ inbox: hitInbox }, 'msg-1'), true);
  assert.deepEqual(hitCalls, [['remove', 'msg-1', hitInbox]]);

  // remove 返回假值：兜底 clear，两个方法都保留 inbox 作为 this。
  const missCalls = [];
  const missInbox = {
    remove(id) { missCalls.push(['remove', id, this]); return false; },
    clear(...args) { missCalls.push(['clear', this, args]); },
  };
  assert.equal(host.withdrawInboxMessage({ inbox: missInbox }, 'msg-2'), true);
  assert.deepEqual(missCalls, [['remove', 'msg-2', missInbox], ['clear', missInbox, []]]);

  // remove 缺失/非函数：直接兜底 clear。
  for (const inbox of [
    { clear() { missCalls.push(['clear-missing-remove', this]); } },
    { remove: 'nope', clear() { missCalls.push(['clear-non-function', this]); } },
  ]) {
    assert.equal(host.withdrawInboxMessage({ inbox }, 'msg-3'), true);
    assert.equal(missCalls[missCalls.length - 1][1], inbox);
  }
  assert.deepEqual(missCalls.slice(2).map((x) => x[0]), ['clear-missing-remove', 'clear-non-function']);

  // 缺 inbox / 无 remove 无 clear：不抛，返回 false。
  for (const empty of [undefined, null, {}, { inbox: undefined }, { inbox: {} }]) {
    assert.doesNotThrow(() => assert.equal(host.withdrawInboxMessage(empty, 'msg-x'), false));
  }
  assert.equal(host.withdrawInboxMessage({ inbox: { remove() { return undefined; } } }, 'msg-y'), false);

  // 晚到/替换：每次现场读取 agent.inbox 及其当前方法，不缓存旧队列或旧方法。
  const dynamicAgent = {};
  assert.equal(host.withdrawInboxMessage(dynamicAgent, 'msg-late'), false);
  const lateCalls = [];
  dynamicAgent.inbox = {
    remove(id) { lateCalls.push(['late-remove', id, this === dynamicAgent.inbox]); return false; },
    clear() { lateCalls.push(['late-clear', this === dynamicAgent.inbox]); },
  };
  assert.equal(host.withdrawInboxMessage(dynamicAgent, 'msg-late'), true);
  dynamicAgent.inbox = {
    remove(id) { lateCalls.push(['replaced-remove', id, this === dynamicAgent.inbox]); return true; },
    clear() { lateCalls.push(['replaced-clear']); },
  };
  assert.equal(host.withdrawInboxMessage(dynamicAgent, 'msg-replaced'), true);
  assert.deepEqual(lateCalls, [
    ['late-remove', 'msg-late', true], ['late-clear', true],
    ['replaced-remove', 'msg-replaced', true],
  ]);

  // remove 抛错：原样外传（事件 handler 捕获记 warn），不静默吞掉。
  const removeFailure = new Error('remove down');
  const throwingRemove = { remove() { throw removeFailure; }, clear() { missCalls.push(['should-not-clear']); } };
  assert.throws(() => host.withdrawInboxMessage({ inbox: throwingRemove }, 'msg-4'), (e) => e === removeFailure);
  assert.equal(missCalls.some((x) => x[0] === 'should-not-clear'), false);

  // clear 抛错：原样外传。
  const clearFailure = new Error('clear down');
  assert.throws(() => host.withdrawInboxMessage({ inbox: { remove() { return false; }, clear() { throw clearFailure; } } }, 'msg-5'), (e) => e === clearFailure);

  // inbox getter 抛错：原样外传。
  const getterFailure = new Error('inbox getter failed');
  assert.throws(() => host.withdrawInboxMessage({ get inbox() { throw getterFailure; } }, 'msg-6'), (e) => e === getterFailure);
});

// ════════════════════════════════════════════════════════════════════
// B. 静态不变式
// ════════════════════════════════════════════════════════════════════

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const readSrc = (relative) => readFileSync(join(SRC, relative), 'utf8');
/**
 * 去掉块注释与行注释后再查代码（注释里提到宿主术语不算访问）。
 * 用小型状态机跳过字符串/模板/正则字面量，避免把 `mind/*` 这类行注释或字面量里的 `/*` 当成块注释起点。
 */
const stripComments = (source) => {
  let out = '';
  let i = 0;
  let last = '';
  let word = '';
  const regexKeywords = new Set([
    'return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'yield', 'await', 'else', 'do',
  ]);
  const canStartRegex = () => last === '' || '([{=,:;!&|?+-*%^~<>'.includes(last) || regexKeywords.has(word);
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i];
        out += c;
        if (c === '\\') {
          i += 1;
          if (i < source.length) { out += source[i]; i += 1; }
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      last = quote;
      word = '';
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      out += ch;
      i += 1;
      let inClass = false;
      while (i < source.length) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\') {
          if (i < source.length) { out += source[i]; i += 1; }
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      while (i < source.length && /[a-z]/i.test(source[i])) { out += source[i]; i += 1; }
      last = '/';
      word = '';
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      last = ch;
      if (/[A-Za-z0-9_$]/.test(ch)) word += ch;
      else word = '';
    }
    i += 1;
  }
  return out;
};

function jsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(path));
    else if (entry.name.endsWith('.js')) out.push(path);
  }
  return out;
}

test('host-p3 静态不变式：raw ctx/agent.ctx/inbox 访问只在 src/host/**；index.js 只剩 apply 接线与 inject 声明', () => {
  const indexSource = readSrc('index.js');
  const indexCode = stripComments(indexSource);
  assert.match(indexCode, /export const inject = \['tools', 'webServer'\];/);
  assert.match(indexCode, /export function apply\(ctx\) \{\s*\n\s*const host = createHostAdapter\(ctx\);/);
  assert.equal((indexCode.match(/\bctx\b/g) ?? []).length, 2, 'index.js 代码里 ctx 只出现在 apply(ctx) 入参与 createHostAdapter(ctx)');
  const rawCtx = /\bctx\s*(?:\?\.|\.)\s*(?:get|on|inject|effect|tools|logger)\b/;
  const rawAgent = /\bagent\s*(?:\?\.|\.)\s*(?:ctx|inbox)\b/;
  assert.equal(rawCtx.test(indexCode), false, 'index.js 不得再直接访问 Cordis ctx 成员');
  assert.equal(rawAgent.test(indexCode), false, 'index.js 不得再直接访问 agent.ctx / agent.inbox');
  for (const token of ['agent.ctx', 'agent?.ctx', 'agent.inbox', 'agent?.inbox', 'get: (n) =>', 'registerBoardRoute(ctx']) {
    assert.equal(indexCode.includes(token), false, `src/index.js 去注释后仍含：${token}`);
  }
  assert.ok(indexCode.includes('get: host.getService'), 'env.get 来自适配层的单一软取端口');
  assert.ok(indexCode.includes('registerRoutes: host.registerRoutes'), '看板路由经适配层端口挂载');
  assert.equal((indexCode.match(/host\.on\(/g) ?? []).length, 5, '五个事件订阅全部走 host.on');
  assert.equal((indexCode.match(/host\.inject\(/g) ?? []).length, 1, 'agents 注入走 host.inject');
  assert.equal((indexCode.match(/host\.installAgentGuard\(/g) ?? []).length, 1);
  assert.equal((indexCode.match(/host\.agentEffect\(/g) ?? []).length, 1);
  assert.equal((indexCode.match(/env\.get\?\.\('skills'\)/g) ?? []).length, 2, '业务层只消费 env.get 端口，行为不变');

  const boardSource = readSrc('board.js');
  const boardCode = stripComments(boardSource);
  assert.match(boardCode, /export function registerBoardRoute\(db, opts = \{\}\)/);
  assert.equal((boardCode.match(/\bctx\b/g) ?? []).length, 0, 'board.js 不接收也不接触 ctx');
  assert.equal(rawCtx.test(boardCode), false);
  assert.equal(rawAgent.test(boardCode), false);
  for (const token of ['webServer.register', 'ctx.effect', 'ctx.get']) {
    assert.equal(boardCode.includes(token), false, `src/board.js 去注释后仍含：${token}`);
  }
  assert.ok(boardCode.includes('registerRoutes([route, actionRoute], \'mind-board-route\')'), '两条路由整体交给适配层注册并合并 disposer');
  assert.ok(boardCode.includes('get: getService'), '动作路由 env.get 直接用适配层软取端口，不自建闭包');

  const discussCode = stripComments(readSrc('discussion-readonly.js'));
  for (const token of ['agent', 'inbox', 'ctx', 'import ']) {
    assert.equal(new RegExp(`\\b${token.trim()}\\b`).test(discussCode), false, `discussion-readonly.js 只留纯函数，不应出现：${token.trim()}`);
  }
  assert.match(discussCode, /export function discussionIntentFromMessage\(message\)/);
  assert.match(discussCode, /export function discussionReadOnlyGuard\(intentId\)/);
  assert.match(discussCode, /export function discussionIntentFromPendingMessages\(messages\)/);

  // 扫全量非 host 源码：不存在任何原始宿主的成员访问。
  const offenders = [];
  const hostDir = join(SRC, 'host');
  for (const file of jsFiles(SRC)) {
    if (file.startsWith(hostDir)) continue;
    const code = stripComments(readFileSync(file, 'utf8'));
    if (rawCtx.test(code)) offenders.push(`${file}: raw ctx 访问`);
    if (rawAgent.test(code)) offenders.push(`${file}: raw agent.ctx/inbox 访问`);
  }
  assert.deepEqual(offenders, [], 'src/host/** 之外不得出现原始 Cordis ctx 或 agent.ctx/inbox 访问');

  const hostCode = stripComments(readSrc('host/index.js'));
  assert.ok(rawCtx.test(hostCode), 'raw ctx 访问应集中在 src/host/index.js（边界非空转）');
  assert.ok(hostCode.includes('withdrawInboxMessage'), '宿主私有 inbox 形状由适配层收口');
});

// ════════════════════════════════════════════════════════════════════
// C. 隔离装配：生产入口回归
// ════════════════════════════════════════════════════════════════════

const ENV_KEYS = [
  'MIND_INDEX_DB', 'MIND_POSTS_DIR', 'DSH_HOME',
  'MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY',
];
const ROOT_LEAD = { agent: { session: { id: 'session-fixture-root-lead', header: {} } } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

/** 隔离假宿主：记录注册顺序、路由、命令、事件、effect；可配置缺服务/软取抛错。 */
function fakeMindHost(options = {}) {
  const tools = new Map();
  const handlers = new Map();
  const sections = [];
  const effects = [];
  const routes = new Map();
  const commands = new Map();
  const logs = [];
  const warnings = [];
  const sequence = [];
  const injected = [];
  const services = {};
  if (options.systemPrompt !== false) {
    services.systemPrompt = { section(def) { sections.push(def); return () => {}; } };
  }
  if (options.skills !== undefined) services.skills = options.skills;
  if (options.agents !== undefined) services.agents = options.agents;
  if (options.webServer === true) {
    services.webServer = {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    };
  } else if (options.webServer) {
    services.webServer = options.webServer;
  }
  if (options.commands === true) {
    services.commands = {
      register(definition) {
        commands.set(definition.name, definition);
        return () => commands.delete(definition.name);
      },
    };
  }
  const ctx = {
    get(name) {
      if (options.getThrows) throw new Error(`cannot get property "${name}" without inject`);
      return services[name];
    },
    tools: {
      register(def) {
        assert.ok(def?.name, '注册的工具必须有 name');
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    on(event, handler) {
      sequence.push({ kind: 'on', event });
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    inject(names, callback) {
      sequence.push({ kind: 'inject', names: [...names] });
      const record = { names: [...names], callback, ran: false };
      injected.push(record);
      return () => {};
    },
    effect(fn, label) {
      sequence.push({ kind: 'effect', label });
      const dispose = fn();
      effects.push({ label, dispose });
      return fn;
    },
    logger: {
      info: (message) => logs.push(message),
      warn: (message) => warnings.push(message),
    },
  };
  return { ctx, tools, handlers, sections, effects, routes, commands, logs, warnings, sequence, injected, services };
}

/** 隔离环境：每个用例独立 %TEMP% 子目录与进程环境，t.after 中恢复并删除。 */
function bootProduction(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mind-host-p3-'));
  const dbDir = join(root, 'db');
  const postsDir = join(root, 'posts');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(dbDir);
  mkdirSync(postsDir);
  mkdirSync(dshHome);
  for (const card of options.posts ?? []) {
    writeFileSync(join(postsDir, `${card.id}.md`), formatPostCard(card), 'utf8');
  }

  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[key];
  const dbFile = options.db ?? join(dbDir, 'mind-index.db');
  process.env.MIND_INDEX_DB = dbFile;
  process.env.MIND_POSTS_DIR = postsDir;
  process.env.DSH_HOME = dshHome;
  options.seed?.({ root, dbFile, postsDir });

  const host = fakeMindHost(options);
  const previous = getEmbedder();
  const unload = async () => {
    const entries = host.effects.splice(0);
    for (const entry of entries.reverse()) {
      try { await entry.dispose?.(); } catch { /* 测试清理，不掩盖主断言 */ }
    }
  };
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
      rmSync(root, { recursive: true, force: true });
    }
  });
  apply(host.ctx);
  return { ...host, root, dbFile, postsDir, unload };
}

test('host-p3 生产入口：apply 经适配层同步挂看板双路由；GET/HEAD/405/403/413/400/200 与卸载清理保持', async (t) => {
  const h = bootProduction(t, { webServer: true, commands: true });
  assert.equal(h.routes.size, 2, 'apply 返回前两条路由都已挂上');
  assert.deepEqual([...h.routes.keys()], ['/mind-board/snapshot', '/mind-board/action']);
  const snapRoute = h.routes.get('/mind-board/snapshot');
  const actionRoute = h.routes.get('/mind-board/action');
  assert.equal(snapRoute.kind, 'exact');
  assert.equal(actionRoute.kind, 'exact');
  assert.equal(actionRoute.auth, 'required', '动作路由必须要求宿主认证');
  assert.equal(typeof snapRoute.handler, 'function');
  assert.equal(typeof actionRoute.handler, 'function');
  assert.deepEqual(h.sequence, [
    { kind: 'effect', label: 'mind-resources' },
    { kind: 'effect', label: 'mind-discussion-command' },
    { kind: 'effect', label: 'mind-board-command' },
    { kind: 'effect', label: 'mind-board-route' },
    { kind: 'on', event: 'agent/inbox/inserted' },
    { kind: 'on', event: 'agent/created' },
    { kind: 'inject', names: ['agents'] },
    { kind: 'on', event: 'agent/disposed' },
    { kind: 'on', event: 'session/event' },
    { kind: 'on', event: 'skills/change' },
  ], '效果、事件与 agents 注入的注册顺序保持原样');

  const snapshot = async (method, url = '/mind-board/snapshot') => {
    const out = { status: null, headers: null, body: undefined, ended: false };
    const res = {
      writeHead(status, headers) { out.status = status; out.headers = headers; },
      end(body) { out.body = body; out.ended = true; },
    };
    await snapRoute.handler({ method, url }, res);
    return out;
  };
  const get = await snapshot('GET', '/mind-board/snapshot?q=%E6%B2%A1%E6%9C%89%E8%BF%99%E6%9D%A1');
  assert.equal(get.status, 200);
  assert.match(get.headers['content-type'], /^application\/json/);
  assert.equal(get.headers['cache-control'], 'no-store');
  const snap = JSON.parse(get.body);
  assert.equal(snap.ok, true);
  assert.equal(snap.memory.query, '没有这条');

  const head = await snapshot('HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.ended, true);
  assert.equal(head.body, undefined, 'HEAD 只回头，不写正文');
  assert.equal(head.headers['content-type'], 'application/json; charset=utf-8');

  const postSnap = await snapshot('POST');
  assert.equal(postSnap.status, 405);
  assert.equal(postSnap.headers.allow, 'GET, HEAD');
  assert.equal(postSnap.body, 'mind-board-route-alive (POST not allowed)');

  const callAction = async ({ method = 'POST', chunks = [], failStream = false, peer } = {}) => {
    const out = { status: null, headers: null, body: null };
    const res = {
      writeHead(status, headers) { out.status = status; out.headers = headers; },
      end(body) { out.body = body ?? null; },
    };
    const req = {
      method,
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield Buffer.from(chunk);
        if (failStream) throw new Error('stream broken');
      },
    };
    await actionRoute.handler(req, res, peer);
    return { ...out, json: out.body ? JSON.parse(out.body) : null };
  };
  const owner = { principal: { kind: 'owner' }, id: 'owner-1' };
  const wrongMethod = await callAction({ method: 'GET', peer: owner });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'POST');
  assert.equal(wrongMethod.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(wrongMethod.json.ok, false);
  assert.match(wrongMethod.json.reason, /只接受 POST/);

  for (const peer of [undefined, null, { principal: { kind: 'user' } }, { principal: null }]) {
    const denied = await callAction({ chunks: ['{}'], peer });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.ok, false);
    assert.match(denied.json.reason, /已认证的本机用户身份/);
  }

  const oversized = await callAction({ chunks: ['x'.repeat(2_000_001)], peer: owner });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.json.ok, false);
  assert.equal(oversized.json.reason, '请求体过大');

  const brokenStream = await callAction({ failStream: true, peer: owner });
  assert.equal(brokenStream.status, 400);
  assert.equal(brokenStream.json.reason, '读取请求体失败');

  const badJson = await callAction({ chunks: ['{bad'], peer: owner });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.reason, '看板动作需要 JSON 请求体');

  const saved = await callAction({
    chunks: [JSON.stringify({ action: 'doc_save', title: 'P3 路由文档', body: '认证写入正文', scope: 'org' })], peer: owner,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.headers['cache-control'], 'no-store');
  assert.equal(saved.json.ok, true, saved.json.reason);
  assert.equal(typeof saved.json.id, 'string');

  await h.unload();
  assert.equal(h.routes.size, 0, '卸载后两条路由都被 disposer 移除');
});

for (const variant of ['missing', 'soft-get-throws', 'register-throws']) {
  test(`host-p3 生产入口：看板降级（${variant}）不阻启动，其余能力照常激活`, async (t) => {
    let disposedBeforeThrow = 0;
    const options = { commands: true };
    if (variant === 'soft-get-throws') options.getThrows = true;
    if (variant === 'register-throws') {
      options.webServer = {
        register(route) {
          if (route.path === '/mind-board/action') throw new Error('duplicate exact route "/mind-board/action"');
          return () => { disposedBeforeThrow += 1; };
        },
      };
    }
    const h = bootProduction(t, options);
    assert.equal(h.tools.size, 15, '看板降级不影响 15 个工具注册');
    assert.ok(h.logs.some((message) => message.includes('[mind] ready')));
    assert.equal(h.handlers.size, 5, '五个事件订阅照常注册');
    assert.deepEqual(h.injected.map((record) => record.names), [['agents']]);
    assert.ok(h.commands.size === 0 || h.commands.size === 2);
    if (variant === 'missing') {
      assert.equal(h.routes.size, 0);
      assert.ok(h.warnings.some((message) => message.includes('[mind] 看板未启用：宿主无 webServer 服务')));
    } else if (variant === 'soft-get-throws') {
      assert.equal(h.routes.size, 0);
      assert.ok(h.warnings.some((message) => message.includes('[mind] 看板未启用：读取 webServer 失败：cannot get property "webServer" without inject')));
      assert.equal(h.sections.length, 0, '软取全抛时提示段降级但装配完成');
    } else {
      assert.ok(h.warnings.some((message) => message.includes('[mind] 看板未启用：注册失败：duplicate exact route "/mind-board/action"')));
      assert.equal(disposedBeforeThrow, 1, '第二条注册失败时第一条已被回滚');
    }
  });
}

test('host-p3 生产入口：讨论只读 guard 安装/放行/拒绝/释放/失败撤回与恢复', async (t) => {
  const h = bootProduction(t, { posts: [{ id: 'plugin-eng', name: '插件工程师', identity: '我是插件工程师。', rules: ['交付前跑验证。'] }] });
  h.services.skills = {};
  await settle();
  const org = h.tools.get('org');
  const discussion = h.tools.get('discussion');
  const intent = h.tools.get('intent');
  assert.equal((await org.execute({ action: 'open', seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' }, ROOT_LEAD)).ok, true);
  assert.equal((await org.execute({ action: 'project_open', project_id: 'p', goal: '验证 P3 只读接线', owner_seat_id: 'reader' }, ROOT_LEAD)).ok, true);

  const dispatchPayloads = [];
  h.services.tools = {
    async execute(input) {
      return {
        results: input.calls.map((call) => {
          dispatchPayloads.push(JSON.parse(call.arguments));
          return { callId: call.id, result: { isError: false, value: { kind: 'activation', name: 'readonly-child' } } };
        }),
      };
    },
  };
  const posted = await discussion.execute({ action: 'post', project_id: 'p', body: '只读讨论正文' }, ROOT_LEAD);
  assert.equal(posted.ok, true, posted.reason);
  let seatCounter = 0;
  const newReply = async () => {
    const seatId = `reader-${++seatCounter}`;
    assert.equal((await org.execute({ action: 'open', seat_id: seatId, post_id: 'plugin-eng', project_id: 'p' }, ROOT_LEAD)).ok, true);
    const before = dispatchPayloads.length;
    const reply = await discussion.execute({ action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: seatId }, ROOT_LEAD);
    assert.equal(reply.ok, true, reply.reason);
    assert.equal(dispatchPayloads.length, before + 1);
    const dispatch = dispatchPayloads[dispatchPayloads.length - 1];
    const token = /交卷凭据：([^（\s]+)/.exec(dispatch.prompt)?.[1];
    assert.ok(token);
    return { seatId, intentId: reply.intentId, prompt: dispatch.prompt, token };
  };
  const dispatchMessage = (id, prompt) => ({ id, content: [{ type: 'text', text: prompt }] });

  const inbox = h.handlers.get('agent/inbox/inserted');
  const created = h.handlers.get('agent/created');
  const disposedEvent = h.handlers.get('agent/disposed');
  assert.equal(typeof inbox, 'function');
  assert.equal(typeof created, 'function');
  assert.equal(typeof disposedEvent, 'function');

  // ── 安装：首条任务入队即装；保留 tools 为 this；放行只读与当前任务必要动作，拒绝写与越权动作。
  const first = await newReply();
  const firstGuards = [];
  let firstDisposed = 0;
  const firstAgentEffects = [];
  const firstTools = {
    guard(policy) { firstGuards.push({ policy, tools: this }); return () => { firstDisposed += 1; }; },
  };
  const firstCtx = {
    tools: firstTools,
    effect(fn, label) { const entry = { label, cleanup: fn() }; firstAgentEffects.push(entry); return entry.cleanup; },
  };
  const child = { id: 'readonly-child', session: { id: 'readonly-child', header: { origin: 'subagent' } }, ctx: firstCtx };
  inbox({ agent: child, message: dispatchMessage('first-dispatch', first.prompt) });
  assert.equal(firstGuards.length, 1, '携带真实 discussion intent 的 child 安装一次 guard');
  assert.equal(firstGuards[0].tools, firstTools, 'guard 在目标 Agent 自己的 tools 上调用');
  const guard = firstGuards[0].policy;
  for (const allowed of [
    { name: 'read', arguments: { path: 'src/index.js' } },
    { name: 'read_image', arguments: {} },
    { name: 'glob', arguments: {} },
    { name: 'grep', arguments: {} },
    { name: 'org', arguments: { action: 'list' } },
    { name: 'org', arguments: { action: 'bind', id: first.intentId } },
    { name: 'intent', arguments: { action: 'list' } },
    { name: 'intent', arguments: { action: 'show', id: first.intentId } },
    { name: 'intent', arguments: { action: 'submit', id: first.intentId } },
    { name: 'intent', arguments: { action: 'team_links', id: first.intentId } },
    { name: 'discussion', arguments: { action: 'list' } },
  ]) {
    assert.equal(guard(allowed), undefined, `应放行 ${allowed.name} ${allowed.arguments.action ?? ''}`);
  }
  for (const denied of [
    { name: 'write', arguments: {} },
    { name: 'remember', arguments: {} },
    { name: 'run_code', arguments: {} },
    { name: 'org', arguments: { action: 'bind', id: 'other-intent' } },
    { name: 'org', arguments: { action: 'unbind' } },
    { name: 'intent', arguments: { action: 'close' } },
    { name: 'intent', arguments: { action: 'submit', id: 'other-intent' } },
    { name: 'discussion', arguments: { action: 'reply' } },
  ]) {
    assert.match(guard(denied), /只读模式.*拒绝/, `应拒绝 ${denied.name} ${denied.arguments.action ?? ''}`);
  }
  assert.equal(firstAgentEffects.length, 1);
  assert.equal(firstAgentEffects[0].label, 'mind-discussion-readonly');
  inbox({ agent: child, message: dispatchMessage('duplicate-dispatch', first.prompt) });
  assert.equal(firstGuards.length, 1, '同一会话重复入队不重复安装');

  // 释放路径 1：Agent 自己的 effect 清理函数释放 guard，重复释放幂等。
  firstAgentEffects[0].cleanup();
  assert.equal(firstDisposed, 1);
  disposedEvent({ agent: child });
  assert.equal(firstDisposed, 1, '已由 Agent effect 释放后 disposed 不重复释放');

  // 释放路径 2：agent/disposed 释放 guard。
  const secondGuards = [];
  let secondDisposed = 0;
  const secondAgent = {
    id: 'readonly-child-2', session: { id: 'readonly-child-2', header: { origin: 'subagent' } },
    ctx: {
      tools: { guard(policy) { secondGuards.push(policy); return () => { secondDisposed += 1; }; } },
      effect(fn) { return fn(); },
    },
  };
  inbox({ agent: secondAgent, message: dispatchMessage('second-dispatch', first.prompt) });
  assert.equal(secondGuards.length, 1);
  disposedEvent({ agent: secondAgent });
  assert.equal(secondDisposed, 1);
  disposedEvent({ agent: secondAgent });
  assert.equal(secondDisposed, 1, 'disposed 清理幂等');

  // 释放路径 3：插件卸载经 host.effect 登记的清理函数释放 guard。
  let thirdDisposed = 0;
  const thirdAgent = {
    id: 'readonly-child-3', session: { id: 'readonly-child-3', header: { origin: 'subagent' } },
    ctx: {
      tools: { guard(policy) { return () => { thirdDisposed += 1; }; } },
      effect(fn) { return fn(); },
    },
  };
  inbox({ agent: thirdAgent, message: dispatchMessage('third-dispatch', first.prompt) });
  const pluginGuardCleanups = h.effects.filter((entry) => entry.label === 'mind-discussion-readonly');
  assert.equal(pluginGuardCleanups.length, 3, '三个已接线会话各登记一条插件级清理');
  pluginGuardCleanups[2].dispose();
  assert.equal(thirdDisposed, 1);
  pluginGuardCleanups[2].dispose();
  assert.equal(thirdDisposed, 1, '插件级清理重复调用幂等');

  // ── 失败撤回与回滚：每个失败场景用独立任务，验证从 delegated 回滚为 open。
  // F1：guard 缺失 → 回滚 intent，remove 命中即止。
  const f1 = await newReply();
  assert.equal((await intent.execute({ action: 'show', id: f1.intentId }, ROOT_LEAD)).state, 'delegated');
  const removedF1 = [];
  let clearedF1 = 0;
  const agentF1 = {
    id: 'no-guard-a', session: { id: 'no-guard-a', header: { origin: 'subagent' } }, ctx: { tools: {} },
    inbox: { remove(id) { removedF1.push(id); return true; }, clear() { clearedF1 += 1; } },
  };
  let warnedAt = h.warnings.length;
  assert.doesNotThrow(() => inbox({ agent: agentF1, message: dispatchMessage('msg-f1', f1.prompt) }));
  assert.deepEqual(removedF1, ['msg-f1']);
  assert.equal(clearedF1, 0, 'remove 命中后不再 clear');
  assert.ok(h.warnings.slice(warnedAt).some((message) => message.includes('讨论只读 guard 安装失败') && message.includes('tools.guard')));
  assert.equal((await intent.execute({ action: 'show', id: f1.intentId }, ROOT_LEAD)).state, 'open', 'guard 安装失败必须回滚 delegated');

  // F2：guard 调用抛错 → remove 返回假值兜底 clear；原错进 warn 与回滚原因。
  const f2 = await newReply();
  assert.equal((await intent.execute({ action: 'show', id: f2.intentId }, ROOT_LEAD)).state, 'delegated');
  const removedF2 = [];
  let clearedF2 = 0;
  let clearThisF2 = null;
  const inboxF2 = { remove(id) { removedF2.push(id); return false; }, clear() { clearedF2 += 1; clearThisF2 = this; } };
  const agentF2 = {
    id: 'guard-throws', session: { id: 'guard-throws', header: { origin: 'subagent' } },
    ctx: { tools: { guard() { throw new Error('guard unavailable'); } } }, inbox: inboxF2,
  };
  warnedAt = h.warnings.length;
  assert.doesNotThrow(() => inbox({ agent: agentF2, message: dispatchMessage('msg-f2', f2.prompt) }));
  assert.deepEqual(removedF2, ['msg-f2']);
  assert.equal(clearedF2, 1, 'remove 未命中时用 clear 兜底');
  assert.equal(clearThisF2, inboxF2, 'clear 保留 inbox 作为 this');
  assert.ok(h.warnings.slice(warnedAt).some((message) => message.includes('guard unavailable')));
  assert.equal((await intent.execute({ action: 'show', id: f2.intentId }, ROOT_LEAD)).state, 'open');

  // F3：guard 已装但 Agent 生命周期登记抛错 → 立即撤销 guard，再回滚 intent 并撤回消息。
  const f3 = await newReply();
  assert.equal((await intent.execute({ action: 'show', id: f3.intentId }, ROOT_LEAD)).state, 'delegated');
  let disposedF3 = 0;
  const removedF3 = [];
  const agentF3 = {
    id: 'effect-throws', session: { id: 'effect-throws', header: { origin: 'subagent' } },
    ctx: { tools: { guard() { return () => { disposedF3 += 1; }; } }, effect() { throw new Error('agent effect down'); } },
    inbox: { remove(id) { removedF3.push(id); return true; } },
  };
  warnedAt = h.warnings.length;
  assert.doesNotThrow(() => inbox({ agent: agentF3, message: dispatchMessage('msg-f3', f3.prompt) }));
  assert.equal(disposedF3, 1, '生命周期登记失败必须释放已安装的 guard');
  assert.deepEqual(removedF3, ['msg-f3']);
  assert.ok(h.warnings.slice(warnedAt).some((message) => message.includes('agent effect down')));
  assert.equal((await intent.execute({ action: 'show', id: f3.intentId }, ROOT_LEAD)).state, 'open');

  // F4：guard 安装失败后撤回本身抛错 → handler 不崩，记 warn；原语义不调用 clear。
  const f4 = await newReply();
  let clearedF4 = 0;
  const agentF4 = {
    id: 'withdraw-throws', session: { id: 'withdraw-throws', header: { origin: 'subagent' } }, ctx: { tools: {} },
    inbox: { remove() { throw new Error('remove down'); }, clear() { clearedF4 += 1; } },
  };
  warnedAt = h.warnings.length;
  assert.doesNotThrow(() => inbox({ agent: agentF4, message: dispatchMessage('msg-f4', f4.prompt) }));
  assert.equal(clearedF4, 0);
  const withdrawWarnings = h.warnings.slice(warnedAt);
  assert.ok(withdrawWarnings.some((message) => message.includes('讨论只读 guard 安装失败')));
  assert.ok(withdrawWarnings.some((message) => message.includes('讨论消息撤回失败：remove down')));
  assert.equal((await intent.execute({ action: 'show', id: f4.intentId }, ROOT_LEAD)).state, 'open');

  // 普通子代理：没有 discussion 派单句式，不装 guard、不误伤。
  const ordinaryGuards = [];
  const ordinary = {
    id: 'ordinary-child', session: { id: 'ordinary-child', header: { origin: 'subagent' } },
    ctx: { tools: { guard(policy) { ordinaryGuards.push(policy); return () => {}; } } },
  };
  inbox({ agent: ordinary, message: dispatchMessage('ordinary-msg', '你被派了一件事：请做普通任务。') });
  assert.equal(ordinaryGuards.length, 0);

  // ── agent/created 恢复：持久 child→intent 关系（含 agent.ctx.effect 保留 this）与冷恢复 nextStep。
  const restored = await newReply();
  const restoredGuards = [];
  const restoredTools = { guard(policy) { restoredGuards.push({ policy, tools: this }); return () => {}; } };
  const restoredEffectCalls = [];
  const restoredAgent = {
    id: 'restored-child', session: { id: 'restored-child', header: { origin: 'subagent' } },
    ctx: {
      tools: restoredTools,
      effect(fn, label) { restoredEffectCalls.push({ self: this, label, cleanup: fn() }); return () => {}; },
    },
  };
  const bound = await org.execute({ action: 'bind', seat_id: restored.seatId, id: restored.intentId, token: restored.token }, { agent: restoredAgent });
  assert.equal(bound.ok, true, bound.reason);
  assert.doesNotThrow(() => created({ agent: restoredAgent, source: 'resume' }));
  assert.equal(restoredGuards.length, 1);
  assert.equal(restoredGuards[0].tools, restoredTools);
  assert.match(restoredGuards[0].policy({ name: 'write', arguments: {} }), /只读模式/);
  assert.equal(restoredGuards[0].policy({ name: 'read', arguments: {} }), undefined);
  assert.equal(restoredEffectCalls.length, 1);
  assert.equal(restoredEffectCalls[0].self, restoredAgent.ctx, 'agent.ctx.effect 保留 agent.ctx 为 this');
  assert.equal(restoredEffectCalls[0].label, 'mind-discussion-readonly');

  const coldGuards = [];
  const coldAgent = {
    id: 'cold-child', session: { id: 'cold-child', header: { origin: 'subagent' } },
    ctx: { tools: { guard(policy) { coldGuards.push(policy); return () => {}; } } },
    inbox: { nextTurn: [{ content: [{ type: 'text', text: '普通待办，不含派单句式' }] }], nextStep: [{ content: [{ type: 'text', text: restored.prompt }] }] },
  };
  assert.doesNotThrow(() => created({ agent: coldAgent, source: 'resume' }));
  assert.equal(coldGuards.length, 1, '冷恢复从 nextStep 待处理消息找回 dispatch intent');
  assert.match(coldGuards[0]({ name: 'remember', arguments: {} }), /只读模式/);

  // agent/created 恢复时 guard 安装抛错：原错外传（串行闸阻断），并留下 warn。
  const brokenAgent = {
    id: 'broken-restore', session: { id: 'broken-restore', header: { origin: 'subagent' } },
    ctx: { tools: { guard() { throw new Error('restore guard down'); } } },
    inbox: { nextTurn: [{ content: [{ type: 'text', text: restored.prompt }] }], nextStep: [] },
  };
  warnedAt = h.warnings.length;
  assert.throws(() => created({ agent: brokenAgent, source: 'resume' }), /restore guard down/, 'agent/created 抛错仍阻断创建/恢复');
  assert.ok(h.warnings.slice(warnedAt).some((message) => message.includes('讨论子代理恢复只读 guard 失败') && message.includes('restore guard down')));

  // ── agents 注入回调：只扫描适配层 listAgents 的返回；agents 晚到/替换即时反映，list 抛错按 [] 不炸回调。
  assert.equal(h.injected.length, 1);
  const injected = h.injected[0];
  assert.deepEqual(injected.names, ['agents']);
  assert.equal(injected.ran, false);
  const injectedReply = await newReply();
  const injectedGuards = [];
  const injectedAgent = {
    id: 'injected-child', session: { id: 'injected-child', header: { origin: 'subagent' } },
    ctx: { tools: { guard(policy) { injectedGuards.push(policy); return () => {}; } } },
  };
  assert.equal((await org.execute({ action: 'bind', seat_id: injectedReply.seatId, id: injectedReply.intentId, token: injectedReply.token }, { agent: injectedAgent })).ok, true);
  assert.doesNotThrow(() => injected.callback());
  assert.equal(injectedGuards.length, 0, 'agents 服务尚未出现时扫描为空，不崩');
  h.services.agents = { list() { return [injectedAgent]; } };
  assert.doesNotThrow(() => injected.callback());
  assert.equal(injectedGuards.length, 1, 'agents 晚到后注入回调恢复只读 guard');
  assert.match(injectedGuards[0]({ name: 'write', arguments: {} }), /只读模式/);
  h.services.agents = { list() { throw new Error('agents list down'); } };
  assert.doesNotThrow(() => injected.callback(), 'list 抛错由适配器归一为 []，不炸注入回调');

  // 重复 created 不重复装 guard（幂等）。
  created({ agent: injectedAgent, source: 'resume' });
  assert.equal(injectedGuards.length, 1);
});

test('host-p3 生产入口：session/event 与 skills/change 经适配层订阅，保留折叠、失效标记与重扫、关闭后不抛', async (t) => {
  const h = bootProduction(t, {
    skills: { get: async (name) => (name === 'draw' ? { name: 'draw' } : undefined) },
    posts: [{ id: 'post-art', name: '美术', identity: '我是美术。', rules: ['先看规范。'], skills: ['draw'] }],
    seed({ dbFile }) {
      const seedDb = openIndex(dbFile);
      try {
        const now = Date.now();
        seedDb.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
          VALUES (?,?,?,?, 'active', ?, ?)`).run('art', 'post-art', 'gameX', '[]', now, now);
      } finally { seedDb.close(); }
    },
  });
  await settle();
  assert.deepEqual([...h.handlers.keys()], [
    'agent/inbox/inserted', 'agent/created', 'agent/disposed', 'session/event', 'skills/change',
  ], '事件订阅经适配层且顺序不变');
  const eventHandler = h.handlers.get('session/event');
  const skillsHandler = h.handlers.get('skills/change');
  assert.equal(typeof eventHandler, 'function');
  assert.equal(typeof skillsHandler, 'function');

  // session/event：mind/item-asserted 仍经 replay 折进索引，可按 id 回读。
  eventHandler(
    { header: { id: 'p3-session' } },
    { seq: 1, time: Date.now(), type: 'mind/item-asserted', data: {
      id: 'i_p3_event', kind: 'fact', title: 'P3 事件经适配层折进索引', scope: 'org',
      sourceType: 'verified', trust: 'A', evidence: '核对过',
    } },
  );
  const recalled = await h.tools.get('recall').execute({ ids: ['i_p3_event'] }, {});
  assert.equal(recalled.ok, true, recalled.reason);
  assert.equal(recalled.items.length, 1);
  assert.equal(recalled.items[0].title, 'P3 事件经适配层折进索引');
  assert.doesNotThrow(() => eventHandler({ header: { id: 'p3-session' } }, { seq: 2, type: 'message', data: {} }));

  // skills/change：同步标 stale 并留痕，随后后台重扫恢复 resolved 与新 checked_at。
  const readRef = () => {
    const side = new DatabaseSync(h.dbFile);
    try {
      return side.prepare("SELECT resolved, checked_at FROM b_skill_refs WHERE seat_id='art' AND name='draw'").get();
    } finally { side.close(); }
  };
  const before = readRef();
  assert.ok(before, '启动扫描应写出技能引用');
  assert.ok(before.checked_at > 0);
  assert.equal(before.resolved, 1);
  const logsBefore = h.logs.length;
  assert.doesNotThrow(() => skillsHandler({}, { seq: 3, type: 'skills/change' }));
  assert.ok(h.logs.slice(logsBefore).some((message) => /待复验/.test(message)), '收到 skills/change 必须留痕');
  await settle();
  const after = readRef();
  assert.ok(after, '失效只归零不删行');
  assert.equal(after.resolved, 1, '重扫后技能仍解析为可用');
  assert.ok(after.checked_at > 0, '重扫写入新的 checked_at');

  // 库关闭后事件仍可能触发：两个 handler 都不许把异常抛回宿主。
  await h.unload();
  const warningsBefore = h.warnings.length;
  assert.doesNotThrow(() => skillsHandler({}, { seq: 4, type: 'skills/change' }));
  assert.ok(h.warnings.slice(warningsBefore).some((message) => /技能/.test(message)), 'skills/change 关闭后失败要留日志');
  assert.doesNotThrow(() => eventHandler({ header: { id: 'p3-session' } }, { seq: 5, type: 'mind/item-asserted', data: { id: 'i_after_close' } }));
  assert.ok(h.warnings.slice(warningsBefore).some((message) => message.includes('replay failed')));
});
