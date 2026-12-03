/**
 * 召回质量探针：拿真实库跑几条查询，人眼看结果合不合理。
 * 这不是测试，是"这东西到底好不好用"的体感检查。
 *
 * 跑法：node scripts/recall-probe.mjs [库路径]
 *
 * ⚠ 形状：`recall()` 返回的是 **`{ items, missing }`**（不是数组）。
 *   第一版按数组读（`hits.length` / `hits.items ?? h` 混着来），于是每条都打印
 *   `undefined 条`、`missing` 也从不显示——**探针本身没人管，也会骗人**。
 */
import { DatabaseSync } from 'node:sqlite';
import { recall } from '../src/recall.js';
import { mindDbPath } from './mind-paths.mjs';

const DB = process.argv[2] ?? mindDbPath();
const db = new DatabaseSync(DB, { readOnly: true });

const QUERIES = [
  '包管理器用什么',
  '部署前要检查什么',
  '记忆怎么整理',
  '代码重构的边界',
  '用户喜欢什么样的回答',
];

const viewer = { member: 'lead', projects: ['repos'] };

console.log(`库：${DB}`);
for (const q of QUERIES) {
  const r = recall(db, { query: q, viewer, limit: 3 });
  const items = r.items ?? [];
  const miss = r.missing ?? [];
  // `missing` 是**按 id 直取却没取到**（id 拼错 / 不存在），不是"召回没命中"——
  // 两者混着会让人以为"库里没有"。这轮已经栽过一次同类（`post:` 拼错 → 永久取不回）。
  console.log(`\n【${q}】→ ${items.length} 条${miss.length ? `｜missing（按 id 直取未取到，不是"召回没命中"）：${miss.join(', ')}` : ''}`);
  if (!items.length) console.log('  （词面未命中）');
  items.forEach((h, i) => {
    console.log(`  #${i + 1}  ${h.title ?? h.claim ?? ''}`);
    console.log(`       ${h.why ?? h.reason ?? ''}`);
  });
}

db.close();
