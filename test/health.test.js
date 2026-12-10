import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openIndex, orphans } from '../src/db.js';
import { write, setState, supersede } from '../src/memory.js';
import { recall } from '../src/recall.js';
import { memoryHealth, duplicateMemoryGroups } from '../src/health.js';

let sequence = 0;

/** 通过真实 write() 造数据；skipDedup 只用于保留体检要诊断的重复/坏边样本。 */
function add(db, over = {}) {
  const n = ++sequence;
  const result = write(db, {
    id: `i_${n}`,
    skipDedup: true,
    kind: 'fact',
    title: `健康检查条目 ${n}`,
    sourceType: 'verified',
    evidence: '逐字证据',
    ifWrong: '判断错误时会改用旧流程',
    supports: [],
    scope: 'org',
    now: 1_000 + n,
    ...over,
  });
  assert.equal(result.ok, true, result.reason);
  return result.id;
}

function fresh(t) {
  const db = openIndex(':memory:');
  t.after(() => {
    try { db.close(); } catch { /* 已在做响亮失败断言的用例会主动关闭 */ }
  });
  return db;
}

test('正常库：summary=ok，live 只含 active/disputed，其余状态完整汇总', (t) => {
  const db = fresh(t);
  add(db, { id: 'i_active' });

  const normal = memoryHealth(db, { now: 10_000 });
  assert.equal(normal.summary.status, 'ok');
  assert.deepEqual(normal.summary, {
    status: 'ok', all: 1, live: 1, active: 1, disputed: 0,
    retired: 0, superseded: 0, duplicates: 0, invalidEdges: 0, orphans: 0,
  });
  assert.equal(normal.derivedFrom.validEdges, 0);
  assert.equal(normal.maturity.evaluated, 0, '无证据条目不进入带证据成熟度统计');

  const retired = add(db, { id: 'i_retired' });
  const superseded = add(db, { id: 'i_superseded' });
  const disputed = add(db, { id: 'i_disputed' });
  assert.equal(setState(db, retired, 'retired').ok, true);
  assert.equal(setState(db, superseded, 'superseded').ok, true);
  assert.equal(setState(db, disputed, 'disputed').ok, true);

  const report = memoryHealth(db, { now: 10_000 });
  assert.deepEqual(report.summary, {
    status: 'attention', all: 4, live: 2, active: 1, disputed: 1,
    retired: 1, superseded: 1, duplicates: 0, invalidEdges: 0, orphans: 0,
  });
  assert.deepEqual(report.disputed, { count: 1, ids: ['i_disputed'] });
});

test('重复检测：trim/lower/去空白，active+disputed 成组，scope/kind/retired 严格隔离', (t) => {
  const db = fresh(t);
  add(db, { id: 'i_later', title: '  Repeat   Title  ', scope: 'project:alpha', now: 30 });
  add(db, { id: 'i_b', title: 'repeat title', scope: 'project:alpha', now: 10 });
  add(db, { id: 'i_a', title: 'REPEAT TITLE', scope: 'project:alpha', now: 10 });
  add(db, { id: 'i_other_scope', title: 'repeat title', scope: 'project:beta', now: 5 });
  add(db, { id: 'i_other_kind', title: 'repeat title', scope: 'project:alpha', kind: 'decision', now: 5 });
  const retired = add(db, { id: 'i_retired', title: 'repeat title', scope: 'project:alpha', now: 1 });
  assert.equal(setState(db, 'i_later', 'disputed').ok, true);
  assert.equal(setState(db, retired, 'retired').ok, true);

  const expected = [{
    scope: 'project:alpha', kind: 'fact', title: 'repeattitle', n: 3,
    ids: ['i_a', 'i_b', 'i_later'],
  }];
  assert.deepEqual(duplicateMemoryGroups(db), expected, '轻量导出的组形状与稳定排序即为健康报告口径');
  const report = memoryHealth(db, { now: 10_000 });
  assert.deepEqual(report.duplicates, { count: 1, groups: expected });
  assert.equal(report.summary.duplicates, 1);
  assert.equal(report.summary.status, 'attention');
});

test('坏 JSON 是明确诊断，不会吞成无证据或健康', (t) => {
  const db = fresh(t);
  add(db, { id: 'i_bad_json' });
  // 真实 write() 会拒绝坏输入；这里只在真实条目落库后注入持久层损坏样本。
  db.prepare("UPDATE b_items SET derived_from = '{' WHERE id = 'i_bad_json'").run();

  const report = memoryHealth(db);
  assert.equal(report.derivedFrom.rows, 1);
  assert.equal(report.derivedFrom.validEdges, 0);
  assert.deepEqual(report.derivedFrom.malformed, { count: 1, ids: ['i_bad_json'] });
  assert.deepEqual(report.derivedFrom.invalid, { count: 1, ids: ['i_bad_json'] });
  assert.equal(report.maturity.evaluated, 0);
  assert.equal(report.summary.status, 'attention');
});

test('证据边：有效边按边计数，缺失/失效/自引用按来源条目去重且跨类不重复算 invalid', (t) => {
  const db = fresh(t);
  add(db, { id: 'i_active_a', outcome: 'success' });
  add(db, { id: 'i_active_b', outcome: 'success' });
  add(db, { id: 'i_inactive_target' });
  assert.equal(setState(db, 'i_inactive_target', 'retired').ok, true);

  add(db, { id: 'i_missing', derivedFrom: ['i_absent', 'i_absent'] });
  add(db, { id: 'i_inactive', derivedFrom: ['i_inactive_target', 'i_inactive_target'] });
  add(db, { id: 'i_self', derivedFrom: ['i_self'] });
  add(db, {
    id: 'i_combo',
    derivedFrom: ['i_combo', 'i_absent', 'i_inactive_target'],
  });
  add(db, {
    id: 'i_valid',
    derivedFrom: ['i_active_a', 'i_active_a', { id: 'i_active_b', polarity: 'supports' }],
  });

  const report = memoryHealth(db);
  assert.equal(report.derivedFrom.rows, 5);
  assert.equal(report.derivedFrom.validEdges, 2);
  assert.deepEqual(report.derivedFrom.missing, { count: 2, ids: ['i_missing', 'i_combo'] });
  assert.deepEqual(report.derivedFrom.inactive, { count: 2, ids: ['i_inactive', 'i_combo'] });
  assert.deepEqual(report.derivedFrom.self, { count: 2, ids: ['i_self', 'i_combo'] });
  assert.deepEqual(report.derivedFrom.invalid, {
    count: 4, ids: ['i_missing', 'i_inactive', 'i_self', 'i_combo'],
  });
  assert.equal(report.summary.invalidEdges, 4, 'combo 同时有三类坏边也只算一个异常来源条目');
  assert.equal(report.summary.status, 'attention');
});

test('带证据 live 条目复用 maturity：concluded/actionable/staleEvidence/refuted 分别统计', (t) => {
  const db = fresh(t);
  add(db, { id: 'i_evidence_a', outcome: 'success' });
  add(db, { id: 'i_evidence_b', outcome: 'success' });
  add(db, {
    id: 'i_concluded',
    derivedFrom: ['i_evidence_a', 'i_evidence_b'],
  });
  add(db, {
    id: 'i_actionable',
    derivedFrom: [
      { id: 'i_evidence_a', polarity: 'supports' },
      { id: 'i_evidence_b', polarity: 'supports' },
    ],
    steps: ['先核对证据', '再执行动作'],
  });
  add(db, { id: 'i_old_evidence', outcome: 'success' });
  assert.equal(setState(db, 'i_old_evidence', 'superseded').ok, true);
  add(db, { id: 'i_stale', derivedFrom: ['i_old_evidence'] });
  add(db, { id: 'i_refuted', outcome: 'failure', derivedFrom: ['i_evidence_a'] });

  const report = memoryHealth(db);
  assert.equal(report.maturity.evaluated, 4, '两条无 derived_from 的证据观察不参与这份统计');
  assert.deepEqual(report.maturity.concluded, { count: 1, ids: ['i_concluded'] });
  assert.deepEqual(report.maturity.actionable, { count: 1, ids: ['i_actionable'] });
  assert.deepEqual(report.maturity.staleEvidence, { count: 1, ids: ['i_stale'] });
  assert.deepEqual(report.maturity.refuted, { count: 1, ids: ['i_refuted'] });
});

test('历史 event 可合法缺 ifWrong：只标诊断，不自动把 summary 判成 attention', (t) => {
  const db = fresh(t);
  add(db, { id: 'i_event', origin: 'event', ifWrong: undefined });
  add(db, { id: 'i_complete' });

  const report = memoryHealth(db);
  assert.equal(report.missingIfWrong.count, 1);
  assert.deepEqual(report.missingIfWrong.ids, ['i_event']);
  assert.equal(report.missingIfWrong.diagnostic, true);
  assert.match(report.missingIfWrong.note, /event/);
  assert.equal(report.summary.status, 'ok');
});

test('staleTools 只认 kind=tool 且 0 < tool_verify_at < now，等于 now 不过期', (t) => {
  const db = fresh(t);
  add(db, { id: 'i_stale_tool', kind: 'tool', toolVerifyAt: 9_999 });
  add(db, { id: 'i_boundary_tool', kind: 'tool', toolVerifyAt: 10_000 });
  add(db, { id: 'i_future_tool', kind: 'tool', toolVerifyAt: 10_001 });
  add(db, { id: 'i_zero_tool', kind: 'tool', toolVerifyAt: 0 });
  add(db, { id: 'i_not_tool', kind: 'fact', toolVerifyAt: 1 });

  const report = memoryHealth(db, { now: 10_000 });
  assert.deepEqual(report.staleTools, { count: 1, ids: ['i_stale_tool'], diagnostic: true });
  assert.equal(report.summary.status, 'ok', 'stale tool 是诊断，不单独触发 attention');
});

test('长期零命中：live + hit_count=0 + created_at<=cutoff，边界包含，召回后不再报', (t) => {
  const db = fresh(t);
  const now = 3_000_000;
  const cutoff = now - 2 * 86_400_000;
  add(db, { id: 'i_boundary', now: cutoff });
  add(db, { id: 'i_recent', now: cutoff + 1 });
  add(db, { id: 'i_hit', now: cutoff - 1 });
  add(db, { id: 'i_retired_zero', now: cutoff - 1 });
  assert.equal(setState(db, 'i_retired_zero', 'retired').ok, true);

  // 通过真实 recall(ids) 命中入口推进 hit_count，不直接伪造计数列。
  const recalled = recall(db, { ids: ['i_hit'] });
  assert.equal(recalled.items.length, 1);

  const report = memoryHealth(db, { now, zeroHitDays: 2 });
  assert.equal(report.zeroHit.cutoff, cutoff);
  assert.equal(report.zeroHit.days, 2);
  assert.deepEqual(report.zeroHit.ids, ['i_boundary']);
  assert.equal(report.zeroHit.count, 1);
  assert.equal(report.zeroHit.diagnostic, true);
  assert.equal(report.summary.status, 'ok', '长期零命中只是诊断，不是自动退役判据');
});

test('orphan 复用 db.js orphans()，保留 scope 数与条目总数并触发 attention', (t) => {
  const db = fresh(t);
  // 前提：岗位目录**扫过一次** —— 没扫过时 b_posts 只是空投影，"查不到"不等于"岗位不存在"，
  // 那时体检把它算成异常就是假的 attention（真库曾因此对 art-p1 挂了 3 条）。
  const mark = (key, value) => db.prepare('INSERT INTO b_evolve(key, value, updated_at) VALUES(?,?,1)').run(key, value);
  mark('posts.scanned', 1);
  mark('posts.dir_missing', 0);
  add(db, { id: 'i_orphan_a', scope: 'post:missing-card' });
  add(db, { id: 'i_orphan_b', scope: 'post:missing-card' });

  const source = orphans(db);
  assert.deepEqual(source, [{ kind: 'post', id: 'missing-card', n: 2 }]);
  const report = memoryHealth(db);
  assert.equal(report.orphans.count, 1);
  assert.equal(report.orphans.items, 2);
  assert.deepEqual(report.orphans.scopes, source);
  assert.equal(report.summary.orphans, 1);
  assert.equal(report.summary.status, 'attention');
});

test('lossless JSON 与有界数组：25 组只返回 20 组，组内和每类 ids 均不超过 20', (t) => {
  const db = fresh(t);
  for (let i = 0; i < 25; i += 1) {
    for (let copy = 0; copy < 2; copy += 1) {
      add(db, {
        id: `i_dup_${i}_${copy}`,
        title: `重复组 ${i}`,
        origin: 'event',
        ifWrong: undefined,
        now: i * 2 + copy,
      });
    }
  }

  const report = memoryHealth(db);
  assert.equal(report.duplicates.count, 25);
  assert.equal(report.duplicates.groups.length, 20);
  assert.equal(report.duplicates.groups[0].n, 2);
  assert.equal(report.missingIfWrong.count, 50);
  assert.equal(report.missingIfWrong.ids.length, 20);
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report, 'JSON 往返不得丢字段、出现 BigInt/undefined/NaN');
});

test('correct 的 supersedes 关系不会被体检误判为失效证据', (t) => {
  const db = fresh(t);
  const oldId = add(db, { id: 'i_old_fact' });
  const replacement = supersede(db, oldId, {
    kind: 'fact', title: '部署预检文档已恢复', sourceType: 'verified',
    evidence: '文档存在', ifWrong: '会误导部署流程',
  });
  assert.equal(replacement.ok, true, replacement.reason);
  const report = memoryHealth(db);
  assert.equal(report.summary.invalidEdges, 0);
  assert.equal(report.maturity.staleEvidence.count, 0);
  assert.ok(db.prepare("SELECT 1 AS ok FROM b_edges WHERE from_id = ? AND to_id = ? AND kind = 'supersedes'").get(oldId, replacement.id));
});

test('文件只读：体检前后数据库文件 size 与 mtime 均不变', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-health-'));
  const path = join(dir, 'index.db');
  const db = openIndex(path);
  t.after(() => {
    try { db.close(); } catch { /* 不影响已经完成的只读断言 */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* Windows 临时目录清理尽力而为 */ }
  });
  add(db, { id: 'i_file' });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

  const before = statSync(path);
  const report = memoryHealth(db, { now: 10_000 });
  const after = statSync(path);

  assert.equal(report.summary.all, 1);
  assert.equal(after.size, before.size, '体检不得改数据库文件大小');
  assert.equal(after.mtimeMs, before.mtimeMs, '体检不得改数据库文件 mtime');
});

test('底层查询异常响亮失败，不返回伪装成健康的报告', (t) => {
  const db = fresh(t);
  add(db, { id: 'i_before_error' });
  db.exec('DROP TABLE b_orphan_scope');
  assert.throws(() => memoryHealth(db), /b_orphan_scope/);
});
