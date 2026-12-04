/**
 * 标题层 —— 每轮自动装配的「我可能记得什么」。
 *
 * 三条设计要点：
 * 1. **只给标题，不给正文** —— 正文走工具按需取，这样预算问题消失
 * 2. **标题旁附命中词** —— 标题是写入视角，查询是使用视角，模型靠命中词判断该不该打开
 * 3. **只有零词面命中才切坐标系模式** —— 少量精准命中照常展示，空查询不给按时间排列的标题
 *
 * @module mind/headlines
 */
import { scopeKey, viewerScopes, queryTerms, selectQueryTerms } from './db.js';

/** 图扩展最多占几个名额。高 degree 节点不限槽会把词面命中全挤掉。 */
const GRAPH_SLOTS = 5;

/**
 * @typedef {object} Viewer
 * @property {string} member      成员 id，如 'gameX/art'
 * @property {string[]} projects  可访问的项目
 */

/**
 * 装配标题层。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} q
 * @param {string} q.query
 * @param {Viewer} q.viewer
 * @param {number} [q.limit=20]
 * @returns {{mode:'titles'|'vocab', items:object[], vocab?:object, lexicalError?:string}}
 *   `lexicalError` 非空 = **词面查询本身坏了**（不是"没命中"）。此时 `mode` 仍是 `vocab`，
 *   但退化的原因必须一路带到渲染层——否则"检索坏了"会被读成"我什么都不记得"。
 */
export function headlines(db, q) {
  const limit = q.limit ?? 20;
  const scopes = viewerScopes(db, q.viewer);

  const lexical = lexicalHits(db, q.query, scopes, limit);
  const lexicalError = Array.isArray(lexical) ? undefined : lexical.error;

  // 只有“完全没有词面命中”才退回坐标系。少量精准命中本身就是最该展示的内容，
  // 不能因为不到 8 条就把它们全部藏起来；坐标系只是零命中时的地图，不是低命中的替代品。
  if (!Array.isArray(lexical) || lexical.length === 0) {
    return {
      mode: 'vocab',
      items: pinnedHits(db, scopes).map((r) => toHeadline(r, 'pinned', q.query)),
      vocab: vocabView(db, scopes),
      ...(lexicalError ? { lexicalError } : {}),
    };
  }

  const pinned = pinnedHits(db, scopes);
  const graph = graphHits(db, lexical.slice(0, 3), scopes, GRAPH_SLOTS);

  const out = [];
  const seen = new Set();
  const push = (row, via) => {
    if (seen.has(row.id)) return;
    if (out.length >= limit) return;
    seen.add(row.id);
    out.push(toHeadline(row, via, q.query));
  };

  for (const r of pinned) push(r, 'pinned');
  for (const r of lexical) push(r, 'text');
  for (const r of graph) push(r, 'graph');

  return { mode: 'titles', items: out };
}

/**
 * 统一构造一条标题条目。
 * @param {any} row
 * @param {string} via
 * @param {string} query
 */
function toHeadline(row, via, query) {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    scope: scopeKey(row.scope_kind, row.scope_id),
    updatedAt: Number(row.updated_at),
    via,
    hits: via === 'text' ? hitWords(row.title, query) : [],
    // 仅供自动召回做有效命中覆盖判定；渲染层不输出这份内部索引文本。
    search_text: row.search_text,
    score: Number(row.score),
  };
}

/**
 * (scope_kind, scope_id) 的对偶条件，替掉过去的 `scope IN (…)` 字符串过滤。
 * @param {{kind:string, id:string}[]} scopes
 * @param {string} [alias]
 */
function scopePairs(scopes, alias = '') {
  const p = alias ? `${alias}.` : '';
  return {
    sql: scopes.map(() => `(${p}scope_kind = ? AND ${p}scope_id = ?)`).join(' OR '),
    params: scopes.flatMap((s) => [s.kind, s.id]),
  };
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} query
 * @param {string[]} scopes
 * @param {number} limit
 */
function lexicalHits(db, query, scopes, limit) {
  const bis = selectQueryTerms(query);
  if (bis.length === 0) return [];
  // `queryTerms` 返回的就是 FTS5 片段（bigram 已加引号，单字是 `x*`），这里只拼 OR
  const expr = bis.join(' OR ');
  const cond = scopePairs(scopes, 'i');
  try {
    return db.prepare(`
      SELECT i.id, i.title, i.kind, i.scope_kind, i.scope_id, i.updated_at, i.search_text, bm25(b_fts) AS score
      FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
      WHERE b_fts MATCH ? AND i.state IN ('active','disputed') AND (${cond.sql})
      ORDER BY bm25(b_fts) LIMIT ?
    `).all(expr, ...cond.params, limit);
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} scopes
 */
function pinnedHits(db, scopes) {
  const cond = scopePairs(scopes);
  return db.prepare(`
    SELECT id, title, kind, scope_kind, scope_id, updated_at FROM b_items
    WHERE pinned = 1 AND state IN ('active','disputed') AND (${cond.sql})
    ORDER BY updated_at DESC LIMIT 5
  `).all(...cond.params);
}

/**
 * 一跳邻居，独立槽位。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id:string}[]} seeds
 * @param {string[]} scopes
 * @param {number} limit
 */
function graphHits(db, seeds, scopes, limit) {
  if (seeds.length === 0) return [];
  const ids = seeds.map((s) => s.id);
  const iph = ids.map(() => '?').join(',');
  const cond = scopePairs(scopes, 'i');
  try {
    return db.prepare(`
      SELECT i.id, i.title, i.kind, i.scope_kind, i.scope_id, i.updated_at
      FROM b_edges e JOIN b_items i ON i.id = e.to_id
      WHERE e.from_id IN (${iph}) AND i.state IN ('active','disputed') AND (${cond.sql})
      ORDER BY e.weight DESC LIMIT ?
    `).all(...ids, ...cond.params, limit);
  } catch {
    return [];
  }
}

/**
 * 坐标系：按维度报存量分布。
 * **不带 recent** —— 「最近更新」实质是按时间排序，正是被禁的那个维度。
 * 开场要的是"地图"，不是"最近几条"。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} scopes
 */
function vocabView(db, scopes) {
  const cond = scopePairs(scopes);           // 与 b_items 同一编码：(scope_kind, scope_id)
  const rows = db.prepare(`
    SELECT dim, value, SUM(cnt) AS n FROM b_vocab
    WHERE (${cond.sql}) AND cnt > 0
    GROUP BY dim, value ORDER BY n DESC LIMIT 20
  `).all(...cond.params);

  const byDim = { type: [], tag: [] };
  for (const r of rows) {
    (byDim[r.dim] ??= []).push({ value: r.value, n: Number(r.n) });
  }
  return { dist: byDim };
}

/**
 * 从标题里找出命中查询的片段，给模型判断依据。
 * 先按词切，切不出再退到 2-gram。
 * @param {string} title
 * @param {string} query
 * @returns {string[]}
 */
function hitWords(title, query) {
  const words = String(query ?? '').split(/[\s,，。;；、!！?？]+/).filter((w) => w.length >= 2);
  const byWord = words.filter((w) => title.includes(w));
  if (byWord.length) return byWord.slice(0, 3);

  const q = new Set(queryTerms(query));
  const found = [];
  for (let i = 0; i < title.length - 1 && found.length < 3; i++) {
    const bi = title.slice(i, i + 2).toLowerCase();
    if (q.has(bi) && !found.includes(bi)) found.push(bi);
  }
  return found;
}

/**
 * 把标题层结果渲染成注入文本。
 * @param {{mode:string, items:object[], vocab?:object, lexicalError?:string}} r
 * @returns {string}
 */
export function renderHeadlines(r) {
  if (r.mode === 'vocab') {
    const lines = [];
    // 钉住的先列：这是「几乎什么都没找到」时唯一还该出现的东西
    if (r.items?.length) {
      lines.push('## 你钉住的');
      for (const it of r.items) lines.push(`- [${it.id}] ${it.title}    ${it.scope}`);
      lines.push('');
    }
    lines.push('## 我的记忆分布');
    // **"检索坏了"与"我什么都不记得"必须分开说**：前者是缺陷，后者是事实。
    // 写成同一句，人就会以为只是没记忆——这个仓库栽过同型的"静默失败"。
    if (r.lexicalError) lines.push(`⚠️ 标题检索暂不可用（${r.lexicalError}）——下面是分布，不是检索结果`);
    const type = (r.vocab?.dist?.type ?? []).map((x) => `${x.value}(${x.n})`).join(' · ');
    if (type) lines.push(`类型：${type}`);
    const tag = (r.vocab?.dist?.tag ?? []).map((x) => `${x.value}(${x.n})`).join(' · ');
    if (tag) lines.push(`标签：${tag}`);
    return lines.join('\n').trim();
  }

  const lines = ['## 可能相关（要详情请 recall）'];
  for (const it of r.items ?? []) {
    const hits = it.hits?.length ? `[${it.hits.join('·')}] ` : '';
    lines.push(`- ${hits}${it.title}    [${it.id}] ${it.scope}`);
  }
  return lines.join('\n');
}
