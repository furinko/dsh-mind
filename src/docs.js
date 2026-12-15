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
 * 按 id 手动编辑文档：保留 id / owner / scope / created_at，改标题与正文时把旧版本存入修订表。
 * 与 writeDoc 的区别：writeDoc 按 (scope,title) upsert，改标题会变成另一篇；编辑必须按 id 定位。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id:string, title?:string, body?:string, sourceRef?:string, editor?:string, now?:number}} input
 */
export function updateDoc(db, input = {}) {
  const id = String(input.id ?? '').trim();
  if (!id) return { ok: false, reason: 'updateDoc 需要文档 id' };
  const row = db.prepare('SELECT * FROM b_docs WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: `文档不存在：${id}` };
  const title = input.title === undefined ? row.title : String(input.title ?? '').trim();
  const body = input.body === undefined ? row.body : String(input.body ?? '').trim();
  if (!title) throw new Error('文档标题不能为空');
  if (title.length > TITLE_MAX) throw new Error(`文档标题超过 ${TITLE_MAX} 字`);
  if (!body) throw new Error('文档正文不能为空');
  const sourceRef = input.sourceRef === undefined ? row.source_ref : (input.sourceRef ?? null);
  const now = input.now ?? Date.now();
  const editor = String(input.editor ?? 'lead');
  db.exec('BEGIN IMMEDIATE');
  try {
    const rev = db.prepare(`
      INSERT INTO b_doc_revisions(doc_id, title, body, source_ref, replaced_at, replaced_by)
      VALUES(?,?,?,?,?,?)
    `).run(id, row.title, row.body, row.source_ref ?? null, now, editor);
    db.prepare(`
      UPDATE b_docs SET title = ?, body = ?, search_text = ?, source_ref = ?, updated_at = ? WHERE id = ?
    `).run(title, body, docSearchText(title, body), sourceRef, now, id);
    db.exec('COMMIT');
    return { ok: true, id, action: 'updated', revisionId: Number(rev.lastInsertRowid), previousTitle: row.title };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

/** 列出某文档的历史版本摘要（不含旧正文，读全文按 revision id 另行查询）。 */
export function listDocRevisions(db, { docId, limit = 20 } = {}) {
  const rows = db.prepare(`
    SELECT id, doc_id, title, source_ref, replaced_at, replaced_by
    FROM b_doc_revisions WHERE doc_id = ? ORDER BY id DESC LIMIT ?
  `).all(String(docId ?? ''), Math.max(1, Math.min(Number(limit) || 20, 100)));
  return rows.map((r) => ({
    id: Number(r.id), docId: r.doc_id, title: r.title, sourceRef: r.source_ref ?? null,
    replacedAt: Number(r.replaced_at), replacedBy: r.replaced_by ?? null,
  }));
}

/** 读取一条历史版本的完整旧正文（查看/恢复用）。 */
export function getDocRevision(db, { docId, revisionId } = {}) {
  const row = db.prepare('SELECT * FROM b_doc_revisions WHERE id = ? AND doc_id = ?')
    .get(Number(revisionId), String(docId ?? ''));
  if (!row) return null;
  return {
    id: Number(row.id), docId: row.doc_id, title: row.title, body: row.body,
    sourceRef: row.source_ref ?? null, replacedAt: Number(row.replaced_at), replacedBy: row.replaced_by ?? null,
  };
}

/** 把某条历史版本恢复为当前版本（当前内容先入修订表，id/owner/scope 不变）。 */
export function restoreDocRevision(db, { docId, revisionId, editor = 'lead', now } = {}) {
  const rev = getDocRevision(db, { docId, revisionId });
  if (!rev) return { ok: false, reason: `历史版本不存在：${revisionId}` };
  const r = updateDoc(db, { id: docId, title: rev.title, body: rev.body, sourceRef: rev.sourceRef, editor, now });
  return r.ok ? { ...r, restoredFrom: rev.id } : r;
}

/**
 * 手动删除一篇文档：删除前把当前版本完整写入 b_doc_revisions 作为审计快照，
 * 再删 b_docs（FTS 由触发器同步删除）。id 不再可查；修订表保留最后内容。
 */
export function deleteDoc(db, { id, editor = 'lead', now } = {}) {
  const docId = String(id ?? '').trim();
  if (!docId) return { ok: false, reason: 'deleteDoc 需要文档 id' };
  const row = db.prepare('SELECT * FROM b_docs WHERE id = ?').get(docId);
  if (!row) return { ok: false, reason: `文档不存在：${docId}` };
  db.exec('BEGIN IMMEDIATE');
  try {
    const rev = db.prepare(`
      INSERT INTO b_doc_revisions(doc_id, title, body, source_ref, replaced_at, replaced_by)
      VALUES(?,?,?,?,?,?)
    `).run(docId, row.title, row.body, row.source_ref ?? null, now, String(editor));
    db.prepare('DELETE FROM b_docs WHERE id = ?').run(docId);
    db.exec('COMMIT');
    return {
      ok: true, action: 'deleted', id: docId, title: row.title,
      backupRevisionId: Number(rev.lastInsertRowid),
    };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

/** 列出最近文档元数据（不含正文；给看板列表用）。 */
export function listDocs(db, { limit = 50 } = {}) {
  const rows = db.prepare(`
    SELECT id, title, scope_kind, scope_id, owner, source_ref, created_at, updated_at
    FROM b_docs ORDER BY updated_at DESC LIMIT ?
  `).all(Math.max(1, Math.min(Number(limit) || 50, 200)));
  return rows.map((r) => ({
    id: r.id, title: r.title, scope: scopeKey(r.scope_kind, r.scope_id), owner: r.owner,
    sourceRef: r.source_ref ?? null, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  }));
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
