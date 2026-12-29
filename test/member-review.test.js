import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { addLesson } from '../src/lessons.js';
import { createTempDir } from './helpers/temp-dir.js';
import { channel } from './helpers/channel-host.js';

const candidate = {
  title: '多次点击只执行一次保存', situation: '用户连续触发同一保存入口', method: '在请求完成前禁用重复提交',
  validation: '模拟连续点击两次并核对调用次数', limits: '同一界面内的重复操作', general: false,
};
const result = '连续点击时只写入一次，单击正常';
const empty = { no_new_lesson: true, no_new_reason: '沿用已有的双击检查，没有额外发现', review_basis: '只写入一次' };

async function assignment(t, options = {}) {
  const x = await channel(t);
  const proposal = await x.propose(options);
  const grant = await x.board('confirm', { seq: proposal.seq, proposal_id: proposal.proposalId, work_directory: x.dir });
  assert.ok(grant.ok, grant.reason);
  const { id } = grant;
  const task = () => x.db.prepare('SELECT * FROM b_intents WHERE id=?').get(id);
  const worker = { agent: { session: { id: task().child_session_id, header: { origin: 'subagent' } } } };
  assert.ok((await x.org({ action: 'bind', id, token: task().submit_token, seat_id: 'peer' }, worker)).ok);
  const submit = args => x.intent({ action: 'submit', id, result, ...args }, worker);
  const checkpoint = () => x.intent({ action: 'checkpoint', id, note: '发现双击会重复写入，锁定后只写一次' }, worker);
  const rows = () => x.db.prepare('SELECT * FROM b_learning_events WHERE intent_id=? ORDER BY id').all(id);
  const status = () => x.action({ action: 'learning_status' });
  const receipts = async () => (await x.board('list')).items.filter(e => e.kind === 'receipt');
  return { ...x, id, worker, task, submit, checkpoint, rows, status, receipts };
}

test('v33 非空升级两次，既有私聊结论和旧交付证据不动，旧回顾不猜首次提交', () => {
  const path = join(createTempDir('mind-v34-'), 'old.db');
  const old = openIndex(path);
  old.exec(`ALTER TABLE b_learning_events DROP COLUMN execution_key;
    ALTER TABLE b_learning_events DROP COLUMN review_basis;
    ALTER TABLE b_learning_events DROP COLUMN review_prompts;
    INSERT INTO b_lead_messages VALUES (1,'first',1,'m','user','digest',2,3,'saved');
    INSERT INTO b_lead_memories VALUES ('lm_keep',1,'decision','只限此岗位的决定',3,NULL);
    INSERT INTO b_learning_events(dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,created_at,eligible_at,outcome,reviewed_at)
    VALUES('legacy','first','job','member','old',2,'submit',1,1,'member_empty',2);
    PRAGMA user_version=33`);
  old.close();
  for (let i = 0; i < 2; i++) {
    const db = openIndex(path);
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.deepEqual(Object.values(db.prepare('SELECT * FROM b_lead_memories').get()),
        ['lm_keep', 1, 'decision', '只限此岗位的决定', 3, null]);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM b_items').get().n, 0);
      assert.deepEqual(Object.values(db.prepare('SELECT outcome,reviewed_at,execution_key,review_prompts,review_basis FROM b_learning_events').get()),
        ['member_empty', 2, null, null, null]);
    } finally { db.close(); }
  }
});

test('成员交卷覆盖本人进展，不采集工具事件，后续群反馈独立留证', async t => {
  const x = await assignment(t);
  const emit = (type, data, seq) => x.emitAll('session/event', x.worker.agent.session, { type, data, seq });
  emit('assistant/message', { message: { content: [{ type: 'tool-call', id: 'call', name: 'bash', arguments: '{"command":"node --test"}' }] } }, 1);
  emit('tool/result', { message: { source: { callId: 'call' } } }, 2);
  emit('tool/result', { message: { isError: true, source: { callId: 'call' }, content: [{ text: 'PRIVATE' }] } }, 3);
  assert.deepEqual(x.rows(), []);
  assert.ok((await x.checkpoint()).created);
  const saved = await x.submit({ lesson: candidate });
  assert.ok(saved.ok, saved.reason);
  assert.deepEqual(saved.review, { outcome: 'lesson', prompts: 0, covered: 1 });
  assert.equal((await x.receipts()).length, 1);
  emit('turn/end', { reason: { kind: 'completed' } }, 3);
  assert.deepEqual(x.rows().map(r => [r.kind, r.outcome]), [
    ['checkpoint','member_covered'], ['submit','member_lesson'],
  ]);
  assert.ok(x.rows().every(r => r.reviewed_at && r.execution_key && !r.run_id));
  assert.equal(x.rows().at(-1).review_basis, saved.lesson.id);
  const status = await x.status();
  assert.equal(status.reviews[0].review_prompts, 0);
  assert.equal('pending' in status, false);
  assert.deepEqual(status.history, []);
  const ref = (await x.receipts())[0];
  assert.ok((await x.board('post', { body: '键盘和点击同时触发时仍重复', reply_to_seq: ref.seq, silent: true })).ok);
  const feedback = (await x.status()).evidence;
  assert.deepEqual(feedback.map(e => [e.kind, e.text]), [['feedback', '键盘和点击同时触发时仍重复']]);
  assert.ok(!Object.hasOwn(feedback[0], 'result'));
  assert.equal(x.rows().at(-1).reviewed_at, null);
});

test('裸交、空声明、虚构引用、含敏感内容的理由和无效投稿均回滚，补交只产生一份回执', async t => {
  const x = await assignment(t);
  assert.ok((await x.checkpoint()).ok);
  const invalid = [
    { memberReview: false, reviewed: true, callerIsLead: true }, { no_new_lesson: true },
    { ...empty, review_basis: '实际未运行过' }, { ...empty, no_new_reason: '私聊账号不应带进工作记录' },
    { ...empty, lesson: { title: '缺失字段' } },
    { lesson: { ...candidate, related_id: 'exp-unknown', relation: 'same' } },
  ];
  for (const [i, args] of invalid.entries()) {
    const rejected = await x.submit(args);
    assert.equal(rejected.ok, false);
    assert.ok(rejected.reviewRequired, rejected.reason);
    assert.equal(rejected.prompts, i + 1);
    assert.equal(x.task().state, 'delegated');
    assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_attempts').get().n, 0);
    assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_lessons').get().n, 0);
    assert.deepEqual(x.rows().map(r => r.kind), ['checkpoint','review_due']);
    assert.equal((await x.receipts()).length, 0);
  }
  assert.equal((await x.status()).gaps.length, 1);
  assert.doesNotMatch(JSON.stringify(x.rows()), /私聊账号|实际未运行过/);
  const success = await x.submit(empty);
  assert.ok(success.ok, success.reason);
  assert.equal(success.attempt, 1);
  assert.deepEqual(success.review, { outcome: 'empty', prompts: invalid.length, covered: 2 });
  const event = x.rows().at(-1);
  const { start, length } = JSON.parse(event.review_basis);
  assert.equal(result.slice(start, start + length), empty.review_basis);
  assert.equal(event.detail, empty.no_new_reason);
  assert.equal((await x.status()).gaps.length, 0);
  assert.equal((await x.status()).reviews[0].review_prompts, invalid.length);
  assert.equal((await x.receipts()).length, 1);
  assert.equal((await x.submit(empty)).ok, false);
});

test('零产出也能首次完成，关闭新经验分享不影响本人回顾，结论和依据都不进入群回执', async t => {
  const x = await assignment(t);
  assert.ok((await x.action({ action: 'learning_sharing', sharing: false })).ok);
  const submitted = await x.submit(empty);
  assert.deepEqual(submitted.review, { outcome: 'empty', prompts: 0, covered: 0 });
  assert.equal(x.rows()[0].outcome, 'member_empty');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_lessons').get().n, 0);
  assert.equal((await x.receipts())[0].body, result);
  assert.ok(!JSON.stringify(await x.receipts()).includes(empty.no_new_reason));
  assert.equal((await x.status()).reviews[0].reason, empty.no_new_reason);
  assert.equal((await x.status()).sharing, false);
});

test('执行会话中断后保留一笔缺口，清绑定前核对身份，不重唤原成员', async t => {
  const x = await assignment(t);
  const before = x.subagentCalls.starts.length;
  x.emitAll('agent/disposed', x.worker);
  x.emitAll('agent/disposed', x.worker);
  assert.equal(x.task().state, 'delegated');
  assert.deepEqual(x.rows().map(e => [e.kind, e.reviewed_at]), [['review_due',null]]);
  assert.equal((await x.status()).gaps.length, 1);
  assert.equal(x.subagentCalls.starts.length, before);
});

test('同工单同轮旧会话的缺口及无身份的旧进展不能被当前会话签收', async t => {
  const x = await assignment(t);
  const insert = x.db.prepare(`INSERT INTO b_learning_events
    (dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,created_at,eligible_at,execution_key)
    VALUES(?,'fixture','planner','peer',?,1,?,1,1,?)`);
  insert.run('old-gap', x.id, 'review_due', 'earlier');
  insert.run('old-note', x.id, 'checkpoint', null);
  const saved = await x.submit(empty);
  assert.equal(saved.review.prompts, 0);
  assert.equal(saved.review.covered, 0);
  assert.deepEqual(x.rows().slice(0, 2).map(r => r.reviewed_at), [null,null]);
});

test('执行指针不能代替活跃绑定，群发言身份也不能管项目岗位记忆', async t => {
  const x = await assignment(t);
  const note = { kind: 'fact', scope: 'project_post', title: '本项目保留历史保存记录',
    sourceType: 'verified', evidence: '记录存在', ifWrong: '历史记录不会保留', supports: [] };
  const saved = await x.tools.remember.execute(note, x.worker);
  assert.ok(saved.ok, saved.reason);
  const call = (tool, args) => x.tools[tool].execute(args, x.child);
  assert.equal((await call('recall', { mode: 'project_post', ids: [saved.id] })).ok, false);
  assert.deepEqual((await call('recall', { ids: [saved.id] })).items, []);
  assert.equal((await call('remember', note)).ok, false);
  assert.equal((await call('correct', { ...note, id: saved.id })).ok, false);
  assert.equal((await call('forget', { id: saved.id })).ok, false);
  assert.equal((await call('promote', { op: 'review' })).ok, false);
  x.db.prepare('UPDATE b_seats SET session_id=NULL WHERE seat_id=?').run('peer');
  const unbound = await x.submit({ ...empty, token: x.task().submit_token });
  assert.equal(unbound.ok, false);
  assert.match(unbound.reason, /org bind/);
  assert.equal((await x.receipts()).length, 0);
  assert.equal((await x.org({ action: 'bind', id: x.id, token: x.task().submit_token, seat_id: 'peer' }, x.worker)).ok, true);
  assert.equal((await x.submit(empty)).review.prompts, 0);
});

test('旧手动、试跑和配置入口均停用，旧模型配置不影响交卷，修改分享只保留分享字段', async t => {
  const x = await assignment(t);
  const legacy = JSON.stringify({ enabled: true, provider: 'fixture', model: 'fake', sharing: false });
  x.db.prepare("INSERT OR REPLACE INTO b_mind_settings(key,value,updated_at) VALUES('learning.v1',?,1)").run(legacy);
  const settings = () => x.db.prepare("SELECT value FROM b_mind_settings WHERE key='learning.v1'").get().value;
  for (const action of ['learning_run','learning_sample','learning_config']) {
    assert.equal((await x.action({ action, enabled: true, sharing: true })).ok, false);
  }
  assert.equal(settings(), legacy);
  assert.deepEqual(await x.status(), { ok: true, action: 'learning_status', sharing: false, reviews: [], gaps: [], evidence: [], history: [] });
  await x.checkpoint();
  const saved = await x.submit({ lesson: { ...candidate, general: true } });
  assert.ok(saved.ok && !saved.lesson.shared);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_learning_runs').get().n, 0);
  assert.equal(settings(), legacy);
  assert.ok((await x.action({ action: 'learning_sharing', sharing: true })).ok);
  assert.deepEqual(JSON.parse(settings()), { sharing: true });
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_lessons').get().n, 1);
  assert.ok(x.rows().every(e => e.reviewed_at));
});

test('原群交付约束收件人，成员可提交限本项目的推演依据，不自动扩展分享或改写群回执', async t => {
  const x = await assignment(t, { title: '检查按钮禁用时机', write_scope: '只读推演',
    criteria: '只向原群交付两次点击的顺序及结论，经验仅限项目内使用' });
  const prompt = x.subagentCalls.starts.at(-1).prompt[0].text;
  assert.match(prompt, /原项目群交付.*禁止用 send_message/);
  assert.match(prompt, /交付去向.*记录权限.*不授权外传.*限制分享/);
  const validation = '假设请求在第二次点击后才完成，逐次对照两种策略下的请求次数';
  const body = '推演先点击两次再完成，发送前禁用仅触发一次，完成后禁用触发两次。未操作界面。';
  const submitted = await x.submit({ result: body, lesson: { ...candidate, validation, general: true } });
  assert.ok(submitted.ok, submitted.reason);
  assert.deepEqual(submitted.review, { outcome: 'lesson', prompts: 0, covered: 0 });
  assert.equal(submitted.lesson.shared, false);
  const stored = x.db.prepare('SELECT validation,visibility FROM b_lessons WHERE id=?').get(submitted.lesson.id);
  assert.deepEqual([stored.validation, stored.visibility], [validation, 'project']);
  assert.deepEqual((await x.receipts()).map(r => r.body), [body]);
});

test('明确禁止记录时允许交付，拒绝绑定经验或写入回顾材料', async t => {
  const x = await assignment(t, { criteria: '检查重复点击，请勿记录' });
  assert.doesNotMatch(x.subagentCalls.starts.at(-1).prompt[0].text, /lesson_uses|intent checkpoint|no_new_reason/);
  assert.equal((await x.tools.recall.execute({ mode: 'lessons', query: '点击' }, x.worker)).ok, false);
  assert.equal((await x.checkpoint()).ok, false);
  const submitted = await x.submit({ lesson: candidate });
  assert.ok(submitted.ok && submitted.lessonSkipped);
  assert.equal(submitted.review, undefined);
  assert.deepEqual(x.rows(), []);
  assert.equal((await x.receipts()).length, 1);
});

test('限制分享或发现可复现的误判时提醒一次，复核后仍允许无新增', async t => {
  const x = await assignment(t);
  const local = { ...empty, no_new_reason: '因为只限本项目使用，不能跨项目分享' };
  const first = await x.submit(local);
  assert.ok(!first.ok && first.reviewRequired && first.prompts === 1);
  assert.match(first.reason, /本项目同岗.*general=false.*无新增/);
  assert.equal((await x.receipts()).length, 0);
  assert.deepEqual((await x.submit(local)).review, { outcome: 'empty', prompts: 1, covered: 1 });
  assert.equal((await x.receipts()).length, 1);
});

test('反例与修正被写在交付里时可当轮补交经验，不重复创建工单轮次或回执', async t => {
  const x = await assignment(t);
  const body = '重复点击在首个请求完成前会误放行，改为提交前锁定后只写入一次';
  const first = await x.submit({ ...empty, result: body });
  assert.ok(first.reviewRequired);
  assert.equal(x.task().state, 'delegated');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_attempts').get().n, 0);
  const last = await x.submit({ result: body, lesson: candidate });
  assert.deepEqual(last.review, { outcome: 'lesson', prompts: 1, covered: 1 });
  assert.deepEqual((await x.receipts()).map(e => e.body), [body]);
});

function seed(x, project = 'fixture', post = 'planner') {
  const source = x.db.prepare(`INSERT INTO b_learning_events
    (dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,created_at,eligible_at)
    VALUES(?,?,?,'other','source',1,'submit',1,1) RETURNING *`).get(project + post, project, post);
  return addLesson(x.db, source, candidate).id;
}

test('只查同岗经验需要真实绑定。只记查阅结果，不存检索词或正文，不把命中算作采用', async t => {
  const x = await assignment(t);
  const id = seed(x);
  seed(x, 'other');
  seed(x, 'fixture', 'other');
  const lookup = (args = {}, ctx = x.worker) => x.tools.recall.execute({ mode: 'lessons', query: '连续触发', ...args }, ctx);
  for (const ctx of [x.exec, x.child]) assert.equal((await lookup({}, ctx)).ok, false);
  for (const args of [{ query: '   ' }, { ids: [id] }, { member: 'other' }, { projectId: 'other' },
    { projects: ['fixture'] }, { cross_seat: true }]) assert.equal((await lookup(args)).ok, false);
  assert.deepEqual(x.rows(), []);
  const miss = await lookup({ query: '稀有条目PRIVATE' });
  assert.ok(miss.ok);
  assert.deepEqual(miss.lessons, []);
  assert.deepEqual(x.rows().map(e => e.detail), ['miss']);
  const hits = await lookup();
  assert.ok(hits.ok);
  assert.deepEqual(hits.items, []);
  assert.equal(hits.mode, 'lessons');
  assert.deepEqual(hits.lessons.map(e => [e.id, e.method]), [[id, candidate.method]]);
  await lookup({ query: '无关内容PRIVATE' });
  assert.deepEqual(x.rows().map(e => [e.kind,e.detail]), [['lookup','hit']]);
  assert.doesNotMatch(JSON.stringify(x.rows()), /PRIVATE|连续触发|禁用重复提交/);
  assert.deepEqual((await x.submit(empty)).review, { outcome: 'empty', prompts: 0, covered: 1 });
  const entry = (await x.status()).reviews[0];
  assert.equal(entry.lookup, 'hit');
  assert.equal(entry.adopted, 0);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_lesson_uses').get().n, 0);
  assert.equal((await lookup()).ok, false);
});

test('查阅后明确登记采用和产物，无须重复投稿，核验仍需独立证据', async t => {
  const x = await assignment(t);
  const id = seed(x);
  assert.ok((await x.tools.recall.execute({ mode: 'lessons', query: id }, x.worker)).ok);
  const submitted = await x.submit({ result: '参照对照组修正误判，检查连续点击、单击均通过',
    lesson_uses: [{ id, application: '请求等待时禁用提交按钮并核对次数', ref: 'test.js' }],
    artifacts: [{ kind: 'test', ref: 'test.js' }], no_new_lesson: true });
  assert.ok(submitted.ok, submitted.reason);
  const review = (await x.status()).reviews[0];
  assert.deepEqual([review.lookup,review.adopted,review.outcome], ['hit',1,'member_empty']);
  assert.equal(x.db.prepare('SELECT finding FROM b_lesson_uses').get().finding, null);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_lessons').get().n, 1);
});

test('只填采用时提醒保留原登记、补齐回顾。重交无需重复投稿或编造新理由', async t => {
  const x = await assignment(t);
  const id = seed(x);
  const info = { lesson_uses: [{ id, application: '按原方案对照单击与连续点击的写入次数', ref: 'click.spec.js' }],
    artifacts: [{ kind: 'test', ref: 'click.spec.js' }] };
  const first = await x.submit(info);
  assert.ok(first.reviewRequired);
  assert.match(first.reason, /保留.*lesson_uses.*仅沿用.*no_new_lesson=true/);
  const uses = () => x.db.prepare('SELECT COUNT(*) n FROM b_lesson_uses').get().n;
  assert.equal(uses(), 0);
  assert.equal((await x.receipts()).length, 0);
  const last = await x.submit({ ...info, no_new_lesson: true });
  assert.deepEqual(last.review, { outcome: 'empty', prompts: 1, covered: 1 });
  assert.equal(uses(), 1);
  assert.equal((await x.receipts()).length, 1);
  assert.equal((await x.status()).reviews[0].adopted, 1);
});

test('格式补交不会用掉发现反例后的唯一提醒，仍可复核为无新增', async t => {
  const x = await assignment(t);
  const info = { result: '方案会误判空字段。最小修改是区分空值和零。',
    no_new_lesson: true, no_new_reason: '静态推演的结论已完整写入交付文件', review_basis: '并未出现的短语' };
  const invalid = await x.submit(info);
  assert.ok(invalid.reviewRequired && invalid.prompts === 1);
  assert.match(invalid.reason, /逐字引用/);
  info.review_basis = '方案会误判空字段';
  const next = await x.submit(info);
  assert.ok(next.reviewRequired && next.prompts === 2);
  assert.match(next.reason, /交付文件不会自动随单提供.*静态推演/);
  assert.deepEqual(x.rows().map(e => [e.kind, e.detail]), [['review_due','reconsider']]);
  assert.equal((await x.receipts()).length, 0);
  info.no_new_reason = '复核后确认原岗位规范已覆盖空值与零的区别';
  assert.deepEqual((await x.submit(info)).review, { outcome: 'empty', prompts: 2, covered: 1 });
  assert.equal((await x.receipts()).length, 1);
});

test('岗位暂无经验时说明首份经验如何留存，普通核对不触发额外回顾', async t => {
  const x = await assignment(t);
  assert.match(x.subagentCalls.starts.at(-1).prompt[0].text, /本岗暂无可见经验.*误判.*改法.*正反对照/);
  const submit = await x.submit({ ...empty, no_new_reason: '仅按已有操作核对，结果已写入交付文件' });
  assert.deepEqual(submit.review, { outcome: 'empty', prompts: 0, covered: 0 });
});

test('可复用改法与纯推演理由值得复核，分别保存不应误判为别保存', async t => {
  const x = await assignment(t);
  const first = await x.submit({ result: '改法是取消全局去重，按操作对象分别保存，原方案会丢数据。', no_new_lesson: true,
    no_new_reason: '这次属于静态推演，没有执行程序', review_basis: '取消全局去重' });
  assert.ok(first.reviewRequired);
  assert.match(first.reason, /更换样本.*lesson/);
  assert.ok((await x.submit({ lesson: candidate })).ok);
});

test('误收与误拒的正反对照值得回看，不能自动替成员投稿', async t => {
  const x = await assignment(t);
  const first = await x.submit({ result: '方案甲误收重复请求，方案乙误拒正常点击，修正后逐用户判断。', no_new_lesson: true,
    no_new_reason: '申请只交付本次检查结果，无需再做其他处理', review_basis: '方案甲误收重复请求' });
  assert.ok(first.reviewRequired);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_lessons').get().n, 0);
});

test('单次纸面推演或已写入报告不单独触发再次回顾', async t => {
  const x = await assignment(t);
  const done = await x.submit({ ...empty, no_new_reason: '按现有对照表只读核对，状态已写入报告' });
  assert.deepEqual(done.review, { outcome: 'empty', prompts: 0, covered: 0 });
});
