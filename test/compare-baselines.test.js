import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ITEM_FIELDS, itemsMultisetHash, legacyMultisetHash, normalizeVocabKey, normalizeVocabRow, vocabToMap } from '../scripts/verify-shared.mjs';
import { compareBaselines } from '../scripts/compare-baselines.mjs';

// 三条条目，两个 scope；tool 带 toolVersion（vocab 的 tag 维靠它）
const ITEMS = [
  { id: 'i1', title: '结论要放前面', state: 'active', scopeKind: 'org', scopeId: '', updatedAt: '1', kind: 'fact', toolVersion: null },
  { id: 'i2', title: '美术资源放 assets', state: 'active', scopeKind: 'project', scopeId: 'gameX', updatedAt: '2', kind: 'fact', toolVersion: null },
  { id: 'i3', title: '用 draw 出图', state: 'active', scopeKind: 'org', scopeId: '', updatedAt: '3', kind: 'tool', toolVersion: 'draw@2' },
];

// v3/v8 基线里 `b_evolve` 只记两条标量，且 v2 库那时还没有 b_evolve 表。
// 迁移梯子中途就会调 `rebuildOrphans`（→ `postsUsable`），那里查不到 b_evolve 时必须
// 判成"岗位投影不可信"并返回，不能顺手建表写标量——否则迁移出来的库会比出厂基线多行，
// "迁移后"与"新建"两条路的数据形态就分叉了（postsUsable 的 catch 注释写的就是这条口径）。
const V3_TABLES = ['b_evolve', 'b_items', 'b_posts', 'b_vocab', 'b_watermark'];
const V8_TABLES = [...V3_TABLES, 'b_orphan_scope'].sort();
const V3_COUNTS = { b_items: 3, b_vocab: 4, b_watermark: 1, b_posts: 0, b_evolve: 2 };
const V8_COUNTS = { ...V3_COUNTS, b_orphan_scope: 0 };

/** v1（历史格式）：vocab 是老式字符串键、items 只有条数 + 整体指纹（指纹按**历史算法**算）。 */
const b1 = (over = {}) => ({
  capturedAt: 'v1', userVersion: 3, tables: V3_TABLES, counts: { ...V3_COUNTS },
  items: ITEMS.length, itemsHash: legacyMultisetHash(ITEMS), itemsHashCols: ITEM_FIELDS,
  vocab: { 'org|type|fact': 1, 'project:gameX|type|fact': 1, 'org|type|tool': 1, 'org|tag|draw@2': 1 },
  ...over,
});

/** v2（本仓格式）：vocab 两列、items 逐条（所以能指出差在哪个 id）。 */
const b2 = (over = {}) => ({
  schema: 2, userVersion: 8, tables: V8_TABLES, counts: { ...V8_COUNTS },
  items: ITEMS.map((i) => ({ ...i })),
  vocab: [
    { scopeKind: 'org', scopeId: '', dim: 'type', value: 'fact', cnt: 1 },
    { scopeKind: 'project', scopeId: 'gameX', dim: 'type', value: 'fact', cnt: 1 },
    { scopeKind: 'org', scopeId: '', dim: 'type', value: 'tool', cnt: 1 },
    { scopeKind: 'org', scopeId: '', dim: 'tag', value: 'draw@2', cnt: 1 },
  ],
  ...over,
});

const failedItems = (r) => r.rows.filter((x) => !x.ok).map((x) => x.item);

const readFixture = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));

test('合成对照：历史格式 vs 本仓格式 → 全绿，且行里点名用的是哪套算法', () => {
  const legacy = readFixture('synthetic-v8-legacy.json');
  const repo = readFixture('synthetic-v8-repo.json');
  const r = compareBaselines(legacy, repo);
  assert.equal(r.state, 'pass', r.rows.filter((x) => !x.ok).map((x) => `${x.item}: ${x.detail}`).join(' | '));
  const row = r.rows.find((x) => x.item.startsWith('逐条内容指纹'));
  assert.match(row.item, /legacy-join-sha256\/v0/, '必须落在共同算法上比，不能跨算法');
  assert.equal(repo.itemsHash.algo, 'json-lines-sha256/v1', '本仓夹具带的是 shared 口径');
  // 对账会优先从条目重算，另核对夹具中独立计算的已知值，防止存档指纹漂移。
  assert.deepEqual(repo.itemsHashLegacy, { algo: 'legacy-join-sha256/v0', value: legacy.itemsHash });
  assert.equal(legacyMultisetHash(repo.items), legacy.itemsHash);
  assert.equal(itemsMultisetHash(repo.items), repo.itemsHash.value);
});

test('合成对照：只改条目一个字节、保留存档指纹 → 共同算法报不符', () => {
  const legacy = readFixture('synthetic-v8-legacy.json');
  const repo = readFixture('synthetic-v8-repo.json');
  repo.items[0].title += '!';
  const r = compareBaselines(legacy, repo);
  assert.equal(r.state, 'fail');
  assert.deepEqual(failedItems(r), ['逐条内容指纹（legacy-join-sha256/v0）']);
});

test('两侧不是同一个库 → state=source-mismatch（判不了）/ exit 2，并指名两条路径', () => {
  const a = b2({ source: 'C:/a/mind-index.db' });
  const b = b2({ source: 'C:/b/mind-index.db' });
  const r = compareBaselines(a, b);
  assert.equal(r.state, 'source-mismatch');
  assert.equal(r.ok, false);
  const row = r.rows.find((x) => x.item === '两侧来自同一个库');
  assert.match(row.detail, /C:\/a\/mind-index\.db/);
  assert.match(row.detail, /C:\/b\/mind-index\.db/);
  // 反例：同库仍全绿
  assert.equal(compareBaselines(a, b2({ source: 'C:/a/mind-index.db' })).state, 'pass');
});

test('同两份基准 → 全绿', () => {
  const r = compareBaselines(b2(), b2());
  assert.equal(r.ok, true, failedItems(r).join(' | '));
});

test('真实场景：v3 基准（单列 vocab 键）vs v8 快照（两列）→ 全绿（今天是这条报过假红）', () => {
  const r = compareBaselines(b1(), b2());
  assert.equal(r.ok, true, `假红复活了：${failedItems(r).join(' | ')}`);
  const vocabRow = r.rows.find((x) => x.item.startsWith('b_vocab 逐'));
  assert.match(vocabRow.detail, /4 项相同/);
});

test('迁移没发生（v3 vs v3）→ user_version 那项必须红', () => {
  const r = compareBaselines(b1(), b1());
  assert.ok(failedItems(r).includes('user_version 已离开 v3（≥ v8）'), failedItems(r).join(' | '));
  // 新增表也红是应该的：v3 里根本没有 b_orphan_scope——同一次"没迁移"的两个侧面
  assert.ok(failedItems(r).includes('b_orphan_scope 表存在'));
});

test('逐条内容改一个字节 → 指纹红，并指出差在哪个 id', () => {
  const after = b2();
  after.items[1].title = '美术资源放 assets/';
  const r = compareBaselines(b2(), after);
  assert.ok(failedItems(r).includes('逐条内容指纹（id/title/state/scope/updated_at）'));
  const row = r.rows.find((x) => x.item === '逐条 id 与字段一致');
  assert.equal(row.ok, false);
  assert.match(row.detail, /i2: title/, '必须点名是 i2 的 title 变了');
});

test('新增表缺失 → 「表存在」红，而「0 行」不许顶替它', () => {
  const after = b2();
  delete after.counts.b_orphan_scope;
  const r = compareBaselines(b1(), after);
  assert.ok(failedItems(r).includes('b_orphan_scope 表存在'));
  assert.ok(failedItems(r).includes('b_orphan_scope 为 0 行'), '表不存在时不许把"0 行"当绿');
});

test('vocab 一项计数变了 → 红，并点名哪一项、差多少', () => {
  const after = b2();
  after.vocab[0].cnt = 2;
  const r = compareBaselines(b2(), after);
  const row = r.rows.find((x) => x.item.startsWith('b_vocab 逐'));
  assert.equal(row.ok, false);
  assert.match(row.detail, /org type=fact 应 1 实 2/);
});

test('口径不一致（两种算法）→ state=algo-mismatch（判不了，不是判为坏）/ exit 2', () => {
  const v8 = { userVersion: 8, tables: V8_TABLES, counts: { ...V8_COUNTS } };
  const a = b1({ ...v8, itemsHash: { algo: 'json-lines-sha256/v1', value: 'a'.repeat(64) } });
  const b = b1({ ...v8, itemsHash: { algo: 'legacy-join-sha256/v0', value: 'b'.repeat(64) } });
  const r = compareBaselines(a, b);
  assert.equal(r.state, 'algo-mismatch');
  assert.equal(r.ok, false);
  assert.match(r.rows.find((x) => x.item === '逐条内容指纹').detail, /口径不一致/);
});

test('同算法、值不同 → 不符（exit 1 那条路，别和「口径不一致」混）', () => {
  const v8 = { userVersion: 8, tables: V8_TABLES, counts: { ...V8_COUNTS } };
  const algo = 'legacy-join-sha256/v0';
  const r = compareBaselines(
    b1({ ...v8, itemsHash: { algo, value: 'a'.repeat(64) } }),
    b1({ ...v8, itemsHash: { algo, value: 'b'.repeat(64) } }),
  );
  assert.equal(r.state, 'fail');
  assert.match(r.rows.find((x) => x.item.startsWith('逐条内容指纹')).detail, /→/);
});

test('指纹不是拼串：分隔符落在不同字段 → 指纹必须不同（与昨天 fp bug 同形状）', () => {
  const a = [{ id: 'a', title: 'b\u001fc', state: '', scopeKind: '', scopeId: '', updatedAt: '' }];
  const b = [{ id: 'a', title: 'b', state: '\u001fc', scopeKind: '', scopeId: '', updatedAt: '' }];
  assert.notEqual(itemsMultisetHash(a), itemsMultisetHash(b), 'title 里的分隔符与 state 里的分隔符不许拼出同一串');
});

test('归一化键不是拼串：只有分隔符位置不同的两行 → 键必须不同（撞了就是假绿）', () => {
  const a = normalizeVocabRow({ scopeKind: 'a', scopeId: 'b|c', dim: 'type', value: 'x' });
  const b = normalizeVocabRow({ scopeKind: 'a|b', scopeId: 'c', dim: 'type', value: 'x' });
  assert.notEqual(a.key, b.key, '`a||b|c` 与 `a|b||c` 拼串会撞——JSON 元组不会');
  const c = normalizeVocabRow({ scopeKind: 'a', scopeId: 'b\u0001c', dim: 'type', value: 'x' });
  const d = normalizeVocabRow({ scopeKind: 'a', scopeId: 'b', dim: 'type', value: 'c\u0001x' });
  assert.notEqual(c.key, d.key, '分隔符落在不同字段上也不许撞（昨天指纹 bug 的同一形状）');
  assert.equal(normalizeVocabRow({ scopeKind: 'a', scopeId: 'b|c', dim: 'type', value: 'x' }).key, a.key, '同一行必须稳定同键');
});

test('两种历史 vocab 编码归一成同一个键（org 与 org: 都归 (org, 空)）', () => {
  const a = vocabToMap({ 'org|type|fact': 1, 'org:|type|fact': 1, 'project:gameX|type|fact': 1 });
  const b = vocabToMap([
    { scopeKind: 'org', scopeId: '', dim: 'type', value: 'fact', cnt: 1 },
    { scope: 'org', dim: 'type', value: 'fact', cnt: 1 },
    { scope_kind: 'project', scope_id: 'gameX', dim: 'type', value: 'fact', cnt: 1 },
  ]);
  assert.deepEqual([...a.entries()].sort(), [...b.entries()].sort());
  assert.equal(normalizeVocabKey('org:|type|fact'), normalizeVocabRow({ scopeKind: 'org', scopeId: '', dim: 'type', value: 'fact', cnt: 1 }).key);
});
