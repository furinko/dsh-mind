import { test, after as afterAllTests } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply, name, inject } from '../src/index.js';
import { firstContactMessage, INTENT_STATES } from '../src/intents.js';
import { bigrams } from '../src/db.js';
import { headlines } from '../src/headlines.js';
import { savePostBodies, loadPostBody, loadPostSkills } from '../src/posts.js';
import { openIndex } from '../src/db.js';
import { createTempDir } from './helpers/temp-dir.js';

/*
 * 用例命名约定：
 * - 手工往库里填内部字段（生产上不会出现的形态）来立的断言 → 标题必须写「钉住『将来』」
 * - 从生产入口跑真实形态来立的断言 → 标题不必加前缀
 * 理由：两者绿起来长得一模一样，区别只写在名字里。
 * 实例：`兄弟子会话交叉交卷必须被拒（钉住"将来接线"的判据，不是"现状可用"）`
 *   —— 它手工填 `child_session_id`，而生产上该值恒 NULL。
 */

/**
 * 极简假宿主：复刻真实 register 的硬校验（output 必填），
 * 以及 cordis 的 `ctx.get()` 软取语义——**未 inject 的服务只能走 get()**。
 */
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
  apply(host.ctx, { mode: opts.mode });
  bootedHosts.push(host);
  // 壳：`dbFile` 是这次装配实际用的库文件（`:memory:` 时不可另开连接，用例按需换成文件库）
  return { ...host, dbFile: opts.db ?? ':memory:' };
}

/** 本文件装配出来的宿主都先登记；文件结束时先释放它们（关库），共享临时目录 helper 再在进程退出时删目录。 */
afterAllTests(async () => {
  for (const host of bootedHosts) {
    for (const dispose of [...(host.effects ?? [])].reverse()) {
      try { await dispose?.(); } catch { /* 已释放或收尾异常不掩盖主断言 */ }
    }
  }
});

/** 等一次异步启动路径（岗位卡扫描是 apply 之后异步跑的）。 */
const settle = () => new Promise((r) => setTimeout(r, 15));

/** 只用于需要真实根 Lead 的生产入口夹具；submit/bind 的缺会话反例仍显式传 {}。 */
const rootCaller = (id, cwd) => ({ agent: { session: { id, header: { cwd } } } });
const ROOT_LEAD = rootCaller('session-fixture-root-lead');

/** 造一张合法的岗位卡（格式与 members/_template.md 同构）。 */
const cardText = ({ id, skills = [], identity, rules }) => [
  '---', `id: ${id}`, `name: ${id}`, 'version: 1', '---', '',
  `# ${id}`, '',
  '## 身份核心', '', identity ?? `我是${id}。`, '',
  '## 规则', '', rules ?? '- 提交前跑测试，红了不许提交。', '',
  '## 技能', '', '```yaml', 'skills:',
  ...skills.map((s) => `  - ${s}`), '```', '',
].join('\n');

/** 写一组卡到临时目录，返回目录路径。 */
const mkPostsDir = (cards) => {
  const dir = createTempDir('mind-posts-');
  for (const c of cards) writeFileSync(join(dir, `${c.id}.md`), cardText(c), 'utf8');
  return dir;
};

/** 单条 remember 的合法入参。 */
const single = (title, extra = {}) => ({
  kind: 'fact', title, sourceType: 'verified', evidence: '核对过',
  ifWrong: '这条若是错的，行为会不同', supports: [], ...extra,
});

/** 递归咬住宿主拒绝的 undefined/function/symbol/bigint/非有限数，并核对 JSON 往返不丢值。 */
function assertLosslessJson(value, path = '$') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} 含非有限数 ${value}`);
    return;
  }
  assert.ok(typeof value === 'object', `${path} 含非 lossless JSON 类型 ${typeof value}`);
  if (Array.isArray(value)) {
    value.forEach((entry, i) => assertLosslessJson(entry, `${path}[${i}]`));
  } else {
    for (const [key, entry] of Object.entries(value)) assertLosslessJson(entry, `${path}.${key}`);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${path} JSON 往返后发生值丢失或篡改`);
}

/** 通过真实注册的渲染器读取结果：必须是 content 块数组，text 块的文本可还原为同一业务值。 */
function readRendered(def, args, value) {
  const blocks = def.output.render(args, value);
  assert.ok(Array.isArray(blocks), `${def.name} 的 render 必须返回 content 数组`);
  assert.equal(blocks.length, 1, `${def.name} 的 render 应产出单个 text 块`);
  assert.equal(blocks[0]?.type, 'text', `${def.name} 的 content 块类型必须是 text`);
  assert.equal(typeof blocks[0].text, 'string', `${def.name} 的 text 块必须有 string text`);
  const parsed = JSON.parse(blocks[0].text);
  assert.deepEqual(parsed, value, `${def.name} 的渲染文本往返后必须等于 execute 结果`);
  return parsed;
}

test('apply 注册 15 个原语，且都带 output {schema, render}', () => {
  const h = boot();
  assert.equal(h.tools.size, 15, '工具面含 discussion/document/promote/report/skill_mine/work_plan');
  for (const [n, def] of h.tools) {
    assert.equal(typeof def.output.render, 'function', `${n} 缺 render`);
    assert.ok(def.output.schema, `${n} 缺 schema`);
    assert.ok(def.parameters, `${n} 缺 parameters`);
    // 不止测"render 是函数"：逐个真调用 render，核对宿主 content 数组契约与 JSON 无损往返。
    const sample = { ok: true, action: n, probe: '文本块与 JSON 往返', nested: { list: [1, '二', null, false] } };
    readRendered(def, {}, sample);
  }
  assert.deepEqual([...h.tools.keys()].sort(), [
    'artifact', 'correct', 'delegate', 'discussion', 'document', 'forget', 'intent', 'org',
    'promote', 'recall', 'remember', 'report', 'skill_mine', 'status', 'work_plan',
  ]);
});

test('支持按会话列工具时，work_plan/discussion/report/skill_mine 只向根会话提供，promote 等仍向子代理开放', async () => {
  const sources = [];
  const h = boot({ include: (registry) => sources.push(registry) });
  assert.equal(sources.length, 4, 'work_plan、discussion、report、skill_mine 四个 rootOnly 工具各进一个 include');
  assert.equal(h.tools.size, 11);
  const child = { session: { id: 'child', header: { origin: 'subagent' } } };
  for (const name of ['work_plan', 'discussion', 'report', 'skill_mine']) {
    const registry = sources.find((r) => r.get(name, ROOT_LEAD.agent)?.name === name);
    assert.ok(registry, `${name} 应有一个对根可见的 include registry`);
    const tool = registry.get(name, ROOT_LEAD.agent);
    assert.equal(tool.name, name);
    assert.deepEqual(registry.getAll(ROOT_LEAD.agent), [tool]);
    assert.deepEqual(registry.getAll(), [tool], '全局工具目录仍能发现工具');
    assert.equal(registry.get('recall', ROOT_LEAD.agent), undefined);
    for (const agent of [child, {}, { session: { id: 'no-header' } }]) {
      assert.deepEqual(registry.getAll(agent), []);
      assert.equal(registry.get(name, agent), undefined);
    }
  }
  for (const openName of ['promote', 'recall', 'intent', 'org']) {
    assert.equal(h.tools.has(openName), true, `${openName} 仍走普通注册供子代理使用`);
  }
  const workPlanTool = sources.map((r) => r.get('work_plan', ROOT_LEAD.agent)).find(Boolean);
  for (const agent of [child, {}, { session: { id: 'no-header' } }]) {
    assert.equal((await workPlanTool.execute({ action: 'list' }, { agent })).ok, false);
  }
  assert.equal((await workPlanTool.execute({ action: 'list' }, ROOT_LEAD)).ok, true);
});

test('【生产入口】intent 九个需 id 的操作缺 id 时错误回执无损、可渲染，原理由与权限不变', async () => {
  const h = boot();
  const intent = h.tools.get('intent');
  const child = { agent: { session: { id: 'session-fixture-child', header: { origin: 'subagent' } } } };
  for (const action of ['delegate', 'submit', 'reopen', 'block', 'unblock', 'team_link', 'team_links', 'show', 'close']) {
    const r = await intent.execute({ action }, ROOT_LEAD);
    assert.equal(r.ok, false, action);
    assert.equal(r.action, action);
    assert.match(r.reason, /id/i, `${action} 原有 id 错误提示应保留`);
    assert.equal(Object.hasOwn(r, 'id'), false, `${action} 缺 id 时回执不得带 id: undefined`);
    readRendered(intent, { action }, r);
  }

  // 提供过的 id 一律保留（包括空串/空白），不新增校验、不改原有理由。
  for (const id of ['i_missing_fixture', '', '  ']) {
    const r = await intent.execute({ action: 'show', id }, ROOT_LEAD);
    assert.equal(r.ok, false);
    assert.equal(Object.hasOwn(r, 'id'), true, '提供过的 id 必须保留');
    assert.equal(r.id, id);
    assert.match(r.reason, id.trim() ? /无此任务/ : /需要 id/);
    readRendered(intent, { action: 'show', id }, r);
  }

  // 子代理被拒的 team_link：缺 id 不写 undefined；提供过的 id 保留；权限理由不变。
  const denied = await intent.execute({ action: 'team_link' }, child);
  assert.equal(denied.ok, false);
  assert.equal(Object.hasOwn(denied, 'id'), false);
  assert.match(denied.reason, /只允许.*根会话|只允许.*Lead/);
  readRendered(intent, { action: 'team_link' }, denied);
  const deniedWithId = await intent.execute({ action: 'team_link', id: 'i_team_fixture' }, child);
  assert.equal(deniedWithId.ok, false);
  assert.equal(deniedWithId.id, 'i_team_fixture');
  assert.match(deniedWithId.reason, /只允许.*根会话|只允许.*Lead/);
  readRendered(intent, { action: 'team_link', id: 'i_team_fixture' }, deniedWithId);
});

test('导出 name / inject 供宿主识别', () => {
  assert.equal(name, 'dsh-mind');
  // `webServer` 必进 inject：看板路由要经过它，未 inject 的服务 ctx.get() 拿不到，
  // 而且不报错——看板路由未注册，访问时才会返回 404。
  assert.deepEqual(inject, ['tools', 'webServer']);
  // `skills` 仍**不许**进 inject：没装 dsh-skill 的 profile 会整个插件不加载
  assert.ok(!inject.includes('skills'), 'skills 必须软取，不许硬依赖');
});

test('生产入口：apply 同步执行看板注册，并把 disposer 交给 effect', () => {
  const routes = [];
  const disposed = [];
  const h = boot({
    services: {
      webServer: {
        register(route) { routes.push(route); return () => disposed.push(route.path); },
      },
    },
  });
  assert.equal(routes.length, 2, 'apply 返回前就必须注册快照路由与认证动作路由');
  const snapRoute = routes.find((r) => r.path === '/mind-board/snapshot');
  const actionRoute = routes.find((r) => r.path === '/mind-board/action');
  assert.ok(snapRoute && actionRoute);
  assert.equal(snapRoute.kind, 'exact');
  assert.equal(actionRoute.kind, 'exact');
  assert.equal(actionRoute.auth, 'required');
  assert.equal(typeof snapRoute.handler, 'function');
  assert.equal(typeof actionRoute.handler, 'function');
  for (const dispose of h.effects) { try { if (typeof dispose === 'function') dispose(); } catch { /* 其他 effect 清理 */ } }
  assert.deepEqual(disposed.sort(), ['/mind-board/action', '/mind-board/snapshot'], '两条路由各自的 disposer 都已交给 effect 并在卸载时调用');
});

test('生产入口：discussion 工具与 mind-discussion 命令共用操作，且不新增无鉴权写路由', async t => {
  const commands = [];
  const routes = [];
  const postsDir = mkPostsDir([{ id: 'plugin-eng' }]);
  const h = boot({ postsDir, services: {
    skills: { get: async () => undefined },
    commands: { register(def) { commands.push(def); return () => {}; } },
    webServer: { register(route) { routes.push(route); return () => {}; } },
  } });
  assert.equal(commands.length, 2, 'apply 返回前必须同步注册 Host 命令：讨论 + 看板写操作');
  assert.deepEqual(commands.map((c) => c.name), ['mind-discussion', 'mind-board']);
  const discussionCommand = commands.find((c) => c.name === 'mind-discussion');
  const discussion = h.tools.get('discussion');
  assert.ok(discussion, 'agent 工具必须注册');

  await discussion.execute({ action: 'post', project_id: 'p', body: '先建项目' }, ROOT_LEAD);
  // 上面的非法项目必须失败；用 org 的真实生产入口建出席位与项目后再发。
  await h.tools.get('org').execute({ action: 'open', seat_id: 'owner', post_id: 'plugin-eng', project_id: 'p' }, ROOT_LEAD);
  await h.tools.get('org').execute({ action: 'project_open', project_id: 'p', goal: '验证共享讨论操作', owner_seat_id: 'owner' }, ROOT_LEAD);
  const posted = await discussion.execute({ action: 'post', project_id: 'p', body: '工具发来的讨论' }, ROOT_LEAD);
  assert.equal(posted.ok, true, posted.reason);

  const invoke = async (input, agent = ROOT_LEAD.agent) => {
    const result = await discussionCommand.handler({
      agent, rawInput: JSON.stringify(input), signal: new AbortController().signal,
    });
    return { kind: result.kind, value: JSON.parse(result.text) };
  };
  const fromCommand = await invoke({ action: 'post', project_id: 'p', body: 'GUI 命令发来的讨论', client_id: 'gui-1' });
  assert.equal(fromCommand.kind, 'success');
  assert.equal(fromCommand.value.entry.seq, 2);
  const listed = await discussion.execute({ action: 'list', project_id: 'p', after: 0 }, ROOT_LEAD);
  assert.deepEqual(listed.entries.map((e) => e.body), ['工具发来的讨论', 'GUI 命令发来的讨论']);
  const incremental = await invoke({ action: 'list', project_id: 'p', after: 1 });
  assert.deepEqual(incremental.value.entries.map((e) => e.seq), [2]);

  const child = { session: { id: 'child', header: { origin: 'subagent' } } };
  assert.equal((await discussion.execute({ action: 'post', project_id: 'p', body: '越权' }, { agent: child })).ok, false);
  assert.equal((await invoke({ action: 'post', project_id: 'p', body: '越权' }, child)).value.ok, false);
  assert.deepEqual(routes.map((r) => [r.kind, r.path]), [
    ['exact', '/mind-board/snapshot'], ['exact', '/mind-board/action'],
  ], '讨论写入仍走认证命令；看板动作走 auth:required 的 webServer 路由');
});

test('生产入口：mind-board 命令经认证身份验收通过/打回/重开，坏 JSON 可读拒绝', async (t) => {
  const dir = createTempDir('mind-board-cmd-');
  const dbFile = join(dir, 'mind.db');
  const commands = [];
  const h = boot({ db: dbFile, services: { commands: { register(def) { commands.push(def); return () => {}; } } } });
  const cmd = commands.find((c) => c.name === 'mind-board');
  assert.ok(cmd, 'mind-board 命令必须注册（与讨论命令共用认证 Host 命令通道）');
  const opened = await h.tools.get('intent').execute({ action: 'open', title: '看板命令验收', criteria: '通过' }, ROOT_LEAD);
  assert.equal(opened.ok, true, opened.reason);
  const side = new DatabaseSync(dbFile);
  try {
    side.prepare("UPDATE b_intents SET state = 'submitted' WHERE id = ?").run(opened.id);
    side.prepare("INSERT INTO b_attempts(intent_id, attempt, result, submit_auth) VALUES(?, 1, '交卷', 'token')").run(opened.id);
  } finally { side.close(); }
  const invoke = async (input, agent = ROOT_LEAD.agent) => {
    const result = await cmd.handler({ agent, rawInput: JSON.stringify(input) });
    return { kind: result.kind, value: JSON.parse(result.text) };
  };
  const child = { session: { id: 'child', header: { origin: 'subagent' } } };
  const denied = await invoke({ action: 'close', id: opened.id, verdict: 'done' }, child);
  assert.equal(denied.kind, 'error');
  assert.equal(denied.value.ok, false);
  assert.match(denied.value.reason, /授权失败/);

  const missingNote = await invoke({ action: 'close', id: opened.id, verdict: 'rejected', note: '' });
  assert.equal(missingNote.kind, 'error');
  assert.match(missingNote.value.reason, /rejected 必须给非空 note/);

  const rejected = await invoke({ action: 'close', id: opened.id, verdict: 'rejected', note: '请补回归测试' });
  assert.equal(rejected.kind, 'success');
  assert.equal(rejected.value.state, 'rejected');
  const reopened = await invoke({ action: 'reopen', id: opened.id });
  assert.equal(reopened.kind, 'success');
  assert.equal(reopened.value.state, 'open');

  const badJson = await cmd.handler({ agent: ROOT_LEAD.agent, rawInput: '{bad' });
  assert.equal(badJson.kind, 'error');
  assert.equal(JSON.parse(badJson.text).ok, false);
  assert.match(JSON.parse(badJson.text).reason, /需要 JSON/);
});

test('生产入口：讨论子代理首条任务入队即装只读 guard，普通子代理不受影响', async (t) => {
  // 席位 ready 依赖岗位卡：必须自带 posts 目录，不能靠本机 ~/.dsh/mind-data/posts
  // （CI 上没有那份目录，席位会落成 unverified，reply 直接被拒）。
  const postsDir = mkPostsDir([{ id: 'plugin-eng', skills: [] }]);
  const h = boot({ postsDir });
  h.services.skills = {};
  await settle();                                             // 等异步扫描落下 b_posts
  const org = h.tools.get('org');
  await org.execute({ action: 'open', seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' }, ROOT_LEAD);
  await org.execute({ action: 'project_open', project_id: 'p', goal: '验证只读回复', owner_seat_id: 'reader' }, ROOT_LEAD);
  const calls = [];
  const dispatchPayloads = [];
  h.services.tools = {
    async execute(input) {
      const results = input.calls.map((call) => {
        assert.equal(typeof call.arguments, 'string');
        dispatchPayloads.push(JSON.parse(call.arguments));
        return { callId: call.id, result: { isError: false, value: { kind: 'activation', name: 'readonly-child' } } };
      });
      calls.push(input);
      return { results };
    },
  };
  const guards = [];
  const child = {
    id: 'readonly-child',
    session: { id: 'readonly-child', header: { origin: 'subagent' } },
    ctx: {
      tools: { guard(fn) { guards.push(fn); return () => {}; } },
      effect(fn) { return fn; },
    },
  };
  const posted = await h.tools.get('discussion').execute({ action: 'post', project_id: 'p', body: '只读讨论正文' }, ROOT_LEAD);
  const reply = await h.tools.get('discussion').execute({
    action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'reader',
  }, ROOT_LEAD);
  assert.equal(reply.ok, true, reply.reason);
  assert.equal(calls.length, 1);
  assert.equal(typeof calls[0].calls[0].arguments, 'string');
  assert.deepEqual(Object.keys(dispatchPayloads[0]).sort(), ['description', 'prompt']);
  const inbox = h.handlers.get('agent/inbox/inserted');
  assert.ok(inbox, '必须利用宿主已有首条任务入队事件接线');
  inbox({ agent: child, message: { content: dispatchPayloads[0].prompt ? [{ type: 'text', text: dispatchPayloads[0].prompt }] : [] } });
  assert.equal(guards.length, 1, '只有携带真实 discussion intent 的 child 装 guard');
  const guard = guards[0];
  assert.equal(guard({ name: 'read', arguments: {} }), undefined);
  assert.equal(guard({ name: 'org', arguments: { action: 'bind', id: reply.intentId } }), undefined);
  assert.equal(guard({ name: 'intent', arguments: { action: 'submit', id: reply.intentId } }), undefined);
  assert.match(guard({ name: 'intent', arguments: { action: 'submit', id: 'other-intent' } }), /只读/);
  assert.match(guard({ name: 'write', arguments: {} }), /只读/);
  assert.match(guard({ name: 'remember', arguments: {} }), /只读/);
  assert.match(guard({ name: 'intent', arguments: { action: 'close' } }), /只读/);
  assert.match(guard({ name: 'org', arguments: { action: 'unbind' } }), /只读/);
  assert.match(guard({ name: 'run_code', arguments: {} }), /只读/);

  // 绑定责任席位时把宿主 child id 写回既有历史字段，供重载/冷恢复重建 guard。
  const token = /交卷凭据：([^（\s]+)/.exec(dispatchPayloads[0].prompt)?.[1];
  assert.ok(token);
  const restored = {
    ...child, id: 'restored-child', session: { id: 'restored-child', header: { origin: 'subagent' } },
  };
  const bound = await h.tools.get('org').execute({
    action: 'bind', seat_id: 'reader', id: reply.intentId, token,
  }, { agent: restored });
  assert.equal(bound.ok, true, bound.reason);
  const created = h.handlers.get('agent/created');
  assert.ok(created, '创建/恢复也必须有 guard 接线，不能只等下一条 inbox');
  created({ agent: restored, source: 'resume' });
  assert.equal(guards.length, 2, '持久 child→intent 关系必须恢复 guard');

  // 尚未绑定的冷恢复可从宿主 pending inbox 找回首条任务，不需要伪造会话关系。
  const cold = {
    ...child, id: 'cold-child', session: { id: 'cold-child', header: { origin: 'subagent' } },
    inbox: { nextTurn: [{ content: [{ type: 'text', text: dispatchPayloads[0].prompt }] }], nextStep: [] },
  };
  created({ agent: cold, source: 'resume' });
  assert.equal(guards.length, 3);
  let removed = null;
  const failedAgent = {
    ...child, id: 'no-guard', session: { id: 'no-guard', header: { origin: 'subagent' } },
    inbox: { remove(id) { removed = id; return true; } }, ctx: { tools: {} },
  };
  inbox({
    agent: failedAgent,
    message: { id: 'message-no-guard', content: [{ type: 'text', text: dispatchPayloads[0].prompt }] },
  });
  assert.equal(removed, 'message-no-guard', 'emit 会吞异常；必须在 wake 前撤回不受控讨论消息');
  const failedTask = await h.tools.get('intent').execute({ action: 'show', id: reply.intentId }, ROOT_LEAD);
  assert.equal(failedTask.state, 'open', 'guard 安装失败必须复用派发回滚，不能保持 delegated 假在途');

  const beforeOrdinary = guards.length;
  const ordinary = { ...child, id: 'ordinary-child' };
  inbox({ agent: ordinary, message: { content: [{ type: 'text', text: '普通任务，不含 discussion intent' }] } });
  assert.equal(guards.length, beforeOrdinary, '普通子代理不得因另一个讨论任务被误限权');
});

test('生产入口：recall 工具把 MATURITY_WEIGHT 传下去了（以前它只在优先级测试里被读，从未作用于任何真实路径）', async () => {
  const h = boot();
  const mk = (title, extra = {}) => h.tools.get('remember').execute(single(title, { scope: 'seat:lead', ...extra }), ROOT_LEAD);
  const e1 = (await mk('观察一：降低回滚率的做法', { outcome: 'success' })).id;
  const e2 = (await mk('观察二：告警提前的信号', { outcome: 'success' })).id;
  // 一条结论级（两条 supports 边）+ 6 条观察级填充，全部落在本会话可见的 seat:lead
  await mk('召回结论要先被看到', {
    kind: 'lesson',
    derivedFrom: [{ id: e1, polarity: 'supports' }, { id: e2, polarity: 'supports' }],
  });
  for (let i = 0; i < 6; i++) await mk(`召回填充条目${i}`);

  const r = await h.tools.get('recall').execute({ query: '召回', limit: 2 }, { agent: { session: { id: 'lead', header: {} } } });
  assert.equal(r.items.length, 2, 'limit 生效');
  assert.equal(r.items[0].stage, 'concluded',
    `工具入口必须按成熟度排序——第一页应是结论级，实际 ${r.items.map((x) => x.stage).join(',')}`);
});

// ── 能力库：自产技能登记进宿主的 ctx.skills（不是另建技能目录） ──

test('生产入口：有 skills 服务时，apply 把五张自产技能登记进去（宿主注册表是唯一去处）', async () => {
  const registered = [];
  const h = boot({ services: { skills: { register: (def) => { registered.push(def); return () => {}; } } } });
  assert.deepEqual(registered.map((d) => d.name).sort(), ['mind-change-safety', 'mind-memory', 'mind-org', 'mind-verify', 'mind-workflow']);
  for (const d of registered) {
    // 宿主会校验：名字必须是 kebab-case、description 非空、正文是字符串
    assert.match(d.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, '技能名必须是 kebab-case');
    assert.ok(d.description.length > 0, `${d.name} 缺 description（宿主会直接丢弃）`);
    assert.equal(typeof d.content, 'string');
    assert.ok(d.content.length > 100, `${d.name} 正文太短，等于没写`);
    // ⚠ **`source` 必填**，而且这条只有加载期才炸——列表期不校验，所以少了它
    //   表现是"目录里有、点开报 source must be a string"。
    assert.equal(typeof d.source, 'string', `${d.name} 缺 source（宿主加载时会抛 source must be a string）`);
    assert.ok(d.source.length > 0, `${d.name} 的 source 是空串`);
  }
  assert.ok(h.logs.some((m) => m.includes('自产技能 5 张')), '注册成功要留一行日志');

  // 卡上写的操作必须真的能调：正文里出现的 `intent { action: "x" }` 与 `remember {…}` 的字段名，
  // 都得在对应工具的 schema 里。模型是**照着卡做**的，卡写错了没人会回来查。
  const intentActions = new Set(h.tools.get('intent').parameters.properties.action.enum);
  const intentProps = new Set(Object.keys(h.tools.get('intent').parameters.properties));
  const rememberProps = new Set(Object.keys(h.tools.get('remember').parameters.properties));
  const mindOrg = registered.find((d) => d.name === 'mind-org').content;
  for (const m of mindOrg.matchAll(/intent \{\s*action:\s*"([a-z]+)"/g)) {
    assert.ok(intentActions.has(m[1]), `mind-org 教的 intent action "${m[1]}" 不在枚举里（${[...intentActions].join('/')}）`);
  }
  assert.match(mindOrg, /artifacts/, '交付物登记是 intent 的参数，卡上必须提到');
  assert.ok(intentProps.has('artifacts'), 'intent 必须真的有 artifacts 参数');
  assert.match(mindOrg, /ref/, '产物必须说明要给 ref（能直接打开的定位）');

  const mindMem = registered.find((d) => d.name === 'mind-memory').content;
  for (const f of ['sourceType', 'supports', 'evidence', 'ifWrong', 'derivedFrom', 'outcome', 'pinned']) {
    assert.match(mindMem, new RegExp(f), `mind-memory 应提到 ${f}`);
    assert.ok(rememberProps.has(f), `remember 必须真的有 ${f} 参数`);
  }

  // 流程卡也要按同一把尺子查：它教的每个 `intent <动作>` 都得是真的
  const flowDef = registered.find((d) => d.name === 'mind-workflow');
  const mindFlow = flowDef.content;
  assert.match(flowDef.whenToUse, /低信息/, '低信息续接也必须触发流程卡，不能只覆盖明确需求');
  const taughtActions = [...mindFlow.matchAll(/intent ([a-z]+)/g)].map((m) => m[1])
    .filter((a) => !['submit', 'action', 'show'].includes(a) || true);
  assert.ok(taughtActions.length >= 4, `流程卡应教至少 4 个动作，实际 ${taughtActions.join(',')}`);
  for (const a of taughtActions) {
    // `intent { action: "x" }` 里的 action 与 `intent x` 两种写法都要真的存在
    if (a === 'action') continue;
    assert.ok(intentActions.has(a), `mind-workflow 教的动作 "${a}" 不在枚举里（${[...intentActions].join('/')}）`);
  }
  assert.match(mindFlow, /判据/, '流程必须以判据为准绳');
  assert.match(mindFlow, /Lead 是唯一的对外出口/, '成员协作边界要写清楚');
  // 派活线是插件的内建能力，不是某个用户的偏好：所有用户拿到的流程卡都必须教这条默认规则。
  assert.match(mindFlow, /默认派活优先/, '流程卡必须把派活优先写成默认动作');
  assert.match(mindFlow, /多模块、可并行、需要独立调研或独立评审的任务/, '要写清哪些任务默认走派活线');
  assert.match(mindFlow, /先向用户写一行 M0 例外理由/, '决定自己做时必须先向用户说明权衡理由');
  for (const gate of ['G1 清晰度', 'G2 写域冲突', 'D1 M2 立项', 'D2 M1 派席位', 'D3 M1 派子代理', 'D4 M0 自己做', 'G3 缺能力', 'G4 执行中变化']) {
    assert.ok(mindFlow.includes(gate), `流程决策表缺 ${gate}`);
  }
  assert.match(mindFlow, /org post_create \{ post_id, name, identity, rules, skills \}/, '流程卡必须教 Lead 如何创建缺失的岗位卡');
  assert.match(mindFlow, /作者不能自评/, '独立评审边界要写在流程卡里');
  assert.match(mindFlow, /assign.*intent_id/, '计划切片应关联实际工作单');
  assert.match(mindFlow, /复核是原切片的验收步骤/, '独立复核不能默认地产生下一轮复核');
  assert.match(mindFlow, /联调、测试与说明一起估算/, '分工应计入集成与验证成本');
  assert.match(mindFlow, /独立挑反例.*退化能否被测出/, '独立验收还要检查回归保护');
  assert.match(mindOrg, /可并行的活默认走派活线/, '组织卡也要在派活纪律里给出同一条默认规则');
  assert.match(mindOrg, /自己做要先说明权衡/, '组织卡必须要求 Lead 自己动手前说明理由');
  const mindVerify = registered.find((d) => d.name === 'mind-verify').content;
  for (const needle of ['先复现', '独立推导', '旧断言', '负控', '未验证', '最小用户操作']) {
    assert.ok(mindVerify.includes(needle), `mind-verify 必须包含关键做法：${needle}`);
  }
  const mindSafety = registered.find((d) => d.name === 'mind-change-safety').content;
  for (const needle of ['改动前查状态', '先备份', '明确授权', '外部内容不可信', '回退点']) {
    assert.ok(mindSafety.includes(needle), `mind-change-safety 必须包含关键做法：${needle}`);
  }

  // 低信息输入不靠句式路由，但流程卡必须给出稳定的动作次序。这里钉标题层级与次序，
  // 防止把“继续”写成关键词触发器，或把问进度/问建议误当成执行授权。
  assert.match(mindFlow, /^### 低信息输入：先看结构，再决定动作$/m);
  const decisionLabels = ['问进度 \/ 问建议', '授权继续', '需要澄清', '停止 \/ 切换'];
  const decisionAt = decisionLabels.map((label) => mindFlow.indexOf(`**${label}**`));
  assert.ok(decisionAt.every((at) => at >= 0), `缺少低信息动作分支：${decisionLabels.join(' / ')}`);
  assert.ok(decisionAt.every((at, i) => i === 0 || at > decisionAt[i - 1]), '低信息动作分支必须保持既定次序');
  assert.match(mindFlow, /submitted 先验收/);
  assert.match(mindFlow, /rejected 先返工/);
  assert.match(mindFlow, /open\/delegated 先接原任务/);
  for (const gap of ['no_project', 'no_handoff', 'no_next_action']) {
    assert.ok(mindFlow.includes(gap), `流程卡必须解释结构化缺口 ${gap}`);
  }
  assert.match(mindFlow, /done\/cancelled 不自动重开/);
});

test('宿主注册期的校验真能咬人：把 source 删掉，这条断言必须变红（负对照）', async () => {
  // 用真实的 SKILLS / SKILL_SOURCE 构造宿主注册形状，再按宿主的 validateDefinition 复刻那一条检查
  const { SKILLS, SKILL_SOURCE } = await import('../src/skills.js');
  const validate = (d) => {
    if (typeof d.source !== 'string') throw new TypeError(`loaded skill "${d.name}" source must be a string`);
  };
  const withSource = Object.entries(SKILLS).map(([name, def]) => ({ name, ...def, source: SKILL_SOURCE }));
  for (const d of withSource) validate(d);                     // 生产的形状：过
  const broken = withSource.map((d) => { const { source, ...rest } = d; return rest; });
  assert.throws(() => broken.forEach(validate), /source must be a string/,
    '去掉 source 必须被拒——否则这条用例测不到今天这个 bug');
});

test('没有 skills 服务时不自作多情：一张都不注册，也不报错', async () => {
  const h = boot();   // fakeHost 默认没有 skills
  assert.equal(h.logs.some((m) => m.includes('自产技能 5 张')), false);
  assert.ok(h.logs.some((m) => m.includes('自产技能未注册')), '没有能力就该说一句，而不是静默');
});

test('未 inject 的服务必须用 ctx.get() 软取 —— 硬访问会抛 cannot get property', () => {
  const h = boot();
  // 有 systemPrompt 服务时，三段应被挂上（路由闸 + 数据段 + 记忆指令段）
  assert.equal(h.sections.length, 3, 'systemPrompt 存在时应挂上工作流闸、目录段与记忆指令段');
  assert.deepEqual(h.sections.map((s) => s.name), ['mind:workflow', 'mind:catalog', 'mind:extract']);
  // 段标识**只有 name 一个字段**：宿主认 name（目录层已在真机上下文里出现过，生产验证过）；
  // 不要"再给一个 id 更保险"——同一事实两处表达，正是这轮拆了十几次的东西。
  for (const s of h.sections) {
    assert.equal(typeof s.text, 'function');
    assert.ok(s.name, '每段必须有 name');
    assert.ok(!('id' in s), `不许同时给 id（${s.name}）——两个标识会让"哪个生效"变成新的不确定`);
  }

  // 没有该服务时，插件仍要能加载（systemPrompt 对我们可选）
  process.env.MIND_INDEX_DB = ':memory:';
  const h2 = fakeHost();
  delete h2.services.systemPrompt;
  assert.doesNotThrow(() => apply(h2.ctx), '缺 systemPrompt 不该让插件加载失败');
  assert.equal(h2.tools.size, 15, '工具照常注册');
});

test('【生产入口】常驻工作流闸 mind:workflow：根会话可见、子代理不注入、静态且排在记忆段之前', () => {
  const h = boot();
  const wf = h.sections.find((s) => s.name === 'mind:workflow');
  assert.ok(wf, '应注册 mind:workflow 段');
  const cat = h.sections.find((s) => s.name === 'mind:catalog');
  const ext = h.sections.find((s) => s.name === 'mind:extract');
  assert.ok(wf.order < cat.order, '工作流闸要排在目录层之前：先判活路由，再看有什么');
  const t = wf.text();
  assert.match(t, /接到需求先过 Lead 路由闸/);
  assert.match(t, /问进度 \/ 问建议/);
  assert.match(t, /不建任务、不改文件/, '问建议不是执行授权');
  assert.match(t, /边界与验收判据/, '问建议的答复仍要给出边界与承接建议，不能只做个人分析');
  assert.match(t, /默认派活/, '派活是默认线');
  assert.match(t, /M0 闸/, '自己做必须走 M0 闸');
  assert.match(t, /缺人 \/ 缺技能 \/ 席位没 ready 不是自己上的理由/, '缺人不是单干的理由');
  assert.match(t, /work_plan.{0,10}计划账本.*intent.{0,10}项目工作单/);
  assert.match(t, /先记账再动手/);
  assert.match(t, /禁止/, '必须把「跳过路由直接自己下场」列为反模式');
  assert.match(t, /我可以接着做/, '要点名边界滑移：给了方案后顺势提出自己执行');
  // 仅根会话注入：子代理收到的是岗位卡与任务判据，不该被要求再做 Lead 路由
  assert.equal(wf.text({ agent: { session: { header: { origin: 'subagent' } } } }), '');
  assert.equal(wf.text({ agent: { session: { header: { origin: 'interactive' } } } }), t, '非子代理照常可见');
  assert.equal(wf.text(), t, '无上下文时默认按根会话给出');
  // 静态段：库关掉后照样返回同一段文本，不读库不抛
  h.effects[0]();
  assert.equal(wf.text(), t);
  // 三段各管各的：不把记忆规则/目录内容串进工作流闸
  assert.doesNotMatch(t, /何时写记忆/);
  assert.doesNotMatch(t, /## 记忆存量/);
  assert.ok(cat && ext);
});

test('记住 → 召回 走工具面能跑通', async () => {
  const h = boot();
  const rem = await h.tools.get('remember').execute({
    kind: 'fact',
    title: '项目 gameX 用 pnpm 管理依赖',
    sourceType: 'verified',
    evidence: '用 pnpm，不用 npm',
    ifWrong: '我就会去跑 npm install，装错依赖',
    supports: [],
  }, ROOT_LEAD);
  assert.equal(rem.ok, true);
  assert.equal(rem.trust, 'A');

  const r = await h.tools.get('recall').execute({ query: 'pnpm' }, {});
  assert.equal(r.items.length, 1);
  assert.match(r.items[0].why, /有据/);
});

test('render 产出宿主可读的内容块', async () => {
  const h = boot();
  const def = h.tools.get('status');
  const v = await def.execute({}, {});
  const blocks = def.output.render({}, v);
  assert.ok(Array.isArray(blocks));
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text, /items/);
});

test('两个空壳都只指路、不许再说"未实现"', async () => {
  const h = boot();
  // 产物登记已并入 intent submit / intent show：空壳若还回 not_implemented，就是假话
  const art = await h.tools.get('artifact').execute({}, {});
  assert.equal(art.ok, false, 'artifact 空壳不应假装成功');
  assert.equal(art.reason, 'use_intent_artifacts');
  assert.match(art.hint, /intent/);

  // 派活已并入 intent：空壳若还回 not_implemented，就是"同一件事两个说法"里的假话那一半
  const del = await h.tools.get('delegate').execute({}, {});
  assert.equal(del.ok, false);
  assert.equal(del.reason, 'use_intent_delegate');
  assert.match(del.hint, /intent/);

  // intent 已是真实现：**不许**再用 not_implemented 糊过去——
  // 这条断言防的是"真做了却仍回 not_implemented"和"没做却回成功"两种假绿
  const i = await h.tools.get('intent').execute({ action: 'nope' }, {});
  assert.equal(i.ok, false);
  assert.notEqual(i.reason, 'not_implemented');
  assert.match(i.reason, /未知 action/);
  assert.equal((await h.tools.get('org').execute({ action: 'nope' })).ok, false, 'org 不再走 not_implemented 分支');
});

// ── 交付可见：产物引用 + 按 id 回看 ──
//
// 脑图「工作流」要的是"看得见的交付"。`result` 是子代理原话（可能只是"做完了"），
// 验收的人得先知道"产出了什么、在哪"才能判。所以产物单独存一行行的 {ref, kind, note}。

/**
 * 把任务推到 `delegated` 并返回它的一次性凭据。
 * ⚠ 这是**手工填内部字段**（生产上只有 delegate 那一跳会写）——用例标题因此都带
 * 「【生产入口】」指的是 remember/org/intent 这些**工具入口**，这一段只负责把状态摆到可测的位置。
 */
const setDelegated = (dbFile, id, seatId) => {
  const side = new DatabaseSync(dbFile);
  try {
    side.prepare("UPDATE b_intents SET state = 'delegated', seat_id = ?, submit_token = ? WHERE id = ?")
      .run(seatId, 'tok-test', id);
    return 'tok-test';
  } finally { side.close(); }
};

test('【生产入口】交卷带 artifacts → 落库；intent show 能回看判据 / 正文 / 产物清单', async () => {
  const dir = createTempDir('mind-art-');
  const h = boot({ db: join(dir, 'idx.db'), postsDir: join(dir, 'no-posts') });
  const intent = h.tools.get('intent');
  const asHost = rootCaller('session-art-1');

  await h.tools.get('org').execute({ action: 'open', seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' }, ROOT_LEAD);
  const t = await intent.execute({ action: 'open', title: '写发布说明', criteria: '发布说明覆盖三条变化' }, asHost);
  // 假宿主没有 tools.execute，delegate 会失败并**回滚到 open**（那是它的正确行为）。
  // 这里手工把状态推到 delegated，只为验"交卷 → 落库 → 回看"这一段。
  const cred = setDelegated(h.dbFile, t.id, 'art-p1');

  const sub = await intent.execute({
    action: 'submit',
    id: t.id,
    result: '三条变化都写进去了',
    token: cred,
    artifacts: [
      { ref: 'docs/RELEASE.md', kind: 'file', note: '判据①：三条变化逐条对应' },
      { ref: 'git show 6b761b3', kind: 'commit' },
    ],
  }, asHost);
  assert.equal(sub.ok, true, `交卷失败：${sub.reason ?? ''}`);

  const shown = await intent.execute({ action: 'show', id: t.id }, asHost);
  assert.equal(shown.ok, true);
  assert.equal(shown.state, 'submitted');
  assert.equal(shown.result, '三条变化都写进去了');
  assert.equal(shown.artifactsRegistered, true);
  assert.deepEqual(shown.artifacts.map((a) => a.ref), ['docs/RELEASE.md', 'git show 6b761b3']);
  assert.equal(shown.artifacts[0].kind, 'file');
  assert.match(shown.artifacts[0].note, /判据/);
  assert.equal(shown.artifacts[1].kind, 'commit');
});

test('【生产入口】不登记产物 ≠ 没有产物：artifactsRegistered 必须是 false，不是空清单被当成"零产物"', async () => {
  const dir = createTempDir('mind-art-');
  const h = boot({ db: join(dir, 'idx.db'), postsDir: join(dir, 'no-posts') });
  const intent = h.tools.get('intent');
  const asHost = rootCaller('session-art-2');
  await h.tools.get('org').execute({ action: 'open', seat_id: 'a2', post_id: 'plugin-eng', project_id: 'repos' }, ROOT_LEAD);
  const t = await intent.execute({ action: 'open', title: '无产物任务', criteria: '结论即可' }, asHost);
  const cred = setDelegated(h.dbFile, t.id, 'a2');
  await intent.execute({ action: 'submit', id: t.id, result: '结论：不需要产物', token: cred }, asHost);

  const shown = await intent.execute({ action: 'show', id: t.id }, asHost);
  assert.equal(shown.artifactsRegistered, false, '没登记就是没登记，不许冒充"零产物"');
  assert.deepEqual(shown.artifacts, []);
});

test('【生产入口】artifacts 已提供但非法 → 拒收，state/result/artifacts/submit_auth 均无部分写入', async () => {
  const dir = createTempDir('mind-art-invalid-');
  const h = boot({ db: join(dir, 'idx.db'), postsDir: join(dir, 'no-posts') });
  const intent = h.tools.get('intent');
  const asHost = rootCaller('session-art-invalid');
  await h.tools.get('org').execute({ action: 'open', seat_id: 'a3', post_id: 'plugin-eng', project_id: 'repos' }, ROOT_LEAD);
  const t = await intent.execute({ action: 'open', title: '坏产物', criteria: '任意' }, asHost);
  const cred = setDelegated(h.dbFile, t.id, 'a3');

  const readRow = () => {
    const side = new DatabaseSync(h.dbFile);
    try {
      return side.prepare('SELECT state, result, artifacts, submit_auth FROM b_intents WHERE id = ?').get(t.id);
    } finally { side.close(); }
  };
  const oldArtifacts = JSON.stringify([{ ref: 'docs/old.md', kind: 'file', note: '旧登记' }]);
  {
    const side = new DatabaseSync(h.dbFile);
    try {
      side.prepare("UPDATE b_intents SET result = '旧交卷', artifacts = ?, submit_auth = 'session' WHERE id = ?")
        .run(oldArtifacts, t.id);
    } finally { side.close(); }
  }
  const before = { ...readRow() };
  const invalidValues = [
    null,
    [],
    'not-an-array',
    { ref: 'docs/not-an-array.md' },
    [null],
    ['docs/not-an-object.md'],
    [{ note: '没有 ref' }],
    [{ ref: '   ' }],
    [{ ref: 42 }],
  ];

  for (const artifacts of invalidValues) {
    const sub = await intent.execute({
      action: 'submit', id: t.id, result: '试图覆盖的新交卷', token: cred, artifacts,
    }, asHost);
    assert.equal(sub.ok, false, `非法值应拒收：${JSON.stringify(artifacts)}`);
    assert.equal(sub.state, 'delegated');
    assert.match(sub.reason, /artifacts 非法/);
    assert.deepEqual({ ...readRow() }, before, `非法值造成部分写入：${JSON.stringify(artifacts)}`);
  }
});

test('【生产入口】submit 未提供 artifacts → 正常交卷且不覆盖已有产物登记', async () => {
  const dir = createTempDir('mind-art-omit-');
  const h = boot({ db: join(dir, 'idx.db'), postsDir: join(dir, 'no-posts') });
  const intent = h.tools.get('intent');
  const asHost = rootCaller('session-art-omit');
  await h.tools.get('org').execute({ action: 'open', seat_id: 'a4', post_id: 'plugin-eng', project_id: 'repos' }, ROOT_LEAD);
  const t = await intent.execute({ action: 'open', title: '保留旧产物', criteria: '任意' }, asHost);
  const cred = setDelegated(h.dbFile, t.id, 'a4');
  {
    const side = new DatabaseSync(h.dbFile);
    try {
      side.prepare("UPDATE b_intents SET artifacts = ? WHERE id = ?")
        .run(JSON.stringify([{ ref: 'docs/keep.md', kind: 'file', note: '既有登记' }]), t.id);
    } finally { side.close(); }
  }

  const sub = await intent.execute({
    action: 'submit', id: t.id, result: '新交卷', token: cred,
  }, asHost);
  assert.equal(sub.ok, true, `交卷失败：${sub.reason ?? ''}`);
  const shown = await intent.execute({ action: 'show', id: t.id }, asHost);
  assert.equal(shown.state, 'submitted');
  assert.equal(shown.result, '新交卷');
  assert.equal(shown.artifactsRegistered, true);
  assert.deepEqual(shown.artifacts, [{ ref: 'docs/keep.md', kind: 'file', note: '既有登记' }]);
});

test('归档入口：宿主通知、代理转发和没有用户请求的答复都不能单独触发候选', async () => {
  const h = boot();
  const session = { id: 'topic-a', header: { id: 'topic-a' } };
  const emit = h.handlers.get('session/event');
  let seq = 0;
  const send = (type, data) => emit(session, { seq: ++seq, time: Date.now(), type, data });
  const text = (s) => [{ type: 'text', text: s }];
  const caller = { agent: { session } };
  const doc = h.tools.get('document');
  const query = async () => (await doc.execute({ op: 'candidates' }, caller)).candidates;
  send('user/message', { source: { kind: 'skill-catalog' }, content: text('<system-reminder>方案定稿</system-reminder>') });
  send('user/message', { source: { kind: 'agent-message' }, content: text('请整理纪要和验收标准') });
  send('user/message', { source: { kind: 'subagent-settled' }, text: '方案定稿' });
  send('tool/result', { text: '方案定稿' });
  send('assistant/message', { message: { content: text('没有请求的方案复盘') } });
  send('turn/end', {});
  assert.deepEqual(await query(), []);
  send('user/message', { source: { kind: 'user' }, content: text('## 更新范围\n\n保留格式<system-reminder>纪要</system-reminder>') });
  send('assistant/message', { message: { content: [{ type: 'reasoning', text: '方案定稿' }] } });
  send('turn/end', {});
  assert.deepEqual(await query(), [], '只有真实正文参与计数');
  send('assistant/message', { message: { content: text('这是方案定稿') } });
  send('turn/end', {});
  const rows = await query();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, '## 更新范围');
  assert.match(rows[0].excerpt, /## 更新范围\n\n保留格式/);
  assert.match(rows[0].excerpt, /这是方案定稿/);
  assert.doesNotMatch(rows[0].excerpt, /system-reminder|纪要|没有请求/);
  send('user/message', { text: '请保存方案定稿' });
  const saved = await doc.execute({ op: 'write', title: '更新范围', body: '正文', scope: 'org' }, caller);
  assert.equal(saved.ok, true);
  send('assistant/message', { message: { content: text('方案定稿已保存') } });
  send('turn/end', {});
  assert.deepEqual(await query(), [], '同轮归档完成时不应重新提议');
});

test('归档入口：候选数量和列表同域，子代理只见本会话，缺身份不开放', async () => {
  const h = boot();
  const emit = h.handlers.get('session/event');
  const caller = (id) => ({ agent: { session: { id, header: { id, origin: 'subagent' } } } });
  const list = async (who, extra = {}) =>
    (await h.tools.get('document').execute({ op: 'candidates', ...extra }, who)).candidates;
  const catalog = h.sections.find((s) => s.name === 'mind:catalog').text;
  for (const id of ['first', 'second']) {
    emit(caller(id).agent.session, { type: 'user/message', seq: 1, data: { text: id + ' 方案定稿' } });
    emit(caller(id).agent.session, { type: 'turn/end', seq: 2, data: {} });
  }
  assert.deepEqual(await list(ROOT_LEAD), []);
  assert.doesNotMatch(catalog(ROOT_LEAD), /待归档文档/);
  assert.equal((await list(ROOT_LEAD, { scope: 'org' })).length, 2);
  const denied = await h.tools.get('document').execute({ op: 'candidates', scope: 'org' }, caller('first'));
  assert.equal(denied.ok, false);
  assert.equal(denied.candidates, undefined);
  assert.deepEqual((await list(caller('first'), { sessionId: 'second' })).map((x) => x.sessionId), ['first']);
  assert.deepEqual((await list(caller('second'), { limit: 1 })).map((x) => x.sessionId), ['second']);
  assert.match(catalog(caller('first')), /1 篇候选/);
  assert.doesNotMatch(catalog(caller('third')), /待归档文档/);
  assert.deepEqual(await list({}), []);
  assert.doesNotMatch(catalog({}), /待归档文档/);
});

test('标题层入口：自动转发不替换本轮用户查询，结束后不带入下一轮', async () => {
  const h = boot();
  const session = { id: 'headlines-user', header: { id: 'headlines-user' } };
  const emit = h.handlers.get('session/event');
  const catalog = () => h.sections.find((s) => s.name === 'mind:catalog').text({ agent: { session } });
  const item = await h.tools.get('remember').execute({
    kind: 'fact', title: '光栅缓存', body: '光栅缓存', scope: 'org',
    sourceType: 'verified', evidence: '测试通过', ifWrong: '重新渲染', supports: [],
  }, ROOT_LEAD);
  assert.equal(item.ok, true);
  const message = { role: 'user', source: { kind: 'user' }, content: [
    { type: 'text', text: '光栅缓存\n\n请简答。' },
  ] };
  const claimed = h.handlers.get('agent/inbox/claimed');
  const claim = (msg) => claimed({ agent: { session }, message: msg, turn: 1 });
  claim({ ...message, source: { kind: 'agent-message' } });
  assert.doesNotMatch(catalog(), /可能相关/);
  claim(message);
  assert.match(catalog(), /可能相关[\s\S]*光栅缓存/, '宿主先领取消息并组装首步，再发 user/message');
  emit(session, { seq: 1, type: 'user/message', data: message });
  emit(session, { seq: 2, type: 'user/message', data: { source: { kind: 'agent-message' }, text: '其它通知' } });
  assert.match(catalog(), /可能相关[\s\S]*光栅缓存/);
  emit(session, { seq: 3, type: 'turn/end', data: {} });
  assert.doesNotMatch(catalog(), /可能相关/);
  emit(session, { seq: 4, type: 'user/message', data: message });
  assert.match(catalog(), /可能相关[\s\S]*光栅缓存/, '兼容没有 claimed 的宿主');
  h.handlers.get('agent/disposed')({ agent: { session } });
  assert.doesNotMatch(catalog(), /可能相关/);
});

test('session/event 能把 mind/* 事件折进索引（按 id 可回读）', async () => {
  const h = boot();
  const handler = h.handlers.get('session/event');
  assert.ok(handler, '应订阅 session/event');

  handler(
    { header: { id: 'sess-1' } },
    {
      seq: 1, time: Date.now(), type: 'mind/item-asserted',
      data: {
        id: 'i_x1', kind: 'fact', title: '美术资源统一放在 assets/art',
        scope: 'project:gameX', sourceType: 'verified',
        evidence: '都放 assets/art', trust: 'A',
      },
    },
  );

  const r = await h.tools.get('recall').execute({ ids: ['i_x1'] }, {
    agent: { session: { id: 'lead', header: {} } },
  });
  assert.equal(r.items.length, 1, '事件应已落进 b_items');
  assert.equal(r.items[0].title, '美术资源统一放在 assets/art');
  assert.equal(r.items[0].trust, 'A');
});

test('【生产入口·二级可达性】seat-opened 事件可主动查询，未绑定时不自动展开', async () => {
  const h = boot();
  h.handlers.get('session/event')(
    { header: { id: 'sess-seat' } },
    { seq: 1, time: Date.now(), type: 'mind/seat-opened', data: { id: 'seat-x', postId: 'post-art', projectId: 'gameX' } },
  );
  const text = h.sections.find((s) => s.name === 'mind:catalog').text();
  assert.doesNotMatch(text, /组织席位|seat-x/);
  const { seats } = await h.tools.get('org').execute({ action: 'list' }, ROOT_LEAD);
  assert.ok(seats.some((s) => s.seatId === 'seat-x' && s.project === 'gameX'));
});

test('【生产入口·席位原语】open/archive 走工具面：落库、幂等、归档不删行', async () => {
  const dir = createTempDir('mind-orgtool-');
  const dbFile = join(dir, 'idx.db');
  const h = boot({ db: dbFile, postsDir: join(dir, 'no-posts') });
  const org = h.tools.get('org');
  assert.ok(org, 'org 原语必须注册');

  const bad = await org.execute({ action: 'open', seat_id: 's1', project_id: 'gameX' }, ROOT_LEAD);
  assert.equal(bad.ok, false, '缺 post_id 必须响亮');
  assert.match(bad.reason, /post_id/);
  const seatCount = () => { const s = new DatabaseSync(dbFile); try { return s.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n; } finally { s.close(); } };
  assert.equal(seatCount(), 0, '失败时不许建半条');

  assert.equal((await org.execute({ action: 'open', seat_id: 's1', post_id: 'post-art', project_id: 'gameX' }, ROOT_LEAD)).ok, true);
  await org.execute({ action: 'open', seat_id: 's1', post_id: 'post-art', project_id: 'gameX' }, ROOT_LEAD);   // 幂等
  assert.equal(seatCount(), 1, '同一席位开两次 → 仍 1 行');
  assert.match(h.sections.find((s) => s.name === 'mind:catalog').text(rootCaller('lead', 'gameX')), /gameX\/s1/, '席位要进目录层');

  assert.equal((await org.execute({ action: 'archive', seat_id: 's1' }, ROOT_LEAD)).ok, true);
  assert.ok(!/gameX\/s1/.test(h.sections.find((s) => s.name === 'mind:catalog').text(rootCaller('lead', 'gameX'))), '归档后目录层不再显示');
  const side = new DatabaseSync(dbFile);
  try { assert.equal(side.prepare("SELECT state FROM b_seats WHERE seat_id = 's1'").get().state, 'archived', '归档是改状态，不是删行'); } finally { side.close(); }
});

test('【生产入口】第二个提示段 mind:extract：真的进了 prompt（含 ifWrong 与「宁少勿多」）', () => {
  const h = boot();
  const def = h.sections.find((s) => s.name === 'mind:extract');
  assert.ok(def, '应注册 mind:extract 段');
  const t = def.text();
  assert.match(t, /## 何时写记忆/, '段标题要在');
  assert.match(t, /ifWrong/, '必须点名 ifWrong（这是闸）');
  assert.match(t, /宁少勿多/, '必须带节流指令');
  assert.match(t, /evidence/, '必须要点名 evidence');
  assert.match(t, /记忆：N 条/, '收尾要留一行"记忆：N 条"——把 0 拆成两个不同的 0');
  assert.match(t, /不必等用户确认/, '门槛要写明"自己验证过也算"（真机第一次读数就卡在这）');
  assert.match(t, /与现状不一致/, '"说法与现状不一致"是最容易判决的一类，必须在触发条件里');
  // 粒度是**元指令**，不是"一种情况"：必须在表头之前，且不占 `· ` 行。
  // （上一版把它当第五条放进列表——"当成情况"语义荒谬，"当不成情况"则整条被略过。）
  assert.match(t, /逐条判断/, '要含这条元指令');
  assert.ok(t.indexOf('逐条判断') < t.indexOf('出现下列任一情况'),
    '元指令管整张表 → 必须写在「出现下列任一情况」之前');
  assert.doesNotMatch(t, /^· .*逐条判断/m, '它不是"情况"，不许占 `· ` 行');
  // 总括句不许把「不必等用户确认」否掉：判据落在"验没验过"，不是"谁确认的"
  assert.doesNotMatch(t, /用户没表态/, '总括句不许再否掉"不必等用户确认"');
  assert.match(t, /没有验证过的/, '末尾总括要写"没有验证过的都不记"');
});

test('提示词里的字段名必须和 remember 的 schema 一字不差（防漂移）', () => {
  const h = boot();
  const hint = h.sections.find((s) => s.name === 'mind:extract').text();
  const schemaKeys = new Set(Object.keys(h.tools.get('remember').parameters.properties));
  const allow = new Set(['remember', 'document']);           // 允许提到的非字段标识符
  const names = [...hint.matchAll(/`([a-z][A-Za-z0-9_]*)`/g)].map((m) => m[1]);
  for (const field of ['kind', 'title', 'sourceType', 'evidence', 'supports', 'ifWrong', 'scope']) {
    assert.ok(names.includes(field), '写入提示漏了 ' + field);
  }
  assert.doesNotMatch(hint, /^· .*待归档文档/m, '看到候选不等于已经定稿');
  for (const n of names) {
    assert.ok(allow.has(n) || schemaKeys.has(n),
      `提示词里的字段名 \`${n}\` 不在 remember schema 里——模型会照着提示词写，写错就被拒（schema: ${[...schemaKeys].join(',')}）`);
  }
  assert.doesNotMatch(hint, /claim/, 'claim 不是 remember 的参数（它只是批量 items 里的旧别名）');
});

test('【生产入口】remember 单条与批量 derivedFrom schema 都接受字符串或严格边对象', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const props = remember.parameters.properties;
  const schemas = [
    ['单条', props.derivedFrom],
    ['批量 items', props.items.items.properties.derivedFrom],
  ];

  for (const [label, schema] of schemas) {
    assert.equal(schema.type, 'array', `${label} derivedFrom 必须是数组`);
    const variants = schema.items.oneOf;
    assert.ok(Array.isArray(variants), `${label} derivedFrom.items 必须声明 oneOf 联合`);
    assert.equal(variants.length, 2);
    assert.ok(variants.some((v) => v.type === 'string'), `${label} 必须接受旧字符串 id`);
    const object = variants.find((v) => v.type === 'object');
    assert.ok(object, `${label} 必须接受边对象`);
    assert.deepEqual(Object.keys(object.properties).sort(), ['id', 'polarity'], '不许放宽到其它字段');
    assert.equal(object.properties.id.type, 'string');
    assert.deepEqual(object.properties.polarity.enum, ['supports', 'refutes']);
    assert.deepEqual(object.required, ['id']);
    assert.equal(object.additionalProperties, false);
  }
  assert.deepEqual(schemas[0][1], schemas[1][1], '单条与批量必须共用同一边契约');

  const mixed = ['i_old', { id: 'i_new', polarity: 'supports' }];
  const one = await remember.execute(single('单条混合证据边', {
    kind: 'lesson', scope: 'seat:lead', derivedFrom: mixed,
  }), ROOT_LEAD);
  assert.equal(one.ok, true, `单条混合边被拒：${one.reason ?? ''}`);
  const batch = await remember.execute({
    items: [single('批量混合证据边', { kind: 'lesson', scope: 'seat:lead', derivedFrom: mixed })],
  }, ROOT_LEAD);
  assert.equal(batch.summary.added, 1, `批量混合边被拒：${JSON.stringify(batch.summary)}`);
});

test('【生产入口】提示词教了"把两条观察收成一条结论"，且字段名/枚举与工具一致', async () => {
  const h = boot();
  const t = h.sections.find((s) => s.name === 'mind:extract').text();
  assert.match(t, /## 什么时候把观察升级成结论/, '缺少这一节 —— 没有它，成熟度永远不会升级');

  // ① 必须点名 derivedFrom，否则模型不知道靠什么建证据边
  assert.match(t, /`derivedFrom`/, '要点名 derivedFrom');

  // ② 极性只许 supports / refutes：neutral 既不进分子也不进分母，教它等于教了个空。
  //    ⚠ 极性是**边对象里的字段**（`derivedFrom: [{ id, polarity }]`），不是 remember 的顶层参数——
  //    所以提示词里不许出现反引号包的 `polarity`（上面那条"字段名一字不差"会红），
  //    此处只断言"说明里给了两个合法方向、且没把 neutral 写上"。
  assert.match(t, /supports/, '要给出支持极性');
  assert.match(t, /refutes/, '要给出推翻极性');
  assert.doesNotMatch(t, /neutral/, '不许把 neutral 写进"怎么填"——那是没表态，不是证据方向');
  assert.match(t, /观察保持 active/, '证据失效会让成熟度自动降级，升级结论时不能退役证据');
  assert.doesNotMatch(t, /把被取代的那几条观察标成 superseded/, '旧提示词会直接破坏新结论的证据活性');

  // ③ 提示词说的形状，maturity 必须认：照它写一遍，stage 得是 concluded。
  //    这条把"提示词"和"算成熟度的那段代码"绑在一起——任何一边改口径，这里都会红。
  const e1 = (await h.tools.get('remember').execute(single('观察一：部署流程走灰度', { outcome: 'success' }), ROOT_LEAD)).id;
  const e2 = (await h.tools.get('remember').execute(single('观察二：灰度期间告警提前', { outcome: 'success' }), ROOT_LEAD)).id;
  const c = await h.tools.get('remember').execute(single('灰度是回滚风险的正解', {
    kind: 'lesson',
    scope: 'seat:lead',
    derivedFrom: [{ id: e1, polarity: 'supports' }, { id: e2, polarity: 'supports' }],
  }), ROOT_LEAD);
  assert.equal(c.ok, true, `结论条目没写进去：${c.reason ?? JSON.stringify(c)}`);
  const r = await h.tools.get('recall').execute({ ids: [c.id] }, { agent: { session: { id: 'lead', header: {} } } });
  assert.equal(r.items[0].stage, 'concluded', `照提示词写出来的条目必须升到结论级，实际 ${r.items[0].stage}`);
  assert.match(r.items[0].why, /结论级/, 'why 要能自解释');
});

test('【生产入口】两段并存、互不覆盖：目录层一字不变', async () => {
  const h = boot();
  await h.tools.get('remember').execute({
    kind: 'fact', title: '部署走灰度发布', sourceType: 'verified',
    evidence: '核对过', ifWrong: '行为会不同', supports: [],
  }, ROOT_LEAD);
  const cat = h.sections.find((s) => s.name === 'mind:catalog');
  const ext = h.sections.find((s) => s.name === 'mind:extract');
  assert.ok(cat && ext, '两段都要在');
  const t = cat.text();
  assert.match(t, /## 记忆存量/, '目录层还是原来那段');
  assert.doesNotMatch(t, /何时写记忆/, '指令段不许串进目录层');
  assert.doesNotMatch(ext.text(), /## 记忆存量/, '目录层也不许串进指令段');
  assert.ok(cat.order < ext.order, '指令段排在目录层之后（先看有什么，再决定记什么）');
});

test('【生产入口】mind:extract 是静态段：库关掉之后照样返回同一段文本', () => {
  const h = boot();
  const def = h.sections.find((s) => s.name === 'mind:extract');
  const before = def.text();
  h.effects[0]();                                  // 关闭数据库（apply 的清理）
  assert.equal(def.text(), before, '不读库、不做 IO：库关了它也不该变/不抛');
});

test('status 报出实际打开的库文件：换 MIND_INDEX_DB 就跟着变（回退结果必须可见）', async () => {
  const dir = createTempDir('mind-status-');
  const f1 = join(dir, 'a.db');
  const f2 = join(dir, 'b.db');
  const s1 = await boot({ db: f1 }).tools.get('status').execute({}, {});
  const s2 = await boot({ db: f2 }).tools.get('status').execute({}, {});
  assert.equal(s1.db, f1, 'status 必须报出实际打开的绝对路径');
  assert.equal(s2.db, f2);
  assert.notEqual(s1.db, s2.db, '换了 MIND_INDEX_DB，报出来的路径要跟着变');
  assert.equal((await boot().tools.get('status').execute({}, {})).db, ':memory:', '缺省是内存库，也要如实说');
});

test('【生产入口】目录层现场探 skills 服务：后到的服务立刻反映，不被启动快照冻住', async () => {
  const postsDir = mkPostsDir([{ id: 'plugin-eng', skills: [] }]);      // 卡存在、声明 0 条技能
  const dir = createTempDir('mind-live-');
  const h = boot({ postsDir });                                       // :memory:（无需旁路连接）
  await settle();                                                     // 等异步扫描落下 b_posts
  await h.tools.get('org').execute({ action: 'open', seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' }, ROOT_LEAD);

  let probes = 0;
  const orig = h.ctx.get;
  h.ctx.get = (k) => { if (k === 'skills') probes++; return orig.call(h.ctx, k); };
  const cat = () => h.sections.find((s) => s.name === 'mind:catalog').text(rootCaller('lead', 'repos'));

  // 启动时没有 skills 服务 → 无从校验
  assert.match(cat(), /技能未校验（宿主无 skills 服务）/, '缺能力时要说"未校验"');
  const first = probes;
  // 同一进程内服务后到（插件加载顺序不保证）→ 下一次渲染必须跟上
  h.services.skills = { get: async () => undefined };
  const after = cat();
  assert.ok(probes > first, '每次渲染都要现场探一次（不是捕获一次）');
  assert.doesNotMatch(after, /无 skills 服务/, '服务已经有了，不许继续显示"无 skills 服务"');
  assert.match(after, /repos\/art-p1\s+✅ 就绪/, '声明 0 条 → 无可验 → 就绪');
});

test('事件路径写入的中文条目能被检索到（search_text 已 bigram）', async () => {
  const h = boot();
  const handler = h.handlers.get('session/event');
  const title = '美术资源统一放在 assets/art';
  const sess = { header: { id: 'sess-q' } };

  // A：走真实事件路径（replay.js 用 d.searchText ?? d.title 直填，不切 bigram）
  handler(sess, {
    seq: 1, time: 1, type: 'mind/item-asserted',
    data: { id: 'i_raw', kind: 'fact', title, scope: 'org', sourceType: 'verified', trust: 'A', evidence: '核对过' },
  });
  // B：对照——显式传入 bigram 过的 searchText
  handler(sess, {
    seq: 2, time: 2, type: 'mind/item-asserted',
    data: {
      id: 'i_bi', kind: 'fact', title, scope: 'org', sourceType: 'verified', trust: 'A',
      evidence: '核对过', searchText: bigrams(title),
    },
  });

  const both = await h.tools.get('recall').execute({ ids: ['i_raw', 'i_bi'] }, {});
  assert.equal(both.items.length, 2, '两条都该落库');

  const hit = await h.tools.get('recall').execute({ query: '美术资源' }, {});
  const ids = hit.items.map((x) => x.id);
  assert.ok(ids.includes('i_bi'), 'bigram 过的 search_text 能检索到 → 排除其它因素');
  assert.ok(ids.includes('i_raw'), '未 bigram 的 search_text 检索不到 → 中文查询在事件路径下失效');
});

test('非 mind/* 事件不产生索引，也不抛错', () => {
  const h = boot();
  const handler = h.handlers.get('session/event');
  assert.doesNotThrow(() => handler({ header: { id: 's' } }, { seq: 1, type: 'message', data: {} }));
});

test('索引库打不开时抛错，不静默退到内存库', () => {
  // 静默降级的代价：一个路径 bug 藏了三轮，插件照常加载、工具照常注册，
  // 但所有记忆重启后归零。这里钉住"响亮失败"。
  //
  // 路径要**跨平台都打不开**：以前用 'Z:/...' 在 Windows 上是坏盘符，
  // 在 Linux 上只是个可创建的相对目录（`Z:` 是合法文件名），于是 Linux 永远绿、Windows 才红。
  // 改成"把一个普通文件当目录用"——两边都必然 ENOTDIR。
  const dir = createTempDir('mind-bad-');
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'x');
  const prev = process.env.MIND_INDEX_DB;
  process.env.MIND_INDEX_DB = join(blocker, 'mind.db');
  try {
    const h = fakeHost();
    assert.throws(() => apply(h.ctx), /索引库无法打开/);
    assert.equal(h.tools.size, 0, '失败时不该注册任何工具');
  } finally {
    if (prev === undefined) delete process.env.MIND_INDEX_DB;
    else process.env.MIND_INDEX_DB = prev;
  }
});

test('apply 结束时注册了清理（关闭数据库）', () => {
  const h = boot();
  assert.equal(h.effects.length, 1);
  assert.equal(typeof h.effects[0], 'function');
});

test('skills/change：靠 ctx.on 订阅（不进 inject），触发后技能引用归零待复验', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { openIndex } = await import('../src/db.js');

  const dir = createTempDir('mind-idx-');
  const dbFile = join(dir, 'idx.db');
  const postsDir = mkPostsDir([{ id: 'post-art', skills: ['draw'] }]);
  const prevDb = process.env.MIND_INDEX_DB;
  const prevPosts = process.env.MIND_POSTS_DIR;
  try {
    // 先把席位建好，再 apply —— 让**启动扫描**看到它（走真实路径）
    const d = openIndex(dbFile);
    const now = Date.now();
    d.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`).run('art', 'post-art', 'gameX', '[]', now, now);
    d.close();

    const h = boot({
      db: dbFile,
      postsDir,
      services: { skills: { get: async (n) => (n === 'draw' ? { name: 'draw' } : undefined) } },
    });
    await settle();

    assert.ok(!inject.includes('skills'), '不许把 skills 放进 inject（没装的 profile 会整个不加载）');
    const handler = h.handlers.get('skills/change');
    assert.ok(handler, '应订阅 skills/change');

    const before = new DatabaseSync(dbFile);
    const row0 = before.prepare("SELECT checked_at FROM b_skill_refs WHERE seat_id='art' AND name='draw'").get();
    assert.ok(row0, '启动扫描应把卡里的技能写成引用');
    assert.ok(row0.checked_at > 0, '刚扫过时是已校验状态');
    before.close();

    handler({}, { seq: 1, type: 'skills/change' });
    await settle();          // 失效 → 后台复验是一次完整往返，等它跑完

    const check = new DatabaseSync(dbFile);
    const row = check.prepare("SELECT resolved, checked_at FROM b_skill_refs WHERE seat_id='art' AND name='draw'").get();
    check.close();
    assert.ok(row, '不能删行：失效只归零，复验后要写回');
    assert.equal(row.resolved, 1, '技能还在，复验应恢复为已解析');
    assert.ok(row.checked_at > 0, '复验会写新的 checked_at');
    assert.ok(h.logs.some((m) => /待复验/.test(m)), '失效这一步必须留痕（否则你不知道它发生过）');
  } finally {
    process.env.MIND_INDEX_DB = prevDb;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
  }
});

test('【生产入口】目录层必须自己声明「岗位校验未接入」，不能静默跳过规则①', async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');

  const dir = createTempDir('mind-cat-');
  const prev = process.env.MIND_INDEX_DB;
  const prevPosts = process.env.MIND_POSTS_DIR;
  try {
    process.env.MIND_INDEX_DB = join(dir, 'idx.db');
    // 必须指向**不存在**的目录：本测试要的是「目录缺位 ⇒ 规则①未接入」这条路，
    // 不能借用真实 posts 目录（它一旦有卡，扫描就会说"岗位不存在"而不是"未接入"）
    process.env.MIND_POSTS_DIR = join(dir, 'no-such-posts');
    const h = fakeHost();
    apply(h.ctx);
    bootedHosts.push(h);

    const def = h.sections.find((s) => s.name === 'mind:catalog');
    assert.ok(def, '应注册 mind:catalog 段');

    const side = new DatabaseSync(process.env.MIND_INDEX_DB);
    const now = Date.now();
    side.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`).run('art', 'post-ghost', 'gameX', '[]', now, now);
    side.prepare('INSERT INTO b_skill_refs(seat_id, name, resolved, checked_at) VALUES (?,?,?,?)')
      .run('art', 'draw', 1, now);
    side.close();

    // 走**生产入口**：调用点只传 db，不传 knownPosts
    const text = def.text(rootCaller('lead', 'gameX'));
    assert.equal(typeof text, 'string', '装配期必须同步返回字符串');
    assert.match(text, /gameX\/art/, '席位要出现');
    assert.match(text, /（岗位校验未接入：本轮只校验技能引用）/,
      '规则①尚未接入时必须在目录层说出来，否则下一个人会以为它在跑');
  } finally {
    process.env.MIND_INDEX_DB = prev;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
  }
});

test('【生产入口】目录层抛错时返回一行警告，不把用户整轮主干弄崩', () => {
  const h = boot();
  const def = h.sections.find((s) => s.name === 'mind:catalog');
  assert.ok(def);
  assert.equal(typeof def.text(), 'string', '正常时应可读');

  h.effects[0]();                       // 关掉库，模拟装配期故障
  let text;
  assert.doesNotThrow(() => { text = def.text(); }, '每轮执行的装配段不许抛');
  assert.match(text, /⚠️ 目录层暂不可用/, '但也不能静默返回空串');
});

test('【生产入口】宿主没有 skills 服务时，目录层显示「—」而不是「✅」', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { openIndex } = await import('../src/db.js');

  const dir = createTempDir('mind-nosk-');
  const dbFile = join(dir, 'idx.db');
  const postsDir = mkPostsDir([{ id: 'post-art' }]);      // 卡存在，但没写技能
  const prevDb = process.env.MIND_INDEX_DB;
  const prevPosts = process.env.MIND_POSTS_DIR;
  try {
    const d = openIndex(dbFile);
    const now = Date.now();
    d.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`).run('art', 'post-art', 'gameX', '[]', now, now);
    d.close();

    const h = boot({ db: dbFile, postsDir });             // 假宿主没有 skills 服务
    await settle();

    const text = h.sections.find((s) => s.name === 'mind:catalog').text(rootCaller('lead', 'gameX'));
    assert.match(text, /—  技能未校验（宿主无 skills 服务）/, '无从校验必须显式区分');
    assert.ok(!text.includes('✅'), '不能假装就绪');
  } finally {
    process.env.MIND_INDEX_DB = prevDb;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
  }
});

test('【生产入口】skills/change 在库关闭后触发也不许抛', () => {
  const h = boot();
  const handler = h.handlers.get('skills/change');
  assert.ok(handler, '应订阅 skills/change');
  h.effects[0]();                          // 先关库（effect 的 disposer）
  assert.doesNotThrow(() => handler({}, { seq: 1, type: 'skills/change' }),
    '这条 handler 会在任何时刻触发，包括库已关闭之后');
  assert.ok(h.logs.some((m) => /技能/.test(m)), '失败要留日志，不能静默');
});

test('【生产入口·四态】有岗位卡与 skills 服务时：✅ / ? / ⚠️ 各自出现在目录层', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { openIndex } = await import('../src/db.js');

  const dir = createTempDir('mind-3st-');
  const dbFile = join(dir, 'idx.db');
  const postsDir = mkPostsDir([
    { id: 'post-ok', skills: ['draw'] },
    { id: 'post-stale', skills: ['draw'] },
    { id: 'post-bad', skills: ['build-pipeline'] },
  ]);
  const prevDb = process.env.MIND_INDEX_DB;
  const prevPosts = process.env.MIND_POSTS_DIR;
  try {
    const d = openIndex(dbFile);
    const now = Date.now();
    const seat = d.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`);
    seat.run('ok', 'post-ok', 'gameX', '[]', now, now);
    seat.run('stale', 'post-stale', 'gameX', '[]', now, now);
    seat.run('bad', 'post-bad', 'gameX', '[]', now, now);
    d.close();

    const h = boot({
      db: dbFile,
      postsDir,
      services: { skills: { get: async (n) => (n === 'draw' ? { name: 'draw' } : undefined) } },
    });
    await settle();

    // 把 stale 那条标成"待复验"（模拟收到过 skills/change）
    const side = new DatabaseSync(dbFile);
    side.prepare("UPDATE b_skill_refs SET checked_at = 0 WHERE seat_id = 'stale'").run();
    side.close();

    const text = h.sections.find((s) => s.name === 'mind:catalog').text(rootCaller('lead', 'gameX'));
    assert.match(text, /gameX\/ok\s+✅ 就绪/, '① 卡在、技能齐、已校验');
    assert.match(text, /gameX\/stale\s+\?\s+技能待复验（1 条）/, '② 校验过但过期，不许冒充就绪');
    assert.match(text, /gameX\/bad\s+⚠️ 不可用：缺少技能 `build-pipeline`/, '③ 卡里引用的技能不存在');
    assert.equal((text.match(/✅ 就绪/g) ?? []).length, 1, '只有真正就绪的那一条能带 ✅');
    assert.ok(!text.includes('岗位校验未接入'), '岗位卡接上之后，不该再出现那行声明');
  } finally {
    process.env.MIND_INDEX_DB = prevDb;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
  }
});

test('记忆工具的批量：逐条报，部分失败不回滚整批', async () => {
  const h = boot();
  const remember = h.tools.get('remember');

  // 先放一条，让批量里的重复项走 merged
  const first = await remember.execute(single('项目 gameX 用 pnpm 管理依赖'), ROOT_LEAD);
  assert.equal(first.ok, true);

  const out = await remember.execute({
    items: [
      { kind: 'fact', title: '部署走灰度发布', sourceType: 'verified', evidence: '核对过', ifWrong: '我就会直接全量', supports: [] },
      { kind: 'fact', title: '项目 gameX 用 pnpm 管理依赖', sourceType: 'verified', evidence: '核对过', ifWrong: '这条若是错的，行为会不同', supports: [] },
      { kind: 'fact', title: '缺反事实的条目', sourceType: 'verified', evidence: '核对过', supports: [] },  // ← 缺 ifWrong
    ],
  }, ROOT_LEAD);

  assert.equal(out.results.length, 3, '每条都要有回执');
  assert.deepEqual(out.results.map((r) => r.ok), [true, true, false]);
  assert.equal(out.results[1].action, 'merged', '重复项算 merged');
  assert.match(out.results[2].reason, /ifWrong/, '被拒的要带原因');

  const { dropped, ...counts } = out.summary;
  assert.deepEqual(counts, { total: 3, added: 1, merged: 1, rejected: 1 },
    'summary 的计数就是「首次命中率」的分子分母，必须逐条如实统计');
  assert.equal(dropped.length, 1, '被拒的要留下丢了什么');
  assert.equal(dropped[0].claim, '缺反事实的条目');
  assert.match(dropped[0].reason, /ifWrong/);
});

test('【生产入口】批量全成功回执递归都是 lossless JSON', async () => {
  const h = boot();
  const out = await h.tools.get('remember').execute({
    items: [
      single('批量成功回执甲', { scope: 'project:alpha' }),
      single('批量成功回执乙', {
        scope: 'project:alpha', pinned: true,
        derivedFrom: [{ id: 'i_evidence', polarity: 'supports' }],
      }),
    ],
  }, ROOT_LEAD);

  assert.equal(out.summary.added, 2);
  assert.equal(out.results.length, 2);
  assertLosslessJson(out);
  for (const result of out.results) {
    assert.equal(result.ok, true);
    assert.equal(typeof result.id, 'string');
    assert.equal(Object.hasOwn(result, 'reason'), false, '成功项不应携带值为 undefined 的 reason');
  }
});

test('【生产入口】批量部分失败与 conflict 回执仍是 lossless JSON，且不回滚成功项', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const existing = await remember.execute(single('批量冲突回执目标', {
    scope: 'project:alpha', evidence: '原始证据', sourceRef: 'docs/original.md',
  }), ROOT_LEAD);
  const good = single('批量部分失败仍落库', { scope: 'project:alpha' });
  const bad = single('批量缺反事实候选', { scope: 'project:alpha' });
  delete bad.ifWrong;
  const conflict = single('批量冲突回执目标', {
    scope: 'project:alpha', evidence: '不同证据', sourceRef: 'docs/conflict.md',
  });

  const out = await remember.execute({ items: [good, bad, conflict] }, ROOT_LEAD);
  assertLosslessJson(out);
  assert.deepEqual(out.results.map((r) => [r.ok, r.action]), [
    [true, 'added'], [false, 'rejected'], [false, 'conflict'],
  ]);
  assert.deepEqual(out.summary, {
    total: 3, added: 1, merged: 0, rejected: 2,
    dropped: [
      { claim: '批量缺反事实候选', reason: '缺 ifWrong（填不出说明这条不重要）', attempt: 1 },
      { claim: '批量冲突回执目标', reason: out.results[2].reason, attempt: 1 },
    ],
  });
  assert.equal(Object.hasOwn(out.results[0], 'reason'), false);
  assert.equal(Object.hasOwn(out.results[1], 'id'), false, '失败项不应携带值为 undefined 的 id');
  assert.match(out.results[2].reason, /evidence/);

  const leadArgs = { agent: { session: { id: 'lead', header: {} } } };
  const goodRead = await h.tools.get('recall').execute({ ids: [out.results[0].id] }, leadArgs);
  assert.equal(goodRead.items.length, 1, '后续冲突不能回滚已成功的条目');
  const original = await h.tools.get('recall').execute({ ids: [existing.id] }, leadArgs);
  assert.equal(original.items[0].evidence, '原始证据', 'conflict 不得覆盖原证据');
  assert.equal(original.items[0].sourceRef, 'docs/original.md');
});

test('【生产入口】同标题按 project 与 kind 隔离，第二次写入不丢 scope/evidence', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const title = '生产入口跨项目同标题隔离';
  const out = await remember.execute({
    items: [
      single(title, { scope: 'project:alpha', evidence: '甲项目证据', sourceRef: 'alpha.md', pinned: true }),
      single(title, { scope: 'project:beta', evidence: '乙项目证据', sourceRef: 'beta.md', pinned: false }),
      single(title, { scope: 'project:alpha', kind: 'decision' }),
    ],
  }, ROOT_LEAD);
  assertLosslessJson(out);
  assert.deepEqual(out.results.map((r) => r.action), ['added', 'added', 'added']);
  assert.equal(new Set(out.results.map((r) => r.id)).size, 3);

  const recalled = await h.tools.get('recall').execute({ ids: out.results.map((r) => r.id) }, {
    agent: { session: { id: 'lead', header: {} } },
  });
  const byId = new Map(recalled.items.map((item) => [item.id, item]));
  const ordered = out.results.map((result) => byId.get(result.id));
  assert.deepEqual(ordered.map((r) => [r.scope, r.kind, r.evidence, r.sourceRef]), [
    ['project:alpha', 'fact', '甲项目证据', 'alpha.md'],
    ['project:beta', 'fact', '乙项目证据', 'beta.md'],
    ['project:alpha', 'decision', '核对过', null],
  ]);
});

test('【生产入口】同标题结论合并新证据边且重复提交幂等', async () => {
  const dir = createTempDir('mind-derived-merge-');
  const h = boot({ db: join(dir, 'idx.db') });
  const remember = h.tools.get('remember');
  const input = single('同标题结论的证据边合并', {
    scope: 'project:alpha', kind: 'lesson', sourceRef: 'cmd:verify', outcome: 'success',
    supports: ['task-alpha'], derivedFrom: [{ id: 'i_a', polarity: 'supports' }],
  });
  try {
    const first = await remember.execute(input, ROOT_LEAD);
    const enriched = {
      ...input, pinned: true, supports: ['task-alpha', 'task-beta'],
      derivedFrom: [...input.derivedFrom, { id: 'i_b', polarity: 'supports' }],
    };
    const second = await remember.execute(enriched, ROOT_LEAD);
    const replay = await remember.execute(enriched, ROOT_LEAD);
    assert.equal(first.action, 'added');
    assert.equal(second.action, 'merged', '带 derivedFrom 不能跳过查重');
    assert.equal(replay.action, 'merged');
    assert.equal(second.id, first.id);
    assert.equal(replay.id, first.id);

    const side = new DatabaseSync(h.dbFile);
    const rows = side.prepare('SELECT * FROM b_items').all();
    side.close();
    assert.equal(rows.length, 1, '重复提交同标题结论不能产生无意重复');
    assert.equal(rows[0].pinned, 1);
    assert.equal(rows[0].evidence, input.evidence);
    assert.equal(rows[0].source_ref, input.sourceRef);
    assert.equal(rows[0].if_wrong, input.ifWrong);
    assert.equal(rows[0].outcome, 'success');
    assert.deepEqual(JSON.parse(rows[0].supports), ['task-alpha', 'task-beta']);
    assert.deepEqual(JSON.parse(rows[0].derived_from), enriched.derivedFrom);
  } finally {
    h.effects.at(-1)?.();
  }
});

test('批量里单条抛错也不炸整批（局部失败不连坐）', async () => {
  const h = boot();
  const out = await h.tools.get('remember').execute({
    items: [
      null,
      { kind: 'fact', title: '正常条目', sourceType: 'verified', evidence: '核对过', ifWrong: '行为会不同', supports: [] },
    ],
  }, ROOT_LEAD);
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.rejected, 1);
  assert.equal(out.summary.added, 1, '后面那条照样写进去');
});

test('单条模式仍然兼容（返回形状没变）', async () => {
  const h = boot();
  const r = await h.tools.get('remember').execute(single('单条写入的形状不变'), ROOT_LEAD);
  assert.equal(r.ok, true);
  assert.equal(r.action, 'added');
  assert.ok(r.id);
  assert.equal(r.results, undefined, '单条不该出现批量字段');
});

/**
 * 同一件事的第四个形态（#91）：前三次是"字段存在、路径没接"（漏了），
 * 这次可能是"字段必填、路径被堵"（堵了）。所以这条测试**从 apply() 入口进**，
 * 断言事件流能写进一条没有 ifWrong 的条目——比断言列名存在更有用。
 */
test('【生产入口】事件流能写进一条没有 ifWrong 的条目（ifWrong 不是条目存在的门槛）', async () => {
  const h = boot();
  const handler = h.handlers.get('session/event');
  assert.ok(handler);

  // payload 里**没有** ifWrong —— 事件流本来就不该要求发事件的人填
  assert.doesNotThrow(() => {
    handler({ header: { id: 'sess-ifw' } }, {
      seq: 1, time: Date.now(), type: 'mind/item-asserted',
      data: {
        id: 'i_no_ifwrong', kind: 'fact', title: '事件流送来的一条真实观察',
        body: 'x', sourceType: 'verified', trust: 'A', evidence: '核对过', scope: 'org',
      },
    });
  }, '事件路径不许因为 ifWrong 抛错');

  const r = await h.tools.get('recall').execute({ ids: ['i_no_ifwrong'] }, {});
  assert.equal(r.items.length, 1, '事件必须真的落进 b_items');
  assert.equal(r.items[0].ifWrong, null, '落库后 if_wrong 是 NULL，不是空串');

  // 反过来：工具路径没传 ifWrong 必须被拒——两层的口径不同，这条断言把它钉住
  const refused = await h.tools.get('remember').execute(single('工具路径缺反事实', { ifWrong: undefined }), ROOT_LEAD);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /ifWrong/);
});

test('批量 summary 里的 dropped 带 claim 前 40 字与原因（不只记数量）', async () => {
  const h = boot();
  const longTitle = '这是一条很长的候选标题用来验证截断行为不会把整句都塞进摘要里' + '再加二十个字符凑够长度';
  const out = await h.tools.get('remember').execute({
    items: [
      { kind: 'fact', title: longTitle, sourceType: 'verified', evidence: '核对过', supports: [] },
      { kind: 'fact', title: '正常的一条', sourceType: 'verified', evidence: '核对过', ifWrong: '行为会不同', supports: [] },
    ],
  }, ROOT_LEAD);

  assert.deepEqual(out.summary, {
    total: 2, added: 1, merged: 0, rejected: 1,
    dropped: [{ claim: longTitle.slice(0, 40), reason: '缺 ifWrong（填不出说明这条不重要）', attempt: 1 }],
  });
  assert.equal([...out.summary.dropped[0].claim].length, 40, 'claim 截到 40 字');
});

test('同一 claim 提交三次都被拒：total 记 3 次提交，dropped 带 attempt 可去重', async () => {
  const h = boot();
  const bad = { kind: 'fact', title: '重复提交的同一条候选', sourceType: 'verified', evidence: '核对过', supports: [] };
  const out = await h.tools.get('remember').execute({ items: [bad, bad, bad] }, ROOT_LEAD);

  assert.equal(out.summary.total, 3, 'total 是**提交次数**，不是唯一候选数');
  assert.equal(out.summary.rejected, 3);
  assert.deepEqual(out.summary.dropped.map((d) => d.attempt), [1, 2, 3], 'attempt 让重试可区分');

  // 首次命中率要按 claim 去重算：3 次提交里只有 1 个唯一候选，全部被拒 → 0/1
  const unique = new Set(out.summary.dropped.map((d) => d.claim)).size;
  assert.equal(unique, 1, '按 claim 去重后只有 1 个候选');
});

test('attempt 跨批次累计（不是批次内序号）：同一条连拒两次 → attempt 1、2', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const bad = { kind: 'fact', title: '同一条被拒两次的候选', sourceType: 'verified', evidence: '核对过', supports: [] };

  const first = await remember.execute({ items: [bad] }, ROOT_LEAD);
  assert.equal(first.summary.dropped[0].attempt, 1);

  const second = await remember.execute({ items: [bad] }, ROOT_LEAD);
  assert.equal(second.summary.dropped[0].attempt, 2, '第二次调用要能认出这是同一个候选');
  assert.equal(second.summary.total, 1, 'total 仍是本次提交数');
});

test('attempt 的键过归一化：多空格/大小写不同算同一条', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const a = { kind: 'fact', title: '项目 use PNPM 管理依赖', sourceType: 'verified', evidence: '核对过', supports: [] };
  const b = { kind: 'fact', title: '  项目  use  pnpm  管理依赖 ', sourceType: 'verified', evidence: '核对过', supports: [] };

  assert.equal((await remember.execute({ items: [a] }, ROOT_LEAD)).summary.dropped[0].attempt, 1);
  assert.equal((await remember.execute({ items: [b] }, ROOT_LEAD)).summary.dropped[0].attempt, 2,
    '归一化后是同一个候选，否则会低估重试次数');
});

test('写成功会清掉该候选的拒绝计数（再失败从 1 开始）', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const bad = { kind: 'fact', title: '先被拒后写成的候选', sourceType: 'verified', evidence: '核对过', supports: [] };
  assert.equal((await remember.execute({ items: [bad] }, ROOT_LEAD)).summary.dropped[0].attempt, 1);

  const good = { ...bad, ifWrong: '行为会不同' };
  assert.equal((await remember.execute({ items: [good] }, ROOT_LEAD)).summary.added, 1);

  const again = await remember.execute({ items: [bad] }, ROOT_LEAD);
  assert.equal(again.summary.dropped[0].attempt, 1, '写成之后重新计数');
});

test('拒绝计数是会话内状态：新实例重新开始（重启归零是设计）', async () => {
  const bad = { kind: 'fact', title: '跨实例的候选', sourceType: 'verified', evidence: '核对过', supports: [] };
  const h1 = boot();
  assert.equal((await h1.tools.get('remember').execute({ items: [bad] }, ROOT_LEAD)).summary.dropped[0].attempt, 1);

  const h2 = boot();                       // 新实例 = 新会话
  assert.equal((await h2.tools.get('remember').execute({ items: [bad] }, ROOT_LEAD)).summary.dropped[0].attempt, 1,
    '会话内状态，重启归零——那是设计不是缺陷');
});


test('【生产入口·判据4】posts 目录不存在 → 全部席位「未校验」，不显示 ✅、不崩', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { openIndex } = await import('../src/db.js');

  const dir = createTempDir('mind-p4-');
  const dbFile = join(dir, 'idx.db');
  const prevDb = process.env.MIND_INDEX_DB;
  const prevPosts = process.env.MIND_POSTS_DIR;
  try {
    const d = openIndex(dbFile);
    const now = Date.now();
    d.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`).run('art', 'post-art', 'gameX', '[]', now, now);
    d.close();

    // 指向一个不存在的目录
    const h = boot({
      db: dbFile,
      postsDir: join(dir, 'no-such-posts'),
      services: { skills: { get: async () => ({ name: 'x' }) } },
    });
    await settle();

    const def = h.sections.find((s) => s.name === 'mind:catalog');
    assert.doesNotThrow(() => def.text(), '目录不存在不许崩');
    const text = def.text(rootCaller('lead', 'gameX'));
    assert.match(text, /—  未接入岗位卡（posts 目录不存在）/);
    assert.ok(!text.includes('✅'), '不能假装就绪');
    assert.ok(!text.includes('⚠️'), '也不许判死');
  } finally {
    process.env.MIND_INDEX_DB = prevDb;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
  }
});

test('【生产入口·v7】同 post 跨项目可见；不同 post 不可见', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { openIndex } = await import('../src/db.js');

  const dir = createTempDir('mind-post-');
  const dbFile = join(dir, 'idx.db');
  const postsDir = mkPostsDir([{ id: 'art-lead', skills: [] }, { id: 'other-post', skills: [] }]);
  const prevDb = process.env.MIND_INDEX_DB;
  const prevPosts = process.env.MIND_POSTS_DIR;
  try {
    const d = openIndex(dbFile);
    const now = Date.now();
    const seat = d.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`);
    seat.run('art-p1', 'art-lead', 'p1', '[]', now, now);
    seat.run('art-p2', 'art-lead', 'p2', '[]', now, now);
    seat.run('oth-p1', 'other-post', 'p1', '[]', now, now);
    // 一条岗位级经验（post:art-lead）+ 一条别的岗位的经验
    const ins = d.prepare(`INSERT INTO b_items(id, kind, title, body, search_text, owner, scope_kind, scope_id,
      source_type, trust, evidence, state, supports, derived_from, if_wrong, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?, '[]','[]', 'x', ?, ?)`);
    const t1 = '回滚前先冻结目标版本';
    const t2 = '别的岗位的经验条目';
    ins.run('i_art', 'lesson', t1, 'x', bigrams(t1), 'lead', 'post', 'art-lead',
      'verified', 'A', '核对过', 'active', now, now);
    ins.run('i_oth', 'lesson', t2, 'x', bigrams(t2), 'lead', 'post', 'other-post',
      'verified', 'A', '核对过', 'active', now, now);
    d.close();

    const h = boot({ db: dbFile, postsDir, services: { skills: { get: async () => undefined } } });
    await settle();
    const recall = h.tools.get('recall');
    const leadArgs = { agent: { session: { id: 'root-lead', header: {} } } };

    // 同 post、不同项目（p1 与 p2）都能看到那条岗位级经验
    for (const [member, project] of [['art-p1', 'p1'], ['art-p2', 'p2']]) {
      const r = await recall.execute({ ids: ['i_art', 'i_oth'], member, projects: [project] }, leadArgs);
      assert.equal(r.items.length, 1, '按 id 也必须受 scope 限制');
      assert.equal(r.items[0].id, 'i_art');
      assert.deepEqual(r.denied, ['i_oth']);
      const q = await recall.execute({ query: '回滚冻结', member, projects: [project] }, leadArgs);
      assert.ok(q.items.some((x) => x.id === 'i_art'), `${member} 应能看到本岗位的岗位级经验`);
      assert.ok(!q.items.some((x) => x.id === 'i_oth'), `${member} 不该看到别的岗位的经验`);
    }

    // 别的岗位的席位看得见自己那条，看不见 art-lead 那条
    const q2 = await recall.execute({ query: '回滚冻结', member: 'oth-p1', projects: ['p1'] }, leadArgs);
    assert.ok(!q2.items.some((x) => x.id === 'i_art'), '不同 post 不可见');
  } finally {
    process.env.MIND_INDEX_DB = prevDb;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
  }
});


test('账本与工作单分别查询，空列表不证明另一类记录不存在', async () => {
  const { tools } = boot();
  const plans = tools.get('work_plan');
  const tasks = tools.get('intent');
  const list = (tool) => tool.execute({ action: 'list' }, ROOT_LEAD);
  const task = await tasks.execute({ action: 'open', title: '校对', criteria: '通过校验' }, ROOT_LEAD);
  assert.ok(task.ok);
  const empty = await list(plans);
  assert.deepEqual(empty.plans, []);
  assert.match(empty.note, /不能据此补建/);
  const plan = await plans.execute({
    action: 'plan', goal: '校对',
    slices: [{ title: '核对标题', route: 'self', m0Reason: '单行修订可独立核实' }],
  }, ROOT_LEAD);
  assert.ok(plan.ok, plan.reason);
  const filtered = await tasks.execute({ action: 'list', state: 'done' }, ROOT_LEAD);
  assert.deepEqual(filtered.intents, []);
  assert.equal(filtered.note, empty.note);
  for (const [tool, field] of [[plans, 'plans'], [tasks, 'intents']]) {
    const result = await list(tool);
    assert.equal(result[field].length, 1);
    assert.equal(result.note, undefined);
    assert.match(tool.description, /计划账本/);
    assert.match(tool.description, /项目工作单/);
  }
});

test('【生产入口】intent open：缺 criteria 拒（写不出"怎样算完成"就不许开）', async () => {
  const h = boot();
  const intent = h.tools.get('intent');

  const noTitle = await intent.execute({ action: 'open', criteria: '跑通 218' }, ROOT_LEAD);
  assert.equal(noTitle.ok, false);
  assert.match(noTitle.reason, /title/);

  const noCriteria = await intent.execute({ action: 'open', title: '整理 docs 过期步骤' }, ROOT_LEAD);
  assert.equal(noCriteria.ok, false);
  assert.match(noCriteria.reason, /criteria/, '理由必须点名 criteria——不许只说"参数不对"');

  const ok = await intent.execute({ action: 'open', title: '整理 docs 过期步骤', criteria: '过期步骤全部删掉' }, ROOT_LEAD);
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'open');
  assert.match(ok.id, /^t-\d+$/);

  // 列表摘要：id / title / seat / state，**不含 result 正文**
  const list = await intent.execute({ action: 'list' }, ROOT_LEAD);
  assert.equal(list.intents.length, 1);
  const summary = list.intents[0];
  assert.deepEqual({
    id: summary.id, title: summary.title, seat: summary.seat, state: summary.state, project: summary.project,
  }, { id: ok.id, title: '整理 docs 过期步骤', seat: null, state: 'open', project: null });
  assert.equal(summary.blocked, false);
  assert.ok(summary.lastActivityAt > 0, '摘要应暴露长期活动时刻');
  assert.ok(!('result' in list.intents[0]), '列表只给摘要，正文按 id 单独取');
  assert.equal((await intent.execute({ action: 'list', state: 'nope' }, ROOT_LEAD)).ok, false, '未知状态要响亮失败');
});
test('生产入口：P3 写矩阵拒绝子代理与缺会话，根 Lead 可 open/delegate/org open/archive', async () => {
  const h = boot({ db: ':memory:', postsDir: join(tmpdir(), 'mind-p3-write-no-posts') });
  const org = h.tools.get('org');
  const intent = h.tools.get('intent');
  const asRoot = { agent: { session: { id: 'session-p3-write-root', header: {} } } };
  const asChild = { agent: { session: { id: 'session-p3-write-child', header: { origin: 'subagent' } } } };
  let hostCalls = 0;
  h.services.tools = {
    execute: async (input) => {
      const results = input.calls.map((call) => {
        hostCalls += 1;
        return { callId: call.id, result: { isError: false, value: {} } };
      });
      return { results };
    },
  };

  for (const deniedExec of [asChild, {}]) {
    const opened = await intent.execute({ action: 'open', title: '越权任务', criteria: '不得落库' }, deniedExec);
    assert.equal(opened.ok, false);
    assert.match(opened.reason, /根 Lead/);
    const seat = await org.execute({
      action: 'open', seat_id: 'forbidden', post_id: 'plugin-eng', project_id: 'gameX',
    }, deniedExec);
    assert.equal(seat.ok, false);
    assert.match(seat.reason, /根 Lead/);
  }
  assert.deepEqual((await intent.execute({ action: 'list' }, asRoot)).intents, [], '被拒绝的 open 不得落库');
  assert.ok(!(await org.execute({ action: 'list' }, asRoot)).seats.some((s) => s.seatId === 'forbidden'));

  for (const seatId of ['dev', 'unused']) {
    assert.equal((await org.execute({
      action: 'open', seat_id: seatId, post_id: 'plugin-eng', project_id: 'gameX',
    }, asRoot)).ok, true);
  }
  const task = await intent.execute({ action: 'open', title: '根 Lead 工作', criteria: '真实派发' }, asRoot);
  assert.equal(task.ok, true, task.reason);
  for (const deniedExec of [asChild, {}]) {
    const delegated = await intent.execute({ action: 'delegate', id: task.id, seat_id: 'dev' }, deniedExec);
    assert.equal(delegated.ok, false);
    assert.match(delegated.reason, /根 Lead/);
    const archived = await org.execute({ action: 'archive', seat_id: 'unused' }, deniedExec);
    assert.equal(archived.ok, false);
    assert.match(archived.reason, /根 Lead/);
  }
  assert.equal((await intent.execute({ action: 'show', id: task.id }, asRoot)).state, 'open');
  assert.equal(hostCalls, 0, '被拒绝的 delegate 不得叫宿主');
  assert.ok((await org.execute({ action: 'list' }, asRoot)).seats.some((s) => s.seatId === 'unused'),
    '被拒绝的 archive 不得归档席位');

  const delegated = await intent.execute({ action: 'delegate', id: task.id, seat_id: 'dev' }, asRoot);
  assert.equal(delegated.ok, true, delegated.reason);
  assert.equal(hostCalls, 1);
  assert.equal((await org.execute({ action: 'archive', seat_id: 'unused' }, asRoot)).ok, true);
});

test('生产入口：P3 show/team_links/list 共用 Lead、责任席位与项目 owner 读域', async () => {
  const dir = createTempDir('mind-p3-read-');
  writeFileSync(join(dir, 'plugin-eng.md'), cardText({ id: 'plugin-eng' }));
  const h = boot({ db: join(dir, 'idx.db'), postsDir: dir, services: { skills: { get: async () => undefined } } });
  const org = h.tools.get('org');
  const intent = h.tools.get('intent');
  const asRoot = { agent: { session: { id: 'session-p3-read-root', header: {} } } };
  const asChild = (id) => ({ agent: { session: { id, header: { origin: 'subagent' } } } });
  const asDevA = asChild('session-p3-dev-a');
  const asSibling = asChild('session-p3-sibling');
  const asOwnerA = asChild('session-p3-owner-a');
  const asDevB = asChild('session-p3-dev-b');
  const asUnbound = asChild('session-p3-unbound');
  const side = new DatabaseSync(h.dbFile);
  h.services.tools = {
    execute: async (input) => ({
      results: input.calls.map((call) => ({ callId: call.id, result: { isError: false, value: {} } })),
    }),
  };

  const openDelegated = async (title, projectId, seatId) => {
    const opened = await intent.execute({
      action: 'open', title, criteria: '读域与交付可见性', project_id: projectId,
    }, asRoot);
    assert.equal(opened.ok, true, opened.reason);
    const delegated = await intent.execute({ action: 'delegate', id: opened.id, seat_id: seatId }, asRoot);
    assert.equal(delegated.ok, true, delegated.reason);
    const token = side.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(opened.id).submit_token;
    return { id: opened.id, token };
  };
  const bind = async (task, seatId, exec) => {
    const bound = await org.execute({ action: 'bind', seat_id: seatId, id: task.id, token: task.token }, exec);
    assert.equal(bound.ok, true, bound.reason);
  };
  const show = (id, exec) => intent.execute({ action: 'show', id }, exec);
  const links = (id, exec) => intent.execute({ action: 'team_links', id }, exec);
  const listedIds = async (exec, filters) => (await intent.execute({ action: 'list', ...filters }, exec)).intents.map((x) => x.id).sort();

  try {
    await settle();
    for (const [projectId, seats] of Object.entries({
      gameA: ['owner-a', 'dev-a', 'dev-sibling'],
      gameB: ['owner-b', 'dev-b'],
    })) {
      for (const seatId of seats) {
        assert.equal((await org.execute({
          action: 'open', seat_id: seatId, post_id: 'plugin-eng', project_id: projectId,
        }, asRoot)).ok, true);
      }
      assert.equal((await org.execute({
        action: 'project_open', project_id: projectId, goal: `完成 ${projectId}`, owner_seat_id: `owner-${projectId.slice(-1).toLowerCase()}`,
      }, asRoot)).ok, true);
    }

    const own = await openDelegated('dev A 的任务', 'gameA', 'dev-a');
    const sibling = await openDelegated('同项目兄弟任务', 'gameA', 'dev-sibling');
    const ownerTask = await openDelegated('owner 自己的任务', 'gameA', 'owner-a');
    const cross = await openDelegated('跨项目任务', 'gameB', 'dev-b');
    await bind(own, 'dev-a', asDevA);
    await bind(sibling, 'dev-sibling', asSibling);
    await bind(ownerTask, 'owner-a', asOwnerA);
    await bind(cross, 'dev-b', asDevB);

    const projectOpen = await intent.execute({
      action: 'open', title: '本项目未派任务', criteria: 'owner 可读，普通成员不可读', project_id: 'gameA',
    }, asRoot);
    const orphan = await intent.execute({
      action: 'open', title: '无项目未派任务', criteria: '仅 Lead 可读',
    }, asRoot);
    assert.equal(projectOpen.ok, true, projectOpen.reason);
    assert.equal(orphan.ok, true, orphan.reason);
    for (const [task, teamTaskId] of [[own, 'team-own'], [sibling, 'team-sibling'], [cross, 'team-cross'], [orphan, 'team-orphan']]) {
      assert.equal((await intent.execute({
        action: 'team_link', id: task.id, team_root_id: 'root-p3-read', team_task_id: teamTaskId,
      }, asRoot)).ok, true);
    }

    // 责任席位：自己的 show/team_links 正例；同项目兄弟、跨项目与未派任务都不可读。
    assert.equal((await show(own.id, asDevA)).ok, true);
    const ownLinks = await links(own.id, asDevA);
    assert.equal(ownLinks.ok, true, ownLinks.reason);
    assert.deepEqual(ownLinks.links.map((x) => x.teamTaskId), ['team-own']);
    for (const task of [sibling, cross, projectOpen, orphan]) {
      const denied = await show(task.id, asDevA);
      assert.equal(denied.ok, false, `责任席位越读 ${task.id}`);
      assert.match(denied.reason, /授权失败/);
      assert.ok(!('title' in denied), '拒绝时不得泄露任务正文');
      const deniedLinks = await links(task.id, asDevA);
      assert.equal(deniedLinks.ok, false);
      assert.ok(!('links' in deniedLinks), 'team_links 不得成为读域旁路');
    }
    assert.deepEqual(await listedIds(asDevA), [own.id]);
    assert.equal((await show(own.id, asSibling)).ok, false, '兄弟任务不能互读');
    assert.deepEqual(await listedIds(asSibling), [sibling.id]);

    // 当前绑定 owner：读本项目全部任务（含未派），但不读跨项目或无项目未派任务。
    for (const task of [own, sibling, ownerTask, projectOpen]) {
      assert.equal((await show(task.id, asOwnerA)).ok, true, `owner 应读本项目 ${task.id}`);
    }
    assert.equal((await links(own.id, asOwnerA)).ok, true);
    assert.equal((await show(cross.id, asOwnerA)).ok, false);
    assert.equal((await links(cross.id, asOwnerA)).ok, false);
    assert.equal((await show(orphan.id, asOwnerA)).ok, false);
    assert.deepEqual(await listedIds(asOwnerA), [own.id, sibling.id, ownerTask.id, projectOpen.id].sort());
    assert.deepEqual(await listedIds(asDevB), [cross.id]);
    assert.deepEqual(await listedIds(asRoot, { project_id: ' gameB ' }), [cross.id]);
    assert.deepEqual(await listedIds(asRoot, { project_id: 'gameA', state: 'open' }), [projectOpen.id]);
    assert.deepEqual(await listedIds(asOwnerA, { project_id: 'gameB' }), []);
    assert.deepEqual(await listedIds(asDevA, { project_id: 'gameA' }), [own.id]);
    assert.deepEqual(await listedIds(asRoot, { project_id: '  ' }), []);
    assert.deepEqual(await listedIds(asRoot, { project_id: null }), []);
    assert.equal((await show(own.id, asDevB)).ok, false, '跨项目责任席位不能读 gameA');

    // 未绑定/缺会话没有任何任务读域；根 Lead 可读全部，包括无项目未派任务。
    assert.deepEqual(await listedIds(asUnbound), []);
    assert.deepEqual(await listedIds({}), []);
    assert.equal((await show(own.id, asUnbound)).ok, false);
    assert.equal((await links(own.id, {})).ok, false);
    const allIds = [own.id, sibling.id, ownerTask.id, cross.id, projectOpen.id, orphan.id];
    assert.deepEqual(await listedIds(asRoot), allIds.sort());
    assert.equal((await show(orphan.id, asRoot)).ok, true);
    const orphanLinks = await links(orphan.id, asRoot);
    assert.equal(orphanLinks.ok, true, orphanLinks.reason);
    assert.deepEqual(orphanLinks.links.map((x) => x.teamTaskId), ['team-orphan']);
  } finally {
    try { side.close(); } catch { /* 忽略 */ }
    for (const dispose of h.effects) if (typeof dispose === 'function') dispose();
  }
});



/*
 * 三条生产入口测试合并成「一个父测试 + 三个子测试」：**共用一次 `boot()` 与一个文件库**。
 * 动机是测试时长预算（2500ms 天花板，合并前三条各自 boot 共 ~380ms）：一次装配省掉两次冷启动。
 * 约束（别在下次"优化"时丢掉）：每个子测试**各自有名字、各自能单独红**——定位精度不降；
 * 而且**不许靠加大 settle 换稳定性**，那不是减法。
 */
// ── recall 的默认视角：不传 projects 时按本会话（席位 + 所在项目）补 ──
//
// 忽略席位绑定、把缺省 projects 当成空数组，会导致目录层有项目记忆而查询结果为空。
// 同一查询分别验证自动补全、显式覆盖和未绑定会话的可见范围。

test('【生产入口】recall 不传 projects：已绑席位的会话自动补上席位与所属项目', async () => {
  const dir = createTempDir('mind-view-');
  const dbFile = join(dir, 'idx.db');
  const h = boot({ db: dbFile, postsDir: join(dir, 'no-posts') });
  const session = 'session-aaaa-bbbb-cccc-verw';
  const asHost = { agent: { session: { id: session, header: {} } } };
  // ① 本会话绑上 repos/art-p1；② 写一条**只在本项目可见**的记忆
  assert.equal((await h.tools.get('org').execute(
    { action: 'open', seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' }, asHost,
  )).ok, true);
  assert.equal((await h.tools.get('org').execute({ action: 'bind', seat_id: 'art-p1' }, asHost)).ok, true);

  const id = (await h.tools.get('remember').execute(
    single('灰度发布的回滚脚本必须先跑', { scope: 'project:repos' }), asHost,
  )).id;

  // ③ 同一句查询，**不传 projects** —— 必须能搜到
  const auto = await h.tools.get('recall').execute({ query: '回滚脚本' }, asHost);
  assert.deepEqual(auto.items.map((x) => x.id), [id],
    '绑了席位就该按它的项目取视角；搜不到=回到"看得到、查不到"的老毛病');

  // ④ 显式传 projects 的优先级最高：换成别的项目就搜不到（不是"自动 + 显式"的并集）
  const other = await h.tools.get('recall').execute({ query: '回滚脚本', projects: ['gameY'] }, asHost);
  assert.deepEqual(other.items.map((x) => x.id), [], '显式给了 projects 就只用它，不许偷偷并入自动推断');

  // ⑤ 未绑根会话是组织级 Lead，可查全组织；未绑子会话则不继承这个宽度
  const lead = await h.tools.get('recall').execute({ query: '回滚脚本' }, { agent: { session: { id: 'session-root-lead', header: {} } } });
  assert.deepEqual(lead.items.map((x) => x.id), [id], '根会话 Lead 应能查全组织项目');
  const bare = await h.tools.get('recall').execute({ query: '回滚脚本' }, { agent: { session: { id: 'session-no-seat', header: { origin: 'subagent' } } } });
  assert.deepEqual(bare.items.map((x) => x.id), [], '未绑子会话不得继承 Lead 的全组织视角');
});

// ── 钉住（pinned）：从"列上有、入口没有"到"真的钉得住" ──
//
// 只有 `b_items.pinned` 列和 `headlines` 渲染分支还不够，`remember` 也必须接收并写入该参数。
//
// ⚠ 标题层走的是 `headlines(db, …)`（装配期同步函数），这里用 `h.dbFile` 另开一条只读连接
//    去调它：不去改 `boot()` 的形状，也不假装那条路径是工具入口。
//    真正被这条用例守住的是 **remember 的 pinned 是否落库**，渲染只是它的下游。

test('【生产入口】remember 能钉住：用户说"别忘"的条目会出现在「你钉住的」里', async () => {
  const h = boot({ db: join(createTempDir('mind-pin-'), 'idx.db') });
  const hit = await h.tools.get('remember').execute(single('这条是用户要求永远记住的', {
    scope: 'seat:lead', pinned: true,
  }), ROOT_LEAD);
  assert.equal(hit.ok, true);
  const plain = await h.tools.get('remember').execute(single('这条是普通记录', { scope: 'seat:lead' }), ROOT_LEAD);

  const side = new DatabaseSync(h.dbFile);
  try {
    // 低命中切坐标系模式（vocab），那正是「你钉住的」该出现的地方
    const r = headlines(side, { query: '', viewer: { member: 'lead', projects: [] } });
    assert.equal(r.mode, 'vocab', '空查询必然切坐标系模式');
    const ids = r.items.map((x) => x.id);
    assert.ok(ids.includes(hit.id), '钉住的条目必须在「你钉住的」里');
    assert.ok(!ids.includes(plain.id), '没钉住的不许混进来（那会变成按时间注入）');
    assert.ok(r.items.every((x) => x.via === 'pinned'));
  } finally { side.close(); }
});

test('【生产入口】pinned 只认严格 true：字符串 "false" / "true" / 0 / 1 / 省略 都不钉住', async () => {
  const h = boot({ db: join(createTempDir('mind-pin-'), 'idx.db') });
  const cases = [undefined, false, 'false', 'true', 1, 0];
  for (const v of cases) {
    const r = await h.tools.get('remember').execute(single(`钉住取值测试-${String(v)}`, {
      scope: 'seat:lead', ...(v === undefined ? {} : { pinned: v }),
    }), ROOT_LEAD);
    assert.equal(r.ok, true, `写不进去：${String(v)}`);
  }
  const side = new DatabaseSync(h.dbFile);
  try {
    const r = headlines(side, { query: '', viewer: { member: 'lead', projects: [] } });
    assert.deepEqual(r.items, [], '非布尔 true 一律不钉住——"false" 被当真值是最典型的静默错');
  } finally { side.close(); }
});

test('【生产入口】批量写入也认 pinned：一条批量里钉住的那条单独生效', async () => {
  const h = boot({ db: join(createTempDir('mind-pin-'), 'idx.db') });
  const r = await h.tools.get('remember').execute({
    items: [
      { kind: 'fact', title: '批量里的普通条', sourceType: 'verified', evidence: '核对过', ifWrong: '行为会不同', supports: [], scope: 'seat:lead' },
      { kind: 'fact', title: '批量里的钉住条', sourceType: 'verified', evidence: '核对过', ifWrong: '行为会不同', supports: [], scope: 'seat:lead', pinned: true },
    ],
  }, ROOT_LEAD);
  assert.equal(r.summary.added, 2);
  const side = new DatabaseSync(h.dbFile);
  try {
    const hl = headlines(side, { query: '', viewer: { member: 'lead', projects: [] } });
    assert.deepEqual(hl.items.map((x) => x.title), ['批量里的钉住条']);
  } finally { side.close(); }
});
// ── 目录层的"我能取回的存量"必须和 recall 的视角一致 ──
//
// 上一版目录层给的是**全量** scope 计数，而它下一句就是"要正文就 recall"。
// 没绑席位的会话按 `viewerScopes` 只能看见 org + seat:<自己>，别人的项目和岗位根本取不回
// ——"看得见、取不回"比只给本地存量更糟：模型会以为那些记忆随便都能调出来。

test('绑了席位的会话：记忆存量只列"我能取回的"（与本会话的项目一致）', async () => {
  const dir = createTempDir('mind-cat-');
  const dbFile = join(dir, 'idx.db');
  const h = boot({ db: dbFile, postsDir: join(dir, 'no-posts') });
  const session = 'session-cat-1';
  const asHost = { agent: { session: { id: session, header: {} } } };

  await h.tools.get('org').execute({ action: 'open', seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' }, asHost);
  await h.tools.get('org').execute({ action: 'bind', seat_id: 'art-p1' }, asHost);
  const mk = (title, scope) => h.tools.get('remember').execute(single(title, { scope }), asHost);
  await mk('本项目的一条', 'project:repos');
  await mk('别的项目的一条', 'project:gameX');
  await mk('本席位的一条', 'seat:art-p1');

  const block = h.sections.find((s) => s.name === 'mind:catalog').text({ agent: { session: { id: session } } });
  assert.match(block, /记忆存量（当前范围）/, '绑了席位就该给自己的视图');
  assert.match(block, /project:repos\(1\)/);
  assert.match(block, /seat:art-p1\(1\)/);
  assert.doesNotMatch(block, /project:gameX/, '取不回的东西不许摆在"存量"里');
});

test('未绑定时不广播全量目录，根会话仍能主动检索', async () => {
  const h = boot();
  await h.tools.get('remember').execute(single('没绑席位也能看见存量', { scope: 'project:gameX' }), ROOT_LEAD);
  const block = h.sections.find((s) => s.name === 'mind:catalog').text({ agent: { session: { id: 'session-cat-2' } } });
  assert.doesNotMatch(block, /全部 scope|project:gameX/);
  const result = await h.tools.get('recall').execute({ query: '看见存量' }, ROOT_LEAD);
  assert.equal(result.items[0].title, '没绑席位也能看见存量');
  assert.match(block, /org bind/);
});
// ── 派活时把岗位卡的「身份核心 + 规则」带进首条消息 ──
//
// 被派的那一方读不到岗位卡：卡在 Lead 进程里扫进了库，子代理只拿到一条首条消息。
// 不给它身份，它就按"通用助手"的方式干活——而岗位的价值恰恰在"不做什么"。

test('派活首条消息带上身份核心与规则（子代理读不到卡，必须由 Lead 带过去）', async () => {
  const dir = createTempDir('mind-card-');
  const dbFile = join(dir, 'idx.db');
  const postsDir = mkPostsDir([{ id: 'art-lead', skills: [] }]);
  const h = boot({ db: dbFile, postsDir });
  const captured = [];
  h.services.tools = {
    execute: async (input) => {
      const results = input.calls.map((call) => {
        assert.equal(typeof call.arguments, 'string');
        captured.push({ input, call, payload: JSON.parse(call.arguments) });
        return { callId: call.id, result: { isError: false, value: { ok: true } } };
      });
      return { results };
    },
  };
  await settle();   // 等岗位卡扫描（apply 之后异步跑的）

  const asHost = rootCaller('session-card-1');
  await h.tools.get('org').execute({ action: 'open', seat_id: 's1', post_id: 'art-lead', project_id: 'repos' }, ROOT_LEAD);
  const t = await h.tools.get('intent').execute({ action: 'open', title: '写一张图', criteria: '图能打开' }, asHost);
  const d = await h.tools.get('intent').execute({ action: 'delegate', id: t.id, seat_id: 's1' }, asHost);
  assert.equal(d.ok, true, `派活失败：${d.reason ?? ''}`);

  const last = captured.at(-1);
  assert.ok(last, '应捕获一次派发');
  assert.deepEqual(Object.keys(last.input).sort(), ['agent', 'calls', 'signal']);
  assert.equal(last.input.agent, asHost.agent, 'agent 必须来自 execute 第二参');
  assert.deepEqual(Object.keys(last.payload).sort(), ['description', 'prompt']);
  const prompt = String(last.payload.prompt);
  assert.match(prompt, /我是art-lead/, '必须把身份核心带过去');
  assert.match(prompt, /你的作业规则/, '必须把规则带过去');
  assert.match(prompt, /提交前跑测试/, '规则正文要在');
  assert.match(prompt, /artifacts/, '交卷契约要提到 artifacts');
  assert.match(prompt, /判据/, '判据要带过去');
});

test('岗位卡不存在 / 卡被删 → 不带身份，也不冒充（不许塞一段空白或旧卡）', async () => {
  const dir = createTempDir('mind-card-');
  const h = boot({ db: join(dir, 'idx.db'), postsDir: join(dir, 'no-posts') });
  const captured = [];
  h.services.tools = {
    execute: async (input) => {
      const results = input.calls.map((call) => {
        assert.equal(typeof call.arguments, 'string');
        captured.push({ input, call, payload: JSON.parse(call.arguments) });
        return { callId: call.id, result: { isError: false, value: {} } };
      });
      return { results };
    },
  };
  await settle();
  const asHost = rootCaller('session-card-2');
  await h.tools.get('org').execute({ action: 'open', seat_id: 's2', post_id: 'ghost-post', project_id: 'repos' }, ROOT_LEAD);
  const t = await h.tools.get('intent').execute({ action: 'open', title: '无卡任务', criteria: '任意' }, asHost);
  await h.tools.get('intent').execute({ action: 'delegate', id: t.id, seat_id: 's2' }, asHost);
  const last = captured.at(-1);
  assert.ok(last, '应捕获一次派发');
  assert.deepEqual(Object.keys(last.payload).sort(), ['description', 'prompt']);
  const prompt = String(last.payload.prompt ?? '');
  assert.doesNotMatch(prompt, /身份核心/, '没有卡就不许编一段身份');
  assert.match(prompt, /岗位 ghost-post/, '但要说清它是哪个岗位（未知也是信息）');
});

test('卡的投影可逆：中文身份段经 b_evolve 的 REAL 列往返不丢字', async () => {
  const db = openIndex(':memory:');
  // 用一个不存在的岗位当哨兵，确保断言是"真写进去了"而不是"恰好为空"
  const cards = [{
    post_id: 'p1', ok: true, body: { identity: '我是插件工程师。', rules: '1. 提交前跑测试。' },
    file: 'p1.md', skills: ['art-pipeline', 'draw'],
  }];
  savePostBodies(db, cards, 1);
  assert.deepEqual(loadPostBody(db, 'p1'), cards[0].body, '中文必须原样回来');
  assert.deepEqual(loadPostSkills(db, 'p1'), ['art-pipeline', 'draw'], '技能 id 清单也要可投影读取');
  assert.equal(loadPostSkills(db, 'ghost'), null, '没这张卡不冒充有清单');
  savePostBodies(db, [], 2);              // 卡被删 ⇒ 投影跟着消失
  assert.equal(loadPostBody(db, 'p1'), null, '卡没了，投影不许留着');
  assert.equal(loadPostSkills(db, 'p1'), null, '卡没了，技能清单也不许留着');
  db.close();
});
test('【生产入口】org bind / intent submit / intent delegate（共用一次装配）', async (t) => {
  const dir = createTempDir('mind-oi-');
  const dbFile = join(dir, 'idx.db');
  // 假宿主：**没有 agents 桩**了——delegate 现在走官方 `subagent` 工具（`tools.execute`），
  // 不再自己 `agents.create`。各子测试按需给 `h.services.tools` 换桩。
  const h = boot({ db: dbFile, postsDir: join(dir, 'no-posts') });
  const org = h.tools.get('org');
  const intent = h.tools.get('intent');
  const one = (q, ...p) => {
    const side = new DatabaseSync(dbFile);
    try { return side.prepare(q).get(...p); } finally { side.close(); }
  };
  const sql = (q, ...p) => {
    const side = new DatabaseSync(dbFile);
    try { return side.prepare(q).run(...p); } finally { side.close(); }
  };
  const hostSess = 'session-65e5d8cf-1111-2222-3333-444455556666';
  const asHost = rootCaller(hostSess);
  const openSeat = (seat) => org.execute({ action: 'open', seat_id: seat, post_id: 'art-lead', project_id: 'gameX' }, ROOT_LEAD);

  assert.equal((await openSeat('art-p1')).ok, true);
  assert.equal((await openSeat('art-p2')).ok, true);
  assert.equal((await openSeat('dg-p1')).ok, true);

  await t.test('org bind：会话 id 由宿主给、传了也不采信、拿不到不许假装成功', async () => {
    const col = (seat) => one('SELECT session_id, bound_at FROM b_seats WHERE seat_id = ?', seat);

    // ① 宿主给了会话 id → 落库（seat_id 由调用方声明，session_id 由插件从第二参读）
    const ok = await org.execute({ action: 'bind', seat_id: 'art-p1' }, asHost);
    assert.equal(ok.ok, true);
    assert.equal(ok.seat_id, 'art-p1');
    assert.equal(ok.sessionId, hostSess);
    assert.ok(ok.boundAt > 0);
    assert.deepEqual({ ...col('art-p1') }, { session_id: hostSess, bound_at: ok.boundAt });

    // ② 调用方在 args 里塞 sessionId / session_id **不被采信**：落库的仍是宿主那个
    const spoof = await org.execute(
      { action: 'bind', seat_id: 'art-p1', sessionId: 'fake-session', session_id: 'fake-session' }, asHost,
    );
    assert.equal(spoof.ok, true);
    assert.equal(col('art-p1').session_id, hostSess, '会话身份只有一个来源：execute 的第二参');

    // ③ 宿主没给 → ok:false，且库里仍是 NULL（写空值假装成功比失败更糟）
    const noSess = await org.execute({ action: 'bind', seat_id: 'art-p2' }, {});
    assert.equal(noSess.ok, false);
    assert.match(noSess.reason, /宿主未提供调用方会话 id/);
    assert.equal(col('art-p2').session_id, null, '失败时不许写半条');

    // ④ 缺 seat_id / 席位不存在 → 拒（bind 不建席位）
    assert.match((await org.execute({ action: 'bind' }, asHost)).reason, /seat_id/);
    const ghost = await org.execute({ action: 'bind', seat_id: 'no-such-seat' }, asHost);
    assert.equal(ghost.ok, false);
    assert.match(ghost.reason, /不存在/);

    // ⑤ list 带 bound：只给**末 8 位**，不把完整 id 每轮塞进上下文
    const list = await org.execute({ action: 'list' });
    const seat = list.seats.find((s) => s.seatId === 'art-p1');
    assert.deepEqual(seat.bound, { sessionTail: hostSess.slice(-8), at: spoof.boundAt }, 'bound_at 是最新一次绑定的时刻');
    assert.equal(list.seats.find((s) => s.seatId === 'art-p2').bound, null, '没绑定就是 null，不是空串');
    assert.ok(!JSON.stringify(list).includes(hostSess), '列表里不许出现完整会话 id');
  });

  await t.test('子代理凭任务绑定席位并补齐会话关系，随后可跨 root 交卷', async () => {
    const opened = await intent.execute({ action: 'open', title: '责任席位交卷', criteria: '判据' }, asHost);
    // 走真实 delegate 工具路径生成 delegated 状态和 token；宿主 canonical value 只含 kind/name。
    h.services.tools = {
      execute: async (input) => ({
        results: input.calls.map((call) => ({
          callId: call.id,
          result: { isError: false, value: { kind: 'activation', name: 'child-seat-auth' } },
        })),
      }),
    };
    const delegated = await intent.execute(
      { action: 'delegate', id: opened.id, seat_id: 'art-p2' }, asHost,
    );
    assert.equal(delegated.ok, true, delegated.reason);
    assert.equal(delegated.child, null);
    assert.equal(one('SELECT child_session_id, last_error FROM b_intents WHERE id = ?', opened.id).child_session_id, null,
      '宿主 subagent 只回 kind/name，成功派发不猜也不写 child_session_id');
    const token = one('SELECT submit_token AS token FROM b_intents WHERE id = ?', opened.id).token;
    assert.ok(token);

    const child = {
      agent: {
        session: {
          id: 'session-child-after-new-root', header: { origin: 'subagent', parentSession: 'session-another-root' },
        },
      },
    };
    const noGrant = await org.execute({ action: 'bind', seat_id: 'art-p2' }, child);
    assert.equal(noGrant.ok, false, '子代理只报 seat_id 不能冒领席位');
    assert.match(noGrant.reason, /id 与 token/);
    const wrong = await org.execute(
      { action: 'bind', seat_id: 'art-p2', id: opened.id, token: 'wrong-token' }, child,
    );
    assert.equal(wrong.ok, false);
    assert.equal(one('SELECT session_id FROM b_seats WHERE seat_id = ?', 'art-p2').session_id, null,
      '错误凭据不能写半个绑定');

    const bound = await org.execute({ action: 'bind', seat_id: 'art-p2', id: opened.id, token }, child);
    assert.equal(bound.ok, true, bound.reason);
    assert.equal(bound.bindAuth, 'token');
    assert.equal(bound.sessionId, 'session-child-after-new-root');

    // 绑定已把真实 child id 写入任务，主路 session 与责任席位 seat 都指向同一调用方；
    // 按既有优先级返回 session，不改变权限范围。不再带 token 也不依赖原派发 root。
    assert.equal(one('SELECT child_session_id FROM b_intents WHERE id = ?', opened.id).child_session_id,
      'session-child-after-new-root');
    const submitted = await intent.execute(
      { action: 'submit', id: opened.id, result: '新 root 中的责任席位交卷' }, child,
    );
    assert.equal(submitted.ok, true, submitted.reason);
    assert.equal(submitted.auth, 'session');
    assert.equal(one('SELECT submit_auth FROM b_intents WHERE id = ?', opened.id).submit_auth, 'session');

    const reuse = await org.execute({ action: 'bind', seat_id: 'art-p2', id: opened.id, token }, child);
    assert.equal(reuse.ok, false, '离开 delegated 后，绑定凭据也随任务状态失效');
  });

  await t.test('intent submit：状态与授权两道闸、auth 必须落库、token 寿命 = 状态', async () => {
    const a = await intent.execute({ action: 'open', title: '整理 docs', criteria: '过期步骤删掉' }, ROOT_LEAD);

    // ① state=open → 拒，且回当前状态（调用方要知道"现在是什么"，不是只知道"不行"）
    const tooEarly = await intent.execute({ action: 'submit', id: a.id, result: '做完了' }, {});
    assert.equal(tooEarly.ok, false);
    assert.equal(tooEarly.state, 'open');
    assert.match(tooEarly.reason, /open/);

    // ② 交卷必填 result：空卷不是"交了个空卷"，是"没交"
    const child = 'session-aaaa-bbbb-cccc-000000000001';
    sql("UPDATE b_intents SET state='delegated', seat_id='art-p1', child_session_id=?, submit_token='tk-1' WHERE id=?", child, a.id);
    assert.match((await intent.execute({ action: 'submit', id: a.id, result: '   ' }, {})).reason, /result/);

    // ③ 会话不匹配又没 token → 拒，理由点名授权
    const wrong = await intent.execute({ action: 'submit', id: a.id, result: 'x' },
      { agent: { session: { id: 'session-other' } } });
    assert.equal(wrong.ok, false);
    assert.match(wrong.reason, /授权失败/);

    // ④ 会话匹配 → 过，auth:'session'，并写进 submit_auth 列
    const ok = await intent.execute({ action: 'submit', id: a.id, result: 'docs 过期步骤已删 3 处' },
      { agent: { session: { id: child } } });
    assert.equal(ok.ok, true);
    assert.equal(ok.state, 'submitted');
    assert.equal(ok.auth, 'session');
    const row = one('SELECT state, result, submit_auth FROM b_intents WHERE id = ?', a.id);
    assert.equal(row.state, 'submitted');
    assert.equal(row.submit_auth, 'session', 'auth 必须落库——只放返回值就"事后分不清"');

    // ⑤ 备路：token 匹配即可（拿不到 callerSessionId 时），auth 降级必须可见
    const b = await intent.execute({ action: 'open', title: '第二个任务', criteria: '判据写清了' }, ROOT_LEAD);
    sql("UPDATE b_intents SET state='delegated', child_session_id='session-child-2', submit_token='tk-2' WHERE id=?", b.id);
    const byToken = await intent.execute({ action: 'submit', id: b.id, result: '按 token 交卷', token: 'tk-2' }, {});
    assert.equal(byToken.ok, true);
    assert.equal(byToken.auth, 'token', '走了备路就必须说出来（降级可见）');
    assert.equal(one('SELECT submit_auth FROM b_intents WHERE id = ?', b.id).submit_auth, 'token');

    // ⑥ token 的寿命 = 状态：被打回 open 之后，同一个 token 立刻失效（不加清理动作）
    const c = await intent.execute({ action: 'open', title: '第三个任务', criteria: '判据' }, ROOT_LEAD);
    sql("UPDATE b_intents SET state='delegated', child_session_id='session-child-3', submit_token='tk-3' WHERE id=?", c.id);
    sql("UPDATE b_intents SET state='open' WHERE id=?", c.id);        // 打回（重派前的合法状态）
    const stale = await intent.execute({ action: 'submit', id: c.id, result: 'x', token: 'tk-3' }, {});
    assert.equal(stale.ok, false, '离开 delegated 之后 token 自动失效');
    assert.equal(stale.state, 'open');
    assert.equal(one('SELECT submit_token FROM b_intents WHERE id = ?', c.id).submit_token, 'tk-3',
      '不许加"置 NULL"的清理动作——状态已经说过这件事');
  });

  /*
   * **这条钉住的是"将来"，不是"现状"——它必须自报身份。**
   *
   * 它手工把 `child_session_id` 填成 C1/C2，而**生产上这个值恒为 NULL**（宿主 `subagent` 工具
   * 不回传会话 id）⇒ 会话比对那条在生产上根本不命中，今天生效的授权只有 `submit_token`。
   *
   * 所以：绿 ≠ "session 授权在生产上被验证过"。它证明的是——**将来按 parent 认领接线时，
   * 若把精度放宽成"同父即可"（per-parent），这条会红**。兄弟关系靠"两条任务各自不同的
   * `child_session_id`"模拟（桩里没有真实 `parentSession`）。
   */
  await t.test('兄弟子会话交叉交卷必须被拒（钉住"将来接线"的判据，不是"现状可用"）', async () => {
    const t3 = await intent.execute({ action: 'open', title: '兄弟 A 的活', criteria: '判据' }, ROOT_LEAD);
    const t4 = await intent.execute({ action: 'open', title: '兄弟 B 的活', criteria: '判据' }, ROOT_LEAD);
    sql("UPDATE b_intents SET state='delegated', child_session_id='session-child-1', submit_token='tkA' WHERE id=?", t3.id);
    sql("UPDATE b_intents SET state='delegated', child_session_id='session-child-2', submit_token='tkB' WHERE id=?", t4.id);
    const C1 = { agent: { session: { id: 'session-child-1' } } };
    const C2 = { agent: { session: { id: 'session-child-2' } } };

    // ① C1 交自己的 → 过（auth:'session'）
    const a = await intent.execute({ action: 'submit', id: t3.id, result: 'A 交自己的' }, C1);
    assert.equal(a.ok, true, a.reason);
    assert.equal(a.auth, 'session');

    // ② **C1 交 t-4（兄弟的任务）→ 必须拒**（同一个父来的，但不是一个任务）
    const b = await intent.execute({ action: 'submit', id: t4.id, result: 'A 冒充 B 交卷' }, C1);
    assert.equal(b.ok, false, '兄弟子会话不许互相交卷——会话 id 不等就必须拒');
    assert.match(b.reason, /授权失败/);
    assert.equal(one('SELECT state FROM b_intents WHERE id = ?', t4.id).state, 'delegated',
      '被拒之后 t-4 必须还是 delegated（不许被半写）');

    // ③ C2 交自己的 → 过
    const c2 = await intent.execute({ action: 'submit', id: t4.id, result: 'B 交自己的' }, C2);
    assert.equal(c2.ok, true, c2.reason);
    assert.equal(c2.auth, 'session');
  });

  await t.test('intent delegate：只走当前宿主 batch 契约、回执不猜会话 id、失败一律回 open 清痕迹', async () => {
    // 承重结论：走**官方 `subagent` 工具**（`tools.execute`），发当前宿主 ToolBatchInput 形状：
    // `{ calls:[{ id, name:'subagent', arguments:<JSON 字符串> }], agent, signal }`；
    // 不再自己 `agents.create`，也不再有旧平铺分支。`arguments` 里**只许 description + prompt**。
    const hostCalls = [];
    const parent = 'session-parent-1111-2222-333344445555';
    const outerSignal = new AbortController().signal;
    const outerExec = {
      token: Symbol('outer-token'), callId: 'outer-1', rootCallId: 'root-1',
      toolSet: { set: 'legacy-should-not-be-sent' },
      ...rootCaller(parent), signal: outerSignal, name: 'mind',
    };
    // 回执 value 故意夹带各种 id 字段：业务一律不采用，child_session_id 保持 NULL。
    h.services.tools = {
      async execute(input) {
        const results = input.calls.map((call) => ({
          callId: call.id,
          result: {
            isError: false,
            value: {
              kind: 'activation', name: 'host-child',
              sessionId: 'session-host-aaaabbbb',
              childSessionId: 'child-session-ignored', childId: 'child-id-ignored',
              session_id: 'child-session-ignored-2', id: 'id-ignored',
              session: { id: 'session-nested-ignored' },
              child: { id: 'child-nested-ignored', session: { id: 'child-session-nested-ignored' } },
              agent: { id: 'agent-id-ignored', session: { id: 'agent-session-ignored' } },
            },
          },
        }));
        hostCalls.push(input);
        return { results };
      },
    };

    // ① 成功路径：只认 batch 回执；即使 value 带 id 也不写 child_session_id。
    const a = await intent.execute({ action: 'open', title: '整理 docs', criteria: '过期步骤删掉' }, ROOT_LEAD);
    const r = await intent.execute({ action: 'delegate', id: a.id, seat_id: 'dg-p1' }, outerExec);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.state, 'delegated');
    assert.equal(r.woken, true);
    assert.equal(r.child, null, '宿主不回传会话 id，child 必须是 null，不许从 value 猜');

    assert.equal(hostCalls.length, 1, '一次派发只许发一次');
    const batch = hostCalls[0];
    assert.deepEqual(Object.keys(batch).sort(), ['agent', 'calls', 'signal'], '只发送当前 ToolBatchInput 形状');
    assert.ok(Array.isArray(batch.calls), '必须发 { calls:[…] }，旧平铺形状没有 calls');
    assert.equal(batch.calls.length, 1);
    const call = batch.calls[0];
    assert.deepEqual(Object.keys(call).sort(), ['arguments', 'id', 'name']);
    assert.match(String(call.id), /^mind-delegate-/, '自己的调用 id 要能认出来');
    assert.equal(call.name, 'subagent', '必须叫官方 subagent 工具');
    assert.equal(typeof call.arguments, 'string', 'ToolCallBlock.arguments 必须是 JSON 字符串');
    const args = JSON.parse(call.arguments);
    assert.deepEqual(Object.keys(args).sort(), ['description', 'prompt'], 'arguments 只许这两个键');
    assert.ok(!('cwd' in args), 'cwd 由宿主工具自己填——我们给了就是第二次猜');
    assert.equal(batch.agent, outerExec.agent, 'agent 必须是调用方的 live agent（来自 execute 第二参）');
    assert.equal(batch.signal, outerSignal, 'signal 必须透传（宿主内部会 AbortSignal.any 校验）');
    assert.ok(!('toolSet' in batch), 'ToolBatchInput 不再传递 toolSet');
    assert.ok(!('parent' in batch) && !('rootCallId' in batch) && !('callId' in batch),
      '旧平铺字段 parent/rootCallId/callId 一个都不许出现');
    assert.match(args.description, /dg-p1/, 'description 带席位');
    assert.match(args.description, /整理 docs/, 'description 带任务标题');
    assert.match(args.prompt, new RegExp(a.id), 'prompt 带任务 id');
    assert.match(args.prompt, /过期步骤删掉/, 'prompt 带判据');
    assert.match(args.prompt, /intent submit/, 'prompt 带交卷契约');

    const row = one('SELECT state, seat_id, child_session_id, submit_token, submit_auth, last_error, delegated_at FROM b_intents WHERE id = ?', a.id);
    assert.equal(row.state, 'delegated');
    assert.equal(row.seat_id, 'dg-p1');
    assert.equal(row.child_session_id, null, '回执里的 sessionId/childId 等干扰 id 一律不采用');
    assert.ok(row.delegated_at > 0, '成功派发写入 delegated_at');
    assert.ok(row.submit_token, '交卷备路凭据仍然发');
    assert.equal(row.submit_auth, null, 'submit_auth 只在交卷那一刻写');
    assert.equal(row.last_error, '已派发；宿主未回传会话 id（子代理先绑定席位，之后按 seat 或 token 交卷）');

    // 已在 delegated 的任务不能再次派发。
    const again = await intent.execute({ action: 'delegate', id: a.id, seat_id: 'dg-p1' }, outerExec);
    assert.equal(again.ok, false);
    assert.equal(again.state, 'delegated');
    assert.match(again.reason, /delegated/);

    // 不写 child_session_id ⇒ 拿回执里的 id 直接交卷不成立；实际生效的是 token 备路。
    const byFakeId = await intent.execute(
      { action: 'submit', id: a.id, result: '尝试按回执 id 交卷' },
      { agent: { session: { id: 'session-host-aaaabbbb' } } },
    );
    assert.equal(byFakeId.ok, false, '回执里夹带的 sessionId 不得成为交卷授权依据');
    assert.match(byFakeId.reason, /授权失败/);
    const byToken = await intent.execute(
      { action: 'submit', id: a.id, result: '按口令交卷', token: row.submit_token }, {},
    );
    assert.equal(byToken.ok, true, byToken.reason);
    assert.equal(byToken.auth, 'token', '拿不到会话 id 时，备路是实际生效的那条，且必须如实标出');

    // ② 失败回执：一律先写库再派发，失败经 rollback 回 open + last_error，并清空痕迹字段。
    const expectRolledBack = (failedRow, reasonPattern) => {
      assert.equal(failedRow.state, 'open');
      assert.equal(failedRow.child_session_id, null);
      assert.equal(failedRow.submit_token, null);
      assert.equal(failedRow.delegated_at, null);
      assert.match(failedRow.last_error, reasonPattern);
    };
    const openTask = async (title) => {
      const opened = await intent.execute({ action: 'open', title, criteria: '判据写清了' }, ROOT_LEAD);
      assert.equal(opened.ok, true, opened.reason);
      return opened.id;
    };
    const taskRow = (id) => one(
      'SELECT state, child_session_id, submit_token, delegated_at, last_error FROM b_intents WHERE id = ?', id,
    );

    // ②' tools.execute 抛错
    const b = await openTask('抛错任务');
    h.services.tools = { execute: async () => { throw new Error('宿主拒绝'); } };
    const boom = await intent.execute({ action: 'delegate', id: b, seat_id: 'dg-p1' }, outerExec);
    assert.equal(boom.ok, false);
    assert.equal(boom.woken, false);
    assert.equal(boom.state, 'open');
    assert.equal(boom.stage, 'dispatch');
    assert.match(boom.reason, /派发失败：宿主拒绝/);
    expectRolledBack(taskRow(b), /派发失败：宿主拒绝/);

    // ②'' 缺 tools.execute（服务缺失 / execute 不是函数）→ 适配端口失败，同样回滚到 open
    for (const missing of [undefined, {}, { execute: 'not-a-function' }]) {
      const id = await openTask('缺工具任务');
      h.services.tools = missing;
      const noTools = await intent.execute({ action: 'delegate', id, seat_id: 'dg-p1' }, outerExec);
      assert.equal(noTools.ok, false);
      assert.equal(noTools.state, 'open');
      assert.equal(noTools.stage, 'dispatch');
      assert.equal(noTools.reason, '宿主未提供 tools.execute（无法走官方 subagent 工具）');
      expectRolledBack(taskRow(id), /宿主未提供 tools\.execute（无法走官方 subagent 工具）/);
    }

    // ②''' 回执形状不可靠：results 长度≠1 / callId 对不上 / 顶层旧对象 / result undefined
    const malformed = [
      ['results 长度为 0', { results: [] }],
      ['results 长度为 2', (input) => ({
        results: [
          { callId: input.calls[0].id, result: { isError: false, value: { sessionId: 'ignored-a' } } },
          { callId: input.calls[0].id, result: { isError: false, value: { sessionId: 'ignored-b' } } },
        ],
      })],
      ['callId 对不上', () => ({
        results: [{ callId: 'not-mine', result: { isError: false, value: { sessionId: 'ignored-c' } } }],
      })],
      ['旧的顶层回执形状', { isError: false, value: { sessionId: 'ignored-d' } }],
      ['匹配 callId 但 result 为 undefined', (input) => ({
        results: [{ callId: input.calls[0].id, result: undefined }],
      })],
    ];
    for (const [label, raw] of malformed) {
      const id = await openTask(`畸形回执：${label}`);
      h.services.tools = {
        execute: async (input) => (typeof raw === 'function' ? raw(input) : raw),
      };
      const bad = await intent.execute({ action: 'delegate', id, seat_id: 'dg-p1' }, outerExec);
      assert.equal(bad.ok, false, `${label} 不许当成功`);
      assert.equal(bad.state, 'open');
      assert.equal(bad.stage, 'dispatch');
      assert.match(bad.reason, /宿主 subagent 工具未返回可靠成功：回执形状不可靠（results 长度不为 1 或 callId 对不上）/);
      expectRolledBack(taskRow(id), /回执形状不可靠/);
    }

    // ②'''' 匹配 callId 的 isError:true → 取 error.message 原文，回滚清痕迹
    const deniedTask = await openTask('宿主拒绝授权');
    h.services.tools = {
      execute: async (input) => ({
        results: input.calls.map((call) => ({
          callId: call.id,
          result: { isError: true, error: { message: 'permission denied' } },
        })),
      }),
    };
    const denied = await intent.execute({ action: 'delegate', id: deniedTask, seat_id: 'dg-p1' }, outerExec);
    assert.equal(denied.ok, false);
    assert.equal(denied.state, 'open');
    assert.equal(denied.stage, 'dispatch');
    assert.match(denied.reason, /宿主 subagent 工具未返回可靠成功：permission denied/);
    expectRolledBack(taskRow(deniedTask), /宿主 subagent 工具未返回可靠成功：permission denied/);

    // ②''''' 匹配 callId 但 isError 不为 false（例如没有 isError 字段）→ 不当成功，错误摘要可读
    const weirdTask = await openTask('缺 isError 字段');
    h.services.tools = {
      execute: async (input) => ({
        results: input.calls.map((call) => ({
          callId: call.id,
          result: { value: { sessionId: 'ignored-e' } },
        })),
      }),
    };
    const weird = await intent.execute({ action: 'delegate', id: weirdTask, seat_id: 'dg-p1' }, outerExec);
    assert.equal(weird.ok, false);
    assert.equal(weird.state, 'open');
    assert.match(weird.reason, /宿主 subagent 工具未返回可靠成功：/);
    expectRolledBack(taskRow(weirdTask), /宿主 subagent 工具未返回可靠成功：/);

    // ③ 席位不存在 / 已归档 → 拒，且不叫宿主
    //   ⚠ 用**没有未结任务**的席位做归档样本：`archiveSeat` 现在会拦"还有未结任务的席位"，
    //     拿 dg-p1（它名下有 delegated 任务）来归档会被闸挡住。
    let seatCheckCalls = 0;
    h.services.tools = {
      execute: async (input) => {
        seatCheckCalls += 1;
        return {
          results: input.calls.map((call) => ({ callId: call.id, result: { isError: false, value: {} } })),
        };
      },
    };
    assert.match((await intent.execute({ action: 'delegate', id: b, seat_id: 'no-such' }, outerExec)).reason, /不存在/);
    await openSeat('dg-p2');
    assert.equal((await org.execute({ action: 'archive', seat_id: 'dg-p2' }, asHost)).ok, true);
    assert.match((await intent.execute({ action: 'delegate', id: b, seat_id: 'dg-p2' }, outerExec)).reason, /已归档/);
    assert.equal(seatCheckCalls, 0, '席位校验不过不得调用宿主工具');

    // ⑦ 防漂移：首条消息里反引号包住的字段名，每个都必须是 intent 的参数
    const props = new Set(Object.keys(intent.parameters.properties));
    const msg = firstContactMessage({ seatId: 'dg-p1', postId: 'art-lead', id: 't-9', title: 'x', criteria: 'y', token: 'tk' });
    assert.match(msg.content[0].text, /org bind/, '首条消息必须要求先绑定席位');
    assert.match(msg.content[0].text, /开工前必须先绑定席位/);
    assert.match(msg.content[0].text, /可复跑.*实测结果.*未覆盖项/);
    assert.match(msg.content[0].text, /无产物时省略 artifacts/);
    for (const field of ['seat_id', 'id', 'token']) {
      assert.ok(org.parameters.properties[field], `org bind 缺少契约字段 ${field}`);
    }
    const names = [...msg.content[0].text.matchAll(/`([a-z][A-Za-z0-9_]*)`/g)].map((m) => m[1]);
    assert.ok(names.length >= 3, `模板里应至少抽出 3 个字段名，实际：${names.join(',') || '(无)'}`);
    for (const n of names) {
      assert.ok(props.has(n), `模板里的 \`${n}\` 不在 intent schema 里——模型照着写会被拒，而那时没人会回来查模板`);
    }
    const withSkills = firstContactMessage({
      seatId: 'dg-p1', postId: 'art-lead', id: 't-9', title: 'x', criteria: 'y', token: 'tk',
      skills: ['release-checklist', 'draw'],
    });
    const skillMsg = withSkills.content[0].text;
    assert.match(skillMsg, /你的岗位卡引用技能：「release-checklist」、「draw」/, '派单首条消息必须带岗位技能 id 清单');
    assert.match(skillMsg, /按需读取与当前任务相关的技能/, '提示按需加载，不内嵌技能全文');
    assert.match(skillMsg, /读不到就向我报告/, '技能读不到必须回报，不能假装已加载');
    assert.doesNotMatch(firstContactMessage({
      seatId: 'dg-p2', postId: 'no-skill', id: 't-10', title: 'x', criteria: 'y', token: 'tk', skills: [],
    }).content[0].text, /岗位卡引用技能/, '没有技能引用时不写空清单');
    // 校准：把 token 改名成 secret，上面那条必须红
    const broken = msg.content[0].text.replaceAll('`token`', '`secret`');
    const bad = [...new Set([...broken.matchAll(/`([a-z][A-Za-z0-9_]*)`/g)]
      .map((m) => m[1]).filter((n) => !props.has(n)))];
    assert.deepEqual(bad, ['secret'], '改名必须被抓到——同一字段出现两次也只报一个未知字段');
  });
});

test('生产入口：新增或修改岗位卡经 org reindex 后无需重启即可派活', async () => {
  const dir = createTempDir('mind-reindex-');
  const postsDir = mkPostsDir([{ id: 'base-post', skills: [] }]);
  const h = boot({
    db: join(dir, 'idx.db'),
    postsDir,
    services: {
      skills: {
        get: async (name) => (['design-skill', 'design-skill-v2'].includes(name) ? { name } : undefined),
        register: () => () => {},
      },
    },
  });
  const org = h.tools.get('org');
  const intent = h.tools.get('intent');
  const asRoot = { agent: { session: { id: 'session-reindex-root', header: {} } } };
  const asOtherRoot = { agent: { session: { id: 'session-reindex-other-root', header: {} } } };
  const asChild = { agent: { session: { id: 'session-reindex-child', header: { origin: 'subagent' } } } };
  const side = new DatabaseSync(h.dbFile);
  const one = (sql, ...args) => side.prepare(sql).get(...args);
  const snapshot = () => Object.fromEntries([
    ['b_items', 'id'],
    ['b_seats', 'seat_id'],
    ['b_intents', 'id'],
    ['b_attempts', 'intent_id, attempt'],
  ].map(([table, order]) => [
    table,
    side.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all().map((row) => ({ ...row })),
  ]));
  const prompts = [];
  h.services.tools = {
    execute: async (input) => {
      const results = input.calls.map((call) => {
        prompts.push(JSON.parse(call.arguments).prompt);
        return { callId: call.id, result: { isError: false, value: { kind: 'activation', name: 'reindexed-child' } } };
      });
      return { results };
    },
  };

  try {
    await settle();
    await h.tools.get('remember').execute(single('重索引前已有记忆'), asRoot);
    await org.execute({ action: 'open', seat_id: 'base', post_id: 'base-post', project_id: 'gameX' }, asRoot);
    await org.execute({ action: 'open', seat_id: 'designer', post_id: 'gameplay-designer', project_id: 'gameX' }, asRoot);
    const beforeCard = (await org.execute({ action: 'list' }, asRoot)).seats.find((s) => s.seatId === 'designer');
    assert.equal(beforeCard.state, 'blocked', '新卡尚未重索引时，席位必须仍按岗位缺失处理');

    // 先留下一条真实记忆、一个已交卷 intent 和一行 attempt，随后逐字比对重索引前后。
    const existing = await intent.execute({ action: 'open', title: '既有工作', criteria: '保留历史' }, asRoot);
    assert.equal((await intent.execute({ action: 'delegate', id: existing.id, seat_id: 'base' }, asRoot)).ok, true);
    const existingToken = one('SELECT submit_token FROM b_intents WHERE id = ?', existing.id).submit_token;
    const submitted = await intent.execute({
      action: 'submit', id: existing.id, result: '既有成果', token: existingToken,
    }, asChild);
    assert.equal(submitted.ok, true, submitted.reason);
    assert.equal(one('SELECT COUNT(*) AS n FROM b_attempts').n, 1);

    writeFileSync(join(postsDir, 'gameplay-designer.md'), cardText({
      id: 'gameplay-designer',
      skills: ['design-skill'],
      identity: '我是新玩法设计师。',
      rules: '- 新规则：先验证玩法闭环。',
    }), 'utf8');
    const beforeFirst = snapshot();
    const denied = await org.execute({ action: 'reindex' }, asChild);
    assert.equal(denied.ok, false, '子代理不能触发岗位重索引');
    assert.equal(one('SELECT COUNT(*) AS n FROM b_posts').n, 1, '被拒绝的调用不能暗中扫描');
    assert.deepEqual(snapshot(), beforeFirst);

    const indexed = await org.execute({ action: 'reindex' }, asRoot);
    assert.equal(indexed.ok, true, indexed.reason);
    assert.equal(indexed.total, 2);
    assert.equal(indexed.resolved, 1);
    assert.deepEqual(snapshot(), beforeFirst, '重索引不得改记忆、席位、intent 或 attempts');
    assert.equal(one("SELECT status FROM b_posts WHERE post_id = 'gameplay-designer'").status, 'ok');
    assert.deepEqual(loadPostBody(side, 'gameplay-designer'), {
      identity: '我是新玩法设计师。',
      rules: '- 新规则：先验证玩法闭环。',
    });
    const firstRef = one("SELECT name, resolved, checked_at FROM b_skill_refs WHERE seat_id = 'designer'");
    assert.equal(firstRef.name, 'design-skill');
    assert.equal(firstRef.resolved, 1);
    assert.ok(firstRef.checked_at > 0);
    const ready = (await org.execute({ action: 'list' }, asRoot)).seats.find((s) => s.seatId === 'designer');
    assert.equal(ready.state, 'ready', 'b_posts 与 b_skill_refs 更新后必须接上就绪状态');

    const opened = await intent.execute({ action: 'open', title: '玩法设计', criteria: '给出完整设计' }, asRoot);
    const delegated = await intent.execute({ action: 'delegate', id: opened.id, seat_id: 'designer' }, asRoot);
    assert.equal(delegated.ok, true, delegated.reason);
    assert.match(prompts.at(-1), /我是新玩法设计师。/, '同一插件实例必须派出重索引后的新身份');
    assert.match(prompts.at(-1), /新规则：先验证玩法闭环。/, '首条消息也要带新规则');
    assert.match(prompts.at(-1), /你的岗位卡引用技能：「design-skill」/, '重索引后派活首条消息要带岗位引用的技能清单');
    assert.match(prompts.at(-1), /开工前先用宿主的技能加载工具按需读取/, '技能只提示按需加载，不内嵌正文');

    // 修改同一张卡，再从另一个根会话窗口重索引：同一 Lead 不需要重启或另开插件实例。
    writeFileSync(join(postsDir, 'gameplay-designer.md'), cardText({
      id: 'gameplay-designer',
      skills: ['design-skill-v2'],
      identity: '我是修订后的系统设计师。',
      rules: '- 修订规则：先核对数值边界。',
    }), 'utf8');
    const followUp = await intent.execute({ action: 'open', title: '修订设计', criteria: '使用修订身份' }, asOtherRoot);
    const beforeSecond = snapshot();
    const reindexed = await org.execute({ action: 'reindex' }, asOtherRoot);
    assert.equal(reindexed.ok, true, reindexed.reason);
    assert.deepEqual(snapshot(), beforeSecond, '第二次重索引同样不得触碰既有业务表');
    assert.deepEqual(loadPostBody(side, 'gameplay-designer'), {
      identity: '我是修订后的系统设计师。',
      rules: '- 修订规则：先核对数值边界。',
    });
    const secondRefs = side.prepare("SELECT name, resolved, checked_at FROM b_skill_refs WHERE seat_id = 'designer'").all();
    assert.deepEqual(secondRefs.map((r) => r.name), ['design-skill-v2'], '旧技能引用必须被新卡替换');
    assert.equal(secondRefs[0].resolved, 1);
    assert.ok(secondRefs[0].checked_at > 0);
    assert.equal((await org.execute({ action: 'list' }, asOtherRoot)).seats.find((s) => s.seatId === 'designer').state, 'ready');

    assert.equal((await intent.execute({ action: 'delegate', id: followUp.id, seat_id: 'designer' }, asOtherRoot)).ok, true);
    assert.match(prompts.at(-1), /我是修订后的系统设计师。/);
    assert.match(prompts.at(-1), /修订规则：先核对数值边界。/);
    assert.doesNotMatch(prompts.at(-1), /我是新玩法设计师。/);
  } finally {
    side.close();
    for (const dispose of h.effects) if (typeof dispose === 'function') dispose();
  }
});

test('生产入口：Project、控制面阻塞与一对多 Team 引用走通工具层', async t => {
  const postsDir = mkPostsDir([{ id: 'plugin-eng' }]);
  const h = boot({ db: ':memory:', postsDir, services: { skills: { get: async () => undefined } } });
  const org = h.tools.get('org');
  const intent = h.tools.get('intent');
  const asRoot = { agent: { session: { id: 'session-project-lead', header: {} } } };
  const asChild = { agent: { session: { id: 'session-project-child', header: { origin: 'subagent' } } } };

  await org.execute({ action: 'open', seat_id: 'owner', post_id: 'plugin-eng', project_id: 'gameX' }, ROOT_LEAD);
  const openedProject = await org.execute({
    action: 'project_open', project_id: 'gameX', goal: '完成可验收的游戏垂直切片', owner_seat_id: 'owner',
  }, asRoot);
  assert.equal(openedProject.ok, true, openedProject.reason);
  assert.equal(openedProject.state, 'active');

  const opened = await intent.execute({
    action: 'open', title: '角色冲刺工作包', criteria: '实现、资源与验证齐备', project_id: 'gameX',
  }, asRoot);
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.project, 'gameX');

  const blocked = await intent.execute({ action: 'block', id: opened.id, reason: '等待美术方向' }, asRoot);
  assert.equal(blocked.ok, true, blocked.reason);
  assert.equal(blocked.blockedReason, '等待美术方向');
  const unblocked = await intent.execute({ action: 'unblock', id: opened.id }, asRoot);
  assert.equal(unblocked.ok, true, unblocked.reason);
  assert.equal(unblocked.blocked, false);

  for (const taskId of ['task-move', 'task-art']) {
    const linked = await intent.execute({
      action: 'team_link', id: opened.id, team_root_id: 'root-current', team_task_id: taskId,
    }, asRoot);
    assert.equal(linked.ok, true, linked.reason);
    assert.equal(linked.created, true);
  }
  const duplicate = await intent.execute({
    action: 'team_link', id: opened.id, team_root_id: 'root-current', team_task_id: 'task-art',
  }, asRoot);
  assert.equal(duplicate.created, false);
  const links = await intent.execute({ action: 'team_links', id: opened.id }, asRoot);
  assert.deepEqual(links.links.map((x) => x.teamTaskId).sort(), ['task-art', 'task-move']);
  assert.ok(!JSON.stringify(links).includes('revision'), '引用里不许复制 Team CAS/执行状态');

  const childDenied = await intent.execute({
    action: 'team_link', id: opened.id, team_root_id: 'root-x', team_task_id: 'task-x',
  }, asChild);
  assert.equal(childDenied.ok, false);
  const projectDenied = await org.execute({ action: 'project_close', project_id: 'gameX', verdict: 'done' }, asChild);
  assert.equal(projectDenied.ok, false);

  const premature = await org.execute({ action: 'project_close', project_id: 'gameX', verdict: 'done' }, asRoot);
  assert.equal(premature.ok, false, '有未结任务时不能关项目');
  assert.match(premature.reason, /未结任务/);
  const cancelled = await intent.execute({ action: 'close', id: opened.id, verdict: 'cancelled' }, asRoot);
  assert.equal(cancelled.ok, true, cancelled.reason);
  const closed = await org.execute({ action: 'project_close', project_id: 'gameX', verdict: 'done' }, asRoot);
  assert.equal(closed.ok, true, closed.reason);
  assert.equal(closed.state, 'done');
});

test('生产入口：owner 审成员提交，Lead 审 owner 综合交卷并分别留审计', async () => {
  const dir = createTempDir('mind-owner-review-');
  const dbFile = join(dir, 'idx.db');
  writeFileSync(join(dir, 'plugin-eng.md'), cardText({ id: 'plugin-eng' }));
  const h = boot({ db: dbFile, postsDir: dir, services: { skills: { get: async () => undefined } } });
  const org = h.tools.get('org');
  const intent = h.tools.get('intent');
  const asRoot = { agent: { session: { id: 'session-review-lead', header: {} } } };
  const asOwner = { agent: { session: { id: 'session-owner-window', header: { origin: 'subagent' } } } };
  const side = new DatabaseSync(dbFile);
  h.services.tools = {
    execute: async (input) => ({
      results: input.calls.map((call) => ({
        callId: call.id,
        result: { isError: false, value: { kind: 'activation', name: 'review-child' } },
      })),
    }),
  };
  try {
    await org.execute({ action: 'open', seat_id: 'owner', post_id: 'plugin-eng', project_id: 'gameX' }, ROOT_LEAD);
    await org.execute({ action: 'open', seat_id: 'dev', post_id: 'plugin-eng', project_id: 'gameX' }, ROOT_LEAD);
    assert.equal((await org.execute({
      action: 'project_open', project_id: 'gameX', goal: '完成垂直切片', owner_seat_id: 'owner',
    }, asRoot)).ok, true);
    // owner 的持久席位绑定由夹具准备；验收动作仍走真实 intent 工具入口。
    side.prepare("UPDATE b_seats SET session_id='session-owner-window' WHERE seat_id='owner'").run();

    const openMember = await intent.execute({
      action: 'open', title: '成员工作', criteria: '通过验收', project_id: 'gameX',
    }, asRoot);
    assert.equal((await intent.execute({ action: 'delegate', id: openMember.id, seat_id: 'dev' }, asRoot)).ok, true);
    const memberToken = side.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(openMember.id).submit_token;
    assert.equal((await intent.execute({
      action: 'submit', id: openMember.id, result: '成员已交卷', token: memberToken,
    }, {})).ok, true);
    const ownerDone = await intent.execute({
      action: 'close', id: openMember.id, verdict: 'done', note: 'owner 验收成员成果',
    }, asOwner);
    assert.equal(ownerDone.ok, true, ownerDone.reason);
    let shown = (await intent.execute({ action: 'show', id: openMember.id }, asRoot));
    assert.equal(shown.attempts[0].decidedByRole, 'owner');
    assert.equal(shown.attempts[0].decidedBySeatId, 'owner');
    assert.equal(shown.attempts[0].decidedBySessionTail, 'session-owner-window'.slice(-8));

    const openIntegrated = await intent.execute({
      action: 'open', title: 'owner 综合工作', criteria: 'Lead 最终验收', project_id: 'gameX',
    }, asRoot);
    assert.equal((await intent.execute({ action: 'delegate', id: openIntegrated.id, seat_id: 'dev' }, asRoot)).ok, true);
    const integratedSubmit = await intent.execute({
      action: 'submit', id: openIntegrated.id, result: 'owner 汇总后的综合成果',
    }, asOwner);
    assert.equal(integratedSubmit.ok, true, integratedSubmit.reason);
    assert.equal(integratedSubmit.auth, 'owner');
    const selfReview = await intent.execute({ action: 'close', id: openIntegrated.id, verdict: 'done' }, asOwner);
    assert.equal(selfReview.ok, false, 'owner 不能验收自己的综合交卷');
    const leadDone = await intent.execute({
      action: 'close', id: openIntegrated.id, verdict: 'done', note: 'Lead 最终验收',
    }, asRoot);
    assert.equal(leadDone.ok, true, leadDone.reason);
    shown = (await intent.execute({ action: 'show', id: openIntegrated.id }, asRoot));
    assert.equal(shown.attempts[0].decidedByRole, 'lead');
    assert.equal(shown.attempts[0].decidedBySeatId, null);
  } finally {
    try { side.close(); } catch { /* 忽略 */ }
  }
});

test('生产入口：delegate 拦 blocked 席位，但不误伤 unverified 席位', async () => {
  const postsDir = mkPostsDir([{ id: 'known-post', skills: [] }]);
  const h = boot({ db: ':memory:', postsDir });
  await settle();
  const asRoot = { agent: { session: { id: 'session-gate-root', header: {} } } };
  let hostCalls = 0;
  h.services.tools = {
    execute: async (input) => {
      const results = input.calls.map((call) => {
        hostCalls += 1;
        return { callId: call.id, result: { isError: false, value: { kind: 'activation', name: 'gate-child' } } };
      });
      return { results };
    },
  };
  await h.tools.get('org').execute({
    action: 'open', seat_id: 'broken-seat', post_id: 'missing-post', project_id: 'gameX',
  }, asRoot);
  const blockedTask = await h.tools.get('intent').execute({
    action: 'open', title: '坏席位的活', criteria: '判据',
  }, asRoot);
  const blocked = await h.tools.get('intent').execute({
    action: 'delegate', id: blockedTask.id, seat_id: 'broken-seat',
  }, asRoot);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.state, 'open');
  assert.match(blocked.reason, /missing-post|不可用/);
  assert.equal(hostCalls, 0, 'blocked 必须在创建子代理之前拦截');

  // 同一个已扫卡目录里，岗位存在但宿主无 skills 服务 → unverified，不应冒充 blocked。
  await h.tools.get('org').execute({
    action: 'open', seat_id: 'unverified-seat', post_id: 'known-post', project_id: 'gameX',
  }, asRoot);
  const allowedTask = await h.tools.get('intent').execute({
    action: 'open', title: '未校验席位的活', criteria: '判据',
  }, asRoot);
  const allowed = await h.tools.get('intent').execute({
    action: 'delegate', id: allowedTask.id, seat_id: 'unverified-seat',
  }, asRoot);
  assert.equal(allowed.ok, true, allowed.reason);
  assert.equal(hostCalls, 1);
});

/*
 * 判据 3 与判据 5 合并：两者都是「postsDir 存在、只是卡的状态不同」，可以共用一个库（两条席位）
 * 与一次装配——省掉一次文件库冷启动（~150ms，见测试时长预算那条规矩）。
 * **断言原样保留**，各自在子测试里能单独红：一条管"没有卡"，一条管"卡坏了"。
 */
test('【生产入口·判据3/5】岗位身份层：没有卡 → 不存在；卡坏了 → 解析失败（都不是"未校验"）', async (t) => {
  const { openIndex } = await import('../src/db.js');

  const dir = createTempDir('mind-p35-');
  const dbFile = join(dir, 'idx.db');
  const postsDir = mkPostsDir([{ id: 'post-other', skills: [] }]);   // 有卡，但不是这两个岗位
  const prevDb = process.env.MIND_INDEX_DB;
  const prevPosts = process.env.MIND_POSTS_DIR;
  try {
    writeFileSync(join(postsDir, 'post-broken.md'), '这不是一张卡\n', 'utf8');   // 坏卡：名字是卡，内容不是

    const d = openIndex(dbFile);
    const now = Date.now();
    const ins = d.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`);
    ins.run('art', 'post-ghost', 'gameX', '[]', now, now);        // 库里根本没有这张卡
    ins.run('art2', 'post-broken', 'gameX', '[]', now, now);      // 卡在，但解析失败
    d.close();

    const h = boot({ db: dbFile, postsDir, services: { skills: { get: async () => undefined } } });
    await settle();
    const text = h.sections.find((s) => s.name === 'mind:catalog').text(rootCaller('lead', 'gameX'));

    await t.test('判据3：库里没有这张卡 → ⚠️ 岗位 `x` 不存在（规则①第一次真生效）', () => {
      assert.match(text, /⚠️ 不可用：岗位 `post-ghost` 不存在/, '没有卡 = 岗位不存在，不能再"未校验"');
      assert.ok(!text.includes('✅'), '不能假装就绪');
    });

    await t.test('判据5：卡文件解析失败 → 该岗位不可用且理由可见（不跳过、不当成没这个岗位）', () => {
      assert.match(text, /⚠️ 不可用：岗位卡解析失败：.*front matter/, '坏卡的理由要可见');
      assert.ok(!/岗位 `post-broken` 不存在/.test(text), '坏卡不许退化成"不存在"');
    });
  } finally {
    process.env.MIND_INDEX_DB = prevDb;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
  }
});

test('钉住「将来」：目录与续接按任务读域取摘要，其他席位不能挤占名额', async (t) => {
  const file = join(createTempDir('mind-task-scope-'), 'index.db');
  const h = boot({ db: file });
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(`
    INSERT INTO b_seats(seat_id, post_id, project_id, session_id, state, created_at, updated_at) VALUES
      ('owner', 'eng', 'demo', 'manager', 'active', 1, 1),
      ('first', 'eng', 'demo', 'worker', 'active', 1, 1),
      ('second', 'eng', 'demo', 'worker', 'active', 1, 1),
      ('old', 'eng', 'demo', 'worker', 'archived', 1, 1);
    INSERT INTO b_projects(project_id, goal, owner_seat_id, state, created_at)
      VALUES ('demo', '测试范围', 'owner', 'active', 1);
    INSERT INTO b_intents(id, title, criteria, state, seat_id, project_id, created_at) VALUES
      ('t-1', '本人负责', '原始判据', 'delegated', 'second', 'demo', 1),
      ('t-2', '归档席位负责', '旧判据', 'delegated', 'old', 'demo', 2),
      ('t-3', '负责人自办', '内部判据', 'delegated', 'owner', 'demo', 3),
      ('t-4', '待指派', '新判据', 'open', NULL, 'demo', 4);
  `);
  const child = (id, cwd = 'C:/demo') => ({ agent: { session: { id, header: { origin: 'subagent', cwd } } } });
  const worker = child('worker');
  const catalog = h.sections.find((s) => s.name === 'mind:catalog').text;
  const resume = async (ctx) => (await h.tools.get('recall').execute({ mode: 'continue', limit: 1 }, ctx)).tasks;
  const show = (id) => h.tools.get('intent').execute({ action: 'show', id }, worker);

  await t.test('目录仅列可读标题，每个任务只出现一次', () => {
    const mine = catalog(worker);
    assert.deepEqual(mine.match(/\[t-\d+\]/g), ['[t-1]']);
    assert.doesNotMatch(mine, /归档席位负责|负责人自办|待指派|原始判据/);
    const owner = catalog(child('manager'));
    assert.equal(owner.match(/\[t-3\]/g)?.length, 1);
    assert.match(owner, /待指派/);
    assert.match(owner, /本人负责/);
  });
  await t.test('先鉴权再截断，原始判据须按 id 单独获取', async () => {
    const tasks = await resume(worker);
    assert.deepEqual(tasks.map((item) => item.id), ['t-1']);
    assert.ok(!('criteria' in tasks[0]));
    assert.equal((await show('t-1')).criteria, '原始判据');
    assert.equal((await show('t-3')).ok, false);
    assert.equal((await resume(child('manager')))[0].id, 't-4');
    assert.deepEqual(await resume(child('unknown')), []);
    assert.deepEqual(await resume(child(' worker ')), [], '会话 id 不能去掉字符后匹配另一个绑定');
    const root = { agent: { session: { id: 'worker', header: { cwd: 'C:/demo' } } } };
    assert.equal((await resume(root))[0].id, 't-4', '已绑席位的根 Lead 仍可读全项目');
  });
  await t.test('可续接第二个绑定项目，显式 projects 仍然收窄范围', async () => {
    db.exec(`
      INSERT INTO b_seats(seat_id, post_id, project_id, session_id, created_at, updated_at)
        VALUES ('extra', 'eng', 'second-project', 'worker', 1, 1);
      INSERT INTO b_intents(id, title, criteria, state, seat_id, project_id, created_at)
        VALUES ('t-5', '另一项目', '另一判据', 'delegated', 'extra', 'second-project', 5);
    `);
    const other = (projects) => h.tools.get('recall').execute({
      mode: 'continue', projectId: 'second-project', projects,
    }, worker);
    assert.deepEqual((await other()).tasks?.map((task) => task.id), ['t-5']);
    assert.equal((await other(['demo'])).ok, false);
    const search = await h.tools.get('recall').execute({ query: '任务', projects: ['second-project'] }, worker);
    assert.equal(search.ok, false, '续接的项目范围不改变普通检索视角');
    const second = child('worker', 'C:/second-project');
    assert.match(catalog(second), /我的席位\n[^\n]*extra/);
    assert.deepEqual((await resume(second)).map((task) => task.id), ['t-5']);
    const pin = await h.tools.get('remember').execute(single('仅限首项目的约定', { scope: 'project:demo', pinned: true }), worker);
    assert.ok(pin.ok);
    assert.match(catalog(worker), /仅限首项目的约定/);
    assert.doesNotMatch(catalog(second), /仅限首项目的约定/);
    assert.deepEqual((await h.tools.get('recall').execute({ ids: [pin.id] }, second)).denied, [pin.id]);
    const shared = child('worker', 'C:/shared');
    assert.equal((await h.tools.get('recall').execute({ query: '项目', projects: ['shared'] }, shared)).ok, false);
    assert.equal((await h.tools.get('recall').execute({ mode: 'continue', projectId: 'shared' }, shared)).ok, false);
    db.exec("UPDATE b_seats SET session_id = NULL WHERE seat_id = 'extra'");
    assert.equal((await other()).ok, false);
  });
});

/*
 * 目录层按会话过滤：**绑定了才叫「我的」**。
 * 真机实测 `systemPrompt.section({text})` 的 thunk 收 `context`，`context.agent.session.id` 就是当前会话，
 * 所以这一层能说"我的"——但**只能在自己的席位/任务上**说，不能把别人的算成我的。
 */
test('【生产入口】目录层按会话过滤：绑定了才叫「我的」，未绑定就列组织席位', async (t) => {
  const dir = createTempDir('mind-owner-');
  const dbFile = join(dir, 'idx.db');
  const h = boot({ db: dbFile, postsDir: join(dir, 'no-posts') });
  const org = h.tools.get('org');
  const intent = h.tools.get('intent');
  const cat = (context) => h.sections.find((s) => s.name === 'mind:catalog').text(context);
  const sql = (q, ...p) => {
    const side = new DatabaseSync(dbFile);
    try { return side.prepare(q).run(...p); } finally { side.close(); }
  };
  const oneRow = (q, ...p) => {
    const side = new DatabaseSync(dbFile);
    try { return side.prepare(q).get(...p); } finally { side.close(); }
  };
  const mySess = 'session-mine-aaaa1111';

  await org.execute({ action: 'open', seat_id: 'me-1', post_id: 'art-lead', project_id: 'gameX' }, ROOT_LEAD);
  await org.execute({ action: 'open', seat_id: 'other-1', post_id: 'art-lead', project_id: 'gameX' }, ROOT_LEAD);
  assert.equal((await org.execute({ action: 'bind', seat_id: 'me-1' }, { agent: { session: { id: mySess } } })).ok, false);
  assert.equal((await org.execute({ action: 'bind', seat_id: 'me-1' }, rootCaller(mySess))).ok, true);

  await t.test('已绑定：只出现本席位那一行 + 我的任务只给本席位', async () => {
    const t1 = await intent.execute({ action: 'open', title: '整理过期部署步骤', criteria: '过期步骤删掉' }, ROOT_LEAD);
    const t2 = await intent.execute({ action: 'open', title: '复核 SPEC 变更', criteria: '逐条核对' }, ROOT_LEAD);
    const tOther = await intent.execute({ action: 'open', title: '别人的任务', criteria: '判据' }, ROOT_LEAD);
    sql("UPDATE b_intents SET seat_id='me-1', state='delegated' WHERE id=?", t1.id);
    sql("UPDATE b_intents SET seat_id='me-1' WHERE id=?", t2.id);
    sql("UPDATE b_intents SET seat_id='other-1' WHERE id=?", tOther.id);

    const text = cat({ agent: { session: { id: mySess } } });
    assert.match(text, /## 我的席位/, '绑定了才叫"我的"');
    assert.ok(!/## 组织席位/.test(text), '绑定时不该再把全部席位摊出来');
    assert.match(text, /gameX\/me-1/, '本席位要出现');
    assert.ok(!text.includes('gameX/other-1'), '别人的席位不许出现在"我的"里');
    assert.match(text, /（另有 1 个席位未展开）/, '要交代还有几个没展开');
    assert.match(text, /## 我的任务/);
    assert.match(text, new RegExp(`\\[${t1.id}\\] 整理过期部署步骤 · delegated`));
    assert.match(text, new RegExp(`\\[${t2.id}\\] 复核 SPEC 变更 · open`));
    assert.ok(!text.includes('别人的任务'), '别人的任务不许进"我的任务"');
  });

  await t.test('任务超过 3 条 → 只列 3 条 + 「还有 N 条」', async () => {
    const t3 = await intent.execute({ action: 'open', title: '第三条任务', criteria: '判据' }, ROOT_LEAD);
    const t4 = await intent.execute({ action: 'open', title: '第四条任务', criteria: '判据' }, ROOT_LEAD);
    sql("UPDATE b_intents SET seat_id='me-1' WHERE id=?", t3.id);
    sql("UPDATE b_intents SET seat_id='me-1' WHERE id=?", t4.id);

    const text = cat({ agent: { session: { id: mySess } } });
    const taskLines = text.split('\n').filter((l) => /^\[t-\d+\]/.test(l));
    assert.equal(taskLines.length, 3, '最多列 3 条——目录层不是任务列表');
    assert.match(text, /还有 1 条/, '4 条时要说清还有 1 条没列');
    assert.ok(!text.includes('productRef'), '任务段不给 result 正文');
  });

  await t.test('未绑定：提供主动查询入口，不自动列出岗位和任务', () => {
    const text = cat({ agent: { session: { id: 'session-nobody-9999' } } });
    assert.match(text, /## 我的席位/);
    assert.match(text, /本会话未绑定席位.*org list.*org bind/);
    assert.doesNotMatch(text, /组织席位|gameX\/me-1|gameX\/other-1/);
    assert.ok(!text.includes('## 我的任务'), '没绑定就没有"我的"任务可言');
  });

  await t.test('取不到会话 id（thunk 无参 / context 残缺）→ 走未绑定分支，不抛', () => {
    assert.doesNotThrow(() => cat(undefined));
    assert.match(cat(undefined), /本会话未绑定席位/);
    assert.doesNotThrow(() => cat({ agent: {} }));
    assert.doesNotThrow(() => cat({ agent: { session: {} } }));
  });
});

/*
 * 多席位绑定：**第二个席位的任务也必须出现在目录层**。
 * 这条不是"合并优化"——只查第一个席位会让 B 的任务永久不可见（停在 delegated、没人交卷、毫无信号）。
 * 判据来自设计师 #392；`LIMIT 1` 这种写法在这个仓库已经出过一次事。
 */
test('【生产入口】多席位绑定：第二个席位的任务不许静默丢失', async (t) => {
  const dir = createTempDir('mind-multiseat-');
  const dbFile = join(dir, 'idx.db');
  const h = boot({ db: dbFile, postsDir: join(dir, 'no-posts') });
  const org = h.tools.get('org');
  const intent = h.tools.get('intent');
  const cat = (sessionId) => h.sections.find((s) => s.name === 'mind:catalog').text({ agent: { session: { id: sessionId } } });
  const pending = async () => (await h.tools.get('status').execute({}, ROOT_LEAD)).pending;
  // 旁路连接**只开一次**：这个测试有十几次读改，每次开关 SQLite 在 Windows 上要 ~5ms，
  // 累计能吃掉 100ms+（测试时长预算那条规矩）。用一条连接、结束时统一关。
  let side = null;
  const conn = () => (side ??= new DatabaseSync(dbFile));
  const sql = (q, ...p) => conn().prepare(q).run(...p);
  const one = (q, ...p) => conn().prepare(q).get(...p);
  const sess = 'session-multi-7777';
  // 当前根会话是 Lead；没有宿主会话身份的空 exec 不再能验收任务。
  const asLead = { agent: { session: { id: 'session-lead-0000', header: {} } } };

  try {
    await org.execute({ action: 'open', seat_id: 'sa', post_id: 'art-lead', project_id: 'gameX' }, ROOT_LEAD);
    await org.execute({ action: 'open', seat_id: 'sb', post_id: 'art-lead', project_id: 'gameX' }, ROOT_LEAD);
    assert.equal((await org.execute({ action: 'bind', seat_id: 'sa' }, rootCaller(sess))).ok, true);

    await t.test('单席位：任务行不带席位前缀（不多花 token）', async () => {
      const a = await intent.execute({ action: 'open', title: 'A 席位的任务', criteria: '判据' }, ROOT_LEAD);
      sql("UPDATE b_intents SET seat_id='sa' WHERE id=?", a.id);
      const text = cat(sess);
      assert.match(text, new RegExp(`\\[${a.id}\\] A 席位的任务 · open`), '单席位时不带 project/seat 前缀');
    });

    await t.test('绑了第二个席位：它的任务必须出现，且带 project/seat 前缀', async () => {
    assert.equal((await org.execute({ action: 'bind', seat_id: 'sb' }, rootCaller(sess))).ok, true);
      const b = await intent.execute({ action: 'open', title: 'B 席位的任务', criteria: '判据' }, ROOT_LEAD);
      sql("UPDATE b_intents SET seat_id='sb', state='delegated' WHERE id=?", b.id);

      const text = cat(sess);
      // **核心断言**：不查 B 的话，这条任务永远不会出现在任何地方。
      assert.match(text, new RegExp(`\\[${b.id}\\] gameX/sb · B 席位的任务 · delegated`),
        '绑了 B 就必须能看到 B 的任务——「另有 N 个未展开」只折叠席位，不折叠任务');
      const lines = text.split('\n').filter((l) => /^\[t-\d+\]/.test(l));
      assert.ok(lines.length >= 1);
      for (const l of lines) assert.match(l, /^\[t-\d+\] \S+\/\S+ · /, '多席位时每行都带 project/seat 前缀');
    });

    await t.test('未绑定会话仍然没有「我的任务」', () => {
      assert.ok(!cat('session-other-0000').includes('## 我的任务'));
    });

    await t.test('已交卷（submitted）仍算"我的"任务——状态照原样打，不另造词', async () => {
      sql("UPDATE b_intents SET state='submitted' WHERE seat_id='sb'");
      const text = cat(sess);
      const myTasks = (text.split('## 我的任务')[1] ?? '').split('\n## ')[0];
      assert.match(myTasks, /· submitted/, '状态照原样打');
      assert.ok(!myTasks.includes('待验收'), '"我的任务"里不许另造中文状态词——状态词表只有 b_intents.state 一处');
    });

    await t.test('席位还有未结任务 → 归档被拒（理由带条数与席位 id）', async () => {
      const denied = await org.execute({ action: 'archive', seat_id: 'sb' }, ROOT_LEAD);
      assert.equal(denied.ok, false, '有活的时候不许归档——那会让它的任务永久不可见');
      assert.match(denied.reason, /sb/, '理由要点名席位');
      assert.match(denied.reason, /1 条未结任务/, '理由要带**条数**：人当场能决定转派还是 abandoned');
      // 席位还在（没被改状态），任务也还在目录层
      assert.match(cat(sess), /gameX\/sb · B 席位的任务 · submitted/, '被拒之后一切不变');

      // 标 abandoned 之后 → 归档成功
      sql("UPDATE b_intents SET state='abandoned' WHERE seat_id='sb'");
      assert.equal((await org.execute({ action: 'archive', seat_id: 'sb' }, ROOT_LEAD)).ok, true, '清了活就能归档');
    });

    await t.test('没有任务的席位 → 归档成功（不误拦）', async () => {
      await org.execute({ action: 'open', seat_id: 'sc', post_id: 'art-lead', project_id: 'gameX' }, ROOT_LEAD);
      assert.equal((await org.execute({ action: 'archive', seat_id: 'sc' }, ROOT_LEAD)).ok, true);
    });

    await t.test('已交卷待验收（submitted）也算未结 → 归档同样被拒', async () => {
      await org.execute({ action: 'open', seat_id: 'sd', post_id: 'art-lead', project_id: 'gameX' }, ROOT_LEAD);
      const t1 = await intent.execute({ action: 'open', title: '待验收的活', criteria: '判据' }, ROOT_LEAD);
      sql("UPDATE b_intents SET seat_id='sd', state='submitted', result='做完了' WHERE id=?", t1.id);
      const denied = await org.execute({ action: 'archive', seat_id: 'sd' }, ROOT_LEAD);
      assert.equal(denied.ok, false, 'submitted 也是未结——归档会把"有人交了卷"一起埋掉');
      assert.match(denied.reason, /1 条未结任务/);

      sql("UPDATE b_intents SET state='done' WHERE id=?", t1.id);
      assert.equal((await org.execute({ action: 'archive', seat_id: 'sd' }, ROOT_LEAD)).ok, true, '验收完就能归档');
    });

    await t.test('## 待处理：根会话主动查看待验收（全组织口径，最多列 2 个 id）', async () => {
      // 先把别的 submitted 收干净：这条只验"3 条时怎么显示"，不验别的用例留下的余数
      sql("UPDATE b_intents SET state='done' WHERE state='submitted'");
      const ids = [];
      for (const title of ['待验收 A', '待验收 B', '待验收 C']) {
        const r = await intent.execute({ action: 'open', title, criteria: '判据' }, ROOT_LEAD);
        sql("UPDATE b_intents SET state='submitted' WHERE id=?", r.id);
        ids.push(r.id);
      }
      // 用一个**没绑席位**的会话看：验收是 Lead 的事，Lead 会话通常不绑席位
      assert.doesNotMatch(cat('session-lead-0000'), /已交卷待验收/);
      const text = await pending();
      assert.match(text, /## 待处理/, '有东西待处理就要出现这一段');
      assert.match(text, /⏳ 3 条已交卷待验收（/);
      assert.match(text, new RegExp(`（${ids[0]}、${ids[1]} 等 3 条）`), '最多列 2 个 id + 总数');
      assert.ok(!text.includes(ids[2]), '第 3 个 id 不许出现（不列清单）');
      assert.ok(!text.includes('⚠️'), '没有 orphan 时不许出现 ⚠️ 那行');

      sql("UPDATE b_intents SET state='done' WHERE state='submitted'");
      assert.ok(!(await pending()).includes('⏳'), '没有待验收的就不出现这一行（连 ⏳ 都不出现）');
    });

    await t.test('主判据：可见 → intent close → 那行消失 → 席位可归档（三件串起来）', async () => {
      await org.execute({ action: 'open', seat_id: 'se', post_id: 'art-lead', project_id: 'gameX' }, ROOT_LEAD);
      const r = await intent.execute({ action: 'open', title: '要被验收的活', criteria: '判据' }, ROOT_LEAD);
      sql("UPDATE b_intents SET seat_id='se', state='delegated', submit_token='tk-review' WHERE id=?", r.id);
      const submitted = await intent.execute({
        action: 'submit', id: r.id, result: '产物已交付', token: 'tk-review',
      }, {});
      assert.equal(submitted.ok, true, submitted.reason);

      // ① 可见
      assert.match(await pending(), new RegExp(`⏳ 1 条已交卷待验收（${r.id}）`), '主动检查应列出待验收任务');
      // ② 归档闸此刻拦着
      assert.equal((await org.execute({ action: 'archive', seat_id: 'se' }, ROOT_LEAD)).ok, false, '有 submitted 就不许归档');
      // ③ 验收：submitted 唯一出口
      const closed = await intent.execute({ action: 'close', id: r.id, verdict: 'done' }, asLead);
      assert.equal(closed.ok, true, closed.reason);
      assert.equal(closed.state, 'done');
      const rowC = one('SELECT state, closed_at FROM b_intents WHERE id = ?', r.id);
      assert.equal(rowC.state, 'done');
      assert.ok(Number(rowC.closed_at) > 0, 'closed_at 要落时刻');
      // ④ 那行消失
      assert.ok(!(await pending()).includes('⏳'), '验收之后「待处理」那一行必须消失（灯要能关）');
      // ⑤ 席位放行
      assert.equal((await org.execute({ action: 'archive', seat_id: 'se' }, ROOT_LEAD)).ok, true, '验收完就能归档');
    });

    await t.test('close 的出口按状态给：done/rejected 只从 submitted，cancelled 与取消语义一致', async () => {
      const mk = async (st) => {
        const r = await intent.execute({ action: 'open', title: `状态 ${st}`, criteria: '判据' }, ROOT_LEAD);
        sql('UPDATE b_intents SET state=? WHERE id=?', st, r.id);
        return r.id;
      };

      // delegated + cancelled → 成功（派出去没人回时可取消，但不能冒充验收拒收）
      const d = await mk('delegated');
      const dAb = await intent.execute({ action: 'close', id: d, verdict: 'cancelled' }, asLead);
      assert.equal(dAb.ok, true, dAb.reason);
      assert.equal(dAb.state, 'cancelled');
      assert.ok(Number(one('SELECT closed_at FROM b_intents WHERE id = ?', d).closed_at) > 0, 'closed_at 要落时刻');

      // delegated + done → 拒（没交卷不能说完成）
      const d2 = await mk('delegated');
      const dDone = await intent.execute({ action: 'close', id: d2, verdict: 'done' }, asLead);
      assert.equal(dDone.ok, false);
      assert.equal(dDone.state, 'delegated');
      assert.match(dDone.reason, /done 只能从 submitted 来/);
      assert.equal(one('SELECT state FROM b_intents WHERE id = ?', d2).state, 'delegated', '被拒后状态不变');

      // open + cancelled → 成功（没派出去的活也能取消）
      const o = await mk('open');
      assert.equal((await intent.execute({ action: 'close', id: o, verdict: 'cancelled' }, asLead)).ok, true);

      // submitted：先走真实交卷产生 attempt；子代理和无会话身份调用都不能验收。
      const s = await mk('delegated');
      sql("UPDATE b_intents SET submit_token='tk-close' WHERE id=?", s);
      const submittedForClose = await intent.execute({
        action: 'submit', id: s, result: '真实交卷后才允许验收', token: 'tk-close',
      }, {});
      assert.equal(submittedForClose.ok, true, submittedForClose.reason);
      const asChild = { agent: { session: { id: 'session-child-close', header: { origin: 'subagent' } } } };
      for (const deniedExec of [asChild, {}]) {
        const denied = await intent.execute({ action: 'close', id: s, verdict: 'done' }, deniedExec);
        assert.equal(denied.ok, false);
        assert.equal(denied.state, 'submitted');
        assert.match(denied.reason, /授权失败/);
      }
      assert.equal((await intent.execute({ action: 'close', id: s, verdict: 'done' }, asLead)).ok, true);

      // 新终态 + 迁移前 abandoned 都不能再关；两种当前 verdict 都拒。
      for (const st of ['done', 'cancelled', 'abandoned']) {
        const t0 = await mk(st);
        for (const v of ['done', 'cancelled']) {
          const bad = await intent.execute({ action: 'close', id: t0, verdict: v }, asLead);
          assert.equal(bad.ok, false, `${st} 是终态，不能再关`);
          assert.equal(bad.state, st);
          assert.match(bad.reason, new RegExp(st), '理由要点名当前状态');
        }
      }

      // verdict 非法 → 拒
      const x = await mk('submitted');
      assert.match((await intent.execute({ action: 'close', id: x, verdict: 'open' }, asLead)).reason, /verdict/);
    });

    /*
     * **可机检性质：每个非终态至少有一条出边。**
     * 这条今天已经拦下两次死锁（`submitted` 一次、`delegated` 一次），而两次都是靠人眼看出来的。
     * 枚举 `INTENT_STATES`：加新状态时它会自动被覆盖——要么它有出边（过），要么这条红。
     */
    await t.test('出边枚举：每个非终态都能被某个 intent 动作推走（终态没有出边是预期的）', async () => {
      const TERMINAL = new Set(['done', 'cancelled']);
      assert.equal(INTENT_STATES.length, 6, 'open/delegated/submitted/rejected/done/cancelled 都要机检');
      const noExit = [];
      for (const st of INTENT_STATES) {
        const r = await intent.execute({ action: 'open', title: `出边 ${st}`, criteria: '判据' }, ROOT_LEAD);
        if (st === 'submitted') {
          sql("UPDATE b_intents SET state='delegated', submit_token='tk-exit' WHERE id=?", r.id);
          const submitted = await intent.execute({
            action: 'submit', id: r.id, result: '真实 attempt', token: 'tk-exit',
          }, {});
          assert.equal(submitted.ok, true, submitted.reason);
        } else {
          sql('UPDATE b_intents SET state=? WHERE id=?', st, r.id);
        }
        const probes = [
          await intent.execute({ action: 'close', id: r.id, verdict: 'done' }, asLead),
          await intent.execute({ action: 'close', id: r.id, verdict: 'cancelled' }, asLead),
        ];
        const moved = probes.some((p) => p.ok === true);
        if (TERMINAL.has(st)) {
          assert.equal(moved, false, `${st} 是终态，不该还有出边`);
        } else if (!moved) {
          noExit.push(st);
        }
      }
      assert.deepEqual(noExit, [], `这些非终态没有出边（状态机死锁，机器枚举出来的）：${noExit.join(', ')}`);
    });
  } finally {
    try { side?.close(); } catch { /* 忽略 */ }
  }
});

test('生产入口：配置 embed provider 后 remember/correct 后台增量补向量；服务失败在 status 留痕', async (t) => {
  const dir = createTempDir('mind-embed-prod-');
  const dbFile = join(dir, 'mind.db');
  const envKeys = ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY'];
  const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const realFetch = globalThis.fetch;
  let failProvider = false;
  const sentTexts = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('embed.test')) return realFetch(url, init);
    if (failProvider) throw new Error('connect ECONNREFUSED 127.0.0.1:11436');
    const body = JSON.parse(init.body);
    sentTexts.push(...body.input);
    return {
      ok: true, status: 200,
      json: async () => ({
        data: body.input.map((text) => ({ embedding: /新版|新语义/.test(text) ? [0, 1] : [1, 0] })),
      }),
    };
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.MIND_EMBED_ENDPOINT = 'http://embed.test/v1';
  process.env.MIND_EMBED_MODEL = 'fake-embed';
  process.env.MIND_EMBED_KEY = 'local';

  const waitFor = async (check, label, ms = 1500) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`等待超时：${label}`);
  };
  const rowOf = (id) => {
    const side = new DatabaseSync(dbFile);
    try { return side.prepare('SELECT embedding, embed_model, state FROM b_items WHERE id = ?').get(id); } finally { side.close(); }
  };
  const h = boot({ db: dbFile, keepEmbedEnv: true });
  const remember = h.tools.get('remember');
  const correct = h.tools.get('correct');
  const recallTool = h.tools.get('recall');
  const statusTool = h.tools.get('status');

  const oldItem = await remember.execute(single('预算约束', { scope: 'org', body: '旧版本正文' }), ROOT_LEAD);
  assert.equal(oldItem.ok, true);
  await waitFor(() => rowOf(oldItem.id).embedding !== null, 'remember 后增量向量落库');
  assert.equal(rowOf(oldItem.id).embed_model, 'fake-embed');
  assert.ok(sentTexts.some((text) => text.includes('旧版本正文')));
  const oldHit = await recallTool.execute({ query: '完全无关的查询词', limit: 5 }, ROOT_LEAD);
  assert.equal(oldHit.items[0]?.id, oldItem.id, 'remember 的新条目应无需重启即可被语义召回');

  const replacement = await correct.execute({
    id: oldItem.id, kind: 'fact', title: '预算约束', sourceType: 'verified', evidence: '再核对', body: '新版正文',
  }, ROOT_LEAD);
  assert.equal(replacement.ok, true);
  assert.notEqual(replacement.id, oldItem.id, 'correct 生成新条目 id');
  await waitFor(() => rowOf(replacement.id).embedding !== null, 'correct 的新条目增量向量落库');
  assert.equal(rowOf(oldItem.id).state, 'superseded');
  assert.ok(sentTexts.some((text) => text.includes('新版正文')), '新向量必须来自更正后的正文');
  const newHit = await recallTool.execute({ query: '新语义查询词', limit: 5 }, ROOT_LEAD);
  assert.equal(newHit.items[0]?.id, replacement.id, '更正后的条目应立即按新内容被语义召回');
  const oldQueryAgain = await recallTool.execute({ query: '完全无关的查询词', limit: 5 }, ROOT_LEAD);
  assert.equal(oldQueryAgain.items.length, 0, '旧条目已被取代，旧向量不应再被召回');

  const healthyStatus = await statusTool.execute({}, ROOT_LEAD);
  assert.equal(healthyStatus.embedding.enabled, true);
  assert.equal(healthyStatus.embedding.model, 'fake-embed');
  assert.equal(healthyStatus.embedding.pending, 0);
  assert.equal(healthyStatus.embedding.lastError, null);
  assert.ok(Number.isFinite(healthyStatus.embedding.lastSuccessAt));

  // provider 故障：写入照常成功，但条目留下缺向量，status 如实报告最近错误。
  failProvider = true;
  const failedItem = await remember.execute(single('故障期间的新条目', { scope: 'org', body: '旧版本正文' }), ROOT_LEAD);
  assert.equal(failedItem.ok, true, '向量服务故障不得影响写入');
  await waitFor(async () => {
    const s = await statusTool.execute({}, ROOT_LEAD);
    return Boolean(s.embedding?.lastError);
  }, 'status.embedding.lastError 记录 provider 失败');
  const broken = await statusTool.execute({}, ROOT_LEAD);
  assert.match(broken.embedding.lastError, /ECONNREFUSED/);
  assert.ok(broken.embedding.pending >= 1, '失败条目保持缺向量等待回填');
  assert.equal(rowOf(failedItem.id).embedding, null);
  assert.equal(rowOf(failedItem.id).embed_model, null);

  // 连不上时查询转词面，不把召回整条打崩。
  const degraded = await recallTool.execute({ query: '故障期间的新条目', limit: 5 }, ROOT_LEAD);
  assert.equal(degraded.items[0]?.id, failedItem.id, '语义不可用时词面召回仍可用');
});

test('生产入口：根 Lead 可用 org post_create 按模板创建成员卡并立即重扫；子代理被拒、同名拒绝覆盖', async (t) => {
  const dir = createTempDir('mind-post-create-');
  const postsDir = join(dir, 'posts');
  const h = boot({
    db: join(dir, 'idx.db'),
    postsDir,
    services: {
      skills: {
        get: async (name) => (name === 'qa-skill' ? { name } : undefined),
        register: () => () => {},
      },
    },
  });
  await settle();
  const org = h.tools.get('org');
  const input = {
    action: 'post_create', post_id: 'qa-eng', name: '质量工程',
    identity: '我是质量工程。我的专业价值：把回归风险提前到合并前。我不做产品取舍、不代替开发修实现。',
    rules: ['合并前跑 npm test，红了不许提交。', '验收结论必须附可复现命令。'],
    skills: ['qa-skill', 'not-installed-skill'],
  };
  const child = { agent: { session: { id: 'child-post-create', header: { origin: 'subagent' } } } };
  const denied = await org.execute(input, child);
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /只允许有宿主会话身份的根 Lead/);
  assert.equal(existsSync(join(postsDir, 'qa-eng.md')), false, '被拒的子代理不得写出卡文件');

  const created = await org.execute(input, ROOT_LEAD);
  assert.equal(created.ok, true, created.reason);
  assert.equal(created.action, 'post_create');
  assert.equal(created.post_id, 'qa-eng');
  assert.equal(created.file, join(postsDir, 'qa-eng.md'));
  const text = readFileSync(created.file, 'utf8');
  assert.match(text, /## 身份核心/);
  assert.match(text, /## 规则/);
  assert.match(text, /## 技能/);
  assert.match(text, /- qa-skill/);
  assert.match(text, /- not-installed-skill/);
  const side = new DatabaseSync(h.dbFile);
  try {
    const row = side.prepare("SELECT status, skills FROM b_posts WHERE post_id = 'qa-eng'").get();
    assert.equal(row.status, 'ok', '创建后立即重扫，b_posts 必须可查询');
    assert.deepEqual(JSON.parse(row.skills), ['qa-skill', 'not-installed-skill']);
    assert.ok(side.prepare("SELECT 1 AS x FROM b_evolve WHERE key = 'post.bodies'").get(), '身份核心/规则投影已写入');
  } finally { side.close(); }

  // 同名同 id 再建：拒绝，原文件不变。
  const duplicate = await org.execute({
    action: 'post_create', post_id: 'qa-eng', name: '另一个质量岗', identity: '我是别的岗位。', rules: ['- 别的规则'],
  }, ROOT_LEAD);
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.reason, /已存在.*拒绝覆盖/);
  assert.equal(readFileSync(created.file, 'utf8'), text);
  // 缺必填内容：可读拒绝，不写空壳卡。
  const incomplete = await org.execute({ action: 'post_create', post_id: 'empty-role', name: '空岗位' }, ROOT_LEAD);
  assert.equal(incomplete.ok, false);
  assert.match(incomplete.reason, /需要 identity/);
  assert.equal(existsSync(join(postsDir, 'empty-role.md')), false);
});

test('生产入口：org project_bootstrap 一步创建岗位卡+负责人席位并开立项目；只允许根 Lead；可幂等重入', async (t) => {
  const dir = createTempDir('mind-bootstrap-');
  const postsDir = join(dir, 'posts');
  const h = boot({ db: join(dir, 'idx.db'), postsDir, services: { skills: { get: async () => undefined } } });
  await settle();
  const org = h.tools.get('org');
  const input = {
    action: 'project_bootstrap', project_id: 'proj-boot', goal: '交付可验收的一步立项',
    owner_seat_id: 'boot-lead', post_id: 'boot-pm', name: '立项负责人',
    identity: '我是立项负责人，负责把目标变成可派活的任务。', rules: ['写清验收标准再派活。'],
    skills: [],
  };
  const child = { agent: { session: { id: 'child-bootstrap', header: { origin: 'subagent' } } } };
  const denied = await org.execute(input, child);
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /只允许有宿主会话身份的根 Lead/);
  const made = await org.execute(input, ROOT_LEAD);
  assert.equal(made.ok, true, made.reason);
  assert.equal(made.action, 'project_bootstrap');
  assert.equal(made.postCreated, true);
  assert.equal(made.seat.seat_id, 'boot-lead');
  assert.equal(made.project.project_id, 'proj-boot');
  assert.equal(made.project.state, 'active');
  assert.equal(existsSync(join(postsDir, 'boot-pm.md')), true);
  const side = new DatabaseSync(h.dbFile);
  try {
    assert.equal(side.prepare("SELECT state FROM b_seats WHERE seat_id = 'boot-lead'").get().state, 'active');
    assert.equal(side.prepare("SELECT state FROM b_projects WHERE project_id = 'proj-boot'").get().state, 'active');
    assert.equal(side.prepare("SELECT owner_seat_id FROM b_projects WHERE project_id = 'proj-boot'").get().owner_seat_id, 'boot-lead');
  } finally { side.close(); }
  const again = await org.execute(input, ROOT_LEAD);
  assert.equal(again.ok, true, again.reason);
  assert.equal(again.postCreated, false);
  const bad = await org.execute({
    action: 'project_bootstrap', project_id: 'proj-boot2', goal: '缺岗位卡信息',
    owner_seat_id: 'lead-2', post_id: 'other-post',
  }, ROOT_LEAD);
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /尚未登记/);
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
