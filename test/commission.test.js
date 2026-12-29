import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../src/index.js';
import { addLesson, lessonStage } from '../src/lessons.js';
import { createTempDir } from './helpers/temp-dir.js';

const request = { action: 'commission', project_id: 'p', title: '交付导出程序', criteria: '离线验证全部场景',
  seat_ids: ['writer', 'reader'], reviewer: 'qa' };
const jobs = request.seat_ids.map(seat_id => ({
  seat_id, title: '实现 ' + seat_id, write_scope: seat_id + '.js', criteria: '与另一模块往返',
}));
const evidence = { result: '已运行正反例', artifacts: [{ ref: 'node --test', kind: 'command' }],
  no_new_lesson: true, no_new_reason: '按约定复跑已有用例，没有新边界', review_basis: '已运行正反例' };
const ok = r => { assert.equal(r.ok, true, r.reason); return r; };

async function fixture(t) {
  const dir = createTempDir('mind-commission-');
  const prev = { ...process.env };
  Object.assign(process.env, { DSH_HOME: dir, MIND_INDEX_DB: join(dir, 'index.db'),
    MIND_POSTS_DIR: join(dir, 'posts'), MIND_EMBED_ENDPOINT: '', MIND_EMBED_MODEL: '' });
  const seen = [], tools = {}, events = {}, disposers = [], services = {
    skills: { register() {}, async snapshot() { return { complete: true, skills: [] }; } },
    tools: { async execute({ calls, agent }) {
      const [{ id, arguments: args }] = calls;
      const { description, prompt } = JSON.parse(args);
      const seat = description.split(' · ')[0];
      seen.push({ seat, prompt, parent: agent.session.id });
      state.deliver?.(seat, prompt, agent.session.id);
      if (state.fail === seat) throw new Error('拒绝唤醒');
      return { results: [{ callId: id, result: { isError: false, value: { kind: 'activation', name: seat } } }] };
    } },
  };
  apply({ get: k => services[k], tools: { register(v) { tools[v.name] = v; } },
    on(name, fn) { events[name] = fn; }, effect(fn) { disposers.push(fn()); }, logger: { info() {}, warn() {} } });
  const db = new DatabaseSync(process.env.MIND_INDEX_DB);
  t.after(() => {
    db.close();
    for (const stop of disposers.reverse()) stop?.();
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key];
    Object.assign(process.env, prev);
  });
  const ctx = id => ({ agent: { session: { id, header: id === 'lead' ? {} :
    { origin: 'subagent', parentSession: id.startsWith('owner') ? 'lead' : 'owner' } } }, signal: abort.signal });
  const abort = new AbortController();
  const org = (args, id = 'lead') => tools.org.execute(args, ctx(id));
  const act = (id, args) => tools.intent.execute(args, ctx(id));
  const state = { db, act, org, abort, seen, ctx, tools, events };
  for (const seat of ['owner', ...request.seat_ids, 'qa', 'other', 'outside']) {
    ok(await org({ action: 'post_create', post_id: seat, name: seat, identity: '岗位', rules: ['按单交付'], skills: [] }));
    ok(await org({ action: 'open', seat_id: seat, post_id: seat, project_id: seat === 'outside' ? 'q' : 'p' }));
  }
  ok(await org({ action: 'project_open', project_id: 'p', owner_seat_id: 'owner', goal: '测试' }));
  state.bind = async (seat, session = seat) => {
    const job = db.prepare("SELECT id, submit_token FROM b_intents WHERE state='delegated' AND seat_id=?").get(seat);
    assert.ok(job, '未派到 ' + seat);
    ok(await org({ action: 'bind', id: job.id, seat_id: seat, token: job.submit_token }, session));
    return job.id;
  };
  state.start = async (args = request, owner = 'owner') => {
    state.decision = act('lead', args);
    await tick();
    return state.bind('owner', owner);
  };
  state.handIn = async (seat, fields = {}) => {
    const id = await state.bind(seat);
    return ok(await act(seat, { action: 'submit', id, ...evidence, ...fields })).id;
  };
  return state;
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('只有 Lead 能委托，名单不能跨项目、重复、包含负责人或让作者自评', async t => {
  const { db, act, seen } = await fixture(t);
  assert.equal((await act('owner', { ...request, callerIsLead: true })).ok, false);
  for (const seat_ids of [[], ['outside'], ['owner'], ['qa'], ['writer', 'writer']]) {
    assert.equal((await act('lead', { ...request, seat_ids })).ok, false);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM b_intents').get().n, 0);
  assert.equal(seen.length, 0);
});

test('绑定总单后才能按授权调度，先并行实现，全部提交才触发一次独立验收，最终裁决留给 Lead', async t => {
  const h = await fixture(t);
  const { act, seen, db } = h;
  const id = await h.start();
  const schedule = { action: 'schedule', id, jobs };
  assert.equal((await act('someone', { ...schedule, callerSessionId: 'owner' })).ok, false);
  assert.equal((await act('owner', { ...schedule, jobs: [jobs[0], { ...jobs[1], seat_id: 'other' }] })).ok, false);
  const result = act('owner', schedule);
  await tick();
  assert.deepEqual(seen.map(x => x.seat), ['owner', 'writer', 'reader']);
  assert.equal((await act('owner', { action: 'submit', id, ...evidence })).ok, false);
  await h.handIn('reader');
  await tick();
  assert.equal(seen.length, 3);
  await h.handIn('writer');
  await tick();
  const review_id = await h.handIn('qa', { verdict: 'done' });
  const receipt = ok(await result);
  assert.equal(receipt.review_id, review_id);
  assert.equal(receipt.verdict, 'done');
  assert.deepEqual(seen.map(x => x.parent), ['lead', 'owner', 'owner', 'owner']);
  ok(await act('owner', { action: 'submit', id, review_id, verdict: 'done', ...evidence }));
  const resultForLead = ok(await h.decision);
  assert.equal(resultForLead.state, 'submitted');
  assert.equal(resultForLead.review.id, review_id);
  assert.equal(resultForLead.review.result, evidence.result);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM b_attempts WHERE decided_by_role='owner' AND verdict='done'").get().n, 3);
  assert.equal((await act('owner', { action: 'close', id, verdict: 'done' })).ok, false);
  ok(await act('lead', { action: 'close', id, verdict: 'done' }));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM b_work_slices WHERE status='done' AND evidence<>'' AND intent_id IS NOT NULL").get().n, 2);
  assert.equal(db.prepare('SELECT status FROM b_work_plans').get().status, 'done');
});

async function round(h, id, verdict = 'done') {
  const outcome = h.act('owner', { action: 'schedule', id, jobs });
  await tick();
  await h.handIn('writer');
  await h.handIn('reader');
  await tick();
  await h.handIn('qa', { verdict });
  return ok(await outcome);
}

const approve = (id, review_id) => ({ action: 'submit', id, review_id, verdict: 'done', ...evidence });

test('只退回指定作者，凭据轮换、保留前次意见与合格工件，过期回执不可重放', async t => {
  const h = await fixture(t);
  const id = await h.start();
  const prior = await round(h, id, 'rejected');
  const { db, act, seen } = h;
  const writer = prior.authors.find(j => j.seat_id === 'writer').id;
  const token = db.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(writer).submit_token;
  assert.equal((await act('owner', approve(id, prior.review_id))).ok, false);
  const job = { action: 'rework', id, review_id: prior.review_id, jobs: [{ seat_id: 'writer', note: '保留空行' }] };
  assert.equal((await act('qa', job)).ok, false);
  assert.equal((await act('owner', { ...job, jobs: [{ seat_id: 'outside', note: 'x' }] })).ok, false);
  const next = act('owner', job);
  await tick();
  assert.deepEqual(seen.slice(4).map(x => x.seat), ['writer']);
  assert.match(seen.at(-1).prompt, /保留空行/);
  assert.equal((await h.org({ action: 'bind', seat_id: 'writer', id: writer, token }, 'writer2')).ok, false);
  assert.equal((await act('owner', job)).ok, false);
  assert.equal(await h.handIn('writer'), writer);
  await tick();
  const review = await h.handIn('qa', { verdict: 'done' });
  assert.equal(ok(await next).review_id, review);
  assert.notEqual(review, prior.review_id);
  assert.equal((await act('owner', job)).ok, false);
  assert.equal((await act('owner', approve(id, prior.review_id))).ok, false);
  const replay = ok(await act('owner', { action: 'schedule', id }));
  assert.equal(replay.review_id, review);
  assert.deepEqual(seen.slice(4).map(x => x.seat), ['writer', 'qa']);
  ok(await act('owner', approve(id, review)));
  const decision = ok(await h.decision);
  assert.deepEqual(decision.returned.map(j => j.note), ['保留空行']);
  assert.equal(decision.review.round, 2);
  assert.equal(decision.authors.every(j => j.state === 'done'), true);
  assert.deepEqual(db.prepare('SELECT verdict FROM b_attempts WHERE intent_id=? ORDER BY attempt').all(writer)
    .map(x => x.verdict), ['rejected', 'done']);
});

test('成员不能由负责人或 token 代交，不能接管已绑定委托，验收人不得兼任作者', async t => {
  const h = await fixture(t);
  const { db, act, org } = h;
  const id = await h.start();
  const waiting = act('owner', { action: 'schedule', id, jobs });
  await tick();
  const writer = await h.bind('writer');
  const bindArgs = seat => ({ action: 'bind', ...db.prepare(`SELECT id, seat_id, submit_token AS token
    FROM b_intents WHERE state='delegated' AND seat_id=?`).get(seat) });
  assert.equal((await org(bindArgs('owner'), 'other')).ok, false);
  assert.equal((await org(bindArgs('writer'), 'reader')).ok, false);
  for (const identity of ['owner', 'lead', 'other']) {
    assert.equal((await act(identity, { ...bindArgs('writer'), action: 'submit', received: true, ...evidence })).ok, false);
  }
  assert.equal((await act('owner', { ...request, action: 'open', parentId: id })).ok, false);
  ok(await act('writer', { action: 'submit', id: writer, ...evidence }));
  assert.equal((await act('owner', { action: 'close', id: writer, verdict: 'done', parentId: id })).ok, false);
  await h.handIn('reader');
  await tick();
  for (const identity of ['owner', 'writer', 'reader']) assert.equal((await org(bindArgs('qa'), identity)).ok, false);
  const qa = await h.bind('qa');
  assert.equal((await act('qa', { action: 'submit', id: qa, ...evidence })).ok, false);
  assert.equal((await act('qa', { action: 'submit', id: qa, result: 'ok', verdict: 'done' })).ok, false);
  await h.handIn('qa', { verdict: 'done' });
  ok(await waiting);
});

test('总单提交与成员验收、切片、计划同事务，任何一步失败后可重试', async t => {
  const h = await fixture(t);
  const id = await h.start();
  const { review_id } = await round(h, id);
  const payload = approve(id, review_id);
  const missing = await h.act('owner', { ...payload, review_basis: '伪造原文' });
  assert.equal(missing.reviewRequired, true);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM b_attempts WHERE verdict IS NOT NULL").get().n, 0);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM b_work_slices WHERE status='done'").get().n, 0);
  assert.equal(h.db.prepare('SELECT status FROM b_work_plans').get().status, 'active');
  const bad = await h.act('owner', { ...payload, artifacts: [{ ref: ' ' }] });
  assert.equal(bad.ok, false);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM b_attempts WHERE verdict IS NOT NULL").get().n, 0);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM b_work_slices WHERE status='done'").get().n, 0);
  assert.equal(h.db.prepare('SELECT status FROM b_work_plans').get().status, 'active');
  assert.equal(ok(await h.act('owner', payload)).review.prompts, 1);
  assert.equal((await h.act('owner', payload)).ok, false);
});

test('部分派发失败只补派缺口，负责人退出后新调度不越权', async t => {
  const h = await fixture(t);
  h.fail = 'owner';
  const failure = await h.act('lead', request);
  assert.equal(failure.state, 'open');
  h.fail = 'reader';
  const id = failure.id;
  assert.equal((await h.act('lead', { action: 'delegate', id, seat_id: 'writer' })).ok, false);
  await h.start({ action: 'commission', id });
  assert.equal((await h.act('owner', { action: 'schedule', id, jobs })).ok, false);
  h.fail = null;
  const outcome = h.act('owner', { action: 'schedule', id });
  await tick();
  assert.deepEqual(h.seen.map(x => x.seat), ['owner', 'owner', 'writer', 'reader', 'reader']);
  await h.handIn('writer');
  await h.handIn('reader');
  await tick();
  await h.handIn('qa', { verdict: 'done' });
  ok(await outcome);
  ok(await h.org({ action: 'unbind', seat_id: 'owner' }, 'owner'));
  assert.equal((await h.act('owner', { action: 'schedule', id })).ok, false);
});

test('阻塞、续接和取消不重复派单，迟到的交卷不能触发验收', async t => {
  const h = await fixture(t);
  const id = await h.start();
  const started = h.act('owner', { action: 'schedule', id, jobs });
  await tick();
  await h.handIn('writer');
  const reader = await h.bind('reader');
  ok(await h.act('lead', { action: 'block', id, reason: '范围变更' }));
  assert.equal((await started).ok, false);
  assert.equal((await h.act('reader', { action: 'submit', id: reader, ...evidence })).ok, false);
  ok(await h.act('lead', { action: 'unblock', id }));
  const resumed = h.act('owner', { action: 'schedule', id });
  await tick();
  ok(await h.act('lead', { action: 'close', id, verdict: 'cancelled' }));
  assert.equal((await resumed).ok, false);
  assert.equal((await h.act('reader', { action: 'submit', id: reader, ...evidence })).ok, false);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM b_intents WHERE state='cancelled'").get().n, 4);
  assert.equal(h.db.prepare('SELECT status FROM b_work_plans').get().status, 'blocked');
  assert.equal(h.seen.length, 3);
});

test('Lead 驳回后原单重派，旧授权和旧复验单不能验收新版本', async t => {
  const h = await fixture(t);
  const id = await h.start();
  const r = await round(h, id);
  ok(await h.act('owner', approve(id, r.review_id)));
  ok(await h.act('lead', { action: 'close', id, verdict: 'rejected', note: '补充空文件回归' }));
  ok(await h.act('lead', { action: 'reopen', id }));
  await h.start({ action: 'commission', id }, 'owner2');
  assert.match(h.seen.at(-1).prompt, /补充空文件回归/);
  assert.equal((await h.act('owner', { action: 'schedule', id, jobs })).ok, false);
  assert.equal((await h.act('owner2', approve(id, r.review_id))).ok, false);
  const after = h.act('owner2', { action: 'schedule', id, jobs });
  await tick();
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM b_work_plans').get().n, 2);
  h.abort.abort();
  assert.equal((await after).ok, false);
});

test('证据不足可仅补验，不为已交付的作者制造额外轮次', async t => {
  const h = await fixture(t);
  const id = await h.start();
  const { review_id } = await round(h, id);
  const result = h.act('owner', { action: 'rework', id, review_id, jobs: [{ seat_id: 'qa', note: '验证换行符' }] });
  await tick();
  assert.deepEqual(h.seen.map(x => x.seat), ['owner', 'writer', 'reader', 'qa', 'qa']);
  assert.match(h.seen.at(-1).prompt, /验证换行符/);
  const second = await h.handIn('qa', { verdict: 'done' });
  assert.equal(ok(await result).review_id, second);
  ok(await h.act('owner', approve(id, second)));
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM b_attempts WHERE verdict='rejected'").get().n, 0);
});

test('自动绑定同时核对 DSH 父会话、转发来源、凭据、当前授权；重复投递不换人', async t => {
  const h = await fixture(t);
  const decision = h.act('lead', request);
  await tick();
  const deliver = (agent, senderSessionId, prompt = h.seen[0].prompt) => {
    h.events['agent/inbox/inserted']({ ...h.ctx(agent), message: {
      source: { kind: 'agent-message', senderSessionId, form: 'relay' },
      content: [{ type: 'text', text: prompt }],
    } });
  };
  const owner = () => h.db.prepare("SELECT child_session_id AS child FROM b_intents WHERE seat_id='owner'").get().child;
  deliver('reader', 'lead');
  deliver('owner', 'other');
  deliver('owner', 'lead', h.seen[0].prompt + 'x');
  assert.equal(owner(), null);
  deliver('owner', 'lead');
  deliver('owner', 'lead');
  deliver('owner2', 'lead');
  assert.equal(owner(), 'owner');
  const id = h.db.prepare('SELECT intent_id AS id FROM b_commissions').get().id;
  const result = h.act('owner', { action: 'schedule', id, jobs });
  await tick();
  deliver('writer', 'owner', h.seen[1].prompt);
  ok(await h.act('writer', { action: 'submit', id: 't-2', ...evidence }));
  deliver('reader', 'owner', h.seen[2].prompt);
  h.events['agent/disposed'](h.ctx('reader'));
  assert.match((await result).reason, /未交卷/);
  assert.equal(h.seen.length, 3);
  h.events['agent/disposed'](h.ctx('owner'));
  assert.match((await decision).reason, /未交卷/);
  deliver('owner', 'lead');
  assert.equal(h.db.prepare("SELECT session_id FROM b_seats WHERE seat_id='owner'").get().session_id, null);
  assert.match(h.db.prepare('SELECT last_error FROM b_intents WHERE id=?').get(id).last_error, /未交卷/);
  assert.equal(await h.bind('owner'), id);
});

test('核验期间被中断不得创建总单或发起会话', async t => {
  const h = await fixture(t);
  const decision = h.act('lead', request);
  h.abort.abort();
  assert.equal((await decision).ok, false);
  assert.deepEqual(h.seen, []);
  assert.equal(h.db.prepare('SELECT count(*) n FROM b_intents').get().n, 0);
});

test('交接时复查项目有效性，失效的派单不能占用负责人席位', async t => {
  const h = await fixture(t);
  const decision = h.act('lead', request);
  await tick();
  const { id, submit_token: token } = h.db.prepare('SELECT id, submit_token FROM b_intents').get();
  h.db.exec("UPDATE b_projects SET state='cancelled' WHERE project_id='p'");
  const bound = await h.org({ action: 'bind', id, token, seat_id: 'owner' }, 'owner');
  assert.equal(bound.ok, false);
  assert.equal(h.db.prepare('SELECT child_session_id FROM b_intents').get().child_session_id, null);
  h.abort.abort();
  assert.equal((await decision).ok, false);
});

test('收件绑定先于失败回执，按真实交付继续，不撤回已派任务', async t => {
  const h = await fixture(t);
  h.deliver = (seat, prompt, senderSessionId) => h.events['agent/inbox/inserted']({
    ...h.ctx(seat), message: { source: { kind: 'agent-message', senderSessionId }, content: [{ type: 'text', text: prompt }] },
  });
  h.fail = 'owner';
  const decision = h.act('lead', request);
  await tick();
  const parent = h.db.prepare('SELECT id, state, child_session_id FROM b_intents').get();
  assert.equal(parent.state, 'delegated');
  assert.equal(parent.child_session_id, 'owner');
  h.fail = 'reader';
  const scheduled = h.act('owner', { action: 'schedule', id: parent.id, jobs });
  await tick();
  const submit = (seat, id, extra) => h.act(seat, { action: 'submit', id, ...evidence, ...extra }).then(ok);
  await submit('writer', 't-2');
  await submit('reader', 't-3');
  await tick();
  await submit('qa', 't-4', { verdict: 'done' });
  const { review_id } = ok(await scheduled);
  ok(await h.act('owner', approve(parent.id, review_id)));
  ok(await decision);
  assert.deepEqual(h.seen.map(s => s.seat), ['owner', 'writer', 'reader', 'qa']);
});

for (const redo of [false, true]) {
  test(`独立复验逐条核实采用，${redo ? '复验换轮后不继承旧结论' : '负责人接收后才计为成功复用'}`, async t => {
    const h = await fixture(t);
    const { db, act, seen } = h;
    db.exec(`INSERT INTO b_learning_events
      (dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,created_at,eligible_at)
      VALUES ('source','elsewhere','writer','previous','prior',1,'submit',1,1)`);
    const event = db.prepare("SELECT * FROM b_learning_events WHERE dedup_key='source'").get();
    const lesson = addLesson(db, event, { title: '模块往返测试', situation: '模块往返', method: '同步核对输入输出',
      validation: '空行也须保持', limits: '适合无损导出', general: true });
    const stage = () => lessonStage(db, { id: lesson.id, seat_id: 'previous', source_intent: 'prior' }).stage;
    assert.ok(lesson.shared);
    const id = await h.start();
    const waiting = act('owner', { action: 'schedule', id, jobs });
    await tick();
    assert.match(seen.find(r => r.seat === 'writer').prompt, /同步核对输入输出/);
    const reader = await h.handIn('reader');
    const writer = await h.bind('writer');
    const use = { id: lesson.id, application: '逐行比较往返前后文本', ref: evidence.artifacts[0].ref };
    const check = { id: lesson.id, intent_id: writer, finding: 'confirmed', evidence: '混合连续空行，导出导入后逐行相同' };
    const submit = { action: 'submit', id: writer, lesson_uses: [use], ...evidence };
    assert.equal((await act('writer', { ...submit, lesson_checks: [check] })).ok, false);
    ok(await act('writer', submit));
    await tick();
    const qa = seen.find(r => r.seat === 'qa').prompt;
    assert.match(qa, /逐行比较往返前后文本/);
    assert.doesNotMatch(qa, /同步核对输入输出|elsewhere|previous/);
    const review = await h.bind('qa');
    const finding = { action: 'submit', id: review, ...evidence, verdict: 'done' };
    assert.equal((await act('qa', { ...finding, lesson_checks: [{ ...check, intent_id: reader }] })).ok, false);
    assert.equal((await act('qa', { ...finding, lesson_checks: [{ ...check, evidence: '' }] })).ok, false);
    ok(await act('qa', { ...finding, lesson_checks: [check] }));
    assert.equal(stage(), 'candidate');
    let { review_id } = ok(await waiting);
    if (redo) {
      const rework = act('owner', { action: 'rework', id, review_id, jobs: [{ seat_id: 'qa', note: '补测异常路径' }] });
      await tick();
      await h.handIn('qa', { verdict: 'done' });
      review_id = ok(await rework).review_id;
    }
    ok(await act('owner', approve(id, review_id)));
    ok(await h.decision);
    assert.equal(stage(), redo ? 'candidate' : 'reused');
    assert.equal(db.prepare('SELECT reviewer FROM b_lesson_uses').get().reviewer, redo ? null : 'review:' + review);
  });
}
