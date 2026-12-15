/**
 * 岗位/席位技能装载模型（v25）：
 *   岗位卡 `## 技能` 是岗位默认清单；
 *   席位可额外挂载（mounted=1）或停用继承项（mounted=0），有效技能 =（岗位 ∪ 追加）− 停用。
 * `b_skill_refs` 仍是有效集合的派生投影（由 indexPosts / recomputeSeatSkillRefs 写入）。
 *
 * 本模块保持纯读取与覆盖表写入，不 import org.js，避免与 seatStatus 的循环依赖。
 */

export function parseSkillArray(raw) {
  try {
    const v = JSON.parse(raw ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [];
  } catch {
    return [];
  }
}

/** 有效技能集合：去掉停用的继承项，追加席位挂载项，保持稳定顺序。 */
export function applySeatSkillOverrides(postSkills = [], overrides = []) {
  const removed = new Set(overrides.filter((o) => Number(o.mounted) === 0).map((o) => o.name));
  const out = [];
  for (const s of postSkills) if (!removed.has(s) && !out.includes(s)) out.push(s);
  for (const o of overrides) {
    if (Number(o.mounted) === 1 && !removed.has(o.name) && !out.includes(o.name)) out.push(o.name);
  }
  return out;
}

export function getSeatSkillOverrides(db, seatId) {
  try {
    return db.prepare('SELECT name, mounted FROM b_seat_skill_overrides WHERE seat_id = ? ORDER BY name').all(String(seatId));
  } catch {
    return [];
  }
}

export function allSeatSkillOverrides(db) {
  try {
    const rows = db.prepare('SELECT seat_id, name, mounted FROM b_seat_skill_overrides ORDER BY seat_id, name').all();
    const bySeat = new Map();
    for (const r of rows) {
      if (!bySeat.has(r.seat_id)) bySeat.set(r.seat_id, []);
      bySeat.get(r.seat_id).push({ name: r.name, mounted: Number(r.mounted) });
    }
    return bySeat;
  } catch {
    return new Map();
  }
}

export function effectiveSeatSkills(db, seat) {
  const row = typeof seat === 'string'
    ? db.prepare('SELECT seat_id, post_id, project_id, state FROM b_seats WHERE seat_id = ?').get(seat)
    : seat;
  if (!row) return { seatId: null, postSkills: [], overrides: [], effective: [] };
  const post = db.prepare('SELECT status, skills FROM b_posts WHERE post_id = ?').get(row.post_id);
  const postSkills = post && post.status === 'ok' ? parseSkillArray(post.skills) : [];
  const overrides = getSeatSkillOverrides(db, row.seat_id);
  return {
    seatId: row.seat_id, postId: row.post_id, postSkills,
    overrides: overrides.map((o) => ({ name: o.name, mounted: Number(o.mounted) })),
    effective: post && post.status === 'ok' ? applySeatSkillOverrides(postSkills, overrides) : [],
  };
}

/**
 * 改一个席位对某技能的覆盖：mounted=true 装载，false 卸载。
 * 不复制整张岗位清单：岗位已有的技能默认继承；停用继承项写 mounted=0；
 * 追加岗位没有的技能写 mounted=1；恢复继承时删掉覆盖行。
 */
export function setSeatSkillMounted(db, { seatId, name, mounted = true, now = Date.now() } = {}) {
  const sid = String(seatId ?? '').trim();
  const skill = String(name ?? '').trim();
  if (!sid) return { ok: false, reason: '需要 seat_id' };
  if (!/^[^\s`]+$/.test(skill)) return { ok: false, reason: `技能 id 不合法：${skill || '(空)'}` };
  const seat = db.prepare('SELECT seat_id, post_id, state FROM b_seats WHERE seat_id = ?').get(sid);
  if (!seat) return { ok: false, reason: `席位不存在：${sid}` };
  if (seat.state !== 'active') return { ok: false, reason: `席位 ${sid} 已归档，不能改技能` };
  const post = db.prepare('SELECT status, skills FROM b_posts WHERE post_id = ?').get(seat.post_id);
  if (!post || post.status !== 'ok') return { ok: false, reason: `席位 ${sid} 的岗位卡缺失或损坏，不能改技能` };
  const postSkills = parseSkillArray(post.skills);
  const inherited = postSkills.includes(skill);
  const existing = db.prepare('SELECT mounted FROM b_seat_skill_overrides WHERE seat_id = ? AND name = ?').get(sid, skill);
  const want = Boolean(mounted);
  if (want) {
    if (inherited) {
      if (existing && Number(existing.mounted) === 0) {
        db.prepare('DELETE FROM b_seat_skill_overrides WHERE seat_id = ? AND name = ?').run(sid, skill);
        return { ok: true, changed: true, ...effectiveSeatSkills(db, sid) };
      }
      return { ok: true, changed: false, ...effectiveSeatSkills(db, sid) };
    }
    if (existing && Number(existing.mounted) === 1) return { ok: true, changed: false, ...effectiveSeatSkills(db, sid) };
    db.prepare(`
      INSERT INTO b_seat_skill_overrides(seat_id, name, mounted, updated_at) VALUES(?,?,1,?)
      ON CONFLICT(seat_id, name) DO UPDATE SET mounted = 1, updated_at = excluded.updated_at
    `).run(sid, skill, now);
    return { ok: true, changed: true, ...effectiveSeatSkills(db, sid) };
  }
  if (inherited) {
    if (existing && Number(existing.mounted) === 0) return { ok: true, changed: false, ...effectiveSeatSkills(db, sid) };
    db.prepare(`
      INSERT INTO b_seat_skill_overrides(seat_id, name, mounted, updated_at) VALUES(?,?,0,?)
      ON CONFLICT(seat_id, name) DO UPDATE SET mounted = 0, updated_at = excluded.updated_at
    `).run(sid, skill, now);
    return { ok: true, changed: true, ...effectiveSeatSkills(db, sid) };
  }
  if (!existing) return { ok: true, changed: false, ...effectiveSeatSkills(db, sid) };
  db.prepare('DELETE FROM b_seat_skill_overrides WHERE seat_id = ? AND name = ?').run(sid, skill);
  return { ok: true, changed: true, ...effectiveSeatSkills(db, sid) };
}
