import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { headlines, renderHeadlines } from '../src/headlines.js';
import { openSeat } from '../src/org.js';
import { queryTerms } from '../src/db.js';

const fresh = () => openIndex(':memory:');
const viewer = { member: 'gameX/art', projects: ['gameX'] };

const add = (db, over) => write(db, {
  kind: 'fact',
  sourceType: 'verified',
  evidence: '核对过',
  supports: [],
  ifWrong: '这条若是错的，行为会不同',
  // lesson 现在必须显式给 scope（v7）：岗位级经验默认落 post
  ...(over?.kind === 'lesson' ? { scope: 'post:art-lead' } : {}),
  ...over,
});

/** 造 10 条都命中「验收」的条目（词面充足）。 */
const seedTen = (db) => {
  const ids = [];
  for (let i = 1; i <= 10; i++) {
    ids.push(add(db, { title: `验收流程第${i}条 走查要点` }).id);
  }
  return ids;
};

test('词面命中充足（≥8）→ mode=titles，且 hits 非空', () => {
  const db = fresh();
  seedTen(db);
  const r = headlines(db, { query: '验收', viewer });
  assert.equal(r.mode, 'titles');
  assert.ok(r.items.length >= 8, `应给出 ≥8 条标题，实际 ${r.items.length}`);
  assert.ok(r.items[0].hits.length > 0, '标题旁必须附命中词');
  assert.ok(r.items[0].hits.includes('验收'));
  db.close();
});

test('少量精准命中照常给标题，不因不足 8 条而隐藏', () => {
  const db = fresh();
  // 岗位级经验只对「本席位所属岗位」可见：先给席位挂上 post
  openSeat(db, { seat_id: 'gameX/art', post_id: 'art-lead', project_id: 'gameX' });
  add(db, { kind: 'lesson', title: '验收流程第一条 走查要点' });
  add(db, { kind: 'method', title: '验收流程第二条 走查要点' });
  const r = headlines(db, { query: '验收', viewer });
  assert.equal(r.mode, 'titles');
  assert.equal(r.items.length, 2, '两条精准命中必须都露出来');
  assert.ok(r.items.every((x) => x.hits.length > 0));
  db.close();
});

test('查询有词但零命中时才切坐标系', () => {
  const db = fresh();
  add(db, { title: '部署流程走灰度', scope: 'project:gameX' });
  const r = headlines(db, { query: '验收', viewer });
  assert.equal(r.mode, 'vocab');
  assert.deepEqual(r.items, []);
  assert.ok(r.vocab.dist.type.length > 0);
  db.close();
});

test('空查询退化成坐标系，且坐标系里没有时间维', () => {
  const db = fresh();
  seedTen(db);
  const r = headlines(db, { query: '', viewer });
  assert.equal(r.mode, 'vocab');
  assert.deepEqual(r.items, [], '没有 pinned 时 items 应为空，不能拿 20 条按时间排的标题充数');
  assert.ok(r.vocab.dist.type.length > 0, '坐标系必须有分布');
  assert.equal('recent' in r.vocab, false, 'recent 是时间维，不该留在坐标系里');
  db.close();
});

test('图邻居最多占 5 条，不会把词面命中挤掉', () => {
  const db = fresh();
  const lexical = seedTen(db);
  const neighbors = [];
  for (let i = 1; i <= 8; i++) {
    neighbors.push(add(db, { title: `图邻居条目第${i}号` }).id);
  }
  const edge = db.prepare('INSERT INTO b_edges(from_id, to_id, kind, weight) VALUES (?,?,?,?)');
  for (const id of neighbors) edge.run(lexical[0], id, 'handoff', 1.0);

  const r = headlines(db, { query: '验收', viewer });
  assert.equal(r.mode, 'titles');
  const graph = r.items.filter((x) => x.via === 'graph');
  assert.ok(graph.length <= 5, `图邻居应被限到 5 条，实际 ${graph.length}`);
  assert.ok(r.items.filter((x) => x.via === 'text').length > 0, '词面命中仍在');
  db.close();
});

test('pinned 排最前', () => {
  const db = fresh();
  const ids = seedTen(db);
  const pinnedId = ids[9];
  db.prepare('UPDATE b_items SET pinned = 1 WHERE id = ?').run(pinnedId);

  const r = headlines(db, { query: '验收', viewer });
  assert.equal(r.mode, 'titles');
  assert.equal(r.items[0].id, pinnedId);
  assert.equal(r.items[0].via, 'pinned');
  db.close();
});

test('scope 闸门：别人的席位私有条目不进我的标题层', () => {
  const db = fresh();
  seedTen(db);
  add(db, { title: '验收流程私有备注', scope: 'member:gameY/bob' });

  const r = headlines(db, { query: '验收', viewer });
  assert.equal(r.mode, 'titles');
  assert.ok(r.items.every((x) => x.scope !== 'seat:gameY/bob'), '不该看到别人的私有条目');
  db.close();
});

test('renderHeadlines：titles 模式渲染出可读文本', () => {
  const db = fresh();
  const ids = seedTen(db);
  const titles = renderHeadlines(headlines(db, { query: '验收', viewer }));
  assert.match(titles, /## 可能相关/);
  assert.match(titles, /验收流程第1条/, '标题要出现在渲染结果里');
  assert.match(titles, new RegExp(ids[0]), '必须给出 recall ids 能直接使用的条目 id');
  assert.match(titles, /\[验收\]/, '命中词要出现在渲染结果里');
  db.close();
});

test('renderHeadlines：vocab 模式渲染出分布（不带时间维）', () => {
  const db = fresh();
  // 岗位级 lesson 只对「本席位所属岗位」可见：先挂 seat→post
  openSeat(db, { seat_id: 'gameX/art', post_id: 'art-lead', project_id: 'gameX' });
  add(db, { kind: 'lesson', title: '单条条目' });
  const text = renderHeadlines(headlines(db, { query: '验收', viewer }));
  assert.match(text, /## 我的记忆分布/);
  assert.match(text, /类型：/, 'dist 有数据就该渲染出类型分布');
  db.close();
});

test('vocab 模式下 pinned 仍可见 —— 那正是最需要它的时刻', () => {
  const db = fresh();
  const p = add(db, {
    kind: 'preference', title: '用中文回答', sourceType: 'user-stated', evidence: '用户明确要求',
  });
  db.prepare('UPDATE b_items SET pinned = 1 WHERE id = ?').run(p.id);
  add(db, { title: '与查询无关的条目' });

  const r = headlines(db, { query: '', viewer });
  assert.equal(r.mode, 'vocab');
  assert.ok(r.items.some((x) => x.id === p.id), 'vocab 模式恰恰是最需要露出 pinned 的时刻');
  assert.equal(r.items.find((x) => x.id === p.id).via, 'pinned');
  // 需求 3 的唯一防线：vocab 里出现的每一条都必须是「人钉的」，
  // 绝不允许有按 updated_at 排进来的条目（那才是"按时间召回"）。
  assert.ok(r.items.every((x) => x.via === 'pinned'), 'vocab 模式不得塞入非 pinned 的时间序条目');
  db.close();
});

// ── 查询切分是**共享的一份**，且单字查询不许变成"什么都没搜到" ──

test('单字查询：「召」必须能召回含「召回」的条目（旧口径对单字返回空词表 → 静默 0 命中）', () => {
  const db = fresh();
  // ⚠ 只查「召」：单字落在两字词中间时**不成 bigram、不入索引**（实测 `"召"`=0 条、`"召回"`=1 条）。
  // 造 16 条含「召回」的条目：标题层低于阈值 8 会按设计切"坐标系模式"（不列标题），
  // 那条降级路径有它自己的用例；这里要测的是**词面这条路本身通不通**。
  const ids = [];
  for (let i = 1; i <= 16; i++) ids.push(add(db, { title: `召回流程第${i}条 先看分布再取正文`, scope: 'project:gameX' }).id);
  const r = headlines(db, { query: '召', viewer });
  assert.equal(r.lexicalError, undefined, '合法查询不该进错误分支');
  assert.equal(r.mode, 'titles', '命中 16 条应走标题模式（低于阈值 8 才切坐标系）');
  assert.ok(r.items.some((x) => ids.includes(x.id)), `单字查询应命中，实际 ${r.items.map((x) => x.title).join(' / ')}`);
  db.close();
});

test('跨词边界不许拼出伪 bigram：「包管理 器」只出 包管/管理/器*，不出 "理器"', () => {
  // 单字词现在输出**前缀片段** `器*`（入库侧不存单字 bigram，只能按前缀匹配）
  assert.deepEqual(queryTerms('包管理 器'), ['"包管"', '"管理"', '器*']);
  assert.deepEqual(queryTerms('召'), ['召*']);
  assert.deepEqual(queryTerms('  '), []);
});

// ── v24 回归：URL/英文问句不再被 bigram 碎片误召回；多词项查询只留覆盖度够的条目 ──

const leadViewer = { member: 'lead', projects: [], lead: true };

test('截图同款 URL 查询：不注入任何标题（URL 不切碎，中文实词零命中）', () => {
  const db = fresh();
  add(db, { title: 'desktop 档记忆已从 mnemon 切到 dsh-mind', scope: 'org' });
  add(db, { title: '隐藏 PowerShell sleep 20 秒的 Run 自启项会拖掉后面所有自启程序', scope: 'org' });
  add(db, { title: 'schema 版本线重排后不能只看 user_version', scope: 'org' });
  const r = headlines(db, {
    query: 'https://github.com/MoyerZhang-Claude/link-downloader 值得使用吗',
    viewer: leadViewer,
  });
  assert.equal(r.mode, 'vocab', '零命中才切坐标系；turn-context 在 vocab 模式不会注入标题');
  assert.equal(renderHeadlines(r).includes('## 可能相关'), false);
  db.close();
});

test('无 URL 的纯英文问句不再靠 "-d"/"er" 等碎片命中；真正含该词条的条目仍能召回', () => {
  const db = fresh();
  add(db, { title: '隐藏 PowerShell sleep 20 秒的 Run 自启项会拖掉后面所有自启程序', scope: 'org' });
  add(db, { title: 'desktop 档记忆已从 mnemon 切到 dsh-mind', scope: 'org' });
  add(db, { title: 'schema 版本线重排后不能只看 user_version', scope: 'org' });
  let r = headlines(db, { query: 'Is link-downloader worth using?', viewer: leadViewer });
  assert.equal(r.mode, 'vocab', '库里没有任何 link/downloader 词项，不许靠子串碎片命中');
  assert.equal(headlines(db, { query: 'er', viewer: leadViewer }).mode, 'vocab', '双字母碎片不是词项');
  add(db, { title: 'link-downloader 项目评估记录', scope: 'org' });
  r = headlines(db, { query: 'Is link-downloader worth using?', viewer: leadViewer });
  assert.equal(r.mode, 'titles');
  assert.deepEqual(r.items.map((x) => x.title), ['link-downloader 项目评估记录'], '整词命中且闸门只留覆盖两个词项的那条');
  db.close();
});

test('相关性闸门：只命中 dsh/mind 等泛词、未覆盖查询主体的条目被挡掉', () => {
  const db = fresh();
  add(db, { title: 'desktop 档记忆已从 mnemon 切到 dsh-mind', scope: 'org' });
  add(db, { title: 'dsh-mind 真库存本地 SQLite', scope: 'org' });
  add(db, { title: 'dsh-mind 种子集加语义通道', scope: 'org' });
  add(db, { title: 'dsh-mind 公开仓库不得含个人痕迹', scope: 'org' });
  const r = headlines(db, { query: 'desktop 档记忆切到 dsh-mind 后怎么配置', viewer: leadViewer });
  assert.equal(r.mode, 'titles');
  assert.deepEqual(r.items.map((x) => x.title), ['desktop 档记忆已从 mnemon 切到 dsh-mind'],
    '覆盖 desktop/记忆/切到/dsh/mind 的目标保留；只共享 dsh/mind 的无关条目不得占名额');
  db.close();
});

test('中英混合查询：PowerShell、user_version 等标识符按整词/子词命中目标，不拉进无关条目', () => {
  const db = fresh();
  add(db, { title: '隐藏 PowerShell sleep 20 秒的 Run 自启项会拖掉后面所有自启程序', scope: 'org' });
  add(db, { title: 'schema 版本线重排后不能只看 user_version', scope: 'org' });
  add(db, { title: 'dsh-mind 种子集加语义通道', scope: 'org' });
  const a = headlines(db, { query: 'PowerShell 开机自启项为什么拖慢启动', viewer: leadViewer });
  assert.deepEqual(a.items.map((x) => x.title), ['隐藏 PowerShell sleep 20 秒的 Run 自启项会拖掉后面所有自启程序']);
  assert.ok(a.items[0].hits.includes('PowerShell'), '命中词展示标题里原样的整词，不是 "er" 之类碎片');
  const b = headlines(db, { query: 'memory schema migration user_version missing table', viewer: leadViewer });
  assert.deepEqual(b.items.map((x) => x.title), ['schema 版本线重排后不能只看 user_version']);
  db.close();
});
