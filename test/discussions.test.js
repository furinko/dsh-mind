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
      calls.push(input);
      return { isError: false, value: {} };
    },
  };
}

function envWith(tools) {
  return {
    get(name) {
      if (name === 'tools') return tools;
      if (name === 'skills') return {};
      return undefined;
    },
  };
}

async function post(db, body, extra = {}) {
  return executeDiscussion(db, {
    action: 'post', project_id: 'p', body, ...extra,
  }, envWith(undefined), ROOT);
}

test('schema v15：项目讨论表随新库建立，v14 原位迁移且既有数据不丢', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-discussion-v15-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  assert.equal(SCHEMA_VERSION, 15);
  project(db);
  db.prepare("INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,source_type,trust,evidence,state,created_at,updated_at) VALUES('keep','fact','保留','正文','保留','lead','org','','verified','A','原文','active',1,1)").run();
  db.exec('DROP TABLE b_project_discussion');
  db.exec('PRAGMA user_version = 14');
  db.close();

  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 15);
    assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='b_project_discussion'").get());
    assert.equal(db.prepare("SELECT title FROM b_items WHERE id='keep'").get().title, '保留');
    assert.equal(db.prepare("SELECT goal FROM b_projects WHERE project_id='p'").get().goal, '验证 p 讨论');
    // 半途迁移可重入：表已存在而版本仍停在 v14 时，不应重复建表或清空。
    db.exec('PRAGMA user_version = 14');
  } finally { db.close(); }
  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 15);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1);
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

test('指定就绪席位：真实 delegate/submit 路径自动投影一次回复，返工也不复制 receipt', async () => {
  const db = openIndex(':memory:');
  try {
    project(db);
    openSeat(db, { seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' });
    openSeat(db, { seat_id: 'other-project', post_id: 'plugin-eng', project_id: 'q' });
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
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'subagent');
    assert.match(calls[0].arguments.prompt, /只读/);
    assert.match(calls[0].arguments.prompt, /请只读评估这条项目讨论/);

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
    assert.equal(calls.length, 2);
    task = db.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(reply.intentId);
    assert.equal(submitIntent(db, {
      id: reply.intentId, result: '返工后的真实只读回复', token: task.submit_token, now: 200,
    }).ok, true);
    view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    const receipts = view.entries.filter((e) => e.kind === 'receipt');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].seq, 3);
    assert.equal(receipts[0].body, '返工后的真实只读回复');
    assert.equal(receipts[0].attempt, 2);
    assert.deepEqual((await executeDiscussion(db, { action: 'list', project_id: 'p', after: 3 }, env, ROOT)).entries, []);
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
