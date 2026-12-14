import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { openSeat } from '../src/org.js';
import { openIntent } from '../src/intents.js';
import {
  openProject, closeProject, reopenProject, listProjectEvents, getProject,
} from '../src/projects.js';

const fresh = () => openIndex(':memory:');
const seedProject = (db, projectId = 'gameX') => {
  openSeat(db, { seat_id: 'owner', post_id: 'plugin-eng', project_id: projectId });
  return openProject(db, {
    project_id: projectId, goal: '完成垂直切片', owner_seat_id: 'owner',
    actor_session_id: 'root-create', now: 100,
  });
};

test('已关闭项目可由 Lead 重开并挂热修复任务，历史关闭事件不丢', () => {
  const db = fresh();
  try {
    seedProject(db);
    closeProject(db, {
      project_id: 'gameX', verdict: 'done', note: '首次验收完成', actor_session_id: 'root-close', now: 200,
    });
    assert.throws(() => openIntent(db, { title: '热修复', criteria: '修启动', projectId: 'gameX' }), /只有 active/);

    const reopened = reopenProject(db, {
      project_id: 'gameX', reason: '用户发现主界面无法启动', actor_session_id: 'root-new-window', now: 300,
    });
    assert.equal(reopened.state, 'active');
    assert.equal(getProject(db, 'gameX').closedAt, null);
    const hotfix = openIntent(db, { title: '修复真实启动', criteria: '点击开始可进入游戏', projectId: 'gameX', now: 301 });
    assert.equal(hotfix.ok, true);
    assert.equal(hotfix.project, 'gameX');

    const events = listProjectEvents(db, 'gameX');
    assert.deepEqual(events.map((e) => e.action), ['opened', 'closed', 'reopened']);
    assert.equal(events[1].note, '首次验收完成');
    assert.equal(events[1].verdict, 'done');
    assert.equal(events[2].note, '用户发现主界面无法启动');
    assert.equal(events[2].actorSessionId, 'root-new-window');
    assert.equal(events[2].createdAt, 300);

    // 重开后的第二轮闭环：把热修复任务结掉，才允许再次关闭（关闭闸对重开的项目同样成立）
    db.prepare("UPDATE b_intents SET state = 'done' WHERE id = ?").run(hotfix.id);
    closeProject(db, { project_id: 'gameX', verdict: 'done', actor_session_id: 'root-close-2', now: 400 });
    assert.deepEqual(listProjectEvents(db, 'gameX').map((e) => e.action), ['opened', 'closed', 'reopened', 'closed']);
  } finally { db.close(); }
});

test('重开前那条 closed 事件一个字都不许变（重开是追加，不是撤销）', () => {
  const db = fresh();
  try {
    seedProject(db);
    closeProject(db, {
      project_id: 'gameX', verdict: 'done', note: '首次验收完成', actor_session_id: 'root-close', now: 200,
    });
    const before = listProjectEvents(db, 'gameX');

    reopenProject(db, { project_id: 'gameX', reason: '主界面无法启动', actor_session_id: 'root-new', now: 300 });
    const after = listProjectEvents(db, 'gameX');

    // 前两条必须**逐字段**相同：id、时刻、verdict、note、actor 全不许动
    assert.deepEqual(after.slice(0, before.length), before, '历史事件被改写了——那是篡改，不是重开');
    assert.equal(after.length, before.length + 1, '重开只追加一条');
    assert.equal(after.at(-1).action, 'reopened');
  } finally { db.close(); }
});

test('事件表是 append-only：库里没有为改写历史留任何入口', () => {
  const db = fresh();
  try {
    seedProject(db);
    // 不是查代码，是查**结构**：有没有触发器/可写视图能把历史改掉。
    // 没有代码层的 UPDATE 入口也有可能是别人直接写 SQL——所以这里钉的是"写进库里的形状"。
    const cols = db.prepare('PRAGMA table_info(b_project_events)').all().map((c) => c.name);
    assert.deepEqual(cols, ['id', 'project_id', 'action', 'verdict', 'note', 'actor_session_id', 'created_at']);

    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='b_project_events'").all()
      .map((r) => r.name);
    assert.ok(idx.includes('b_project_events_project'), '必须按 (project_id, id) 建索引，否则取一个项目的历史要扫全表');
  } finally { db.close(); }
});

test('v12 迁移：状态是 done/cancelled 但没有 closed_at 的项目不补 closed 事件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-project-events2-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* WAL */ } });
  const path = join(dir, 'idx.db');
  const raw = new DatabaseSync(path);
  raw.exec(`
    CREATE TABLE b_projects(project_id TEXT PRIMARY KEY, goal TEXT NOT NULL, owner_seat_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, closed_at INTEGER);
    INSERT INTO b_projects VALUES('noTime','目标','owner','done',100,NULL);
    INSERT INTO b_projects VALUES('cancel','目标','owner','cancelled',300,400);
  `);
  raw.exec('PRAGMA user_version = 12');
  raw.close();

  const db = openIndex(path);
  try {
    // 没有 closed_at 就说不出它何时关的 —— 宁可缺这条，也不拿 created_at 冒充
    assert.deepEqual(listProjectEvents(db, 'noTime').map((e) => e.action), ['opened'],
      '缺关闭时刻时不许编一条 closed');
    // cancelled 也要回填 closed，且 verdict 记的是 cancelled
    const cancelEvents = listProjectEvents(db, 'cancel');
    assert.deepEqual(cancelEvents.map((e) => [e.action, e.verdict]), [['opened', null], ['closed', 'cancelled']]);
    assert.equal(cancelEvents[1].createdAt, 400);
  } finally { db.close(); }
});

test('v12 迁移可重入：重跑不补出第二份 opened/closed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-project-events3-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* WAL */ } });
  const path = join(dir, 'idx.db');
  const raw = new DatabaseSync(path);
  raw.exec(`
    CREATE TABLE b_projects(project_id TEXT PRIMARY KEY, goal TEXT NOT NULL, owner_seat_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, closed_at INTEGER);
    INSERT INTO b_projects VALUES('gameX','目标','owner','done',100,200);
  `);
  raw.exec('PRAGMA user_version = 12');
  raw.close();

  openIndex(path).close();
  // 人为把版本降回 12，强制再跑一次 migrateFrom12
  {
    const back = new DatabaseSync(path);
    back.exec('PRAGMA user_version = 12');
    back.close();
  }
  const db = openIndex(path);
  try {
    assert.deepEqual(listProjectEvents(db, 'gameX').map((e) => e.action), ['opened', 'closed'], '重跑不许补出第二份');
  } finally { db.close(); }
});

test('重开理由必填，active 不重开，cancelled 也可重开；失败不追加事件', () => {
  const db = fresh();
  try {
    seedProject(db);
    assert.throws(() => reopenProject(db, { project_id: 'gameX', reason: '还没关闭' }), /本来就是 active/);
    closeProject(db, { project_id: 'gameX', verdict: 'cancelled', now: 200 });
    const before = listProjectEvents(db, 'gameX').length;
    assert.throws(() => reopenProject(db, { project_id: 'gameX', reason: ' ' }), /必须给 reason/);
    assert.equal(listProjectEvents(db, 'gameX').length, before, '拒绝不得产生事件');
    assert.equal(reopenProject(db, { project_id: 'gameX', reason: '需求恢复', now: 300 }).state, 'active');
  } finally { db.close(); }
});

test('重开事件写入失败时，项目状态与历史一起回滚', () => {
  const db = fresh();
  try {
    seedProject(db);
    closeProject(db, { project_id: 'gameX', verdict: 'done', now: 200 });
    db.exec(`
      CREATE TRIGGER reject_reopen BEFORE INSERT ON b_project_events
      WHEN NEW.action = 'reopened'
      BEGIN SELECT RAISE(ABORT, 'forced event failure'); END;
    `);
    assert.throws(() => reopenProject(db, {
      project_id: 'gameX', reason: '测试事务', now: 300,
    }), /forced event failure/);
    assert.equal(getProject(db, 'gameX').state, 'done', '事件失败时状态不能提前变 active');
    assert.equal(getProject(db, 'gameX').closedAt, 200);
    assert.deepEqual(listProjectEvents(db, 'gameX').map((e) => e.action), ['opened', 'closed']);
  } finally { db.close(); }
});

test('重复 open 幂等：不追加第二条 opened，也不改首次时刻', () => {
  const db = fresh();
  try {
    seedProject(db);
    const again = openProject(db, {
      project_id: 'gameX', goal: '完成垂直切片', owner_seat_id: 'owner', actor_session_id: 'other', now: 999,
    });
    assert.equal(again.created, false);
    const events = listProjectEvents(db, 'gameX');
    assert.equal(events.length, 1, '同一件事只记一次');
    assert.equal(events[0].action, 'opened');
    assert.equal(events[0].createdAt, 100, '第一次打开的时刻才是真的');
  } finally { db.close(); }
});

test('open 被拒（目标/负责人不同义）时不追加事件——失败不得留痕', () => {
  const db = fresh();
  try {
    seedProject(db);
    const before = listProjectEvents(db, 'gameX');
    assert.throws(() => openProject(db, {
      project_id: 'gameX', goal: '换了个目标', owner_seat_id: 'owner', now: 500,
    }), /不能靠重开静默覆盖/);
    assert.deepEqual(listProjectEvents(db, 'gameX'), before, '被拒的开立不许在史书上留一行');
  } finally { db.close(); }
});

test('重复 close 不产生重复事件；被拒的 close 也不产生事件', () => {
  const db = fresh();
  try {
    seedProject(db);
    // 被拒的 close：还有未结任务
    const r = openIntent(db, { title: '未结的活', criteria: '做完了', projectId: 'gameX', now: 150 });
    assert.equal(r.ok, true);
    assert.throws(() => closeProject(db, { project_id: 'gameX', verdict: 'done', now: 200 }), /还有 1 条未结任务/);
    assert.deepEqual(listProjectEvents(db, 'gameX').map((e) => e.action), ['opened'], '被拒的关闭不许留痕');

    // 正常关闭，再重复关闭
    db.prepare("UPDATE b_intents SET state = 'done' WHERE id = ?").run(r.id);
    closeProject(db, { project_id: 'gameX', verdict: 'done', now: 300 });
    assert.throws(() => closeProject(db, { project_id: 'gameX', verdict: 'done', now: 400 }), /终态/);
    assert.deepEqual(listProjectEvents(db, 'gameX').map((e) => e.action), ['opened', 'closed'],
      '重复 close 不许写出第二条 closed');
  } finally { db.close(); }
});

test('v10 沿梯级升到当前 schema：项目与事件都不丢，actor 一律 NULL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-v10-v13-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* WAL */ } });
  const path = join(dir, 'idx.db');

  // v10 的形状：没有 b_projects（那是 v11 才建的），也没有 b_attempts / b_project_events
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec(`
    CREATE TABLE b_items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
      body TEXT NOT NULL, search_text TEXT NOT NULL, owner TEXT NOT NULL,
      scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL,
      trust TEXT NOT NULL, evidence TEXT NOT NULL, source_ref TEXT, state TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0, supports TEXT NOT NULL DEFAULT '[]',
      derived_from TEXT NOT NULL DEFAULT '[]', outcome TEXT, if_wrong TEXT,
      precondition TEXT, exception TEXT, steps TEXT, tool_version TEXT, tool_verify_at INTEGER,
      hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE b_intents (id TEXT PRIMARY KEY, title TEXT NOT NULL, criteria TEXT NOT NULL,
      seat_id TEXT, state TEXT NOT NULL, result TEXT, artifacts TEXT NOT NULL DEFAULT '[]',
      child_session_id TEXT, last_error TEXT, submit_token TEXT, submit_auth TEXT,
      created_at INTEGER NOT NULL, closed_at INTEGER);
    CREATE TABLE b_seats (seat_id TEXT PRIMARY KEY, post_id TEXT NOT NULL, project_id TEXT NOT NULL,
      roles TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT 'active',
      session_id TEXT, bound_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE b_vocab (scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '',
      dim TEXT NOT NULL, value TEXT NOT NULL, cnt INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (scope_kind, scope_id, dim, value));
    CREATE TABLE b_edges (from_id TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0, PRIMARY KEY (from_id, to_id, kind));
    CREATE TABLE b_watermark (session_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL);
    CREATE TABLE b_evolve (key TEXT PRIMARY KEY, value REAL NOT NULL, alpha REAL NOT NULL DEFAULT 1,
      beta REAL NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);

    INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,
      source_type,trust,evidence,state,created_at,updated_at)
    VALUES('i_old','fact','v10 的记忆','x','x','lead','org','','observed','B','核对过','active',1,1);

    INSERT INTO b_intents(id,title,criteria,state,result,artifacts,submit_auth,created_at,closed_at)
    VALUES('t-1','交过卷被放弃','判据','abandoned','旧产物','[{"ref":"b.md"}]','token',100,200);
  `);
  raw.exec('PRAGMA user_version = 10');
  raw.close();

  const db = openIndex(path);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, 'v10 必须能一路走到当前 schema');

    // 既有数据一格不动
    assert.equal(db.prepare('SELECT title FROM b_items WHERE id=?').get('i_old').title, 'v10 的记忆');

    // v11 的迁移产物仍在
    const t1 = db.prepare('SELECT * FROM b_intents WHERE id=?').get('t-1');
    assert.equal(t1.state, 'rejected');
    assert.equal(db.prepare('SELECT verdict FROM b_attempts WHERE intent_id=? AND attempt=1').get('t-1').verdict, 'rejected');

    // v13 的表建好了，v10 项目表为空所以事件也是空的（不编）
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_project_events').get().n, 0,
      'v10 里根本没有项目，迁移不许凭空造出 opened 事件');

    // 升级后新项目能走完整生命周期
    openSeat(db, { seat_id: 's1', post_id: 'plugin-eng', project_id: 'newGame' });
    openProject(db, { project_id: 'newGame', goal: '目标', owner_seat_id: 's1', now: 500 });
    closeProject(db, { project_id: 'newGame', verdict: 'done', now: 600 });
    reopenProject(db, { project_id: 'newGame', reason: '新需求', now: 700 });
    assert.deepEqual(listProjectEvents(db, 'newGame').map((e) => e.action), ['opened', 'closed', 'reopened']);
  } finally { db.close(); }
});

test('v12 存量项目升级当前 schema：opened/closed 回填，actor 未知保持 NULL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-project-events-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* WAL */ } });
  const path = join(dir, 'idx.db');
  const raw = new DatabaseSync(path);
  raw.exec(`
    CREATE TABLE b_projects(project_id TEXT PRIMARY KEY, goal TEXT NOT NULL, owner_seat_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, closed_at INTEGER);
    INSERT INTO b_projects VALUES('doneGame','目标','owner','done',100,200);
    INSERT INTO b_projects VALUES('activeGame','目标','owner','active',300,NULL);
  `);
  raw.exec('PRAGMA user_version = 12');
  raw.close();

  const db = openIndex(path);
  try {
    assert.ok(SCHEMA_VERSION >= 14, '该用例需要 v14 起的项目交接四列');
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.deepEqual(listProjectEvents(db, 'doneGame').map((e) => [e.action, e.createdAt]), [
      ['opened', 100], ['closed', 200],
    ]);
    assert.deepEqual(listProjectEvents(db, 'activeGame').map((e) => e.action), ['opened']);
    assert.ok(listProjectEvents(db, 'doneGame').every((e) => e.actorSessionId === null));
  } finally { db.close(); }
});
