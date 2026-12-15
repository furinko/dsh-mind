import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { openIntent } from '../src/intents.js';
import { executeBoardAction } from '../src/board-actions.js';

const ROOT = { agent: { session: { id: 's-root', header: {} } } };
const CHILD = { agent: { session: { id: 's-child', header: { origin: 'subagent' } } } };

function submittedTask(db, title = '看板验收任务') {
  const opened = openIntent(db, { callerIsLead: true, title, criteria: '通过验收', now: 1 });
  assert.equal(opened.ok, true, opened.reason);
  db.prepare("UPDATE b_intents SET state = 'submitted' WHERE id = ?").run(opened.id);
  db.prepare("INSERT INTO b_attempts(intent_id, attempt, result, submit_auth) VALUES(?, 1, '交卷说明', 'token')").run(opened.id);
  return opened.id;
}

test('看板动作：根会话 Lead 可以通过与打回；打回必须带修改要求，状态机写回 b_attempts', () => {
  const db = openIndex(':memory:');
  try {
    const a = submittedTask(db, '可通过的任务');
    const done = executeBoardAction(db, { action: 'close', id: a, verdict: 'done', note: '验收通过' }, ROOT);
    assert.equal(done.ok, true, done.reason);
    assert.equal(done.state, 'done');
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(a).state, 'done');
    const attemptDone = db.prepare('SELECT verdict, decided_by_role FROM b_attempts WHERE intent_id = ? AND attempt = 1').get(a);
    assert.deepEqual({ ...attemptDone }, { verdict: 'done', decided_by_role: 'lead' });

    const b = submittedTask(db, '要打回的任务');
    const noNote = executeBoardAction(db, { action: 'close', id: b, verdict: 'rejected', note: '   ' }, ROOT);
    assert.equal(noNote.ok, false);
    assert.match(noNote.reason, /rejected 必须给非空 note/);
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(b).state, 'submitted', '空理由不得改状态');

    const rejected = executeBoardAction(db, { action: 'close', id: b, verdict: 'rejected', note: '补一版回归测试' }, ROOT);
    assert.equal(rejected.ok, true, rejected.reason);
    assert.equal(rejected.state, 'rejected');
    const attemptRejected = db.prepare('SELECT verdict, note FROM b_attempts WHERE intent_id = ? AND attempt = 1').get(b);
    assert.deepEqual({ ...attemptRejected }, { verdict: 'rejected', note: '补一版回归测试' });

    const reopened = executeBoardAction(db, { action: 'reopen', id: b }, ROOT);
    assert.equal(reopened.ok, true, reopened.reason);
    assert.equal(reopened.state, 'open');
  } finally { db.close(); }
});

test('看板动作：身份只信宿主上下文——子代理与无身份调用一律被拒，不改任务', () => {
  const db = openIndex(':memory:');
  try {
    const a = submittedTask(db);
    for (const args2 of [CHILD, {}, { agent: { session: {} } }]) {
      const denied = executeBoardAction(db, { action: 'close', id: a, verdict: 'done' }, args2);
      assert.equal(denied.ok, false);
      assert.match(denied.reason, /授权失败/);
    }
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(a).state, 'submitted');
    const childReopen = executeBoardAction(db, { action: 'reopen', id: a }, CHILD);
    assert.equal(childReopen.ok, false);
    // 输入里自报 Lead 也不采信：身份只从 args2 取。
    const spoof = executeBoardAction(db, { action: 'close', id: a, verdict: 'done', callerIsLead: true, callerSessionId: 's-spoof' }, {});
    assert.equal(spoof.ok, false);
    assert.match(spoof.reason, /授权失败/);
  } finally { db.close(); }
});

test('看板动作：坏输入与非白名单 verdict 返回可读拒绝，不崩不写库', () => {
  const db = openIndex(':memory:');
  try {
    assert.equal(executeBoardAction(db, null, ROOT).ok, false);
    assert.equal(executeBoardAction(db, [], ROOT).ok, false);
    assert.match(executeBoardAction(db, { action: 'close', verdict: 'done' }, ROOT).reason, /缺少任务 id/);
    const a = submittedTask(db);
    for (const verdict of ['cancelled', 'open', '', 'DONE']) {
      const r = executeBoardAction(db, { action: 'close', id: a, verdict }, ROOT);
      assert.equal(r.ok, false);
      assert.match(r.reason, /只能验收通过/);
    }
    assert.match(executeBoardAction(db, { action: 'delete', id: a }, ROOT).reason, /未知看板动作/);
    assert.match(executeBoardAction(db, { action: 'close', id: 't-missing', verdict: 'done' }, ROOT).reason, /无此任务/);
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(a).state, 'submitted');
  } finally { db.close(); }
});
