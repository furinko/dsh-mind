import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { write } from '../src/memory.js';
import { itemsMultisetHash, legacyMultisetHash } from '../scripts/verify-shared.mjs';
import { compareBaselines } from '../scripts/compare-baselines.mjs';
import { snapshot, sourceSig } from '../scripts/snapshot-baseline.mjs';
import { createTempDir, withTempRoot } from './helpers/temp-dir.js';

const REPO_DIR = fileURLToPath(new URL('..', import.meta.url));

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
  const dir = createTempDir('mind-snap-rt-');
  const p = snapshot(makeDb(dir));
  const r = compareBaselines(p, p);
  assert.equal(r.ok, true, r.rows.filter((x) => !x.ok).map((x) => `${x.item}: ${x.detail}`).join(' | '));
  assert.equal(p.schema, 2);
  assert.equal(p.items.length, 2);
  assert.deepEqual(p.titles.sort(), ['结论要放前面', '美术资源放 assets'].sort());
});

test('只读自证：采完之后源库版本与行数不变（语义量，不看 mtime）', () => {
  const dir = createTempDir('mind-snap-ro-');
  const file = makeDb(dir);
  const before = sourceSig(file);
  const p = snapshot(file);
  assert.equal(sourceSig(file), before, '采集不许改变源库');
  assert.equal(p.userVersion, SCHEMA_VERSION);
  assert.equal(p.counts.b_items, 2);
  assert.equal(p.openMode, 'readonly', '这个库只读打得开，就不该走副本回退');
});

test('历史口径两处实现同值：snapshot 的 DB 侧 == verify-shared 的内存侧复算', () => {
  const dir = createTempDir('mind-snap-legacy-');
  const p = snapshot(makeDb(dir), { legacy: true });
  assert.equal(p.itemsHashLegacy.value, legacyMultisetHash(p.items),
    '若不等，说明"从库直接算"和"从逐条数据算"漂了——那正是这份代码要防的那类问题');
});

test('指纹与 vocab 归一化都调 verify-shared（不是自己又写一遍）', () => {
  const dir = createTempDir('mind-snap-shared-');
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
});

function snapshotDirs(root) {
  return readdirSync(root).filter((name) => name.startsWith('mind-snapshot-'));
}

/**
 * 隔离副本：复制生产脚本与依赖，仅把 openSource 里第一次只读打开改成必然抛错，用来强制走 copy 回退。
 * 不改仓库里的生产代码，也不为了测试改生产行为。
 */
function writeForcedCopyFixture(root) {
  const fixture = join(root, 'fixture');
  mkdirSync(join(fixture, 'scripts'), { recursive: true });
  for (const file of ['snapshot-baseline.mjs', 'verify-shared.mjs', 'mind-paths.mjs']) {
    cpSync(join(REPO_DIR, 'scripts', file), join(fixture, 'scripts', file));
  }
  cpSync(join(REPO_DIR, 'src'), join(fixture, 'src'), { recursive: true });
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  const script = join(fixture, 'scripts', 'snapshot-baseline.mjs');
  const source = readFileSync(script, 'utf8');
  const anchor = '    db = new DatabaseSync(dbPath, { readOnly: true });';
  const index = source.indexOf(anchor);
  if (index === -1) throw new Error('夹具锚点不存在：生产脚本的只读打开写法变了，请同步更新测试夹具');
  const patched = `${source.slice(0, index)}    throw new Error('INJECTED_READONLY_OPEN_FAILURE');${source.slice(index + anchor.length)}`;
  writeFileSync(script, patched, 'utf8');
  return script;
}

test('只读路径不创建 mind-snapshot-* 临时目录', async () => {
  await withTempRoot('mind-snap-wrap-ro-', (root) => {
    const srcDir = join(root, 'src');
    mkdirSync(srcDir);
    const file = makeDb(srcDir);
    const p = snapshot(file);
    assert.equal(p.openMode, 'readonly');
    assert.equal(p.openNote, '');
    assert.equal(p.items.length, 2);
    assert.deepEqual(snapshotDirs(root), [], '只读路径不应创建 mind-snapshot-* 临时目录');
  });
});

test('copy 回退成功：副本采集返回形态不变，关闭句柄后删除 mind-snapshot-*', async () => {
  await withTempRoot('mind-snap-wrap-copy-ok-', async (root) => {
    const srcDir = join(root, 'src');
    mkdirSync(srcDir);
    const file = makeDb(srcDir);
    const script = writeForcedCopyFixture(root);
    const { snapshot: snapshotViaCopy } = await import(pathToFileURL(script).href);
    const p = snapshotViaCopy(file);
    assert.equal(p.openMode, 'copy');
    assert.match(p.openNote, /^源库只读打不开\(INJECTED_READONLY_OPEN_FAILURE\)，改用副本；integrity=ok$/);
    assert.equal(p.schema, 2);
    assert.equal(p.source, file);
    assert.equal(p.items.length, 2);
    assert.equal(p.counts.b_items, 2);
    assert.equal(p.itemsHash.value, itemsMultisetHash(p.items));
    assert.deepEqual(p.titles.sort(), ['结论要放前面', '美术资源放 assets'].sort());
    assert.equal('dir' in p, false, '返回形态保持原样，不暴露内部临时目录字段');
    assert.deepEqual(snapshotDirs(root), [], 'copy 采集成功后必须删除 mind-snapshot-* 副本目录');
  });
});

test('copy 回退失败：复制/打开/integrity/采集体抛错都不残留 mind-snapshot-*', async () => {
  await withTempRoot('mind-snap-wrap-copy-fail-', async (root) => {
    const srcDir = join(root, 'src');
    mkdirSync(srcDir);
    const script = writeForcedCopyFixture(root);
    const { snapshot: snapshotViaCopy } = await import(pathToFileURL(script).href);

    const cases = [];
    const dirAsDb = join(srcDir, 'as-dir');
    mkdirSync(dirAsDb);
    cases.push(['复制阶段失败（源路径是目录）', dirAsDb, (error) => typeof error?.code === 'string' && error.code.length > 0]);

    const garbage = join(srcDir, 'garbage.db');
    writeFileSync(garbage, 'not a sqlite database at all', 'utf8');
    cases.push(['打开副本失败（不是数据库）', garbage, /file is not a database/]);

    const good = join(srcDir, 'good.db');
    const goodDb = new DatabaseSync(good);
    goodDb.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1);');
    goodDb.close();
    const truncated = join(srcDir, 'truncated.db');
    writeFileSync(truncated, readFileSync(good).subarray(0, 100));
    cases.push(['integrity_check 失败（数据库镜像损坏）', truncated, /database disk image is malformed/]);

    const minimal = join(srcDir, 'minimal.db');
    const minimalDb = new DatabaseSync(minimal);
    minimalDb.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1);');
    minimalDb.close();
    cases.push(['copy 打开且 integrity=ok 后采集体抛错', minimal, /no such table: b_items/]);

    for (const [label, target, expected] of cases) {
      assert.throws(() => snapshotViaCopy(target), expected, label);
      assert.deepEqual(snapshotDirs(root), [], `${label}：失败后不得残留 mind-snapshot-* 目录`);
    }
    assert.equal(existsSync(srcDir), true, '源目录本身不能被清理逻辑误删');
  });
});
