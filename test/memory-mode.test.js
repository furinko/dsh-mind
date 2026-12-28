/**
 * 纯记忆 / 完整模式隔离与会话权限回归（从 index.test.js 拆出的同主题用例）。
 * 单跑：node --test test/memory-mode.test.js
 */

import { test, after as afterAllTests } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../src/index.js';
import { openIndex } from '../src/db.js';
import { createTempDir } from './helpers/temp-dir.js';

function fakeHost(extraServices = {}) {
  const tools = new Map();
  const handlers = new Map();
  const effects = [];
  const logs = [];
  const sections = [];
  const services = {
    systemPrompt: {
      section(def) {
        sections.push(def);
        return () => {};
      },
    },
    ...extraServices,
  };
  const ctx = {
    profileDir: '.',
    /** 复刻 cordis：只返回已注册的服务，取不到返回 undefined，不抛错 */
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
    on(ev, fn) {
      handlers.set(ev, fn);
      return () => handlers.delete(ev);
    },
    effect(fn) { effects.push(fn()); return fn; },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  return { ctx, tools, handlers, effects, logs, sections, services };
}

const bootedHosts = [];

function boot(opts = {}) {
  // 本机真实环境可能已配置语义通道；除专门测试外清掉，保证 tools/effects 数量与装配结果可复现。
  if (!opts.keepEmbedEnv) {
    for (const key of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[key];
  }
  process.env.MIND_INDEX_DB = opts.db ?? ':memory:';
  if (opts.postsDir !== undefined) process.env.MIND_POSTS_DIR = opts.postsDir;
  else delete process.env.MIND_POSTS_DIR;
  const host = fakeHost(opts.services ?? {});
  if (opts.include) host.ctx.tools.include = opts.include;
  const refreshPosts = apply(host.ctx, { mode: opts.mode });
  bootedHosts.push(host);
  // 壳：`dbFile` 是这次装配实际用的库文件（`:memory:` 时不可另开连接，用例按需换成文件库）
  return { ...host, dbFile: opts.db ?? ':memory:', refreshPosts };
}

/** 本文件装配出来的宿主都先登记；文件结束时先释放它们（关库），共享临时目录 helper 再在进程退出时删目录。 */
afterAllTests(async () => {
  for (const host of bootedHosts) {
    for (const dispose of [...(host.effects ?? [])].reverse()) {
      try { await dispose?.(); } catch { /* 已释放或收尾异常不掩盖主断言 */ }
    }
  }
});



/** 只用于需要真实根 Lead 的生产入口夹具；submit/bind 的缺会话反例仍显式传 {}。 */
const rootCaller = (id, cwd) => ({ agent: { session: { id, header: { cwd } } } });
const ROOT_LEAD = rootCaller('session-fixture-root-lead');


const single = (title, extra = {}) => ({
  kind: 'fact', title, sourceType: 'verified', evidence: '核对过',
  ifWrong: '这条若是错的，行为会不同', supports: [], ...extra,
});


test('两种模式共享同一份查证与引用规则，协作指令单独追加', () => {
  const rules = (mode) => boot({ mode }).sections.find((s) => s.name === 'mind:extract').text();
  const memory = rules('memory');
  assert.match(memory, /材料足够.*直接答/);
  assert.match(memory, /只读 recall/);
  assert.match(memory, /当前接口.*历史行为/);
  assert.match(memory, /本轮所需.*旧案例/);
  assert.ok(rules('full').startsWith(memory + '\n'));
});

test('纯记忆只装配记忆与档案，工作流、岗位及组织操作保持关闭', async () => {
  const routes = [], commands = [], skills = [];
  const service = (list) => ({ register(def) { list.push(def); return () => {}; } });
  const h = boot({ mode: 'memory', services: {
    commands: service(commands), webServer: service(routes), skills: service(skills),
  } });
  assert.deepEqual([...h.tools.keys()].sort(), ['correct', 'document', 'forget', 'recall', 'remember']);
  assert.deepEqual(h.sections.map((s) => s.name), ['mind:catalog', 'mind:extract']);
  assert.deepEqual(skills.map((s) => s.name), ['mind-memory']);
  for (const hint of [skills[0].content, h.sections[1].text()]) assert.match(hint, /scope.*\borg\b/);
  assert.equal(commands.length, 0);
  assert.equal(h.handlers.has('skills/change'), false);
  assert.equal(h.handlers.has('agent/inbox/inserted'), true, '保留已有只读讨论的权限保护');
  assert.doesNotMatch(h.sections[1].text() + skills[0].content, /work_plan|mind-org|mode: "continue"|report op=|路由闸/);
  assert.deepEqual(routes.map((r) => r.path), ['/mind-board/snapshot']);
  let data;
  await routes[0].handler({ method: 'GET' }, { writeHead() {}, end(body) { data = JSON.parse(body); } });
  assert.equal(data.mode, 'memory');
  assert.equal(data.memory.totals.live, 0);
  for (const key of ['now', 'discussion', 'people', 'skills', 'workflow']) assert.equal(key in data, false);
});

test('纯记忆可跨会话核实历史，提示含偏好和固定项，无工单或跨范围捷径', async () => {
  const h = boot({ mode: 'memory' });
  const author = rootCaller('author'), reader = rootCaller('reader');
  const write = (title, opts) => h.tools.get('remember').execute(single(title, opts), author);
  const one = await write('仪表校准先预热五分钟', { scope: 'org', body: '上次冷机基线偏移，须记录温度。' });
  await write('优先列出误差范围', { kind: 'preference', sourceType: 'user-stated', scope: 'org' });
  await write('记录调试条件', { pinned: true, scope: 'org' });
  const text = () => h.sections[0].text(reader);
  assert.doesNotMatch(text(), /席位|项目目标|待处理|未结任务|交接|可能相关/);
  assert.match(text(), /优先列出误差范围/);
  assert.match(text(), /记录调试条件/);
  h.handlers.get('agent/inbox/claimed')({ ...reader, message: {
    source: { kind: 'user' }, content: [{ type: 'text', text: '仪表校准' }],
  } });
  assert.match(text(), /仪表校准先预热五分钟/);
  const recall = h.tools.get('recall');
  assert.match((await recall.execute({ ids: [one.id] }, reader)).items[0].body, /冷机基线偏移/);
  for (const arg of [{ mode: 'continue' }, { member: 'other' }, { cross_seat: true, reason: '测试' }]) {
    assert.equal((await recall.execute(arg, reader)).ok, false);
  }
  assert.equal(recall.parameters.properties.member, undefined);
  assert.equal(recall.parameters.properties.projectId, undefined);
  assert.equal(recall.parameters.properties.cross_seat, undefined);
  assert.doesNotMatch(JSON.stringify(recall.parameters), /continue/);
  h.handlers.get('session/event')(reader.agent.session, { type: 'turn/end', seq: 2 });
  assert.doesNotMatch(text(), /仪表校准先预热五分钟/);
  const doc = h.tools.get('document');
  const saved = await doc.execute({ op: 'write', title: '仪表规程', body: '先查上一班基线' }, author);
  assert.equal((await doc.execute({ op: 'read', id: saved.id }, reader)).doc.body, '先查上一班基线');
});

test('读取历史档案时原文和引用提示分开，搜索及无权读取不附带提示', async () => {
  for (const mode of ['full', 'memory']) {
    const doc = boot({ mode }).tools.get('document');
    const root = rootCaller('reviewer', 'alpha');
    const body = '## 判据\n核实压力读数。\n\n## 原案\n由旧值班人照表复测。';
    const saved = await doc.execute({ op: 'write', title: '仪表核验', scope: 'project:alpha', body }, root);
    const input = { op: 'read', id: saved.id };
    const read = await doc.execute(input, root);
    assert.equal(read.doc.body, body);
    assert.match(read.note, /历史证据.*本轮/);
    assert.equal((await doc.execute({ op: 'search', query: '仪表' }, root)).note, undefined);
    const child = { agent: { session: { id: 'reader', header: { cwd: 'beta', origin: 'subagent' } } } };
    const denied = await doc.execute(input, child);
    assert.equal(denied.ok, false);
    assert.equal(denied.note, undefined);
    assert.equal(denied.doc, undefined);
  }
});

test('只有文档的项目：根会话可读回并检索，其他项目的子会话不可见', async () => {
  for (const mode of ['full', 'memory']) {
    const doc = boot({ mode }).tools.get('document');
    const root = rootCaller('author', 'alpha');
    const child = { agent: { session: { id: 'other', header: { cwd: 'alpha', origin: 'subagent' } } } };
    const saved = await doc.execute({ op: 'write', title: '型材标准', scope: 'project:beta', body: '截面公差' }, root);
    assert.ok(saved.ok);
    const read = { op: 'read', id: saved.id };
    assert.equal((await doc.execute(read, root)).doc.body, '截面公差');
    assert.equal((await doc.execute(read, child)).ok, false);
    for (const query of ['', '型材标准']) {
      const request = { op: 'search', query };
      assert.deepEqual((await doc.execute(request, root)).docs.map(d => d.id), [saved.id]);
      assert.deepEqual((await doc.execute(request, child)).docs, []);
    }
  }
});

test('恢复完整模式时通过宿主会话的序号区间补齐交接', () => {
  const db = join(createTempDir('mind-replay-'), 'idx.db');
  const log = [
    { seq: 0, type: 'user/message', data: { text: '说明' } },
    { seq: 1, type: 'mind/handoff', data: { from: 'editor', to: 'author' } },
    { seq: 2, type: 'turn/end' },
  ];
  const ranges = [];
  const session = { id: 'live', snapshotEvents(from, to) {
    ranges.push([from, to]);
    return log.slice(from, to);
  } };
  const memory = boot({ db, mode: 'memory' });
  memory.handlers.get('session/event')(session, log[1]);
  const full = boot({ db });
  const deliver = full.handlers.get('session/event');
  deliver(session, log[2]);
  deliver(session, log[2]);
  assert.deepEqual(ranges, [[0, 1], [1, 2]]);
  const check = new DatabaseSync(db, { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT weight FROM b_edges WHERE kind='handoff'").get().weight, 1);
    assert.equal(check.prepare('SELECT count(*) AS n FROM b_watermark').get().n, 1);
  } finally { check.close(); }
});

test('显式禁止记录时两种模式都不留草稿，下一轮允许正常归档', async () => {
  for (const mode of ['full', 'memory']) {
    const h = boot({ mode });
    const user = rootCaller('reader');
    const emit = h.handlers.get('session/event');
    let seq = 0;
    const send = (type, data) => emit(user.agent.session, { type, seq: ++seq, data });
    const list = async () => (await h.tools.get('document').execute({ op: 'candidates' }, user)).candidates;
    send('user/message', { text: '请只读复盘这份内部方案，禁止记录。' });
    send('session/title', { title: '内部草稿' });
    send('assistant/message', { text: '内部验收标准和方案定稿' });
    send('turn/end');
    assert.deepEqual(await list(), []);
    send('user/message', { text: '公开方案定稿' });
    send('turn/end');
    const [draft] = await list();
    assert.match(draft.excerpt, /公开方案/);
    assert.doesNotMatch(draft.title + draft.excerpt, /内部/);
  }
});

test('完整模式已绑定席位切回记忆模式，指定项目只能在可见范围内筛选', async () => {
  const db = join(createTempDir('mind-view-'), 'idx.db');
  const full = boot({ db });
  const reader = rootCaller('bound');
  const org = (args) => full.tools.get('org').execute(args, reader);
  const { id } = await full.tools.get('remember').execute(single('另一项目的基线', { scope: 'project:beta' }), ROOT_LEAD);
  assert.ok((await org({ action: 'open', seat_id: 'qa', post_id: 'tester', project_id: 'alpha' })).ok);
  assert.ok((await org({ action: 'bind', seat_id: 'qa' })).ok);
  const memory = boot({ db, mode: 'memory' });
  const recall = (args, who = reader) => memory.tools.get('recall').execute({ ids: [id], ...args }, who);
  assert.deepEqual((await recall({})).items, []);
  assert.equal((await recall({ projects: ['beta'] })).ok, false);
  assert.equal((await recall({ projects: ['beta'] }, ROOT_LEAD)).items[0].id, id);
});

test('纯记忆和完整模式按插件实例隔离，误拼模式在分配资源前拒绝', () => {
  const host = fakeHost();
  assert.throws(() => apply(host.ctx, { mode: 'memo' }), /mode/);
  assert.equal(host.effects.length, 0);
  const small = boot({ mode: 'memory' });
  const full = boot({ mode: 'full' });
  assert.equal(full.tools.size, 15);
  assert.ok(full.tools.get('work_plan'));
  assert.equal(small.tools.has('work_plan'), false);
  assert.ok(full.tools.get('recall').parameters.properties.mode.enum.includes('continue'));
  assert.match(full.sections.at(-1).text(), /report op=node/);
  assert.doesNotMatch(small.sections.at(-1).text(), /report op=node/);
});

test('同一个跨会话条目不能借更正、退役绕过可读范围', async () => {
  for (const mode of ['full', 'memory']) {
    const h = boot({ mode });
    const child = { agent: { session: { id: 'worker', header: { origin: 'subagent', cwd: '/alpha' } } } };
    const { id } = await h.tools.get('remember').execute(single('档案标注约束', { scope: 'project:beta' }), ROOT_LEAD);
    assert.ok(id);
    assert.equal((await h.tools.get('correct').execute({ ...single('错误覆盖'), id }, child)).ok, false);
    assert.equal((await h.tools.get('forget').execute({ id }, child)).ok, false);
    assert.equal((await h.tools.get('forget').execute({ id }, {})).ok, false);
    assert.equal((await h.tools.get('forget').execute({ id }, ROOT_LEAD)).ok, true);
  }
});

test('单写、批量及更正同样按宿主身份核准目标，拒绝时不合并、不取代', async () => {
  for (const mode of ['full', 'memory']) {
    const path = join(createTempDir('mind-editor-'), 'items.db');
    const h = boot({ db: path, mode });
    const caller = { agent: { session: { id: 'worker', header: { origin: 'subagent', cwd: '/alpha' } } } };
    const remember = h.tools.get('remember');
    const secret = single('另一项目批次规则', { scope: 'project:beta' });
    const other = await remember.execute(secret, ROOT_LEAD);
    const own = await remember.execute(single('本批次工序', { scope: 'project:alpha' }), caller);
    assert.ok(other.id && own.id);
    assert.equal((await remember.execute({ ...secret, pinned: true }, caller)).ok, false);
    assert.equal((await remember.execute(secret, {})).ok, false);
    const batch = await remember.execute({ items: [
      single(secret.title, { scopeKind: 'project', scopeId: 'beta', pinned: true }),
      single('抛光工位定期换水', { scope: 'project:alpha' }),
    ] }, caller);
    assert.deepEqual(batch.results.map((r) => r.ok), [false, true]);
    assert.equal((await h.tools.get('correct').execute({ id: own.id, ...secret }, caller)).ok, false);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT pinned FROM b_items WHERE id=?').get(other.id).pinned, 0);
      assert.equal(db.prepare('SELECT state FROM b_items WHERE id=?').get(own.id).state, 'active');
      assert.equal(db.prepare('SELECT count(*) AS n FROM b_items').get().n, 3);
    } finally { db.close(); }
  }
});

test('切为纯记忆后销毁会话，回收旧的活跃席位权限，其他绑定不动', () => {
  const path = join(createTempDir('mind-release-'), 'seats.db');
  const db = openIndex(path);
  try {
    const put = db.prepare("INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, session_id, bound_at, created_at, updated_at) VALUES (?, 'tech', 'demo', '[]', ?, ?, 1, 1, 1)");
    put.run('old', 'active', 'former');
    put.run('current', 'active', 'live');
    put.run('past', 'archived', 'former');
    const h = boot({ db: path, mode: 'memory' });
    h.handlers.get('agent/disposed')(rootCaller('former'));
    const owner = (s) => db.prepare('SELECT session_id FROM b_seats WHERE seat_id=?').get(s).session_id;
    assert.equal(owner('old'), null);
    assert.equal(owner('current'), 'live');
    assert.equal(owner('past'), 'former');
  } finally { db.close(); }
});
