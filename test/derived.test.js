import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, catalog, scopeKey } from '../src/db.js';
import { write, trustOf, searchTextOf } from '../src/memory.js';
import { applyEvent } from '../src/replay.js';
import { recall } from '../src/recall.js';

/**
 * 派生字段不变量。
 *
 * 形态统一：**遍历全表重算一遍，与存储值比对**。
 * 这不是"再检一遍写逻辑"——它检的是"两处各算一遍且不报错"这个病（这轮已栽七次：
 * ctx.effect / search_text / b_vocab / trust / knownPosts / b_posts / 模板与解析器）。
 *
 * 三条都覆盖**两条写入路径**：`write()` 与 `applyEvent()`（事件流）。
 */

const fresh = () => openIndex(':memory:');

const viaWrite = (db, over = {}) => write(db, {
  kind: 'fact', title: '项目用 pnpm 管理依赖', body: '正文一',
  sourceType: 'verified', evidence: '核对过', supports: [],
  ifWrong: '我就会去跑 npm install', ...over,
});

const viaEvent = (db, { id = 'i_ev', seq = 1 } = {}) => applyEvent(db, {
  seq, time: 1_000 + seq, type: 'mind/item-asserted',
  data: {
    id, kind: 'fact', title: '事件流送来的一条观察', body: '正文二',
    sourceType: 'user-stated', trust: 'A', evidence: '核对过', scope: 'org',
    supports: [],
  },
});

test('不变量①：search_text === searchTextOf(title, body)（写入路径）', () => {
  const db = fresh();
  viaWrite(db);
  const rows = db.prepare('SELECT title, body, search_text FROM b_items').all();
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.equal(r.search_text, searchTextOf(r.title, r.body), `派生列与生产函数不一致：${r.title}`);
  }
  db.close();
});

test('不变量①：search_text === searchTextOf(title, body)（事件路径）', () => {
  const db = fresh();
  viaEvent(db);
  const rows = db.prepare('SELECT title, body, search_text FROM b_items').all();
  assert.equal(rows.length, 1, '事件要落库');
  for (const r of rows) {
    assert.equal(r.search_text, searchTextOf(r.title, r.body), '事件路径也必须用同一个派生函数');
  }
  db.close();
});

test('不变量②：trust === trustOf(sourceType)，逐行（写入路径）', () => {
  const db = fresh();
  for (const st of ['verified', 'user-stated', 'observed', 'external', 'inferred', 'imported']) {
    viaWrite(db, { title: `来源 ${st} 的条目`, sourceType: st });
  }
  const rows = db.prepare('SELECT source_type, trust FROM b_items').all();
  assert.equal(rows.length, 6);
  for (const r of rows) {
    assert.equal(r.trust, trustOf(r.source_type), `trust 必须由 source_type 推出：${r.source_type}`);
  }
  db.close();
});

test('不变量②：payload 里塞 trust 也不改变推导结果（事件路径）', () => {
  const db = fresh();
  // payload 自称 A 档，但 sourceType=inferred
  applyEvent(db, {
    seq: 1, time: 1, type: 'mind/item-asserted',
    data: {
      id: 'i_fake', kind: 'fact', title: '模型推断出来的一条事实', body: 'x',
      sourceType: 'inferred', trust: 'A', evidence: '推断', scope: 'org', supports: [],
    },
  });
  const rows = db.prepare('SELECT source_type, trust FROM b_items').all();
  for (const r of rows) {
    assert.equal(r.trust, trustOf(r.source_type), '事件路径也必须用同一套推导');
  }
  db.close();
});

test('不变量③：catalog() 的每 scope 计数 ≤ b_vocab 同 scope 计数（写入路径）', () => {
  const db = fresh();
  viaWrite(db, { title: '项目约定：用 pnpm', scope: 'project:gameX' });
  viaWrite(db, { title: '全局约定：提交前跑测试', scope: 'org' });
  db.prepare("UPDATE b_items SET state = 'retired' WHERE title LIKE '%全局%'").run();

  const cat = new Map(catalog(db).map((r) => [r.scope, r.n]));
  const vocab = new Map(db.prepare("SELECT scope_kind, scope_id, SUM(cnt) AS n FROM b_vocab WHERE dim = 'type' GROUP BY scope_kind, scope_id").all()
    .map((r) => [scopeKey(r.scope_kind, r.scope_id), Number(r.n)]));
  for (const [scope, n] of cat) {
    const v = vocab.get(scope) ?? 0;
    assert.ok(n <= v, `catalog 数的是"可读存量"，vocab 含退役，应 ≤：${scope} catalog=${n} vocab=${v}`);
  }
  db.close();
});

test('不变量③：catalog() 的每 scope 计数 ≤ b_vocab 同 scope 计数（事件路径）', () => {
  const db = fresh();
  viaEvent(db, { id: 'i_ev1', seq: 1 });
  const cat = new Map(catalog(db).map((r) => [r.scope, r.n]));
  const vocab = new Map(db.prepare("SELECT scope_kind, scope_id, SUM(cnt) AS n FROM b_vocab WHERE dim = 'type' GROUP BY scope_kind, scope_id").all()
    .map((r) => [scopeKey(r.scope_kind, r.scope_id), Number(r.n)]));
  for (const [scope, n] of cat) {
    assert.ok(n <= (vocab.get(scope) ?? 0), `事件路径的口径也要成立：${scope}`);
  }
  db.close();
});

test('不变量：召回读到的字段与库内一致（派生列没在读取侧被重算成别的值）', () => {
  const db = fresh();
  const r = viaWrite(db);
  const row = db.prepare('SELECT title, body, trust, if_wrong FROM b_items WHERE id = ?').get(r.id);
  const got = recall(db, { ids: [r.id] }).items[0];
  assert.equal(got.title, row.title);
  assert.equal(got.trust, row.trust);
  assert.equal(got.ifWrong, row.if_wrong);
  db.close();
});
