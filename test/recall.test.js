import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, rebuildVocab } from '../src/db.js';
import { write, setState } from '../src/memory.js';
import { recall, FULL_COLUMNS } from '../src/recall.js';

const fresh = () => openIndex(':memory:');

const add = (db, over) => write(db, {
  kind: 'fact',
  sourceType: 'verified',
  evidence: '核对过',
  supports: [],
  ifWrong: '这条若是错的，行为会不同',
  ...(over?.kind === 'lesson' ? { scope: 'post:art-lead' } : {}),
  ...over,
});

test('按 ids 取回正文', () => {
  const db = fresh();
  const it = add(db, { title: '部署走灰度发布', body: '先放 10% 流量，观察一小时' });
  const r = recall(db, { ids: [it.id] });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].id, it.id);
  assert.equal(r.items[0].body, '先放 10% 流量，观察一小时');
  assert.equal(r.items[0].sourceType, 'verified');
  assert.equal(r.missing, undefined, '全部命中时不该有 missing');
  db.close();
});

test('why 附命中词：必须是查询里的**连续片段**（bigram 碎片要合并回词）', () => {
  const db = fresh();
  const it = add(db, { title: '包管理器统一用 pnpm', body: '不要混用 npm 与 yarn' });
  const r = recall(db, { query: '包管理器用什么', viewer: { member: 'lead', projects: [] } });
  assert.ok(r.items.length >= 1, '应命中那条');
  const why = r.items.find((x) => x.id === it.id).why;
  assert.match(why, /命中「包管理器」/, '三个相邻 bigram 要折成「包管理器」，不是「包管」「管理」');
  const words = [...why.matchAll(/「([^」]+)」/g)].map((m) => m[1]);
  assert.ok(words.length >= 1 && words.length <= 2, `最多 2 段，实际：${words.join(',')}`);
  for (const w of words) {
    assert.ok('包管理器用什么'.includes(w), `命中片段必须是查询里的连续文字，实际出现了 ${w}`);
    assert.ok(w.length >= 2, '单字片段不许显示');
  }
  db.close();
});

test('两处不相邻的命中 → 两段各自的合并结果（不是碎片）', () => {
  const db = fresh();
  // 查询「部署检查」的 bigram：部署、署检、检查。条目里「部署」与「检查」各自出现、不相邻
  const it = add(db, { title: '部署走灰度发布，提交前要检查回滚脚本' });
  const r = recall(db, { query: '部署检查', viewer: { member: 'lead', projects: [] } });
  const why = r.items.find((x) => x.id === it.id).why;
  const words = [...why.matchAll(/「([^」]+)」/g)].map((m) => m[1]);
  assert.ok(words.includes('部署') && words.includes('检查'), `应是两段「部署」「检查」，实际：${words.join(',')}`);
  assert.ok(!words.includes('署检'), '不相邻的两个 bigram 不许被合起来');
  db.close();
});

test('合并不出 ≥2 字的片段 → why 里不出现「命中」（空着比给碎片好）', () => {
  const db = fresh();
  const it = add(db, { title: '土地预算按季度复核' });
  const r = recall(db, { query: '土', viewer: { member: 'lead', projects: [] } });
  const why = r.items.find((x) => x.id === it.id)?.why ?? '';
  assert.doesNotMatch(why, /命中/, '单字命中不显示');
  db.close();
});

test('合并只影响 why，不改排序：同一 query 两次调用顺序一致', () => {
  const db = fresh();
  add(db, { title: '包管理器统一用 pnpm' });
  add(db, { title: '包管理器与锁文件的关系' });
  add(db, { title: '无关条目：美术资源目录' });
  const viewer = { member: 'lead', projects: [] };
  const a = recall(db, { query: '包管理器', viewer }).items.map((x) => x.id);
  const b = recall(db, { query: '包管理器', viewer }).items.map((x) => x.id);
  assert.deepEqual(a, b, '命中段的计算是纯显示层，不参与排序');
  db.close();
});

test('没有词面命中（按 ids 取）→ why 里不出现「命中」，不留空尾巴', () => {
  const db = fresh();
  const it = add(db, { title: '部署走灰度发布' });
  const why = recall(db, { ids: [it.id] }).items[0].why;
  assert.doesNotMatch(why, /命中/);
  db.close();
});

test('按 query 检索（中文 bigram 生效）', () => {
  const db = fresh();
  const it = add(db, { title: '项目 gameX 用 pnpm 管理依赖' });
  add(db, { title: '美术资源统一放在 assets 目录' });
  const r = recall(db, { query: 'pnpm', viewer: { member: 'gameX/art', projects: ['gameX'] } });
  assert.ok(r.items.length >= 1, '应命中 pnpm 那条');
  assert.equal(r.items[0].id, it.id);
  db.close();
});

test('生产入口：带尾部标点的查询不应让 recall 抛 FTS 语法错', () => {
  // 若保留单字符标点，selectQueryTerms 清洗首个用例后会生成 [做*, ~*]，
  // ~* 不是合法 MATCH 片段 → byQuery 直接抛错（recall 这一路没有 catch 兜底）。
  // 函数级测试测不到这条——必须从 recall() 进。撤销 db.js queryTerms 的单字过滤必红。
  const db = fresh();
  add(db, { title: '做什么之前先看交接记录' });
  const viewer = { member: 'lead', projects: [] };
  for (const q of ['现在应该做什么~', '~', '继续~', '100%~', 'a~b~']) {
    const r = recall(db, { query: q, viewer });
    assert.ok(Array.isArray(r.items), `查询 ${JSON.stringify(q)} 应返回数组而不是抛错`);
  }
  db.close();
});

test('工具过期只标 stale，不降成熟度 —— 两件事不能混', () => {
  const db = fresh();
  const fresh0 = add(db, {
    kind: 'tool', title: '用 rg 查全仓比 find 快',
    toolVersion: '14.1', toolVerifyAt: Date.now() + 86400000,
  });
  const oldOne = add(db, {
    kind: 'tool', title: '用 jq 解析 JSON 比 node 快',
    toolVersion: '1.7', toolVerifyAt: Date.now() - 86400000,
  });

  const r = recall(db, { ids: [fresh0.id, oldOne.id] });
  const byId = Object.fromEntries(r.items.map((x) => [x.id, x]));

  assert.equal(byId[fresh0.id].stale, undefined, '未过期不该标 stale');
  assert.equal(byId[oldOne.id].stale, true, '过期工具要标 stale');
  assert.match(byId[oldOne.id].staleReason, /复验期/);
  assert.match(byId[oldOne.id].why, /待复验/);
  assert.equal(byId[oldOne.id].stage, 'observed', '成熟度不受过期影响，仍按证据算');
  db.close();
});

test('非工具条目永远不标 stale', () => {
  const db = fresh();
  const it = add(db, { kind: 'fact', title: '本项目走灰度发布' });
  const r = recall(db, { ids: [it.id] });
  assert.equal(r.items[0].stale, undefined);
  db.close();
});

test('ids 里有不存在的 id → 返回 missing 数组', () => {
  const db = fresh();
  const it = add(db, { title: '部署走灰度发布' });
  const r = recall(db, { ids: [it.id, 'i_根本没有这条'] });
  assert.equal(r.items.length, 1);
  assert.deepEqual(r.missing, ['i_根本没有这条']);
  db.close();
});

test('⚠ 关键回归：stage 真的算出来了，不是永远 observed', () => {
  const db = fresh();
  // 极性现在在边上：用明确的 supports 边，而不是指望条目 outcome 被当成支持票
  const e1 = add(db, { title: '观察一：部署走灰度降低回滚率' }).id;
  const e2 = add(db, { title: '观察二：灰度期间告警提前出现' }).id;
  const c = add(db, {
    kind: 'lesson',
    title: '灰度是回滚风险的正解',
    derivedFrom: [{ id: e1, polarity: 'supports' }, { id: e2, polarity: 'supports' }],
  }).id;

  const r = recall(db, { ids: [c] });
  assert.equal(r.items[0].stage, 'concluded', '两条 supports 边应算成 concluded');
  assert.notEqual(r.items[0].stage, 'observed', '上次静默失败的防线：不能全判 observed');
  assert.match(r.items[0].why, /结论级/, 'why 要能解释成熟度');

  // 证据之一失效 → 同一条立刻掉回 observed
  setState(db, e1, 'superseded');
  const after = recall(db, { ids: [c] });
  assert.equal(after.items[0].stage, 'observed', '证据失效后成熟度必须自动降');
  db.close();
});

test('退役条目不再出现在 query 召回，但按 id 仍可取回', () => {
  const db = fresh();
  const it = add(db, { title: '部署走灰度发布' });
  db.prepare("UPDATE b_items SET state = 'retired' WHERE id = ?").run(it.id);

  const byQuery = recall(db, { query: '灰度', viewer: { member: 'lead', projects: [] } });
  assert.equal(byQuery.items.length, 0, 'retired 不进检索');

  const byId = recall(db, { ids: [it.id] });
  assert.equal(byId.items.length, 1, '按 id 取是体检/恢复路径，不该被 state 挡住');
  db.close();
});

test('召回会记命中（hit_count），但不影响排序', () => {
  const db = fresh();
  const it = add(db, { title: '部署走灰度发布' });
  recall(db, { ids: [it.id] });
  recall(db, { ids: [it.id] });
  const row = db.prepare('SELECT hit_count, last_hit_at FROM b_items WHERE id = ?').get(it.id);
  assert.equal(row.hit_count, 2);
  assert.ok(row.last_hit_at > 0);
  db.close();
});

test('负证据在召回路径上也生效：证据是失败 → stage=observed 且 why 说明被推翻', () => {
  const db = fresh();
  const f1 = add(db, { title: '失败观察一：灰度期间接口错误率上升', outcome: 'failure' }).id;
  const f2 = add(db, { title: '失败观察二：回滚窗口内告警未恢复', outcome: 'failure' }).id;
  const c = add(db, { kind: 'lesson', title: '灰度可以降低回滚风险', derivedFrom: [f1, f2] }).id;

  const r = recall(db, { ids: [c] });
  assert.equal(typeof r.items[0].stage, 'string', '对外契约：stage 仍是字符串');
  assert.equal(r.items[0].stage, 'observed', '两条失败证据不该顶到 concluded');
  assert.match(r.items[0].why, /证据被推翻/, '被推翻的条目要能自解释');
  db.close();
});

test('证据全失效时 why 说明「证据已失效」，与「从未证明」分开', () => {
  const db = fresh();
  const e1 = add(db, { title: '观察一：灰度降低回滚率' }).id;
  const c = add(db, { kind: 'lesson', title: '灰度是回滚风险的正解', derivedFrom: [e1] }).id;
  db.prepare("UPDATE b_items SET state = 'superseded' WHERE id = ?").run(e1);

  const r = recall(db, { ids: [c] });
  assert.equal(r.items[0].stage, 'observed');
  assert.match(r.items[0].why, /证据已失效/);
  db.close();
});

test('ifWrong 能随召回读回；FULL_COLUMNS 必须含 if_wrong（防第四次漏列）', () => {
  const db = fresh();
  assert.match(FULL_COLUMNS, /if_wrong/, 'FULL_COLUMNS 漏列会让成熟度静默算错（这个坑已经栽过四次）');
  const it = add(db, { title: '部署走灰度发布', ifWrong: '我就会直接全量发布，回滚代价更大' });
  const r = recall(db, { ids: [it.id] });
  assert.equal(r.items[0].ifWrong, '我就会直接全量发布，回滚代价更大');

  // 老条目（v4 前导入）：读回 null，不是 undefined
  db.prepare('UPDATE b_items SET if_wrong = NULL WHERE id = ?').run(it.id);
  assert.equal(recall(db, { ids: [it.id] }).items[0].ifWrong, null);
  db.close();
});

// ── 成熟度权重排序（`kinds`）──
//
// 背景：`MATURITY_WEIGHT`（0.9 / 1.0 / 1.05）一直存在，也一直只有"优先级测试"在读它。
// 即"结论比观察更值得先看"这条规则从未作用于任何真实路径——函数对、路径断。
// 修法是 recall 接受一张 `[{kind, stage, weight}]` 表，**工具层给表、这一层只管排**。
// 解决的真问题不是"重排固定夹具"，而是**候选超过 limit 时别把结论挤出去**（见下面那条）。

/** 6 个 kind × 3 档的完整权重表（形状与 `recall` 工具实际传下去的一致）。 */
const KINDS = ['fact', 'preference', 'decision', 'lesson', 'method', 'tool'];
const WEIGHT = { observed: 0.9, concluded: 1.0, actionable: 1.05 };
const kindsTable = () => KINDS.flatMap((kind) => Object.entries(WEIGHT).map(([stage, weight]) => ({ kind, stage, weight })));

/**
 * 造 N 条同词命中的观察级 fact，再追加**一条**已到结论级的 lesson；返回两者的 id。
 *
 * 为什么要"N 条"而不是"一长一短两条"：`bm25()` 的权重按"查询词在该文档里的命中比例"算，
 * 单条同长度文档之间谁先谁后是**实测出来才知道**的（第一版按"长标题会掉队"写的夹具，
 * 被前提校准断言当场证伪）。换成"多条等长填充 + 一条排在最后"，结论级在原序里必然垫底，
 * 于是"重排有没有发生"只取决于权重，不取决于 bm25 的脾气。
 */
function seedObservedCrowd(db, n) {
  // 证据条目**不带**「灰度」二字：否则 bigram 2 字词会被 Jaccard 0.9 判成重复、合并掉。
  const e1 = add(db, { title: '观察一：降低回滚率的做法', outcome: 'success' }).id;
  const e2 = add(db, { title: '观察二：告警提前的信号', outcome: 'success' }).id;
  for (let i = 0; i < n; i++) add(db, { kind: 'fact', scope: 'seat:lead', title: `灰度记录的填充条目${i}` });
  // 作用域用 `seat:lead`：`viewerScopes` 只给 org + 本项目 + 本席位，org 作用域在带项目时不可见。
  const concluded = add(db, {
    kind: 'lesson',
    scope: 'seat:lead',
    title: '灰度发布是回滚风险的正解',
    derivedFrom: [{ id: e1, polarity: 'supports' }, { id: e2, polarity: 'supports' }],
  }).id;
  return { concluded };
}

const VIEWER = { member: 'lead', projects: ['repos'] };

test('不给 kinds → 排序一字不改（现状口径）', () => {
  const db = fresh();
  seedObservedCrowd(db, 2);
  const noKinds = recall(db, { query: '灰度', viewer: VIEWER }).items.map((x) => x.id);
  assert.equal(noKinds.length, 3, '「灰度」命中 2 条填充 + 1 条结论（证据条目故意不写这个词）');
  assert.deepEqual(recall(db, { query: '灰度', viewer: VIEWER }).items.map((x) => x.id), noKinds);
  db.close();
});

test('kinds 启用时也是「先排后截断」：结论级不会被同一批观察级挤出 limit', () => {
  const db = fresh();
  const { concluded } = seedObservedCrowd(db, 6);

  // 前提校准：原序（bm25）里结论级排在最末 —— 否则"进得来"可能只是本来就排在前面
  const before = recall(db, { query: '灰度', viewer: VIEWER }).items.map((x) => x.id);
  assert.equal(before.length, 7, `应有 7 条命中，实际 ${before.length}`);
  assert.equal(before[before.length - 1], concluded,
    `前提：bm25 原序里结论级必须垫底，实际序 ${before.join(',')}`);

  const withKinds = recall(db, { query: '灰度', viewer: VIEWER, kinds: kindsTable(), limit: 2 });
  assert.equal(withKinds.items.length, 2, 'limit 必须仍然生效');
  assert.equal(withKinds.items[0].id, concluded,
    `结论级(1.0) 必须排第一——先截断再排序就会把它整个丢掉：${withKinds.items.map((x) => x.id).join(',')}`);
  assert.match(withKinds.items[0].why, /结论级/, '排序只挪位置，why 仍是那句自解释的话');
  assert.match(withKinds.items[1].why, /单次观察/);
  db.close();
});

test('kinds 查不到的组合排最后（缺失不当默认要中性分）', () => {
  const db = fresh();
  const { concluded } = seedObservedCrowd(db, 2);
  // 只给 fact 两档 → lesson(concluded) 查不到权重，必须落到最后：
  // 填充条目（fact/observed）吃到 0.9 排在它前面，于是"最后"不是因为"它是唯一没分的那条"才碰巧成立。
  const onlyFact = [
    { kind: 'fact', stage: 'observed', weight: 0.9 },
    { kind: 'fact', stage: 'concluded', weight: 0.9 },
  ];
  const ids = recall(db, { query: '灰度', viewer: VIEWER, kinds: onlyFact, limit: 4 }).items.map((x) => x.id);
  assert.equal(ids.length, 3);
  assert.equal(ids[ids.length - 1], concluded, '没有权重的条目不许被当成中性分混在中间');
  db.close();
});

test('kinds 有一项非法 → 整批作废、按原序（不许"部分生效"）', () => {
  const db = fresh();
  seedObservedCrowd(db, 2);
  const good = recall(db, { query: '灰度', viewer: VIEWER, limit: 4 }).items.map((x) => x.id);
  for (const bad of [
    [{ kind: 'fact', stage: 'observed', weight: 'x' }],
    [{ kind: 'fact', stage: 'observed', weight: -1 }],
    [{ stage: 'observed', weight: 0.9 }],                        // 缺 kind
    [{ kind: 'fact', stage: 'observed', weight: 0.9 }, null],    // 混了一个空项
  ]) {
    const ids = recall(db, { query: '灰度', viewer: VIEWER, kinds: bad, limit: 4 }).items.map((x) => x.id);
    assert.deepEqual(ids, good, `非法表必须整体忽略，实际按 ${JSON.stringify(bad)} 排了`);
  }
  db.close();
});

test('长查询末尾的意图词能进入真实召回路径', () => {
  const db = fresh();
  const target = add(db, { title: '交付判据是没做完不能验收' });
  const r = recall(db, {
    query: '现在mind插件还有什么没做',
    viewer: { member: 'lead', projects: [] },
  });
  assert.ok(r.items.some((x) => x.id === target.id), '只含末尾“没做”的条目也必须能命中');
  assert.match(r.items.find((x) => x.id === target.id).why, /没做/);
  db.close();
});

// ── 岗位级经验（`post:`）投影到所属项目的计数，不扩大召回范围 ──
//
// `viewerScopes` 不因项目归属而授予岗位权限。`vocabScopes` 单独按 `owner` 补充项目计数，
// 让项目视图能统计归属于本项目的岗位经验。

test('岗位级经验按 owner 投影进所属项目：分布数得到它（可见性规则本身不改）', () => {
  const db = fresh();
  const viewer = { member: 'lead', projects: ['repos'] };
  // owner 默认 lead ⇒ 不属于任何项目，不投影；显式 `project:repos` 的才投影
  const orgOwned = add(db, { kind: 'lesson', scope: 'post:plugin-eng', title: '部署走灰度发布' }).id;
  const projOwned = add(db, {
    kind: 'lesson', scope: 'post:plugin-eng', owner: 'project:repos', title: '部署前先跑回滚脚本',
  }).id;

  // 该 viewer 未绑定席位且未开启组织级视角，查询仍按 `viewerScopes` 过滤岗位条目。
  const viaQuery = recall(db, { query: '部署', viewer }).items.map((x) => x.id);
  assert.ok(!viaQuery.includes(orgOwned), '没绑定席位的会话仍看不到岗位级条目（可见性规则未改）');

  // 坐标系（分布）里必须数得到投影过的那一条
  const vocab = db.prepare(
    "SELECT value, cnt FROM b_vocab WHERE scope_kind = 'project' AND scope_id = 'repos' AND dim = 'type' AND value = 'lesson'",
  ).all();
  const n = vocab.reduce((a, x) => a + Number(x.cnt), 0);
  assert.equal(n, 1, `project:repos 的 lesson 计数应含那条岗位级经验，实际 ${n}`);
  assert.ok(projOwned && orgOwned, '两条都已写入');
  db.close();
});

test('重算与增量同口径：rebuildVocab 之后 b_vocab 与逐条 indexVocab 一致', () => {
  const db = fresh();
  add(db, { kind: 'lesson', scope: 'post:plugin-eng', owner: 'project:repos', title: '岗位经验一条' });
  add(db, { kind: 'fact', scope: 'project:repos', title: '项目内一条' });
  const snap = () => db.prepare('SELECT scope_kind, scope_id, dim, value, cnt FROM b_vocab ORDER BY 1,2,3,4')
    .all().map((r) => `${r.scope_kind}:${r.scope_id}:${r.dim}:${r.value}=${r.cnt}`);
  const before = snap();
  rebuildVocab(db);
  assert.deepEqual(snap(), before, '两条路必须算出同一张表——只改一条，比对测试就会两边一样错');
  db.close();
});

test('投影是单向的：项目内条目不会混进岗位计数', () => {
  const db = fresh();
  add(db, { kind: 'fact', scope: 'project:repos', title: '只属于项目的一条' });
  const row = db.prepare("SELECT COUNT(*) AS n FROM b_vocab WHERE scope_kind = 'post'").get();
  assert.equal(Number(row.n), 0, 'project → post 方向不许投影（会把项目内的事泄露给岗位）');
  db.close();
});

// ── R1：精确标题不能被「只命中一个词的成熟条目」挤出；成熟度只在匹配相近时起作用 ──

/** 同一项目内：一条观察级普通事实（标题精确/近似），一条只命中部分查询词的结论级经验。 */
function seedMaturePartial(db, matureTitle, { facts = [] } = {}) {
  const e1 = add(db, { scope: 'project:repos', title: '证据甲：流程复盘', outcome: 'success' }).id;
  const e2 = add(db, { scope: 'project:repos', title: '证据乙：现场记录', outcome: 'success' }).id;
  const mature = add(db, {
    kind: 'lesson',
    scope: 'project:repos',
    title: matureTitle,
    derivedFrom: [{ id: e1, polarity: 'supports' }, { id: e2, polarity: 'supports' }],
  }).id;
  const factIds = facts.map((title) => add(db, { scope: 'project:repos', title }).id);
  return { mature, factIds };
}

test('R1：带 kinds 时，活跃且可见的精确标题不被只命中一词的结论级挤走（limit=1）', () => {
  const db = fresh();
  try {
    const query = '发布窗口回滚检查';
    const exact = add(db, { scope: 'project:repos', title: query }).id;
    const { mature } = seedMaturePartial(db, '回滚演练记录');

    const before = recall(db, { query, viewer: VIEWER });
    assert.equal(before.items[0].id, exact, '前提：没有 kinds 时原词面序里精确标题在前');
    assert.equal(before.items.find((x) => x.id === exact).stage, 'observed');
    assert.equal(before.items.find((x) => x.id === mature).stage, 'concluded',
      '前提：成熟条目确实是结论级，且只命中“回滚”一个词');

    const one = recall(db, { query, viewer: VIEWER, kinds: kindsTable(), limit: 1 });
    assert.equal(one.items.length, 1);
    assert.equal(one.items[0].id, exact,
      `limit=1 时不能只剩只命中一个词的成熟条目，实际 ${one.items[0].title}`);

    const all = recall(db, { query, viewer: VIEWER, kinds: kindsTable(), limit: 8 });
    assert.deepEqual(all.items.map((x) => x.id), [exact, mature],
      '精确标题先于只命中一个词的结论级；两者都仍在结果里');
  } finally { db.close(); }
});

test('R1：非精确条目不额外重排，仍沿用原有成熟度权重序', () => {
  const db = fresh();
  try {
    const query = '发布窗口回滚';
    const ordinary = add(db, { scope: 'project:repos', title: '发布窗口回滚检查' }).id;
    const { mature } = seedMaturePartial(db, '发布窗口注意事项');
    assert.notEqual(ordinary, mature);

    const r = recall(db, { query, viewer: VIEWER, kinds: kindsTable(), limit: 2 });
    assert.deepEqual(r.items.map((x) => x.id), [mature, ordinary],
      '没有精确标题时，成熟度权重序保持不变；精确保护不扩散成非精确项的重排');
  } finally { db.close(); }
});

test('R1：非精确且匹配程度相同时，成熟度仍决定顺序', () => {
  const db = fresh();
  try {
    const query = '发布窗口回滚';
    const ordinary = add(db, { scope: 'project:repos', title: '发布窗口回滚检查' }).id;
    const { mature } = seedMaturePartial(db, '发布窗口回滚演练记录');
    assert.notEqual(ordinary, mature);

    const r = recall(db, { query, viewer: VIEWER, kinds: kindsTable(), limit: 2 });
    assert.deepEqual(r.items.map((x) => x.id), [mature, ordinary],
      '同为非精确命中时，结论级仍应排前');
    assert.equal(r.items[0].stage, 'concluded');
    assert.equal(r.items[1].stage, 'observed');
  } finally { db.close(); }
});

test('R1 负例：active 但 outcome=corrected 的精确标题不被提升到结论级之前', () => {
  const db = fresh();
  try {
    const query = '发布窗口回滚检查';
    const corrected = add(db, {
      scope: 'project:repos', title: query, outcome: 'corrected',
    }).id;
    const { mature } = seedMaturePartial(db, '回滚演练记录');

    const one = recall(db, { query, viewer: VIEWER, kinds: kindsTable(), limit: 1 });
    assert.deepEqual(one.items.map((x) => x.id), [mature],
      '已被纠正的条目不能靠精确标题抢到首位');
    const all = recall(db, { query, viewer: VIEWER, kinds: kindsTable(), limit: 8 });
    const order = all.items.map((x) => x.id);
    assert.ok(!order.includes(corrected) || order.indexOf(corrected) > order.indexOf(mature),
      `corrected 若仍被返回，也只能排在有效结论之后，实际 ${order.join(',')}`);
  } finally { db.close(); }
});

test('R1 负例：被取代/退役的精确标题不因排序修复重新进入召回', () => {
  for (const state of ['superseded', 'retired']) {
    const db = fresh();
    try {
      const query = '发布窗口回滚检查';
      const gone = add(db, { scope: 'project:repos', title: query }).id;
      const { mature } = seedMaturePartial(db, '回滚演练记录');
      assert.equal(setState(db, gone, state).ok, true);

      const r = recall(db, { query, viewer: VIEWER, kinds: kindsTable(), limit: 8 });
      assert.deepEqual(r.items.map((x) => x.id), [mature],
        `${state} 的精确标题不得被召回或被精确优先逻辑带回来`);
    } finally { db.close(); }
  }
});

test('R1 负例：其他项目的精确标题不因精确优先而扩大范围', () => {
  const db = fresh();
  try {
    const query = '发布窗口回滚检查';
    const viewer = { member: 'solo', projects: ['repos'] };
    const other = add(db, { scope: 'project:other', title: query }).id;
    const { mature } = seedMaturePartial(db, '回滚演练记录');

    const r = recall(db, { query, viewer, kinds: kindsTable(), limit: 8 });
    assert.deepEqual(r.items.map((x) => x.id), [mature],
      '范围外的精确标题不能被带进当前 viewer 的结果');
    assert.ok(!r.items.some((x) => x.id === other));
  } finally { db.close(); }
});

// ── R2：limit 契约（有效正整数，默认 8，上限 32）与统一截断 ──

function seedMany(db, n) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const r = add(db, {
      scope: 'project:repos', title: `归档记录第${i}号`, skipDedup: true,
    });
    assert.equal(r.ok, true, r.reason);
    ids.push(r.id);
  }
  assert.equal(new Set(ids).size, n);
  return ids;
}

test('R2：limit 只接受有效正整数；非法值回到默认 8，上限 32', () => {
  const db = fresh();
  try {
    const ids = seedMany(db, 40);
    const all32 = recall(db, { query: '归档记录', viewer: VIEWER, kinds: kindsTable(), limit: 32 });
    assert.equal(all32.items.length, 32, '前提：命中超过 32 条，limit=32 截到 32');
    assert.ok(all32.items.every((x) => ids.includes(x.id)));

    for (const bad of [-1, -12, 0, 1.5, 2.9, NaN, Infinity, -Infinity, '3', null, {}, []]) {
      const r = recall(db, { query: '归档记录', viewer: VIEWER, kinds: kindsTable(), limit: bad });
      assert.equal(r.items.length, 8,
        `limit=${String(bad)} 不是有效正整数，应回到默认 8，实际 ${r.items.length}`);
    }
    assert.equal(recall(db, { query: '归档记录', viewer: VIEWER, kinds: kindsTable(), limit: 3 }).items.length, 3);
    assert.equal(recall(db, { query: '归档记录', viewer: VIEWER, kinds: kindsTable(), limit: 100 }).items.length, 32,
      '超过上限仍截到 32');
  } finally { db.close(); }
});

test('R2：不重排（无 kinds 或 kinds 整批非法）时也统一截断，非法 limit 同样兜底', () => {
  const db = fresh();
  try {
    seedMany(db, 12);
    const baseline = recall(db, { query: '归档记录', viewer: VIEWER, limit: 32 });
    assert.equal(baseline.items.length, 12, '前提：12 条全部命中');
    const baseIds = baseline.items.map((x) => x.id);

    const dflt = recall(db, { query: '归档记录', viewer: VIEWER });
    assert.equal(dflt.items.length, 8, '没给 kinds 也必须按默认 limit=8 截断');
    assert.deepEqual(dflt.items.map((x) => x.id), baseIds.slice(0, 8), '不重排：只截断原序前 8 条');

    for (const bad of [-1, 0, 1.5, NaN, Infinity]) {
      const r = recall(db, { query: '归档记录', viewer: VIEWER, limit: bad });
      assert.equal(r.items.length, 8, `无 kinds、limit=${String(bad)} 应回退默认 8`);
      assert.deepEqual(r.items.map((x) => x.id), baseIds.slice(0, 8), '非法 limit 不得改变原序');
    }

    const badKinds = [{ kind: 'fact', stage: 'observed', weight: 'x' }];
    const invalid = recall(db, { query: '归档记录', viewer: VIEWER, kinds: badKinds, limit: 5 });
    assert.equal(invalid.items.length, 5, 'kinds 非法→不重排，但仍按 limit 截断');
    assert.deepEqual(invalid.items.map((x) => x.id), baseIds.slice(0, 5));
    assert.equal(recall(db, { query: '归档记录', viewer: VIEWER, kinds: badKinds, limit: -1 }).items.length, 8);

  } finally { db.close(); }
});

test('R2：按 ids 显式读取未传 limit 时取全；截断不把真实 id 误报 missing，denied 仍单列', () => {
  const db = fresh();
  try {
    const baseIds = seedMany(db, 12);
    const plain = recall(db, { ids: baseIds });
    assert.equal(plain.items.length, 12, '原「无 kinds 按 ids 取全」约定不得倒退为默认 8');
    assert.deepEqual(plain.items.map((x) => x.id).sort(), [...baseIds].sort());

    const rankedById = recall(db, { ids: baseIds, kinds: kindsTable() });
    assert.equal(rankedById.items.length, 12, '带 kinds 的显式 ids 读取未传 limit 也不应默默缩到 8');
    assert.deepEqual(rankedById.items.map((x) => x.id).sort(), [...baseIds].sort());

    const missingId = 'i_not_exists_for_metadata';
    const limited = recall(db, { ids: [...baseIds, missingId], kinds: kindsTable(), limit: 5 });
    assert.equal(limited.items.length, 5, '显式 limit 仍限制返回条数');
    assert.deepEqual(limited.missing, [missingId], '被 limit 截掉的 7 个真实 id 不是 missing');
    assert.equal(limited.denied, undefined);

    const limitedPlain = recall(db, { ids: [...baseIds, missingId], limit: 5 });
    assert.equal(limitedPlain.items.length, 5);
    assert.deepEqual(limitedPlain.missing, [missingId]);

    const other = add(db, { scope: 'project:other', title: '范围外条目', skipDedup: true }).id;
    const viewer = { member: 'solo', projects: ['repos'] };
    const mixed = recall(db, {
      ids: [...baseIds, missingId, other],
      viewer,
      enforceScope: true,
      kinds: kindsTable(),
      limit: 5,
    });
    assert.equal(mixed.items.length, 5);
    assert.deepEqual(mixed.denied, [other], '越权 id 仍单独报 denied');
    assert.deepEqual(mixed.missing, [missingId],
      'missing 只看截断前真实存在且可见的候选：截断的可见 id 与 denied 都不混入');
  } finally { db.close(); }
});

test('跨会话取回保留记录时刻、适用条件、反例和步骤，命中时间不冒充写入时间', (t) => {
  const db = fresh();
  t.after(() => db.close());
  const now = Date.UTC(2024, 5, 3, 17, 38);
  const { id } = add(db, {
    kind: 'method', title: '交接时检查灯箱', now, outcome: 'failure',
    precondition: '仅旧式面板', exception: '跳过校准中的灯箱', steps: ['比对铭牌', '  ', '复核读数'],
  });
  for (const params of [{ query: '灯箱' }, { ids: [id] }]) {
    const [item] = recall(db, { ...params, viewer: { lead: true } }).items;
    assert.equal(item.recordedAt, new Date(now).toISOString());
    assert.equal(item.precondition, '仅旧式面板');
    assert.equal(item.exception, '跳过校准中的灯箱');
    assert.equal(item.outcome, 'failure');
    assert.deepEqual(item.steps, ['比对铭牌', '复核读数']);
  }
  db.prepare('UPDATE b_items SET steps = ?, updated_at = ? WHERE id = ?').run('[', now + 1, id);
  const [legacy] = recall(db, { ids: [id] }).items;
  assert.equal(legacy.updatedAt, new Date(now + 1).toISOString());
  assert.equal('steps' in legacy, false, '损坏的历史字段不产生操作步骤');
});
