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

const DAY = 86_400_000;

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

  return {
    at: now,
    disputed,
    cold,
    tools,
    summary: {
      disputed: disputed.length,
      cold: cold.length,
      tools: tools.length,
      total: disputed.length + cold.length + tools.length,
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
  return `巩固体检：冲突超期 ${summary.disputed} · 长期零命中 ${summary.cold} · 工具过期 ${summary.tools}`;
}
