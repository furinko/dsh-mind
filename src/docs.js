/**
 * 文档层：整篇 PRD / 方案 / 会议纪要，**与 `b_items` 分开**。
 *
 * 三条边界：
 * 1. 文档不是断言——它没有 trust / evidence / 反事实，不该按"可信度"排序；
 * 2. 文档不参与"状态机"——改版就是覆盖写，不保留 superseded 链（原文在会话与仓库里）；
 * 3. 文档按 scope 可见性与记忆同一套规则（`viewerScopes`），不另造一套鉴权。
 *
 * @module mind/docs
 */
import { randomUUID } from 'node:crypto';
import { indexTerms, parseScope, scopeKey, selectQueryTerms, viewerScopes } from './db.js';

const TITLE_MAX = 200;

/** 派生列的唯一一处实现（与 b_items 同口径：中文 bigram + 拉丁整词的检索串给 FTS5）。 */
export function docSearchText(title, body) {
  return indexTerms(`${title}\n${body}`);
}

/** 标题 + scope 稳定哈希：同一 scope 下同名文档是"覆盖更新"，不是新增。 */
function docId(scope, title) {
  return `d_${randomUUID().slice(0, 8)}_${hash(scopeKey(scope.kind, scope.id) + '\n' + title)}`;
}

function hash(text) {
  // 这里只要稳定短 id，不承担防篡改职责，用 FNV-1a 足够且省依赖。
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * 写入（或覆盖）一篇文档。
 *
 * 覆盖按 (scope, title) 判定：同一项目里同名文档 = 新版本，不堆副本。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{title:string, body:string, scope?:string, sourceRef?:string, owner?:string, now?:number}} input
 * @returns {{ok:true, id:string, action:'added'|'updated'}}
 */
export function writeDoc(db, input = {}) {
  const title = String(input.title ?? '').trim();
  const body = String(input.body ?? '').trim();
  if (!title) throw new Error('文档标题不能为空');
  if (title.length > TITLE_MAX) throw new Error(`文档标题超过 ${TITLE_MAX} 字`);
  if (!body) throw new Error('文档正文不能为空');

  const scope = parseScope(input.scope ?? 'org');
  const owner = String(input.owner ?? 'lead');
  const now = input.now ?? Date.now();
  const existing = db.prepare(
    'SELECT id FROM b_docs WHERE scope_kind = ? AND scope_id = ? AND title = ?',
  ).get(scope.kind, scope.id, title);

  if (existing) {
    db.prepare(`
      UPDATE b_docs SET body = ?, search_text = ?, source_ref = ?, updated_at = ? WHERE id = ?
    `).run(body, docSearchText(title, body), input.sourceRef ?? null, now, existing.id);
    return { ok: true, id: existing.id, action: 'updated' };
  }

  const id = docId(scope, title);
  db.prepare(`
    INSERT INTO b_docs (id, title, body, search_text, owner, scope_kind, scope_id, source_ref, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(id, title, body, docSearchText(title, body), owner, scope.kind, scope.id,
    input.sourceRef ?? null, now, now);
  return { ok: true, id, action: 'added' };
}

/**
 * 检索文档。空查询 = 按更新时间倒序列出（浏览）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{query?:string, viewer?:object, limit?:number}} [q]
 * @returns {{docs:Array<{id:string,title:string,scope:string,updatedAt:number,excerpt:string}>}}
 */
export function searchDocs(db, { query = '', viewer = null, limit = 5 } = {}) {
  const scopes = viewerScopes(db, viewer);
  const cond = scopes.map(() => '(d.scope_kind = ? AND d.scope_id = ?)').join(' OR ');
  const params = scopes.flatMap((s) => [s.kind, s.id]);
  const take = Math.max(1, Math.min(Number(limit) || 5, 20));
  const text = String(query ?? '').trim();

  if (!text) {
    const rows = db.prepare(`
      SELECT d.id, d.title, d.scope_kind, d.scope_id, d.updated_at
      FROM b_docs d WHERE (${cond}) ORDER BY d.updated_at DESC LIMIT ?
    `).all(...params, take);
    return { docs: rows.map(toDoc) };
  }

  const terms = selectQueryTerms(text, 8).join(' OR ');
  if (!terms) return { docs: [] };
  const rows = db.prepare(`
    SELECT d.id, d.title, d.scope_kind, d.scope_id, d.updated_at, substr(d.body, 1, 120) AS excerpt
    FROM b_docs_fts JOIN b_docs d ON d.rowid = b_docs_fts.rowid
    WHERE b_docs_fts MATCH ? AND (${cond})
    ORDER BY bm25(b_docs_fts) LIMIT ?
  `).all(terms, ...params, take);
  return { docs: rows.map(toDoc) };
}

function toDoc(row) {
  return {
    id: row.id,
    title: row.title,
    scope: scopeKey(row.scope_kind, row.scope_id),
    updatedAt: Number(row.updated_at),
    ...(row.excerpt ? { excerpt: row.excerpt } : {}),
  };
}

/**
 * 读全文；越界 scope 返回 null（与记忆同一套可见性）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id:string, viewer?:object}} q
 */
export function getDoc(db, { id, viewer = null } = {}) {
  const row = db.prepare('SELECT * FROM b_docs WHERE id = ?').get(id);
  if (!row) return null;
  const allowed = new Set(viewerScopes(db, viewer).map((s) => scopeKey(s.kind, s.id)));
  if (!allowed.has(scopeKey(row.scope_kind, row.scope_id))) return null;
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    scope: scopeKey(row.scope_kind, row.scope_id),
    sourceRef: row.source_ref ?? null,
    updatedAt: Number(row.updated_at),
  };
}

/** 文档总数（目录层用）。 */
export function docCount(db) {
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM b_docs').get().n);
  } catch {
    return 0;
  }
}
