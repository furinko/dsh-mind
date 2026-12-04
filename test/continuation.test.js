import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { getIntent } from '../src/intents.js';
import { headlines, renderHeadlines } from '../src/headlines.js';
import { continuationContext } from '../src/continuation.js';

const PROJECT = 'gameX';

function fresh(t) {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  return db;
}

function addProject(db, over = {}) {
  const value = {
    projectId: PROJECT,
    goal: '完成可玩的第一章',
    owner: 'art-p1',
    state: 'active',
    createdAt: 1,
    ...over,
  };
  db.prepare(`
    INSERT INTO b_projects(project_id, goal, owner_seat_id, state, created_at)
    VALUES(?,?,?,?,?)
  `).run(value.projectId, value.goal, value.owner, value.state, value.createdAt);
}

function addTask(db, id, over = {}) {
  const value = {
    projectId: PROJECT,
    title: `任务 ${id}`,
    criteria: `判据 ${id}`,
    state: 'open',
    seatId: 'art-p1',
    result: `提交正文 ${id}`,
    artifacts: '[]',
    createdAt: 1,
    lastActivityAt: null,
    ...over,
  };
  db.prepare(`
    INSERT INTO b_intents(id, title, criteria, state, seat_id, project_id,
      result, artifacts, created_at, last_activity_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)
  `).run(
    id, value.title, value.criteria, value.state, value.seatId, value.projectId,
    value.result, value.artifacts, value.createdAt, value.lastActivityAt,
  );
}

function addMemory(db, id, over = {}) {
  const { state, ...extra } = over;
  const value = {
    id,
    kind: 'fact',
    title: `项目续接记忆 ${id}`,
    body: `续接正文 ${id}`,
    sourceType: 'verified',
    evidence: `证据 ${id}`,
    sourceRef: `docs/${id}.md`,
    supports: [],
    ifWrong: '续接时会采用错误做法',
    scope: `project:${PROJECT}`,
    now: 1,
    skipDedup: true,
    ...extra,
  };
  const result = write(db, value);
  assert.equal(result.ok, true, result.reason);
  if (state) db.prepare('UPDATE b_items SET state = ? WHERE id = ?').run(state, id);
  return id;
}

test('projectId 缺失或全为空白时返回 missing_project', (t) => {
  const db = fresh(t);
  for (const input of [undefined, null, {}, { projectId: null }, { projectId: '' }, { projectId: '   ' }]) {
    assert.deepEqual(continuationContext(db, input), { ok: false, reason: 'missing_project' });
  }
});

test('未登记 Project 仍返回该项目的任务与记忆详情，project 为 null', (t) => {
  const db = fresh(t);
  addTask(db, 't-ghost', {
    projectId: 'ghost', state: 'submitted', seatId: null,
    createdAt: 10, lastActivityAt: 20, result: '不应出现在摘要里的交卷正文',
  });
  addTask(db, 't-other', { projectId: 'other', createdAt: 999, lastActivityAt: 999 });
  addMemory(db, 'i_ghost', {
    scope: 'project:ghost', kind: 'decision', title: '未登记项目的续解决策',
    body: '未登记项目也有进度正文', evidence: '用户原话', sourceRef: null, now: 15,
  });
  addMemory(db, 'i_other', { scope: 'project:other', now: 999 });

  assert.deepEqual(continuationContext(db, { projectId: ' ghost ' }), {
    ok: true,
    projectId: 'ghost',
    project: null,
    tasks: [{
      id: 't-ghost', title: '任务 t-ghost', state: 'submitted', seat: null,
      project: 'ghost', lastActivityAt: 20,
    }],
    memory: [{
      id: 'i_ghost', kind: 'decision', title: '未登记项目的续解决策',
      body: '未登记项目也有进度正文', evidence: '用户原话', sourceRef: null,
      state: 'active', updatedAt: 15,
    }],
    gaps: ['no_project'],
  });
});

test('Project 返回 goal/state/owner，任务仅含四种未结状态并按活动时刻倒序', (t) => {
  const db = fresh(t);
  addProject(db, { goal: '验证项目目标会进入续接', owner: 'owner-seat', state: 'active' });
  addTask(db, 't-open', { createdAt: 10, lastActivityAt: null });
  addTask(db, 't-delegated', { state: 'delegated', createdAt: 20, lastActivityAt: 50 });
  addTask(db, 't-submitted', { state: 'submitted', createdAt: 40, lastActivityAt: null });
  addTask(db, 't-rejected', { state: 'rejected', createdAt: 30, lastActivityAt: 30 });
  addTask(db, 't-done', { state: 'done', createdAt: 999, lastActivityAt: 999 });
  addTask(db, 't-cancelled', { state: 'cancelled', createdAt: 998, lastActivityAt: 998 });
  addTask(db, 't-abandoned', { state: 'abandoned', createdAt: 997, lastActivityAt: 997 });
  addTask(db, 't-other-project', { projectId: 'other', createdAt: 996, lastActivityAt: 996 });

  const out = continuationContext(db, { projectId: PROJECT });
  assert.deepEqual(out.project, {
    goal: '验证项目目标会进入续接', state: 'active', owner: 'owner-seat',
    handoffSummary: null, nextAction: null, sourceRef: null, updatedAt: null,
  });
  assert.deepEqual(out.gaps, ['no_handoff', 'no_next_action']);
  assert.deepEqual(out.tasks.map((task) => task.id), [
    't-delegated', 't-submitted', 't-rejected', 't-open',
  ]);
  assert.equal(out.tasks.find((task) => task.id === 't-submitted').lastActivityAt, 40,
    '没有 last_activity_at 时必须用 created_at 兜底');
  assert.equal(out.tasks.find((task) => task.id === 't-open').lastActivityAt, 10);
});

test('交接字段进入 project，gaps 只按 no_project/no_handoff/no_next_action 的确定顺序报告', (t) => {
  const db = fresh(t);
  assert.deepEqual(continuationContext(db, { projectId: 'ghost' }).gaps, ['no_project']);

  addProject(db);
  assert.deepEqual(continuationContext(db, { projectId: PROJECT }).gaps, ['no_handoff', 'no_next_action']);

  db.prepare('UPDATE b_projects SET next_action = ? WHERE project_id = ?')
    .run('只有下一步，摘要仍缺失', PROJECT);
  assert.deepEqual(continuationContext(db, { projectId: PROJECT }).gaps, ['no_handoff']);

  db.prepare(`
    UPDATE b_projects
       SET handoff_summary = ?, next_action = ?, handoff_source_ref = ?, handoff_updated_at = ?
     WHERE project_id = ?
  `).run('垂直切片已验收', '处理第二轮反馈', 'docs/handoff.md', 1234, PROJECT);
  const complete = continuationContext(db, { projectId: PROJECT });
  assert.deepEqual(complete.project, {
    goal: '完成可玩的第一章', state: 'active', owner: 'art-p1',
    handoffSummary: '垂直切片已验收', nextAction: '处理第二轮反馈',
    sourceRef: 'docs/handoff.md', updatedAt: 1234,
  });
  assert.deepEqual(complete.gaps, []);

  db.prepare('UPDATE b_projects SET next_action = NULL WHERE project_id = ?').run(PROJECT);
  assert.deepEqual(continuationContext(db, { projectId: PROJECT }).gaps, ['no_next_action']);
});

test('记忆只取本 project scope 的 active/disputed，按 updated_at 倒序且 retired 不混入', (t) => {
  const db = fresh(t);
  addMemory(db, 'i_active', {
    title: '项目续接验收规范', body: '正文只在续接详情出现，不在标题层出现', now: 10,
  });
  addMemory(db, 'i_disputed', {
    title: '项目续接争议结论', body: '争议正文仍应返回', state: 'disputed', now: 30,
  });
  addMemory(db, 'i_retired', { state: 'retired', now: 999 });
  addMemory(db, 'i_superseded', { state: 'superseded', now: 888 });
  addMemory(db, 'i_org', { scope: 'org', now: 777 });
  addMemory(db, 'i_other', { scope: 'project:other', now: 666 });

  const out = continuationContext(db, { projectId: PROJECT });
  assert.deepEqual(out.memory.map((item) => item.id), ['i_disputed', 'i_active']);
  assert.deepEqual(out.memory.map((item) => item.state), ['disputed', 'active']);
  assert.equal(out.memory[1].body, '正文只在续接详情出现，不在标题层出现');

  // 标题层仍只给标题；时间序正文只在续接详情路径给出。
  const titles = renderHeadlines(headlines(db, {
    query: '项目续接验收规范', viewer: { member: 'gameX/art', projects: [PROJECT] },
  }));
  assert.match(titles, /项目续接验收规范/);
  assert.doesNotMatch(titles, /正文只在续接详情出现/);
});

test('续接任务摘要不带提交正文，intent show 仍可按 id 读取详情', (t) => {
  const db = fresh(t);
  addTask(db, 't-detail', {
    state: 'submitted', criteria: '只在详情出现的判据', result: '只在详情出现的提交正文',
    artifacts: '[{"ref":"delivery.md","kind":"file"}]',
  });

  const out = continuationContext(db, { projectId: PROJECT });
  assert.equal(out.tasks.length, 1);
  assert.deepEqual(Object.keys(out.tasks[0]), ['id', 'title', 'state', 'seat', 'project', 'lastActivityAt']);
  assert.doesNotMatch(JSON.stringify(out.tasks), /只在详情出现|delivery\.md/);

  const detail = getIntent(db, 't-detail', { callerIsLead: true });
  assert.equal(detail.criteria, '只在详情出现的判据');
  assert.equal(detail.result, '只在详情出现的提交正文');
  assert.equal(detail.artifacts[0].ref, 'delivery.md');
});

test('tasks 与 memory 分别遵守 limit，缺省各取最近 8 条', (t) => {
  const db = fresh(t);
  for (let i = 1; i <= 10; i += 1) {
    const suffix = String(i).padStart(2, '0');
    addTask(db, `t-${suffix}`, { createdAt: i, lastActivityAt: null });
    addMemory(db, `i_${suffix}`, { now: 100 + i });
  }

  const defaults = continuationContext(db, { projectId: PROJECT });
  assert.equal(defaults.tasks.length, 8);
  assert.equal(defaults.memory.length, 8);
  assert.deepEqual(defaults.tasks.map((task) => task.id), [
    't-10', 't-09', 't-08', 't-07', 't-06', 't-05', 't-04', 't-03',
  ]);
  assert.deepEqual(defaults.memory.map((item) => item.id), [
    'i_10', 'i_09', 'i_08', 'i_07', 'i_06', 'i_05', 'i_04', 'i_03',
  ]);

  const limited = continuationContext(db, { projectId: PROJECT, limit: 2 });
  assert.deepEqual(limited.tasks.map((task) => task.id), ['t-10', 't-09']);
  assert.deepEqual(limited.memory.map((item) => item.id), ['i_10', 'i_09']);

  const empty = continuationContext(db, { projectId: PROJECT, limit: 0 });
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.memory, []);
});

test('query_only 连接上可读取，且项目、任务、记忆三表内容完全不变', (t) => {
  const db = fresh(t);
  addProject(db);
  addTask(db, 't-readonly', { state: 'rejected', createdAt: 10, lastActivityAt: 20 });
  addMemory(db, 'i_readonly', { now: 30 });
  const snapshot = () => ({
    projects: db.prepare('SELECT * FROM b_projects ORDER BY project_id').all(),
    tasks: db.prepare('SELECT * FROM b_intents ORDER BY id').all(),
    memory: db.prepare('SELECT * FROM b_items ORDER BY id').all(),
  });
  const before = snapshot();
  db.exec('PRAGMA query_only = ON');

  const out = continuationContext(db, { projectId: PROJECT });
  assert.equal(out.ok, true);
  assert.equal(out.tasks[0].id, 't-readonly');
  assert.equal(out.memory[0].id, 'i_readonly');
  assert.deepEqual(snapshot(), before);
});

test('返回值可无损往返 JSON，null、Unicode、引号与换行均保持', (t) => {
  const db = fresh(t);
  const projectId = 'game"\\\n💾';
  addProject(db, {
    projectId, goal: '目标 "quoted" \\ \n第一行\u2028第二行💾', owner: '席位\towner',
  });
  db.prepare(`
    UPDATE b_projects
       SET handoff_summary = ?, next_action = ?, handoff_source_ref = ?, handoff_updated_at = ?
     WHERE project_id = ?
  `).run('交接 "quoted" \\ \n💾', '下一步\t\u2028继续', 'docs/"next".md', 1_700_000_000_000, projectId);
  addTask(db, 't-json', {
    projectId, seatId: null, title: '标题 "quoted" \\ \n💾',
    createdAt: 1_700_000_000_000, lastActivityAt: null,
  });
  addMemory(db, 'i_json', {
    scope: `project:${projectId}`, title: 'JSON 安全续接记忆',
    body: '正文\n"quoted" \\ 💾\u2028\u2029', evidence: '原文\t✓', sourceRef: null,
    now: 1_700_000_000_001,
  });

  const out = continuationContext(db, { projectId });
  assert.deepEqual(Object.keys(out), ['ok', 'projectId', 'project', 'tasks', 'memory', 'gaps']);
  assert.equal(out.project.handoffSummary, '交接 "quoted" \\ \n💾');
  assert.equal(out.project.nextAction, '下一步\t\u2028继续');
  assert.equal(out.project.sourceRef, 'docs/"next".md');
  assert.deepEqual(out.gaps, []);
  assert.equal(out.tasks[0].seat, null);
  assert.equal(out.memory[0].sourceRef, null);
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
});
