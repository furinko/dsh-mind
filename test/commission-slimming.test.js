import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../src/index.js';
import { createTempDir } from './helpers/temp-dir.js';

const ROOT_NAMES = ['report', 'skill_mine', 'work_plan'];
const ROOT_AGENT = { session: { id: 'lead', header: { cwd: 'D:/fixture-work' } } };

const LONG_CRITERIA = '全局硬约束：离线可复验、禁止联网、只用内置库。' + '详细接口与边界条款须逐条满足。'.repeat(30);

const request = {
  action: 'commission', project_id: 'p', title: '交付导出程序', criteria: LONG_CRITERIA,
  seat_ids: ['writer', 'reader'], reviewer: 'qa',
};
const jobs = [
  { seat_id: 'writer', title: '实现导出主流程', write_scope: 'src/export.mjs', criteria: '导出主流程往返正确，且遵守全局离线约束' },
  { seat_id: 'reader', title: '实现读取适配', write_scope: 'src/read.mjs', criteria: '读取适配兼容边界输入，且不引入网络依赖' },
];
const evidence = { result: '已运行正反例与全量套件，退出码 0', artifacts: [{ ref: 'deliver/out.mjs', kind: 'file' }],
  no_new_lesson: true, no_new_reason: '复跑既有正反例，没有新增边界', review_basis: '已运行正反例' };
const ok = (r) => { assert.equal(r.ok, true, r.reason); return r; };
const countOf = (haystack, needle) => haystack.split(needle).length - 1;
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function fixture(t, { withInclude = true } = {}) {
  const dir = createTempDir('mind-slimming-');
  const prev = { ...process.env };
  Object.assign(process.env, {
    DSH_HOME: dir, MIND_INDEX_DB: join(dir, 'index.db'), MIND_POSTS_DIR: join(dir, 'posts'),
    MIND_EMBED_ENDPOINT: '', MIND_EMBED_MODEL: '', MIND_EMBED_KEY: '',
  });
  delete process.env.MIND_EMBED_ENDPOINT;
  delete process.env.MIND_EMBED_MODEL;

  const seen = [];
  const registered = new Map();
  const registries = [];
  const sections = {};
  const skills = {};
  const events = {};
  const disposers = [];
  const state = { deliver: null, fail: null };
  const services = {
    systemPrompt: { section(def) { sections[def.name] = def; } },
    skills: { register(def) { skills[def.name] = def; }, async snapshot() { return { complete: true, skills: [] }; } },
    tools: {
      async execute({ calls, agent }) {
        const [{ id, arguments: args }] = calls;
        const { description, prompt } = JSON.parse(args);
        const seat = description.split(' · ')[0];
        seen.push({ seat, prompt, parent: agent.session.id });
        state.deliver?.(seat, prompt, agent.session.id);
        if (state.fail === seat) throw new Error('拒绝唤醒');
        return { results: [{ callId: id, result: { isError: false, value: { kind: 'activation', name: seat } } }] };
      },
    },
  };
  const ctx = {
    get: (k) => services[k],
    systemPrompt: services.systemPrompt,
    skills: services.skills,
    tools: {
      register(v) { registered.set(v.name, v); },
      ...(withInclude ? { include(reg) { registries.push(reg); } } : {}),
    },
    on(name, fn) { events[name] = fn; },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { mode: 'full' });
  const db = new DatabaseSync(process.env.MIND_INDEX_DB);
  t.after(() => {
    try { db.close(); } catch {}
    for (const stop of disposers.reverse()) { try { stop?.(); } catch {} }
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key];
    Object.assign(process.env, prev);
  });

  const sessionCtx = (id) => ({
    agent: {
      session: {
        id,
        header: id === 'lead' ? { cwd: dir } : { origin: 'subagent', parentSession: id.startsWith('owner') ? 'lead' : 'owner' },
      },
    },
    signal: new AbortController().signal,
  });
  const org = (args, id = 'lead') => registered.get('org').execute(args, sessionCtx(id));
  const act = (id, args) => registered.get('intent').execute(args, sessionCtx(id));

  const stateObj = { db, org, act, seen, registered, registries, sections, skills, ctx: sessionCtx };
  for (const seat of ['owner', ...request.seat_ids, 'qa']) {
    ok(await org({ action: 'post_create', post_id: seat, name: seat, identity: '岗位', rules: ['先读工作区 TASK.md'], skills: [] }));
    ok(await org({ action: 'open', seat_id: seat, post_id: seat, project_id: 'p' }));
  }
  ok(await org({ action: 'project_open', project_id: 'p', owner_seat_id: 'owner', goal: '测试' }));
  stateObj.bind = async (seat, session = seat) => {
    const job = db.prepare("SELECT id, submit_token FROM b_intents WHERE state='delegated' AND seat_id=? AND id NOT IN (SELECT intent_id FROM b_attempts) ORDER BY created_at DESC").get(seat);
    assert.ok(job, '未派到 ' + seat);
    ok(await org({ action: 'bind', id: job.id, seat_id: seat, token: job.submit_token }, session));
    return job.id;
  };
  stateObj.handIn = async (seat, fields = {}) => {
    const id = await stateObj.bind(seat);
    return ok(await act(seat, { action: 'submit', id, ...evidence, ...fields })).id;
  };
  return stateObj;
}

test('【生产入口】rootOnly 仅含 work_plan/report/skill_mine：根可见、子代理与无 header 会话不可见，discussion 等仍普通注册', async (t) => {
  const h = await fixture(t, { withInclude: true });
  assert.equal(h.registries.length, 3, 'include 只应收到 3 个 rootOnly 工具');
  assert.equal(h.registered.size, 12, '普通 register 含 discussion 共 12 个工具');
  assert.equal(h.registered.has('work_plan'), false);
  assert.equal(h.registered.has('report'), false);
  assert.equal(h.registered.has('skill_mine'), false);

  for (const keep of ['discussion', 'promote', 'intent', 'org', 'recall', 'remember', 'document', 'correct', 'forget', 'status', 'artifact', 'delegate']) {
    assert.equal(h.registered.has(keep), true, `${keep} 必须留在子代理可见的普通注册列表里`);
  }

  const subAgent = { session: { id: 'sub-1', header: { origin: 'subagent' } } };
  const noHeader = { session: { id: 'sub-2' } };
  for (const reg of h.registries) {
    const rootVisible = reg.getAll(ROOT_AGENT);
    assert.equal(rootVisible.length, 1, '每个 registry 对根只暴露自己的一个工具');
    const tool = rootVisible[0];
    assert.ok(ROOT_NAMES.includes(tool.name));
    assert.equal(reg.get(tool.name, ROOT_AGENT), tool);
    assert.ok(reg.getAll(undefined).includes(tool), '全局目录无参 getAll 仍应发现工具');
    for (const agent of [subAgent, noHeader, {}]) {
      assert.equal(reg.get(tool.name, agent), undefined, `${tool.name} 不得对非根暴露`);
      assert.deepEqual(reg.getAll(agent), [], `${tool.name} getAll 对非根必须为空`);
    }
  }

  // 根会话照常能调用这些工具的业务逻辑（不是只藏起来但根也用不了）。
  assert.equal((await h.registered.get('intent').execute({ action: 'list', project_id: 'p' }, h.ctx('lead'))).ok, true);
  const listResult = h.registries.flatMap((r) => r.getAll(ROOT_AGENT));
  const byName = Object.fromEntries(listResult.map((tool) => [tool.name, tool]));
  assert.equal((await byName.report.execute({ op: 'pending' }, h.ctx('lead'))).ok, true);
  assert.equal((await byName.skill_mine.execute({ op: 'list' }, h.ctx('lead'))).ok, true);
  assert.equal((await byName.work_plan.execute({ action: 'list' }, h.ctx('lead'))).ok, true);
  assert.equal((await h.registered.get('discussion').execute({ action: 'list', project_id: 'p' }, h.ctx('lead'))).ok, true);

  // 无 include 的旧宿主回退：15 个全部走普通 register，不丢工具。
  const fallback = await fixture(t, { withInclude: false });
  assert.equal(fallback.registered.size, 15, '无 include 的宿主必须回退为普通注册全部工具');
});

test('【生产入口】mind:extract 对子代理不再下发 report 指令，但保留召回与写记忆引导；根会话保持原样', async (t) => {
  const h = await fixture(t);
  const ext = h.sections['mind:extract'];
  assert.ok(ext, '必须注册 mind:extract');
  const rootText = ext.text(ROOT_AGENT);
  assert.match(rootText, /report op=node/, '根会话仍保留 report 节点汇报引导');
  assert.match(rootText, /## 何时写记忆/);

  const subText = ext.text({ agent: { session: { id: 'sub-x', header: { origin: 'subagent' } } } });
  assert.doesNotMatch(subText, /report op=node/, '子代理已看不到 report 工具，提示里不得再叫它用 report');
  assert.doesNotMatch(subText, /待拍板事项用 op=pending/);
  assert.match(subText, /## 何时召回和查档/, '子代理仍保留召回引导');
  assert.match(subText, /## 何时写记忆/, '子代理仍保留写记忆引导');
  assert.match(subText, /ifWrong/);
  assert.match(subText, /intent submit.*回顾.*成功再结束/);
  assert.ok(subText.length < rootText.length, '子代理版必须比根版更短');
});

test('【生产入口】Lead、负责人、执行和复验成员共享一份简短工作规范，按权限分流', async t => {
  const h = await fixture(t);
  const get = id => h.sections['mind:extract'].text(h.ctx(id));
  const base = get('writer');
  assert.match(base, /## 共同工作规范/);
  assert.match(base, /开工.*recall.*项目.*岗位/);
  assert.match(base, /新风险.*异常.*再查/);
  assert.match(base, /技能.*先查.*目录.*修订/);
  assert.match(base, /提议.*决定.*本次.*长期/);
  assert.match(base, /私聊.*共享/);
  assert.match(base, /没有新.*不写/);
  assert.match(base, /只读答复不调用 remember/);
  assert.match(base, /只读工单.*推演.*反例.*假设.*勿冒充实测.*可无新增/);
  const fields = h.registered.get('intent').parameters.properties;
  assert.match(fields.lesson.description, /推演与实测.*允许.*分享/);
  assert.match(fields.lesson.properties.relation.description, /lesson_uses.*no_new_lesson=true/);
  assert.match(fields.lesson_uses.description, /沿用.*no_new_lesson=true/);
  assert.match(fields.no_new_reason.description, /交付地点.*只读.*不能判断无新增/);
  assert.match(h.skills['mind-org'].content, /交付去向.*记录权限.*禁记就不记/);
  assert.doesNotMatch(base, /skill_mine|work_plan|report op=/);
  const common = base.split('## 共同工作规范\n')[1].split('\n\n')[0];
  assert.ok(common.length < 180, '常驻段只写工作习惯，操作细节留给按需技能和工单');
  for (const id of ['lead', 'owner', 'writer', 'qa']) {
    assert.equal(countOf(get(id), common), 1, id);
    assert.match(get(id), /未验证/);
  }
  assert.match(h.skills['mind-org'].content, /lesson_uses.*application.*ref/);
  assert.match(h.skills['mind-org'].content, /extensions.*编号/);
  assert.match(h.skills['mind-org'].content, /lessonUsesSkipped.*无需重交/);
  assert.match(h.skills['mind-org'].content, /lesson_checks.*counterexample/);
  assert.match(h.skills['mind-memory'].content, /讨论.*决定/);
});

test('【生产入口】派单没命中时成员可主动查经验，采用须关联本轮产物，独立复验另计', async t => {
  const h = await fixture(t);
  const recall = (id, query) => h.registered.get('recall').execute({ query }, h.ctx(id));
  const start = async (seat, title) => {
    const { id } = ok(await h.act('lead', { action: 'open', project_id: 'p', title, criteria: '对照预期复测' }));
    ok(await h.act('lead', { action: 'delegate', id, seat_id: seat }));
    assert.equal(await h.bind(seat), id);
    return id;
  };
  const first = await start('writer', '核实耗时分布');
  const contribution = {
    title: '分位数的核对', situation: '样本存在极端耗时', method: '对照百分位数和直方图观察长尾',
    validation: '加入一个极端值重新计算', limits: '数据太少时避免推算', general: false,
  };
  const submitted = ok(await h.act('writer', { action: 'submit', id: first, ...evidence, lesson: contribution }));
  const { id: exp } = submitted.lesson;
  const outcome = id => h.db.prepare("SELECT outcome FROM b_learning_events WHERE kind='submit' AND intent_id=?").get(id).outcome;
  assert.equal(outcome(first), 'member_lesson');
  ok(await h.act('lead', { action: 'close', id: first, verdict: 'done' }));
  ok(await h.org({ action: 'open', project_id: 'p', seat_id: 'second', post_id: 'writer' }));
  const second = await start('second', '排查导出卡顿');
  const prompt = h.seen.at(-1).prompt;
  assert.ok(!prompt.includes(exp));
  assert.match(prompt, /读完材料先按症状.*recall.*mode=lessons/);
  assert.match(prompt, /recall.*query.*lesson_uses.*application.*artifacts.*ref/);
  assert.equal((await recall('reader', '直方图')).lessons, undefined);
  const result = ok(await recall('second', '直方图'));
  assert.deepEqual(result.lessons.map(l => [l.id, l.stage]), [[exp, 'candidate']]);
  assert.equal(result.lessons[0].method, contribution.method);
  assert.equal(h.db.prepare('SELECT count(*) n FROM b_lesson_uses').get().n, 0);
  const use = { id: exp, application: '对照长尾样本的分布', ref: evidence.artifacts[0].ref };
  assert.match(prompt, /no_new_lesson/);
  assert.equal(h.registered.get('intent').parameters.properties.no_new_lesson.type, 'boolean');
  assert.equal(h.registered.get('intent').parameters.properties.no_new_reason.maxLength, 160);
  assert.match(prompt, /复现.*修复.*回归/);
  assert.match(prompt, /症状.*recall|recall.*症状/);
  const hints = prompt.split('\n').filter(line => /lesson|recall|checkpoint|已有经验/.test(line));
  assert.ok(hints.length <= 2 && hints.join('').length <= 230, '首包保留主动查阅、交付与回顾提示，归并细则只写在技能');
  assert.match(prompt, /mind-org/);
  assert.match(prompt, /no_new_reason.*review_basis.*result/);
  assert.doesNotMatch(prompt, /related_id|relation=/);
  const submit = lesson_uses => h.act('second', { action: 'submit', id: second, ...evidence, lesson_uses, no_new_lesson: true });
  assert.match(prompt, /lessons.*exp-.*i_/);
  assert.match(h.registered.get('intent').parameters.properties.lesson_uses.description, /lessons.*exp-/);
  ok(await submit([use]));
  assert.equal(outcome(second), 'member_empty', '实际采用旧办法与没有新心得可以同时成立');
  const review = () => h.db.prepare('SELECT finding FROM b_lesson_uses WHERE lesson_id=?').get(exp);
  assert.equal(review().finding, null);
  const check = { id: exp, finding: 'confirmed', evidence: '复跑样本加入离群值，分组结果一致' };
  const close = { action: 'close', id: second, verdict: 'done', lesson_checks: [check] };
  assert.equal((await h.act('second', close)).ok, false);
  assert.equal(review().finding, null);
  ok(await h.act('lead', close));
  assert.equal(review().finding, 'confirmed');
});

test('【生产入口】经验检索异常不挂住派单和交付，主动查询区分故障与没有命中', async t => {
  const h = await fixture(t);
  const { id } = ok(await h.act('lead', { action: 'open', project_id: 'p', title: '复核导入结果', criteria: '记录结果' }));
  // 倒排索引属于插件的连接，在 app 已经打开的主库连接上模拟查询失败。
  const prepare = DatabaseSync.prototype.prepare;
  const broken = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('FROM temp.mind_lesson_epochs')) throw new Error('临时表不可用 /private/path');
    return prepare.call(this, sql);
  });
  ok(await h.act('lead', { action: 'delegate', id, seat_id: 'writer' }));
  assert.match(h.seen.at(-1).prompt, /岗位经验暂不可查/);
  assert.equal(await h.bind('writer'), id);
  const recall = () => h.registered.get('recall').execute({ query: '导入结果' }, h.ctx('writer'));
  const result = ok(await recall());
  assert.match(result.lessonWarning, /岗位经验暂不可查/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  broken.mock.restore();
  assert.equal(ok(await recall()).lessonWarning, undefined);
  ok(await h.act('writer', { action: 'submit', id, ...evidence }));
  ok(await h.act('lead', { action: 'close', id, verdict: 'done' }));
});

test('【生产入口】M2 全链路首包与终审文本：总单判据不机械复制进作者子单、QA 保留完整判据并带门面断言规矩、去重复终审', async (t) => {
  const h = await fixture(t);
  const { act, seen } = h;
  const decision = act('lead', request);
  await tick();
  const ownerJobId = h.db.prepare("SELECT id FROM b_intents WHERE seat_id='owner' AND state='delegated'").get().id;
  ok(await h.org({ action: 'bind', id: ownerJobId, seat_id: 'owner', token: h.db.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(ownerJobId).submit_token }, 'owner'));

  const schedulePromise = act('owner', { action: 'schedule', id: ownerJobId, jobs });
  await tick();
  await h.handIn('writer');
  await h.handIn('reader');
  await tick();
  const reviewId = await h.handIn('qa', { verdict: 'done' });
  const ownerReceipt = ok(await schedulePromise);
  assert.equal(ownerReceipt.review_id, reviewId);

  ok(await act('owner', { action: 'submit', id: ownerJobId, review_id: reviewId, verdict: 'done', ...evidence }));
  const forLead = ok(await decision);
  ok(await act('lead', { action: 'close', id: ownerJobId, verdict: 'done' }));

  const promptFor = (seat) => seen.filter((s) => s.seat === seat).map((s) => s.prompt).at(-1);

  const ownerPrompt = promptFor('owner');
  assert.equal(countOf(ownerPrompt, LONG_CRITERIA), 1, 'Owner 是拆单人，首包保留恰好一份总单判据');
  assert.match(ownerPrompt, /成员只收本片判据|成员只收本片|不会自动附总单判据全文/, 'Owner 必须知道子单不会自动附总单判据全文，需自行写全本片约束');
  assert.match(ownerPrompt, /一次列全/, 'Owner 下发 rework 意见须一次列全补测要求');
  assert.match(ownerPrompt, /不重读全部产物|不必重读全部产物/);
  assert.match(ownerPrompt, /不重跑复验已通过的全量测试|不重跑.*全量测试/);
  assert.match(ownerPrompt, /\nMind 派单 t-\d+ [\w-]+$/, '首条末尾的自动绑定凭据行格式必须原样保留');

  for (const seat of ['writer', 'reader']) {
    const p = promptFor(seat);
    assert.doesNotMatch(p, /总单要求：/, `作者子单不得再机械拼接「总单要求：」全文段：${seat}`);
    assert.equal(countOf(p, LONG_CRITERIA), 0, `作者首包不得整段重复总单 criteria：${seat}`);
    assert.ok(p.includes(seat === 'writer' ? 'src/export.mjs' : 'src/read.mjs'), '本片写域必须保留');
    assert.ok(p.includes(seat === 'writer' ? '导出主流程往返正确' : '读取适配兼容边界输入'), '本片验收判据必须保留');
    assert.match(p, /TASK\.md/, '须指明原始任务材料在工作区任务文件');
    assert.match(p, /\nMind 派单 t-\d+ [\w-]+$/, '作者首条末尾自动绑定凭据行不得破坏');
  }

  const qaPrompt = promptFor('qa');
  assert.equal(countOf(qaPrompt, LONG_CRITERIA), 1, 'QA 做总单验收，首包必须保留一份完整总单判据');
  assert.match(qaPrompt, /字面量或独立计算值/, 'QA 须要求公开字段对独立期望值断言');
  assert.match(qaPrompt, /快照自比/, 'QA 须识别并拒绝快照自比断言');
  assert.match(qaPrompt, /补入测试|补进.*测试/, 'QA 须写明测试缺漏时补测后再验');
  assert.match(qaPrompt, /一次性列全/, 'QA 首轮打回补测须一次性列全清单');
  assert.match(qaPrompt, /不得再追加新的非阻断断言要求/, 'QA 复验不得追加非阻断断言要求');
  assert.match(qaPrompt, /先完整回归，再重点验证/, '复验约束须指明在工单判据哪里读取上轮清单');
  assert.match(qaPrompt, /不得替作者改产物/);

  assert.match(forLead.next, /仅 close 总单/);
  assert.doesNotMatch(forLead.next, /核对实物，复跑关键路径和反例/, 'Lead 终审回执不得再默认要求重读重跑全套实物');
  assert.match(forLead.next, /不必重读全部交付文件|不重复重读全部/);
});

test('【生产入口】技能卡 mind-verify 与 mind-workflow 同步门面独立断言、禁快照自比与 Lead 非重复终审口径', async (t) => {
  const h = await fixture(t);
  const verify = h.skills['mind-verify']?.content;
  const workflow = h.skills['mind-workflow']?.content;
  assert.ok(verify && workflow, 'full 模式须注册 5 张技能卡');
  assert.match(verify, /故意破坏关键行为，确认测试会失败/, '保留原有负控要求');
  assert.match(verify, /快照自比/);
  assert.match(verify, /字面量或独立计算值/);
  assert.match(verify, /固化进交付测试|固化.*测试/);

  assert.doesNotMatch(workflow, /Lead 核对总单和实物，实测关键路径与反例/);
  assert.match(workflow, /仅 close 总单/);
  assert.match(workflow, /不重复重读全部产物|不必重读全部产物|不重复全量实测/);
});
