import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { write } from '../src/memory.js';
import { itemsMultisetHash, legacyMultisetHash } from '../scripts/verify-shared.mjs';
import { compareBaselines } from '../scripts/compare-baselines.mjs';
import { snapshot, sourceSig } from '../scripts/snapshot-baseline.mjs';

/** 造一个当前版本的临时库：两条条目、两个 scope。 */
function makeDb(dir) {
  const file = join(dir, 'mind-index.db');
  const db = openIndex(file);
  const base = { kind: 'fact', sourceType: 'observed', evidence: '核对过', supports: [], ifWrong: '行为会不同' };
  write(db, { ...base, title: '结论要放前面' });
  write(db, { ...base, title: '美术资源放 assets', scope: 'project:gameX' });
  db.close();
  return file;
}

test('往返一致：采集出来的基准 → 拿它自己比对 → 全绿（同一份数据的自洽）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-snap-rt-'));
  try {
    const p = snapshot(makeDb(dir));
    const r = compareBaselines(p, p);
    assert.equal(r.ok, true, r.rows.filter((x) => !x.ok).map((x) => `${x.item}: ${x.detail}`).join(' | '));
    assert.equal(p.schema, 2);
    assert.equal(p.items.length, 2);
    assert.deepEqual(p.titles.sort(), ['结论要放前面', '美术资源放 assets'].sort());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('只读自证：采完之后源库版本与行数不变（语义量，不看 mtime）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-snap-ro-'));
  try {
    const file = makeDb(dir);
    const before = sourceSig(file);
    const p = snapshot(file);
    assert.equal(sourceSig(file), before, '采集不许改变源库');
    assert.equal(p.userVersion, SCHEMA_VERSION);
    assert.equal(p.counts.b_items, 2);
    assert.equal(p.openMode, 'readonly', '这个库只读打得开，就不该走副本回退');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('历史口径两处实现同值：snapshot 的 DB 侧 == verify-shared 的内存侧复算', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-snap-legacy-'));
  try {
    const p = snapshot(makeDb(dir), { legacy: true });
    assert.equal(p.itemsHashLegacy.value, legacyMultisetHash(p.items),
      '若不等，说明"从库直接算"和"从逐条数据算"漂了——那正是这份代码要防的那类问题');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('指纹与 vocab 归一化都调 verify-shared（不是自己又写一遍）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-snap-shared-'));
  try {
    const file = makeDb(dir);
    const p = snapshot(file);
    assert.equal(p.itemsHash.algo, 'json-lines-sha256/v1', '指纹必须自带算法标识');
    assert.equal(p.itemsHash.value, itemsMultisetHash(p.items), 'itemsHash.value 必须就是共享函数的输出');
    assert.ok(!('itemsHashLegacy' in p), '默认快照里不该有这个键——形状里少一个诱因，比注释有效');
    const pl = snapshot(file, { legacy: true });
    assert.equal(pl.itemsHashLegacy.algo, 'legacy-join-sha256/v0', '--legacy 才输出历史口径');
    assert.notEqual(pl.itemsHashLegacy.value, p.itemsHash.value, '两套算法不同空间，值本就不该相等');
    for (const row of p.vocab) {
      assert.ok('scopeKind' in row && 'scopeId' in row && 'dim' in row && 'value' in row, 'vocab 行已归一成两列');
    }
    assert.ok(p.vocab.some((r) => r.scopeKind === 'project' && r.scopeId === 'gameX'), 'project:gameX 要落在两列上');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
