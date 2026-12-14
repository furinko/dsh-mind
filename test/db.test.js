import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openIndex, catalog, stats, watermark, advanceWatermark, bigrams, queryTerms, selectQueryTerms, SCHEMA_VERSION, REQUIRED_SCHEMA_OBJECTS } from '../src/db.js';
import { write } from '../src/memory.js';

const fresh = () => openIndex(':memory:');

const seed = (db, title, scope = 'org') => write(db, {
  kind: 'fact', title, sourceType: 'observed', evidence: '出处逐字摘录', scope,
  supports: [], ifWrong: '我就不会在这里读到它',
});

test('建表成功：v2 的六张表都在，计数从零开始', () => {
  const db = fresh();
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const t of ['b_items', 'b_vocab', 'b_edges', 'b_intents', 'b_watermark', 'b_evolve']) {
    assert.ok(names.includes(t), `缺表 ${t}`);
  }
  assert.deepEqual(stats(db), { items: 0, active: 0, edges: 0, vocab: 0, intents: 0, sessions: 0 });
  db.close();
});

test('queryTerms：标点单字不生成无引号前缀项（P10 真实查询崩溃的根因）', () => {
  // 根因不在「~」这个字符本身，在单字分支：t.length===1 时输出 `${t}*` 不带引号进 MATCH，
  // 而 ~ % @ - / 不是 FTS5 词元 → `fts5: syntax error near "~"`，整条 recall 死亡。
  // 「现在应该做什么~」经 selectQueryTerms 只剩 [做*, ~*]，撤销本修复必红（抛错即红）。
  assert.deepEqual(queryTerms('~'), [], '纯标点单字应被丢弃，不许生成 ~*');
  assert.deepEqual(queryTerms('%'), []);
  assert.deepEqual(queryTerms('@'), []);
  assert.deepEqual(queryTerms('-'), []);
  assert.deepEqual(queryTerms('/'), []);
  assert.deepEqual(selectQueryTerms('现在应该做什么~'), ['做*'], '真实查询：只剩汉字单字前缀，标点尾巴不许进 MATCH');
  // 反证：合法单字前缀必须保留（CJK 与 ASCII 字母/数字/下划线）
  assert.deepEqual(queryTerms('召'), ['召*']);
  assert.deepEqual(queryTerms('a'), ['a*']);
  assert.deepEqual(queryTerms('_'), ['_*'], '下划线是词元字符（实测 _* 不抛错），与标点不同');
  // 多字标点 bigram 走引号路径，本来就不抛错（"o~" 实测 OK），修复不该误伤
  assert.ok(queryTerms('gogogo~').includes('"o~"'), '多字尾缀标点仍走引号 bigram');
});

test('catalog 按 scope 数存量，只算 active / disputed', () => {
  const db = fresh();
  seed(db, '验收流程第一条');
  seed(db, '验收流程第二条');
  seed(db, '美术资源放在 assets 目录', 'project:gameX');
  assert.deepEqual(catalog(db), [
    { scope: 'org', n: 2 },
    { scope: 'project:gameX', n: 1 },
  ]);
  db.close();
});

test('水位只前进不回退', () => {
  const db = fresh();
  assert.equal(watermark(db, 's1'), -1, '没消费过应是 -1');
  advanceWatermark(db, 's1', 5);
  assert.equal(watermark(db, 's1'), 5);
  advanceWatermark(db, 's1', 3);
  assert.equal(watermark(db, 's1'), 5, '倒退的值不该生效');
  advanceWatermark(db, 's1', 9);
  assert.equal(watermark(db, 's1'), 9);
  db.close();
});

test('bigrams 把中文切成 2-gram并空格分隔', () => {
  assert.equal(bigrams('结论'), '结论');
  assert.equal(bigrams('用户看结论'), '用户 户看 看结 结论');
  assert.equal(bigrams(''), '');
});

test('catalog 的执行计划被硬钉在部分索引上（禁止退回 cold 索引 + 临时 B 树）', () => {
  const db = fresh();
  const plan = db.prepare(`EXPLAIN QUERY PLAN
    SELECT scope_kind, scope_id, COUNT(*) AS n FROM b_items INDEXED BY b_items_live
    WHERE state IN ('active','disputed')
    GROUP BY scope_kind, scope_id ORDER BY n DESC`).all().map((r) => r.detail).join(' | ');

  assert.match(plan, /b_items_live/, '必须走部分索引 b_items_live');
  assert.ok(!plan.includes('TEMP B-TREE FOR GROUP BY'), `不许为 GROUP BY 建临时 B 树（真因）：${plan}`);
  assert.ok(!plan.includes('b_items_cold'), `不许退回 cold 索引（23ms 的来源）：${plan}`);
  db.close();
});

test('校准：撤掉 INDEXED BY 后计划立刻变回 cold + TEMP B-TREE —— 证明上面那条断言真的咬人', () => {
  const db = fresh();
  const plan = db.prepare(`EXPLAIN QUERY PLAN
    SELECT scope_kind, scope_id, COUNT(*) AS n FROM b_items
    WHERE state IN ('active','disputed')
    GROUP BY scope_kind, scope_id ORDER BY n DESC`).all().map((r) => r.detail).join(' | ');

  assert.ok(!plan.includes('b_items_live'), `不加 INDEXED BY 时优化器不会选它：${plan}`);
  assert.match(plan, /TEMP B-TREE FOR GROUP BY/, `不加 INDEXED BY 就会为 GROUP BY 建临时 B 树：${plan}`);
  db.close();
});

test('v5 → v6：补出 b_items_live 部分索引（老库也要有）', () => {
  const db = fresh();
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='b_items_live'").get();
  assert.ok(idx, 'b_items_live 必须存在，否则 catalog() 的 INDEXED BY 会直接报错');
  db.close();
});

test('结构证明：清单与新建库逐项一致（加表/索引/触发器必须同步清单）', () => {
  const db = fresh();
  const actual = db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite!_%' ESCAPE '!'").all()
    // FTS5 的 shadow 表由扩展自建，不是我们声明的（两个 FTS 表各一组）
    .filter((r) => !r.name.startsWith('b_fts_') && !r.name.startsWith('b_docs_fts_'))
    .map((r) => `${r.type}:${r.name}`)
    .sort();
  db.close();
  assert.deepEqual(actual, [...REQUIRED_SCHEMA_OBJECTS].sort(),
    '清单与新建库不一致：多出的对象补进 REQUIRED_SCHEMA_OBJECTS，写错的从清单删掉');
});

test('结构证明：版本号正确但缺索引 → openIndex 拒绝，不等 catalog() 才炸', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-struct-index-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  seed(db, '缺索引前写的一条');
  // 半途迁移的典型形态：版本号已经是 16，但这一步的索引没建出来。
  db.exec('DROP INDEX b_items_live');
  db.close();

  assert.throws(() => openIndex(file), /缺少 1 项结构：index:b_items_live/);

  // 拒绝打开 ≠ 动过数据：行还在，人工补回结构后照样能开。
  const raw = new DatabaseSync(file);
  try {
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1);
    raw.exec("CREATE INDEX b_items_live ON b_items(scope_kind, scope_id) WHERE state IN ('active','disputed')");
  } finally { raw.close(); }
  db = openIndex(file);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
  db.close();
});

test('结构证明：缺表或缺触发器同样拒绝，消息点名缺项', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-struct-table-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const file = join(dir, 'idx.db');
  const db = openIndex(file);
  db.exec('DROP TABLE b_evolve');
  db.exec('DROP TRIGGER b_items_ai');
  db.close();

  assert.throws(() => openIndex(file), (e) =>
    /缺少 2 项结构/.test(e.message)
    && e.message.includes('table:b_evolve')
    && e.message.includes('trigger:b_items_ai'));
});
