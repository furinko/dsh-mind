import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { openSeat, bindSeat } from '../src/org.js';
import {
  openIntent,
  delegateIntent,
  submitIntent,
  closeIntent,
  getIntent,
} from '../src/intents.js';

const fresh = () => openIndex(':memory:');
const delegateStub = () => ({
  async delegate() { return { ok: true, value: { kind: 'activation', name: 'activation-fixture' } }; },
});

function addProject(db, projectId, ownerSeatId) {
  db.prepare(`
    INSERT INTO b_projects(project_id, goal, owner_seat_id, state, created_at)
    VALUES(?,?,?,'active',1)
  `).run(projectId, `完成 ${projectId}`, ownerSeatId);
}

async function submitted(db, {
  projectId,
  ownerSeat = 'owner',
  workerSeat = 'dev',
  submitAs = 'member',
  token = 'tok-member',
} = {}) {
  openSeat(db, { seat_id: ownerSeat, post_id: 'plugin-eng', project_id: projectId });
  if (workerSeat !== ownerSeat) {
    openSeat(db, { seat_id: workerSeat, post_id: 'plugin-eng', project_id: projectId });
  }
  addProject(db, projectId, ownerSeat);
  const opened = openIntent(db, { callerIsLead: true,
    title: `${projectId} 综合工作包`, criteria: '通过分层验收', projectId, now: 100,
  });
  const dispatched = await delegateIntent(db, { callerIsLead: true,
    id: opened.id,
    seatId: workerSeat,
    delegate: delegateStub().delegate,
    makeToken: () => token,
    hasSkills: false,
    now: 110,
  });
  assert.equal(dispatched.ok, true, dispatched.reason);
  const ownerSession = `${projectId}-owner-window`;
  let submittedResult;
  if (submitAs === 'owner') {
    bindSeat(db, { seat_id: ownerSeat, sessionId: ownerSession, now: 115 });
    submittedResult = submitIntent(db, {
      id: opened.id,
      result: '负责人综合交卷',
      callerSessionId: ownerSession,
      now: 120,
    });
  } else {
    submittedResult = submitIntent(db, {
      id: opened.id,
      result: '成员交卷',
      token,
      now: 120,
    });
  }
  assert.equal(submittedResult.ok, true, submittedResult.reason);
  return { id: opened.id, ownerSession, submitAuth: submittedResult.auth };
}

test('owner 可通过或拒收其他席位提交，审计角色/席位/窗口正确', async () => {
  const db = fresh();
  try {
    assert.ok(SCHEMA_VERSION >= 12, '该用例需要验收审计字段，不钉死后续 schema 升版');
    const accepted = await submitted(db, { projectId: 'gameA' });
    bindSeat(db, { seat_id: 'owner', sessionId: accepted.ownerSession, now: 130 });
    const done = closeIntent(db, {
      id: accepted.id,
      verdict: 'done',
      note: '综合质量通过',
      callerIsLead: false,
      callerSessionId: accepted.ownerSession,
      now: 140,
    });
    assert.equal(done.ok, true, done.reason);
    assert.equal(done.state, 'done');
    let shown = getIntent(db, accepted.id, { callerSessionId: accepted.ownerSession });
    assert.equal(shown.attempts[0].verdict, 'done');
    assert.equal(shown.attempts[0].decidedByRole, 'owner');
    assert.equal(shown.attempts[0].decidedBySeatId, 'owner');
    assert.equal(shown.attempts[0].decidedBySessionTail, accepted.ownerSession.slice(-8));
    assert.equal(JSON.stringify(shown.attempts).includes(accepted.ownerSession), false,
      '摘要不能泄露完整会话 id');
    assert.equal(db.prepare(`
      SELECT decided_by_session_id FROM b_attempts WHERE intent_id = ? AND attempt = 1
    `).get(accepted.id).decided_by_session_id, accepted.ownerSession, '完整 id 只留在库里');

    const rejectedTask = await submitted(db, {
      projectId: 'gameB', ownerSeat: 'owner-b', workerSeat: 'dev-b', token: 'tok-b',
    });
    bindSeat(db, { seat_id: 'owner-b', sessionId: rejectedTask.ownerSession, now: 150 });
    const rejected = closeIntent(db, {
      id: rejectedTask.id,
      verdict: 'rejected',
      note: '跨专业结果仍未对齐',
      callerIsLead: false,
      callerSessionId: rejectedTask.ownerSession,
      now: 160,
    });
    assert.equal(rejected.ok, true, rejected.reason);
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.closed_at, null);
    shown = getIntent(db, rejectedTask.id, { callerSessionId: rejectedTask.ownerSession });
    assert.equal(shown.closedAt, null);
    assert.equal(shown.attempts[0].note, '跨专业结果仍未对齐');
    assert.equal(shown.attempts[0].decidedByRole, 'owner');
    assert.equal(shown.attempts[0].decidedBySeatId, 'owner-b');
    assert.equal(shown.attempts[0].decidedBySessionTail, rejectedTask.ownerSession.slice(-8));
  } finally { db.close(); }
});

test('owner 自审两条路径都拒绝；Lead 可验收 owner 综合交卷并记 lead', async () => {
  const db = fresh();
  try {
    // 情形一：最新 attempt 由 owner 汇总提交，即使责任席位是 dev，也不能自审。
    const ownerSubmitted = await submitted(db, {
      projectId: 'gameOwner', submitAs: 'owner',
    });
    const selfByAuth = closeIntent(db, {
      id: ownerSubmitted.id,
      verdict: 'done',
      callerIsLead: false,
      callerSessionId: ownerSubmitted.ownerSession,
      now: 200,
    });
    assert.equal(selfByAuth.ok, false);
    assert.match(selfByAuth.reason, /不能自审/);
    assert.equal(selfByAuth.state, 'submitted');
    assert.equal(getIntent(db, ownerSubmitted.id, { callerSessionId: ownerSubmitted.ownerSession }).attempts[0].verdict, null, '拒绝自审不得部分写入');

    const leadDone = closeIntent(db, {
      id: ownerSubmitted.id,
      verdict: 'done',
      note: 'Lead 终审通过',
      callerIsLead: true,
      callerSessionId: 'same-lead-another-root-window',
      now: 210,
    });
    assert.equal(leadDone.ok, true, leadDone.reason);
    const leadShown = getIntent(db, ownerSubmitted.id, { callerIsLead: true });
    assert.equal(leadShown.attempts[0].decidedByRole, 'lead');
    assert.equal(leadShown.attempts[0].decidedBySeatId, null);
    assert.equal(leadShown.attempts[0].decidedBySessionTail, 'same-lead-another-root-window'.slice(-8));

    // 情形二：attempt 是 token 交卷，但 intent 责任席位本身就是 owner，同样不能自审。
    const ownSeat = await submitted(db, {
      projectId: 'gameOwnSeat', ownerSeat: 'owner-s', workerSeat: 'owner-s', token: 'tok-own-seat',
    });
    bindSeat(db, { seat_id: 'owner-s', sessionId: ownSeat.ownerSession, now: 220 });
    const selfBySeat = closeIntent(db, {
      id: ownSeat.id,
      verdict: 'done',
      callerIsLead: false,
      callerSessionId: ownSeat.ownerSession,
      now: 230,
    });
    assert.equal(selfBySeat.ok, false);
    assert.match(selfBySeat.reason, /不能自审/);
    assert.equal(getIntent(db, ownSeat.id, { callerSessionId: ownSeat.ownerSession }).attempts[0].verdict, null);
  } finally { db.close(); }
});

test('owner 不能跨项目验收，也不能 cancelled；Lead 的取消语义不变', async () => {
  const db = fresh();
  try {
    const a = await submitted(db, { projectId: 'gameCrossA', ownerSeat: 'owner-a', workerSeat: 'dev-a' });
    const b = await submitted(db, { projectId: 'gameCrossB', ownerSeat: 'owner-b', workerSeat: 'dev-b' });
    bindSeat(db, { seat_id: 'owner-a', sessionId: a.ownerSession, now: 300 });
    const cross = closeIntent(db, {
      id: b.id,
      verdict: 'done',
      callerIsLead: false,
      callerSessionId: a.ownerSession,
      now: 310,
    });
    assert.equal(cross.ok, false);
    assert.match(cross.reason, /跨项目|不是项目/);
    assert.equal(getIntent(db, b.id, { callerIsLead: true }).attempts[0].verdict, null);

    const opened = openIntent(db, { callerIsLead: true,
      title: 'owner 不得取消的任务', criteria: '只有 Lead 能取消', projectId: 'gameCrossA', now: 320,
    });
    const ownerCancel = closeIntent(db, {
      id: opened.id,
      verdict: 'cancelled',
      callerIsLead: false,
      callerSessionId: a.ownerSession,
      now: 330,
    });
    assert.equal(ownerCancel.ok, false);
    assert.match(ownerCancel.reason, /只有 Lead 能取消/);
    assert.equal(getIntent(db, opened.id, { callerSessionId: a.ownerSession }).state, 'open');
    const leadCancel = closeIntent(db, {
      id: opened.id,
      verdict: 'cancelled',
      callerIsLead: true,
      callerSessionId: 'lead-window',
      now: 340,
    });
    assert.equal(leadCancel.ok, true, leadCancel.reason);
    assert.equal(leadCancel.closed_at, 340);
  } finally { db.close(); }
});

test('历史 attempt 没有验收审计字段时按未知返回，不猜 Lead 或 owner', () => {
  const db = fresh();
  try {
    const opened = openIntent(db, { callerIsLead: true, title: '历史任务', criteria: '兼容读取', now: 400 });
    db.prepare(`
      INSERT INTO b_attempts(intent_id, attempt, result, artifacts, submitted_at)
      VALUES(?,1,'历史交卷','[]',NULL)
    `).run(opened.id);
    const shown = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(shown.attempts.length, 1);
    assert.equal(shown.attempts[0].submittedAt, null);
    assert.equal(shown.attempts[0].decidedByRole, null);
    assert.equal(shown.attempts[0].decidedBySeatId, null);
    assert.equal(shown.attempts[0].decidedBySessionTail, null);
  } finally { db.close(); }
});
