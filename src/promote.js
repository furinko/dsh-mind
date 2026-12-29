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
import { bigrams, canWriteScope, parseScope, projectPostParts, scopeKey, seatScopeIds, viewerScopes, withTransaction } from './db.js';
import { write } from './memory.js';

/** 这个 actor 能不能往 target 升级。返回 null 表示可以，否则返回拒绝理由。 */
export function checkAuthority(actor, target) {
  if (!actor || !Array.isArray(actor.seats)) return '缺少调用方身份';
  const { kind, id } = target;
  if (!['post', 'project', 'org'].includes(kind)) return `未知的升级目标：${scopeKey(kind, id)}`;
  if (canWriteScope(actor, target)) return null;
  if (kind === 'org') return 'org 级只有 Lead / 用户能升';
  if (kind === 'post') return `只有 ${id} 岗位的成员能升到 post:${id}`;
  return `只有项目 ${id} 的 owner 能升到 project:${id}（成员可以提出，但由 owner 决定）`;
}

function activeSeats(db) {
  const index = new Map();
  for (const seat of db.prepare("SELECT seat_id, post_id, project_id FROM b_seats WHERE state = 'active'").all()) {
    for (const id of seatScopeIds(seat)) index.set(id, seat);
  }
  return index;
}

// 目标已授权后，逐条核实来源。负责人能处理本项目席位的升级，岗位成员只能提交自己的经验。
function canMoveSource(actor, target, row, seats) {
  if (actor.lead === true) return true;
  if (row.scope_kind === 'project_post') {
    const pair = projectPostParts(row.scope_id);
    if (!pair) return false;
    if (target.kind === 'project') return pair.project_id === target.id;
    return target.kind === 'post' && target.id === pair.post_id &&
      canWriteScope(actor, { kind: 'project_post', id: row.scope_id });
  }
  if (row.scope_kind !== 'seat') return false;
  const seat = seats.get(row.scope_id);
  if (!seat) return false;
  if (target.kind === 'project') return seat.project_id === target.id;
  return target.kind === 'post' && seat.post_id === target.id
    && actor.seats.some((s) => s.seat_id === seat.seat_id);
}

/**
 * 把若干条升级成目标 scope 的一条。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ids:string[], target:string, reason:string, actor:object, patch?:object, now?:number}} input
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

  return withTransaction(db, () => {
    const get = db.prepare("SELECT * FROM b_items WHERE id = ? AND state = 'active'");
    const olds = ids.map((id) => get.get(id));
    const seats = activeSeats(db);
    if (olds.some((row) => !row || !canMoveSource(actor, scope, row, seats))) {
      return { ok: false, reason: '来源不存在、已失效或无权升级' };
    }
    const res = write(db, {
      ...inheritFields(olds, patch),
      skipDedup: true,
      scope: target,
      derivedFrom: patch.derivedFrom ?? [],
    });
    if (!res.ok) return res;
    const mark = db.prepare("UPDATE b_items SET state = 'superseded', updated_at = ? WHERE id = ?");
    const edge = db.prepare(`
      INSERT INTO b_edges(from_id, to_id, kind, weight) VALUES(?,?,'promotes',1.0)
      ON CONFLICT(from_id, to_id, kind) DO UPDATE SET weight = 1.0
    `);
    for (const id of ids) {
      mark.run(now, id);
      edge.run(id, res.id);
    }
    return { ok: true, id: res.id, scope: scopeKey(scope.kind, scope.id), superseded: ids };
  });
}

function inheritFields(olds, patch) {
  const INHERIT_COLUMNS = {
    kind: 'kind', title: 'title', body: 'body', sourceType: 'source_type',
    evidence: 'evidence', ifWrong: 'if_wrong', sourceRef: 'source_ref',
  };
  const merged = { ...patch };
  for (const [field, col] of Object.entries(INHERIT_COLUMNS)) {
    if (merged[field] !== undefined && merged[field] !== null && merged[field] !== '') continue;
    const vals = olds.map((r) => r[col] ?? null);
    if (vals.every((v) => v === vals[0]) && vals[0] !== null && vals[0] !== '') merged[field] = vals[0];
  }
  if (merged.supports === undefined || merged.supports === null) {
    const lists = olds.map((r) => { try { return JSON.parse(r.supports || '[]'); } catch { return []; } });
    const first = JSON.stringify(lists[0]);
    if (lists.every((l) => JSON.stringify(l) === first)) merged.supports = lists[0];
  }
  if (merged.pinned === undefined && olds.every((r) => Number(r.pinned) === Number(olds[0].pinned))) {
    merged.pinned = Boolean(olds[0].pinned);
  }

  return merged;
}

/**
 * 撤回一次升级：提升条目转 retired，原条目恢复 active。
 *
 * **原条目从来没被删**，所以这是"恢复"而不是"重建"。
 */
export function rollbackPromotion(db, { id, reason, actor, now = Date.now() } = {}) {
  return withTransaction(db, () => {
    const target = db.prepare("SELECT scope_kind AS kind, scope_id AS id FROM b_items WHERE id = ? AND state = 'active'").get(id);
    if (!target || checkAuthority(actor, target)) return { ok: false, reason: '升级结果不存在、已失效或无权撤回' };
    const sources = db.prepare(`
      SELECT i.id, i.scope_kind, i.scope_id, i.state FROM b_edges e
      LEFT JOIN b_items i ON i.id = e.from_id WHERE e.to_id = ? AND e.kind = 'promotes'
    `).all(id);
    const seats = activeSeats(db);
    if (!sources.length || sources.some((row) => row.state !== 'superseded' || !canMoveSource(actor, target, row, seats))) {
      return { ok: false, reason: '升级来源缺失、状态已变或无权恢复' };
    }
    const origins = sources.map((row) => row.id);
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
    return { ok: true, id, restored: origins, reason: String(reason ?? '') };
  });
}

/**
 * 消费方标「这条不适用于我」——不改条目状态，只记一笔负信号。
 */
export function markNotApplicable(db, { itemId, seatId, reason, viewer, now = Date.now() } = {}) {
  if (!itemId || !seatId) return { ok: false, reason: '需要 itemId 与 seatId' };
  const item = db.prepare("SELECT scope_kind, scope_id FROM b_items WHERE id = ? AND state = 'active'").get(itemId);
  if (!item || (viewer && !viewerScopes(db, viewer).some((s) => s.kind === item.scope_kind && s.id === item.scope_id))) {
    return { ok: false, reason: '条目不存在或不可见' };
  }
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

/** 标题 bigram 集合；与召回同一套切法。 */
const grams = (text) => new Set(bigrams(String(text ?? '')).split(' ').filter(Boolean));

function similarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * 升级候选：**跨 scope** 的近似条目。
 *
 * 与 `findMergeCandidates` 的差别：那个在 scope 内找重复（合并），
 * 这个跨 scope 找"同一件事被两个地方各自记了"（提升）。
 *
 * 目标怎么定：
 *   - 同岗位、不同项目 → `post:<岗位>`（成员自决）
 *   - 同项目、不同席位 → `project:<项目>`（owner 决定）
 * 两类都以 `b_seats` 为准，不从 scope 字符串猜。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{actor:object, minSim?:number, limit?:number}} opts
 */
export function reviewCandidates(db, { actor, minSim = 0.5, limit = 10 } = {}) {
  const rows = db.prepare(`
    SELECT id, title, kind, scope_kind, scope_id
    FROM b_items
    WHERE state = 'active' AND (derived_from = '[]' OR derived_from IS NULL)
      AND scope_kind IN ('seat','project_post')
  `).all();

  const seatInfo = activeSeats(db);

  const sets = rows.map((r) => grams(r.title));
  const used = new Set();
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (used.has(i)) continue;
    used.add(i);
    const cluster = [i];
    for (let j = i + 1; j < rows.length; j += 1) {
      if (used.has(j)) continue;
      if (rows[j].kind !== rows[i].kind) continue;
      if (rows[j].scope_kind !== rows[i].scope_kind) continue;
      if (similarity(sets[i], sets[j]) < minSim) continue;
      used.add(j);
      cluster.push(j);
    }
    if (cluster.length < 2) continue;

    const items = cluster.map((k) => rows[k]);
    const scopes = new Set(items.map((x) => scopeKey(x.scope_kind, x.scope_id)));
    if (scopes.size < 2) continue;                    // 同一个 scope 的重复是"合并"，不是"提升"

    let target = null;
    if (items.every((x) => ['seat','project_post'].includes(x.scope_kind))) {
      const seats = items.map((x) => x.scope_kind === 'project_post'
        ? projectPostParts(x.scope_id) : seatInfo.get(x.scope_id)).filter(Boolean);
      if (seats.length === items.length) {
        const posts = new Set(seats.map((s) => s.post_id));
        const projects = new Set(seats.map((s) => s.project_id));
        if (posts.size === 1 && projects.size > 1) target = { kind: 'post', id: [...posts][0] };
        else if (projects.size === 1 && scopes.size > 1) target = { kind: 'project', id: [...projects][0] };
      }
    }
    if (!target) continue;
    if (checkAuthority(actor, target) !== null) continue;   // 看不到自己没权升的候选
    if (!items.every((row) => canMoveSource(actor, target, row, seatInfo))) continue;

    out.push({
      target: scopeKey(target.kind, target.id),
      kind: items[0].kind,
      items: items.map((x) => ({ id: x.id, title: x.title, scope: scopeKey(x.scope_kind, x.scope_id) })),
    });
    if (out.length >= limit) break;
  }
  return out;
}
