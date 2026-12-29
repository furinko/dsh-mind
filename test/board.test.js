// ── 心智空间：宿主半（只读路由 + 快照）+ 浏览器半的形状 ──
//
// 两条边界必须先钉死，否则又是"测得很绿、真机一装就空白"：
// 1. 路由走 `webServer.register()`，**绝不碰 `/api`**（那条通道被 dsh-api-* 占着，挤不进去）；
// 2. 快照**只读**：库文件的 size+mtime 读前读后必须一模一样。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { openIndex } from '../src/db.js';
import { write, setState } from '../src/memory.js';
import { configureEmbedder, createEmbedder, resetEmbedRuntime } from '../src/embed.js';
import { openSeat } from '../src/org.js';
import { openProject } from '../src/projects.js';
import { openIntent, setIntentBlocked } from '../src/intents.js';
import { getDoc } from '../src/docs.js';
import { proposeCandidate } from '../src/doc-candidates.js';
import { executeBoardAction } from '../src/board-actions.js';
import { boardSnapshot, registerBoardRoute, BOARD_PATH, BOARD_ACTION_PATH } from '../src/board.js';
import { createHostAdapter } from '../src/host/index.js';
import { createTempDir } from './helpers/temp-dir.js';

/** P3 新签名：board.js 只收适配层端口（路由挂载 + 单一软取），不再接收 raw ctx。 */
const boardOpts = (ctx, extra = {}) => {
  const host = createHostAdapter(ctx);
  return { registerRoutes: host.registerRoutes, getService: host.getService, ...extra };
};

test('向量故障只显示状态与待补计数，看板不探测服务、不回传故障原文', async (t) => {
  const db = openIndex(':memory:');
  t.after(() => { configureEmbedder(null); resetEmbedRuntime(); db.close(); });
  const item = write(db, {
    kind: 'fact', scope: 'org', sourceType: 'verified', supports: [],
    title: '货架校验', evidence: '测过', ifWrong: '找不到零件',
  });
  assert.ok(item.ok, item.reason);
  assert.equal(boardSnapshot(db).memory.embedding, undefined);
  let calls = 0;
  const provider = createEmbedder({
    endpoint: 'https://private.invalid', model: 'internal-model',
    fetchImpl: async () => {
      if (++calls === 1) throw new Error('私有故障信息');
      return { ok: true, json: async () => ({ data: [{ embedding: [1] }] }) };
    },
  });
  configureEmbedder(provider);
  await provider.embedOne('离线');
  for (const memoryOnly of [true, false]) {
    const snap = boardSnapshot(db, { memoryOnly });
    assert.deepEqual(snap.memory.embedding, { failed: true, pending: 1 });
    assert.doesNotMatch(JSON.stringify(snap), /私有故障信息|private\.invalid|internal-model/);
  }
  await provider.embedOne('恢复');
  assert.equal(boardSnapshot(db).memory.embedding.failed, false);
  assert.equal(calls, 2);
});

test('归档候选预览只从根会话认证动作读取，公开快照不带会话及原文', (t) => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  const input = { sessionId: 'private-sid', title: '草稿私有标题', excerpt: '草稿私有原文', reason: '私有触发原因' };
  const { id } = proposeCandidate(db, { ...input, now: 42 });
  const snapshot = boardSnapshot(db);
  assert.deepEqual(snapshot.docs.candidates.map((c) => ({ ...c })), [{ id, createdAt: 42 }]);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-sid|草稿私有|私有触发/);
  const action = { action: 'doc_candidate_list' };
  assert.equal(executeBoardAction(db, action).ok, false);
  const agent = { session: { id: 'lead', header: {} } };
  const result = executeBoardAction(db, action, { agent });
  assert.equal(result.ok, true);
  assert.deepEqual(result.candidates, [{ ...input, id, createdAt: 42 }]);
});

test('快照：席位 / 任务 / 记忆三块都在，且不吐正文', () => {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
  write(db, {
    kind: 'fact', title: '看板能看到这条标题', scope: 'project:repos', sourceType: 'verified',
    evidence: '核对过', supports: [], ifWrong: '行为会不同', body: '这段正文不该出现在看板里',
  });
  const snap = boardSnapshot(db);
  assert.equal(snap.ok, true);
  assert.equal(snap.now.totals.activeSeats, 1);
  assert.equal(snap.memory.recent.length, 1);
  assert.match(snap.memory.recent[0].title, /看板能看到这条标题/);
  assert.equal(snap.memory.totals.edges, 0, '席位关系边不能冒充结论证据边');
  assert.equal(snap.memory.totals.graphEdges, 1, '席位关系边应单独报图关系数量');
  // **正文不外泄**：快照里不许出现 body 字段
  assert.doesNotMatch(JSON.stringify(snap), /正文不该出现在看板里/);
  db.close();
});

test('快照：derived_from 才是证据边，图关系另算', () => {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 's1', post_id: 'p1', project_id: 'proj' });
  const base = { kind: 'fact', sourceType: 'verified', evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'project:proj' };
  const a = write(db, { ...base, title: '观察甲' });
  const b = write(db, { ...base, title: '观察乙' });
  const conclusion = write(db, {
    ...base, kind: 'lesson', title: '两条观察形成结论',
    derivedFrom: [{ id: a.id, polarity: 'supports' }, { id: b.id, polarity: 'supports' }],
  });
  assert.equal(conclusion.ok, true, conclusion.reason);
  const snap = boardSnapshot(db);
  assert.equal(snap.memory.totals.edges, 2);
  assert.equal(snap.memory.totals.graphEdges, 1);
  db.close();
});

test('快照：Project、控制面阻塞与活动摘要在，正文仍不外泄', () => {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 'owner', post_id: 'plugin-eng', project_id: 'gameX' });
  openProject(db, { project_id: 'gameX', goal: '完成垂直切片', owner_seat_id: 'owner', now: 1 });
  const opened = openIntent(db, { title: '角色工作包', criteria: '通过验收', projectId: 'gameX', now: 2 });
  setIntentBlocked(db, {
    id: opened.id, blocked: true, reason: '等待用户方向', callerIsLead: true, now: 3,
  });
  const snap = boardSnapshot(db);
  assert.equal(snap.now.projects.length, 1);
  assert.equal(snap.now.projects[0].goal, '完成垂直切片');
  assert.equal(snap.now.projects[0].openTasks, 1);
  assert.equal(snap.now.totals.blocked, 1);
  assert.equal(snap.now.totals.rejected, 0);
  db.close();
});

test('快照：Project 讨论序号与活动时刻驱动 UI 按需对账，不携带讨论正文', () => {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 'owner', post_id: 'plugin-eng', project_id: 'gameX' });
  openProject(db, { project_id: 'gameX', goal: '验证讨论失效信号', owner_seat_id: 'owner', now: 1 });
  const opened = openIntent(db, { title: '只读回复', criteria: '通过', projectId: 'gameX', now: 2 });
  db.prepare(`INSERT INTO b_project_discussion(project_id,seq,kind,seat_id,intent_id,attempt,created_at)
    VALUES('gameX',4,'dispatch','owner',?,1,5)`).run(opened.id);
  const first = boardSnapshot(db).now.projects[0];
  assert.equal(first.discussionSeq, 4);
  assert.equal(first.discussionActivityAt, 5);
  assert.equal('body' in first, false, '失效信号不能携带讨论正文');
  db.prepare('UPDATE b_intents SET last_activity_at = 20 WHERE id = ?').run(opened.id);
  const changed = boardSnapshot(db).now.projects[0];
  assert.equal(changed.discussionSeq, 4);
  assert.equal(changed.discussionActivityAt, 20, '同 seq 的状态/返工活动也必须使旧快照失效');
  db.close();
});

test('只读：快照跑完，库文件 size 与 mtime 都不变', () => {
  const dir = createTempDir('mind-board-');
  const file = join(dir, 'idx.db');
  const db = openIndex(file);
  openSeat(db, { seat_id: 's1', post_id: 'p1', project_id: 'proj' });
  write(db, {
    kind: 'fact', title: '只读测试用条目', scope: 'project:proj', sourceType: 'verified',
    evidence: '核对过', supports: [], ifWrong: '行为会不同',
  });
  const before = statSync(file);
  boardSnapshot(db);
  const after = statSync(file);
  assert.equal(after.size, before.size, '快照不许改库的大小');
  assert.equal(after.mtimeMs, before.mtimeMs, '快照不许触发写入');
  db.close();
});

test('路由：挂到 webServer 上的是 /mind-board/snapshot，且不经过 /api', () => {
  const registered = [];
  const ctx = { get: (name) => (name === 'webServer' ? { register: (r) => { registered.push(r); return () => {}; } } : undefined) };
  const db = openIndex(':memory:');
  const r = registerBoardRoute(db, boardOpts(ctx));
  assert.equal(r.registered, true);
  assert.equal(registered.length, 2);
  const snapRoute = registered.find((r) => r.path === BOARD_PATH);
  const actionRoute = registered.find((r) => r.path === BOARD_ACTION_PATH);
  assert.ok(snapRoute && actionRoute);
  assert.equal(snapRoute.kind, 'exact');
  assert.equal(actionRoute.kind, 'exact');
  assert.equal(actionRoute.auth, 'required', '写/读正文的动作路由必须要求宿主认证');
  assert.ok(!BOARD_PATH.startsWith('/api'), '不许占用 /api —— 那条通道已被 dsh-api-* 占满');
  db.close();
});

test('路由：GET 由插件 handler 返回 200 + JSON，POST 命中自己的 405 标记', async () => {
  const routes = [];
  const ctx = { get: () => ({ register: (route) => { routes.push(route); return () => {}; } }) };
  const db = openIndex(':memory:');
  assert.equal(registerBoardRoute(db, boardOpts(ctx)).registered, true);
  const respond = async (method) => {
    const out = { status: null, headers: null, body: null };
    const res = {
      writeHead(status, headers) { out.status = status; out.headers = headers; },
      end(body) { out.body = body ?? null; },
    };
    await routes[0].handler({ method, url: BOARD_PATH }, res);
    return out;
  };
  const get = await respond('GET');
  assert.equal(get.status, 200);
  assert.match(get.headers['content-type'], /^application\/json/);
  assert.equal(JSON.parse(get.body).ok, true);
  const post = await respond('POST');
  assert.equal(post.status, 405);
  assert.match(post.body, /^mind-board-route-alive/);
  db.close();
});

test('路由：disposer 交给 ctx.effect，卸载时不留死路由', () => {
  const routes = new Map();
  let dispose;
  const ctx = {
    get: () => ({
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    }),
    effect(fn, label) {
      assert.equal(label, 'mind-board-route');
      dispose = fn();
      return fn;
    },
  };
  const db = openIndex(':memory:');
  assert.equal(registerBoardRoute(db, boardOpts(ctx)).registered, true);
  assert.equal(routes.has(BOARD_PATH), true);
  assert.equal(routes.has(BOARD_ACTION_PATH), true);
  dispose();
  assert.equal(routes.has(BOARD_PATH), false);
  assert.equal(routes.has(BOARD_ACTION_PATH), false);
  db.close();
});

test('路由：读取 webServer 抛错时保留真实原因，且不影响插件继续装配', () => {
  const db = openIndex(':memory:');
  const r = registerBoardRoute(db, boardOpts({
    get() { throw new Error('cannot get required service "webServer" in inactive context'); },
  }));
  assert.equal(r.registered, false);
  assert.match(r.reason, /读取 webServer 失败/);
  assert.match(r.reason, /inactive context/);
  db.close();
});

test('路由：宿主没有 webServer 时如实说没挂上，不假装成功', () => {
  const db = openIndex(':memory:');
  const r = registerBoardRoute(db, boardOpts({ get: () => undefined }));
  assert.equal(r.registered, false);
  assert.match(r.reason, /webServer/);
  db.close();
});

test('路由：撞车（宿主抛）时如实报错，不静默', () => {
  const ctx = { get: () => ({ register: () => { throw new Error('duplicate exact route "/mind-board/snapshot"'); } }) };
  const db = openIndex(':memory:');
  const r = registerBoardRoute(db, boardOpts(ctx));
  assert.equal(r.registered, false);
  assert.match(r.reason, /duplicate/);
  db.close();
});

test('浏览器半：文件是宿主认的 ModuleLoader 形状，id 与包名一致', () => {
  const src = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
  // 只看**代码**：注释里出现 `document.body` 不算违规（那里正是在写"不许这么做"）
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/^\s*\*.*$/gm, '');
  assert.match(code, /window\.__ModuleLoader__\.load\(\{/, '必须是宿主客户端模块格式');
  assert.match(code, /id:\s*'dsh-mind'/, 'id 必须等于包名');
  assert.match(code, /require\('react'\)/, 'React 从宿主模块表拿');
  assert.doesNotMatch(code, /require\('@deepseek-ai\/dsh-client-ui-/, '不许 require 任何宿主 UI 包');
  assert.match(code, /\$\{SNAPSHOT_PATH\}/, '数据走自己那条只读路由');
  assert.doesNotMatch(code, /createElement\('iframe'|document\.body/, '不许 iframe、不许碰 body');
  assert.doesNotMatch(code, /remote\.commands\.execute/, '讨论读写不再走 remote.commands.execute（会写 command/run+done 日志）');
  assert.doesNotMatch(code, /['"]\/mind-discussion/, 'UI 不再拼接 /mind-discussion slash 命令调用');
  assert.match(code, /after:\s*currentAfter/, '刷新必须携带 after=seq 增量游标');
  assert.match(code, /BOARD_ACTION_PATH/, '看板动作走认证的 /mind-board/action 路由，不写会话日志');
  assert.match(code, /method:\s*'POST'/, '看板动作 POST 只发往认证路由');
  assert.doesNotMatch(code, /\/api\//, '不碰 /api');
});

test('浏览器半：讨论读写走认证 /mind-board/action 而非 remote.commands，不引入点号服务键', async () => {
  const source = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
  const fetchCalls = [];
  const commandCalls = [];
  const registered = [];
  const sandboxFetch = async (url, init) => {
    fetchCalls.push([url, init]);
    const body = JSON.parse(init.body);
    if (body.session_id === 'session-denied') {
      return { ok: false, status: 403, json: async () => ({ ok: false, reason: 'peer denied' }) };
    }
    return {
      ok: true, status: 200,
      json: async () => ({ ok: true, action: body.action, entries: ['seq-1'] }),
    };
  };
  let definition;
  runInNewContext(source, {
    window: { __ModuleLoader__: { load(value) { definition = value; } } },
    fetch: sandboxFetch, AbortController, setTimeout, clearTimeout,
  });
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react', 'React 仍由宿主模块表提供');
    return { createElement: () => null };
  });
  const clientInject = Array.from(plugin.inject);
  assert.deepEqual(clientInject, ['slots', 'locale'], '讨论改走 HTTP 后不再依赖 remote / remote:commands');
  for (const key of clientInject) {
    assert.doesNotMatch(key, /^(?:remote|connection|uiSession)\./, `inject 服务键不得用点号关联写法：${key}`);
  }

  const ctx = {
    get(key) {
      if (key === 'remote') return { commands: { execute: (...args) => { commandCalls.push(args); } } };
      if (key === 'locale') return { register: () => () => {} };
      return undefined;
    },
    effect: (fn) => fn(),
    slots: {
      inject(slot, register) { assert.ok(slot === 'sidebar.panellist' || slot === 'conversation.session.header.actions', `未预期的插槽：${slot}`); return register(); },
      register(options, component) { registered.push([options, component]); return () => {}; },
    },
  };
  plugin.apply(ctx);
  const main = registered.find(([options]) => options.name === 'main');
  assert.ok(main, 'main 槽仍登记看板入口');
  const face = main[0].inject();
  const normalize = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(normalize(await face.runDiscussion('session-root-1', { action: 'list', project_id: 'p-alpha' })), {
    ok: true, action: 'discussion_list', entries: ['seq-1'],
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0][0], BOARD_ACTION_PATH);
  assert.equal(fetchCalls[0][1].method, 'POST');
  assert.ok(fetchCalls[0][1].signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(fetchCalls[0][1].body), {
    action: 'discussion_list', project_id: 'p-alpha', session_id: 'session-root-1',
  });
  assert.deepEqual(normalize(await face.runDiscussion('session-denied', { action: 'list' })), {
    ok: false, reason: 'peer denied',
  });
  assert.equal(commandCalls.length, 0, '全程不调用 remote.commands.execute');
});

test('认证动作路由：非 owner 403、非 POST 405、坏 JSON 400；owner 的请求交给同一 action 处理器', async () => {
  const routes = [];
  const ctx = { get: () => ({ register: (route) => { routes.push(route); return () => {}; } }) };
  const db = openIndex(':memory:');
  try {
    assert.equal(registerBoardRoute(db, boardOpts(ctx)).registered, true);
    const actionRoute = routes.find((r) => r.path === BOARD_ACTION_PATH);
    assert.ok(actionRoute);
    const call = async (method, body, peer) => {
      const out = { status: null, body: null };
      const res = { writeHead(s) { out.status = s; }, end(b) { out.body = b ?? null; } };
      const req = {
        method,
        async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(body); },
      };
      await actionRoute.handler(req, res, peer);
      return { status: out.status, json: out.body ? JSON.parse(out.body) : null };
    };
    const unauth = await call('POST', '{}', undefined);
    assert.equal(unauth.status, 403);
    assert.equal(unauth.json.ok, false);
    const wrongMethod = await call('GET', undefined, { principal: { kind: 'owner' }, id: 'owner-1' });
    assert.equal(wrongMethod.status, 405);
    const owner = { principal: { kind: 'owner' }, id: 'owner-1' };
    const bad = await call('POST', '{bad', owner);
    assert.equal(bad.status, 400);
    const valid = await call('POST', JSON.stringify({ action: 'doc_save', title: '路由文档', body: '正文', scope: 'org' }), owner);
    assert.equal(valid.status, 200);
    assert.equal(valid.json.ok, true);
    assert.equal(getDoc(db, { id: valid.json.id, viewer: { member: 'lead', lead: true, projects: [] } }).body, '正文');
  } finally { db.close(); }
});

test('快照：待验收任务带验收标准、交卷说明与产物摘要，已打回任务带最近理由，供看板直接操作', () => {
  const db = openIndex(':memory:');
  try {
    const opened = openIntent(db, { callerIsLead: true, title: '看板验收展示', criteria: '接口 200 且回归通过', now: 1 });
    db.prepare("UPDATE b_intents SET state = 'submitted', result = ?, last_activity_at = 123 WHERE id = ?")
      .run('已完成改动\n第二行细节', opened.id);
    db.prepare("INSERT INTO b_attempts(intent_id, attempt, result, submit_auth, submitted_at) VALUES(?, 1, ?, 'token', 123)")
      .run(opened.id, '已完成改动\n第二行细节');
    db.prepare('UPDATE b_intents SET artifacts = ? WHERE id = ?').run(JSON.stringify([
      { ref: 'src/demo.js', kind: 'file', note: '主改动' },
      { ref: 'https://example.test/mr/1', kind: 'url', note: 'MR' },
    ]), opened.id);
    const snap = boardSnapshot(db);
    const item = snap.now.submitted[0];
    assert.equal(item.id, opened.id);
    assert.equal(item.criteria, '接口 200 且回归通过');
    assert.equal(item.resultHead, '已完成改动');
    assert.match(item.resultText, /第二行细节/);
    assert.equal(item.resultTruncated, false);
    assert.equal(item.artifactCount, 2);
    assert.deepEqual(item.artifacts.map((a) => [a.ref, a.kind, a.note]), [
      ['src/demo.js', 'file', '主改动'], ['https://example.test/mr/1', 'url', 'MR'],
    ]);

    // 长交卷说明截断，避免看板快照无限膨胀。
    const longText = '长'.repeat(1500);
    db.prepare('UPDATE b_intents SET result = ? WHERE id = ?').run(longText, opened.id);
    db.prepare('UPDATE b_attempts SET result = ? WHERE intent_id = ?').run(longText, opened.id);
    const capped = boardSnapshot(db).now.submitted[0];
    assert.equal(capped.resultTruncated, true);
    assert.equal(capped.resultText.length, 1201);

    // 打回后进入 rejected 列表，并带出最近一次打回理由。
    db.prepare("UPDATE b_intents SET state = 'rejected', last_activity_at = 200 WHERE id = ?").run(opened.id);
    db.prepare("UPDATE b_attempts SET verdict = 'rejected', note = '请补边界测试', decided_at = 200 WHERE intent_id = ?").run(opened.id);
    const after = boardSnapshot(db);
    assert.equal(after.now.submitted.length, 0);
    assert.equal(after.now.rejected[0].id, opened.id);
    assert.equal(after.now.rejected[0].lastNote, '请补边界测试');
    assert.equal(after.now.rejected[0].rejectedAt, 200);
  } finally { db.close(); }
});

test('快照：工作流账本带切片与缺口，但不吐 rootSessionId，长文本在快照侧截断', async () => {
  const { createPlan } = await import('../src/workflow.js');
  const { progressPlan } = await import('../src/workflow.js');
  const db = openIndex(':memory:');
  try {
    const made = createPlan(db, {
      goal: '目'.repeat(700), rootSessionId: 'session-private-root-id', actor: 'session-private-root-id',
      slices: [
        { title: '实现切片', route: 'delegate', required_role: 'dev', deliverable: '核'.repeat(5000), write_scope: 'w'.repeat(5000), acceptance: '测'.repeat(5000) },
        { title: 'Lead 小改', route: 'self', m0_reason: '小且可逆' },
      ],
    });
    assert.equal(made.ok, true, made.reason);
    const pr = progressPlan(db, {
      planId: made.planId, satisfied: false, inLoop: false, progressing: true,
      nextActor: 'session-private-root-id', instruction: '长'.repeat(5000),
    });
    assert.equal(pr.ok, true, pr.reason);
    const snap = boardSnapshot(db);
    assert.equal(snap.workflow.plans.length, 1);
    const p = snap.workflow.plans[0];
    assert.equal(p.id, made.planId);
    assert.equal(p.rootSessionId, undefined);
    assert.equal(p.root_session_id, undefined);
    assert.ok(p.goal.length <= 601, '快照侧长 goal 必须截断');
    assert.ok(p.progress.instruction.length <= 601, '快照侧长 instruction 必须截断');
    assert.equal(p.progress.nextActor, 'lead', 'nextActor 里的根会话 id 必须脱敏');
    assert.equal('write_scope' in p.slices[0], false, '快照不应保留未裁切的 snake 重复键');
    assert.ok(p.slices[0].writeScope.length <= 301, '快照侧长 writeScope 必须截断');
    assert.ok(p.slices[0].acceptance.length <= 601 && p.slices[0].deliverable.length <= 601);
    assert.equal(p.slices.length, 2);
    assert.equal(p.slices[0].route, 'delegate');
    assert.ok(p.gaps.some((g) => g.code === 'delegate-unassigned'));
    assert.equal(JSON.stringify(snap).includes('session-private-root-id'), false);
  } finally { db.close(); }
});

test('快照记忆列表默认只列 active/disputed，筛选在 LIMIT 前生效且 matchedCount 一致', () => {
  const db = openIndex(':memory:');
  try {
    for (let i = 0; i < 45; i++) {
      write(db, { kind: 'fact', title: `项目事实${i}`, scope: 'project:repos', sourceType: 'verified', evidence: '核对', supports: [], ifWrong: '改回' });
    }
    write(db, { kind: 'lesson', title: '唯一结论条目', scope: 'project:repos', sourceType: 'verified', evidence: '实测', supports: [], ifWrong: '误用' });
    const old = write(db, { kind: 'fact', title: '已被取代的旧参数', scope: 'project:repos', sourceType: 'verified', evidence: '旧证据', supports: [], ifWrong: '旧行为' });
    assert.equal(setState(db, old.id, 'superseded').ok, true);
    write(db, { kind: 'fact', title: '另一项目的记录', scope: 'project:other', sourceType: 'verified', evidence: '核对', supports: [], ifWrong: '误用' });

    const base = boardSnapshot(db).memory;
    assert.equal(base.recent.some((r) => r.state === 'superseded'), false, '默认最近列表不混入已取代旧条');
    assert.equal(base.matchedCount, 47, '默认 matchedCount 与 active/disputed 可读存量一致');

    const lessonOnly = boardSnapshot(db, { kind: 'lesson' }).memory;
    assert.equal(lessonOnly.recent.length, 1, 'kind 过滤在 LIMIT 前生效（45 条 fact 不会挤掉 lesson）');
    assert.equal(lessonOnly.recent[0].title, '唯一结论条目');
    assert.equal(lessonOnly.matchedCount, 1);

    const scoped = boardSnapshot(db, { scope: 'project:other' }).memory;
    assert.equal(scoped.recent.length, 1);
    assert.equal(scoped.recent[0].scope, 'project:other');
    assert.equal(scoped.matchedCount, 1);
  } finally { db.close(); }
});

test('memory_get 认证动作：根 Lead 取回完整正文/证据/反事实，非根拒绝，未知 id 可读失败', async () => {
  const db = openIndex(':memory:');
  try {
    const w = write(db, {
      kind: 'decision', title: '看板详情取全文验证', body: '完整正文段落：只对认证根 Lead 开放', scope: 'org',
      sourceType: 'verified', evidence: '命令退出码 0', ifWrong: '误把标题当正文', supports: [], sourceRef: 'src/board.js',
    });
    assert.equal(w.ok, true);
    const rootArgs = { agent: { session: { id: 'lead-root', header: {} } } };
    const r = await executeBoardAction(db, { action: 'memory_get', id: w.id }, rootArgs);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.item.id, w.id);
    assert.equal(r.item.body, '完整正文段落：只对认证根 Lead 开放');
    assert.equal(r.item.evidence, '命令退出码 0');
    assert.equal(r.item.ifWrong, '误把标题当正文');
    assert.equal(r.item.scope, 'org');

    assert.equal((await executeBoardAction(db, { action: 'memory_get', id: w.id }, { agent: { session: { id: 'sub', header: { origin: 'subagent' } } } })).ok, false, '子代理拒绝');
    assert.equal((await executeBoardAction(db, { action: 'memory_get', id: w.id }, {})).ok, false, '缺会话身份拒绝');
    const missing = await executeBoardAction(db, { action: 'memory_get', id: 'i_missing' }, rootArgs);
    assert.equal(missing.ok, false);
    assert.ok(missing.reason);

    const routes = [];
    const ctx = { get: () => ({ register: (route) => { routes.push(route); return () => {}; } }) };
    assert.equal(registerBoardRoute(db, boardOpts(ctx)).registered, true);
    const actionRoute = routes.find((x) => x.path === BOARD_ACTION_PATH);
    const out = { status: null, body: null };
    const res = { writeHead(s) { out.status = s; }, end(b) { out.body = b ?? null; } };
    const req = {
      method: 'POST', url: BOARD_ACTION_PATH,
      async *[Symbol.asyncIterator]() { yield JSON.stringify({ action: 'memory_get', id: w.id }); },
    };
    await actionRoute.handler(req, res, { principal: { kind: 'owner' }, id: 'owner-1' });
    assert.equal(out.status, 200);
    assert.equal(JSON.parse(out.body).item.body, '完整正文段落：只对认证根 Lead 开放', '认证 action 路由同样能取回详情');

    const snapRoute = routes.find((x) => x.path === BOARD_PATH);
    const sOut = { status: null, body: null };
    const sRes = { writeHead(s) { sOut.status = s; }, end(b) { sOut.body = b ?? null; } };
    write(db, { kind: 'lesson', title: '路由过滤结论', scope: 'project:a', sourceType: 'verified', evidence: '实测', ifWrong: '误用', supports: [] });
    await snapRoute.handler({ method: 'GET', url: `${BOARD_PATH}?kind=lesson&scope=project:a` }, sRes);
    const snapBody = JSON.parse(sOut.body);
    assert.equal(snapBody.memory.recent.length, 1);
    assert.equal(snapBody.memory.recent[0].title, '路由过滤结论');
  } finally { db.close(); }
});
