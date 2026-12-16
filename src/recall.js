/**
 * 正文层 —— 模型主动取详情。
 *
 * 与标题层的分工（⚠ 标题层**当前不在生产路径上**，见下）：
 * - headlines 设计上每轮自动跑、只给标题；实际 `headlines()` 只被测试与 smoke 调用，
 *   `index.js` 仅 import + re-export，`systemPrompt` 的两段是 `mind:catalog` 与 `mind:extract`。
 *   P6 把宽泛词面预注入移出了主链，但这个决定**从未定论**（见 `docs/DESIGN-REVIEW-FULL.md` 第二节）。
 *   在定论之前不要按"它在跑"来推理，也不要直接删——删掉等于单方面替那条决定投票。
 * - recall 由模型发起，给正文，要准；**这条才是生产路径**。
 *
 * ⚠ 实现约束（工程师报的阻断 4）：**本文件所有查询必须 SELECT 全字段**。
 * 上次只查了 title/state，导致 maturity 拿到 undefined，全部判成 observed——
 * 不抛错、不告警，测试不专断言就是绿的。
 *
 * @module mind/recall
 */
import { maturity } from './maturity.js';
import { scopeKey, viewerScopes, selectQueryTerms } from './db.js';
import { cosine, deserialize } from './embed.js';

/**
 * `kinds` 一个名字最多对应多少条×多少阶段的权重项。
 * `KINDS` 6 个 × `STAGES` 3 档 = 18，留一倍余量。
 * SQLite 的 `(?…)` 变量上限是 999，而 `recall` 每条都要多带这些参数——
 * 不设上限的话，将来加 kind 会以"参数太多"的形式在运行时才炸。
 */
const MAX_KIND_SLOTS = 2 * 6 * 3;

/**
 * 冷启动每个 scope 至少取样多少条（只用于**候选集**，不改变 bm25 名次）。
 * 定 4 的理由：它是「命中词 + 成熟度」两维都还有区分度的最小样本量；
 * 再大就会让候选集膨胀到几百条，把成熟度重排（每条要查证据边）的成本推上去。
 */
const COLD_SCOPE_FETCH = 4;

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
 * @property {boolean} [lead]  组织级 Lead：按 id 取时全组织可读
 */

/**
 * 取详情。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} q
 * @param {string[]} [q.ids]     按 id 取（标题层之后最常用）
 * @param {string} [q.query]     重新检索
 * @param {Viewer} [q.viewer]
 * @param {boolean} [q.enforceScope=false]  仅对 ids 路径启用可见 scope 闸门
 * @param {number} [q.limit=8]
 * @param {{kind:string, stage:string, weight:number}[]} [q.kinds]
 *   **成熟度权重**。给了就按它排序；不给就保持 bm25 / id 原序（= 现状，一字不改）。
 *   为什么不在这里直接 import `MATURITY_WEIGHT`：那是**策略常量**（`[拍板]` 0.9/1.0/1.05），
 *   住的模块是 `maturity.js`；排序是 `recall.js` 的事。策略由调用方（工具层）给，
 *   这一层只管"怎么排"。同一件事写在两层 = 两处漂移，这个仓库栽过四次。
 * @returns {{items:object[], denied?:string[], missing?:string[]}}
 */
export function recall(db, q) {
  const byIdRequest = Boolean(q.ids?.length);
  const rows = byIdRequest ? byIds(db, q.ids) : byQuery(db, q);
  const enforceIds = q.enforceScope === true && byIdRequest;
  const access = enforceIds
    ? authorizeIds(db, rows, q.viewer)
    : { rows, deniedIds: new Set() };
  // 命中词：与 byQuery **同一个代表取样口径**（最多 6 项，覆盖首末），每个条目最多显示 2 个
  const qbis = q.query ? selectQueryTerms(q.query) : [];
  const lookup = (id) => db.prepare('SELECT state, outcome FROM b_items WHERE id = ?').get(id);
  const weightOf = weightTable(q.kinds);

  // row 与 item 在同一个 map 里成对产生，排序时不再靠两个平行数组的下标对齐。
  const entries = access.rows.map((r) => {
    const m = maturity(r, lookup);
    const stale = isStale(r);
    return {
      row: r,
      item: {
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
      },
    };
  });

  // **成熟度权重只挪位置，不改内容：`why` 里那句已经说了它「单次观察 / 结论级 / 可执行」。**
  // 没给 `kinds` 就完全不排序 —— 现状一字不改（同分也不重排，靠 sort 的稳定性）。
  // 给了 `kinds` 也只重排**已有候选**：活跃、未被否定的精确标题先于其它条目；
  // 非精确条目完全沿用原有成熟度权重序；不新增查询、不绕过 scope/state。
  const { limit } = limits(q);
  const ranked = weightOf
    ? rankEntries(entries, weightOf, byIdRequest ? null : q.query)
    : entries.map((entry) => entry.item);
  // **不在返回结果上再按 scope 分配名额**：实测过，配额会把 project 条目压到 4~6 条、
  // 把 post 的强相关条目挤出去（真实组 72% → 64%），释义组涨的那点补不回来。
  // 席位取不回的真因是可见集漏了 seat（见 db.js viewerScopes），不是名额分配。
  // **排序之后才截断**：query 路径（无论是否重排）统一按归一化 limit 截断；
  // 按 ids 显式取正文且**未传 limit** 时保留原「取全」约定，不默默缩到默认 8。
  const ordered = byIdRequest && q.limit === undefined ? ranked : ranked.slice(0, limit);

  // 体检用：记一次命中。**不参与任何打分**——常用 ≠ 重要。
  // 只记**真正返回出去**的那几条：没交到模型手里的召回不算"被用上"。
  if (ordered.length) touch(db, ordered.map((x) => x.id));

  // missing 看截断前「真实存在且可见」的候选：被 limit 截掉的 id 只是未返回，不是不存在；
  // denied 永远单独列出，不混进 missing。
  const present = new Set(access.rows.map((x) => x.id));
  const denied = enforceIds ? q.ids.filter((id) => access.deniedIds.has(id)) : [];
  const missing = (q.ids ?? []).filter((id) => !present.has(id) && !access.deniedIds.has(id));
  return {
    items: ordered,
    ...(denied.length ? { denied } : {}),
    ...(missing.length ? { missing } : {}),
  };
}

/**
 * 每个 scope 单独取前 N 条（**去重**在 mergeByScore 做）。
 * 这是"配额"的另一半：配额决定名额怎么分，这里决定**谁有资格被分配**。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} expr FTS5 片段
 * @param {{kind:string, id:string}[]} scopes
 * @param {number} per
 */
function coldScopeRows(db, expr, scopes, per) {
  const out = [];
  const stmt = db.prepare(`
    SELECT ${FULL_COLUMNS}, i.search_text AS search_text, bm25(b_fts) AS score
    FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
    WHERE b_fts MATCH ? AND i.state IN ('active','disputed') AND i.scope_kind = ? AND i.scope_id = ?
    ORDER BY bm25(b_fts) LIMIT ?
  `);
  for (const s of scopes) {
    try { out.push(...stmt.all(expr, s.kind, s.id, per)); } catch { /* 单个 scope 坏掉不拖垮整次召回 */ }
  }
  return out;
}

/**
 * 合并两份候选（全局前 N + 各 scope 各前 M），按 bm25 升序（分数越小越相关）**稳定去重**。
 * 分数相同时保持「全局那份在前」——它是全局 bm25 的直接结果。
 * @param {object[]} primary
 * @param {object[]} extra
 */
function mergeByScore(primary, extra) {
  const seen = new Set(primary.map((r) => r.id));
  const all = [...primary];
  for (const r of extra) if (!seen.has(r.id)) { seen.add(r.id); all.push(r); }
  return all.sort((a, b) => Number(a.score) - Number(b.score));
}

/**
 * `limit` 的两个口径由这一处算出来：**返回多少条**（`limit`，天花板 32）
 * 与**候选取多少条**（`fetch`）。
 *
 * `fetch = limit × 6`（上限 48）是给"成熟度/相关性重排"与候选集
 * 还要做**按 scope 冷启动取样**（`coldScopeRows`），
 * 窗口太小会把高频 scope 的条目灌满、低频 scope 连参与分配的机会都没有
 * （真库实测：limit=8 时 32 条候选里 project 14 条 + post 18 条，post:plugin-eng 的
 * 强相关条目被 project 的配额挤掉，真实组 -2）。所以口径拆成两处：
 * `limit` 是**返回给模型多少条**，`fetch` 是**我们要看多少条才敢分配**。
 * `limit` 只接受有效正整数：非法值（非整数、非数、≤ 0 等）回到默认 8，超过上限截到 32。
 * query 路径的返回条数**一律**由这个 `limit` 截断，无论本次是否发生重排；
 * 按 ids 显式取正文且未传 `limit` 时取全（见 `recall`）。
 * @param {{limit?:number}} q
 */
function limits(q) {
  const raw = q.limit;
  const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 32) : 8;
  // 按 scope 冷启动取样需要比"返回条数"宽一点的视野，但不该无限放宽：
  // `limit × 4 / 上限 32` 原口径在真库上（post 65 条、project 77 条）会把席位条目挤出候选集。
  return { limit, fetch: Math.min(limit * 6, 48) };
}

/**
 * `kinds` 参数 → 查表用的函数。非法项**整体作废**（返回 null = 按原序）：
 * 只挑合法的用，等于让一次写错的调用变成"部分生效"，那是查不出来的半坏状态。
 * @param {{kind:string, stage:string, weight:number}[]|undefined} kinds
 * @returns {((x:{kind:string, stage:string}) => number|null)|null}
 */
function weightTable(kinds) {
  if (!Array.isArray(kinds) || kinds.length === 0) return null;
  if (kinds.length > MAX_KIND_SLOTS) return null;
  const ok = kinds.every((k) => k
    && typeof k.kind === 'string' && k.kind
    && typeof k.stage === 'string' && k.stage
    && Number.isFinite(k.weight) && k.weight > 0);
  if (!ok) return null;
  const map = new Map(kinds.map((k) => [JSON.stringify([k.kind, k.stage]), k.weight]));
  // **查不到就是 null，不是 1.0**：把"没有这个策略"当成"中性"会让一个漏配的 kind
  // 静默地和满分条目排在一起——那是把缺失当默认。
  return (x) => {
    const w = map.get(JSON.stringify([x.kind, x.stage]));
    return w === undefined ? null : w;
  };
}

/**
 * 检索候选按「精确标题优先、其余仍按成熟度权重」**稳定**重排；权重查不到的条目排在最后（原序）。
 *
 * 为什么重排而不只是拼进 SQL：权重要先算 `maturity()`（要查证据边），
 * 而 SQL 只取到 `limit` 条 —— 若在 SQL 里排，权重低的条目会把名额占掉后再被丢掉。
 * 所以是"先在候选集里排，再截断"。`limit` 由 `byQuery` 限量，这里不截。
 *
 * **为什么不能只按权重全局排**：只命中一个查询词的结论级条目权重更高，会挤掉标题精确命中
 * 的观察级事实；`limit=1` 时甚至只剩前者。因此只在**已有、已授权、已过 state 过滤**的候选上：
 * - 精确标题（忽略首尾空白、连续空白归一、全半角与大小写差异）排最前，但只保护 active 且
 *   未被 `failure` / `corrected` 否定的条目：disputed 或已被否定的条目不享受提升；
 * - 非精确条目（以及同为精确标题的条目）仍按原成熟度权重稳定降序，权重相同保持原 bm25 序；
 *   不额外按词覆盖度重排非精确项，也不新增或删除候选。
 * 没有 query（按 ids 取）或没有 kinds 时行为不变：前者只看权重，后者完全不重排。
 *
 * @param {{row:object, item:object}[]} entries 同一 map 成对产出的原始行与对外条目
 * @param {(x:object)=>number|null} weightOf
 * @param {string|null} query null = 非 query 路径，只按权重
 */
function rankEntries(entries, weightOf, query) {
  const normalizedQuery = query ? normalizeTitle(query) : '';
  const keyed = entries.map(({ row, item }, i) => {
    const w = weightOf(item);
    // 只给仍有效、未被负证据否定的 active 条目匹配优先；不改变候选集本身。
    const eligible = row.state === 'active' && row.outcome !== 'failure' && row.outcome !== 'corrected';
    const exact = Boolean(normalizedQuery) && eligible && normalizeTitle(row.title) === normalizedQuery;
    return { it: item, i, w, exact };
  });
  keyed.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.w === b.w) return a.i - b.i;          // 稳定：同分保持原序（bm25 序）
    if (a.w === null) return 1;                 // 无权重 → 最后
    if (b.w === null) return -1;
    return b.w - a.w;
  });
  return keyed.map((x) => x.it);
}

/** 标题/查询做精确比较前的归一化：仅抹掉空白、全半角、大小写这类排版差异，不做同义改写。 */
function normalizeTitle(text) {
  return String(text ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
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
 * ids 路径的可见性闸门。先分流再映射正文，未授权条目不会进入排序、返回或 touch。
 * Lead 是组织级身份，包含其他席位的私有条目；普通 viewer 严格复用 viewerScopes。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object[]} rows
 * @param {Viewer} [viewer]
 */
function authorizeIds(db, rows, viewer) {
  if (viewer?.lead === true) return { rows, deniedIds: new Set() };
  const scopes = new Set(viewerScopes(db, viewer).map((s) => JSON.stringify([s.kind, s.id])));
  const allowed = [];
  const deniedIds = new Set();
  for (const row of rows) {
    if (scopes.has(JSON.stringify([row.scope_kind, row.scope_id]))) allowed.push(row);
    else deniedIds.add(row.id);
  }
  return { rows: allowed, deniedIds };
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{query:string, viewer?:Viewer, limit?:number}} q
 */
function byQuery(db, q) {
  // **候选集取 limit 的 4 倍**（不超过已有的上限 32）：成熟度权重要在候选集里重排，
  // 只取 `limit` 条会让重排变成"前 N 条里再挑前 N 条"——排序等于没做。
  // 上限仍是 32：它原来就是"一次召回最多看多少条"的天花板，别借这次悄悄抬高。
  const { fetch } = limits(q);
  const bis = selectQueryTerms(q.query);
  if (bis.length === 0) return [];

  const scopes = viewerScopes(db, q.viewer);

  // `queryTerms` 返回的就是 **FTS5 片段**（bigram 已加引号，单字是 `x*`），这里只拼 OR
  const expr = bis.join(' OR ');
  const cond = scopes.map(() => '(i.scope_kind = ? AND i.scope_id = ?)').join(' OR ');
  // ⚠ **`state` 必须写 `i.state`**：`b_fts` 自己有一列 `search_text`，写裸的 `state` 会
  //   直接抛 "no such column: state"——而这里被一个 `catch` 兜成空数组，于是**召回永远返回 0 条**，
  //   不报错、不告警。这一处 2026-11-30 靠调试脚本才翻出来（`recall(ids)` 是好的，所以没人发现）。
  //   `recall(ids)` 那条路读的正是 `state`（退役条目也要能按 id 取回），少了它会直接抛。
  let rows = db.prepare(`
    SELECT ${FULL_COLUMNS}, i.search_text AS search_text, bm25(b_fts) AS score
    FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
    WHERE b_fts MATCH ? AND i.state IN ('active','disputed') AND (${cond})
    ORDER BY bm25(b_fts) LIMIT ?
  `).all(expr, ...scopes.flatMap((s) => [s.kind, s.id]), fetch);

  // ⚠ **按 scope 冷启动要额外取样**：`fetch` 是 bm25 全局前 N，密度大的 scope（`post:` 65 条）
  //   会把名额占满，低频 scope 的强相关条目**根本进不了候选集**——真库实测 seat 条目在 bm25
  //   40 名之外，连内容完全对得上的那条也取不回。这一步只扩大"谁有机会参与排序"，
  //   不改 bm25 名次（合并且按 score 重排，全局序不变）。
  //   只在**有多个 scope** 时做：单 scope 库不该多付这份查询。
  const cold = scopes.length > 1 ? coldScopeRows(db, expr, scopes, COLD_SCOPE_FETCH) : [];
  if (cold.length) rows = mergeByScore(rows, cold);

  // 语义通道：只在调用方给了查询向量时启用（没配 provider 就没有向量，这里整段空转）。
  // `queryVector` 由上层算好再传进来——`recall` 保持同步，不在读路径上等网络。
  // 顺序上放在冷启动取样之后：RRF 的名次要基于"扩大后的候选集"算，否则语义捞回来的
  // 条目会以 bm25 名次重新压回底部。
  if (q.queryVector) rows = fuseVector(db, rows, q.queryVector, scopes, q.vectorMin ?? 0.5);

  // 保持 SQL 的 bm25 顺序：**相关度决定排前面，权威档决定信不信**——两件事，不能混。
  // 按 trust 重排会让 A 档的弱匹配压过 C 档的强匹配，用户会觉得"搜出来的东西不对题"。
  // 成熟度权重若启用，由 `rankByMaturity` 在这批候选上做**稳定**重排；截断在它之后。
  return rows;
}

/**
 * 词面与语义的 RRF 融合（k=60，业界常用常数）。
 *
 * **不做加权求和**：bm25 是无上界的负值、余弦在 [-1,1]，两者的量纲永远对不齐；
 * RRF 只用名次，正好绕开这件事。代价是丢掉分数差距，但召回要的是"该进前 N 的进了"。
 *
 * 向量候选上限 20 条：它只负责把"词面完全对不上"的漏网之鱼捞进候选，
 * 不是要重新排整个列表。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<object>} rows 词面命中的行
 * @param {Float32Array} queryVector
 * @param {Array<{kind:string, id:string}>} scopes 当前观察者可见的 scope
 */
function fuseVector(db, rows, queryVector, scopes, minScore) {
  const cond = scopes.map(() => '(scope_kind = ? AND scope_id = ?)').join(' OR ');
  const candidates = db.prepare(`
    SELECT id, embedding FROM b_items
    WHERE embedding IS NOT NULL AND state IN ('active','disputed') AND (${cond})
  `).all(...scopes.flatMap((s) => [s.kind, s.id]));

  const scored = [];
  for (const row of candidates) {
    const vec = deserialize(row.embedding);
    if (!vec || vec.length !== queryVector.length) continue;   // 维度不同 = 换了模型，跳过
    const sim = cosine(queryVector, vec);
    if (sim >= minScore) scored.push([row.id, sim]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  const vectorTop = scored.slice(0, 20).map(([id]) => id);
  if (vectorTop.length === 0) return rows;

  const K = 60;
  const rankFts = new Map(rows.map((r, i) => [r.id, i]));
  const rankVec = new Map(vectorTop.map((id, i) => [id, i]));
  const fused = [...new Set([...rankFts.keys(), ...rankVec.keys()])]
    .map((id) => ({
      id,
      score: (rankFts.has(id) ? 1 / (K + rankFts.get(id)) : 0)
           + (rankVec.has(id) ? 1 / (K + rankVec.get(id)) : 0),
    }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.id);

  const missing = fused.filter((id) => !rankFts.has(id));
  const extra = missing.length
    ? db.prepare(`SELECT ${FULL_COLUMNS} FROM b_items WHERE id IN (${missing.map(() => '?').join(',')})`).all(...missing)
    : [];
  const byId = new Map([...rows, ...extra].map((r) => [r.id, r]));
  return fused.map((id) => byId.get(id)).filter(Boolean);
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
 * ⚠ **入参是原始查询词 `qterms`，不是拼好的 FTS 表达式**：表达式里带 `x*` 前缀和引号，
 * 拿来比 `search_text` 里的裸 bigram 永远对不上（改前缀匹配那次就这样静默退化成"没有命中词"，而测试是绿的）。
 *
 * @param {any} r
 * @param {string[]} qterms  `queryTerms()` 的原样输出
 * @returns {string[]} 最多 2 段，长的优先
 */
function hitsOf(r, qterms) {
  if (!qterms.length) return [];
  const tokens = new Set(String(r.search_text ?? '').split(' '));
  const spans = [];
  const HAN_ONLY = /^\p{Script=Han}+$/u;
  let span = '';
  const flush = () => {
    if (span.length >= 2) spans.push(span);          // 单字片段宁可不显示
    span = '';
  };
  for (const term of qterms) {
    // 单字前缀项（不带引号的 `x*`）：只判断命中，单字片段不展示（空着比给碎片好）。
    if (term.endsWith('*') && !term.startsWith('"')) {
      flush();
      continue;
    }
    // 正常项（`"xy"` 或完整拉丁词）：按完全相等判。
    const raw = term.replace(/^"|"$/g, '');
    if (!tokens.has(raw)) { flush(); continue; }
    // 相邻的中文 bigram 首尾相接折回一段（包管 + 管理 → 包管理）；完整拉丁词单独成段。
    if (span && HAN_ONLY.test(span) && HAN_ONLY.test(raw) && span.endsWith(raw[0])) {
      span += raw.slice(-1);
    } else {
      flush();
      span = raw;
    }
  }
  flush();
  return spans.sort((a, b) => b.length - a.length).slice(0, 2);
}
