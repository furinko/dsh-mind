import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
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
