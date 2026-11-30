/**
 * 性能基准 —— 装配 / 召回 / 写入。
 *
 * 纪律：每组预热 20 次再计时（第一次含 JIT 与建表），计时走 process.hrtime.bigint()，
 * 库一律 :memory:，不落盘、不引外部依赖。任一基准未达标 → 退出码 1。
 *
 * 跑法（node 不在 PATH，须给绝对路径）：node scripts/bench.mjs
 */
import { openIndex, stats } from '../src/db.js';
import { allocate } from '../src/assemble.js';
import { recall } from '../src/recall.js';
import { remember } from '../src/memory.js';

const WARMUP = 20;
const RUNS = 200;
const WRITES = 1000;
const SEEDS = 5000;

/** 中文词表刻意避开指代词（入库校验会把「这个/该/此/其/它」判为不自包含）。 */
const CJK = ['验收', '预算', '排期', '回归', '灰度', '部署', '接口', '延迟', '缓存', '索引',
  '召回', '装配', '人格', '权限', '审计', '归档', '重放', '水位', '边界', '令牌'];
const EN = ['latency', 'budget', 'rollout', 'schema', 'index', 'recall', 'assemble', 'token',
  'quota', 'review', 'bench', 'slo', 'cache', 'graph', 'vector', 'fuse', 'seed', 'edge',
  'claim', 'trust'];
const DOMAINS = ['preference', 'fact', 'lesson', 'method', 'decision', 'person'];
const SOURCES = ['verified', 'user-stated', 'observed', 'imported', 'inferred'];

/** 第 i 条的 claim：四槽按 7/11/13/17 取模，组合由 i mod 17017 唯一决定（不会被去重合并）。 */
function claimOf(i) {
  const cjk = i % 10 < 7; // 中文占 70%
  const pool = cjk ? CJK : EN;
  const a = pool[i % 7];
  const b = pool[(i * 3) % 11];
  const c = pool[(i * 5) % 13];
  const d = pool[(i * 7) % 17];
  return cjk ? `${a}${b}与${c}${d}` : `${a} ${b} and ${c} ${d}`;
}

const hrtime = process.hrtime.bigint;
const toMs = (ns) => Number(ns) / 1e6;
/** 跑一次并返回毫秒。 */
function once(fn) {
  const t = hrtime();
  fn();
  return toMs(hrtime() - t);
}
/** 分位数（升序取第 ceil(p*n) 个）。 */
function percentile(samples, p) {
  const a = [...samples].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.ceil(p * a.length) - 1))];
}

/** ① 装配：50 段（2 段硬预留），跑 200 次。 */
function benchAssemble() {
  const sections = Array.from({ length: 50 }, (_, i) => ({
    id: `s${i}`,
    text: `${CJK[i % CJK.length]}${CJK[(i * 3) % CJK.length]}段正文`.repeat(10),
    tokens: 40 + (i % 30),
    score: (i * 37) % 100,
    mandatory: i < 2,
    order: i,
  }));
  const budget = { reserved: 300, total: 6000 };
  const probe = allocate(sections, budget);
  if (probe.reserved.length !== 2 || probe.picked.length === 0) {
    throw new Error('装配基准的输入没被真正处理（硬预留或竞争池为空），基准无意义');
  }
  for (let i = 0; i < WARMUP; i++) allocate(sections, budget);
  const samples = [];
  for (let i = 0; i < RUNS; i++) samples.push(once(() => allocate(sections, budget)));
  return {
    name: '装配 allocate', goal: 5, samples,
    extra: `50 段 / 2 段硬预留 · 装入 ${probe.picked.length} 段`,
  };
}

/** ② 召回：灌 5000 条（中文 70%），跑 200 次。 */
function benchRecall() {
  const db = openIndex(':memory:');
  const base = Date.now() - SEEDS * 60_000;
  for (let i = 0; i < SEEDS; i++) {
    remember(db, {
      claim: claimOf(i),
      domain: DOMAINS[i % DOMAINS.length],
      sourceType: SOURCES[i % SOURCES.length],
      evidence: `bench:row${i}`,
      now: base + i * 60_000,
    });
  }
  const seeded = stats(db).beliefs;
  if (seeded < SEEDS * 0.98) {
    throw new Error(`灌库失败：只有 ${seeded} 条（预期 ${SEEDS}），被去重合并吃掉了`);
  }
  const q = { query: '验收预算与排期回归', limit: 8, now: Date.now() };
  if (recall(db, q).length === 0) throw new Error('召回零命中（中文 bigram 未生效？）——基准无意义');
  for (let i = 0; i < WARMUP; i++) recall(db, q);
  const samples = [];
  for (let i = 0; i < RUNS; i++) samples.push(once(() => recall(db, q)));
  return { name: '召回 recall', goal: 50, samples, extra: `库内 ${seeded} 条（中文 70%）· limit 8` };
}

/** ③ 写入：连写 1000 条不同 claim，报总额与单条均值。 */
function benchRemember() {
  const db = openIndex(':memory:');
  const input = (i) => ({
    claim: claimOf(500 + i),
    domain: DOMAINS[i % DOMAINS.length],
    sourceType: SOURCES[i % SOURCES.length],
    evidence: `bench:w${i}`,
    now: Date.now() - (WRITES - i) * 1000,
  });
  for (let i = 0; i < WARMUP; i++) remember(db, input(i));
  const samples = [];
  const t0 = hrtime();
  for (let i = WARMUP; i < WARMUP + WRITES; i++) samples.push(once(() => remember(db, input(i))));
  const total = toMs(hrtime() - t0);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    name: '写入 remember', goal: 5, samples, pass: mean <= 5,
    extra: `总耗时 ${total.toFixed(1)} ms · 单条均值 ${mean.toFixed(3)} ms · ${WRITES} 条 · 库内 ${stats(db).beliefs} 条`,
  };
}

/** 显示宽度（CJK 记 2 宽），用于表格对齐。 */
const width = (s) => [...String(s)].reduce((n, ch) => n + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));

const rows = [benchAssemble(), benchRecall(), benchRemember()];

console.log('');
console.log(pad('基准', 18) + pad('P50(ms)', 11) + pad('P99(ms)', 11) + pad('目标', 12) + '通过?');
console.log('-'.repeat(60));
for (const r of rows) {
  r.p50 = percentile(r.samples, 0.5);
  r.p99 = percentile(r.samples, 0.99);
  r.pass = r.pass ?? r.p99 <= r.goal;
  console.log(
    pad(r.name, 18) + pad(r.p50.toFixed(3), 11) + pad(r.p99.toFixed(3), 11)
    + pad(`P99 ≤ ${r.goal}`, 12) + (r.pass ? 'PASS' : 'FAIL'),
  );
  console.log(`  ↳ ${r.extra}`);
}
console.log('');

const failed = rows.filter((r) => !r.pass);
if (failed.length > 0) {
  console.error(`未达标 ${failed.length} 项：${failed.map((r) => r.name).join(', ')}`);
  process.exitCode = 1;
}
