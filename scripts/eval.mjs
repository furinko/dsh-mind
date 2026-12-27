/**
 * 记忆召回评测：种子语料 → 查询 → 三个数。
 *
 * 为什么要先有它：mind 有 432 个测试，但没有一个数字回答
 * 「用户问的时候，它到底想不想得起来」。
 *
 * 用法：
 *   node scripts/eval.mjs                 # 临时库，跑完即清
 *   node scripts/eval.mjs --json          # 只输出 JSON
 *   node scripts/eval.mjs --vector        # 需 MIND_EMBED_ENDPOINT + MIND_EMBED_MODEL（OpenAI 兼容，本地或远端均可）
 *                                         # 语料先补向量，查询向量走 RRF 与词面融合；缺环境变量直接报错不降级
 *   node scripts/eval.mjs --vector --vector-min=0.5   # 语义候选余弦阈值，缺省 0.5
 *
 * 口径：
 *   Recall@5  金标在返回前 5 条的查询占比（只算有金标的）
 *   MRR@10    金标首次出现的排名倒数的均值
 *   误召回    负例查询（库里没有）返回了 ≥1 条的比例
 *   串项目    查询命中的条目里，scope 与金标不同项目的比例（负例不计）
 */
import { cp, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = pathToFileURL(join(HERE, '..', 'src') + '/').href;
const { openIndex } = await import(SRC + 'db.js');
const { write, setState } = await import(SRC + 'memory.js');
const { recall } = await import(SRC + 'recall.js');
const { createEmbedder, embedMissing } = await import(SRC + 'embed.js');

const jsonOnly = process.argv.includes('--json');
const useVector = process.argv.includes('--vector');
const minRecall = Number((process.argv.find((a) => a.startsWith('--min-recall=')) ?? '').split('=')[1]) || 0;
const vectorMin = Number((process.argv.find((a) => a.startsWith('--vector-min=')) ?? '').split('=')[1]) || 0;
const read = (f) => readFileSync(join(HERE, '..', 'eval', f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

const corpus = read('corpus.jsonl');
const queries = read('queries.jsonl');

let dir = null;
let db = null;
try {
  dir = mkdtempSync(join(tmpdir(), 'mind-eval-'));
  db = openIndex(join(dir, 'eval.db'));

  /** key → 写入后的真实 id；不建这层映射，金标永远对不上。 */
  const idOf = new Map();
  const scopeOf = new Map();

  for (const item of corpus) {
    const { key, state, ...input } = item;
    const r = write(db, input);
    if (!r.ok) throw new Error(`种子 ${key} 写入失败：${r.reason}`);
    if (state) setState(db, r.id, state);
    idOf.set(key, r.id);
    scopeOf.set(key, input.scope);
  }

  // --vector：只有 MIND_EMBED_ENDPOINT/MODEL 都给了才生效；缺一个就如实报错，
  // 不静默降级——否则"跑了向量版"和"跑了词面版"会得到同一个数还被当成结论。
  let embedder = null;
  if (useVector) {
    embedder = createEmbedder({
      endpoint: process.env.MIND_EMBED_ENDPOINT,
      model: process.env.MIND_EMBED_MODEL,
      apiKey: process.env.MIND_EMBED_KEY,
    });
    if (!embedder) throw new Error('--vector 需要 MIND_EMBED_ENDPOINT 与 MIND_EMBED_MODEL');
    const r = await embedMissing(db, embedder, { limit: corpus.length });
    if (r.remaining > 0) throw new Error(`向量没补齐：剩余 ${r.remaining}`);
  }

  const buckets = {};
  let hit5 = 0, scored = 0, mrrSum = 0, negTotal = 0, negFalse = 0, crossTotal = 0, crossBad = 0;
  const detail = [];

  for (const item of queries) {
    const goldIds = new Set((item.gold ?? []).map((k) => idOf.get(k)));
    // 这里只评测指定项目的查询。根会话未限定项目时的跨项目查证另测。
    const viewer = { member: 'lead', projects: item.project ? [item.project] : [], lead: false };
    const queryVector = embedder ? await embedder.embedOne(item.q) : null;
    const r = recall(db, { query: item.q, limit: 10, viewer, ...(queryVector ? { queryVector } : {}), ...(vectorMin ? { vectorMin } : {}) });
    const ids = r.items.map((x) => x.id);
    const top5 = ids.slice(0, 5);
    const rank = ids.findIndex((id) => goldIds.has(id));
    const b = (buckets[item.bucket] ??= { n: 0, hit5: 0 });
    b.n += 1;
    if (goldIds.size === 0) {
      negTotal += 1;
      if (ids.length > 0) negFalse += 1;
      detail.push({ id: item.id, bucket: item.bucket, returned: ids.length, hit: null });
      continue;
    }
    scored += 1;
    const ok = top5.some((id) => goldIds.has(id));
    if (ok) { hit5 += 1; b.hit5 += 1; }
    if (rank >= 0) mrrSum += 1 / (rank + 1);
    // 串项目：只比 project 级作用域。
    // org 是所有项目共享的；post/seat 是岗位与席位（跨项目），三者都不是「串项目」。
    const [goldKind, goldId] = (scopeOf.get(item.gold[0]) ?? '').split(':');
    for (const x of r.items) {
      if (goldIds.has(x.id)) continue;
      const [kind, id] = String(x.scope).split(':');
      if (kind !== 'project' || goldKind !== 'project') continue;
      crossTotal += 1;
      if (id !== goldId) crossBad += 1;
    }
    detail.push({ id: item.id, bucket: item.bucket, rank, returned: ids.length, hit: ok });
  }

  const summary = {
    corpus: corpus.length,
    queries: queries.length,
    recall_at_5: scored ? Number((hit5 / scored).toFixed(3)) : 0,
    mrr_at_10: scored ? Number((mrrSum / scored).toFixed(3)) : 0,
    false_recall: negTotal ? Number((negFalse / negTotal).toFixed(3)) : 0,
    cross_project_rate: crossTotal ? Number((crossBad / crossTotal).toFixed(3)) : 0,
    buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, `${v.hit5}/${v.n}`])),
  };

  if (jsonOnly) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log('— 评测基线 —');
    console.log(JSON.stringify(summary, null, 2));
    console.log('\n逐条：');
    for (const d of detail) {
      const rank = d.hit === null ? 'n/a' : d.rank < 0 ? 'miss' : d.rank + 1;
      console.log(`  ${d.id.padEnd(4)} ${d.bucket.padEnd(10)} rank=${rank} 返回=${d.returned}`);
    }
  }

  // CI 闸：低于基线就红，避免"改了召回，没人发现它变差了"。
  if (minRecall && summary.recall_at_5 < minRecall) {
    console.error(`Recall@5 ${summary.recall_at_5} 低于门槛 ${minRecall}`);
    process.exitCode = 1;
  }
} finally {
  // 关库与删目录各自兜底：db.close 抛错也要删掉 mind-eval-*，不留下半截临时库。
  try {
    db?.close();
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
}
