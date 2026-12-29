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
import { scopeKey, viewerScopes, queryTokens, selectQueryTokens, ftsTerm, analyzeText } from './db.js';
import { SEARCHABLE_ITEM_SQL } from './learning-policy.js';

/** 图扩展最多占几个名额。高 degree 节点不限槽会把词面命中全挤掉。 */
const GRAPH_SLOTS = 5;
const HAN_RE = /\p{Script=Han}/u;

/**
 * @typedef {object} Viewer
 * @property {string} [member]    成员 id，如 'gameX/art'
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
 * @param {boolean} [q.passage] 仅自动目录长段兜底，不扩展图邻居
 * @param {boolean} [q.titlesOnly] 自动提示零命中时不计算全库分布
 * @returns {{mode:'titles'|'vocab', items:object[], vocab?:object, lexicalError?:string}}
 *   `lexicalError` 非空 = **词面查询本身坏了**（不是"没命中"）。此时 `mode` 仍是 `vocab`，
 *   但退化的原因必须一路带到渲染层——否则"检索坏了"会被读成"我什么都不记得"。
 */
export function headlines(db, q) {
  const limit = q.limit ?? 20;
  const scopes = viewerScopes(db, q.viewer);

  const lexical = lexicalHits(db, q.query, scopes, limit, q.passage);
  const lexicalError = Array.isArray(lexical) ? undefined : lexical.error;

  // 只有“完全没有词面命中”才退回坐标系。少量精准命中本身就是最该展示的内容，
  // 不能因为不到 8 条就把它们全部藏起来；坐标系只是零命中时的地图，不是低命中的替代品。
  if (!Array.isArray(lexical) || lexical.length === 0) {
    if (q.titlesOnly) return { mode: 'titles', items: [], lexicalError };
    return {
      mode: 'vocab',
      items: pinnedHits(db, scopes).map((r) => toHeadline(r, 'pinned', q.query)),
      vocab: vocabView(db, scopes),
      ...(lexicalError ? { lexicalError } : {}),
    };
  }

  // 自动目录已有独立的钉住区，无关钉住项不再挤占本轮命中。
  const pinned = q.titlesOnly ? [] : pinnedHits(db, scopes);
  const graph = q.passage ? [] : graphHits(db, lexical.slice(0, 3), scopes, GRAPH_SLOTS);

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
 * @param {{kind:string, id:string}[]} scopes
 * @param {number} limit
 * @param {boolean} [passage]
 */
function lexicalHits(db, query, scopes, limit, passage = false) {
  // 常规标题检索最多看 12 个词项：只取 6 个会丢掉词中间的相邻 bigram
  // （如「开机自启项」抽样后丢掉「自启」），闸门就看不到完整覆盖度。
  const tokens = passage
    ? selectQueryTokens(query, 300).filter((t) => t.length > 1)
    : selectQueryTokens(query, 12);
  if (!tokens.length || (passage && tokens.length <= 12)) return [];
  const bis = tokens.map(ftsTerm);
  const expr = bis.join(' OR ');
  const cond = scopePairs(scopes, 'i');
  try {
    const rows = db.prepare(`
      SELECT i.id, i.title, i.kind, i.scope_kind, i.scope_id, i.updated_at, i.search_text, bm25(b_fts) AS score
      FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
      WHERE b_fts MATCH ? AND ${SEARCHABLE_ITEM_SQL} AND (${cond.sql})
      ORDER BY bm25(b_fts) LIMIT ?
    `).all(expr, ...cond.params, Math.max(limit * 4, 24));
    // 长段的等距抽词会切碎专名。沿用 BM25 顺序，要求标题三词命中，或标题两词且全文五词。
    // 不为整段逐词查 IDF，也不让仅正文重叠的条目进入自动提示。
    if (passage) {
      const terms = new Set(tokens);
      const overlap = (words) => new Set(words.filter((w) => terms.has(w))).size;
      return rows.filter((row) => {
        if (row.score > rows[0].score * 0.5) return false;  // BM25 越负越相关
        const title = overlap(analyzeText(row.title));
        return title >= 3 || (title >= 2 && overlap(row.search_text.split(' ')) >= 5);
      }).slice(0, limit);
    }
    // 先过覆盖度门槛。没有竞争项时无需为每个词查询文档频率。
    const minMatch = tokens.length === 1 ? 1 : Math.max(2, Math.ceil(tokens.length * 0.4));
    const graded = [];
    for (const row of rows) {
      const words = String(row.search_text ?? '').split(' ');
      const hits = [];
      tokens.forEach((t, i) => {
        const prefix = t.length === 1 && HAN_RE.test(t);
        if (prefix ? words.some((w) => w.startsWith(t)) : words.includes(t)) hits.push(i);
      });
      if (hits.length >= minMatch) graded.push({ row, hits });
    }
    if (graded.length < 2) return graded.slice(0, limit).map((x) => x.row);

    // 只在可见范围内计算 IDF，保留首条得分 40% 以上的候选。平局沿用 bm25 顺序。
    const total = Number(db.prepare(`
      SELECT COUNT(*) AS n FROM b_items i
      WHERE ${SEARCHABLE_ITEM_SQL} AND (${cond.sql})
    `).get(...cond.params).n);
    const N = Math.max(1, total);
    const dfStmt = db.prepare(`
      SELECT COUNT(*) AS n FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
      WHERE b_fts MATCH ? AND ${SEARCHABLE_ITEM_SQL} AND (${cond.sql})
    `);
    const weights = bis.map((term) => {
      const df = Number(dfStmt.get(term, ...cond.params).n);
      return Math.log(1 + N / (df + 0.5));
    });
    for (const item of graded) item.score = item.hits.reduce((sum, i) => sum + weights[i], 0);
    graded.sort((a, b) => b.score - a.score || b.hits.length - a.hits.length);
    const floor = graded[0].score * 0.4;
    return graded
      .filter((x) => x.score >= floor)
      .slice(0, limit)
      .map((x) => x.row);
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
    SELECT id, title, kind, scope_kind, scope_id, updated_at FROM b_items i
    WHERE pinned = 1 AND ${SEARCHABLE_ITEM_SQL} AND (${cond.sql})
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
      WHERE e.from_id IN (${iph}) AND ${SEARCHABLE_ITEM_SQL} AND (${cond.sql})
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
 * 从标题里找出真正命中的查询词项，给模型判断依据。
 * 与检索共用 `analyzeText()` 的分词口径：显示的是完整拉丁词或中文 bigram，
 * 不再是英文碎片；没有命中就返回空数组（不硬凑一个看起来像理由的片段）。
 * @param {string} title
 * @param {string} query
 * @returns {string[]}
 */
function hitWords(title, query) {
  // 整段查询词原样出现在标题里时优先展示它（如「项目约定」「验收」），与中文 bigram 回退互补。
  const words = String(query ?? '').split(/[\s,，。;；、!！?？]+/).filter((w) => w.length >= 2);
  const byWord = words.filter((w) => title.includes(w));
  if (byWord.length) return byWord.slice(0, 3);

  const q = queryTokens(query);
  const titleTokens = analyzeText(title);
  const titleSet = new Set(titleTokens);
  const found = [];
  for (const t of q) {
    let hit = null;
    if (titleSet.has(t)) hit = t;
    else if (t.length === 1 && HAN_RE.test(t)) {
      hit = titleTokens.find((x) => x.startsWith(t)) ?? null;
    }
    if (!hit) continue;
    if (!found.includes(hit)) found.push(hit);
    if (found.length >= 3) break;
  }
  return found;
}

/** 每个数据项只占一行，避免存储的换行符在系统提示里另起段落。 */
export function promptLines(lines) {
  return lines.map((line) => line.replace(/[\r\n\u2028\u2029]+/g, ' ')).join('\n');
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
    return promptLines(lines).trim();
  }

  const lines = ['## 可能相关（未核实的索引，不能凭标题作答）'];
  for (const it of r.items ?? []) {
    const hits = it.hits?.length ? `[${it.hits.join('·')}] ` : '';
    lines.push(`- ${hits}${it.title}    [${it.id}] ${it.scope}`);
  }
  lines.push('本轮材料足够就跳过。若答案依赖历史，先调用只读 recall 核对正文。相关编号一次传给 ids，标题不对题就用 query 另查。该查询不读写工作区文件。');
  return promptLines(lines);
}
