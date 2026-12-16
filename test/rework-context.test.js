import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { openSeat } from '../src/org.js';
import {
  openIntent,
  delegateIntent,
  submitIntent,
  closeIntent,
  reopenIntent,
} from '../src/intents.js';

const fresh = () => openIndex(':memory:');
const captureDelegate = (prompts) => async (payload) => {
  assert.deepEqual(Object.keys(payload).sort(), ['description', 'prompt']);
  prompts.push(payload.prompt);
  return { ok: true, value: { kind: 'activation', name: 'activation-fixture' } };
};

function addProject(db, projectId, ownerSeat) {
  db.prepare(`
    INSERT INTO b_projects(project_id, goal, owner_seat_id, state, created_at)
    VALUES(?,?,?,'active',1)
  `).run(projectId, `完成 ${projectId}`, ownerSeat);
}

test('普通席位自动携带 duties；首次派发不编造返工段，并保留绑定与交卷契约', async () => {
  const db = fresh();
  try {
    openSeat(db, {
      seat_id: 'dev', post_id: 'plugin-eng', project_id: 'gameX', roles: ['实现战斗系统', '补充集成测试'],
    });
    const opened = openIntent(db, { title: '实现战斗', criteria: '测试通过', now: 100 });
    const prompts = [];
    const dispatched = await delegateIntent(db, {
      id: opened.id,
      seatId: 'dev',
      delegate: captureDelegate(prompts),
      makeToken: () => 'FIRST-TOKEN',
      hasSkills: false,
      now: 110,
    });
    assert.equal(dispatched.ok, true, dispatched.reason);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /你在本项目中的职责：实现战斗系统；补充集成测试/);
    assert.doesNotMatch(prompts[0], /这是返工/);
    assert.doesNotMatch(prompts[0], /你是本项目负责人/);
    assert.match(prompts[0], /org bind/);
    assert.match(prompts[0], /intent submit/);
    assert.match(prompts[0], /FIRST-TOKEN/);
  } finally { db.close(); }
});

test('项目 owner 派单自动携带分层验收边界', async () => {
  const db = fresh();
  try {
    openSeat(db, {
      seat_id: 'owner', post_id: 'plugin-eng', project_id: 'gameX', roles: ['整合跨专业交付'],
    });
    addProject(db, 'gameX', 'owner');
    const opened = openIntent(db, {
      title: '综合工作包', criteria: '通过终审', projectId: 'gameX', now: 200,
    });
    const prompts = [];
    const dispatched = await delegateIntent(db, {
      id: opened.id,
      seatId: 'owner',
      delegate: captureDelegate(prompts),
      makeToken: () => 'OWNER-TOKEN',
      hasSkills: false,
      now: 210,
    });
    assert.equal(dispatched.ok, true, dispatched.reason);
    assert.match(prompts[0], /你在本项目中的职责：整合跨专业交付/);
    assert.match(prompts[0], /可验收或拒收本项目其他成员的提交/);
    assert.match(prompts[0], /不可自审/);
    assert.match(prompts[0], /不可跨项目验收/);
    assert.match(prompts[0], /不可取消任务/);
    assert.match(prompts[0], /不可关闭 Project/);
    assert.doesNotMatch(prompts[0], /这是返工/);
  } finally { db.close(); }
});

test('rejected→reopen→delegate 自动带最近拒收、refs 与新 token，并对超长输入限长', async () => {
  const db = fresh();
  try {
    openSeat(db, { seat_id: 'dev', post_id: 'plugin-eng', project_id: 'gameX', roles: ['返工实现'] });
    const opened = openIntent(db, { title: '两轮交付', criteria: '解决拒收意见', now: 300 });
    const prompts = [];
    const delegate = captureDelegate(prompts);
    const firstDispatch = await delegateIntent(db, {
      id: opened.id,
      seatId: 'dev',
      delegate,
      makeToken: () => 'OLD-SECRET',
      hasSkills: false,
      now: 310,
    });
    assert.equal(firstDispatch.ok, true, firstDispatch.reason);
    assert.doesNotMatch(prompts[0], /这是返工/);

    const artifacts = Array.from({ length: 7 }, (_, i) => ({
      ref: `src/rework-${i + 1}.js`, kind: 'file', note: `第一轮产物 ${i + 1}`,
    }));
    const first = submitIntent(db, {
      id: opened.id,
      result: '第一版正文不要搬进返工消息',
      artifacts,
      token: 'OLD-SECRET',
      now: 320,
    });
    assert.equal(first.ok, true, first.reason);
    const longNote = `必须补齐集成验证。${'拒收细节'.repeat(200)}`;
    const rejected = closeIntent(db, {
      id: opened.id,
      verdict: 'rejected',
      note: longNote,
      callerIsLead: true,
      now: 330,
    });
    assert.equal(rejected.ok, true, rejected.reason);
    assert.equal(reopenIntent(db, { id: opened.id, callerIsLead: true, now: 340 }).ok, true);

    const secondDispatch = await delegateIntent(db, {
      id: opened.id,
      seatId: 'dev',
      delegate,
      makeToken: () => 'NEW-SECRET',
      hasSkills: false,
      now: 350,
    });
    assert.equal(secondDispatch.ok, true, secondDispatch.reason);
    assert.equal(prompts.length, 2);
    const prompt = prompts[1];
    assert.match(prompt, /这是返工：先解决最近一次拒收意见/);
    assert.match(prompt, /最近拒收：attempt 1/);
    assert.match(prompt, /必须补齐集成验证/);
    assert.match(prompt, /已截断/, '超长拒收意见必须标明截断');
    assert.equal(prompt.includes(longNote), false, '不能把完整超长 note 原样塞入');
    for (let i = 1; i <= 5; i++) assert.match(prompt, new RegExp(`src/rework-${i}\\.js`));
    assert.doesNotMatch(prompt, /src\/rework-6\.js/);
    assert.doesNotMatch(prompt, /src\/rework-7\.js/);
    assert.match(prompt, /仅列前 5 条，共 7 条，其余已省略/);
    assert.match(prompt, /上次产物引用（仅 ref/);
    assert.doesNotMatch(prompt, /第一版正文不要搬进返工消息/);
    assert.match(prompt, /NEW-SECRET/);
    assert.doesNotMatch(prompt, /OLD-SECRET/, '重派不得沿用旧 token');
  } finally { db.close(); }
});

test('坏 roles JSON 不让派活失败，也不伪造职责段', async () => {
  const db = fresh();
  try {
    openSeat(db, { seat_id: 'dev', post_id: 'plugin-eng', project_id: 'gameX', roles: ['会被覆盖'] });
    db.prepare("UPDATE b_seats SET roles = '{bad json' WHERE seat_id = 'dev'").run();
    const opened = openIntent(db, { title: '坏职责数据', criteria: '仍能派活', now: 400 });
    const prompts = [];
    const dispatched = await delegateIntent(db, {
      id: opened.id,
      seatId: 'dev',
      delegate: captureDelegate(prompts),
      makeToken: () => 'SAFE-TOKEN',
      hasSkills: false,
      now: 410,
    });
    assert.equal(dispatched.ok, true, dispatched.reason);
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0], /你在本项目中的职责/);
    assert.doesNotMatch(prompts[0], /会被覆盖/);
    assert.match(prompts[0], /SAFE-TOKEN/);
  } finally { db.close(); }
});
