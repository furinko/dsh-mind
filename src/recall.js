/**
 * 正文层 —— 模型主动取详情。
 *
 * 与标题层的分工：
 * - headlines 每轮自动跑，只给标题，宁多勿精
 * - recall 由模型发起，给正文，要准
 *
 * ⚠ 实现约束（工程师报的阻断 4）：**本文件所有查询必须 SELECT 全字段**。
 * 上次只查了 title/state，导致 maturity 拿到 undefined，全部判成 observed——
 * 不抛错、不告警，测试不专断言就是绿的。
 *
 * @module mind/recall
 */
import { maturity } from './maturity.js';
import { scopeKey, viewerScopes } from './db.js';

/** maturity() 需要的字段。查询里少一列就会静默算错，所以单独列出来当契约（导出以备断言）。 */
export const FULL_COLUMNS = `
  id, kind, title, body, scope_kind, scope_id, owner, trust, source_type, evidence, source_ref,
  state, pinned, supports, derived_from, outcome, if_wrong, precondition, exception,
  steps, tool_version, tool_verify_at, created_at, updated_at
`;


/**
 * @typedef {object} Viewer
 * @property {string} member
 * @property {string[]} projects
 */

/**
 * 取详情。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} q
 * @param {string[]} [q.ids]     按 id 取（标题层之后最常用）
 * @param {string} [q.query]     重新检索
 * @param {Viewer} [q.viewer]
 * @param {number} [q.limit=8]
 * @returns {{items:object[], missing?:string[]}}
 */
export function recall(db, q) {
  const rows = q.ids?.length ? byIds(db, q.ids) : byQuery(db, q);
  // 命中词：与 byQuery **同一个分词口径**（前 6 个 bigram），每个条目最多显示 2 个
  const qbis = q.query ? tokenize(q.query).slice(0, 6) : [];
  const lookup = (id) => db.prepare('SELECT state, outcome FROM b_items WHERE id = ?').get(id);

  const items = rows.map((r) => {
    const m = maturity(r, lookup);
    const stale = isStale(r);
    return {
      id: r.id,
      kind: r.kind,
      title: r.title,
      body: r.body,
      scope: scopeKey(r.scope_kind, r.scope_id),
      trust: r.trust,
      sourceType: r.source_type,
      evidence: r.evidence,
      sourceRef: r.source_ref,
      ifWrong: r.if_wrong ?? null,        // v4 前的老条目是 NULL，正常返回
      state: r.state,
      stage: m.stage,                 // 对外契约不变：仍是字符串
      ...(stale ? { stale: true, staleReason: '工具复验期已过' } : {}),
      why: explain(r, m.stage, stale, m.because, hitsOf(r, qbis)),
    };
  });

  // 体检用：记一次命中。**不参与任何打分**——常用 ≠ 重要。
  if (items.length) touch(db, items.map((x) => x.id));

  const found = new Set(items.map((x) => x.id));
  const missing = (q.ids ?? []).filter((id) => !found.has(id));
  return missing.length ? { items, missing } : { items };
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} ids
 */
function byIds(db, ids) {
  const ph = ids.map(() => '?').join(',');
  return db.prepare(`SELECT ${FULL_COLUMNS} FROM b_items WHERE id IN (${ph})`).all(...ids);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{query:string, viewer?:Viewer, limit?:number}} q
 */
function byQuery(db, q) {
  const limit = Math.min(q.limit ?? 8, 32);
  const bis = tokenize(q.query).slice(0, 6);
  if (bis.length === 0) return [];

  const scopes = viewerScopes(db, q.viewer);

  const expr = bis.map((b) => `"${b.replace(/"/g, '""')}"`).join(' OR ');
  const cond = scopes.map(() => '(i.scope_kind = ? AND i.scope_id = ?)').join(' OR ');
  const rows = db.prepare(`
    SELECT ${FULL_COLUMNS}, i.search_text AS search_text, bm25(b_fts) AS score
    FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
    WHERE b_fts MATCH ? AND state IN ('active','disputed') AND (${cond})
    ORDER BY bm25(b_fts) LIMIT ?
  `).all(expr, ...scopes.flatMap((s) => [s.kind, s.id]), limit);

  // 保持 SQL 的 bm25 顺序：**相关度决定排前面，权威档决定信不信**——两件事，不能混。
  // 按 trust 重排会让 A 档的弱匹配压过 C 档的强匹配，用户会觉得"搜出来的东西不对题"。
  return rows;
}

/**
 * 记命中，供每月体检看「长期零命中」。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} ids
 */
function touch(db, ids) {
  const now = Date.now();
  const st = db.prepare('UPDATE b_items SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?');
  for (const id of ids) {
    try { st.run(now, id); } catch { /* 诊断字段，写失败不影响召回 */ }
  }
}

/**
 * 工具是否过了复验期。
 *
 * **只标 stale，不降成熟度**——两件事：
 * - 成熟度问的是「证据够不够」
 * - stale 问的是「环境变没变」
 * 混在一起会让"证据很足但工具换了版本"被误判成"这结论不可信"。
 *
 * @param {any} r
 * @returns {boolean}
 */
function isStale(r) {
  if (r.kind !== 'tool') return false;
  const at = Number(r.tool_verify_at ?? 0);
  return at > 0 && at < Date.now();
}

/**
 * 「为什么想起这条」——可解释性是召回的前置条件。
 * `because` 让「没证明过」和「被推翻过」在文本上分开：前者中性，后者要连同反驳一起给。
 * @param {any} r
 * @param {string} stage
 * @param {boolean} [stale]
 * @param {string} [because]
 */
function explain(r, stage, stale, because, hits = []) {
  const trust = r.trust === 'A' ? '有据' : r.trust === 'B' ? '已验证' : '待验证';
  const s = stage === 'actionable' ? '可执行' : stage === 'concluded' ? '结论级' : '单次观察';
  const whyNot = because === 'refuted' ? '（证据被推翻）'
    : because === 'stale_evidence' ? '（证据已失效）'
      : '';
  const staleTag = stale ? ' · 待复验' : '';
  // 命中词只说"为什么是这条"——比 bm25 数值有用（那个是负数且不直观）。
  // 没有词面命中就不附，别留一段空尾巴。
  const hitTag = hits.length ? ` · 命中${hits.map((b) => `「${b}」`).join('')}` : '';
  return `${scopeKey(r.scope_kind, r.scope_id)} · ${trust} · ${s}${whyNot}${staleTag}${hitTag}`;
}

/**
 * 这条命中了查询里的哪几**段连续文字**（不是散落的 bigram）。
 *
 * 为什么要合并：bigram 是切片，不是词——`包管`+`管理`+`理器` 三个碎片放进 `why`，
 * 模型读到的是三个它认不出的片段，**看起来像理由、实际不可用**（比不给更糟）。
 * 相邻 bigram 首尾相接就折回一段：`包管` + `理` + `器` → `包管理器`。
 *
 * @param {any} r
 * @param {string[]} qbis
 * @returns {string[]} 最多 2 段，长的优先
 */
function hitsOf(r, qbis) {
  if (!qbis.length) return [];
  const tokens = new Set(String(r.search_text ?? '').split(' '));
  const spans = [];
  let start = -1;
  for (let i = 0; i <= qbis.length; i += 1) {
    const hit = i < qbis.length && tokens.has(qbis[i]);
    if (hit) { if (start < 0) start = i; continue; }
    if (start >= 0) {
      let span = qbis[start];
      for (let j = start + 1; j < i; j += 1) span += qbis[j].slice(-1);   // 只取新增的那个字
      if (span.length >= 2) spans.push(span);                            // 单字片段宁可不显示
      start = -1;
    }
  }
  return spans.sort((a, b) => b.length - a.length).slice(0, 2);
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  const s = String(text ?? '').replace(/\s+/g, '').toLowerCase();
  if (s.length < 2) return s ? [s] : [];
  const out = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}
