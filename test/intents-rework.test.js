import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { openSeat, bindSeat } from '../src/org.js';
import {
  INTENT_STATES,
  INTENT_TERMINAL_STATES,
  openIntent,
  delegateIntent,
  submitIntent,
  closeIntent,
  reopenIntent,
  setIntentBlocked,
  getIntent,
  listIntents,
} from '../src/intents.js';

const fresh = () => openIndex(':memory:');
const portStub = () => {
  const port = {
    calls: 0,
    async delegate() {
      port.calls += 1;
      return { ok: true, value: { kind: 'activation', name: 'activation-fixture' } };
    },
  };
  return port;
};

function addProject(db, projectId = 'gameX', ownerSeatId = 'owner', state = 'active') {
  db.prepare(`
    INSERT INTO b_projects(project_id, goal, owner_seat_id, state, created_at)
    VALUES(?,?,?,?,1)
  `).run(projectId, `完成 ${projectId}`, ownerSeatId, state);
}

function addSeat(db, seatId, projectId = 'gameX') {
  openSeat(db, { seat_id: seatId, post_id: 'plugin-eng', project_id: projectId });
}

async function openAndDelegate(db, { title = '工作包', projectId, seatId = 'dev', now = 100, token = 'tok-1' } = {}) {
  const opened = openIntent(db, { callerIsLead: true, title, criteria: '可验收', projectId, now });
  const port = portStub();
  const delegated = await delegateIntent(db, { callerIsLead: true,
    id: opened.id, seatId, delegate: port.delegate, makeToken: () => token, hasSkills: false, now: now + 1,
  });
  assert.equal(delegated.ok, true, delegated.reason);
  return { id: opened.id, token };
}

test('完整返工链：open→delegate→submit→rejected→reopen→delegate→owner submit→Lead done', async () => {
  const db = fresh();
  try {
    assert.ok(SCHEMA_VERSION >= 12, 'P1a 行为应在当前审计 schema 上继续成立');
    assert.deepEqual(INTENT_STATES, ['open', 'delegated', 'submitted', 'rejected', 'done', 'cancelled']);
    assert.deepEqual(INTENT_TERMINAL_STATES, ['done', 'cancelled']);
    addSeat(db, 'owner');
    addSeat(db, 'dev');
    addProject(db);

    const opened = openIntent(db, { callerIsLead: true,
      title: '整合角色场景', criteria: '两专业结果合成且通过验收', projectId: 'gameX', now: 1000,
    });
    assert.equal(opened.project, 'gameX');
    let blocked = setIntentBlocked(db, {
      id: opened.id, blocked: true, reason: '开工前等方向', callerIsLead: true, now: 1100,
    });
    assert.equal(blocked.ok, true);
    assert.equal(blocked.state, 'open');

    const port = portStub();
    const firstDispatch = await delegateIntent(db, { callerIsLead: true,
      id: opened.id, seatId: 'dev', delegate: port.delegate, makeToken: () => 'tok-first', hasSkills: false, now: 1200,
    });
    assert.equal(firstDispatch.ok, true, firstDispatch.reason);
    let current = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(current.project, 'gameX');
    assert.equal(current.delegatedAt, 1200);
    assert.equal(current.lastActivityAt, 1200);
    assert.equal(current.blocked, false, '成功派发必须清除开工前阻塞');
    assert.equal(current.blockedAt, null);

    const first = submitIntent(db, {
      id: opened.id,
      result: '第一版：实现完成',
      artifacts: [{ ref: 'src/scene-v1.js', kind: 'file', note: '第一版实现' }],
      token: 'tok-first',
      now: 1300,
    });
    assert.equal(first.ok, true, first.reason);
    assert.equal(first.attempt, 1);
    assert.equal(first.auth, 'token');

    // submitted 不能跳过验收直接取消；非 Lead 也不能替自己验收。
    const cancelSubmitted = closeIntent(db, {
      id: opened.id, verdict: 'cancelled', callerIsLead: true, now: 1350,
    });
    assert.equal(cancelSubmitted.ok, false);
    assert.equal(cancelSubmitted.state, 'submitted');
    assert.throws(() => closeIntent(db, {
      id: opened.id, verdict: 'rejected', callerIsLead: true, now: 1351,
    }), /非空 note/);
    assert.equal(closeIntent(db, {
      id: opened.id, verdict: 'done', callerIsLead: false, now: 1352,
    }).ok, false);

    const rejected = closeIntent(db, {
      id: opened.id,
      verdict: 'rejected',
      note: '第一版缺少集成验证',
      callerIsLead: true,
      now: 1400,
    });
    assert.equal(rejected.ok, true, rejected.reason);
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.closed_at, null, '打回返工不是终态');
    current = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(current.closedAt, null);
    assert.equal(current.attempts.length, 1);
    assert.equal(current.attempts[0].verdict, 'rejected');
    assert.equal(current.attempts[0].note, '第一版缺少集成验证');
    assert.equal(current.attempts[0].decidedAt, 1400);

    setIntentBlocked(db, {
      id: opened.id, blocked: true, reason: '返工前等资源', callerIsLead: true, now: 1500,
    });
    assert.equal(reopenIntent(db, { callerIsLead: true, id: opened.id, callerIsLead: false, now: 1550 }).ok, false);
    const reopened = reopenIntent(db, { callerIsLead: true, id: opened.id, callerIsLead: true, now: 1600 });
    assert.equal(reopened.ok, true, reopened.reason);
    assert.equal(reopened.state, 'open');
    current = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(current.blocked, false);
    assert.equal(current.blockedReason, null);
    assert.equal(current.closedAt, null);
    assert.equal(current.attempts.length, 1, '重开不抹除上一轮');

    const secondDispatch = await delegateIntent(db, { callerIsLead: true,
      id: opened.id, seatId: 'dev', delegate: port.delegate, makeToken: () => 'tok-second', hasSkills: false, now: 1700,
    });
    assert.equal(secondDispatch.ok, true, secondDispatch.reason);

    // 项目 owner 可以在新 root 汇总交卷，但不能因此获得 Lead 验收权。
    bindSeat(db, { seat_id: 'owner', sessionId: 'owner-new-root', now: 1750 });
    const second = submitIntent(db, {
      id: opened.id,
      result: '第二版：负责人已汇总实现与验证',
      callerSessionId: 'owner-new-root',
      now: 1800,
      // 故意不给 artifacts：第二轮是空登记，不继承 src/scene-v1.js。
    });
    assert.equal(second.ok, true, second.reason);
    assert.equal(second.attempt, 2);
    assert.equal(second.auth, 'owner');

    const ownerCannotClose = closeIntent(db, {
      id: opened.id, verdict: 'done', callerIsLead: false, now: 1850,
    });
    assert.equal(ownerCannotClose.ok, false);
    assert.equal(ownerCannotClose.state, 'submitted');

    const done = closeIntent(db, {
      id: opened.id, verdict: 'done', note: '第二轮验收通过', callerIsLead: true, now: 1900,
    });
    assert.equal(done.ok, true, done.reason);
    assert.equal(done.attempt, 2);
    assert.equal(done.closed_at, 1900);

    current = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(current.state, 'done');
    assert.equal(current.result, '第二版：负责人已汇总实现与验证');
    assert.deepEqual(current.artifacts, [], '当前摘要不得把第一轮产物冒充第二轮');
    assert.equal(current.lastActivityAt, 1900);
    assert.equal(current.closedAt, 1900);
    assert.deepEqual(current.attempts.map((a) => a.attempt), [1, 2]);
    assert.equal(current.attempts[0].result, '第一版：实现完成');
    assert.deepEqual(current.attempts[0].artifacts, [
      { ref: 'src/scene-v1.js', kind: 'file', note: '第一版实现' },
    ]);
    assert.equal(current.attempts[0].note, '第一版缺少集成验证');
    assert.equal(current.attempts[0].submitAuth, 'token');
    assert.equal(current.attempts[1].result, '第二版：负责人已汇总实现与验证');
    assert.deepEqual(current.attempts[1].artifacts, []);
    assert.equal(current.attempts[1].note, '第二轮验收通过');
    assert.equal(current.attempts[1].submitAuth, 'owner');
    assert.equal(current.attempts[1].submittedAt, 1800);
    assert.equal(current.attempts[1].decidedAt, 1900);

    const listed = listIntents(db, { state: 'done', callerIsLead: true }).find((x) => x.id === opened.id);
    assert.equal(listed.project, 'gameX');
    assert.equal(listed.lastActivityAt, 1900);
    assert.equal(listed.delegatedAt, 1700);
    assert.equal(listed.blocked, false);
    assert.throws(() => listIntents(db, { state: 'abandoned', callerIsLead: true }), /未知任务状态/);
    assert.equal(closeIntent(db, { id: opened.id, verdict: 'done', callerIsLead: true }).ok, false);
  } finally { db.close(); }
});

test('无 attempt 历史的旧任务未给 artifacts 仍保留旧登记；无项目任务采用席位项目', async () => {
  const db = fresh();
  try {
    addSeat(db, 'dev', 'repos');
    const { id, token } = await openAndDelegate(db, { projectId: undefined, now: 200 });
    const legacy = JSON.stringify([{ ref: 'docs/legacy.md', kind: 'file' }]);
    db.prepare('UPDATE b_intents SET artifacts = ? WHERE id = ?').run(legacy, id);
    const submitted = submitIntent(db, { id, result: '旧库第一次留痕', token, now: 300 });
    assert.equal(submitted.ok, true, submitted.reason);
    const shown = getIntent(db, id, { callerIsLead: true });
    assert.equal(shown.project, 'repos');
    assert.deepEqual(shown.artifacts, [{ ref: 'docs/legacy.md', kind: 'file' }]);
    assert.equal(shown.attempts.length, 1);
    assert.deepEqual(shown.attempts[0].artifacts, [{ ref: 'docs/legacy.md', kind: 'file' }]);
  } finally { db.close(); }
});

test('项目校验、跨项目派单拒绝，以及 cancelled 与 rejected 的不同终态语义', async () => {
  const db = fresh();
  try {
    addSeat(db, 'owner', 'gameX');
    addSeat(db, 'dev', 'gameX');
    addSeat(db, 'other', 'otherProject');
    addProject(db, 'gameX');
    addProject(db, 'closedGame', 'owner', 'done');
    assert.throws(() => openIntent(db, { callerIsLead: true, title: 'x', criteria: 'x', projectId: 'missing' }), /不存在/);
    assert.throws(() => openIntent(db, { callerIsLead: true, title: 'x', criteria: 'x', projectId: 'closedGame' }), /只有 active/);

    const opened = openIntent(db, { callerIsLead: true, title: '项目任务', criteria: 'x', projectId: 'gameX', now: 400 });
    const port = portStub();
    const mismatch = await delegateIntent(db, { callerIsLead: true,
      id: opened.id, seatId: 'other', delegate: port.delegate, hasSkills: false, now: 401,
    });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.reason, /不能跨项目派发/);
    assert.equal(port.calls, 0, '项目不一致时不能叫宿主');
    assert.equal(getIntent(db, opened.id, { callerIsLead: true }).state, 'open');

    const cancelled = closeIntent(db, {
      id: opened.id, verdict: 'cancelled', callerIsLead: true, now: 402,
    });
    assert.equal(cancelled.ok, true, cancelled.reason);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.closed_at, 402);
    const shown = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(shown.closedAt, 402);
    assert.equal(shown.attempts.length, 0, '从未交卷的取消不能伪造 rejected attempt');
    assert.equal(reopenIntent(db, { callerIsLead: true, id: opened.id, callerIsLead: true, now: 403 }).ok, false);
  } finally { db.close(); }
});

test('正交阻塞要求 Lead 与原因，block/unblock 不复制 Team 执行状态', async () => {
  const db = fresh();
  try {
    const opened = openIntent(db, { callerIsLead: true, title: '长期任务', criteria: 'x', now: 500 });
    assert.equal(setIntentBlocked(db, {
      id: opened.id, blocked: true, reason: 'x', callerIsLead: false,
    }).ok, false);
    assert.throws(() => setIntentBlocked(db, {
      id: opened.id, blocked: true, reason: '  ', callerIsLead: true,
    }), /非空 reason/);
    const blocked = setIntentBlocked(db, {
      id: opened.id, blocked: true, reason: '等待用户选择美术方向', callerIsLead: true, now: 501,
    });
    assert.equal(blocked.state, 'open');
    assert.equal(blocked.blockedAt, 501);
    let shown = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(shown.state, 'open');
    assert.equal(shown.blockedReason, '等待用户选择美术方向');
    assert.equal(shown.blockedAt, 501);
    assert.equal(shown.lastActivityAt, 501);
    const unblocked = setIntentBlocked(db, {
      id: opened.id, blocked: false, callerIsLead: true, now: 502,
    });
    assert.equal(unblocked.state, 'open');
    shown = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(shown.blocked, false);
    assert.equal(shown.blockedReason, null);
    assert.equal(shown.blockedAt, null);
    assert.equal(shown.lastActivityAt, 502);

    // 只有成功派发才清阻塞；宿主调用失败时恢复原控制面等待原因。
    addSeat(db, 'dev', 'repos');
    setIntentBlocked(db, {
      id: opened.id, blocked: true, reason: '资源仍未准备好', callerIsLead: true, now: 503,
    });
    const failed = await delegateIntent(db, { callerIsLead: true,
      id: opened.id,
      seatId: 'dev',
      delegate: async () => { throw new Error('host down'); },
      hasSkills: false,
      now: 504,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.woken, false);
    assert.equal(failed.stage, 'dispatch');
    assert.match(failed.reason, /派发失败：host down/);
    shown = getIntent(db, opened.id, { callerIsLead: true });
    assert.equal(shown.state, 'open');
    assert.equal(shown.delegatedAt, null);
    assert.equal(shown.blockedReason, '资源仍未准备好');
    assert.equal(shown.blockedAt, 503);
    assert.equal(shown.lastActivityAt, 504);
    const failedRow = db.prepare(
      'SELECT state, child_session_id, submit_token, delegated_at, last_error FROM b_intents WHERE id = ?',
    ).get(opened.id);
    assert.equal(failedRow.state, 'open');
    assert.equal(failedRow.child_session_id, null);
    assert.equal(failedRow.submit_token, null);
    assert.equal(failedRow.delegated_at, null);
    assert.match(failedRow.last_error, /派发失败：host down/);
  } finally { db.close(); }
});

test('delegate 端口：成功只认 {ok:true}，回执夹带的 id 一律不采用，旧 tools/exec 入参不被读取', async () => {
  const db = fresh();
  try {
    addSeat(db, 'dev', 'repos');
    const opened = openIntent(db, {
      callerIsLead: true, title: '不采信回执 id', criteria: '只信 bind/token', now: 700,
    });
    let called = 0;
    let payload = null;
    const result = await delegateIntent(db, {
      callerIsLead: true,
      id: opened.id,
      seatId: 'dev',
      makeToken: () => 'tok-ignore-id',
      hasSkills: false,
      now: 701,
      // 旧机制字段即使被误传也无处可用：业务只认 delegate 端口。
      tools: { async execute() { throw new Error('不得读取 tools'); } },
      exec: { sessionId: 'session-fake', agent: { session: { id: 'session-fake' } } },
      delegate: async (received) => {
        called += 1;
        payload = received;
        return {
          ok: true,
          value: {
            kind: 'activation', name: 'child-1',
            sessionId: 'session-ignored-a', childSessionId: 'session-ignored-b', session_id: 'session-ignored-c',
            childId: 'session-ignored-d', id: 'session-ignored-e',
            child: { id: 'session-ignored-f', session: { id: 'session-ignored-g' } },
            agent: { id: 'session-ignored-h', session: { id: 'session-ignored-i' } },
            session: { id: 'session-ignored-j' },
          },
        };
      },
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.state, 'delegated');
    assert.equal(result.woken, true);
    assert.equal(result.child, null);
    assert.equal(called, 1);
    assert.deepEqual(Object.keys(payload).sort(), ['description', 'prompt']);
    assert.match(payload.description, /^dev · /);
    const row = db.prepare(
      'SELECT state, child_session_id, delegated_at, submit_token, last_error FROM b_intents WHERE id = ?',
    ).get(opened.id);
    assert.equal(row.state, 'delegated');
    assert.equal(row.child_session_id, null);
    assert.equal(row.delegated_at, 701);
    assert.equal(row.submit_token, 'tok-ignore-id');
    assert.equal(row.last_error, '已派发；宿主未回传会话 id（子代理先绑定席位，之后按 seat 或 token 交卷）');
  } finally { db.close(); }
});

test('delegate 端口缺失与失败返回：都给出可读失败并保持/回滚为 open', async () => {
  const db = fresh();
  try {
    addSeat(db, 'dev', 'repos');
    const opened = openIntent(db, {
      callerIsLead: true, title: '端口失败收口', criteria: '回 open 且痕迹清空', now: 800,
    });
    const missing = await delegateIntent(db, {
      callerIsLead: true, id: opened.id, seatId: 'dev', hasSkills: false, now: 801,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.state, 'open');
    assert.equal(missing.reason, '宿主未提供 tools.execute（无法走官方 subagent 工具）');
    let row = db.prepare(
      'SELECT state, child_session_id, submit_token, delegated_at, last_error FROM b_intents WHERE id = ?',
    ).get(opened.id);
    assert.equal(row.state, 'open');
    assert.equal(row.last_error, null);
    assert.equal(row.submit_token, null);

    const reason = '宿主 subagent 工具未返回可靠成功：回执形状不可靠（results 长度不为 1 或 callId 对不上）';
    const rejected = await delegateIntent(db, {
      callerIsLead: true,
      id: opened.id,
      seatId: 'dev',
      delegate: async () => ({ ok: false, error: reason }),
      makeToken: () => 'tok-fail',
      hasSkills: false,
      now: 802,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.state, 'open');
    assert.equal(rejected.woken, false);
    assert.equal(rejected.stage, 'dispatch');
    assert.equal(rejected.reason, reason);
    row = db.prepare(
      'SELECT state, child_session_id, submit_token, delegated_at, last_error FROM b_intents WHERE id = ?',
    ).get(opened.id);
    assert.equal(row.state, 'open');
    assert.equal(row.child_session_id, null);
    assert.equal(row.submit_token, null);
    assert.equal(row.delegated_at, null);
    assert.equal(row.last_error, reason);
  } finally { db.close(); }
});

test('submit 与 close 任一步失败都回滚，不产生半个 attempt 或半个验收', async () => {
  const db = fresh();
  try {
    addSeat(db, 'dev', 'repos');
    const { id, token } = await openAndDelegate(db, { title: '事务任务', now: 600 });
    const readCurrent = () => db.prepare(`
      SELECT state, result, artifacts, submit_auth, last_activity_at, closed_at
      FROM b_intents WHERE id = ?
    `).get(id);
    const beforeSubmit = { ...readCurrent() };
    const invalid = submitIntent(db, {
      id, result: '非法产物不能留痕', artifacts: [], token, now: 605,
    });
    assert.equal(invalid.ok, false);
    assert.match(invalid.reason, /artifacts 非法/);
    assert.deepEqual({ ...readCurrent() }, beforeSubmit);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_attempts WHERE intent_id = ?').get(id).n, 0);

    db.exec(`
      CREATE TRIGGER force_submit_failure BEFORE UPDATE ON b_intents
      WHEN NEW.state = 'submitted'
      BEGIN SELECT RAISE(ABORT, 'forced submit failure'); END;
    `);
    assert.throws(() => submitIntent(db, {
      id, result: '会回滚的交卷', token, now: 610,
    }), /forced submit failure/);
    assert.deepEqual({ ...readCurrent() }, beforeSubmit);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_attempts WHERE intent_id = ?').get(id).n, 0);
    db.exec('DROP TRIGGER force_submit_failure');

    const submitted = submitIntent(db, { id, result: '正常交卷', token, now: 620 });
    assert.equal(submitted.ok, true, submitted.reason);
    db.exec(`
      CREATE TRIGGER force_close_failure BEFORE UPDATE ON b_intents
      WHEN NEW.state = 'done'
      BEGIN SELECT RAISE(ABORT, 'forced close failure'); END;
    `);
    assert.throws(() => closeIntent(db, {
      id, verdict: 'done', note: '会回滚的验收', callerIsLead: true, now: 630,
    }), /forced close failure/);
    const current = getIntent(db, id, { callerIsLead: true });
    assert.equal(current.state, 'submitted');
    assert.equal(current.closedAt, null);
    assert.equal(current.lastActivityAt, 620);
    assert.equal(current.attempts[0].verdict, null);
    assert.equal(current.attempts[0].note, null);
    assert.equal(current.attempts[0].decidedAt, null);
  } finally { db.close(); }
});
