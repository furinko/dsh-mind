import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { openSeat, bindSeat, archiveSeat } from '../src/org.js';
import { openProject } from '../src/projects.js';
import {
  closeIntent, reopenIntent, submitIntent,
} from '../src/intents.js';
import { executeDiscussion } from '../src/discussions.js';
import { DDL_DISCUSSION_V15 } from '../src/discussion-store.js';
import { invokeSubagent } from '../src/host/delegate.js';

const ROOT = { agent: { session: { id: 'root-lead', header: {} } } };
const MEMBER = { agent: { session: { id: 'member-session', header: { origin: 'subagent' } } } };
const UNBOUND = { agent: { session: { id: 'unbound-subagent', header: { origin: 'subagent' } } } };

function project(db, id = 'p') {
  openSeat(db, { seat_id: `${id}-owner`, post_id: 'plugin-eng', project_id: id });
  openProject(db, { project_id: id, goal: `验证 ${id} 讨论`, owner_seat_id: `${id}-owner`, now: 1 });
}

function successfulSubagent(calls) {
  return {
    async execute(input) {
      // 当前宿主 ToolsService.execute 只接受 ToolBatchInput：直接解构 calls.map，
      // 旧的平铺形状会在这里立刻抛 TypeError，而不是被测试桩放行。
      const results = input.calls.map((call) => {
        assert.equal(typeof call.arguments, 'string', 'ToolCallBlock.arguments 必须是 JSON 字符串');
        return {
          callId: call.id,
          result: { isError: false, value: { kind: 'activation', name: 'activation-fixture' } },
        };
      });
      calls.push(input);
      return { results };
    },
  };
}

function envWith(tools, { hasSkills = true } = {}) {
  return {
    get: name => name === 'skills' && hasSkills ? { get: async () => undefined } : undefined,
    hasSkills: () => hasSkills,
    invokeSubagent: (payload, options) => invokeSubagent(tools, payload, options),
  };
}

async function post(db, body, extra = {}) {
  return executeDiscussion(db, {
    action: 'post', project_id: 'p', body, ...extra,
  }, envWith(undefined), ROOT);
}

test('schema v16：项目讨论表随新库建立，v14 原位迁移且既有数据不丢', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-discussion-v15-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  assert.ok(SCHEMA_VERSION >= 16, '该用例需要 v16 起的讨论 attempt 列');
  project(db);
  db.prepare("INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,source_type,trust,evidence,state,created_at,updated_at) VALUES('keep','fact','保留','正文','保留','lead','org','','verified','A','原文','active',1,1)").run();
  db.exec('DROP TABLE b_project_discussion');
  db.exec('PRAGMA user_version = 14');
  db.close();

  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='b_project_discussion'").get());
    assert.equal(db.prepare("SELECT title FROM b_items WHERE id='keep'").get().title, '保留');
    assert.equal(db.prepare("SELECT goal FROM b_projects WHERE project_id='p'").get().goal, '验证 p 讨论');
    // 半途迁移可重入：表已存在而版本仍停在 v14 时，不应重复建表或清空。
    db.exec('PRAGMA user_version = 14');
  } finally { db.close(); }
  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1);
  } finally { db.close(); }
});

test('v15→v16：保留讨论行，补 attempt 并允许同一 intent 的多次真实投影', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-discussion-v16-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  db.exec('DROP TABLE b_project_discussion');
  db.exec(DDL_DISCUSSION_V15);
  db.prepare("INSERT INTO b_project_discussion(project_id,seq,kind,body,created_at) VALUES('p',1,'discussion','旧讨论',1)").run();
  db.exec('PRAGMA user_version = 15');
  db.close();

  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    assert.ok(db.prepare('PRAGMA table_info(b_project_discussion)').all().some((row) => row.name === 'attempt'));
    assert.equal(db.prepare('SELECT body FROM b_project_discussion WHERE project_id=\'p\' AND seq=1').get().body, '旧讨论');
    assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='b_project_discussion_intent_attempt'").get());
    assert.equal(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='b_project_discussion_intent_kind'").get(), undefined);
  } finally { db.close(); }
});

test('v15→v16：旧 dispatch/receipt 回填 attempt，在途提交与旧正文都不丢', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-discussion-v16-links-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  project(db);
  db.exec('DROP TABLE b_project_discussion');
  db.exec(DDL_DISCUSSION_V15);
  db.exec(`
    INSERT INTO b_intents(id,title,criteria,state,result,submit_token,project_id,created_at,last_activity_at)
    VALUES('t-old','旧回复','判据','submitted','旧回复',NULL,'p',1,2);
    INSERT INTO b_intents(id,title,criteria,state,result,submit_token,project_id,created_at,last_activity_at)
    VALUES('t-running','在途返工','判据','delegated','首次回复','tok-running','p',1,3);
    INSERT INTO b_attempts(intent_id,attempt,result,submitted_at) VALUES('t-old',1,'旧回复第一版',2);
    INSERT INTO b_attempts(intent_id,attempt,result,submitted_at) VALUES('t-old',2,'旧回复正文',3);
    INSERT INTO b_attempts(intent_id,attempt,result,submitted_at) VALUES('t-running',1,'首次回复正文',2);
    INSERT INTO b_project_discussion(project_id,seq,kind,intent_id,created_at) VALUES('p',1,'dispatch','t-old',1);
    INSERT INTO b_project_discussion(project_id,seq,kind,intent_id,created_at) VALUES('p',2,'receipt','t-old',2);
    INSERT INTO b_project_discussion(project_id,seq,kind,intent_id,created_at) VALUES('p',3,'dispatch','t-running',3);
  `);
  db.exec('PRAGMA user_version = 15');
  db.close();

  db = openIndex(file);
  try {
    let view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, {}, ROOT);
    const oldReceipt = view.entries.find((entry) => entry.kind === 'receipt');
    assert.equal(oldReceipt.attempt, 2);
    assert.equal(oldReceipt.body, '旧回复正文');
    assert.equal(view.entries.find((entry) => entry.intentId === 't-old' && entry.kind === 'dispatch').attempt, 2,
      '非 delegated 的旧 dispatch 也必须指向真实最新 attempt，而不是常量 1');
    assert.equal(view.entries.find((entry) => entry.intentId === 't-running').attempt, 2,
      '已在返工 delegated 中的旧行要指向正在执行的下一 attempt');

    const submitted = submitIntent(db, { id: 't-running', result: '迁移后的返工回复', token: 'tok-running', now: 10 });
    assert.equal(submitted.ok, true, submitted.reason);
    view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, {}, ROOT);
    const receipts = view.entries.filter((entry) => entry.kind === 'receipt');
    assert.deepEqual(receipts.map((entry) => [entry.attempt, entry.body]), [
      [2, '旧回复正文'], [2, '迁移后的返工回复'],
    ]);
  } finally { db.close(); }
});

test('讨论消息：项目内 seq 递增、client_id 幂等、after 增量读取且重开库仍在', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-discussion-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  project(db, 'p');
  project(db, 'q');

  const first = await post(db, '第一条讨论', { client_id: 'browser-request-1' });
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.entry.seq, 1);
  assert.equal(first.created, true);
  const repeated = await post(db, '第一条讨论', { client_id: 'browser-request-1' });
  assert.equal(repeated.entry.seq, 1);
  assert.equal(repeated.created, false);
  const second = await post(db, '第二条讨论');
  assert.equal(second.entry.seq, 2);
  assert.equal((await executeDiscussion(db, { action: 'post', project_id: 'q', body: '别的项目' }, envWith(undefined), ROOT)).entry.seq, 1);

  const tail = await executeDiscussion(db, { action: 'list', project_id: 'p', after: 1 }, {}, ROOT);
  assert.deepEqual(tail.entries.map((e) => [e.seq, e.kind, e.body]), [[2, 'discussion', '第二条讨论']]);
  assert.equal(tail.nextAfter, 2);
  assert.equal((await executeDiscussion(db, { action: 'list', project_id: 'p', after: 2 }, {}, ROOT)).entries.length, 0);
  db.close();

  db = openIndex(file);
  try {
    const restored = await executeDiscussion(db, { action: 'list', project_id: 'p', after: 0 }, {}, ROOT);
    assert.deepEqual(restored.entries.map((e) => e.body), ['第一条讨论', '第二条讨论']);
    bindSeat(db, { seat_id: 'p-owner', sessionId: 'member-session' });
    const memberRead = await executeDiscussion(db, { action: 'list', project_id: 'p', after: 0 }, {}, MEMBER);
    assert.equal(memberRead.ok, true);
    assert.equal(memberRead.entries.length, 2);
    assert.equal((await executeDiscussion(db, { action: 'post', project_id: 'p', body: '成员不能冒充 Lead' }, {}, MEMBER)).ok, false);
    assert.equal((await executeDiscussion(db, { action: 'list', project_id: 'p' }, {}, UNBOUND)).ok, false);
    assert.equal((await executeDiscussion(db, { action: 'list', project_id: 'q' }, {}, MEMBER)).ok, false);
  } finally { db.close(); }
});

test('指定就绪席位：delegate/submit 自动投影，同一 attempt 幂等且返工产生新 seq', async () => {
  const db = openIndex(':memory:');
  try {
    project(db);
    openSeat(db, { seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' });
    openSeat(db, { seat_id: 'other-project', post_id: 'plugin-eng', project_id: 'q' });
    db.exec(`INSERT INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1),('skills.seen',1,1);
      INSERT INTO b_posts(post_id,status,skills,scanned_at) VALUES('plugin-eng','ok','[]',1)`);
    const posted = await post(db, '请只读评估这条项目讨论');
    const calls = [];
    const env = envWith(successfulSubagent(calls));

    const denied = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'other-project',
    }, env, ROOT);
    assert.equal(denied.ok, false);
    assert.equal(calls.length, 0);

    const reply = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'reader',
    }, env, ROOT);
    assert.equal(reply.ok, true, reply.reason);
    assert.equal(reply.state, 'delegated');
    assert.equal(reply.child, null);
    assert.equal(calls.length, 1);
    const batch = calls[0];
    assert.deepEqual(Object.keys(batch).sort(), ['agent', 'calls', 'signal']);
    assert.equal(batch.agent, ROOT.agent, 'agent 必须来自 execute 第二参，不是工具 args 自报');
    assert.equal(batch.signal, ROOT.signal);
    assert.ok(Array.isArray(batch.calls));
    assert.equal(batch.calls.length, 1);
    assert.equal(batch.calls[0].name, 'subagent');
    assert.equal(typeof batch.calls[0].arguments, 'string');
    const payload = JSON.parse(batch.calls[0].arguments);
    assert.deepEqual(Object.keys(payload).sort(), ['description', 'prompt']);
    assert.match(payload.description, /^reader · /);
    assert.match(payload.prompt, /只读/);
    assert.match(payload.prompt, /请只读评估这条项目讨论/);
    const dispatchedRow = db.prepare(
      'SELECT state, child_session_id, last_error FROM b_intents WHERE id = ?',
    ).get(reply.intentId);
    assert.equal(dispatchedRow.state, 'delegated');
    assert.equal(dispatchedRow.child_session_id, null, '成功派发也不从回执猜会话 id');
    assert.match(dispatchedRow.last_error, /已派发；宿主未回传会话 id（子代理先绑定席位，之后按 seat 或 token 交卷）/);

    let view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    assert.deepEqual(view.entries.map((e) => [e.seq, e.kind, e.intentState]), [
      [1, 'discussion', null], [2, 'dispatch', 'delegated'],
    ]);
    assert.equal(view.entries[1].intentId, reply.intentId);

    const again = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, env, ROOT);
    assert.equal(again.ok, true);
    assert.equal(again.existing, true);
    assert.equal(again.intentId, reply.intentId);
    assert.equal(calls.length, 1, '同一讨论同一席位的重复请求不得再次派出');

    let task = db.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(reply.intentId);
    const submitted = submitIntent(db, {
      id: reply.intentId, result: '第一次真实只读回复', token: task.submit_token, now: 100,
    });
    assert.equal(submitted.ok, true, submitted.reason);
    view = await executeDiscussion(db, { action: 'list', project_id: 'p', after: 2 }, env, ROOT);
    assert.deepEqual(view.entries.map((e) => [e.seq, e.kind, e.body]), [[3, 'receipt', '第一次真实只读回复']]);
    assert.equal(db.prepare("SELECT body FROM b_project_discussion WHERE kind='receipt'").get().body, null,
      '时间线只保存投影位置，回复正文必须继续由 b_attempts 提供');

    // 合法拒收→重开→重派→再次提交仍复用同一个 receipt 游标；正文来自最新 attempt。
    assert.equal(closeIntent(db, { id: reply.intentId, verdict: 'rejected', note: '补充证据', callerIsLead: true }).ok, true);
    assert.equal(reopenIntent(db, { id: reply.intentId, callerIsLead: true }).ok, true);
    const rework = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, env, ROOT);
    assert.equal(rework.ok, true, rework.reason);
    assert.equal(rework.intentId, reply.intentId);
    assert.equal(rework.entry.kind, 'dispatch');
    assert.equal(rework.entry.attempt, 2);
    assert.equal(calls.length, 2);
    task = db.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(reply.intentId);
    assert.equal(submitIntent(db, {
      id: reply.intentId, result: '返工后的真实只读回复', token: task.submit_token, now: 200,
    }).ok, true);
    view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    const receipts = view.entries.filter((e) => e.kind === 'receipt');
    assert.deepEqual(receipts.map((e) => [e.seq, e.body, e.attempt]), [
      [3, '第一次真实只读回复', 1], [5, '返工后的真实只读回复', 2],
    ], '每个真实 attempt 各有一条不可变投影，不把返工改写进旧 seq');
    assert.deepEqual(view.entries.map((e) => [e.seq, e.kind]), [
      [1, 'discussion'], [2, 'dispatch'], [3, 'receipt'], [4, 'dispatch'], [5, 'receipt'],
    ]);
    const revisedTail = await executeDiscussion(db, { action: 'list', project_id: 'p', after: 3 }, env, ROOT);
    assert.deepEqual(revisedTail.entries.map((e) => [e.seq, e.kind, e.body]), [
      [4, 'dispatch', '请求 reader 只读回复讨论 #1'], [5, 'receipt', '返工后的真实只读回复'],
    ], '读过首次 receipt 的增量客户端也必须发现返工');
    assert.deepEqual((await executeDiscussion(db, { action: 'list', project_id: 'p', after: 5 }, env, ROOT)).entries, []);
  } finally { db.close(); }
});

test('reply 只接受 active 且 ready 的本项目席位，非 Lead 与归档席位都不能触发派发', async () => {
  const db = openIndex(':memory:');
  try {
    project(db);
    openSeat(db, { seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' });
    const posted = await post(db, '讨论正文');
    const calls = [];
    const env = envWith(successfulSubagent(calls));
    assert.equal((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, env, MEMBER)).ok, false);

    // 显式扫描到一张坏卡，readiness 必须真的拦在讨论派发前。
    db.prepare("INSERT INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1)").run();
    db.prepare("INSERT INTO b_posts(post_id,status,reason,skills,scanned_at) VALUES('plugin-eng','invalid','坏卡','[]',1)").run();
    assert.equal((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, env, ROOT)).ok, false);
    assert.equal(calls.length, 0);

    db.prepare("UPDATE b_posts SET status='ok', reason=NULL WHERE post_id='plugin-eng'").run();
    archiveSeat(db, 'reader');
    assert.equal((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, env, ROOT)).ok, false);
    assert.equal(calls.length, 0);
  } finally { db.close(); }
});

test('reply 能力端口：hasSkills 缺失/false 按未就绪拒绝；缺或抛错的 invokeSubagent 归一为可读失败', async () => {
  const db = openIndex(':memory:');
  try {
    project(db);
    openSeat(db, { seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' });
    await post(db, '能力端口讨论');
    db.exec(`INSERT INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1),('skills.seen',1,1);
      INSERT INTO b_posts(post_id,status,skills,scanned_at) VALUES('plugin-eng','ok','[]',1)`);
    const calls = [];
    const noSkills = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, envWith(successfulSubagent(calls), { hasSkills: false }), ROOT);
    assert.equal(noSkills.ok, false);
    assert.match(noSkills.reason, /不是 ready/);
    assert.equal(calls.length, 0, '没有 skills 能力时不得派发');

    // 旧 env.get('skills') 形态不再被当作能力来源：缺 hasSkills 等价于没有 skills。
    const legacyOnly = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, { get: () => ({}) }, ROOT);
    assert.equal(legacyOnly.ok, false);
    assert.match(legacyOnly.reason, /不是 ready/);
    assert.equal(calls.length, 0);

    // 能力对象缺 invokeSubagent：返回可读失败而不是抛，任务回滚到 open 且不留 delegated 痕迹。
    const missing = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, { ...envWith(undefined), invokeSubagent: undefined }, ROOT);
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /宿主适配器未提供 invokeSubagent/);
    assert.equal(missing.state, 'open');
    const row = db.prepare('SELECT state, submit_token, last_error FROM b_intents WHERE id = ?').get(missing.intentId);
    assert.equal(row.state, 'open');
    assert.equal(row.submit_token, null);
    assert.match(row.last_error, /宿主适配器未提供 invokeSubagent/);

    // 同步抛错的 invokeSubagent 也被归一为可读失败。
    const throwing = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, {
      ...envWith(undefined),
      invokeSubagent() { throw new Error('端口同步爆炸'); },
    }, ROOT);
    assert.equal(throwing.ok, false);
    assert.match(throwing.reason, /宿主适配器 invokeSubagent 调用失败：端口同步爆炸/);
    assert.equal(throwing.state, 'open');
    const throwingRow = db.prepare('SELECT state, submit_token, last_error FROM b_intents WHERE id = ?').get(throwing.intentId);
    assert.equal(throwingRow.state, 'open');
    assert.equal(throwingRow.submit_token, null);
    assert.match(throwingRow.last_error, /宿主适配器 invokeSubagent 调用失败：端口同步爆炸/);

    // 同一席位重试随后正常派发：失败没有留下假在途。
    const ok = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, envWith(successfulSubagent(calls)), ROOT);
    assert.equal(ok.ok, true, ok.reason);
    assert.equal(calls.length, 1);
  } finally { db.close(); }
});

test('共享操作对坏输入响亮失败，不让成员选择或伪造 receipt 类型', async () => {
  const db = openIndex(':memory:');
  try {
    project(db);
    for (const input of [
      { action: 'unknown', project_id: 'p' },
      { action: 'post', project_id: 'p', body: '  ' },
      { action: 'list', project_id: 'p', after: -1 },
      { action: 'reply', project_id: 'p', seq: 0, seat_id: 'p-owner' },
    ]) {
      const result = await executeDiscussion(db, input, envWith(undefined), ROOT);
      assert.equal(result.ok, false, JSON.stringify(input));
      assert.ok(result.reason);
    }
    const nullInput = await executeDiscussion(db, null, envWith(undefined), ROOT);
    assert.equal(nullInput.ok, false, 'null 也必须变成可见失败，不能在共享入口外抛');
    assert.ok(nullInput.reason);
    const posted = await post(db, '正常讨论');
    assert.equal(posted.entry.kind, 'discussion', '调用方只发讨论，类型由动作决定');
    assert.equal('kind' in posted.entry && posted.entry.kind !== 'receipt', true);
  } finally { db.close(); }
});
