import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import {
  openProject, recordHandoff, getProject, listProjects, closeProject, reopenProject, listProjectEvents,
} from '../src/projects.js';
import { continuationContext } from '../src/continuation.js';

const PROJECT = 'gameX';

function fresh(t) {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  return db;
}

function addSeat(db, seatId, projectId = PROJECT, sessionId = null, state = 'active') {
  db.prepare(`
    INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, session_id, bound_at, created_at, updated_at)
    VALUES(?, 'plugin-eng', ?, '[]', ?, ?, ?, 1, 1)
  `).run(seatId, projectId, state, sessionId, sessionId ? 1 : null);
}

function seedProject(db, over = {}) {
  const projectId = over.projectId ?? PROJECT;
  const owner = over.owner ?? 'owner';
  addSeat(db, owner, projectId, over.sessionId ?? null);
  openProject(db, {
    project_id: projectId, goal: over.goal ?? '完成垂直切片', owner_seat_id: owner, now: 1,
  });
  return projectId;
}

test('recordHandoff 写四列并追加事件；get/list 输出完整字段，未记录时为 null', (t) => {
  const db = fresh(t);
  seedProject(db);
  assert.ok(SCHEMA_VERSION >= 14, '该用例需要 v14 起的项目交接四列');
  assert.deepEqual(
    ['handoffSummary', 'nextAction', 'handoffSourceRef', 'handoffUpdatedAt']
      .map((key) => getProject(db, PROJECT)[key]),
    [null, null, null, null],
  );

  const result = recordHandoff(db, {
    projectId: ` ${PROJECT} `, summary: '  第一章已完成\n💾  ', nextAction: '  处理 "第二轮" 反馈  ',
    sourceRef: '  docs/handoff.md  ', now: 1234,
  });
  assert.deepEqual(result, {
    ok: true, projectId: PROJECT, handoffSummary: '第一章已完成\n💾', nextAction: '处理 "第二轮" 反馈',
    sourceRef: 'docs/handoff.md', updatedAt: 1234,
  });

  const expected = {
    handoffSummary: '第一章已完成\n💾', nextAction: '处理 "第二轮" 反馈',
    handoffSourceRef: 'docs/handoff.md', handoffUpdatedAt: 1234,
  };
  assert.deepEqual(
    Object.fromEntries(Object.keys(expected).map((key) => [key, getProject(db, PROJECT)[key]])),
    expected,
  );
  assert.deepEqual(
    Object.fromEntries(Object.keys(expected).map((key) => [key, listProjects(db)[0][key]])),
    expected,
  );
  const events = listProjectEvents(db, PROJECT);
  assert.deepEqual(events.map((event) => event.action), ['opened', 'handoff']);
  assert.equal(events[1].note, '第一章已完成\n💾');
  assert.equal(events[1].actorSessionId, null);
  assert.equal(events[1].createdAt, 1234);
  assert.deepEqual(JSON.parse(JSON.stringify(getProject(db, PROJECT))), getProject(db, PROJECT));
});

test('生产权限：根 Lead 与当前 active owner 绑定可写，其他/未绑定/归档身份均拒绝', (t) => {
  const db = fresh(t);
  seedProject(db, { sessionId: 'owner-session' });
  addSeat(db, 'other', PROJECT, 'other-session');
  const input = { projectId: PROJECT, summary: '项目交接', nextAction: '下一步', now: 10 };
  const before = listProjectEvents(db, PROJECT);

  for (const caller of [
    { callerIsLead: false },
    { callerIsLead: false, actorSessionId: null },
    { callerIsLead: false, actorSessionId: 'missing-session' },
    { callerIsLead: false, actorSessionId: 'other-session' },
  ]) {
    assert.throws(() => recordHandoff(db, { ...input, ...caller }), /授权失败/);
  }
  assert.deepEqual(listProjectEvents(db, PROJECT), before, '越权与缺身份都不能留下事件');
  assert.equal(getProject(db, PROJECT).handoffSummary, null);

  assert.equal(recordHandoff(db, { ...input, callerIsLead: false, actorSessionId: 'owner-session' }).ok, true);
  assert.equal(recordHandoff(db, {
    ...input, summary: 'Lead 交接', callerIsLead: true, actorSessionId: 'root', now: 20,
  }).ok, true);
  assert.equal(getProject(db, PROJECT).handoffSummary, 'Lead 交接');

  db.prepare("UPDATE b_seats SET state = 'archived' WHERE seat_id = 'owner'").run();
  assert.throws(
    () => recordHandoff(db, { ...input, callerIsLead: false, actorSessionId: 'owner-session' }),
    /授权失败/,
    '归档 owner 的旧绑定不能继续写',
  );
  assert.equal(recordHandoff(db, { ...input, callerIsLead: true }).ok, true, 'Lead 不依赖 owner 绑定');
});

test('recordHandoff 校验项目存在且 active，summary/nextAction 必填且 trim 非空', (t) => {
  const db = fresh(t);
  seedProject(db);
  const valid = { projectId: PROJECT, summary: '摘要', nextAction: '下一步' };
  for (const patch of [
    { projectId: ' ' }, { summary: undefined }, { summary: ' \n\t ' },
    { nextAction: undefined }, { nextAction: '  ' },
  ]) {
    assert.throws(() => recordHandoff(db, { ...valid, ...patch }), /需要 projectId|必填/);
  }
  assert.throws(() => recordHandoff(db, { ...valid, projectId: 'ghost' }), /不存在/);
  assert.equal(listProjectEvents(db, PROJECT).length, 1, '所有拒绝都不得追加事件');

  closeProject(db, { project_id: PROJECT, verdict: 'done', now: 20 });
  const before = getProject(db, PROJECT);
  assert.throws(() => recordHandoff(db, valid), /只有 active/);
  assert.deepEqual(getProject(db, PROJECT), before, '终态项目的关闭交接不被覆盖');
  assert.deepEqual(listProjectEvents(db, PROJECT).map((event) => event.action), ['opened', 'closed']);
});

test('handoff 事件写入失败时，四列更新与事件整体回滚', (t) => {
  const db = fresh(t);
  seedProject(db);
  recordHandoff(db, {
    projectId: PROJECT, summary: '旧交接', nextAction: '旧下一步', sourceRef: 'old.md', now: 10,
  });
  const beforeProject = db.prepare('SELECT * FROM b_projects WHERE project_id = ?').get(PROJECT);
  const beforeEvents = listProjectEvents(db, PROJECT);
  db.exec(`
    CREATE TRIGGER reject_handoff BEFORE INSERT ON b_project_events
    WHEN NEW.action = 'handoff'
    BEGIN SELECT RAISE(ABORT, 'forced handoff event failure'); END;
  `);

  assert.throws(() => recordHandoff(db, {
    projectId: PROJECT, summary: '新交接', nextAction: '新下一步', sourceRef: 'new.md',
    callerIsLead: true, actorSessionId: 'root', now: 20,
  }), /forced handoff event failure/);
  assert.deepEqual(db.prepare('SELECT * FROM b_projects WHERE project_id = ?').get(PROJECT), beforeProject);
  assert.deepEqual(listProjectEvents(db, PROJECT), beforeEvents);
});

test('关闭写入终态下一步并保留已有交接；重开只清当前 nextAction，不改历史', (t) => {
  const db = fresh(t);
  seedProject(db);
  recordHandoff(db, {
    projectId: PROJECT, summary: '第一轮已验收', nextAction: '等待反馈', sourceRef: 'round-1.md', now: 10,
  });
  closeProject(db, { project_id: PROJECT, verdict: 'done', note: '关闭说明', now: 20 });
  const closed = getProject(db, PROJECT);
  assert.equal(closed.handoffSummary, '第一轮已验收', '已有交接优先于关闭 note');
  assert.equal(closed.nextAction, '无后续动作（项目已关闭）');
  assert.equal(closed.handoffSourceRef, 'round-1.md');
  assert.equal(closed.handoffUpdatedAt, 10);

  const beforeReopen = listProjectEvents(db, PROJECT);
  reopenProject(db, { project_id: PROJECT, reason: '第二轮需求', now: 30 });
  const reopened = getProject(db, PROJECT);
  assert.equal(reopened.nextAction, null, '重开后必须重新记录下一步');
  assert.equal(reopened.handoffSummary, '第一轮已验收');
  assert.equal(reopened.handoffSourceRef, 'round-1.md');
  assert.equal(reopened.handoffUpdatedAt, 10);
  const afterReopen = listProjectEvents(db, PROJECT);
  assert.deepEqual(afterReopen.slice(0, beforeReopen.length), beforeReopen);
  assert.deepEqual(afterReopen.map((event) => event.action), ['opened', 'handoff', 'closed', 'reopened']);
  assert.deepEqual(continuationContext(db, { projectId: PROJECT }).gaps, ['no_next_action']);

  recordHandoff(db, { projectId: PROJECT, summary: '第二轮已启动', nextAction: '修复回归', now: 40 });
  assert.deepEqual(continuationContext(db, { projectId: PROJECT }).gaps, []);
});

test('没有交接的项目关闭时可沿用 note 作为摘要，nextAction 仍是明确终态', (t) => {
  const db = fresh(t);
  seedProject(db);
  closeProject(db, { project_id: PROJECT, verdict: 'cancelled', note: '  需求取消，资料已归档  ', now: 20 });
  const project = getProject(db, PROJECT);
  assert.equal(project.handoffSummary, '需求取消，资料已归档');
  assert.equal(project.nextAction, '无后续动作（项目已关闭）');
  assert.deepEqual(continuationContext(db, { projectId: PROJECT }).gaps, []);
});

test('v13→当前 schema 保留旧项目/席位/任务/事件，重入不重复加列也不改交接数据', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-handoff-v14-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* WAL */ } });
  const path = join(dir, 'index.db');

  {
    const db = openIndex(path);
    addSeat(db, 'owner');
    addSeat(db, 'done-owner', 'doneGame');
    openProject(db, { project_id: PROJECT, goal: '旧目标', owner_seat_id: 'owner', now: 100 });
    openProject(db, { project_id: 'doneGame', goal: '旧终态', owner_seat_id: 'done-owner', now: 200 });
    closeProject(db, { project_id: 'doneGame', verdict: 'done', note: '旧关闭', now: 300 });
    db.prepare(`
      INSERT INTO b_intents(id, title, criteria, state, project_id, created_at)
      VALUES('t-old', '旧任务', '旧判据', 'open', ?, 110)
    `).run(PROJECT);
    // 由当前完整库移除 v14 四列，得到真实 v13 的表形状；数据与事件全部保留作迁移基线。
    for (const column of ['handoff_summary', 'next_action', 'handoff_source_ref', 'handoff_updated_at']) {
      db.exec(`ALTER TABLE b_projects DROP COLUMN ${column}`);
    }
    db.exec('PRAGMA user_version = 13');
    db.close();
  }

  const oldProjects = [
    { project_id: 'doneGame', goal: '旧终态', owner_seat_id: 'done-owner', state: 'done', created_at: 200, closed_at: 300 },
    { project_id: PROJECT, goal: '旧目标', owner_seat_id: 'owner', state: 'active', created_at: 100, closed_at: null },
  ];
  {
    const db = openIndex(path);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.deepEqual(db.prepare(`
      SELECT project_id, goal, owner_seat_id, state, created_at, closed_at
        FROM b_projects ORDER BY project_id
    `).all().map((row) => ({ ...row })), oldProjects);
    assert.ok(db.prepare('SELECT * FROM b_projects').all().every((row) => (
      row.handoff_summary === null && row.next_action === null
      && row.handoff_source_ref === null && row.handoff_updated_at === null
    )));
    assert.deepEqual(listProjectEvents(db, PROJECT).map((event) => event.action), ['opened']);
    assert.deepEqual(listProjectEvents(db, 'doneGame').map((event) => [event.action, event.note]), [
      ['opened', null], ['closed', '旧关闭'],
    ]);
    assert.equal(db.prepare("SELECT title FROM b_intents WHERE id = 't-old'").get().title, '旧任务');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n, 2);

    recordHandoff(db, { projectId: PROJECT, summary: '升级后交接', nextAction: '继续旧任务', now: 400 });
    db.close();
  }

  // 强制重跑 v13→v14：四列已经存在，所有行（含新交接与 handoff 事件）必须原样保留。
  {
    const back = new DatabaseSync(path);
    back.exec('PRAGMA user_version = 13');
    back.close();
  }
  const before = (() => {
    const db = new DatabaseSync(path);
    const value = {
      projects: db.prepare('SELECT * FROM b_projects ORDER BY project_id').all(),
      events: db.prepare('SELECT * FROM b_project_events ORDER BY id').all(),
      tasks: db.prepare('SELECT * FROM b_intents ORDER BY id').all(),
      seats: db.prepare('SELECT * FROM b_seats ORDER BY seat_id').all(),
    };
    db.close();
    return value;
  })();
  const db = openIndex(path);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.deepEqual(db.prepare('SELECT * FROM b_projects ORDER BY project_id').all(), before.projects);
    assert.deepEqual(db.prepare('SELECT * FROM b_project_events ORDER BY id').all(), before.events);
    assert.deepEqual(db.prepare('SELECT * FROM b_intents ORDER BY id').all(), before.tasks);
    assert.deepEqual(db.prepare('SELECT * FROM b_seats ORDER BY seat_id').all(), before.seats);
    assert.deepEqual(listProjectEvents(db, PROJECT).map((event) => event.action), ['opened', 'handoff']);
  } finally { db.close(); }
});
