import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { rebuild, replaySession, applyEvent, fingerprint } from '../src/replay.js';
import { write } from '../src/memory.js';

/**
 * 持久化安全 —— **这三条都是"静默丢数据"的形状，所以判据一律是"数据还在"**。
 *
 * 用的是**真实导出**（`openIndex` / `rebuild`），不是重新拼一份 SQL：
 * 造库用 `node:sqlite` 直连，是因为要造的正是"openIndex 打不开的那种库"
 * （版本号对不上 / 版本是 0 但已有表），而那些库用 `openIndex` 根本造不出来。
 */

/**
 * 在临时目录里造一个库，跑完就删。返回路径。
 *
 * ⚠ 清理要**容忍失败**：Windows 下 `openIndex` 把库设成 WAL，只要有句柄没释放，
 *   `rmSync` 就会 EPERM。临时目录里的残留不影响任何断言（每个用例都用新目录），
 *   所以这里不许因为"清理失败"把一条**真正生效**的用例判红——
 *   那正好是"断言钉错了东西"（钉现象，不钉真因）。
 */
const withTempDb = async (t, fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-persist-'));
  const path = join(dir, 'index.db');
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* 见上 */ }
  });
  return fn(path, dir);
};

/** 用裸 sqlite 造一个库（不经过 openIndex，才能造出非法初始态）。 */
const craft = (path, userVersion, seedSql) => {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(seedSql);
  db.exec(`PRAGMA user_version = ${userVersion}`);
  db.close();
};

const oneItemTable = `
  CREATE TABLE b_items (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    search_text TEXT NOT NULL, owner TEXT NOT NULL, scope_kind TEXT NOT NULL,
    scope_id TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL, trust TEXT NOT NULL,
    evidence TEXT NOT NULL, source_ref TEXT, state TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0, supports TEXT NOT NULL DEFAULT '[]',
    derived_from TEXT NOT NULL DEFAULT '[]', outcome TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  INSERT INTO b_items(id, kind, title, body, search_text, owner, scope_kind, scope_id,
    source_type, trust, evidence, state, created_at, updated_at)
  VALUES ('i_keep','fact','必须活下来的那条','x','x','lead','org','','observed','B','核对过','active',1,1);
`;

/** 只读地数一下某张表还有几行；表不存在返回 null。 */
const countOf = (path, table) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!exists) return null;
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  } finally {
    db.close();
  }
};

const versionOf = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return Number(db.prepare('PRAGMA user_version').get().user_version); } finally { db.close(); }
};

// ───────────────────────── ensureSchema：拒绝，而不是重建 ─────────────────────────

test('current=1（梯子起点之前的孤立版本号）：openIndex 抛错，数据与表都还在', async (t) => {
  await withTempDb(t, (path) => {
    craft(path, 1, oneItemTable);

    assert.throws(() => openIndex(path), (e) => {
      assert.match(e.message, /无法迁移到/, '理由要指名是版本问题');
      assert.match(e.message, /拒绝改动现有库/, '要写明拒绝改库，而不是只说失败');
      return true;
    });

    assert.equal(countOf(path, 'b_items'), 1, '⚠ 以前这里会被 reset() 清空——那条行必须还在');
    assert.equal(versionOf(path), 1, '失败时不许改版本号（改了下次就跳过这一级）');
    assert.equal(countOf(path, 'b_vocab'), null, '不许顺手建出新表——那是"重建"的伪装');
  });
});

test('current=SCHEMA_VERSION+1（降级安装）：openIndex 抛错，整库一格不动', async (t) => {
  await withTempDb(t, (path) => {
    craft(path, SCHEMA_VERSION + 1, oneItemTable);

    assert.throws(() => openIndex(path), /无法迁移到/);
    assert.equal(countOf(path, 'b_items'), 1);
    assert.equal(versionOf(path), SCHEMA_VERSION + 1, '高版本库不许被"降级"');
  });
});

test('current=0 但已有 b_* 表：按状态不一致拒绝，不按空库重建', async (t) => {
  await withTempDb(t, (path) => {
    craft(path, 0, oneItemTable);

    assert.throws(() => openIndex(path), (e) => {
      assert.match(e.message, /版本是 0/, '要说清是"0 版却有表"');
      assert.match(e.message, /状态不一致/);
      assert.match(e.message, /b_items/, '要把撞见的表名报出来');
      return true;
    });

    assert.equal(countOf(path, 'b_items'), 1, '那张表必须原样留着');
    assert.equal(countOf(path, 'b_intents'), null, '不许建表');
  });
});

test('current=0 且确实是空库：照常建库（这条是反证——上面几条的拒绝不是一刀切）', async (t) => {
  await withTempDb(t, (path) => {
    const db = openIndex(path);
    assert.equal(versionOf(path), SCHEMA_VERSION);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const tn of ['b_items', 'b_intents', 'b_seats', 'b_posts']) assert.ok(names.includes(tn), `缺表 ${tn}`);
    db.close();
  });
});

test(':memory: 空库仍能打开（既有测试依赖这条，别被上面几条误伤）', () => {
  const db = openIndex(':memory:');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_items").get().n, 0);
  db.close();
});

// ───────────────────────── rebuild：任务非空时 fail-closed ─────────────────────────

const at = (seq) => 1_700_000_000_000 + seq;
const asserted = (seq, id) => ({
  seq, time: at(seq), type: 'mind/item-asserted',
  data: { id, kind: 'fact', title: `条目${id}`, body: `条目${id}`, sourceType: 'verified', evidence: '核对过', scope: 'org' },
});

test('rebuild：b_intents 非空时拒绝，且**一行都不动**（任务/记忆/席位/水位全部保持）', async (t) => {
  await withTempDb(t, (path) => {
    const db = openIndex(path);
    // 走真实生产路径造任务：openIntent 是直接 SQL，不在事件流里
    db.prepare("INSERT INTO b_intents(id,title,criteria,state,created_at) VALUES('t-1','真任务','判据','open',1)").run();
    // 再掺一条能从事件重建的记忆与一条席位，用来证明"拒绝"是全库范围的
    applyEvent(db, asserted(1, 'i_e1'));
    applyEvent(db, { seq: 2, time: at(2), type: 'mind/seat-opened', data: { id: 's1', postId: 'p', projectId: 'g' } });
    const fpBefore = fingerprint(db);
    const itemsBefore = db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n;
    const seatsBefore = db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n;

    assert.throws(() => rebuild(db, [{ id: 'sess', events: [asserted(1, 'i_e1')] }]), (e) => {
      assert.match(e.message, /任务尚无事件重放，拒绝破坏性重建/, '错误文案必须点名这条');
      assert.match(e.message, /t-1|1 行/, '要说清有几行任务');
      return true;
    });

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 1, '任务行必须还在');
    assert.equal(fingerprint(db), fpBefore, '记忆内容指纹必须一字未变');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, itemsBefore);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n, seatsBefore, '席位也不许被清（那会证明 BEGIN 已经跑过了）');
    assert.equal(db.prepare('SELECT last_seq FROM b_watermark WHERE session_id=?').get('sess'), undefined, '水位没被写');
    db.close();
  });
});

test('rebuild：b_intents 为空时行为不变——重建成功且指纹与增量一致', async (t) => {
  await withTempDb(t, (path) => {
    const db = openIndex(path);
    const sessions = [
      { id: 's1', events: [asserted(1, 'i_a'), asserted(2, 'i_b')] },
      { id: 's2', events: [asserted(1, 'i_c')] },
    ];
    for (const s of sessions) replaySession(db, s);
    const incremental = fingerprint(db);

    const report = rebuild(db, sessions);
    assert.equal(report.sessions, 2);
    assert.equal(report.consumed, 3);
    assert.equal(fingerprint(db), incremental, '没有任务时，rebuild 的既有不变量必须原样成立');
    db.close();
  });
});

test('rebuild：任务表只有 done/abandoned 也算"非空"——终态是 result/artifacts 的唯一载体', async (t) => {
  await withTempDb(t, (path) => {
    const db = openIndex(path);
    db.prepare("INSERT INTO b_intents(id,title,criteria,state,result,created_at,closed_at) VALUES('t-9','做完的','判据','done','交付正文',1,2)").run();
    assert.throws(() => rebuild(db, []), /拒绝破坏性重建/);
    assert.equal(db.prepare("SELECT result FROM b_intents WHERE id='t-9'").get().result, '交付正文', '交卷正文不许丢');
    db.close();
  });
});
