import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write, setState, supersede } from '../src/memory.js';
import { recall } from '../src/recall.js';
import { memoryHealth } from '../src/health.js';
import { maturity } from '../src/maturity.js';

const fresh = () => openIndex(':memory:');
const base = (over = {}) => ({
  kind: 'fact',
  title: '订单归档保留九十天',
  sourceType: 'verified',
  evidence: '核对归档配置',
  ifWrong: '我会把归档周期写成三十天',
  supports: [],
  ...over,
});

function observe(db, title, extra = {}) {
  const r = write(db, base({ title, evidence: `核对${title}`, ...extra }));
  assert.equal(r.ok, true, r.reason);
  return r.id;
}

const stageOf = (db, id) => recall(db, { ids: [id] }).items[0];
const maturityOf = (db, id) => {
  const row = db.prepare('SELECT * FROM b_items WHERE id = ?').get(id);
  return maturity(row, (source) =>
    db.prepare('SELECT state, outcome FROM b_items WHERE id = ?').get(source));
};
const activeCount = (db) =>
  db.prepare("SELECT COUNT(*) AS n FROM b_items WHERE state = 'active'").get().n;

test('M2：同源重复边只计一票，两条独立来源才升级', () => {
  const db = fresh();
  const a = observe(db, '灰度发布降低回滚概率', { outcome: 'success' });
  const b = observe(db, '灰度发布提前暴露告警', { outcome: 'success' });

  const link = { id: a, polarity: 'supports' };
  const dup = write(db, base({
    title: '灰度发布是回滚风险正解',
    evidence: '两条观察支持灰度',
    derivedFrom: [link, link],
  }));
  assert.equal(dup.ok, true, dup.reason);
  assert.equal(stageOf(db, dup.id).stage, 'observed', '同一来源重复引用不能凑成两票');
  assert.equal(maturityOf(db, dup.id).because, 'insufficient');

  const legacy = write(db, base({
    title: '灰度发布旧格式重复边',
    evidence: '旧格式两条边',
    derivedFrom: [a, a],
  }));
  assert.equal(legacy.ok, true, legacy.reason);
  assert.equal(stageOf(db, legacy.id).stage, 'observed', '历史字符串重复边同样只算一个来源');

  const ok = write(db, base({
    title: '两条独立观察支持灰度',
    evidence: '两条独立观察',
    derivedFrom: [a, b].map((id) => ({ id, polarity: 'supports' })),
  }));
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(stageOf(db, ok.id).stage, 'concluded', '两条独立来源正常升级');
  db.close();
});

test('M2：历史同源正反边保留反对并按一个来源计票', () => {
  const db = fresh();
  const a = observe(db, '历史数据观察甲', { outcome: 'success' });
  const b = observe(db, '历史数据观察乙', { outcome: 'success' });
  const c = observe(db, '历史数据观察丙', { outcome: 'success' });
  const conclusion = write(db, base({
    title: '历史混合边结论',
    evidence: '历史混合边',
    derivedFrom: [{ id: a, polarity: 'supports' }, { id: b, polarity: 'supports' }],
  }));
  assert.equal(conclusion.ok, true, conclusion.reason);
  assert.equal(stageOf(db, conclusion.id).stage, 'concluded');

  // 模拟旧版本留下的同一来源正反两条边；新写入已拒绝这种输入。
  db.prepare('UPDATE b_items SET derived_from = ? WHERE id = ?').run(JSON.stringify([
    { id: a, polarity: 'supports' },
    { id: a, polarity: 'refutes' },
    { id: b, polarity: 'supports' },
    { id: c, polarity: 'supports' },
  ]), conclusion.id);
  const hit = stageOf(db, conclusion.id);
  assert.equal(hit.stage, 'observed', '同一来源不能既当支持又当反对来凑净值');
  assert.equal(maturityOf(db, conclusion.id).because, 'refuted', '历史反对边必须保留并计入');
  db.close();
});

test('M2：体检有效边与计票同口径，按来源去重', () => {
  const db = fresh();
  const a = observe(db, '健康口径观察甲', { outcome: 'success' });
  const b = observe(db, '健康口径观察乙', { outcome: 'success' });
  const conclusion = write(db, base({
    title: '健康口径结论',
    evidence: '健康口径证据',
    derivedFrom: [
      { id: a, polarity: 'supports' },
      { id: b, polarity: 'supports' },
    ],
  }));
  assert.equal(conclusion.ok, true, conclusion.reason);
  db.prepare('UPDATE b_items SET derived_from = ? WHERE id = ?').run(JSON.stringify([
    { id: a, polarity: 'supports' },
    { id: a, polarity: 'refutes' },
    { id: b, polarity: 'supports' },
  ]), conclusion.id);
  const report = memoryHealth(db);
  assert.equal(report.derivedFrom.validEdges, 2, '同一来源的重复或冲突边只算一条有效边');
  db.close();
});

test('M2：同源矛盾方向写入被明确拒绝，不落库不改旧行', () => {
  const db = fresh();
  const a = observe(db, '矛盾方向观察甲', { outcome: 'success' });
  const b = observe(db, '矛盾方向观察乙', { outcome: 'success' });
  const before = db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n;
  const rivals = [
    { id: a, polarity: 'supports' },
    { id: a, polarity: 'refutes' },
  ];

  const bad = write(db, base({
    title: '同源矛盾方向结论',
    evidence: '同源边方向矛盾',
    derivedFrom: rivals,
  }));
  assert.equal(bad.ok, false);
  assert.equal(bad.action, 'rejected');
  assert.match(bad.reason, /矛盾方向/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, before, '被拒不得落库');

  const badEdit = supersede(db, b, base({
    title: '矛盾方向更正',
    evidence: '更正方向矛盾',
    derivedFrom: rivals,
  }));
  assert.equal(badEdit.ok, false);
  assert.equal(badEdit.action, 'rejected');
  assert.match(badEdit.reason, /矛盾方向/);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(b).state, 'active');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, before);
  db.close();
});

test('M2：已有条目合并新边时同源矛盾方向也拒绝，原行逐字段不变', () => {
  const db = fresh();
  const a = observe(db, '合并分支观察甲', { outcome: 'success' });
  const first = write(db, base({
    title: '合并冲突结论',
    evidence: '合并分支证据',
    derivedFrom: [{ id: a, polarity: 'supports' }],
  }));
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.action, 'added');
  const before = { ...db.prepare('SELECT * FROM b_items WHERE id = ?').get(first.id) };

  const rival = write(db, base({
    title: '合并冲突结论',
    evidence: '合并分支证据',
    derivedFrom: [{ id: a, polarity: 'refutes' }],
  }));
  assert.equal(rival.ok, false, '跨两次写入的相反方向不能被合并吞掉');
  assert.equal(rival.action, 'conflict');
  assert.match(rival.reason, /矛盾方向/);
  assert.deepEqual({ ...db.prepare('SELECT * FROM b_items WHERE id = ?').get(first.id) }, before,
    '冲突不得修改已有条目');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 2);

  const same = write(db, base({
    title: '同向重复合并结论',
    evidence: '同向重复合并证据',
    derivedFrom: [{ id: a, polarity: 'supports' }],
  }));
  assert.equal(same.ok, true, same.reason);
  const repeat = write(db, base({
    title: '同向重复合并结论',
    evidence: '同向重复合并证据',
    derivedFrom: [{ id: a, polarity: 'supports' }],
  }));
  assert.equal(repeat.ok, true, repeat.reason);
  assert.equal(repeat.action, 'merged');
  assert.equal(stageOf(db, same.id).stage, 'observed', '合并进来的同源同向边仍只计一票');
  db.close();
});

test('M2：观察转 failure 后显式支持改为反对并自动降级', () => {
  const db = fresh();
  const a = observe(db, '流程观察甲');
  const b = observe(db, '流程观察乙', { outcome: 'success' });
  const conclusion = write(db, base({
    title: '流程结论依赖两份观察',
    evidence: '流程观察支持结论',
    derivedFrom: [
      { id: a, polarity: 'supports' },
      { id: b, polarity: 'supports' },
    ],
  }));
  assert.equal(conclusion.ok, true, conclusion.reason);
  assert.equal(stageOf(db, conclusion.id).stage, 'concluded');

  const negative = write(db, base({
    title: '流程观察甲',
    evidence: '核对流程观察甲',
    outcome: 'failure',
  }));
  assert.equal(negative.ok, true, negative.reason);
  assert.equal(negative.id, a, '同标题观察应合并到原观察');
  assert.equal(db.prepare('SELECT outcome FROM b_items WHERE id = ?').get(a).outcome, 'failure');
  const hit = stageOf(db, conclusion.id);
  assert.equal(hit.stage, 'observed', '显式支持边不能压过观察的 failure');
  assert.equal(maturityOf(db, conclusion.id).because, 'refuted');

  const c = observe(db, '流程观察丙', { outcome: 'success' });
  const d = observe(db, '流程观察丁', { outcome: 'success' });
  const mixed = write(db, base({
    title: '明确反对证据仍计票',
    evidence: '一份支持一份反对',
    derivedFrom: [
      { id: c, polarity: 'supports' },
      { id: d, polarity: 'refutes' },
    ],
  }));
  assert.equal(mixed.ok, true, mixed.reason);
  assert.equal(maturityOf(db, mixed.id).because, 'refuted', '显式反对证据不能被丢弃');
  assert.equal(stageOf(db, mixed.id).stage, 'observed');
  db.close();
});

test('M3：更正继承 pinned，普通写入仍默认不置顶', () => {
  const db = fresh();
  const pinned = observe(db, '重要对账约定', { pinned: true });
  const edit = supersede(db, pinned, {
    kind: 'fact',
    title: '对账改为每周周二',
    sourceType: 'verified',
    evidence: '对账计划有变',
  });
  assert.equal(edit.ok, true, edit.reason);
  const row = db.prepare('SELECT pinned, state FROM b_items WHERE id = ?').get(edit.id);
  assert.deepEqual({ ...row }, { pinned: 1, state: 'active' });

  const unpinned = observe(db, '普通对账约定');
  const edit2 = supersede(db, unpinned, {
    kind: 'fact',
    title: '普通对账改为每周周三',
    sourceType: 'verified',
    evidence: '普通计划调整',
  });
  assert.equal(edit2.ok, true, edit2.reason);
  assert.equal(db.prepare('SELECT pinned FROM b_items WHERE id = ?').get(edit2.id).pinned, 0);

  const normal = observe(db, '新写入的普通约定');
  assert.equal(db.prepare('SELECT pinned FROM b_items WHERE id = ?').get(normal).pinned, 0);
  db.close();
});

test('M3：supersede 不更改连接预设的 busy_timeout', () => {
  const db = fresh();
  const old = observe(db, '超时设置保持不变的旧约定');
  db.exec('PRAGMA busy_timeout = 2500');
  const preset = db.prepare('PRAGMA busy_timeout').get().timeout;
  const res = supersede(db, old, {
    kind: 'fact',
    title: '超时设置保持不变的新约定',
    sourceType: 'verified',
    evidence: '核对超时设置',
  });
  assert.equal(res.ok, true, res.reason);
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, preset,
    'supersede 不得改动共享连接上用户预设的锁等待策略');
  db.close();
});

test('M3：相同更正重试幂等，不新增活跃分叉', () => {
  const db = fresh();
  const old = observe(db, '每月开销上限五百元', { pinned: true });
  const patch = {
    kind: 'fact',
    title: '每月开销上限六百元',
    sourceType: 'verified',
    evidence: '新结论',
  };
  const first = supersede(db, old, patch);
  assert.equal(first.ok, true, first.reason);

  const second = supersede(db, old, patch);
  assert.equal(second.ok, true, second.reason);
  assert.equal(second.id, first.id, '相同更正重试必须返回既有后继');
  assert.equal(second.action, 'exists');

  const rows = db.prepare('SELECT id, state, pinned FROM b_items ORDER BY created_at, id').all();
  assert.equal(rows.length, 2, '重试不能新增行');
  assert.equal(activeCount(db), 1, '不能留下两条活跃分叉');
  assert.equal(rows.find((r) => r.id === first.id).pinned, 1, '重试后仍继承置顶');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_edges WHERE kind = 'supersedes'").get().n, 1);
  assert.equal(stageOf(db, first.id).title, '每月开销上限六百元');
  db.close();
});

test('M3：disputed 争议条目仍可人工更正，重试同样幂等不分叉', () => {
  const db = fresh();
  const old = observe(db, '存在争议的对账约定');
  assert.equal(setState(db, old, 'disputed').ok, true);
  const patch = {
    kind: 'fact',
    title: '争议澄清后的对账约定',
    sourceType: 'verified',
    evidence: '人工复核后的结论',
  };
  const first = supersede(db, old, patch);
  assert.equal(first.ok, true, first.reason);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(old).state, 'superseded');

  const second = supersede(db, old, patch);
  assert.equal(second.ok, true, second.reason);
  assert.equal(second.id, first.id, '争议条目更正重试返回既有后继');
  assert.equal(second.action, 'exists');
  assert.equal(activeCount(db), 1, '不得留下活跃分叉');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_edges WHERE kind = 'supersedes'").get().n, 1);
  db.close();
});

test('M3：竞争更正明确冲突，不修改既有后继', () => {
  const db = fresh();
  const old = observe(db, '发布窗口为每周周三');
  const patch = {
    kind: 'fact',
    title: '发布窗口为每周周四',
    sourceType: 'verified',
    evidence: '发布安排更新',
    body: '每周四晚发布',
  };
  const first = supersede(db, old, patch);
  assert.equal(first.ok, true, first.reason);
  const before = { ...db.prepare('SELECT * FROM b_items WHERE id = ?').get(first.id) };

  const rival = supersede(db, old, { ...patch, title: '发布窗口为每周周五' });
  assert.equal(rival.ok, false);
  assert.equal(rival.action, 'conflict');
  assert.match(rival.reason, /竞争|已被更正/);
  assert.deepEqual({ ...db.prepare('SELECT * FROM b_items WHERE id = ?').get(first.id) }, before,
    '冲突不得修改既有后继');

  const rivalBody = supersede(db, old, { ...patch, body: '每周四中午发布' });
  assert.equal(rivalBody.ok, false);
  assert.equal(rivalBody.action, 'conflict');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 2);
  assert.equal(activeCount(db), 1);

  const orphan = observe(db, '已退役的旧发布规则');
  setState(db, orphan, 'superseded');
  const missing = supersede(db, orphan, {
    kind: 'fact',
    title: '新发布规则',
    sourceType: 'verified',
    evidence: '规则更新',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.action, 'conflict', '没有既有活跃后继时也明确冲突');
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(orphan).state, 'superseded');

  const retired = observe(db, '已经退役的旧约定');
  assert.equal(setState(db, retired, 'retired').ok, true);
  const countBefore = db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n;
  const revived = supersede(db, retired, {
    kind: 'fact',
    title: '试图复活的旧约定',
    sourceType: 'verified',
    evidence: '退役后更正输入',
  });
  assert.equal(revived.ok, false);
  assert.equal(revived.action, 'conflict');
  assert.match(revived.reason, /退役/);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(retired).state, 'retired');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, countBefore,
    '拒绝对已退役旧条的更正，不得复活或新增行');
  db.close();
});
