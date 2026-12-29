import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { createLearningQueue } from '../src/learning-queue.js';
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
  const route = { provider: 'fixture', model: 'sample' };
  const calls = [];
  const model = { preferred: () => route, routes: () => [route],
    review: async req => { calls.push(req); return { lessons: [] }; } };
  const queue = createLearningQueue(x.db, model, { now: () => Date.now() + 7200000 });
  t.after(() => queue.stop());
  return { ...x, id, worker, task, submit, checkpoint, rows, status, receipts, model, queue, calls };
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

test('首次交卷主动贡献，进展和测试一起回顾，后台不重复读，后续新证据仍可补查', async t => {
  const x = await assignment(t);
  const emit = (type, data, seq) => x.emitAll('session/event', x.worker.agent.session, { type, data, seq });
  emit('assistant/message', { message: { content: [{ type: 'tool-call', id: 'call', name: 'bash', arguments: '{"command":"node --test"}' }] } }, 1);
  emit('tool/result', { message: { source: { callId: 'call' } } }, 2);
  assert.ok((await x.checkpoint()).created);
  assert.equal((await x.queue.run()).ok, false);
  const saved = await x.submit({ lesson: candidate });
  assert.ok(saved.ok, saved.reason);
  assert.deepEqual(saved.review, { outcome: 'lesson', prompts: 0, covered: 2 });
  assert.equal((await x.receipts()).length, 1);
  emit('turn/end', { reason: { kind: 'completed' } }, 3);
  assert.deepEqual(x.rows().map(r => [r.kind, r.outcome]), [
    ['tool_ok','member_covered'], ['checkpoint','member_covered'], ['submit','member_lesson'],
  ]);
  assert.ok(x.rows().every(r => r.reviewed_at && r.execution_key && !r.run_id));
  assert.equal(x.rows().at(-1).review_basis, saved.lesson.id);
  const status = await x.status();
  assert.equal(status.reviews[0].review_prompts, 0);
  assert.equal(status.pending, 0);
  assert.equal((await x.queue.run(true)).ok, false);
  assert.equal(x.calls.length, 0);
  const ref = (await x.receipts())[0];
  assert.ok((await x.board('post', { body: '键盘和点击同时触发时仍重复', reply_to_seq: ref.seq, silent: true })).ok);
  assert.ok((await x.queue.run(true)).ok);
  assert.equal(x.calls.length, 1);
  assert.deepEqual(x.calls[0].records.map(r => r.kind), ['feedback']);
  assert.ok(!Object.hasOwn(x.calls[0].records[0], 'result'));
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
  assert.equal((await x.queue.run(true)).ok, false);
  assert.equal(x.calls.length, 0);
});

test('零产出也能首次完成，暂停自动整理不影响本人回顾，结论和依据都不进入群回执', async t => {
  const x = await assignment(t);
  assert.ok((await x.action({ action: 'learning_config', enabled: false })).ok);
  const submitted = await x.submit(empty);
  assert.deepEqual(submitted.review, { outcome: 'empty', prompts: 0, covered: 0 });
  assert.equal(x.rows()[0].outcome, 'member_empty');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_lessons').get().n, 0);
  assert.equal((await x.receipts())[0].body, result);
  assert.ok(!JSON.stringify(await x.receipts()).includes(empty.no_new_reason));
  assert.equal((await x.status()).reviews[0].reason, empty.no_new_reason);
  assert.equal((await x.status()).pending, 0);
  assert.equal(x.calls.length, 0);
});

test('执行会话中断后保留一笔缺口，清绑定前核对身份，不重唤原成员', async t => {
  const x = await assignment(t);
  const before = x.subagentCalls.starts.length;
  x.emitAll('agent/disposed', x.worker);
  x.emitAll('agent/disposed', x.worker);
  assert.equal(x.task().state, 'delegated');
  assert.deepEqual(x.rows().map(e => [e.kind, e.reviewed_at]), [['review_due',null]]);
  assert.equal((await x.status()).gaps.length, 1);
  assert.equal((await x.status()).pending, 0);
  assert.equal((await x.queue.run(true)).ok, false);
  assert.equal(x.calls.length, 0);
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

test('手动整理进行中本人先交卷，迟到的后台结果失效，不重复贡献', async t => {
  const x = await assignment(t);
  await x.checkpoint();
  let finish;
  x.model.review = ({ records }) => new Promise(resolve => {
    finish = () => resolve({ lessons: [{ ...candidate, event: records[0].id, basis: '双击会重复' }] });
  });
  const running = x.queue.run(true);
  const saved = await x.submit({ lesson: candidate });
  assert.ok(saved.ok, saved.reason);
  finish();
  assert.equal((await running).ok, false);
  assert.equal(x.db.prepare('SELECT status FROM b_learning_runs').get().status, 'cancelled');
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
  const submitted = await x.submit({ result: body, lesson: { ...candidate, validation } });
  assert.ok(submitted.ok, submitted.reason);
  assert.deepEqual(submitted.review, { outcome: 'lesson', prompts: 0, covered: 0 });
  assert.equal(submitted.lesson.shared, false);
  const stored = x.db.prepare('SELECT validation,visibility FROM b_lessons WHERE id=?').get(submitted.lesson.id);
  assert.deepEqual([stored.validation, stored.visibility], [validation, 'project']);
  assert.deepEqual((await x.receipts()).map(r => r.body), [body]);
  assert.equal((await x.queue.run(true)).ok, false);
  assert.equal(x.calls.length, 0);
});

test('明确禁止记录时允许交付，拒绝绑定经验或写入回顾材料', async t => {
  const x = await assignment(t, { criteria: '检查重复点击，请勿记录' });
  const submitted = await x.submit({ lesson: candidate });
  assert.ok(submitted.ok && submitted.lessonSkipped);
  assert.equal(submitted.review, undefined);
  assert.deepEqual(x.rows(), []);
  assert.equal((await x.receipts()).length, 1);
});
