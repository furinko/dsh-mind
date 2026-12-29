import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openIndex, SCHEMA_VERSION, withTransaction } from '../src/db.js';
import { recall } from '../src/recall.js';
import { serialize } from '../src/embed.js';
import { headlines } from '../src/headlines.js';
import { openSeat } from '../src/org.js';
import { openIntent, delegateIntent, submitIntent, closeIntent, getIntent } from '../src/intents.js';
import { bindOrder } from '../src/commission-scope.js';
import { appendDiscussionInTx } from '../src/discussion-store.js';
import { checkpoint, safeExcerpt } from '../src/work-events.js';
import { addLesson, suggestLessons, workerLessons } from '../src/lessons.js';
import { executeBoardAction } from '../src/board-actions.js';
import { boardSnapshot } from '../src/board.js';
import { createTempDir } from './helpers/temp-dir.js';

const lesson = {
  title: '群聊交付核对收件人', situation: '群聊派单有多个消息出口', method: '分别检查所有收件箱的投递记录',
  validation: '目标群收到一次，其他收件箱保持不变', limits: '核对所有通知渠道', general: true,
};
function fixture(t, options = {}) {
  const db = openIndex(options.path ?? ':memory:');
  t.after(() => { if (db.isOpen) db.close(); });
  const actor = { boardOwner: true, agent: { session: { id: 'board', header: {} } } };
  const act = (action, args = {}) => executeBoardAction(db, { action: 'learning_' + action, ...args }, actor, { memberLearning: true });
  return { db, act };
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

test('主动记录进展严格绑定、检查敏感内容，相同进展去重', async t => {
  const { db } = fixture(t);
  const a = await task(db);
  assert.equal(checkpoint(db, 'other', a.id, '无权报告').ok, false);
  assert.equal(checkpoint(db, a.session, a.id, 'token=BAD').ok, false);
  assert.equal(checkpoint(db, a.session, a.id, '收件人核对未通过，调整为限定来源群').created, true);
  assert.equal(checkpoint(db, a.session, a.id, '收件人核对未通过，调整为限定来源群').created, false);
  assert.deepEqual(events(db).map(e => e.kind), ['checkpoint']);
  assert.equal(getIntent(db, a.id, { callerIsLead: true }).state, 'delegated');
});

test('跨项目只给同岗位脱敏做法，召回、采用、验收、独立核验逐项区分，反例暂停且可撤回', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const { lesson: { id, shared } } = a.submit({ lesson });
  assert.ok(shared);
  a.close();
  const b = await task(db, 'beta-agent', 'beta');
  const c = await task(db, 'designer', 'gamma', 'design');
  assert.match(b.prompt, /群聊交付核对收件人/);
  assert.doesNotMatch(c.prompt, /群聊交付核对收件人/);
  const suggestions = workerLessons(db, b.session, '交付');
  assert.doesNotMatch(JSON.stringify(suggestions), /alpha|author|receipt-check/);
  assert.equal(suggestions.lessons[0].stage, 'candidate');
  assert.equal((await act('detail', { id })).uses.length, 0);
  const hidden = c.submit({ lessonUses: [use(id)] });
  assert.ok(hidden.ok && hidden.lessonUsesSkipped);
  assert.match(hidden.lessonUsesSkipReason, /不可用/);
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
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id=?').get(archived.itemId).state, 'active');
  assert.ok((await act('decide', { id, updatedAt: row.updated_at, decision: 'withdraw' })).ok);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id=?').get(archived.itemId).state, 'retired');
  assert.equal((await act('list')).entries.length, 0);
});

test('源工单的作者自己复验不算他人复用；缺少资料、越权和重复验收均不能变更结果', async t => {
  const { db, act } = fixture(t);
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
    assert.equal((await executeBoardAction(db, { action: 'learning_list' }, context, { memberLearning: true })).ok, false);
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

test('原群用户引用回执才计入对应轮次，其他消息和非用户发言不参与', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  a.submit(); a.close();
  const receipt = appendDiscussionInTx(db, { projectId: 'alpha', kind: 'receipt', intentId: a.id, attempt: 1 });
  const reply = input => appendDiscussionInTx(db, {
    kind: 'message', projectId: 'alpha', body: '额外通知仍然发错人', ownerFeedback: true, inReplyToSeq: receipt.seq, ...input,
  });
  reply({ ownerFeedback: false }); reply({ seatId: 'author' }); reply({ inReplyToSeq: undefined });
  reply({ body: '请不要记录这段话' });
  assert.equal(events(db).length, 2);
  reply({});
  assert.equal(events(db).at(-1).kind, 'feedback');
  const evidence = (await act('status')).evidence;
  assert.equal(evidence.find(e => e.kind === 'feedback').text, '额外通知仍然发错人');
  assert.ok(evidence.every(e => e.intent_id === a.id && e.attempt === 1));
});

test('升级保留原任务的事务边界，历史中断批次原样保留', async t => {
  const path = join(createTempDir('mind-review-'), 'fixture.db');
  const { db } = fixture(t, { path });
  const a = await task(db);
  db.exec(`DROP TABLE b_lesson_links; DROP TABLE b_lessons; DROP TABLE b_lesson_uses; DROP TABLE b_learning_events;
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
  const history = (await next.act('status')).history;
  assert.equal(history[0].status, 'running');
  assert.equal(history[0].event_count, 1);
  assert.equal(history[0].model, 'mock');
  const event = events(next.db)[0];
  assert.deepEqual([event.tries, event.run_id, event.reviewed_at], [1, 'crashed', null]);
});

test('敏感材料在截长前整段排除，明确不记录时不提炼，旧设置损坏时关闭分享', async t => {
  const { db, act } = fixture(t);
  for (const raw of [
    '项目文件保存在 /opt/project/log.txt', '客户电话 123-456-7890', 'ＡＰＩ＿ＫＥＹ=abc', '域名 https://example.invalid',
    '私聊里说的进度', '键入 tok\u200ben 后继续', '账号 dev', '访问 192.0.2.1', '不要记住这句话',
  ]) assert.equal(safeExcerpt('正常文字'.repeat(90) + raw, 48), '', raw);
  const a = await task(db);
  for (const text of ['别保存这段话','请别记录','不要分别保存这两条']) assert.equal(safeExcerpt(text), '');
  assert.equal(safeExcerpt('请分别保存正反对照'), '请分别保存正反对照');
  const optedOut = a.submit({ lesson, result: '请勿提炼，别把此结果加入经验' });
  assert.equal(optedOut.ok, true);
  assert.equal(optedOut.lessonSkipped, true);
  a.close();
  assert.equal(events(db).length, 0);
  const b = await task(db, 'another');
  b.submit({ result: '这里只写了 password=EXAMPLE' });
  assert.doesNotMatch(JSON.stringify(events(db)), /EXAMPLE/);
  assert.equal((await act('sharing', { sharing: true })).ok, true);
  db.exec("UPDATE b_mind_settings SET value='broken' WHERE key='learning.v1'");
  const status = await act('status');
  assert.equal(status.sharing, false);
  assert.equal((await act('sharing', { sharing: 'true' })).ok, false);
  assert.equal((await act('status')).sharing, false);
});

test('投稿、确认无新增与后续验收、反馈、进展各自留证，不替成员签收', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  a.submit({ lesson });
  assert.equal(events(db)[0].outcome, 'member_lesson');
  a.close();
  const b = await task(db, 'helper');
  checkpoint(db, b.session, b.id, '复测离线断连，观察重新投递');
  b.submit({ noNewLesson: true });
  assert.equal(events(db).at(-1).outcome, 'member_empty');
  b.close({ note: '独立验证跨窗口投递成功' });
  const receipt = appendDiscussionInTx(db, { projectId: 'alpha', kind: 'receipt', intentId: b.id, attempt: 1 });
  appendDiscussionInTx(db, { projectId: 'alpha', kind: 'message', ownerFeedback: true,
    body: '还可以从另一端核对', inReplyToSeq: receipt.seq });
  const status = await act('status');
  assert.deepEqual(status.evidence.map(e => [e.kind,e.text]), [['feedback','还可以从另一端核对'],['done','独立验证跨窗口投递成功'],['done','']]);
  assert.deepEqual(events(db).filter(e => !e.reviewed_at).map(e => e.kind), ['done','checkpoint','done','feedback']);
  assert.deepEqual(status.history, []);
  assert.equal(db.prepare('SELECT count(*) n FROM b_lessons').get().n, 1);
});

test('兼容旧交卷时无新增需要可核对的依据，空话不挡交付也不记作有效回顾', async t => {
  const { db } = fixture(t);
  for (const noNewReason of [undefined, '没有新增', '密码需要记录在本机设备上', '例'.repeat(161)]) {
    const a = await task(db);
    const r = a.submit({ noNewLesson: true, noNewReason });
    assert.ok(r.ok);
    assert.equal(events(db).at(-1).reviewed_at, null);
    assert.equal(events(db).at(-1).detail, '');
    a.close();
  }
  const b = await task(db);
  const reason = '只替换了本次指定的界面文案，没有改变行为';
  assert.ok(b.submit({ noNewLesson: true, noNewReason: reason }).ok);
  const last = events(db).at(-1);
  assert.equal(last.outcome, 'member_empty');
  assert.equal(last.detail, reason);
});

test('v31 升级不猜旧归并数，不虚构执行会话，重复打开结果一致', t => {
  const path = join(createTempDir('mind-runs-'), 'legacy.db');
  const { db } = fixture(t, { path });
  db.exec(`DROP TABLE b_channel_runs;
    ALTER TABLE b_learning_runs DROP COLUMN linked_count;
    INSERT INTO b_learning_runs(id,started_at,lease_until,status,model,event_count)
    VALUES('earlier',1,2,'done','mock',3); PRAGMA user_version=31`);
  db.close();
  for (let i = 0; i < 2; i++) {
    const next = openIndex(path);
    try {
      assert.equal(next.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(next.prepare('SELECT count(*) n FROM b_channel_runs').get().n, 0);
      const row = next.prepare("SELECT * FROM b_learning_runs WHERE id='earlier'").get();
      assert.deepEqual([row.event_count, row.lesson_count, row.linked_count], [3, 0, null]);
    } finally { next.close(); }
  }
});

test('v30 原有经验和采用证据完整升级，关系表为空，不代替成员判断', async t => {
  const path = join(createTempDir('mind-links-'), 'before.db');
  const { db } = fixture(t, { path });
  const source = await task(db);
  const id = source.submit({ lesson }).lesson.id;
  source.close();
  const peer = await task(db, 'peer');
  peer.submit({ lessonUses: [use(id)], noNewLesson: true });
  peer.close({ lessonChecks: [check(id)] });
  const rows = db.prepare('SELECT * FROM b_lesson_uses').all();
  db.exec('DROP TABLE b_lesson_links; DROP INDEX b_lessons_match; DROP INDEX b_lessons_source; PRAGMA user_version=30');
  db.close();
  const upgraded = fixture(t, { path });
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.deepEqual(upgraded.db.prepare('SELECT * FROM b_lesson_uses').all(), rows);
  assert.equal((await upgraded.act('detail', { id })).lesson.stage, 'reused');
  assert.equal(upgraded.db.prepare('SELECT COUNT(*) n FROM b_lesson_links').get().n, 0);
});

test('同义和新增边界归入原卡，来源可拆回，跨项目不带局部补充', async t => {
  const { db, act } = fixture(t);
  const author = await task(db);
  const id = author.submit({ lesson }).lesson.id;
  author.close();
  const b = await task(db, 'peer');
  const other = await task(db, 'foreign', 'beta');
  b.submit({ lessonUses: [use(id)], noNewLesson: true });
  b.close({ note: '核验多个出口，不应重复投递。离线重连时检查新旧两个收件箱。', lessonChecks: [check(id)] });
  const event = events(db).find(e => e.intent_id === b.id && e.kind === 'submit');
  for (const related of [
    { title: '核验目标和其他出口', method: '对所有出口分别核对是否重复', relation: 'same' },
    { title: '离线重连的例外', method: '重连后核对本地缓冲与远端投递',
      situation: '离线重连', general: false, relation: 'extension' },
  ]) assert.ok(addLesson(db, event, { ...lesson, ...related, related_id: id }).linkedId);
  const cards = (await act('list')).entries;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].stage, 'reused');
  const local = await task(db, 'local');
  const hits = workerLessons(db, local.session, '离线重连').lessons;
  assert.deepEqual(hits.map(l => l.id), [id], '补充自己的词也能找到原卡');
  assert.equal(hits[0].extensions[0].title, '离线重连的例外');
  assert.doesNotMatch(JSON.stringify(hits), /alpha|peer|receipt-check|核验目标和其他出口/);
  assert.deepEqual(workerLessons(db, other.session, '离线重连'), {});
  assert.doesNotMatch(JSON.stringify(workerLessons(db, other.session, '群聊')), /重连|本地缓冲|peer/);
  const group = await act('detail', { id });
  assert.deepEqual((await act('list', { query: '重连后核对' })).entries.map(x => x.id), [id]);
  assert.deepEqual((await act('list', { query: b.id })).entries.map(x => x.linkedCount), [2]);
  assert.equal(group.links.length, 2);
  assert.ok(group.links.every(l => l.source_intent === b.id));
  assert.equal(group.lesson.verified, 1, '归并不会自动增加采用或复验');
  const child = group.links.find(l => l.relation === 'extension');
  const split = { id: child.id, parent_id: id, updatedAt: child.updated_at };
  assert.ok(!(await act('unlink', { ...split, updatedAt: 0 })).ok);
  assert.ok((await act('unlink', split)).ok);
  assert.ok(!(await act('unlink', split)).ok);
  assert.deepEqual(workerLessons(db, local.session, '离线重连').lessons.map(l => l.id), [child.id]);
  assert.equal((await act('list')).entries.length, 2);
  assert.equal((await act('detail', { id })).lesson.verified, 1);
  const detached = await act('detail', { id: child.id });
  const proposal = detached.related.find(r => r.id === id);
  const payload = { id: child.id, parent_id: id, relation: 'extension',
    updatedAt: detached.lesson.updated_at, parentUpdatedAt: proposal.updated_at };
  assert.ok(!(await act('link', { ...payload, parentUpdatedAt: proposal.updated_at - 1 })).ok);
  assert.ok((await act('link', payload)).ok);
  assert.ok(!(await act('link', payload)).ok);
  assert.equal((await act('detail', { id })).links.find(x => x.id === child.id).origin, 'board');
  assert.equal(hits[0].extensions[0].id, child.id);
  assert.ok(other.submit({ lessonUses: [use(child.id)] }).lessonUsesSkipped, '主卡跨项目可见不代表补充也可见');
  assert.ok(!local.submit({ lessonUses: [use(child.id)] }).lessonUsesSkipped);
  assert.ok(local.close({ lessonChecks: [{ ...check(child.id), finding: 'counterexample' }] }).ok);
  const after = await task(db, 'after');
  assert.deepEqual(workerLessons(db, after.session, '离线重连'), {});
  assert.equal(workerLessons(db, after.session, '群聊').lessons[0].id, id);
  assert.equal((await act('detail', { id })).links.find(l => l.id === child.id).stage, 'disputed');
  assert.equal((await act('detail', { id })).lesson.applied, 1);
});

test('仅认证证据页从对应群回执展示贡献、采用和补充者的原昵称，岗位召回不暴露身份', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const id = a.submit({ lesson }).lesson.id;
  a.close();
  const b = await task(db, 'peer');
  b.submit({ lessonUses: [use(id)], lesson: { ...lesson, method: '核对恢复投递的顺序', related_id: id, relation: 'extension' } });
  b.close();
  for (const [worker, seatId, displayName] of [[a,'author','云雀'],[b,'peer','海鸥']]) {
    const original = appendDiscussionInTx(db, { projectId: 'alpha', kind: 'proposal', seatId, authorName: '总协调',
      meta: { displayName } });
    appendDiscussionInTx(db, { projectId: 'alpha', kind: 'receipt', intentId: worker.id, seatId,
      inReplyToSeq: original.seq, attempt: 1, meta: { channelWork: true } });
  }
  const group = await act('detail', { id });
  assert.equal(group.lesson.authorName, '云雀');
  assert.equal(group.uses[0].authorName, '海鸥');
  assert.equal(group.links[0].authorName, '海鸥');
  const reader = await task(db, 'reader');
  assert.doesNotMatch(JSON.stringify(workerLessons(db, reader.session, '群聊')), /云雀|海鸥|总协调|authorName/);
  db.exec("UPDATE b_project_discussion SET seat_id='different' WHERE kind='proposal'");
  assert.ok(!(await act('detail', { id })).lesson.authorName);
});

test('同一来源重复投稿幂等，新来源保留独立验证，不能冒充复用或挤掉其他命中', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const id = a.submit({ lesson }).lesson.id;
  a.close();
  const source = events(db)[0];
  assert.deepEqual(addLesson(db, source, { ...lesson, title: '重写的标题' }), { id, created: false });
  for (let i = 0; i < 6; i++) {
    const b = await task(db, 'peer' + i);
    const saved = b.submit({ lesson }).lesson;
    assert.equal(saved.id, id);
    assert.equal(saved.relation, 'same');
    b.close();
  }
  for (const title of ['离线群聊', '群聊撤回']) addLesson(db, source, { ...lesson, title, situation: title });
  const detail = await act('detail', { id });
  assert.equal(detail.links.length, 6);
  assert.equal(detail.lesson.applied, 0);
  const reader = await task(db, 'reader');
  assert.equal(new Set(workerLessons(db, reader.session, '群聊').lessons.map(r => r.id)).size, 3);
  const parent = detail.lesson;
  assert.ok((await act('decide', { id, decision: 'local', updatedAt: parent.updated_at })).ok);
  const isolated = (await act('detail', { id })).links;
  assert.ok(isolated.every(l => l.visibility === 'project'));
  assert.ok((await act('unlink', { id: isolated[0].id, parent_id: id, updatedAt: isolated[0].updated_at })).ok);
  const remote = await task(db, 'outside', 'beta');
  assert.ok(workerLessons(db, remote.session, '群聊').lessons.every(r =>
    r.id !== id && r.id !== isolated[0].id && !r.canExtend));
});

test('合并只在同项目同岗发生，不改有采用记录的候选、正式记忆、存疑项或相反做法', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const id = a.submit({ lesson }).lesson.id;
  a.close();
  const create = async (seat, change = {}, project = 'alpha', post = 'dev') => {
    const w = await task(db, seat, project, post);
    const res = w.submit({ lesson: { ...lesson, ...change } });
    w.close();
    return res.lesson;
  };
  const opposite = await create('other', { method: '不要检查其他收件箱' });
  const foreign = await create('alt', {}, 'beta');
  const designer = await create('designer', {}, 'alpha', 'design');
  const get = async id => (await act('detail', { id })).lesson;
  const merge = async (child, root = id) => act('link', { id: child, parent_id: root, relation: 'same',
    updatedAt: (await get(child)).updated_at, parentUpdatedAt: (await get(root)).updated_at });
  assert.equal((await act('list')).entries.length, 4);
  for (const child of [id, foreign.id, designer.id]) assert.equal((await merge(child)).ok, false);
  const peer = await task(db, 'user');
  peer.submit({ lessonUses: [use(opposite.id)], noNewLesson: true });
  peer.close();
  assert.equal((await merge(opposite.id)).ok, false);
  const official = await create('another', { method: '另开一个窗口验证' });
  assert.ok((await act('decide', { id: official.id, decision: 'publish', updatedAt: (await get(official.id)).updated_at })).ok);
  assert.equal((await merge(official.id)).ok, false);
  const entry = await create('suspect', { method: '先核对目标地址' });
  await act('flag', { id: entry.id, updatedAt: (await get(entry.id)).updated_at, reason: '存在反例' });
  assert.equal((await merge(entry.id)).ok, false);
  assert.equal((await act('detail', { id })).links.length, 0);
});

test('成员可随单补充旧做法，标题改写自动查重，暂停和撤回覆盖整组，不能让补充绕过范围', async t => {
  const { db, act } = fixture(t);
  const author = await task(db);
  const id = author.submit({ lesson }).lesson.id;
  author.close();
  const b = await task(db, 'peer');
  const alias = b.submit({ lesson: { ...lesson, title: '交付时核对收件人' } }).lesson;
  assert.equal(alias.id, id);
  assert.equal(alias.relation, 'same');
  b.close();
  const c = await task(db, 'newbie');
  const extension = c.submit({ lesson: { ...lesson, title: '重连时检查缓冲',
    method: '清点重连时的缓冲消息', related_id: id, relation: 'extension' } }).lesson;
  assert.equal(extension.id, id);
  assert.equal(extension.relation, 'extension');
  c.close();
  const d = await task(db, 'further');
  assert.deepEqual(workerLessons(db, d.session, '重连').lessons.map(x => x.id), [id]);
  const foreign = await task(db, 'foreign', 'other');
  const visible = workerLessons(db, foreign.session, '重连').lessons[0];
  assert.equal(visible.extensions[0].id, extension.linkedId);
  assert.doesNotMatch(JSON.stringify(visible), /alpha|newbie|author|source_event|project_id|seat_id/);
  assert.ok(!foreign.submit({ lessonUses: [use(extension.linkedId)] }).lessonUsesSkipped);
  assert.ok(foreign.close({ lessonChecks: [check(extension.linkedId)] }).ok);
  assert.equal((await act('detail', { id })).lesson.verified, 0);
  const shadow = await task(db, 'shadow');
  assert.ok(shadow.submit({ lessonUses: [use(alias.linkedId)] }).lessonUsesSkipped, '同一做法只认代表编号');
  const detail = async () => (await act('detail', { id })).lesson;
  assert.ok((await act('flag', { id, updatedAt: (await detail()).updated_at, reason: '发现异常' })).ok);
  assert.deepEqual(workerLessons(db, d.session, '重连'), {});
  assert.ok(d.submit({ lessonUses: [use(extension.linkedId)] }).lessonUsesSkipped, '不能绕过已暂停的主卡');
  assert.ok((await act('decide', { id, decision: 'withdraw', updatedAt: (await detail()).updated_at })).ok);
  assert.deepEqual(workerLessons(db, d.session, '重连'), {});
  assert.equal((await act('list')).entries.length, 0);
});

test('未表态、错误数据和仅凭交卷口令代交均不能冒充成员回顾', async t => {
  const { db, act } = fixture(t);
  for (const fields of [{}, { noNewLesson: 'true' }, { noNewLesson: true, lesson: { title: '缺少方法' } }]) {
    const a = await task(db);
    assert.ok(a.submit(fields).ok);
    assert.equal(events(db).at(-1).reviewed_at, null);
    a.close();
  }
  const a = await task(db, 'proxy');
  const token = db.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(a.id).submit_token;
  const proxy = a.submit({ callerSessionId: null, token, noNewLesson: true });
  assert.ok(proxy.ok, proxy.reason);
  assert.equal(events(db).at(-1).reviewed_at, null);
  assert.deepEqual((await act('status')).reviews, []);
});

test('回顾旧故障、提问与本轮直接报告故障分开处理，新旧候选遵循同一判断', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const { lesson: { id } } = a.submit({ lesson });
  a.close();
  const receipt = appendDiscussionInTx(db, { projectId: 'alpha', kind: 'receipt', intentId: a.id, attempt: 1 });
  const feedback = body => appendDiscussionInTx(db, {
    projectId: 'alpha', kind: 'message', body, ownerFeedback: true, inReplyToSeq: receipt.seq,
  });
  feedback('上次测试失败的问题这次已经修好了');
  feedback('测试失败的问题已解决');
  feedback('发错人了吗？');
  feedback('能讲讲之前的复验失败吗？');
  const source = events(db)[0];
  const second = addLesson(db, source, { ...lesson, title: '按接收端核对投递' });
  for (const key of [id, second.id]) assert.equal((await act('detail', { id: key })).lesson.concern, null);
  assert.equal(events(db).filter(e => e.kind === 'feedback').length, 4);
  feedback('这次还是发错人了！');
  const third = addLesson(db, source, { ...lesson, title: '核对重复的投递' });
  for (const key of [id, second.id, third.id]) assert.ok((await act('detail', { id: key })).lesson.concern);
});

test('暂停时保留正式记忆与原编号，停止检索、标题和推荐，复核后可原位恢复', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const b = await task(db, 'other', 'beta');
  const { lesson: { id } } = a.submit({ lesson });
  a.close();
  const detail = async () => (await act('detail', { id })).lesson;
  const pub = await act('decide', { id, decision: 'publish', updatedAt: (await detail()).updated_at });
  const viewer = { member: 'other', projects: ['beta'] };
  const lookup = () => recall(db, { query: '群聊交付', viewer }).items.map(r => r.id);
  const titles = () => headlines(db, { query: '群聊交付', viewer, titlesOnly: true }).items.map(r => r.id);
  const queryVector = Float32Array.of(1, 0);
  db.prepare('UPDATE b_items SET embedding=?, pinned=1 WHERE id=?').run(serialize(queryVector), pub.itemId);
  const semantic = () => recall(db, { query: 'unrelated', viewer, queryVector }).items.map(r => r.id);
  const pins = () => headlines(db, { query: 'unrelated', viewer }).items.map(r => r.id);
  const exact = () => recall(db, { ids: [pub.itemId], enforceScope: true, viewer }).items[0];
  const state = () => db.prepare('SELECT state,updated_at FROM b_items WHERE id=?').get(pub.itemId);
  const before = state();
  assert.deepEqual(lookup(), [pub.itemId]);
  assert.deepEqual(titles(), [pub.itemId]);
  assert.deepEqual(semantic(), [pub.itemId]);
  assert.deepEqual(pins(), [pub.itemId]);
  const old = (await detail()).updated_at;
  assert.ok((await act('flag', { id, updatedAt: old, reason: '另一个收件箱也收到了' })).ok);
  assert.deepEqual(state(), before);
  assert.deepEqual(lookup(), []);
  assert.deepEqual(titles(), []);
  assert.deepEqual(semantic(), []);
  assert.deepEqual(pins(), []);
  assert.deepEqual(workerLessons(db, b.session, '群聊'), {});
  assert.equal(exact().recommendationPaused, true);
  const preview = boardSnapshot(db).memory.recent.find(i => i.id === pub.itemId);
  assert.equal(preview.recommendationPaused, true);
  assert.doesNotMatch(JSON.stringify(preview), /另一个收件箱也收到了/);
  assert.doesNotMatch(JSON.stringify(exact()), /另一个收件箱也收到了/);
  assert.equal((await act('decide', { id, decision: 'resume', updatedAt: old })).ok, false);
  const updatedAt = (await detail()).updated_at;
  await act('sharing', { sharing: false });
  assert.equal((await act('decide', { id, decision: 'resume', updatedAt })).ok, false);
  assert.deepEqual(lookup(), []);
  await act('sharing', { sharing: true });
  assert.ok((await act('decide', { id, decision: 'resume', updatedAt })).ok);
  assert.equal((await detail()).item_id, pub.itemId);
  assert.deepEqual(state(), before);
  assert.deepEqual(lookup(), [pub.itemId]);
  assert.deepEqual(titles(), [pub.itemId]);
  assert.deepEqual(semantic(), [pub.itemId]);
  assert.deepEqual(pins(), [pub.itemId]);
  assert.equal(exact().recommendationPaused, undefined);
  assert.equal(workerLessons(db, b.session, '群聊').lessons[0].id, id);
  assert.ok((await act('flag', { id, updatedAt: (await detail()).updated_at, reason: '再次发现异常' })).ok);
  db.prepare("UPDATE b_items SET state='superseded' WHERE id=?").run(pub.itemId);
  assert.equal((await act('decide', { id, decision: 'resume', updatedAt: (await detail()).updated_at })).ok, false);
  assert.equal(state().state, 'superseded', '不能恢复已被独立更正的旧记忆');
});

test('认证用户直接报告投递错误只暂停推荐，明确撤回才退役，同轮不能再次发布', async t => {
  const { db, act } = fixture(t);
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
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id=?').get(published.itemId).state, 'active');
  const updatedAt = (await act('detail', { id })).lesson.updated_at;
  assert.equal((await act('decide', { id, updatedAt, decision: 'withdraw' })).ok, true);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id=?').get(published.itemId).state, 'retired');
  const feedbackEvent = events(db).at(-1);
  assert.deepEqual(addLesson(db, feedbackEvent, { ...lesson, title: '相似的群聊交付建议' }), { created: false });
  assert.equal((await act('list')).entries.length, 0);
  assert.equal((await act('list', { filter: 'withdrawn' })).entries.length, 1);
});

test('岗位检索保留早期经验，屏蔽其他项目中已知的人名与标识，正文匹配也不计入复用', async t => {
  const { db, act } = fixture(t);
  const a = await task(db);
  const b = await task(db, 'peer-worker', 'beta');
  const { lesson: { id } } = a.submit({ lesson });
  const source = events(db)[0];
  const local = addLesson(db, source, { ...lesson, title: '请到 Ｂ e t a 项目检查群聊', limits: '只适用于双向群聊' });
  assert.equal(local.shared, false);
  for (let i = 0; i < 305; i++) addLesson(db, source, {
    ...lesson, title: '文字排版 ' + i, situation: '标点间距 ' + i, method: '核对段首缩进',
  });
  const result = workerLessons(db, b.session, '收件箱');
  assert.deepEqual(result.lessons.map(r => r.id), [id]);
  assert.deepEqual(workerLessons(db, b.session, '群聊').lessons.map(r => r.id), [id]);
  assert.equal((await act('detail', { id })).lesson.applied, 0);
});

test('岗位词项只在本连接建立和增补，回滚、撤回、跨连接新增与更正不会留下错误命中', async t => {
  const path = join(createTempDir('mind-terms-'), 'work.db');
  const { db } = fixture(t, { path });
  const author = await task(db);
  author.submit({ lesson });
  const source = events(db)[0];
  const scope = { post_id: 'dev', project_id: 'alpha' };
  const find = (q, method = true) => suggestLessons(db, scope, q, method).map(l => l.title);
  const add = (conn, title) => addLesson(conn, source, { ...lesson, title, validation: '实测' + title, general: false }).id;
  assert.deepEqual(find('投递记录', false), [], '首包只匹配场景与标题');
  assert.deepEqual(find('投递记录'), [lesson.title]);
  assert.equal(db.prepare("SELECT count(*) n FROM main.sqlite_schema WHERE name LIKE 'mind_lesson_%'").get().n, 0);
  const termCount = () => db.prepare('SELECT count(*) n FROM temp.mind_lesson_terms').get().n;
  const before = termCount();
  assert.ok(before > 0);
  assert.throws(() => withTransaction(db, () => {
    add(db, '重复发送告警');
    assert.deepEqual(find('发送告警'), ['重复发送告警']);
    throw new Error('回滚模拟');
  }), /回滚模拟/);
  assert.equal(termCount(), before);
  const id = add(db, '超时重试');
  assert.deepEqual(find('发送告警'), []);
  assert.deepEqual(find('超时重试'), ['超时重试']);
  assert.ok(termCount() > before);
  const changes = () => db.prepare('SELECT total_changes() n').get().n;
  const prior = changes();
  assert.deepEqual(find('超时重试'), ['超时重试']);
  assert.equal(changes(), prior, '重复查询不得重建索引');
  db.prepare("UPDATE b_lessons SET title='超时复核' WHERE id=?").run(id);
  assert.deepEqual(find('重试'), []);
  assert.deepEqual(find('复核'), ['超时复核']);
  const other = fixture(t, { path }).db;
  add(other, '跨端通知');
  assert.deepEqual(find('跨端'), ['跨端通知']);
  other.prepare("UPDATE b_lessons SET visibility='withdrawn' WHERE id=?").run(id);
  assert.deepEqual(find('复核'), []);
});
