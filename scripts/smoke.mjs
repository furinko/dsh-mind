/**
 * 手动冒烟：在工程师写正式测试之前，先确认 src 的核心路径能跑通。
 * 跑法：node scripts/smoke.mjs
 */
import { openIndex, stats, catalog } from '../src/db.js';
import { write, supersede } from '../src/memory.js';
import { recall } from '../src/recall.js';
import { headlines, renderHeadlines } from '../src/headlines.js';
import { maturity } from '../src/maturity.js';

const db = openIndex(':memory:');
const lookup = (id) => db.prepare('SELECT state FROM b_items WHERE id = ?').get(id);

// ① 批量写入（标题层要 ≥8 条才走 titles 模式）
for (let i = 0; i < 10; i++) {
  write(db, {
    kind: 'fact',
    title: `项目约定第${i}条测试规则`,
    sourceType: 'verified',
    evidence: '跑过一遍确认',
    scope: 'project:gameX',
    supports: [],
  });
}
console.log('[1] stats', stats(db));
console.log('[2] catalog', catalog(db));

// ② 成熟度：两条证据 → concluded
const a = write(db, {
  kind: 'preference', title: '用户偏好先给结论',
  sourceType: 'user-stated', evidence: '先说结论', supports: [],
});
const b = write(db, {
  kind: 'preference', title: '用户不喜欢被反问确认',
  sourceType: 'user-stated', evidence: '别问了直接做', supports: [],
});
const c = write(db, {
  kind: 'preference', title: '用户偏好简短回复且不要反问',
  sourceType: 'inferred', evidence: '多次观察所得',
  supports: [], derivedFrom: [a.id, b.id],
});
const rowC = db.prepare('SELECT * FROM b_items WHERE id = ?').get(c.id);
console.log('[3] maturity(2 条证据)', maturity(rowC, lookup), '← 应为 concluded');

// ③ 负证据降级
db.prepare("UPDATE b_items SET outcome = 'failure' WHERE id = ?").run(c.id);
const rowC2 = db.prepare('SELECT * FROM b_items WHERE id = ?').get(c.id);
console.log('[4] maturity(负证据)', maturity(rowC2, lookup), '← 应为 observed');

// ④ 标题层：词面充足
const h1 = headlines(db, { query: '项目约定', viewer: { member: 'gameX/art', projects: ['gameX'] } });
console.log('[5] headlines mode', h1.mode, '条数', h1.items.length, '← 应为 titles');
console.log('    首条 hits:', JSON.stringify(h1.items[0]?.hits));

// ⑤ 标题层：无词可匹配 → 坐标系
const h2 = headlines(db, { query: '继续', viewer: { member: 'lead', projects: ['gameX'] } });
console.log('[6] headlines("继续") mode', h2.mode, '← 应为 vocab');
console.log(renderHeadlines(h2));

// ⑥ 召回 + missing
const r = recall(db, { ids: [a.id, 'nope'] });
console.log('[7] recall 条数', r.items.length, 'missing', JSON.stringify(r.missing));

// ⑦ 取代链
const s = supersede(db, a.id, {
  kind: 'preference', title: '用户要求先说结论再展开',
  sourceType: 'user-stated', evidence: '以后都先说结论',
});
console.log('[8] supersede', s.ok, '旧条状态',
  db.prepare('SELECT state FROM b_items WHERE id = ?').get(a.id).state);

db.close();
console.log('SMOKE OK');
