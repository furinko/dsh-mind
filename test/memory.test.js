import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write, setState, supersede, KINDS, SOURCE_TYPES } from '../src/memory.js';
import { recall } from '../src/recall.js';

const fresh = () => openIndex(':memory:');

/** 最小合法输入；各测试只覆盖自己那一项。 */
const base = (over = {}) => ({
  kind: 'fact',
  title: '项目 gameX 用 pnpm 管理依赖',
  sourceType: 'verified',
  evidence: '用 pnpm，不用 npm',
  ifWrong: '我就会去跑 npm install，装错依赖',
  supports: [],
  ...over,
});

test('校验①：title 超过 60 字被拒', () => {
  const db = fresh();
  const r = write(db, base({ title: '认'.repeat(61) }));
  assert.equal(r.ok, false);
  assert.equal(r.action, 'rejected');
  assert.match(r.reason, /60/);
  assert.equal(write(db, base({ title: '认'.repeat(60) })).ok, true, '正好 60 字应通过');
  db.close();
});

test('校验②：title 含指代词被拒（不自包含）', () => {
  const db = fresh();
  for (const t of ['这个用 pnpm 管理依赖', '它在 assets 目录下', '刚才说的部署方式']) {
    const r = write(db, base({ title: t }));
    assert.equal(r.ok, false, `${t} 应被拒`);
    assert.match(r.reason, /指代/);
  }
  db.close();
});

test('校验③：evidence 为空被拒', () => {
  const db = fresh();
  for (const e of ['', '   ']) {
    const r = write(db, base({ evidence: e }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /evidence/);
  }
  db.close();
});

test('校验③：evidence 超 50 字被拒，但 sourceRef 不受此限', () => {
  const db = fresh();
  const tooLong = write(db, base({ evidence: 'x'.repeat(51) }));
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.reason, /50/);

  const ref = '<repo>/docs/memory-spec.md#L120-L180';
  const ok = write(db, base({ evidence: '核对过 spec 正文', sourceRef: ref }));
  assert.equal(ok.ok, true, 'sourceRef 可以超过 50 字');
  const row = db.prepare('SELECT source_ref FROM b_items WHERE id = ?').get(ok.id);
  assert.equal(row.source_ref, ref);
  db.close();
});

test('校验④：kind / sourceType 不在枚举被拒', () => {
  const db = fresh();
  const badKind = write(db, base({ kind: 'belief' }));
  assert.equal(badKind.ok, false);
  assert.match(badKind.reason, /kind/);

  const badSource = write(db, base({ sourceType: 'guess' }));
  assert.equal(badSource.ok, false);
  assert.match(badSource.reason, /sourceType/);

  assert.deepEqual(KINDS, ['fact', 'preference', 'decision', 'lesson', 'method', 'tool']);
  assert.deepEqual(SOURCE_TYPES, ['verified', 'user-stated', 'observed', 'external', 'inferred', 'imported']);
  db.close();
});

test('校验⑥：supports 缺失被拒，空数组可以通过', () => {
  const db = fresh();
  const noSupports = base();
  delete noSupports.supports;
  const r = write(db, noSupports);
  assert.equal(r.ok, false);
  assert.match(r.reason, /supports/);

  const empty = write(db, base({ supports: [] }));
  assert.equal(empty.ok, true, '空数组=明确不服务任何任务，应通过');
  assert.equal(empty.action, 'added');
  db.close();
});

test('trust 由 sourceType 推导：verified→A / user-stated→B / external·inferred·imported→C', () => {
  const db = fresh();
  const expected = {
    verified: 'A',
    'user-stated': 'B',
    observed: 'B',
    external: 'C',
    inferred: 'C',
    imported: 'C',
  };
  for (const [src, trust] of Object.entries(expected)) {
    const r = write(db, base({ title: `信任档位 ${src} 的条目`, sourceType: src }));
    assert.equal(r.ok, true, `${src} 应可写入`);
    assert.equal(r.trust, trust, `${src} 应推导为 ${trust}`);
    const row = db.prepare('SELECT trust FROM b_items WHERE id = ?').get(r.id);
    assert.equal(row.trust, trust, '落库的 trust 也要一致');
  }
  db.close();
});

test('几乎逐字重复走 merged，不新增行', () => {
  const db = fresh();
  const first = write(db, base());
  const again = write(db, base());
  assert.equal(first.action, 'added');
  assert.equal(again.action, 'merged');
  assert.equal(again.id, first.id, 'merged 应指回原条目');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1);
  db.close();
});

test('查重按 scope 与 kind 隔离：跨项目同标题各自保留完整字段', () => {
  const db = fresh();
  const title = '跨项目同标题的发布纪律';
  const alpha = write(db, base({
    title, scope: 'project:alpha', evidence: '项目甲的原始证据',
    sourceRef: 'alpha/release.md', pinned: true, supports: ['task-alpha'],
  }));
  const beta = write(db, base({
    title, scope: 'project:beta', evidence: '项目乙的原始证据',
    sourceRef: 'beta/release.md', pinned: false, supports: ['task-beta'],
  }));
  const otherKind = write(db, base({ title, scope: 'project:alpha', kind: 'decision' }));

  assert.equal(alpha.action, 'added');
  assert.equal(beta.action, 'added', '另一个 project 不能 merged 到项目甲');
  assert.equal(otherKind.action, 'added', '同 scope 但不同 kind 也是不同内容类别');
  assert.notEqual(alpha.id, beta.id);
  assert.notEqual(alpha.id, otherKind.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 3);

  const alphaRow = db.prepare('SELECT * FROM b_items WHERE id = ?').get(alpha.id);
  const betaRow = db.prepare('SELECT * FROM b_items WHERE id = ?').get(beta.id);
  assert.deepEqual(
    { scope: scopeOf(alphaRow), evidence: alphaRow.evidence, sourceRef: alphaRow.source_ref, pinned: alphaRow.pinned, supports: JSON.parse(alphaRow.supports) },
    { scope: 'project:alpha', evidence: '项目甲的原始证据', sourceRef: 'alpha/release.md', pinned: 1, supports: ['task-alpha'] },
  );
  assert.deepEqual(
    { scope: scopeOf(betaRow), evidence: betaRow.evidence, sourceRef: betaRow.source_ref, pinned: betaRow.pinned, supports: JSON.parse(betaRow.supports) },
    { scope: 'project:beta', evidence: '项目乙的原始证据', sourceRef: 'beta/release.md', pinned: 0, supports: ['task-beta'] },
  );
  db.close();
});

test('同 scope 安全重复合并：supports/derivedFrom 取并集，pinned 置位，重放不增重', () => {
  const db = fresh();
  const scope = 'project:alpha';
  const first = write(db, base({
    scope, sourceRef: 'cmd:verify', pinned: false, outcome: 'success',
    supports: ['task-alpha'], derivedFrom: [{ id: 'i_a', polarity: 'supports' }],
  }));
  const enriched = base({
    scope, sourceRef: 'cmd:verify', pinned: true, outcome: 'success',
    supports: ['task-alpha', 'task-beta'],
    derivedFrom: [
      { id: 'i_a', polarity: 'supports' },
      { id: 'i_b', polarity: 'supports' },
    ],
  });
  const second = write(db, enriched);
  const replay = write(db, enriched);

  assert.equal(second.action, 'merged');
  assert.equal(second.id, first.id);
  assert.equal(replay.action, 'merged', '带新证据边也要查重，不能每次新增');
  assert.equal(replay.id, first.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1);

  const row = db.prepare('SELECT * FROM b_items WHERE id = ?').get(first.id);
  assert.equal(row.evidence, base().evidence);
  assert.equal(row.source_ref, 'cmd:verify');
  assert.equal(row.if_wrong, base().ifWrong);
  assert.equal(row.outcome, 'success');
  assert.equal(row.pinned, 1);
  assert.deepEqual(JSON.parse(row.supports), ['task-alpha', 'task-beta']);
  assert.deepEqual(JSON.parse(row.derived_from), [
    { id: 'i_a', polarity: 'supports' },
    { id: 'i_b', polarity: 'supports' },
  ], '重复提交不得重复添加同一条证据边');

  // 缺省可选字段与空数组都不是“清除”指令；合并不得抹掉已有内容。
  const withoutOptionals = write(db, base({ scope, supports: [], derivedFrom: [] }));
  assert.equal(withoutOptionals.action, 'merged');
  const preserved = db.prepare('SELECT * FROM b_items WHERE id = ?').get(first.id);
  assert.equal(preserved.source_ref, 'cmd:verify');
  assert.equal(preserved.outcome, 'success');
  assert.equal(preserved.pinned, 1);
  assert.deepEqual(JSON.parse(preserved.supports), ['task-alpha', 'task-beta']);
  assert.deepEqual(JSON.parse(preserved.derived_from), JSON.parse(row.derived_from));
  db.close();
});

test('同 scope 重复项的标量值冲突时明确 conflict，原行逐字段不变', () => {
  const cases = [
    ['evidence', '第一份原始证据', '第二份不同证据'],
    ['sourceRef', 'docs/first.md', 'docs/second.md'],
    ['ifWrong', '错误时会先跑旧命令', '错误时会先跑新命令'],
    ['outcome', 'success', 'failure'],
  ];
  for (const [field, beforeValue, afterValue] of cases) {
    const db = fresh();
    const first = write(db, base({ scope: 'project:alpha', [field]: beforeValue }));
    const before = { ...db.prepare('SELECT * FROM b_items WHERE id = ?').get(first.id) };
    const result = write(db, base({ scope: 'project:alpha', [field]: afterValue }));
    assert.equal(result.ok, false, `${field} 双方都有不同值时不许假装 merged`);
    assert.equal(result.action, 'conflict');
    assert.equal(result.id, first.id);
    assert.match(result.reason, new RegExp(field));
    const after = { ...db.prepare('SELECT * FROM b_items WHERE id = ?').get(first.id) };
    assert.deepEqual(after, before, `${field} 冲突不能留下部分更新`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1);
    db.close();
  }
});

function scopeOf(row) {
  return row.scope_kind === 'org' ? 'org' : `${row.scope_kind}:${row.scope_id}`;
}

test('supersede：旧条转 superseded，证据与取代关系分离', () => {
  const db = fresh();
  const old = write(db, base());
  const res = supersede(db, old.id, {
    kind: 'fact',
    title: '项目 gameX 改用 npm 管理依赖',
    sourceType: 'verified',
    evidence: '核对 package.json 后确认',
    ifWrong: '我就会继续用 pnpm，脚本跑不起来',
  });
  assert.equal(res.ok, true);
  assert.equal(res.superseded, old.id);

  const oldRow = db.prepare('SELECT state FROM b_items WHERE id = ?').get(old.id);
  assert.equal(oldRow.state, 'superseded', '旧条不删除，只转状态');

  const newRow = db.prepare('SELECT derived_from, supports FROM b_items WHERE id = ?').get(res.id);
  assert.deepEqual(JSON.parse(newRow.derived_from), [], '取代关系不能冒充证据');
  assert.deepEqual(JSON.parse(newRow.supports), [], 'supports 应从旧条继承');
  const edge = db.prepare("SELECT from_id, to_id FROM b_edges WHERE from_id = ? AND to_id = ? AND kind = 'supersedes'").get(old.id, res.id);
  assert.ok(edge, '旧条与新条必须有独立的 supersedes 图边');
  db.close();
});

test('supersede 同标题也必须新建活跃行，不能 merged 回旧行再一起退役', () => {
  const db = fresh();
  const old = write(db, base({ scope: 'project:alpha' }));
  const res = supersede(db, old.id, {
    kind: 'fact',
    title: base().title,
    sourceType: 'verified',
    evidence: base().evidence,
  });
  assert.equal(res.ok, true);
  assert.notEqual(res.id, old.id);
  const rows = db.prepare('SELECT id, state, derived_from FROM b_items ORDER BY created_at, rowid').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].state, 'superseded');
  assert.equal(rows[1].state, 'active');
  assert.deepEqual(JSON.parse(rows[1].derived_from), []);
  assert.ok(db.prepare("SELECT 1 AS ok FROM b_edges WHERE from_id = ? AND to_id = ? AND kind = 'supersedes'").get(old.id, res.id));
  db.close();
});

test('setState：不存在的 id 返回 not_found，存在的转状态', () => {
  const db = fresh();
  assert.deepEqual(setState(db, 'i_不存在', 'retired'), { ok: false, reason: 'not_found' });
  const it = write(db, base());
  assert.equal(setState(db, it.id, 'retired').ok, true);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(it.id).state, 'retired');
  db.close();
});

test('写入后 b_vocab 的 type 计数 +1（工具另记 tag）', () => {
  const db = fresh();
  write(db, base({ kind: 'lesson', title: '部署前先跑一遍 smoke', scope: 'project:gameX' }));
  const row = db.prepare("SELECT cnt FROM b_vocab WHERE scope_kind='project' AND scope_id='gameX' AND dim='type' AND value='lesson'").get();
  assert.equal(row.cnt, 1);

  write(db, base({ kind: 'tool', title: '用 jq 解析接口返回', toolVersion: '1.7' }));
  const tag = db.prepare("SELECT cnt FROM b_vocab WHERE scope_kind='org' AND scope_id='' AND dim='tag' AND value='1.7'").get();
  assert.equal(tag.cnt, 1, '工具版本进 tag 维');
  db.close();
});

// ── v4：ifWrong 必填 ──

test('缺 ifWrong → 拒写，理由里必须有 ifWrong', () => {
  const db = fresh();
  const noIf = base();
  delete noIf.ifWrong;
  const r = write(db, noIf);
  assert.equal(r.ok, false);
  assert.equal(r.action, 'rejected');
  assert.match(r.reason, /ifWrong/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 0, '被拒就不该落库');

  const blank = write(db, base({ ifWrong: '   ' }));
  assert.equal(blank.ok, false, '空白也算填不出');
  db.close();
});

test('闸由来源推出，不由调用方声明策略：origin=event 不要求，其余要求', () => {
  const db = fresh();
  const noIf = (over) => {
    const x = base(over);
    delete x.ifWrong;
    return x;
  };

  // 事件路径：声明来源即通过，没有"传 false 关闸"这种旁路
  const ev = write(db, noIf({ origin: 'event', title: '事件流送来的一条观察' }));
  assert.equal(ev.ok, true, 'origin=event 不该要求 ifWrong');

  // 提炼/手写：照样必填（含未声明——默认按 extract 处理）
  assert.equal(write(db, noIf({ origin: 'extract', title: '提炼产物缺反事实' })).ok, false);
  assert.equal(write(db, noIf({ origin: 'manual', title: '手写缺反事实' })).ok, false);
  assert.equal(write(db, noIf({ title: '未声明来源缺反事实' })).ok, false, '默认按 extract 判');

  // 非法来源被拒：不能靠乱填来源绕过
  const bad = write(db, base({ origin: 'whatever' }));
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /origin 不在枚举内/);
  db.close();
});

test('ifWrong 随条目落库（if_wrong 列），旧数据可以是 NULL', () => {
  const db = fresh();
  const ok = write(db, base({ ifWrong: '我就会去跑 npm install，装错依赖' }));
  assert.equal(ok.ok, true);
  const row = db.prepare('SELECT if_wrong FROM b_items WHERE id = ?').get(ok.id);
  assert.equal(row.if_wrong, '我就会去跑 npm install，装错依赖');

  // v4 前导入的条目：if_wrong 为 NULL，读取不受影响
  db.prepare("UPDATE b_items SET if_wrong = NULL WHERE id = ?").run(ok.id);
  assert.equal(db.prepare('SELECT if_wrong FROM b_items WHERE id = ?').get(ok.id).if_wrong, null);
  db.close();
});

// ── v7：lesson 必须显式 scope，post 是岗位级（跨项目） ──

test('lesson 缺 scope → 拒写，理由含 scope；显式 post / seat 都能落', () => {
  const db = fresh();
  const noScope = base({ kind: 'lesson', title: '没写 scope 的经验' });
  const r = write(db, noScope);
  assert.equal(r.ok, false);
  assert.match(r.reason, /lesson 必须显式指定 scope/);

  const post = write(db, base({ kind: 'lesson', title: '岗位级经验', scope: 'post:art-lead' }));
  assert.equal(post.ok, true);
  const row = db.prepare('SELECT scope_kind, scope_id FROM b_items WHERE id = ?').get(post.id);
  assert.deepEqual({ ...row }, { scope_kind: 'post', scope_id: 'art-lead' });

  const seat = write(db, base({ kind: 'lesson', title: '项目内私有经验', scope: 'seat:gameX/art' }));
  assert.equal(seat.ok, true);
  db.close();
});

test('parseScope 接受 post:<id>；b_vocab 与 b_items 同一编码（两列）', () => {
  const db = fresh();
  const r = write(db, base({ kind: 'lesson', title: '岗位级经验入库', scope: 'post:art-lead' }));
  assert.equal(r.ok, true);

  const v = db.prepare("SELECT scope_kind, scope_id, cnt FROM b_vocab WHERE dim='type' AND value='lesson'").get();
  assert.deepEqual({ ...v }, { scope_kind: 'post', scope_id: 'art-lead', cnt: 1 },
    'b_vocab 必须与 b_items 同一编码，不许再用字符串键');
  db.close();
});

test('写侧不校岗位存在（有意的决定）：拼错照样落库，由目录层「## 待处理」露出', () => {
  const db = fresh();
  const r = write(db, base({
    kind: 'lesson',
    title: '岗位 id 拼错的一条经验',
    scope: 'post:art-laed',        // 正确是 art-lead，少一个字母
  }));
  assert.equal(r.ok, true, '不拒写：b_posts 是扫目录出来的派生数据，没扫到时拒写会挡掉合法写入');

  // 落库了、也数得出来
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_items WHERE scope_kind='post'").get().n, 1);

  // 但没有任何席位挂在 art-laed 上 → 三个 viewer 都召回不到
  for (const viewer of [
    { member: 'art-p1', projects: ['p1'] },
    { member: 'art-p2', projects: ['p2'] },
    { member: 'lead', projects: [] },
  ]) {
    const q = recall(db, { query: '岗位 id 拼错', viewer });
    assert.equal(q.items.length, 0, '无主 scope 的条目对任何人不可见');
  }
  // 只有知道 id 才拿得到 —— 这正是"静默取不回"
  assert.equal(recall(db, { ids: [r.id] }).items.length, 1);
  db.close();
});
