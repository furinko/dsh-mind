/**
 * 巩固（maintain）：**只报告，不自动裁决**。
 *
 * 为什么不做自动处理：`disputed` 要先知道"哪条对"，`冷条目` 要先知道"检索没坏"，
 * 这两件事本库都判断不了（memory-spec §五 已论证过）。能自动做的只有一件事——
 * 把它们**列出来**，让下一棒（人或模型）看一眼。
 *
 * 三个信号：
 *   ① 冲突超期   —— disputed 超过 N 天没人裁决，大概率是没人知道该问谁
 *   ② 长期零命中 —— 90 天没被召回：可能是噪音，也可能是检索坏了（不可分，所以只报告）
 *   ③ 工具过期   —— tool_verify_at 已过，用法可能已经不对
 *
 * @module mind/maintain
 */

import { bigrams } from './db.js';

const DAY = 86_400_000;

/** 标题的 bigram 集合（与召回同一套切法，不另造一份）。 */
const grams = (text) => new Set(bigrams(String(text ?? '')).split(' ').filter(Boolean));

/** Jaccard；空集返回 0（不算相似）。 */
function sim(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * 归纳候选：同一 scope + kind 下，**证据为空**（derived_from=[]）且标题相近的 3 条以上。
 *
 * 为什么要"证据为空"：已经由某条证据归纳出来的条目不该再被归纳一次，
 * 否则巩固会把 `derived_from` 一层层套起来，最后没人知道原始出处是哪几条。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{minSize?:number, minSim?:number, limit?:number}} [opts]
 * @returns {Array<{key:string, size:number, items:Array<{id:string,title:string}>}>}
 */
export function findMergeCandidates(db, { minSize = 3, minSim = 0.5, limit = 20 } = {}) {
  const rows = db.prepare(`
    SELECT id, title, kind, scope_kind, scope_id
    FROM b_items
    WHERE state = 'active' AND (derived_from = '[]' OR derived_from IS NULL)
  `).all();

  const groups = new Map();
  for (const row of rows) {
    const key = `${row.scope_kind}:${row.scope_id}:${row.kind}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const out = [];
  for (const [key, items] of groups) {
    if (items.length < minSize) continue;
    const sets = items.map((x) => grams(x.title));
    const used = new Set();
    for (let i = 0; i < items.length; i += 1) {
      if (used.has(i)) continue;
      used.add(i);
      const cluster = [i];
      for (let j = i + 1; j < items.length; j += 1) {
        if (used.has(j)) continue;
        if (sim(sets[i], sets[j]) >= minSim) { used.add(j); cluster.push(j); }
      }
      if (cluster.length >= minSize) {
        out.push({ key, size: cluster.length, items: cluster.map((x) => ({ id: items[x].id, title: items[x].title })) });
      }
    }
  }
  return out.slice(0, limit);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{now?:number, disputedDays?:number, coldDays?:number, limit?:number}} [opts]
 * @returns {{at:number, disputed:object[], cold:object[], tools:object[], summary:object}}
 */
export function runMaintain(db, { now = Date.now(), disputedDays = 7, coldDays = 90, limit = 50 } = {}) {
  const disputed = db.prepare(`
    SELECT id, title, scope_kind, scope_id, updated_at
    FROM b_items
    WHERE state = 'disputed' AND updated_at < ?
    ORDER BY updated_at ASC LIMIT ?
  `).all(now - disputedDays * DAY, limit);

  const cold = db.prepare(`
    SELECT id, title, scope_kind, scope_id, created_at
    FROM b_items
    WHERE state IN ('active','disputed') AND hit_count = 0 AND created_at < ?
    ORDER BY created_at ASC LIMIT ?
  `).all(now - coldDays * DAY, limit);

  const tools = db.prepare(`
    SELECT id, title, tool_verify_at
    FROM b_items
    WHERE tool_verify_at IS NOT NULL AND tool_verify_at < ?
    ORDER BY tool_verify_at ASC LIMIT ?
  `).all(now, limit);

  const candidates = findMergeCandidates(db);

  return {
    at: now,
    disputed,
    cold,
    tools,
    candidates,
    summary: {
      disputed: disputed.length,
      cold: cold.length,
      tools: tools.length,
      candidates: candidates.length,
      total: disputed.length + cold.length + tools.length + candidates.length,
    },
  };
}

/**
 * 一行人读摘要（装配期日志与 CLI 共用一份措辞，避免两处各写一句）。
 * @param {ReturnType<typeof runMaintain>} report
 * @returns {string}
 */
export function summarize(report) {
  const { summary } = report;
  if (summary.total === 0) return '巩固体检：无待处理项';
  return `巩固体检：冲突超期 ${summary.disputed} · 长期零命中 ${summary.cold}`
    + ` · 工具过期 ${summary.tools} · 可归纳 ${summary.candidates}`;
}
