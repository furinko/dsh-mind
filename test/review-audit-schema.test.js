import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openIndex, SCHEMA_VERSION } from '../src/db.js';

/**
 * v12：`b_attempts` 的**验收主体**三列。
 *
 * 这一级加的不是功能，是**审计**。所以它最重要的判据不是"列加上了"，
 * 而是两件负面的事：
 *
 * 1. **旧行的 verdict / note / 时间一个都不许被改**（只加列，不篡改历史）
 * 2. **旧行的 decided_by_* 必须是 NULL，不许被猜成 'lead'**
 *    —— 在审计记录上编数据，比没有这条记录更糟
 *
 * 另外还要保证梯级能走通：v10 的老库要能一路走到 v12，且 P1a 的迁移产物不丢。
 */

const withTempDb = async (t, fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-v12-'));
  const path = join(dir, 'index.db');
  t.after(() => {
    // Windows 下 WAL 句柄未释放会让 rmSync 报 EPERM；临时目录残留不影响任何断言
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* 见上 */ }
  });
  return fn(path, dir);
};

const attemptCols = (db) => db.prepare('PRAGMA table_info(b_attempts)').all();

// ───────────────────────── 新库 ─────────────────────────

test('新库：b_attempts 有验收主体三列，全部可空', () => {
  const db = openIndex(':memory:');
  assert.ok(SCHEMA_VERSION >= 12, `v12 起才有验收主体三列（当前 ${SCHEMA_VERSION}）`);

  const byName = Object.fromEntries(attemptCols(db).map((c) => [c.name, c]));
  for (const name of ['decided_by_role', 'decided_by_seat_id', 'decided_by_session_id']) {
    assert.ok(byName[name], `新库 DDL 必须包含 ${name}`);
    assert.equal(byName[name].type, 'TEXT', `${name} 应为 TEXT`);
    assert.equal(byName[name].notnull, 0, `${name} 必须可空——历史未知就该是 NULL`);
  }
  // 反证：原有的列一个都没丢
  for (const name of ['intent_id', 'attempt', 'result', 'artifacts', 'submit_auth',
    'verdict', 'note', 'submitted_at', 'decided_at']) {
    assert.ok(byName[name], `既有列 ${name} 不许在 v12 里消失`);
  }
  db.close();
});

// ───────────────────────── v11 → v12 ─────────────────────────

/** 造一个 v11 库：b_attempts 是 v11 的形状（没有三列），带真实行。 */
const craftV11 = (path) => {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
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

    CREATE TABLE b_intents (id TEXT PRIMARY KEY, title TEXT NOT NULL, criteria TEXT NOT NULL,
      seat_id TEXT, state TEXT NOT NULL, result TEXT, artifacts TEXT NOT NULL DEFAULT '[]',
      child_session_id TEXT, last_error TEXT, submit_token TEXT, submit_auth TEXT,
      project_id TEXT, delegated_at INTEGER, last_activity_at INTEGER,
      blocked_reason TEXT, blocked_at INTEGER, created_at INTEGER NOT NULL, closed_at INTEGER);

    CREATE TABLE b_attempts (
      intent_id TEXT NOT NULL, attempt INTEGER NOT NULL, result TEXT NOT NULL,
      artifacts TEXT NOT NULL DEFAULT '[]', submit_auth TEXT, verdict TEXT, note TEXT,
      submitted_at INTEGER, decided_at INTEGER, PRIMARY KEY (intent_id, attempt));

    INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,
      source_type,trust,evidence,state,created_at,updated_at)
    VALUES('i_keep','fact','必须活下来的记忆','x','x','lead','org','','observed','B','核对过','active',1,1);

    INSERT INTO b_intents(id,title,criteria,state,result,created_at)
    VALUES('t-1','在办的','判据','delegated',NULL,100);

    -- verdict 是 rejected、带 note 与两个时刻：升级后这些一个字符都不许变
    INSERT INTO b_attempts(intent_id,attempt,result,artifacts,submit_auth,verdict,note,submitted_at,decided_at)
    VALUES('t-1',1,'第一次交的','[{"ref":"a.md"}]','token','rejected','配色不符','1700000001000','1700000002000');

    -- 进行中的 attempt：verdict / note / 时间全 NULL，也必须原样
    INSERT INTO b_attempts(intent_id,attempt,result,artifacts,submit_auth,verdict,note,submitted_at,decided_at)
    VALUES('t-1',2,'第二次交的','[]','seat',NULL,NULL,NULL,NULL);
  `);
  db.exec('PRAGMA user_version = 11');
  db.close();
};

test('v11 带 attempts 升级到 v12：三列加上了，旧值一个都没被改', async (t) => {
  await withTempDb(t, (path) => {
    craftV11(path);

    const db = openIndex(path);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);

    // 三列存在
    const names = attemptCols(db).map((c) => c.name);
    for (const n of ['decided_by_role', 'decided_by_seat_id', 'decided_by_session_id']) {
      assert.ok(names.includes(n), `升级后必须有 ${n}`);
    }

    // 行数与内容一格不动
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_attempts').get().n, 2, 'attempt 行一条都不许少');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1, '记忆不许丢');

    const a1 = db.prepare('SELECT * FROM b_attempts WHERE intent_id=? AND attempt=1').get('t-1');
    assert.equal(a1.result, '第一次交的');
    assert.equal(a1.artifacts, '[{"ref":"a.md"}]');
    assert.equal(a1.submit_auth, 'token');
    assert.equal(a1.verdict, 'rejected', 'verdict 不许被改');
    assert.equal(a1.note, '配色不符', 'note 不许被改');
    assert.equal(a1.submitted_at, 1700000001000, '提交时刻不许被改');
    assert.equal(a1.decided_at, 1700000002000, '决定时刻不许被改');

    const a2 = db.prepare('SELECT * FROM b_attempts WHERE intent_id=? AND attempt=2').get('t-1');
    assert.equal(a2.verdict, null);
    assert.equal(a2.note, null);
    assert.equal(a2.submitted_at, null);
    assert.equal(a2.decided_at, null);
    db.close();
  });
});

test('v11 升级：历史行的 decided_by_* 全部 NULL —— 禁止猜 lead', async (t) => {
  await withTempDb(t, (path) => {
    craftV11(path);
    const db = openIndex(path);

    const rows = db.prepare('SELECT * FROM b_attempts').all();
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.decided_by_role, null,
        `t-1#${r.attempt} 的 decided_by_role 必须是 NULL——v11 从来没记过是谁验收的，猜 'lead' 就是伪造审计`);
      assert.equal(r.decided_by_seat_id, null, '席位不许猜');
      assert.equal(r.decided_by_session_id, null, '窗口不许猜');
    }
    // 反证：不是"整列没写进去"，而是写进去的确实是 NULL
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_attempts WHERE decided_by_role = 'lead'").get().n, 0,
      '一条都不许被标成 lead');
    db.close();
  });
});

test('v11 升级后新行可以正常写验收主体（加列不是只读装饰）', async (t) => {
  await withTempDb(t, (path) => {
    craftV11(path);
    const db = openIndex(path);

    db.prepare(`
      INSERT INTO b_attempts(intent_id, attempt, result, verdict, decided_at,
        decided_by_role, decided_by_seat_id, decided_by_session_id)
      VALUES('t-1', 3, '第三次交的', 'done', 1700000009000, 'owner', 'art-p1', 'session-abc')
    `).run();

    const row = db.prepare('SELECT * FROM b_attempts WHERE intent_id=? AND attempt=3').get('t-1');
    assert.equal(row.decided_by_role, 'owner');
    assert.equal(row.decided_by_seat_id, 'art-p1');
    assert.equal(row.decided_by_session_id, 'session-abc');

    // Lead 验收时 seat 必须为 NULL
    db.prepare(`
      INSERT INTO b_attempts(intent_id, attempt, result, verdict, decided_by_role, decided_by_session_id)
      VALUES('t-1', 4, '第四次', 'done', 'lead', 'session-lead')
    `).run();
    const leadRow = db.prepare('SELECT * FROM b_attempts WHERE intent_id=? AND attempt=4').get('t-1');
    assert.equal(leadRow.decided_by_role, 'lead');
    assert.equal(leadRow.decided_by_seat_id, null, 'Lead 没有席位，这一列必须是 NULL');
    db.close();
  });
});

test('重复升级是幂等的：v11 → v12 走两遍不会重复加列', async (t) => {
  await withTempDb(t, (path) => {
    craftV11(path);
    openIndex(path).close();
    // 再开一次：此时已是 v12，ensureSchema 第一句就 return，不会进 migrateFrom11
    const db = openIndex(path);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const names = attemptCols(db).map((c) => c.name);
    assert.equal(names.filter((n) => n === 'decided_by_role').length, 1, '不许出现重复列');
    db.close();
  });
});

// ───────────────────────── v10 → v12 走完整梯级 ─────────────────────────

/** 造一个 v10 库（b_intents 无 v11 五列，无 b_attempts/b_projects/links）。 */
const craftV10 = (path) => {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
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

    CREATE TABLE b_intents (id TEXT PRIMARY KEY, title TEXT NOT NULL, criteria TEXT NOT NULL,
      seat_id TEXT, state TEXT NOT NULL, result TEXT, artifacts TEXT NOT NULL DEFAULT '[]',
      child_session_id TEXT, last_error TEXT, submit_token TEXT, submit_auth TEXT,
      created_at INTEGER NOT NULL, closed_at INTEGER);

    INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,
      source_type,trust,evidence,state,created_at,updated_at)
    VALUES('i_old','fact','v10 写下的记忆','x','x','lead','org','','observed','B','核对过','active',1,1);

    -- v10 的 abandoned：有 result → v11 应转 rejected，并播 attempt=1
    INSERT INTO b_intents(id,title,criteria,state,result,artifacts,submit_auth,created_at,closed_at)
    VALUES('t-1','交过卷被放弃','判据','abandoned','旧产物','[{"ref":"b.md"}]','token',100,200);
    -- v10 的 abandoned 无 result → cancelled
    INSERT INTO b_intents(id,title,criteria,state,result,created_at,closed_at)
    VALUES('t-2','没交卷就放弃','判据','abandoned',NULL,300,400);
  `);
  db.exec('PRAGMA user_version = 10');
  db.close();
};

test('v10 沿梯级升到 v12：P1a 的迁移产物全部保留，且三列已就位', async (t) => {
  await withTempDb(t, (path) => {
    craftV10(path);

    const db = openIndex(path);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, 'v10 必须能一路走到当前版本');

    // ── 既有数据 ──
    assert.equal(db.prepare('SELECT title FROM b_items WHERE id=?').get('i_old').title, 'v10 写下的记忆');

    // ── P1a 的 v11 迁移产物：abandoned 拆分 ──
    const t1 = db.prepare('SELECT * FROM b_intents WHERE id=?').get('t-1');
    const t2 = db.prepare('SELECT * FROM b_intents WHERE id=?').get('t-2');
    assert.equal(t1.state, 'rejected', 'v10 有 result 的 abandoned → rejected');
    assert.equal(t1.closed_at, null, 'rejected 的 closed_at 被清空（v11 语义）');
    assert.equal(t2.state, 'cancelled');
    assert.equal(t2.closed_at, 400, 'cancelled 保留 closed_at');

    // ── P1a 的 attempt 种子 ──
    const a1 = db.prepare('SELECT * FROM b_attempts WHERE intent_id=? AND attempt=1').get('t-1');
    assert.ok(a1, 'v10 的 result 必须被播成 attempt=1');
    assert.equal(a1.result, '旧产物');
    assert.equal(a1.artifacts, '[{"ref":"b.md"}]');
    assert.equal(a1.verdict, 'rejected');
    assert.equal(a1.decided_at, 200, '拒收时刻来自旧 closed_at，v11 就搬过来了');

    // ── P1a 的 last_activity_at ──
    assert.equal(t1.last_activity_at, 200, 'last_activity_at 在清 closed_at 之前回填，不许退化');

    // ── v12 的三列：迁移出来的 attempt 也必须留 NULL ──
    for (const n of ['decided_by_role', 'decided_by_seat_id', 'decided_by_session_id']) {
      assert.equal(a1[n], null, `${n} 在梯级迁移后必须仍是 NULL，不许猜`);
    }
    db.close();
  });
});

// ───────────────────────── P0 fail-closed 仍然成立 ─────────────────────────

test('较高版本仍拒绝清库：v13 的库 openIndex 抛错，数据与版本都不动', async (t) => {
  await withTempDb(t, (path, dir) => {
    {
      const db = new DatabaseSync(path);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec(`CREATE TABLE b_items (id TEXT PRIMARY KEY, title TEXT NOT NULL);
               INSERT INTO b_items(id, title) VALUES('i_keep','必须活下来');`);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
      db.close();
    }

    assert.throws(() => openIndex(path), /无法迁移到/);

    const probe = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(Number(probe.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION + 1,
        '失败时不许改版本号');
      assert.equal(probe.prepare('SELECT title FROM b_items WHERE id=?').get('i_keep').title, '必须活下来',
        '高版本库的数据必须原样保留');
    } finally { probe.close(); }
  });
});
