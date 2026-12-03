/**
 * 性能基准 —— 召回 / 写入。
 *
 * 纪律：每组预热 20 次再计时（第一次含 JIT 与建表），计时走 process.hrtime.bigint()，
 * 库一律 :memory:，不落盘、不引外部依赖。任一基准未达标 → 退出码 1。
 *
 * v3 使用 write({ kind, title, sourceType, evidence, ifWrong, supports, scope }) 与
 * recall({ query, viewer, limit })；任何灌库失败或召回零命中都会让基准失败。
 *
 * 跑法（node 不在 PATH，须给绝对路径）：node scripts/bench.mjs
 */
import { openIndex, stats } from '../src/db.js';
import { recall } from '../src/recall.js';
import { write } from '../src/memory.js';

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
const DOMAINS = ['preference', 'fact', 'lesson', 'method', 'decision', 'tool'];
const SOURCES = ['verified', 'user-stated', 'observed', 'imported', 'inferred'];

/** 第 i 条标题：词槽组合 + 重复唯一编号，避免近似标题触发 Jaccard 冲突。 */
function claimOf(i) {
  const cjk = i % 10 < 7; // 中文占 70%
  const pool = cjk ? CJK : EN;
  const a = pool[i % 7];
  const b = pool[(i * 3) % 11];
  const c = pool[(i * 5) % 13];
  const d = pool[(i * 7) % 17];
  const stem = cjk ? `${a}${b}与${c}${d}` : `${a} ${b} and ${c} ${d}`;
  return `${stem} row${i}row${i}row${i}`;
}

function inputOf(i, evidence) {
  return {
    kind: DOMAINS[i % DOMAINS.length],
    title: claimOf(i),
    sourceType: SOURCES[i % SOURCES.length],
    evidence,
    ifWrong: '基准条目若错误，对应测试行为会不同',
    supports: [],
    scope: 'project:bench',
  };
}

function writeChecked(db, input) {
  const result = write(db, input);
  if (!result.ok) throw new Error(`基准写入失败（${input.title}）：${result.reason ?? '未知原因'}`);
  return result;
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

/** ② 召回：灌 5000 条（中文 70%），跑 200 次。 */
function benchRecall() {
  const db = openIndex(':memory:');
  const base = Date.now() - SEEDS * 60_000;
  for (let i = 0; i < SEEDS; i++) {
    writeChecked(db, {
      ...inputOf(i, `bench:row${i}`),
      now: base + i * 60_000,
    });
  }
  const seeded = stats(db).items;
  if (seeded < SEEDS * 0.98) {
    throw new Error(`灌库失败：只有 ${seeded} 条（预期 ${SEEDS}），被去重合并吃掉了`);
  }
  const q = { query: claimOf(0), limit: 8, viewer: { member: 'lead', projects: ['bench'] } };
  const runRecall = () => {
    const result = recall(db, q);
    if (result.items.length === 0) throw new Error('召回零命中（中文 bigram 未生效？）——基准无意义');
    return result;
  };
  runRecall();
  for (let i = 0; i < WARMUP; i++) runRecall();
  const samples = [];
  for (let i = 0; i < RUNS; i++) samples.push(once(runRecall));
  const result = { name: '召回 recall', goal: 50, samples, extra: `库内 ${seeded} 条（中文 70%）· limit 8` };
  db.close();
  return result;
}

/** ③ 写入：连写 1000 条不同 claim，报总额与单条均值。 */
function benchRemember() {
  const db = openIndex(':memory:');
  const input = (i) => ({
    ...inputOf(500 + i, `bench:w${i}`),
    now: Date.now() - (WRITES - i) * 1000,
  });
  for (let i = 0; i < WARMUP; i++) writeChecked(db, input(i));
  const samples = [];
  const t0 = hrtime();
  for (let i = WARMUP; i < WARMUP + WRITES; i++) samples.push(once(() => writeChecked(db, input(i))));
  const total = toMs(hrtime() - t0);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const result = {
    name: '写入 write', goal: 5, metric: '均值', samples, pass: mean <= 5,
    extra: `总耗时 ${total.toFixed(1)} ms · 单条均值 ${mean.toFixed(3)} ms · ${WRITES} 条 · 库内 ${stats(db).items} 条`,
  };
  db.close();
  return result;
}

/** 显示宽度（CJK 记 2 宽），用于表格对齐。 */
const width = (s) => [...String(s)].reduce((n, ch) => n + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));

const rows = [benchRecall(), benchRemember()];

console.log('');
console.log(pad('基准', 18) + pad('P50(ms)', 11) + pad('P99(ms)', 11) + pad('目标', 12) + '通过?');
console.log('-'.repeat(60));
for (const r of rows) {
  r.p50 = percentile(r.samples, 0.5);
  r.p99 = percentile(r.samples, 0.99);
  r.pass = r.pass ?? r.p99 <= r.goal;
  console.log(
    pad(r.name, 18) + pad(r.p50.toFixed(3), 11) + pad(r.p99.toFixed(3), 11)
    + pad(`${r.metric ?? 'P99'} ≤ ${r.goal}`, 12) + (r.pass ? 'PASS' : 'FAIL'),
  );
  console.log(`  ↳ ${r.extra}`);
}
console.log('');

const failed = rows.filter((r) => !r.pass);
if (failed.length > 0) {
  console.error(`未达标 ${failed.length} 项：${failed.map((r) => r.name).join(', ')}`);
  process.exitCode = 1;
}
