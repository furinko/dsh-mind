import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { openProject, listProjects, closeProject, getProject, PROJECT_STATES } from '../src/projects.js';

/**
 * 项目层：**契约全在"拒绝"那一半**。
 *
 * 开项目能成功没什么好测的；值得测的是"目标编不出来时不许开"、
 * "负责人不是本项目的席位时不许开"、"还有活没结案时不许关"。
 */

const fresh = () => openIndex(':memory:');

/** 造一个活跃席位（走真实写入函数，不手抄 SQL）。 */
const seat = (db, seatId, projectId, state = 'active') => {
  db.prepare(`
    INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
    VALUES(?, 'plugin-eng', ?, '[]', ?, 1, 1)
  `).run(seatId, projectId, state);
};

const task = (db, id, projectId, state, extra = {}) => {
  db.prepare(`
    INSERT INTO b_intents(id, title, criteria, state, project_id, created_at, result)
    VALUES(?, ?, '判据', ?, ?, 1, ?)
  `).run(id, `任务${id}`, state, projectId, extra.result ?? null);
};

test('openProject：正常开一个，默认 active，closed_at 为空', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  const r = openProject(db, { project_id: 'gameX', goal: '做出可玩的第一章', owner_seat_id: 'art-p1', now: 100 });
  assert.deepEqual(r, { ok: true, project_id: 'gameX', state: 'active', created: true });

  const row = getProject(db, 'gameX');
  assert.equal(row.goal, '做出可玩的第一章');
  assert.equal(row.owner, 'art-p1');
  assert.equal(row.state, 'active');
  assert.equal(row.closedAt, null, '刚开出来的项目没有关闭时刻');
  assert.equal(row.openTasks, 0);
  assert.equal(row.handoffSummary, null);
  assert.equal(row.nextAction, null);
  assert.equal(row.handoffSourceRef, null);
  assert.equal(row.handoffUpdatedAt, null);
  db.close();
});

test('openProject：goal 为空必须拒绝——写不出目标就不许开', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  assert.throws(
    () => openProject(db, { project_id: 'gameX', goal: '   ', owner_seat_id: 'art-p1' }),
    /缺 goal/,
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_projects').get().n, 0, '拒绝时要一行都不建');
  db.close();
});

test('openProject：负责人席位不存在 → 拒绝', () => {
  const db = fresh();
  assert.throws(
    () => openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'ghost' }),
    /不存在/,
  );
  db.close();
});

test('openProject：负责人席位属于别的项目 → 拒绝（负责人必须是本项目席位）', () => {
  const db = fresh();
  seat(db, 'art-other', 'gameY');
  assert.throws(
    () => openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-other' }),
    /属于项目 `gameY`/,
  );
  db.close();
});

test('openProject：负责人席位已归档 → 拒绝', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX', 'archived');
  assert.throws(
    () => openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-p1' }),
    /已归档/,
  );
  db.close();
});

test('openProject：完全同义的重复 → 幂等成功，不建第二行、不改 created_at', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-p1', now: 100 });
  const again = openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-p1', now: 999 });

  assert.equal(again.created, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_projects').get().n, 1);
  assert.equal(getProject(db, 'gameX').createdAt, 100, '第一次开出来的时刻才是真的');
  db.close();
});

test('openProject：同 id 但 goal 变了 → 拒绝，且不静默覆盖', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  openProject(db, { project_id: 'gameX', goal: '原目标', owner_seat_id: 'art-p1' });

  assert.throws(
    () => openProject(db, { project_id: 'gameX', goal: '新目标', owner_seat_id: 'art-p1' }),
    /goal 与请求不同|不能靠重开静默覆盖/,
  );
  assert.equal(getProject(db, 'gameX').goal, '原目标', '被拒的重开不许改动原值');
  db.close();
});

test('openProject：同 id 但负责人变了 → 拒绝', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  seat(db, 'art-p2', 'gameX');
  openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-p1' });

  assert.throws(
    () => openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-p2' }),
    /owner_seat_id 与请求不同/,
  );
  assert.equal(getProject(db, 'gameX').owner, 'art-p1');
  db.close();
});

test('listProjects：默认只列 active，openTasks 能看出"能不能关"', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  seat(db, 'art-p2', 'gameY');
  openProject(db, { project_id: 'gameX', goal: '目标X', owner_seat_id: 'art-p1', now: 1 });
  openProject(db, { project_id: 'gameY', goal: '目标Y', owner_seat_id: 'art-p2', now: 2 });
  task(db, 't-1', 'gameX', 'open');
  task(db, 't-2', 'gameX', 'done', { result: '做完了' });
  task(db, 't-3', 'gameX', 'cancelled');

  const active = listProjects(db);
  assert.deepEqual(active.map((p) => p.projectId), ['gameY', 'gameX'], '按 created_at 倒序');
  const gx = active.find((p) => p.projectId === 'gameX');
  assert.equal(gx.openTasks, 1, 'done 与 cancelled 都不算未结');

  const all = listProjects(db, { state: 'all' });
  assert.equal(all.length, 2);
  db.close();
});

test('listProjects：未知 state → 抛错（不静默当成 all）', () => {
  const db = fresh();
  assert.throws(() => listProjects(db, { state: 'archived' }), /未知项目状态/);
  db.close();
});

test('closeProject：active → done 正常关闭', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-p1' });

  const r = closeProject(db, { project_id: 'gameX', verdict: 'done', now: 500 });
  assert.equal(r.state, 'done');
  assert.equal(r.closed_at, 500);
  const row = getProject(db, 'gameX');
  assert.equal(row.state, 'done');
  assert.equal(row.closedAt, 500);
  assert.equal(row.nextAction, '无后续动作（项目已关闭）');

  // 终态不能再关一次
  assert.throws(() => closeProject(db, { project_id: 'gameX', verdict: 'cancelled' }), /终态/);
  db.close();
});

test('closeProject：还有未结任务 → 拒绝，并点名条数', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-p1' });
  task(db, 't-1', 'gameX', 'delegated');
  task(db, 't-2', 'gameX', 'submitted');

  assert.throws(() => closeProject(db, { project_id: 'gameX', verdict: 'done' }), /还有 2 条未结任务/);
  assert.equal(getProject(db, 'gameX').state, 'active', '被拒时状态不许变');

  // 把活结了，就能关
  db.prepare("UPDATE b_intents SET state = 'done' WHERE id IN ('t-1','t-2')").run();
  assert.equal(closeProject(db, { project_id: 'gameX', verdict: 'done' }).state, 'done');
  db.close();
});

test('closeProject：verdict 非法 → 抛错（只有 done / cancelled）', () => {
  const db = fresh();
  seat(db, 'art-p1', 'gameX');
  openProject(db, { project_id: 'gameX', goal: '目标', owner_seat_id: 'art-p1' });
  assert.throws(() => closeProject(db, { project_id: 'gameX', verdict: 'abandoned' }), /done \/ cancelled/);
  db.close();
});

test('closeProject：项目不存在 → 抛错', () => {
  const db = fresh();
  assert.throws(() => closeProject(db, { project_id: 'nope', verdict: 'done' }), /不存在/);
  db.close();
});

test('PROJECT_STATES 就是这三个值，没有 phase', () => {
  assert.deepEqual(PROJECT_STATES, ['active', 'done', 'cancelled']);
});

// ───────────── v10 → v11 迁移：用真实 openIndex 走一遍 ─────────────

const V10_INTENTS = `
CREATE TABLE b_intents (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, criteria TEXT NOT NULL, seat_id TEXT,
  state TEXT NOT NULL, result TEXT, artifacts TEXT NOT NULL DEFAULT '[]',
  child_session_id TEXT, last_error TEXT, submit_token TEXT, submit_auth TEXT,
  created_at INTEGER NOT NULL, closed_at INTEGER
);
CREATE INDEX b_intents_state ON b_intents(state);
`;

test('v10 带数据迁移到 v11：记忆/席位/任务都不丢，abandoned 拆成 rejected 与 cancelled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-v11-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* WAL 句柄 */ } });
  const path = join(dir, 'index.db');

  // ── 造一个 v10 库 ──
  {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(V10_INTENTS);
    db.exec(`
      CREATE TABLE b_items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
        body TEXT NOT NULL, search_text TEXT NOT NULL, owner TEXT NOT NULL,
        scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL,
        trust TEXT NOT NULL, evidence TEXT NOT NULL, source_ref TEXT, state TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0, supports TEXT NOT NULL DEFAULT '[]',
        derived_from TEXT NOT NULL DEFAULT '[]', outcome TEXT, if_wrong TEXT,
        precondition TEXT, exception TEXT, steps TEXT, tool_version TEXT, tool_verify_at INTEGER,
        hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE b_seats (seat_id TEXT PRIMARY KEY, post_id TEXT NOT NULL, project_id TEXT NOT NULL,
        roles TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT 'active',
        session_id TEXT, bound_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

      INSERT INTO b_items(id, kind, title, body, search_text, owner, scope_kind, scope_id,
        source_type, trust, evidence, state, created_at, updated_at)
      VALUES ('i_keep','fact','必须活下来的记忆','x','x','lead','org','','observed','B','核对过','active',1,1);

      INSERT INTO b_seats(seat_id, post_id, project_id, state, created_at, updated_at)
      VALUES ('art-p1','plugin-eng','gameX','active',1,1);

      -- ① 交过卷但被放弃 → 应当变 rejected
      INSERT INTO b_intents(id,title,criteria,state,result,artifacts,submit_auth,created_at,closed_at)
      VALUES ('t-1','交过卷的','判据','abandoned','产物引用 x','[{"ref":"a.md"}]','token',100,200);
      -- ② 从没交过卷就放弃 → 应当变 cancelled
      INSERT INTO b_intents(id,title,criteria,state,result,created_at,closed_at)
      VALUES ('t-2','没交卷的','判据','abandoned',NULL,300,400);
      -- ③ 已完成 → done 保留，attempt 里 verdict=done
      INSERT INTO b_intents(id,title,criteria,state,result,artifacts,submit_auth,created_at,closed_at)
      VALUES ('t-3','做完的','判据','done','交付正文','[]','token',500,600);
      -- ④ 在办 → 状态不变
      INSERT INTO b_intents(id,title,criteria,state,created_at)
      VALUES ('t-4','在办的','判据','delegated',700);
    `);
    db.exec('PRAGMA user_version = 10');
    db.close();
  }

  // ── 真实入口打开，触发迁移 ──
  const db = openIndex(path);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);

  // 既有数据一格不动
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1, '记忆不许丢');
  assert.equal(db.prepare("SELECT title FROM b_items WHERE id='i_keep'").get().title, '必须活下来的记忆');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n, 1, '席位不许丢');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 4, '任务一条都不许少');

  const byId = (id) => db.prepare('SELECT * FROM b_intents WHERE id = ?').get(id);

  // ① abandoned 有 result → rejected，closed_at 清 NULL
  const t1 = byId('t-1');
  assert.equal(t1.state, 'rejected');
  assert.equal(t1.closed_at, null, '拒收之后它重新"未结"，closed_at 必须清掉');
  assert.equal(t1.result, '产物引用 x', 'result 原样保留');

  // ② abandoned 无 result → cancelled，closed_at 保留
  const t2 = byId('t-2');
  assert.equal(t2.state, 'cancelled');
  assert.equal(t2.closed_at, 400, '取消是真终结，时刻保留');

  // ③ done 不动
  assert.equal(byId('t-3').state, 'done');
  // ④ delegated 不动
  assert.equal(byId('t-4').state, 'delegated');

  // last_activity_at = COALESCE(closed_at, created_at)
  // ⚠ t-1 这条是**关键断言**：它的 closed_at(200) 在第 4 步被清成 NULL，
  //    但 last_activity_at 必须在清之前就回填成 200。回落到 100(created_at) 就是丢了真实活动时刻。
  assert.equal(byId('t-1').last_activity_at, 200, '拒收的真实时刻必须留在 last_activity_at，不许退化成 created_at');
  assert.equal(byId('t-2').last_activity_at, 400);
  assert.equal(byId('t-3').last_activity_at, 600);
  assert.equal(byId('t-4').last_activity_at, 700, '没有 closed_at 就用 created_at');

  // delegated_at 不许编
  for (const id of ['t-1', 't-2', 't-3', 't-4']) {
    assert.equal(byId(id).delegated_at, null, `${id} 的 delegated_at 必须留 NULL，不许编时刻`);
  }
  // project_id 存量一律 NULL（不猜它是哪个项目的）
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents WHERE project_id IS NOT NULL').get().n, 0);

  // ── attempt 种子 ──
  const attempts = db.prepare('SELECT * FROM b_attempts ORDER BY intent_id').all();
  assert.deepEqual(attempts.map((a) => a.intent_id), ['t-1', 't-3'], '只有交过卷的两条该有 attempt');
  const a1 = attempts.find((a) => a.intent_id === 't-1');
  assert.equal(a1.attempt, 1);
  assert.equal(a1.result, '产物引用 x');
  assert.equal(a1.artifacts, '[{"ref":"a.md"}]', 'artifacts 要原样带过来');
  assert.equal(a1.submit_auth, 'token');
  assert.equal(a1.verdict, 'rejected');
  assert.equal(a1.submitted_at, null, '提交时刻不许编');
  // ⚠ 这条是 Lead 点的关键断言：拒收时刻 = 旧 closed_at(200)，必须在清空之前搬进 decided_at。
  //    写成 NULL 就等于"因为任务不再是终态，顺手把真实发生过的历史也删了"。
  assert.equal(a1.decided_at, 200, '拒收的决定时刻是真实的 closed_at，必须搬到 attempt.decided_at');

  const a3 = attempts.find((a) => a.intent_id === 't-3');
  assert.equal(a3.result, '交付正文');
  assert.equal(a3.verdict, 'done');
  assert.equal(a3.decided_at, 600, 'done 的决定时刻是真实的 closed_at');

  db.close();
});
