/**
 * 召回评测：拿标注好的 golden 用例集量词面覆盖率（P10 基线工具）。
 *
 * 跑法：node scripts/eval-recall.mjs --golden <golden.json> [--db <path>] [--limit 8]
 * golden 形状：{ real:[{q, expect:[标题...]}], paraphrase:[...], negative:[{q}] }
 *   expect 用**标题精确匹配**解析为 id（只认 active/disputed），解析不到直接抛——
 *   标错一条不许静默跳过。negative 组期望 search 模式静默（返回空）。
 *
 * 为什么 golden 不入仓：真实原话与记忆标题来自本机真库，会话与条目内容属私有数据。
 * 本脚本只量数：coverage = 命中的期望条目 / 期望条目总数（按条目计，不按用例）；
 * 负样本组报 silent/noisy/crash 三态。crash 单独计数——评测崩溃和评测失败是两件事，
 * P10 基线就是被一条真实查询的 FTS 语法错崩出来的（见 STATUS 一·二十一）。
 * 本脚本不是门禁（exit 0 = 测量完成），门禁判断看输出数字与 STATUS 的判读。
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { recall } from '../src/recall.js';
import { KINDS } from '../src/memory.js';
import { MATURITY_WEIGHT } from '../src/maturity.js';
import { mindDbPath } from './mind-paths.mjs';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const goldenPath = opt('--golden');
if (!goldenPath) { console.error('用法: node scripts/eval-recall.mjs --golden <golden.json> [--db <path>]'); process.exit(64); }
const dbPath = opt('--db', mindDbPath());
const limit = Number(opt('--limit', '8'));

const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
const db = new DatabaseSync(dbPath, { readOnly: true });
const live = db.prepare("SELECT id, title FROM b_items WHERE state IN ('active','disputed')").all();
const titleToId = new Map();
for (const r of live) {
  if (titleToId.has(r.title)) throw new Error(`live 标题重复，无法按标题标注: ${r.title}`);
  titleToId.set(r.title, r.id);
}
const idToTitle = new Map(live.map(r => [r.id, r.title]));
const resolve = (titles) => titles.map(t => {
  const id = titleToId.get(t);
  if (!id) throw new Error(`期望标题在 live 条目中找不到（改名/退役？）: ${t}`);
  return id;
});

// 与生产工具层同一组权重（src/index.js 的 recall 工具），避免评测与生产两套口径。
const kinds = KINDS.flatMap(kind => Object.entries(MATURITY_WEIGHT).map(([stage, weight]) => ({ kind, stage, weight })));
const viewer = { member: 'lead', lead: true, projects: [] };

function runGroup(name, cases = [], negative = false) {
  let hits = 0, total = 0, silent = 0, noisy = 0, crash = 0;
  for (const c of cases) {
    let items;
    try {
      items = recall(db, { query: c.q, viewer, limit, kinds, enforceScope: true }).items;
    } catch (e) {
      crash++;
      console.log(`[CRASH ${e.message}] ${JSON.stringify(c.q.slice(0, 80))}`);
      if (!negative) total += resolve(c.expect).length;
      continue;
    }
    const got = items.map(x => x.id);
    if (negative) {
      if (got.length) { noisy++; console.log(`[NOISY] ${JSON.stringify(c.q.slice(0, 60))} → ${got.slice(0, 3).map(id => idToTitle.get(id)).join(' | ')}`); }
      else silent++;
      continue;
    }
    const expectIds = resolve(c.expect);
    total += expectIds.length;
    const found = expectIds.filter(id => got.includes(id));
    hits += found.length;
    if (found.length < expectIds.length) {
      console.log(`[MISS ${found.length}/${expectIds.length}] ${JSON.stringify(c.q.slice(0, 80))}`);
      console.log(`  missed: ${expectIds.filter(id => !got.includes(id)).map(id => idToTitle.get(id)).join(' | ')}`);
      console.log(`  got(${got.length}): ${got.slice(0, limit).map(id => idToTitle.get(id)).join(' | ') || '(空)'}`);
    }
  }
  const s = negative
    ? { group: name, n: cases.length, silent, noisy, crash }
    : { group: name, n: cases.length, coverage: total ? hits / total : null, hits, total, crash };
  console.log('SUMMARY', JSON.stringify(s));
  return s;
}

runGroup('real', golden.real);
runGroup('paraphrase', golden.paraphrase);
runGroup('negative', golden.negative, true);
db.close();
