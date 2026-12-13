/**
 * 访问台账：谁在什么席位上看过哪条。
 *
 * 用途只有两个：
 *   ① 回答「这条到底被谁用过」——升级/降级都要它做证据；
 *   ② 跨席位查询留痕——越界不是禁止，但要可追溯。
 *
 * 刻意节流：同一 (item, session) 一分钟内只记一次。召回是高频动作，
 * 不节流这张表会比记忆本身大一个数量级。
 *
 * @module mind/access-log
 */

const THROTTLE_MS = 60_000;

/**
 * 记一次访问（幂等节流）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{itemIds:string[], seatId?:string|null, sessionId?:string|null, via?:string, now?:number}} input
 * @returns {number} 实际写入的行数
 */
export function logAccess(db, { itemIds, seatId = null, sessionId = null, via = 'recall', now = Date.now() } = {}) {
  const ids = [...new Set(itemIds ?? [])].slice(0, 20);
  if (ids.length === 0) return 0;
  const seen = db.prepare(`
    SELECT 1 AS hit FROM b_access_log
    WHERE item_id = ? AND session_id IS ? AND at > ?
    LIMIT 1
  `);
  const insert = db.prepare(`
    INSERT INTO b_access_log (item_id, seat_id, session_id, via, at) VALUES (?,?,?,?,?)
  `);
  let written = 0;
  for (const id of ids) {
    try {
      if (seen.get(id, sessionId, now - THROTTLE_MS)) continue;
      insert.run(id, seatId, sessionId, via, now);
      written += 1;
    } catch { /* 台账是诊断数据，写失败不影响召回 */ }
  }
  return written;
}

/** 某条被哪些不同席位看过（升级/降级的强信号）。 */
export function seatsOf(db, itemId) {
  try {
    return db.prepare(`
      SELECT seat_id, COUNT(*) AS n, MAX(at) AS last
      FROM b_access_log WHERE item_id = ? AND seat_id IS NOT NULL
      GROUP BY seat_id ORDER BY n DESC
    `).all(itemId).map((r) => ({ seatId: r.seat_id, n: Number(r.n), last: Number(r.last) }));
  } catch {
    return [];
  }
}

/**
 * 体检用：被 ≥N 个不同席位看过的条目。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function accessReport(db, { minSeats = 2, limit = 20 } = {}) {
  try {
    return db.prepare(`
      SELECT item_id, COUNT(DISTINCT seat_id) AS seats, COUNT(*) AS hits, MAX(at) AS last
      FROM b_access_log WHERE seat_id IS NOT NULL
      GROUP BY item_id HAVING seats >= ? ORDER BY seats DESC, hits DESC LIMIT ?
    `).all(minSeats, limit).map((r) => ({
      itemId: r.item_id, seats: Number(r.seats), hits: Number(r.hits), last: Number(r.last),
    }));
  } catch {
    return [];
  }
}

/** 跨席位查询的留痕（via='cross-seat'）。 */
export function crossSeatQueries(db, { limit = 20 } = {}) {
  try {
    return db.prepare(`
      SELECT session_id, seat_id, COUNT(DISTINCT item_id) AS items, MAX(at) AS last
      FROM b_access_log WHERE via = 'cross-seat'
      GROUP BY session_id ORDER BY last DESC LIMIT ?
    `).all(limit).map((r) => ({
      sessionId: r.session_id, seatId: r.seat_id, items: Number(r.items), last: Number(r.last),
    }));
  } catch {
    return [];
  }
}

/** 跨席位查询的结果上限：能发现，但不淹没。 */
export const CROSS_SEAT_LIMIT = 5;

/**
 * 跨席位结果只回标题——正文要看，按 id 再 recall 一次。
 *
 * 理由：越界查询的价值在"发现"，不在"读全文"。一次拉 20 条正文进上下文，
 * 就把注意力预算花在了别处；而只看标题，成本是 1/10。
 *
 * @param {Array<object>} items
 * @returns {Array<{id:string,title:string,scope:string,kind:string,stage?:string}>}
 */
export function shapeCrossSeat(items) {
  return (items ?? []).slice(0, CROSS_SEAT_LIMIT).map((x) => ({
    id: x.id, title: x.title, scope: x.scope, kind: x.kind, ...(x.stage ? { stage: x.stage } : {}),
  }));
}
