/**
 * 组织层 —— 席位与技能引用的可查面（v3 第一刀：只做「这个席位能不能装配」）。
 *
 * 两条由 lead 拍定的硬口径：
 * 1. 卡引用的 `post_id` 在库中查不到 → **拒绝该席位装配**；
 * 2. 卡引用的技能不存在 → **拒绝该席位装配，但不拒绝插件启动**
 *    （profile 起不来是事故；席位起不来是可见的局部故障）。
 *
 * 拒绝必须**可见**：不可用的席位要在目录层留一行，否则我们只是把
 * 「静默降级」换成了「静默消失」。
 *
 * @module mind/org
 */
import { catalog, orphans, postsUsable, scopeKey, viewerScopes } from './db.js';
import { duplicateMemoryGroups } from './health.js';
import { applySeatSkillOverrides, effectiveSeatSkills, getSeatSkillOverrides } from './skill-mounts.js';
import { resolveSkills, skillView } from './skill-view.js';
import { callerIsRoot } from './caller.js';
/** 席位状态枚举。 */
export const SEAT_STATES = ['active', 'archived'];

/**
 * 记下「这一轮宿主确实有 skills 服务」。
 *
 * 为什么需要它：`checked_at` 被失效事件归零后，"曾经校验过"这个事实就丢了，
 * 于是分不清「校验过期」（?）和「从来没有能力校验」（—）。
 * 这个标记是那两种状态唯一的分界线，写 `b_evolve`（已有表，不新增结构）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} [now]
 */
export function noteSkillsSeen(db, now = Date.now()) {
  db.prepare(`
    INSERT INTO b_evolve(key, value, alpha, beta, updated_at) VALUES('skills.seen', 1, 1, 1, ?)
    ON CONFLICT(key) DO UPDATE SET value = 1, updated_at = excluded.updated_at
  `).run(now);
}

/**
 * 宿主是否曾经有过 skills 服务。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {boolean}
 */
export function skillsSeen(db) {
  return Boolean(db.prepare("SELECT 1 AS x FROM b_evolve WHERE key = 'skills.seen' AND value > 0").get());
}

/**
 * 开一个席位。同一 seat_id 重复开是幂等的（更新而非报错）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{seat_id:string, post_id:string, project_id:string, roles?:string[], now?:number}} seat
 */
export function openSeat(db, seat) {
  const now = seat.now ?? Date.now();
  if (!seat.seat_id) throw new Error('seat_id 必填');
  if (!seat.post_id) throw new Error(`席位 ${seat.seat_id} 缺 post_id`);
  if (!seat.project_id) throw new Error(`席位 ${seat.seat_id} 缺 project_id`);
  const owner = db.prepare(`SELECT p.project_id, s.post_id FROM b_projects p JOIN b_seats s ON s.seat_id = p.owner_seat_id
    WHERE p.owner_seat_id = ? AND p.state = 'active'`).get(seat.seat_id);
  if (owner && (owner.project_id !== seat.project_id || owner.post_id !== seat.post_id)) {
    throw new Error(`席位 ${seat.seat_id} 是项目 ${owner.project_id} 的负责人，不能用开席位换岗或挪项目；请修复原岗位后重扫`);
  }
  db.prepare(`
    INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
    VALUES (?,?,?,?, 'active', ?, ?)
    ON CONFLICT(seat_id) DO UPDATE SET
      post_id = excluded.post_id, project_id = excluded.project_id,
      roles = excluded.roles, state = 'active', updated_at = excluded.updated_at
  `).run(seat.seat_id, seat.post_id, seat.project_id,
    JSON.stringify(seat.roles ?? []), now, now);
  syncSeatEdge(db, seat.seat_id);
}

/**
 * 归档一个席位。**不删除**——删了就没有历史可查。
 *
 * ⚠ **活不许挂在不活跃的宿主上**：席位名下的未结任务一归档就会从"我的任务"里消失
 * （哪怕库里还是 `delegated`），从此**既没人交卷也没人看见**。所以归档前必须把它们转派或
 * 标 `cancelled`——**在这里拦**，因为归档是"一个决定发生的时刻"，此刻人手上还有上下文；
 * 等任务从目录层消失之后再发现，只能靠翻库。
 *
 * **「未结」= `state NOT IN ('done','cancelled','abandoned')`**，含 `submitted/rejected`；`abandoned` 仅兼容迁移前历史：
 * 活还没结束，验收还没发生——那时候归档等于把"有人交了卷"一起埋掉。
 *
 * ⚠ **将来任何批量归档 / 删项目连带归档，也必须过这道闸**：绕过 `archiveSeat` 直接
 * `UPDATE b_seats SET state='archived'` 的写法会漏掉它（今天的生产端只有 `org archive` 一条）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} seatId
 * @param {number} [now]
 * @throws 该席位还有未结任务时抛（由工具层转成 ok:false + reason）
 */
export function archiveSeat(db, seatId, now = Date.now()) {
  // **活还没结束就算未结**：`open` / `delegated` / **`submitted`**（已交卷待验收）都拦。
  // 只数 open+delegated 会把"有人交了卷"这件事一起埋掉——而且没人会知道。
  const live = Number(db.prepare(
    "SELECT COUNT(*) AS n FROM b_intents WHERE seat_id = ? AND state NOT IN ('done','cancelled','abandoned')",
  ).get(seatId)?.n ?? 0);
  if (live > 0) {
    throw new Error(`席位 ${seatId} 还有 ${live} 条未结任务——先重派或由 Lead 标 cancelled，再归档`);
  }
  const r = db.prepare("UPDATE b_seats SET state = 'archived', updated_at = ? WHERE seat_id = ?")
    .run(now, seatId);
  syncSeatEdge(db, seatId);
  return { ok: r.changes > 0 };
}

/**
 * 把席位绑到会话上（**活指针**）。
 *
 * 与 `child_session_id`（历史，永不判死）不同：这一列是"现在谁在扮演"，
 * 所以它会变、也可能失效——失效不靠心跳，靠下一次投递失败。
 *
 * `sessionId` **只能由工具层从 `execute` 第二参（`args2.agent.session.id`）读出来再传进来**。
 * 它不是工具参数：调用方碰不到它，这才是"副作用比声明可靠"。真机证实 `ctx.session` /
 * `ctx.sessionId` / `ctx.agent` 一律抛 `cannot get property … without inject`。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{seat_id:string, sessionId:string, now?:number}} bind
 * @returns {{seat_id:string, sessionId:string, boundAt:number}}
 * @throws 缺参 / 席位不存在 / 席位已归档时抛（由工具层转成 ok:false + reason）
 */
export function bindSeat(db, bind) {
  const now = bind.now ?? Date.now();
  if (!bind.seat_id) throw new Error('bind 需要 seat_id');
  if (!bind.sessionId) throw new Error('bind 缺少调用方会话 id');
  const row = db.prepare('SELECT state FROM b_seats WHERE seat_id = ?').get(bind.seat_id);
  // bind **不建席位**：绑定是"承认这顶帽子已经在"，静默建一条会让拼错的 seat_id 变成新席位
  if (!row) throw new Error(`席位 ${bind.seat_id} 不存在（bind 不建席位，先 open）`);
  if (row.state !== 'active') throw new Error(`席位 ${bind.seat_id} 已归档，不能绑定`);
  db.prepare('UPDATE b_seats SET session_id = ?, bound_at = ?, updated_at = ? WHERE seat_id = ?')
    .run(bind.sessionId, now, now, bind.seat_id);
  return { seat_id: bind.seat_id, sessionId: bind.sessionId, boundAt: now };
}

/**
 * 解除一个活跃席位的会话绑定。Lead 可以解绑任意活跃席位；非 Lead 只能由当前绑定会话解绑自己。
 * 已经解绑是幂等成功；归档席位不经过这里改状态，也不借解绑顺手清历史。
 *
 * `sessionId` 与 `callerIsLead` 都必须由工具层从宿主身份推导，不能采信调用方自报。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{seatId?:string, sessionId?:string|null, callerIsLead?:boolean}} [input]
 * @returns {{ok:boolean, seat_id:string, state?:string, sessionId?:string|null,
 *   changed?:boolean, alreadyUnbound?:boolean, reason?:string}}
 */
export function unbindSeat(db, input = {}) {
  const seatId = String(input.seatId ?? '').trim();
  if (!seatId) throw new Error('unbind 需要 seatId');
  const row = db.prepare('SELECT state, session_id FROM b_seats WHERE seat_id = ?').get(seatId);
  if (!row) return { ok: false, seat_id: seatId, reason: `席位 ${seatId} 不存在` };
  if (row.state !== 'active') {
    return {
      ok: false, seat_id: seatId, state: row.state,
      reason: `席位 ${seatId} 当前状态是 ${row.state}，只有 active 席位能解绑`,
    };
  }

  const boundSession = row.session_id == null || row.session_id === '' ? null : String(row.session_id);
  if (!boundSession) {
    return { ok: true, seat_id: seatId, sessionId: null, changed: false, alreadyUnbound: true };
  }
  const caller = typeof input.sessionId === 'string' && input.sessionId.trim()
    ? input.sessionId.trim()
    : null;
  if (input.callerIsLead !== true && caller !== boundSession) {
    return {
      ok: false, seat_id: seatId, state: row.state,
      reason: `授权失败：席位 ${seatId} 只能由根 Lead 或当前绑定会话解绑`,
    };
  }

  // 只解除活指针；state / roles / updated_at / 任务都不是解绑的写入对象。
  const r = db.prepare(`
    UPDATE b_seats SET session_id = NULL, bound_at = NULL
    WHERE seat_id = ? AND state = 'active' AND session_id = ?
  `).run(seatId, boundSession);
  if (!r.changes) {
    return { ok: false, seat_id: seatId, state: row.state, reason: `席位 ${seatId} 的绑定已变化，本次未写入` };
  }
  return { ok: true, seat_id: seatId, sessionId: boundSession, changed: true, alreadyUnbound: false };
}

/**
 * 会话销毁时清掉它持有的全部**活跃**席位绑定。只清 `session_id / bound_at`，
 * 不改席位状态、角色、更新时间或任何任务；归档席位保留历史原样。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string|null|undefined} sessionId
 * @returns {{cleared:number, seatIds:string[]}}
 */
export function clearSeatBinding(db, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return { cleared: 0, seatIds: [] };
  const seatIds = db.prepare(
    "SELECT seat_id FROM b_seats WHERE session_id = ? AND state = 'active' ORDER BY seat_id",
  ).all(sessionId).map((r) => r.seat_id);
  if (!seatIds.length) return { cleared: 0, seatIds: [] };
  const r = db.prepare(
    "UPDATE b_seats SET session_id = NULL, bound_at = NULL WHERE session_id = ? AND state = 'active'",
  ).run(sessionId);
  return { cleared: Number(r.changes), seatIds };
}

/**
 * 席位关系边 = `b_seats` 的**派生投影**（不是第二份真相）：
 * active 席位有一条 `project → seat` 的 `seat` 边；没有这个席位 / 已归档 → 一条都没有。
 * 图谱消费方只读 `b_edges`，所以它必须在**同一处**随 b_seats 变化，别在事件处理里另写一遍。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} seatId
 */
export function syncSeatEdge(db, seatId) {
  const row = db.prepare('SELECT project_id, state FROM b_seats WHERE seat_id = ?').get(seatId);
  db.prepare("DELETE FROM b_edges WHERE to_id = ? AND kind = 'seat'").run(seatId);
  if (!row || row.state !== 'active') return;
  db.prepare(`
    INSERT INTO b_edges(from_id, to_id, kind, weight) VALUES (?,?,?,1.0)
    ON CONFLICT(from_id, to_id, kind) DO UPDATE SET weight = 1.0
  `).run(row.project_id, seatId, 'seat');
}

/**
 * 登记某席位引用的技能及解析结果。
 * 解析（`ctx.skills.get`）是异步的，只能在装配之外做；结果落库后装配期只读表。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} seatId
 * @param {{name:string, resolved?:boolean}[]} refs
 * @param {number} [now]
 */
export function setSkillRefs(db, seatId, refs, now = Date.now()) {
  db.prepare('DELETE FROM b_skill_refs WHERE seat_id = ?').run(seatId);
  const ins = db.prepare('INSERT INTO b_skill_refs(seat_id, name, resolved, checked_at) VALUES (?,?,?,?)');
  for (const r of refs) ins.run(seatId, r.name, r.resolved ? 1 : 0, r.resolved == null ? 0 : now);
}

// 失效事件令在途结论作废；并发窗口各用各的现场结果，较旧扫描不得覆盖较新投影。
const epochs = new WeakMap();
const latest = new WeakMap();
// 每代弱引用会话核验证据；换代丢弃全部旧窗口结论，不把身份写入共享索引。
export function skillEpoch(db) {
  if (!epochs.has(db)) epochs.set(db, new WeakMap());
  return epochs.get(db);
}
export async function verifySeatSkills(db, source, { seatIds, publish = true, now = Date.now() } = {}) {
  const epoch = skillEpoch(db);
  const seats = seatIds ?? db.prepare("SELECT seat_id FROM b_seats WHERE state = 'active'").all().map(s => s.seat_id);
  const wanted = new Map(seats.map(id => [id, effectiveSeatSkills(db, id).effective]));
  const token = {};
  if (publish) {
    if (!latest.has(db)) latest.set(db, new Map());
    for (const id of seats) latest.get(db).set(id, token);
  }
  const results = await resolveSkills(source, new Set([...wanted.values()].flat()), epoch);
  const current = () => epoch === epochs.get(db);
  if (!current()) results.clear();
  let resolved = 0, unresolved = 0, pending = 0;
  for (const [id, names] of wanted) {
    const refs = names.map(name => {
      const hit = results.get(name);
      if (hit) resolved++; else unresolved++;
      if (hit == null) pending++;
      return { name, resolved: hit };
    });
    if (publish && current() && token === latest.get(db)?.get(id)) {
      setSkillRefs(db, id, refs, now);
      latest.get(db).delete(id);
    }
  }
  return { resolved, unresolved, pending, view: { results, current, hasSkills: Boolean(source) } };
}

/** 项目列表和看板使用同一口径；可读投影不是写操作的授权依据。 */
export function ownerReady(project, seats) {
  return seats.some(s => s.project === project.projectId && s.seatId === project.owner && s.ready && s.postChecked);
}

/** 指定动作只查负责人和目标席位；不加载其他项目的技能正文。无 Agent 的网页和成员不发布到根视图。 */
export async function liveReadiness(db, env, exec, target) {
  let seatIds;
  if (target) {
    const ids = new Set((target.seatIds ?? []).map(id => String(id ?? '').trim()).filter(Boolean));
    const project = String(target.projectId ?? '').trim()
      || (target.intentId && db.prepare('SELECT project_id FROM b_intents WHERE id = ?').get(String(target.intentId).trim())?.project_id)
      || (ids.size && db.prepare('SELECT project_id FROM b_seats WHERE seat_id = ?').get([...ids][0])?.project_id);
    const owner = project && db.prepare('SELECT owner_seat_id FROM b_projects WHERE project_id = ?').get(project)?.owner_seat_id;
    if (owner) ids.add(owner);
    const active = db.prepare("SELECT 1 FROM b_seats WHERE seat_id = ? AND state = 'active'");
    seatIds = [...ids].filter(id => active.get(id));
  }
  // 只有后台失效重扫能借最近根视图；无调用方的 list 不能沿用上一个窗口。
  const source = skillView(env, exec ?? {});
  const { view } = await verifySeatSkills(db, source, { seatIds, publish: (!env.withoutAgent || !!source) && callerIsRoot(exec) });
  if (env.withoutAgent && !source && env.get?.('skills')) view.missingRoot = true;
  exec?.signal?.throwIfAborted?.();
  return view;
}

/** 正式开工只认当前动作核验；库内原语在没有岗位投影的离线夹具中仍可构造历史数据。 */
export function seatProblem(db, projectId, seatId, view, role = '席位') {
  if (!view && !db.prepare("SELECT 1 FROM b_evolve WHERE key = 'posts.scanned' AND value > 0").get()
    && db.prepare("SELECT 1 FROM b_seats WHERE seat_id = ? AND project_id = ? AND state = 'active'").get(seatId, projectId)
    && (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'b_skill_refs'").get()
      || !db.prepare('SELECT 1 FROM b_skill_refs WHERE seat_id = ?').get(seatId))) return null;
  const row = seatStatus(db, view).find(s => s.seatId === seatId && s.project === projectId);
  if (row?.ready && row.postChecked && (view?.results || !row.checks.length)) return null;
  if (view?.missingRoot && row?.state === 'unverified') {
    return `${role} ${seatId} 未核验：未取得在线根会话的技能视图。请回到对应根会话执行 org reindex，再点看板顶部「刷新」后重试`;
  }
  const pending = row?.checks.filter(r => !view?.results || r.resolved == null).map(r => r.name).join(' ');
  const why = !row ? '不存在、已归档或不属于本项目' : row.reasons.join('；') || row.unverifiedReason
    || (row.skillsUnreadable ? '岗位卡技能声明损坏' : row.postChecked ? `技能待复验 ${pending}` : '岗位卡尚未校验');
  const status = !row || !row.postChecked ? '未校验' : row.ready ? 'pending' : row.state;
  const fix = !row ? '请先用 org open 恢复本项目席位，' : row.state === 'blocked' ? '请检查岗位卡或当前预设的技能调用权限，' : '';
  return `${role} ${seatId} 不可用（${status}）：${why}；${fix}在对应根会话执行 org reindex 后重试`;
}

/** 已进入正式立项准备的项目不能再当成独立派单。标记先于异步探测，重启或失败后仍可原参重试。 */
export function prepareProject(db, projectId, ownerSeatId) {
  db.prepare(`INSERT OR IGNORE INTO b_evolve(key,value,updated_at)
    SELECT ?,1,? WHERE NOT EXISTS (SELECT 1 FROM b_projects WHERE project_id = ?)
    AND EXISTS (SELECT 1 FROM b_seats WHERE seat_id = ? AND project_id = ? AND state = 'active')`)
    .run(`project.preparing:${projectId}`, Date.now(), projectId, ownerSeatId, projectId);
}

/** 没有登记 Project 的独立任务不凭空附加负责人；已登记项目必须检查真实 Owner，不能借其他 ready 席位。 */
export function projectProblem(db, projectId, view) {
  if (!projectId) return null;
  const project = db.prepare('SELECT state, owner_seat_id FROM b_projects WHERE project_id = ?').get(projectId);
  if (!project) return db.prepare('SELECT 1 FROM b_evolve WHERE key = ?').get(`project.preparing:${projectId}`)
    ? `项目 ${projectId} 负责人尚未完成立项校验；执行 org reindex 并重试 project_bootstrap 或 project_open` : null;
  if (project.state !== 'active') return `项目 ${projectId} 为 ${project.state}，请先通过 org project_reopen 重开`;
  return seatProblem(db, projectId, project.owner_seat_id, view, '负责人席位');
}

/**
 * 按当前有效技能集合（岗位继承 + 席位覆盖）重算某席位的 b_skill_refs。
 * 看板改完席位级装载/卸载后调用；需要 async 探宿主 skills.get。
 */
export async function recomputeSeatSkillRefs(db, seatId, skills, now = Date.now()) {
  const seat = db.prepare('SELECT seat_id, post_id FROM b_seats WHERE seat_id = ?').get(seatId);
  if (!seat) return { ok: false, reason: `席位不存在：${seatId}` };
  const { effective } = effectiveSeatSkills(db, seatId);
  const { resolved, unresolved, pending } = await verifySeatSkills(db, skills, { seatIds: [seatId], now });
  return { ok: true, seatId, skills: effective, resolved, unresolved, checked: Boolean(skills) && pending === 0 };
}

/**
 * 把所有技能引用标记为「待复验」：`checked_at = 0`，**不删行**。
 *
 * 触发点：宿主的 `skills/change`（技能增删改后的失效通知）。行的存在本身
 * 仍是事实（这个席位引用过这些技能），失效的只是"我什么时候确认过它还在"。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{stale:number}}
 */
export function markAllSkillRefsStale(db) {
  epochs.delete(db);
  latest.delete(db);
  const r = db.prepare('UPDATE b_skill_refs SET checked_at = 0 WHERE checked_at != 0').run();
  return { stale: r.changes };
}

/**
 * 后台重解析待复验的技能引用。**装配期绝不调用它**（装配是同步、零 await 的）。
 *
 * 没有技能服务（profile 没装 dsh-skill）时直接返回，什么都不假装：
 * 引用会一直是「待复验」，目录层会一直显示「?」——这是诚实的，不是降级。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{get?:(name:string)=>Promise<any>, has?:(name:string)=>boolean}} [skills]
 * @param {number} [now]
 * @returns {Promise<{refreshed:number, resolved:number, unresolved:number}>}
 */
export async function refreshSkillRefs(db, skills, now = Date.now()) {
  const rows = db.prepare('SELECT seat_id, name FROM b_skill_refs WHERE checked_at = 0').all();
  if (rows.length === 0) return { refreshed: 0, resolved: 0, unresolved: 0 };
  if (!skills || (!skills.get && !skills.resolve)) {
    return { refreshed: 0, resolved: 0, unresolved: rows.length };
  }

  const epoch = skillEpoch(db);
  const results = await resolveSkills(skills, new Set(rows.map(r => r.name)));
  if (epoch !== epochs.get(db)) return { refreshed: 0, resolved: 0, unresolved: rows.length };
  const upd = db.prepare('UPDATE b_skill_refs SET resolved = ?, checked_at = ? WHERE seat_id = ? AND name = ? AND checked_at = 0');
  let resolved = 0;
  let unresolved = 0;
  for (const r of rows) {
    const hit = results.get(r.name);
    const ok = hit ? 1 : 0;
    if (ok) resolved++; else unresolved++;
    if (hit != null) upd.run(ok, now, r.seat_id, r.name);
  }
  return { refreshed: rows.length, resolved, unresolved };
}

/**
 * 读岗位卡投影（`b_posts`）。**装配期只用它，绝不碰文件**。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{posts:Map<string,{status:string, reason:string|null, skills:string[]}>, scanned:boolean, dirMissing:boolean}}
 */
function loadPosts(db) {
  const rows = db.prepare('SELECT post_id, status, reason, skills FROM b_posts').all();
  const skillsOf = (raw) => {
    // **读不出来 ≠ 没有**：坏 JSON / 不是数组一律返回 null（fail closed），
    // 由 seatStatus 判成「未解析 → 待复验」。降级成 [] 会让一张声明了技能的坏卡显示「就绪」。
    try { const v = JSON.parse(raw ?? '[]'); return Array.isArray(v) ? v.map(String) : null; } catch { return null; }
  };
  const posts = new Map(rows.map((r) => [r.post_id, { status: r.status, reason: r.reason, skills: skillsOf(r.skills) }]));
  const scanned = Boolean(db.prepare("SELECT 1 AS x FROM b_evolve WHERE key = 'posts.scanned' AND value > 0").get());
  const dirMissing = Boolean(db.prepare("SELECT 1 AS x FROM b_evolve WHERE key = 'posts.dir_missing' AND value > 0").get());
  return { posts, scanned, dirMissing };
}

/**
 * 席位四态的相遇次序：**数值小者赢，`seatStatus` 由本表派生**（不靠 if/else 的书写顺序）。
 *
 * 键是**原因 code**，不是文案——文案随便改，分类不变。
 *   0 post-missing     库里没有这张卡 → 确定不可用（blocked）
 *   1 post-unparsable  卡在但读不出 → 同样不可用（blocked）；判它只要本地 b_posts，不需要 skills 服务
 *   2 unverified       没有校验能力 → 无从判断
 *   3 skill-missing    技能缺 → blocked
 *   4 pending          技能待复验
 *   5 ready            就绪
 *
 * 次序列理由：身份层「知道它坏了」强于「不知道它新旧」；而「没有校验能力」时，
 * 技能层的"坏了"也不可信，所以 skill-missing 让位于 unverified。
 * 前两项语义上都是"确定不可用"，但**必须有稳定次序**，否则排序结果依赖实现。
 */
export const SEAT_STATE_RANK = { 'post-missing': 0, 'post-unparsable': 1, unverified: 2, 'skill-missing': 3, pending: 4, ready: 5 };

/**
 * 由 code 集合派生对外状态——**`state` 是派生值，不是某处顺手写的**（同构于 `search_text === searchTextOf(...)`）。
 * 未登记的 code 直接抛：`SEAT_STATE_RANK['x']` 是 `undefined`，`undefined - number` 得 NaN，
 * 而 `sort` 拿 NaN 比较**不抛错、不告警**，只是排到某个不确定的位置——这正是排序表要消灭的东西。
 * @param {Iterable<string>} codes
 * @returns {string} blocked | unverified | pending | ready
 */
export function stateOf(codes) {
  const all = [...codes];
  const unknown = all.filter((c) => !(c in SEAT_STATE_RANK));
  if (unknown.length) throw new Error(`未登记的席位状态 code：${unknown.join(', ')}——先写进 SEAT_STATE_RANK`);
  const top = all.sort((a, b) => SEAT_STATE_RANK[a] - SEAT_STATE_RANK[b])[0];
  return ['unverified', 'pending', 'ready'].includes(top) ? top : 'blocked';
}

/**
 * 席位可用性。四种状态，**互不冒充**：
 *
 * | state | 含义 | 渲染 |
 * |---|---|---|
 * | `ready` | 技能已校验且齐全 | `✅ 就绪` |
 * | `pending` | 校验过，但之后收到失效通知 | `?  技能待复验（N 条）` |
 * | `unverified` | **无从校验**（没有 skills 服务 / 岗位卡目录不存在） | `—  <原因>` |
 * | `blocked` | 岗位不存在 / 卡片坏了 / 缺技能 | `⚠️ 不可用：…` |
 *
 * **四态相遇的次序是数据，不是注释**：见 `SEAT_STATE_RANK`（身份层 `post-missing` > `unverified`
 * > 技能层 `blocked` > `pending` > `ready` 取先命中者）。改次序请改那张表，测试会拦住。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * 绑定活性与席位可用性是两条正交事实：回调 false 只隐藏失效的 bound，不改 ready/blocked/pending；
 * undefined（含没有回调、回调抛错或返回其他值）是"无法校验"，保留历史 bound，绝不冒充在线或失效。
 *
 * @param {{knownPosts?:Set<string>, hasSkills?:boolean, posts?:ReturnType<typeof loadPosts>,
 *   isSessionLive?:(sessionId:string)=>boolean|undefined}} [opts]
 * @returns {{seatId:string, project:string, post:string, state:string, ready:boolean,
 *   bound:{sessionTail:string, at:number|null}|null, bindingStale:boolean, bindingLive:boolean|null,
 *   pending:number, postChecked:boolean, unverifiedReason:string|null, reasons:string[], reasonCodes:string[]}[]}
 */
export function seatStatus(db, opts = {}) {
  const knownPosts = opts.knownPosts;
  const postsInfo = opts.posts ?? loadPosts(db);
  const isSessionLive = typeof opts.isSessionLive === 'function' ? opts.isSessionLive : null;
  const seats = db.prepare(`
    SELECT seat_id, post_id, project_id, session_id, bound_at FROM b_seats WHERE state = 'active'
    ORDER BY project_id, seat_id
  `).all();
  const refs = db.prepare('SELECT name, resolved, checked_at FROM b_skill_refs WHERE seat_id = ? ORDER BY name');

  // 只要宿主曾经有过 skills 服务（或本轮探到了），才谈得上"校验过/过期"。
  const everChecked = Number(db.prepare('SELECT COUNT(*) AS n FROM b_skill_refs WHERE checked_at != 0').get().n) > 0;
  // **当前探测在场时以它为准**：`opts.hasSkills === false` 意味着"现在没有这个能力"，
  // 不许被 `skills.seen`（曾经见过）顶成"能校验"——用过去时回答现在时，结果一定偏乐观。
  const canVerify = opts.hasSkills ?? (skillsSeen(db) || everChecked);

  return seats.map((s) => {
    const reasons = [];                 // [{ code, text }]：**code 是判据，text 只影响显示**
    let unverifiedReason = null;

    // 岗位（身份层）判定：优先用注入的集合；否则用岗位卡投影
    if (knownPosts) {
      if (!knownPosts.has(s.post_id)) reasons.push({ code: 'post-missing', text: `岗位 \`${s.post_id}\` 不存在` });
    } else if (postsInfo.scanned) {
      if (postsInfo.dirMissing) {
        // 扫过了、但卡目录根本不存在 → 身份层缺位，不判死也不判就绪
        unverifiedReason = '未接入岗位卡（posts 目录不存在）';
      } else {
        const p = postsInfo.posts.get(s.post_id);
        if (!p) reasons.push({ code: 'post-missing', text: `岗位 \`${s.post_id}\` 不存在` });
        else if (p.status !== 'ok') reasons.push({ code: 'post-unparsable', text: `岗位卡解析失败：${p.reason ?? '未知原因'}` });
      }
    }
    // 还没扫过（老库/测试）：保持"未接入"的老行为——不判死，只留一行声明

    // 按有效名字逐个核对；同样行数的旧引用、失效的负结论都不构成证据。
    const card = postsInfo.posts.get(s.post_id);
    const skillsUnreadable = Boolean(card && card.skills == null);
    const stored = new Map(refs.all(s.seat_id).map(r => [r.name, r.checked_at ? Boolean(r.resolved) : null]));
    const names = card?.skills ? applySeatSkillOverrides(card.skills, getSeatSkillOverrides(db, s.seat_id)) : [...stored.keys()];
    const checks = names.map(name => ({ name, resolved: !canVerify || opts.current?.() === false ? null
      : (opts.results ?? stored).get(name) ?? null }));
    const lost = checks.filter(r => r.resolved === false).map(r => `\`${r.name}\``);
    if (lost.length) reasons.push({ code: 'skill-missing', text: `缺少技能 ${lost.join(' ')}（当前不可调用）` });
    const pendingCount = skillsUnreadable ? 1 : checks.filter(r => r.resolved == null).length;

    // 相遇次序取 SEAT_STATE_RANK 里 rank 最小者；**判据只认 code，不认文案**
    if (!canVerify && !unverifiedReason) unverifiedReason = '技能未校验（宿主无 skills 服务）';
    const codes = new Set(['ready']);
    if (pendingCount > 0) codes.add('pending');
    for (const r of reasons) codes.add(r.code);
    if (!canVerify || unverifiedReason) codes.add('unverified');
    const state = stateOf(codes);

    // 活性是当次只读探测，不回写绑定。只有严格 boolean 有结论；未知不能交给 Boolean() 变成 true。
    let bindingLive = null;
    let probed;
    if (s.session_id && isSessionLive) {
      try { probed = isSessionLive(String(s.session_id)); } catch { probed = undefined; }
      if (probed === true) bindingLive = true;
      else if (probed === false) bindingLive = false;
    }
    const bindingStale = bindingLive === false;

    return {
      seatId: s.seat_id,
      project: s.project_id,
      post: s.post_id,
      // 绑定只给**末 8 位 + 时刻**：完整会话 id 每轮都进上下文就是白付 token，
      // 而"是不是同一个会话"用末 8 位足够判（租户 / 进程前缀相同，尾部随机）。
      // 明确失效时不再展示 bound；未知则保留历史绑定并同时给 bindingLive=null。
      bound: s.session_id && !bindingStale
        ? { sessionTail: String(s.session_id).slice(-8), at: s.bound_at == null ? null : Number(s.bound_at) }
        : null,
      bindingStale,
      bindingLive,
      state,
      ready: state === 'ready',
      checks,
      pending: pendingCount,
      skillsUnreadable,
      postChecked: Boolean(knownPosts) || (postsInfo.scanned && !postsInfo.dirMissing),
      unverifiedReason,
      reasons: reasons.map((r) => r.text),
      reasonCodes: reasons.map((r) => r.code),
    };
  });
}

/**
 * 一行席位状态。**四种状态都留痕**：两个出口（「我的席位」/「组织席位」）共用这一份，
 * 免得同一段文案两处写——那是同一个值换条路漏到用户眼前的老形态。
 * @param {ReturnType<typeof seatStatus>[number]} s
 * @returns {string}
 */
function seatLine(s) {
  const label = `${s.project}/${s.seatId}`;
  // 历史绑定不是在线证明：明确失效、确认在线、无法校验三种文案互不冒充。
  const binding = s.bindingStale === true
    ? ' · 绑定失效'
    : s.bound
      ? (s.bindingLive === true ? ' · 会话在线' : ' · 活性未知')
      : '';
  // **内部值不许进文案**：个数说不出来时（skills 读不出 / 形状不是有限数）就说"读不出来"。
  const pendingText = (x) => (x.skillsUnreadable || !Number.isFinite(x.pending) ? '技能声明读不出来' : `${x.pending} 条`);
  if (s.state === 'ready') return `${label}    ✅ 就绪${binding}`;
  if (s.state === 'unverified') return `${label}    —  ${s.unverifiedReason ?? '未校验'}${binding}`;
  if (s.state === 'pending') return `${label}    ?  技能待复验（${pendingText(s)}）${binding}`;   // 不冒充就绪，也不判死
  // 「有话说」的判据不能只看 pending > 0：NaN 比不出大小，Infinity 只是碰巧 > 0
  const stale = (s.skillsUnreadable || !Number.isFinite(s.pending) || s.pending > 0) ? `；技能待复验（${pendingText(s)}）` : '';
  return `${label}    ⚠️ 不可用：${s.reasons.join('；')}${stale}${binding}`;
}

/**
 * 「## 组织席位（全部活跃席位）」——**这是"我看见的"，不是"我的"**。
 * 标题不许写"我的"：调用方没绑定席位时，这一整段是组织内全部活跃席位。
 * 括号里只说这个视图的范围（全部活跃席位），不说会话状态——会话状态由调用方在上面一行说。
 * @param {ReturnType<typeof seatStatus>} items
 * @returns {string}
 */
export function renderSeats(items) {
  if (!items.length) return '';
  const lines = ['## 组织席位（全部活跃席位）', ...items.map(seatLine)];
  // 岗位（post_id）校验依赖身份层，本阶段还没接上。
  // **不能静默跳过**：规则「岗位查不到 → 拒绝装配」现在是"已拍板但未生效"，
  // 必须在目录层自己说出来，否则下一个人会以为它已经在跑了。
  if (items.some((s) => s.postChecked === false)) {
    lines.push('（岗位校验未接入：本轮只校验技能引用）');
  }
  return lines.join('\n');
}

/**
 * 「## 我的席位」——**只在按会话过滤到"确实绑了一个席位"时才这么叫**。
 * @param {ReturnType<typeof seatStatus>[number]} seat 本会话绑定的那个席位
 * @param {number} total 组织内活跃席位总数（用来交代"还有几个没展开"）
 * @returns {string}
 */
function renderMySeat(seat, total) {
  const lines = ['## 我的席位', seatLine(seat)];
  const others = Math.max(0, Number(total) - 1);
  if (others > 0) lines.push(`（另有 ${others} 个席位未展开）`);
  return lines.join('\n');
}

/** 任务段最多列几条。多了就给"还有 N 条"——不把目录层变成任务列表。 */
const MY_TASKS_LIMIT = 3;

/**
 * 「## 我的任务」——**只有绑定了席位才存在"我的"**，所以只在那个分支调用。
 *
 * ⚠ **任务按本会话绑定的全部席位取，不许只取第一个**：一个会话可以同时替两个席位办事，
 * 只查第一个会让第二个席位的任务**永久不可见**（停在 delegated，没人交卷，且没有任何信号）。
 * 席位的展示可以折叠（「另有 N 个未展开」），**任务不能折叠**。
 *
 * 多席位时每行带 `project/seat` 前缀，单席位时不带（不给常态多花 token）。
 * `result` 正文不给——按 id 单独取。
 *
 * 将来要加的索引：`b_intents(seat_id, state, created_at)`（现在是几行，等上千行再谈）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} seatIds 本会话绑定的全部活跃席位（≥1 个才有意义）
 * @returns {string}
 */
function renderMyTasks(db, seatIds) {
  const ids = (seatIds ?? []).filter((s) => typeof s === 'string' && s);
  if (!ids.length) return '';
  const marks = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT i.id, i.title, i.state, i.seat_id, s.project_id
    FROM b_intents i LEFT JOIN b_seats s ON s.seat_id = i.seat_id
    WHERE i.seat_id IN (${marks}) AND i.state NOT IN ('done','cancelled','abandoned')
    ORDER BY i.created_at DESC, i.id DESC
  `).all(...ids);
  if (!rows.length) return '';
  const multi = ids.length > 1;
  // **"未结"用补集写**（`NOT IN ('done','cancelled','abandoned')`）：枚举写法在加 `submitted` 那一刻就漏过一次；
  // 加第 6 态时补集不会静默漏掉。**状态照原样打**（open / delegated / submitted），
  // 不另造"待派/待验收"这套中文词——模型读得懂原值，两套词表只会漂移。
  const lines = ['## 我的任务', ...rows.slice(0, MY_TASKS_LIMIT).map((r) => {
    const label = multi ? `${r.project_id ?? '?'}/${r.seat_id ?? '?'} · ` : '';
    return `[${r.id}] ${label}${r.title} · ${r.state}`;
  })];
  if (rows.length > MY_TASKS_LIMIT) lines.push(`还有 ${rows.length - MY_TASKS_LIMIT} 条`);
  return lines.join('\n');
}

/**
 * 「## 待处理」——只在非空时渲染（空时连标题都不出现）。
 *
 * 两行**各自独立**，处置动作不同，**合并成一个数就是错**：
 * - `⏳ N 条已交卷待验收（…）`：闭环的最后一环——没有它，"有人交了卷"这件事没有任何入口能看见。
 *   **一一对应 `state = 'submitted'`**（这是一句提醒，不是状态枚举；状态词表只有 `b_intents.state` 一处）。
 *   **全组织口径**（不按会话过滤）：验收是 Lead 的事，而 Lead 会话通常不绑席位。
 *   与 `## 我的任务` 里同样出现的 submitted **不冲突**：那是"我手上的"，这是"需要有人处理的"。
 * - `⚠️ N 条经验挂在未登记的岗位上（…）`：`post:` 作用域指向不存在的岗位卡——写了、catalog 数得出、所有人取不回。
 * - `⚠️ N 条记忆挂在未开的席位上（…）`：`seat:` 作用域指向不存在的席位——同样永久不可见，
 *   而且比岗位那种更隐蔽（`viewerScopes` 按席位编号查，查不到就永远看不到）。
 *
 * 两行都**最多列 2 个 id + 总数，不列清单、不排序**（变化视图那条红线）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {string}
 */
function renderPending(db) {
  const lines = [];

  // ① 已交卷待验收（不依赖 b_posts 是否扫过——它跟岗位卡没关系）
  try {
    const rows = db.prepare(
      "SELECT id FROM b_intents WHERE state = 'submitted' ORDER BY created_at, id",
    ).all();
    if (rows.length) {
      const names = rows.slice(0, 2).map((r) => r.id);
      const more = rows.length > 2 ? ` 等 ${rows.length} 条` : '';
      lines.push(`⏳ ${rows.length} 条已交卷待验收（${names.join('、')}${more}）`);
    }
  } catch { /* 读不出来就不报——但别把别的行也吞掉 */ }

  // ② 无主 scope —— **两种各判各的前提，混在一起报就是错**：
  //   · `post:` 要看「b_posts 本身可信」：它只是扫目录出来的投影，还没扫过 / 目录不存在时，
  //     b_posts 空 ≠ 岗位不存在，那时报 orphan 全是假警报。
  //   · `seat:` 不看 b_posts，看 `b_seats` 里到底有没有席位：席位表空 = 还没开过席位，同样不报。
  //   假警报比不报更糟：它会训练人忽略整个「## 待处理」段。
  //   判据本身只有一份：post: 用 db.js 的 postsUsable（写侧与重算共用），这里不再自己算一遍——
  //   目录层自己判、DB 层另判，就是这条假警报曾经两次漏网的原因（DB 侧照记、这里照揭）。
  let postsOk = false;
  try { postsOk = postsUsable(db); } catch { postsOk = false; }
  let seatsKnown = false;
  try { seatsKnown = Number(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n) > 0; } catch { seatsKnown = false; }

  const list = orphans(db).filter((x) => (x.kind === 'post' ? postsOk : seatsKnown));
  const byKind = {
    post: list.filter((x) => x.kind === 'post'),
    seat: list.filter((x) => x.kind === 'seat'),
  };
  // 两行两份文案：处置动作不同（去补岗位卡 / 去开席位或改 scope），合并成一个数就没法照着做。
  // post: 的 id **就是岗位卡名**（卡文件 id / 文件名），真要补的是卡而不是同名座席位——
  // 真库现场 art-p1 既是 b_seats 里的席位、又是无主 post: 的 id，只报 id 会被照着建错东西。
  for (const [kind, text] of [
    ['post', '条经验挂在未登记的岗位上'],
    ['seat', '条记忆挂在未开的席位上'],
  ]) {
    const rows = byKind[kind];
    if (!rows.length) continue;
    const total = rows.reduce((a, x) => a + x.n, 0);
    const names = rows.slice(0, 2).map((x) => (kind === 'post' ? `岗位卡 ${x.id}` : x.id));
    const more = rows.length > 2 ? ` 等 ${rows.length} 个` : '';
    lines.push(`⚠️ ${total} ${text}（${names.join('、')}${more}）`);
  }

  // ③ 重复与争议：目录只跑轻量重复检测，不在这里做全量成熟度扫描。
  try {
    const duplicates = duplicateMemoryGroups(db);
    if (duplicates.length) {
      const names = duplicates.slice(0, 2).map((x) => x.title);
      const more = duplicates.length > 2 ? ` 等 ${duplicates.length} 组` : '';
      lines.push(`⚠️ ${duplicates.length} 组重复记忆（${names.join('、')}${more}；status 的 health.duplicates 可定位）`);
    }
    const disputed = Number(db.prepare("SELECT COUNT(*) AS n FROM b_items WHERE state = 'disputed'").get()?.n ?? 0);
    if (disputed) lines.push(`⚠️ ${disputed} 条争议记忆待裁决（status 的 health.disputed 可定位）`);
  } catch (e) {
    lines.push(`⚠️ 记忆体检暂不可用：${e?.message ?? e}`);
  }

  if (!lines.length) return '';
  return ['## 待处理', ...lines].join('\n');
}

/**
 * 理解前的确定性上下文：当前项目、有效任务与用户 pinned。
 * 不做词面猜测；任务只对根 Lead 或已绑定席位展示。
 */
function currentContextBlock(db, { projectHint, visible, canReadTasks }) {
  const lines = [];
  if (projectHint) {
    const project = db.prepare(
      'SELECT goal, state, owner_seat_id, handoff_summary, next_action FROM b_projects WHERE project_id = ?',
    ).get(projectHint);
    lines.push(`项目：${projectHint}${project ? ` · ${project.state}` : '（未登记 Project）'}`);
    if (project) {
      lines.push(`目标：${project.goal} · owner ${project.owner_seat_id}`);
      lines.push(`交接：${project.handoff_summary ?? '未记录'}`);
      lines.push(`下一步：${project.next_action ?? '未记录'}`);
    }
    if (canReadTasks) {
      const tasks = db.prepare(`
        SELECT id, title, state FROM b_intents
        WHERE project_id = ? AND state NOT IN ('done','cancelled','abandoned')
        ORDER BY last_activity_at DESC, created_at DESC LIMIT 3
      `).all(projectHint);
      const count = Number(db.prepare(`
        SELECT COUNT(*) AS n FROM b_intents
        WHERE project_id = ? AND state NOT IN ('done','cancelled','abandoned')
      `).get(projectHint)?.n ?? 0);
      lines.push(`未结任务：${count} 条${tasks.map((t) => ` · [${t.id}] ${t.title} · ${t.state}`).join('')}`);
    }
  }
  if (visible) {
    const pinned = db.prepare(`
      SELECT id, title, scope_kind, scope_id FROM b_items
      WHERE pinned = 1 AND state IN ('active','disputed') ORDER BY updated_at DESC
    `).all().filter((row) => visible.has(scopeKey(row.scope_kind, row.scope_id)));
    for (const item of pinned.slice(0, 3)) lines.push(`钉住：[${item.id}] ${item.title}`);
  }
  return lines.length ? `## 当前上下文\n${lines.join('\n')}` : '';
}

/**
 * 目录层整段：记忆存量 + 席位（按会话过滤）+ 任务 + 待处理。一轮不变，吃满前缀缓存。
 *
 * **装配期可以知道"我是谁"**：真机实测 `systemPrompt.section({text})` 的 thunk 收一个
 * `context`，`context.agent.session.id` 就是当前会话（`sectionArgs.argc = 1`、
 * `firstKeys = [agent, scope, signal, modelSelection, toolSet]`）。所以这一层能说"我的"。
 *
 * 但**只在真的绑上了席位时**才叫「我的」：
 * - 绑定了 → `## 我的席位`（一行）+「另有 N 个未展开」+ `## 我的任务`
 * - 没绑定 → `## 我的席位`（一句"未绑定"）+ `## 组织席位（全部活跃席位）`
 * 两种分支下"我的"都名副其实，不会出现"把别人的算成我的"。
 *
 * 同步、零 await、零文件 IO：按绑定席位做有限次索引/主键点查，不扫描记忆正文。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{knownPosts?:Set<string>, hasSkills?:boolean, sessionId?:string|null, isRoot?:boolean,
 *   projectHint?:string|null, isSessionLive?:(sessionId:string)=>boolean|undefined}} [opts]
 * @returns {string}
 */
export function sessionBlock(db, opts = {}) {
  const rows = catalog(db);
  const sessionId = typeof opts.sessionId === 'string' && opts.sessionId ? opts.sessionId : null;
  // 本会话绑定的**全部**活跃席位（不是只取一个）：席位展示可折叠，任务不能折叠。
  // 取不到会话 id / 没绑 / 绑了但席位已归档 → 都走"未绑定"分支，**不许抛**
  // （这是每轮装配都要跑的一段，抛一次就把用户整轮主干弄崩）。
  let mySeatIds = [];
  let myProjects = [];
  if (sessionId) {
    try {
      const bound = db.prepare(
        "SELECT seat_id, project_id FROM b_seats WHERE session_id = ? AND state = 'active' ORDER BY project_id, seat_id",
      ).all(sessionId);
      mySeatIds = bound.map((r) => r.seat_id);
      myProjects = [...new Set(bound.map((r) => r.project_id))];
    } catch { mySeatIds = []; myProjects = []; }
  }

  // 绑定席位时按席位与所属项目收窄。未绑定的根会话 Lead 用组织级全视角；
  // 未绑定的子会话仍退回全量目录并明写默认不可取，不继承 Lead 权限。
  // 可见集统一复用 viewerScopes，项目、规范/旧席位 scope 与岗位不再各拼一份。
  const visible = mySeatIds.length
    ? new Set(mySeatIds.flatMap((member) => viewerScopes(db, { member, projects: myProjects }))
      .map((s) => scopeKey(s.kind, s.id)))
    : opts.isRoot === true
      ? new Set(viewerScopes(db, { member: 'lead', lead: true }).map((s) => scopeKey(s.kind, s.id)))
      : null;
  const shown = visible ? rows.filter((r) => visible.has(r.scope)) : rows;
  const memory = shown.length
    ? (mySeatIds.length
      ? `## 记忆存量（我能取回的）\n${shown.map((r) => `${r.scope}(${r.n})`).join(' · ')}`
      : opts.isRoot === true
        ? `## 记忆存量（Lead 全组织视角）\n${shown.map((r) => `${r.scope}(${r.n})`).join(' · ')}`
        : `## 记忆存量（全部 scope）\n${shown.map((r) => `${r.scope}(${r.n})`).join(' · ')}\n（本会话未绑席位：这些默认不可见，要取先 \`org bind\`）`)
    : '';

  const current = currentContextBlock(db, {
    projectHint: opts.projectHint ?? myProjects[0] ?? null,
    visible,
    canReadTasks: opts.isRoot === true || mySeatIds.length > 0,
  });
  const seatsAll = seatStatus(db, opts);

  const mine = mySeatIds.length ? seatsAll.find((s) => s.seatId === mySeatIds[0]) : undefined;
  let seatText;
  let taskText = '';
  if (mine) {
    seatText = renderMySeat(mine, seatsAll.length);
    try { taskText = renderMyTasks(db, mySeatIds); } catch { taskText = ''; }
  } else {
    seatText = [
      '## 我的席位',
      '本会话未绑定席位（执行 org bind 认领）',
      renderSeats(seatsAll),
    ].filter(Boolean).join('\n\n');
  }

  const pending = renderPending(db);
  const prefs = renderPreferences(db, opts);
  const docPending = renderDocCandidates(db);
  return [current, prefs, memory, seatText, taskText, pending, docPending].filter(Boolean).join('\n\n');
}

/**
 * 待归档文档：只报数量，不列内容。
 *
 * 报内容会把目录层变成一屏清单；数量足够让模型想起来"该归档了"。
 */
function renderDocCandidates(db) {
  try {
    const n = Number(db.prepare(
      "SELECT COUNT(*) AS n FROM b_doc_candidates WHERE status = 'open'",
    ).get().n);
    if (!n) return '';
    return `## 待归档文档\n${n} 篇候选（\`document\` op=candidates 查看，op=write 归档）`;
  } catch {
    return '';
  }
}

/**
 * 偏好段：**直接列出来，不等召回**。
 *
 * 为什么偏好要单独成段：召回是"想到了才查"，而偏好是"每轮都该生效"的——
 * 用户说"先给结论再给理由"之后，不该靠模型想起去 recall 一次才照做。
 * 这一段的预算很小（≤8 条标题），但它把"像协作者"和"像档案柜"分开了。
 *
 * 只取 org 级 + 当前项目的偏好：别的项目的偏好不该在本项目里执行。
 */
function renderPreferences(db, opts = {}) {
  try {
    const rows = db.prepare(`
      SELECT title FROM b_items
      WHERE state = 'active' AND kind = 'preference'
        AND (scope_kind = 'org' OR (scope_kind = 'project' AND scope_id = ?))
      ORDER BY pinned DESC, updated_at DESC LIMIT 8
    `).all(opts.projectHint ?? '');
    if (!rows.length) return '';
    return ['## 你的偏好', ...rows.map((r) => `- ${r.title}`)].join('\n');
  } catch {
    return '';
  }
}
