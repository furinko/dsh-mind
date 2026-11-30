/**
 * 装配 —— 一段硬预留 + 一个统一竞争池。
 *
 * 为什么不是配额拼接：按池分配名额，每加一个池子就要重新调比例，
 * 调一次就有另一个池子被饿死（DSHOME 实测：项目层 32 条 vs 通用层 0 条）。
 * 这里只做两件事——硬预留不给淘汰，其余全局排序装到装不下为止。
 *
 * @module mind/assemble
 */

/**
 * @typedef {object} Section
 * @property {string} id      段标识
 * @property {string} text    正文
 * @property {number} tokens  估算 token 数
 * @property {number} score   竞争分（越大越优先）；硬预留段忽略
 * @property {boolean} [mandatory] 是否硬预留
 * @property {number} [order] 硬预留段的固定顺序
 */

/**
 * 粗估 token：中日韩按 1.6 字/token，其余按 4 字符/token。
 * 只用于预算控制，不用于计费——误差 ±15% 可接受。
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk / 1.6 + other / 4);
}

/**
 * 按预算装配。
 *
 * 规则：
 * 1. 硬预留段全部保留；若本身超预算，按 order 从后往前砍（人格永远最先保）。
 * 2. 其余段按 score 降序贪心装入，装不下就跳过（不截断，避免半句话）。
 * 3. 返回被丢弃的段及原因，便于诊断「为什么它没被带上」。
 *
 * @param {Section[]} sections
 * @param {{reserved:number, total:number}} budget
 * @returns {{reserved:Section[], picked:Section[], dropped:{id:string,reason:string}[], used:number}}
 */
export function allocate(sections, budget) {
  const reservedAll = sections
    .filter((s) => s.mandatory)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const dropped = [];

  // ① 硬预留：超了就砍尾部
  let reservedUsed = reservedAll.reduce((a, s) => a + s.tokens, 0);
  const reserved = [...reservedAll];
  while (reservedUsed > budget.reserved && reserved.length > 1) {
    const cut = reserved.pop();
    reservedUsed -= cut.tokens;
    dropped.push({ id: cut.id, reason: 'reserved_overflow' });
  }

  // ② 竞争池：全局按分排序，装到装不下
  const left = budget.total - reservedUsed;
  const pool = sections
    .filter((s) => !s.mandatory)
    .sort((a, b) => b.score - a.score);

  const picked = [];
  let used = 0;
  for (const s of pool) {
    if (used + s.tokens <= left) {
      picked.push(s);
      used += s.tokens;
    } else {
      dropped.push({ id: s.id, reason: 'no_budget' });
    }
  }

  return { reserved, picked, dropped, used: reservedUsed + used };
}

/**
 * 把装配结果渲染成宿主可用的段落数组。
 *
 * 硬预留在前（吃满前缀缓存），竞争段按装配顺序在后——
 * 这一段每轮可变，绝不允许回流到前缀。
 *
 * @param {{reserved:Section[], picked:Section[]}} result
 * @returns {{name:string, order:number, text:string}[]}
 */
export function render(result) {
  const out = [];
  result.reserved.forEach((s, i) => {
    out.push({ name: s.id, order: i, text: s.text });
  });
  result.picked.forEach((s, i) => {
    out.push({ name: s.id, order: 1000 + i, text: s.text });
  });
  return out;
}
