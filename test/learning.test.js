import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openIndex, withTransaction } from '../src/db.js';
import { openSeat } from '../src/org.js';
import { openIntent, delegateIntent, submitIntent, closeIntent, getIntent } from '../src/intents.js';
import { bindOrder } from '../src/commission-scope.js';
import { appendDiscussionInTx } from '../src/discussion-store.js';
import { createWorkObserver, checkpoint, safeExcerpt } from '../src/work-events.js';
import { createLearningModel } from '../src/host/learning.js';
import { createLearningQueue } from '../src/learning-queue.js';
import { saveLearningConfig } from '../src/learning-policy.js';
import { addLesson, workerLessons } from '../src/lessons.js';
import { executeBoardAction } from '../src/board-actions.js';
import { createTempDir } from './helpers/temp-dir.js';

const route = { provider: 'fixture', model: 'small' };
const lesson = {
  title: '群聊交付核对收件人', situation: '群聊派单有多个消息出口', method: '分别检查所有收件箱的投递记录',
  validation: '目标群收到一次，其他收件箱保持不变', limits: '核对所有通知渠道', general: true,
};
const makeReply = records => {
  const event = records.find(r => r.result || r.note);
  return { lessons: [{ ...lesson, event: event.id, basis: (event.note || event.result).slice(0, 6) }] };
};
function fixture(t, options = {}) {
  const db = openIndex(options.path ?? ':memory:');
  t.after(() => { if (db.isOpen) db.close(); });
  const calls = [];
  const clock = { time: Date.now() };
  const model = {
    preferred: () => route, routes: () => [route],
    review: async req => { calls.push(req); return makeReply(req.records); },
  };
  const queue = createLearningQueue(db, model, { now: () => clock.time });
  const actor = { boardOwner: true, agent: { session: { id: 'board', header: {} } } };
  const act = (action, args = {}) => executeBoardAction(db, { action: 'learning_' + action, ...args }, actor, { learning: queue });
  return { db, calls, clock, model, queue, act };
}

async function task(db, seat = 'author', project = 'alpha', post = 'dev') {
  if (!db.prepare('SELECT seat_id FROM b_seats WHERE seat_id=?').get(seat)) {
    openSeat(db, { seat_id: seat, post_id: post, project_id: project });
  }
  const { id } = openIntent(db, { callerIsLead: true, title: '检查群聊交付', criteria: '只送给指定收件人' });
  const session = 'worker-' + id;
  let prompt;
  const r = await delegateIntent(db, { callerIsLead: true, id, seatId: seat,
    delegate: async v => { prompt = v.prompt; return { ok: true }; } });
  assert.ok(r.ok, r.reason);
  const token = db.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(id).submit_token;
  bindOrder(db, { id, token, seat_id: seat }, session, 'root');
  return {
    id, session, prompt,
    submit: (options = {}) => submitIntent(db, {
      id, result: '确认群聊交付无重复，额外通知已隔离', callerSessionId: session,
      artifacts: [{ ref: 'receipt-check', kind: 'test' }], ...options,
    }),
    close: (options = {}) => closeIntent(db, { id, callerIsLead: true, callerSessionId: 'root', verdict: 'done', ...options }),
  };
}
const events = db => db.prepare('SELECT * FROM b_learning_events ORDER BY id').all();
const use = id => ({ id, application: '额外检查其他收件箱', ref: 'receipt-check' });
const check = id => ({ id, finding: 'confirmed', evidence: '并行发送两次相同事件，目标仅有一条，其他收件箱均为空' });

test('在途记录先于交卷，严格绑定；不读主会话、消息和工具原文；宿主事件按序号去重', async t => {
  const { db, calls, queue } = fixture(t);
  const a = await task(db);
  const observer = createWorkObserver(db);
  const send = origin => {
    const session = { id: a.session, header: { origin } };
    observer.note(session, { type: 'user/message', seq: 1, data: { text: 'PRIVATE' } });
    observer.note(session, { type: 'assistant/message', seq: 2, data: { message: { content: [
      { type: 'text', text: 'PRIVATE' }, { type: 'tool-call', name: 'bash', id: 'c', arguments: '{"command":"npm test PRIVATE"}' },
    ] } } });
    observer.note(session, { type: 'tool/result', seq: 3, data: { message: {
      isError: true, source: { callId: 'c' }, content: [{ text: 'PRIVATE' }],
    } } });
  };
  send('chat');
  assert.equal(events(db).length, 0);
  send('subagent'); send('subagent');
  assert.deepEqual(events(db).map(e => e.kind), ['tool_error']);
  assert.equal(checkpoint(db, 'other', a.id, '无权报告').ok, false);
  assert.equal(checkpoint(db, a.session, a.id, 'token=BAD').ok, false);
  assert.equal(checkpoint(db, a.session, a.id, '收件人核对未通过，调整为限定来源群').created, true);
  assert.equal(checkpoint(db, a.session, a.id, '收件人核对未通过，调整为限定来源群').created, false);
  assert.equal((await queue.run()).ok, false);
  assert.equal((await queue.run(true)).added, 1);
  assert.doesNotMatch(JSON.stringify([events(db),calls]), /PRIVATE/);
  assert.equal(getIntent(db, a.id, { callerIsLead: true }).state, 'delegated');
  assert.equal((await queue.run(true)).ok, false);
  assert.equal(calls.length, 1);
});

test('跨项目只给同岗位脱敏做法，召回、采用、验收、独立核验逐项区分，反例暂停且可撤回', async t => {
  const { db, act, calls } = fixture(t);
  const a = await task(db);
  const { lesson: { id, shared } } = a.submit({ lesson });
  assert.ok(shared);
  assert.equal(calls.length, 0);
  a.close();
  const b = await task(db, 'beta-agent', 'beta');
  const c = await task(db, 'designer', 'gamma', 'design');
  assert.match(b.prompt, /群聊交付核对收件人/);
  assert.doesNotMatch(c.prompt, /群聊交付核对收件人/);
  const suggestions = workerLessons(db, b.session, '交付');
  assert.doesNotMatch(JSON.stringify(suggestions), /alpha|author|receipt-check/);
  assert.equal(suggestions.lessons[0].stage, 'candidate');
  assert.equal((await act('detail', { id })).uses.length, 0);
  assert.throws(() => b.submit({ lessonUses: [{ ...use(id), ref: 'fake' }] }), /交付物/);
  assert.throws(() => c.submit({ lessonUses: [use(id)] }), /不可用/);
  assert.equal(b.submit({ lessonUses: [use(id)] }).attempt, 1);
  assert.equal((await act('detail', { id })).lesson.applied, 1);
  assert.equal((await act('check', { ...check(id), intent_id: b.id, attempt: 1 })).ok, false);
  assert.equal(b.close().ok, true);
  assert.equal((await act('detail', { id })).lesson.reuseSeats, 0);
  const evidence = { ...check(id), intent_id: b.id, attempt: 1 };
  const res = await act('check', evidence);
  assert.equal(res.lesson.stage, 'reused');
  assert.equal((await act('check', evidence)).ok, false);
  const d = await task(db, 'second', 'gamma');
  d.submit({ lessonUses: [use(id)] });
  assert.equal(d.close({ lessonChecks: [check(id)] }).ok, true);
  let row = (await act('detail', { id })).lesson;
  assert.equal(row.stage, 'mature');
  const archived = await act('decide', { id, updatedAt: row.updated_at, decision: 'publish' });
  assert.ok(archived.ok, archived.reason);
  assert.equal(db.prepare('SELECT scope_id FROM b_items WHERE id=?').get(archived.itemId).scope_id, 'dev');
  const e = await task(db, 'third', 'delta');
  e.submit({ lessonUses: [use(id)] });
  assert.throws(() => e.close({ verdict: 'rejected', note: '未通过', lessonChecks: [check(id)] }), /不能确认/);
  e.close({ verdict: 'rejected', note: '跨设备有额外通知', lessonChecks: [{ ...check(id), finding: 'counterexample' }] });
  const f = await task(db, 'fourth', 'delta');
  assert.deepEqual(workerLessons(db, f.session, '群聊'), {});
  assert.equal((await act('decide', { id, updatedAt: row.updated_at, decision: 'local' })).ok, false);
  row = (await act('list', { filter: 'disputed' })).entries[0];
  assert.equal(row.stage, 'disputed');
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id=?').get(archived.itemId).state, 'retired');
  assert.ok((await act('decide', { id, updatedAt: row.updated_at, decision: 'withdraw' })).ok);
  assert.equal((await act('list')).entries.length, 0);
});

test('源工单的作者自己复验不算他人复用；缺少资料、越权和重复验收均不能变更结果', async t => {
  const { db, act, queue } = fixture(t);
  const a = await task(db);
  const id = a.submit({ lesson }).lesson.id;
  a.close();
  const b = await task(db);
  b.submit({ lessonUses: [use(id)] });
  assert.throws(() => b.close({ lessonChecks: [{ ...check(id), evidence: '' }] }));
  assert.equal(getIntent(db, b.id, { callerIsLead: true }).state, 'submitted');
  b.close({ lessonChecks: [check(id)] });
  assert.equal((await act('detail', { id })).lesson.stage, 'verified');
  for (const context of [
    { agent: { session: { id: 'root', header: {} } } },
    { boardOwner: true, agent: { session: { id: 'child', header: { origin: 'subagent' } } } },
  ]) {
    assert.equal((await executeBoardAction(db, { action: 'learning_list' }, context, { learning: queue })).ok, false);
  }
});

test('带项目名不跨项目，敏感内容不进候选，错误经验格式不能影响正常提交', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const r = a.submit({ lesson: { ...lesson, title: 'alpha 交付' } });
  assert.equal(r.lesson.shared, false);
  const b = await task(db, 'colleague');
  const c = await task(db, 'outside', 'beta');
  assert.ok(workerLessons(db, b.session, '交付').lessons);
  assert.deepEqual(workerLessons(db, c.session, '交付'), {});
  const secret = c.submit({ lesson: { ...lesson, method: 'api_key=test' } });
  assert.equal(secret.ok, true);
  assert.equal(secret.lessonSkipped, true);
  const [row] = (await act('list')).entries;
  assert.equal((await act('decide', { id: row.id, updatedAt: row.updated_at, decision: 'publish' })).ok, false);
});

test('后台回顾无有效依据则整批回滚，失败可重试，零候选也是成功；新记录不被旧批次覆盖', async t => {
  const { db, calls, clock, queue, model } = fixture(t);
  const a = await task(db);
  a.submit();
  clock.time += 600_000;
  const orig = model.review;
  model.review = async req => ({ lessons: [...makeReply(req.records).lessons, { ...lesson, event: 999, basis: '没有这句话' }] });
  assert.match((await queue.run()).reason, /来源/);
  assert.equal(db.prepare('SELECT count(*) n FROM b_lessons').get().n, 0);
  assert.equal(events(db)[0].reviewed_at, null);
  assert.equal((await queue.run()).ok, false);
  let resolve;
  model.review = () => new Promise(r => { resolve = r; });
  const work = queue.run(true);
  assert.equal((await queue.run(true)).ok, false);
  assert.equal((await createLearningQueue(db, model).run(true)).ok, false);
  a.close();
  resolve({ lessons: [] });
  assert.equal((await work).added, 0);
  assert.equal(events(db)[1].reviewed_at, null);
  model.review = orig;
  assert.equal((await queue.run(true)).added, 1);
  assert.equal(calls.length, 1);
  assert.ok(events(db).every(e => e.reviewed_at));
});

test('真实批次形状通过宿主流式接口，只发新工作材料；不携带会话、工具、推理内容', async t => {
  const { db } = fixture(t);
  const a = await task(db);
  a.submit();
  let requests = 0;
  const service = createLearningModel(name => ({
    agentDefaultModel: { currentSelection: () => route },
    llm: { async prepareCall(config, signal) {
      assert.equal(signal.aborted, false);
      assert.deepEqual(config, { ...route, maxTokens: 1800 });
      return { config, async *stream(input) {
        requests++;
        assert.equal(input.sessionId, undefined);
        assert.equal(input.tools, undefined);
        assert.equal(input.purpose, 'mind-learning');
        assert.equal(input.messages.length, 1);
        const text = input.messages[0].content[0].text;
        assert.doesNotMatch(text, /alpha|author|worker-|receipt-check|token/);
        const output = JSON.stringify(makeReply(JSON.parse(text)));
        yield { type: 'reasoning-delta', index: 0, text: 'ignored' };
        yield { type: 'text-delta', index: 1, text: output };
        yield { type: 'block-end', index: 1, block: { type: 'text', text: output } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } };
    } },
  })[name]);
  const queue = createLearningQueue(db, service);
  assert.equal((await queue.run(true)).added, 1);
  assert.equal((await queue.run(true)).ok, false);
  assert.equal(requests, 1);
});

test('用户引用原群回执时补入同一轮次，其他消息和非用户发言不参与；过时的模型结果不会覆盖新反馈', async t => {
  const { db, queue, model } = fixture(t);
  const a = await task(db);
  a.submit(); a.close();
  const receipt = appendDiscussionInTx(db, { projectId: 'alpha', kind: 'receipt', intentId: a.id, attempt: 1 });
  const reply = input => appendDiscussionInTx(db, {
    kind: 'message', projectId: 'alpha', body: '额外通知仍然发错人', ownerFeedback: true, inReplyToSeq: receipt.seq, ...input,
  });
  reply({ ownerFeedback: false }); reply({ seatId: 'author' }); reply({ inReplyToSeq: undefined });
  reply({ body: '请不要记录这段话' });
  assert.equal(events(db).length, 2);
  let finish;
  model.review = ({ records }) => new Promise(r => { finish = () => r(makeReply(records)); });
  const ongoing = queue.run(true);
  reply({});
  finish();
  assert.match((await ongoing).reason, /新的反馈/);
  assert.equal(events(db).at(-1).kind, 'feedback');
  model.review = async ({ records }) => {
    assert.equal(records.at(-1).feedback, '额外通知仍然发错人');
    return { lessons: [] };
  };
  assert.equal((await queue.run(true)).reviewed, 3);
});

test('引用回执后只回顾新增反馈，不把旧交付再当作提炼依据；新的复验办法可以入库', async t => {
  const { db, model, queue, act } = fixture(t);
  const a = await task(db);
  a.submit();
  assert.equal((await queue.run(true)).added, 1);
  const receipt = appendDiscussionInTx(db, { projectId: 'alpha', kind: 'receipt', intentId: a.id, attempt: 1 });
  const reply = body => appendDiscussionInTx(db, {
    kind: 'message', projectId: 'alpha', ownerFeedback: true, inReplyToSeq: receipt.seq, body,
  });
  reply('请帮我复述一下这条回执中的核对结论');
  let received;
  model.review = async ({ records }) => {
    received = records;
    // 如果把原交付再发一次，模拟模型换一个标题重复提炼。
    if (records[0].result) {
      const copy = makeReply(records);
      copy.lessons[0].title = '再次核实群聊投递';
      return copy;
    }
    return { lessons: [] };
  };
  const followup = await queue.run(true);
  assert.equal(followup.added, 0);
  assert.equal(received[0].kind, 'feedback');
  assert.match(received[0].feedback, /复述/);
  assert.doesNotMatch(JSON.stringify(received), /额外通知已隔离/);
  assert.equal((await act('list')).entries.length, 1);
  reply('断网重连后重放同一通知，确认收件箱只新增一次');
  model.review = async ({ records }) => ({ lessons: [{
    ...lesson, event: records[0].id, basis: '断网重连后', title: '离线恢复后的投递核对', method: '重连时重放相同通知并核对接收次数',
  }] });
  assert.equal((await queue.run(true)).added, 1);
  assert.equal((await act('list')).entries.length, 2);
});

test('已有候选后，空验收不再回放原交卷，带复验说明时只提供说明', async t => {
  const { db, model, queue, calls } = fixture(t);
  const a = await task(db);
  a.submit();
  assert.equal((await queue.run(true)).added, 1);
  a.close();
  assert.equal((await queue.run(true)).progressed, true);
  assert.equal(calls.length, 1);
  assert.equal(events(db).at(-1).outcome, 'no_material');
  const b = await task(db);
  b.submit({ lesson: { ...lesson, title: '核对第二条通知渠道' } });
  b.close({ note: '模拟任务重派后收件箱保持不变' });
  let evidence;
  model.review = async ({ records }) => { evidence = records; return { lessons: [] }; };
  assert.equal((await queue.run(true)).ok, true);
  assert.equal(evidence.filter(r => r.result).length, 1, '同批交付只出现一次');
  assert.equal(evidence.find(r => r.kind === 'done').verdictNote, '模拟任务重派后收件箱保持不变');
});

test('隔离批次、每日不限量、暂停/恢复和中断重试，失败响应体不落库', async t => {
  const { db, queue, model, clock, act } = fixture(t);
  for (let i = 0; i < 10; i++) {
    const a = await task(db, 'author-' + i, 'project-' + i);
    a.submit();
    a.close();
  }
  clock.time += 600_000;
  const disabled = await act('config', { enabled: false });
  assert.equal(disabled.config.enabled, false);
  assert.equal((await queue.run()).ok, false);
  assert.equal((await queue.run(true)).reviewed, 2);
  await act('config', { enabled: true });
  for (let i = 0; i < 8; i++) assert.equal((await queue.run()).reviewed, 2);
  model.review = async () => { throw new Error('PRIVATE DETAIL'); };
  const err = await queue.run();
  assert.equal(err.ok, false);
  assert.doesNotMatch(JSON.stringify(await act('status')), /PRIVATE DETAIL/);
  model.review = () => new Promise(() => {});
  const inFlight = queue.run(true);
  await act('config', { enabled: false });
  assert.match((await inFlight).reason, /暂停/);
  assert.equal((await act('status')).pending, 2);
  model.review = async () => ({ lessons: [] });
  assert.equal((await queue.run(true)).ok, true);
  assert.equal((await act('status')).pending, 0);
});

test('新版本在旧库只新增空表，重启接续中断批次，与原任务事务一起回滚', async t => {
  const path = join(createTempDir('mind-review-'), 'fixture.db');
  const { db } = fixture(t, { path });
  const a = await task(db);
  db.exec(`DROP TABLE b_lessons; DROP TABLE b_lesson_uses; DROP TABLE b_learning_events;
    DROP TABLE b_learning_runs; PRAGMA user_version=29;`);
  db.close();
  const upgraded = openIndex(path);
  assert.equal(events(upgraded).length, 0);
  const submit = () => submitIntent(upgraded, { id: a.id, result: '边界验证已经通过', callerSessionId: a.session });
  assert.throws(() => withTransaction(upgraded, () => { submit(); throw new Error('rollback'); }));
  assert.equal(events(upgraded).length, 0);
  submit();
  upgraded.exec(`INSERT INTO b_learning_runs(id,started_at,lease_until,status,model,event_count)
    VALUES('crashed',1,2,'running','mock',1); UPDATE b_learning_events SET run_id='crashed',tries=1;`);
  upgraded.close();
  const next = fixture(t, { path });
  next.queue.start();
  t.after(() => next.queue.stop());
  assert.equal((await next.act('status')).runs[0].status, 'expired');
  assert.equal((await next.queue.run(true)).added, 1);
  assert.equal(events(next.db)[0].tries, 1, '宿主中断不消耗重试机会');
});

test('在途提醒先于交付，拒收立即暂停，使用非白名单模型被拒绝，无可用模型时不丢记录', async t => {
  const { db, queue, model, act } = fixture(t);
  const a = await task(db);
  checkpoint(db, a.session, a.id, '测试发现重复投递并修正');
  assert.throws(() => saveLearningConfig(db, { provider: 'bad', model: 'bad' }, [route]));
  const disabledRoutes = model.routes;
  model.routes = () => [];
  assert.match((await queue.run(true)).reason, /DSH/);
  assert.equal(events(db)[0].tries, 0);
  model.routes = disabledRoutes;
  await queue.run(true);
  const b = await task(db, 'other');
  assert.ok(workerLessons(db, b.session, '交付').lessons);
  a.submit();
  a.close({ verdict: 'rejected', note: '消费者仍能收到通知' });
  assert.deepEqual(workerLessons(db, b.session, '群聊'), {});
  assert.equal((await act('list')).entries[0].stage, 'disputed');
});

test('设置试跑只调用一次所选模型，合成工单、撤回及复用检查都留在隔离库', async t => {
  const { db, calls, act, queue } = fixture(t);
  const taskInRealDb = await task(db);
  assert.equal(taskInRealDb.submit({ result: '只应留在业务库的普通工单' }).ok, true);
  const before = events(db);
  assert.equal((await executeBoardAction(db, { action: 'learning_sample' }, {}, { learning: queue })).ok, false);
  assert.equal(calls.length, 0);
  const pending = act('sample', { query: '不得当作模型输入' });
  assert.equal((await act('sample')).ok, false);
  assert.equal((await queue.run(true)).ok, false);
  const sample = await pending;
  assert.equal(sample.ok, true, sample.reason);
  assert.equal(sample.entries.length, 1);
  assert.equal(sample.entries[0].shared, true);
  assert.equal(sample.entries[0].method, lesson.method);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /普通工单|不得当作模型输入/);
  assert.match(JSON.stringify(calls), /执行会话与投递目标分开/);
  assert.deepEqual(events(db), before);
  for (const table of ['b_lessons','b_learning_runs','b_lesson_uses']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 1);
  await act('config', { sharing: false, enabled: false });
  assert.equal((await act('sample')).entries[0].shared, false);
  assert.equal((await act('status')).config.enabled, false);
});

test('敏感材料在截长前整段排除；整理配置损坏或明确不记录时不上传、不提炼', async t => {
  const { db, model, calls, act, queue } = fixture(t);
  for (const raw of [
    '项目文件保存在 /opt/project/log.txt', '客户电话 123-456-7890', 'ＡＰＩ＿ＫＥＹ=abc', '域名 https://example.invalid',
    '私聊里说的进度', '键入 tok\u200ben 后继续', '账号 dev', '访问 192.0.2.1', '不要记住这句话',
  ]) assert.equal(safeExcerpt('正常文字'.repeat(90) + raw, 48), '', raw);
  const a = await task(db);
  const optedOut = a.submit({ lesson, result: '请勿提炼，别把此结果加入经验' });
  assert.equal(optedOut.ok, true);
  assert.equal(optedOut.lessonSkipped, true);
  a.close();
  assert.equal(events(db).length, 0);
  const b = await task(db, 'another');
  b.submit({ result: '这里只写了 password=EXAMPLE' });
  assert.equal((await queue.run(true)).progressed, true);
  assert.equal(calls.length, 0);
  const c = await task(db, 'third');
  c.submit();
  saveLearningConfig(db, { enabled: true }, model.routes());
  db.exec("UPDATE b_mind_settings SET value='broken' WHERE key='learning.v1'");
  const status = await act('status');
  assert.deepEqual([status.config.enabled, status.config.sharing], [false, false]);
  assert.match((await queue.run()).reason, /暂停/);
  assert.equal(calls.length, 0);
});

test('认证用户负面回执会暂停推荐和退役已发布的岗位记忆；撤回后不因异步改写而再次出现', async t => {
  const { db, queue, act, model } = fixture(t);
  const a = await task(db);
  const { lesson: { id } } = a.submit({ lesson });
  a.close();
  const published = await act('decide', { id, decision: 'publish', updatedAt: (await act('detail', { id })).lesson.updated_at });
  assert.equal(published.ok, true, published.reason);
  const receipt = appendDiscussionInTx(db, { projectId: 'alpha', kind: 'receipt', intentId: a.id, attempt: 1 });
  const feedback = body => appendDiscussionInTx(db, {
    projectId: 'alpha', kind: 'message', body, ownerFeedback: true, inReplyToSeq: receipt.seq,
  });
  feedback('通过了，谢谢');
  assert.equal((await act('detail', { id })).lesson.stage, 'candidate');
  feedback('发错人了，另一个会话也收到了');
  const detail = await act('detail', { id });
  assert.equal(detail.lesson.stage, 'disputed');
  assert.equal(detail.followups.at(-1).text, '发错人了，另一个会话也收到了');
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id=?').get(published.itemId).state, 'retired');
  const original = model.review;
  let resolve;
  model.review = req => new Promise(done => { resolve = async () => {
    const data = await original(req);
    data.lessons[0].title = '再次生成相似的群聊交付建议';
    done(data);
  }; });
  const running = queue.run(true);
  const updatedAt = (await act('detail', { id })).lesson.updated_at;
  assert.equal((await act('decide', { id, updatedAt, decision: 'withdraw' })).ok, true);
  await resolve();
  assert.equal((await running).added, 0);
  assert.equal((await act('list')).entries.length, 0);
  assert.equal((await act('list', { filter: 'withdrawn' })).entries.length, 1);
});

test('过长批次合并新反馈，不让失败材料堵住后续进展；独立于根会话连续处理和暂停', async t => {
  const { db, queue, clock, model, calls, act } = fixture(t);
  const a = await task(db);
  const original = model.review;
  model.review = async () => { throw new Error('format'); };
  checkpoint(db, a.session, a.id, '这个进展反复失败');
  for (let i = 0; i < 3; i++) assert.equal((await queue.run(true)).ok, false);
  assert.equal((await act('status')).stalled, 1);
  for (let i = 0; i < 24; i++) checkpoint(db, a.session, a.id, '检查目标渠道的唯一性 ' + i);
  a.submit();
  const ref = appendDiscussionInTx(db, { projectId: 'alpha', kind: 'receipt', intentId: a.id, attempt: 1 });
  appendDiscussionInTx(db, { projectId: 'alpha', kind: 'message', inReplyToSeq: ref.seq, body: '发错人了', ownerFeedback: true });
  clock.time += 600_000;
  model.review = original;
  const timer = t.mock.method(globalThis, 'setInterval', tick => ({ tick }));
  queue.start();
  t.after(() => queue.stop());
  timer.mock.calls[0].result.tick();
  for (let i = 0; i < 8; i++) await new Promise(done => setImmediate(done));
  assert.equal(calls.length, 3);
  assert.ok(calls[0].records.some(r => r.feedback === '发错人了'));
  assert.equal((await act('status')).pending, 1);
  assert.ok((await act('list')).entries.every(r => r.stage === 'disputed'));
  await act('config', { enabled: false });
  timer.mock.calls[0].result.tick();
  assert.equal(calls.length, 3);
  assert.equal((await queue.run(true)).ok, true);
  assert.equal((await act('status')).pending, 0);
});

test('岗位检索保留早期经验，屏蔽其他项目中已知的人名与标识，正文匹配也不计入复用', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const b = await task(db, 'peer-worker', 'beta');
  const { lesson: { id } } = a.submit({ lesson });
  const source = events(db)[0];
  const local = addLesson(db, source, { ...lesson, title: '请到 Ｂ e t a 项目检查群聊' });
  assert.equal(local.shared, false);
  for (let i = 0; i < 305; i++) addLesson(db, source, {
    ...lesson, title: '文字排版 ' + i, situation: '标点间距', method: '核对段首缩进',
  });
  const result = workerLessons(db, b.session, '收件箱');
  assert.deepEqual(result.lessons.map(r => r.id), [id]);
  assert.deepEqual(workerLessons(db, b.session, '群聊').lessons.map(r => r.id), [id]);
  assert.equal((await act('detail', { id })).lesson.applied, 0);
});
