/**
 * 升级 / 撤回 / 不适用标记：让知识在 scope 之间移动，而不是复制。
 *
 * 权限按目标分三档（用户 2026-12-13 定）：
 *   post:<岗位>   —— 同岗位跨项目复用，**成员自己决定**（只影响同一岗位）
 *   project:<id>  —— 同项目跨岗位，**owner 决定**；owner 从体检里看到，不需要成员先提
 *   org           —— 只有 Lead / 用户
 *
 * 升级必须交证据（和 remember 的 ifWrong 同构）：填不出"它为什么通用"就不许升。
 *
 * @module mind/promote
 */
import { randomUUID } from 'node:crypto';
import { parseScope, scopeKey } from './db.js';
import { write } from './memory.js';

/**
 * 会话 → 席位身份（可能绑多个；取 owner 优先的那个）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string|null} sessionId
 * @returns {{seats:Array<object>, lead:boolean}}
 */
export function actorOf(db, sessionId) {
  if (!sessionId) return { seats: [], lead: false };
  try {
    const seats = db.prepare(`
      SELECT seat_id, post_id, project_id, is_owner FROM b_seats
      WHERE session_id = ? AND state = 'active'
    `).all(sessionId);
    return { seats, lead: seats.length === 0 };
  } catch {
    return { seats: [], lead: true };
  }
}

/** 这个 actor 能不能往 target 升级。返回 null 表示可以，否则返回拒绝理由。 */
export function checkAuthority(actor, target) {
  if (!actor || !Array.isArray(actor.seats)) return '缺少调用方身份';
  if (actor.lead) return null;                      // 根会话 = Lead，全可写
  const { kind, id } = target;
  if (kind === 'org') return 'org 级只有 Lead / 用户能升';
  if (kind === 'post') {
    return actor.seats.some((s) => s.post_id === id) ? null : `只有 ${id} 岗位的成员能升到 post:${id}`;
  }
  if (kind === 'project') {
    const owner = actor.seats.some((s) => s.project_id === id && Number(s.is_owner) === 1);
    return owner ? null : `只有项目 ${id} 的 owner 能升到 project:${id}（成员可以提出，但由 owner 决定）`;
  }
  return `未知的升级目标：${scopeKey(kind, id)}`;
}

/**
 * 把若干条升级成目标 scope 的一条。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ids:string[], target:string, evidence:string, actor:object, patch:object, now?:number}} input
 */
export function promote(db, { ids, target, reason: why, actor, patch = {}, now = Date.now() }) {
  if (!Array.isArray(ids) || ids.length === 0) return { ok: false, reason: '至少给一条 ids' };
  const reason = String(why ?? '').trim();
  if (!reason) return { ok: false, reason: '升级必须给 reason：这条为什么在目标范围内通用' };

  let scope;
  try {
    scope = parseScope(target);
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  const denied = checkAuthority(actor, scope);
  if (denied) return { ok: false, reason: denied };

  const olds = ids.map((id) => db.prepare('SELECT * FROM b_items WHERE id = ?').get(id));
  const missing = ids.filter((id, i) => !olds[i]);
  if (missing.length) return { ok: false, reason: `条目不存在：${missing.join(', ')}` };

  db.exec('BEGIN');
  try {
    const res = write(db, {
      ...patch,
      skipDedup: true,
      scope: target,
      derivedFrom: ids,
    });
    if (!res.ok) {
      db.exec('ROLLBACK');
      return res;
    }
    const mark = db.prepare("UPDATE b_items SET state = 'superseded', updated_at = ? WHERE id = ?");
    const edge = db.prepare(`
      INSERT INTO b_edges(from_id, to_id, kind, weight) VALUES(?,?,'promotes',1.0)
      ON CONFLICT(from_id, to_id, kind) DO UPDATE SET weight = 1.0
    `);
    for (const id of ids) {
      mark.run(now, id);
      edge.run(id, res.id);
    }
    db.exec('COMMIT');
    return { ok: true, id: res.id, scope: scopeKey(scope.kind, scope.id), superseded: ids };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

/**
 * 撤回一次升级：提升条目转 retired，原条目恢复 active。
 *
 * **原条目从来没被删**，所以这是"恢复"而不是"重建"。
 */
export function rollbackPromotion(db, { id, reason, now = Date.now() } = {}) {
  const item = db.prepare('SELECT id, state FROM b_items WHERE id = ?').get(id);
  if (!item) return { ok: false, reason: `条目不存在：${id}` };
  if (item.state !== 'active') return { ok: false, reason: `条目 ${id} 当前状态是 ${item.state}，只有 active 能撤回` };
  const origins = db.prepare("SELECT from_id FROM b_edges WHERE to_id = ? AND kind = 'promotes'").all(id).map((r) => r.from_id);
  if (origins.length === 0) return { ok: false, reason: `${id} 不是一次升级的结果（没有 promotes 边）` };

  db.exec('BEGIN');
  try {
    db.prepare("UPDATE b_items SET state = 'retired', updated_at = ? WHERE id = ?").run(now, id);
    const restore = db.prepare("UPDATE b_items SET state = 'active', updated_at = ? WHERE id = ?");
    const edge = db.prepare(`
      INSERT INTO b_edges(from_id, to_id, kind, weight) VALUES(?,?,'rolls-back',1.0)
      ON CONFLICT(from_id, to_id, kind) DO UPDATE SET weight = 1.0
    `);
    for (const origin of origins) {
      restore.run(now, origin);
      edge.run(id, origin);
    }
    db.exec('COMMIT');
    return { ok: true, id, restored: origins, reason: String(reason ?? '') };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

/**
 * 消费方标「这条不适用于我」——不改条目状态，只记一笔负信号。
 */
export function markNotApplicable(db, { itemId, seatId, reason, now = Date.now() } = {}) {
  if (!itemId || !seatId) return { ok: false, reason: '需要 itemId 与 seatId' };
  const item = db.prepare('SELECT id FROM b_items WHERE id = ?').get(itemId);
  if (!item) return { ok: false, reason: `条目不存在：${itemId}` };
  db.prepare(`
    INSERT INTO b_not_applicable (item_id, seat_id, reason, at) VALUES(?,?,?,?)
    ON CONFLICT(item_id, seat_id) DO UPDATE SET reason = excluded.reason, at = excluded.at
  `).run(itemId, seatId, String(reason ?? ''), now);
  const n = db.prepare('SELECT COUNT(*) AS n FROM b_not_applicable WHERE item_id = ?').get(itemId).n;
  return { ok: true, itemId, seats: Number(n) };
}

/** 被标「不适用」的条目（体检用）。 */
export function notApplicableReport(db, { minSeats = 2, limit = 20 } = {}) {
  return db.prepare(`
    SELECT item_id, COUNT(*) AS seats, GROUP_CONCAT(seat_id, ',') AS who
    FROM b_not_applicable GROUP BY item_id HAVING seats >= ? ORDER BY seats DESC LIMIT ?
  `).all(minSeats, limit).map((r) => ({ itemId: r.item_id, seats: Number(r.seats), who: String(r.who).split(',') }));
}
