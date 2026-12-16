/**
 * 任务载体（`b_intents`）—— 开任务 / 派活 / 交卷 / 列任务。
 *
 * **唯一的派发入口是 `intent delegate`（工具调用触发），没有任何"每轮自动派活"**：
 * 自动派活会让"谁派出去了"变成读代码才知道的事，而派活本身是要被记账的动作。
 *
 * 三条硬口径：
 * 1. **交卷的主路是"会话 id 相等"，而会话 id 不接受调用方声明**：
 *    `callerSessionId` 只能由工具层从 `execute` 第二参（`args2.agent.session.id`，真机证实）
 *    读出来再传进来。**不许写 `ctx.session` / `ctx.sessionId` / `ctx.agent`**——真机上
 *    一律抛 `cannot get property … without inject`。
 * 2. **`submit_token` 的寿命 = 状态**：接受 ⟺ `state === 'delegated'` 且 token 匹配。
 *    离开 `delegated`（submitted / rejected / done / cancelled / 回 open）即自动失效，
 *    **不加"置 NULL"的清理动作**——状态已经表达过这件事，再写一次就是第二个写入点。
 *    rejected 重开为 open 后，重派天然换新 token。
 * 3. **先写库再叫醒**：叫醒成功而库没写，子代理交卷时会找不到任务；
 *    反过来（库写了、叫醒失败）可以靠状态回滚补救，所以顺序只有一个方向。
 *
 * @module mind/intents
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { loadPostBody } from './posts.js';
import { projectProblem, seatProblem, seatStatus } from './org.js';
import { effectiveSeatSkills } from './skill-mounts.js';
import { projectDiscussionReceipt } from './discussion-store.js';

/**
 * 任务六态。`abandoned` 只存在于迁移前历史数据，不是新出口。
 * open → delegated → submitted → done；submitted → rejected → open 构成返工环；
 * open / delegated / rejected 可 cancelled，done / cancelled 是唯一两个终态。
 */
export const INTENT_STATES = ['open', 'delegated', 'submitted', 'rejected', 'done', 'cancelled'];
export const INTENT_TERMINAL_STATES = ['done', 'cancelled'];

/** 事务失败时保留原始异常；回滚失败不能遮住真正导致失败的那一步。 */
function transact(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原异常 */ }
    throw e;
  }
}

/** 条件写未命中：调用方转成可见失败，同时事务负责撤销本阶段已写的 attempt。 */
class IntentWriteConflict extends Error {}

const numberOrNull = (value) => value == null ? null : Number(value);
const parseArtifacts = (raw) => {
  try {
    const value = JSON.parse(raw ?? '[]');
    return Array.isArray(value) ? value : [];
  } catch { return []; }
};

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * 生产工具必须把宿主推导出的调用方身份传进领域服务。直接数据夹具没有 caller 字段时，
 * 仍可按内部持久层原语使用；一旦出现 caller 字段，就只有明确的根 Lead 能写。
 * 这样既不信任工具参数里的自报身份，也不让旧的内部建库/迁移夹具冒充一条生产授权路径。
 */
function requireIntentLead(input, action) {
  const hasCallerContext = ['callerIsLead', 'callerSessionId', 'callerSession']
    .some((key) => hasOwn(input, key));
  if (hasCallerContext && input.callerIsLead !== true) {
    throw new Error(`授权失败：intent ${action} 只允许有宿主会话身份的根 Lead；子代理与缺少会话身份的调用均被拒绝`);
  }
}

/**
 * 下一个任务 id：`t-<n>`，n = 现有 `t-*` 里最大数字 + 1。
 *
 * 不用 `COUNT(*)+1`：删过 / 归档过之后会撞上已有 id（主键冲突），而"撞了就重试"
 * 是在用一个循环掩盖一个错误的取号口径。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {string}
 */
function nextIntentId(db) {
  const rows = db.prepare("SELECT id FROM b_intents WHERE id LIKE 't-%'").all();
  let max = 0;
  for (const r of rows) {
    const n = Number(String(r.id).slice(2));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `t-${max + 1}`;
}

/**
 * 开一个任务。**`title` 与 `criteria` 都必填**。
 *
 * `criteria` 必填的理由同 `ifWrong`：写不出"怎样算完成"的人，开了也没有人能判定它完了——
 * 那种任务最后一定靠"我觉得差不多了"收尾。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{title?:string, criteria?:string, projectId?:string, now?:number,
 *   callerIsLead?:boolean, callerSessionId?:string|null}} [input]
 * @returns {{ok:true, id:string, state:'open', project:string|null}}
 * @throws title / criteria 缺失或为空、项目不存在或不是 active 时抛
 */
export function openIntent(db, input = {}) {
  requireIntentLead(input, 'open');
  const title = String(input.title ?? '').trim();
  const criteria = String(input.criteria ?? '').trim();
  if (!title) throw new Error('intent open 需要 title');
  if (!criteria) throw new Error('intent open 需要 criteria（怎样算完成）——写不出就不许开');
  const projectId = String(input.projectId ?? '').trim() || null;
  if (projectId) {
    const project = db.prepare('SELECT state FROM b_projects WHERE project_id = ?').get(projectId);
    if (!project) throw new Error(`项目 ${projectId} 不存在`);
    if (project.state !== 'active') {
      throw new Error(`项目 ${projectId} 当前状态是 ${project.state}，只有 active 项目能挂新任务`);
    }
    const problem = projectProblem(db, projectId, input.readiness);
    if (problem) throw new Error(problem);
  }
  const now = input.now ?? Date.now();
  const id = nextIntentId(db);
  db.prepare(`
    INSERT INTO b_intents(id, title, criteria, state, project_id, created_at, last_activity_at)
    VALUES(?,?,?,'open',?,?,?)
  `).run(id, title, criteria, projectId, now, now);
  return { ok: true, id, state: 'open', project: projectId };
}

/**
 * 产物引用：**一条交付物一行**，不给整段自由文本。
 *
 * 为什么要有它（脑图「工作流 · 交付」那一支要的是"**看得见的交付**"）：
 * `result` 是子代理的原话，可能很长、可能只是"做完了"；验收的人要靠它判断之前，
 * 得先知道"到底产出了什么、在哪"。`ref` 是**能直接打开的定位**（路径 / 命令 / URL），
 * 和 `result` 分开存——同 `memory.source_ref` 与 `evidence` 的分工：
 * 一句原文负责"真的发生了"，一个定位负责"去看"。
 *
 * 形状 `{ ref, kind, note }`：`kind` 给分类（file / commit / url / other），便于以后按类汇总；
 * `note` 一句话说明这份产物怎么对应判据。
 *
 * 三态返回值必须把「没给」与「给了但非法」分开：只有 undefined 表示不更新；
 * null 表示调用方明确提供了非法值（含 null、空数组、非数组、缺 ref 或非法成员）。
 *
 * @param {unknown} list
 * @returns {string|null|undefined} 规范化后的 JSON；非法返回 null；未提供返回 undefined
 */
function normalizeArtifacts(list) {
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') return null;
    const ref = typeof a.ref === 'string' ? a.ref.trim() : '';
    if (!ref) return null;                       // 没有定位就不是产物引用
    out.push({
      ref,
      kind: typeof a.kind === 'string' && a.kind.trim() ? a.kind.trim() : 'other',
      ...(typeof a.note === 'string' && a.note.trim() ? { note: a.note.trim() } : {}),
    });
  }
  return JSON.stringify(out);
}

/**
 * 交卷。授权主路、项目负责人、责任席位与凭据备路，**返回必须带 `auth`**（路径必须可见）。
 * 四条路径都会写入 submit_auth；owner 只能汇总交卷，不能因此获得 Lead 验收权。
 *
 * | | 授权 | 来源 | 失效表现 |
 * |---|---|---|---|
 * | 主 | `callerSessionId === child_session_id` | `execute` 第二参 `args2.agent.session.id` | 不等 → 继续判其他合法路径 |
 * | 负责人 | intent 项目的 owner_seat 当前绑定调用方会话 | `b_projects.owner_seat_id` + 活跃 `b_seats.session_id` | 未绑定/不是 owner → 不命中 |
 * | 席位 | 调用方会话当前绑定本任务的活跃责任席位 | `org bind` 写入的 `b_seats.session_id` | 未绑定/绑错席位 → 不命中 |
 * | 备 | `submit_token` 匹配 **且** `state === 'delegated'` | 注入文本里那串一次性凭据 | 缺/不匹配 → 拒，理由点名 |
 *
 * `submit_auth` 必须落库：只放返回值就"事后分不清"，正是 `checked_at` 只写不读那条路。
 *
 * ⚠ 判读 `submit_auth` 时必须区分四条路径：`session` 是旧主路；`owner` 是项目负责人汇总；
 * `seat` 是责任席位跨 root 交卷；`token` 是兼容备路。宿主 canonical value 只有 `{kind,name}`，不能指望回执直接给子会话 id。
 * 若历史数据全是 token 且 child_session_id 为 NULL，只能说明旧环境事实，不能据此删除其他合法路径。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id?:string, result?:string, token?:string, artifacts?:object[], callerSessionId?:string|null,
 *   now?:number, callerSessionHeader?:object|null, probeHeader?:(header:object|null)=>void}} [input]
 * @returns {{ok:boolean, id:string, state?:string, auth?:'session'|'owner'|'seat'|'token', reason?:string}}
 */
export function submitIntent(db, input = {}) {
  // **只记一次探针**（不参与任何判断）：交卷方会话的 `header` 长什么样。
  // 只用于诊断宿主 header 形状；交卷授权只认下方四种显式路径，不让探针字段参与判定。
  try { input.probeHeader?.(input.callerSessionHeader ?? null); } catch { /* 探针不许影响主路径 */ }
  const key = String(input.id ?? '').trim();
  if (!key) throw new Error('intent submit 需要 id');
  const result = String(input.result ?? '').trim();
  // 空 result 不是"交了个空卷"，是"没有交"——静默收卷比拒收更糟，所以这里拒
  if (!result) throw new Error(`任务 ${key} 的 result 是空的——交卷必须写产物引用或结论（卡住了也要写明卡在哪）`);
  const now = input.now ?? Date.now();

  const row = db.prepare('SELECT * FROM b_intents WHERE id = ?').get(key);
  if (!row) return { ok: false, id: key, reason: `无此任务：${key}` };
  if (row.state !== 'delegated') {
    // 拒也要回当前状态：调用方要知道"现在是什么"，而不是只知道"不行"
    return { ok: false, id: key, state: row.state, reason: `任务 ${key} 当前状态是 ${row.state}，只有 delegated 能交卷` };
  }

  let auth = null;
  if (input.callerSessionId && row.child_session_id
      && String(input.callerSessionId) === String(row.child_session_id)) {
    auth = 'session';
  }
  if (!auth && input.callerSessionId && row.project_id) {
    // 项目负责人可以汇总跨专业工作包；身份由项目 owner_seat 的活跃会话绑定推导。
    const owner = db.prepare(`
      SELECT 1 AS ok FROM b_projects p
      JOIN b_seats s ON s.seat_id = p.owner_seat_id
      WHERE p.project_id = ? AND s.session_id = ? AND s.state = 'active'
    `).get(row.project_id, input.callerSessionId);
    if (owner) auth = 'owner';
  }
  if (!auth && input.callerSessionId && row.seat_id) {
    // 责任席位路径支持跨 root：身份来自当前会话的活跃绑定，不接受调用方自报 seat_id。
    const bound = db.prepare(
      "SELECT 1 AS ok FROM b_seats WHERE seat_id = ? AND session_id = ? AND state = 'active'",
    ).get(row.seat_id, input.callerSessionId);
    if (bound) auth = 'seat';
  }
  if (!auth && input.token && row.submit_token
      && String(input.token) === String(row.submit_token)) {
    auth = 'token';
  }
  if (!auth) {
    return {
      ok: false, id: key, state: row.state,
      reason: `授权失败：任务 ${key} 只接受派发生成会话、项目负责人、当前绑定的责任席位，或匹配的 submit_token 交卷`,
    };
  }

  // 只有 undefined 表示「这次不更新 artifacts」。任何已提供的非法值都要拒收，
  // 不能按「没登记」继续交卷，否则调用方会以为登记成功，旧产物却原样留着。
  const art = normalizeArtifacts(input.artifacts);
  if (art === null) {
    return {
      ok: false, id: key, state: row.state,
      reason: `任务 ${key} 的 artifacts 非法：必须是非空数组，每项都是带非空 ref 的对象`,
    };
  }

  try {
    return transact(db, () => {
      const max = Number(db.prepare(
        'SELECT COALESCE(MAX(attempt), 0) AS n FROM b_attempts WHERE intent_id = ?',
      ).get(key).n);
      const attempt = max + 1;
      // 返工后的每次提交都是独立尝试：未给 artifacts 就是本轮未登记，不能继承上一轮。
      // 仅对没有任何 attempt 历史的旧库保留 P0 行为，避免第一次迁移后交卷丢掉旧登记。
      const attemptArtifacts = art !== undefined
        ? art
        : (max > 0 ? '[]' : String(row.artifacts ?? '[]'));

      db.prepare(`
        INSERT INTO b_attempts(intent_id, attempt, result, artifacts, submit_auth, submitted_at)
        VALUES(?,?,?,?,?,?)
      `).run(key, attempt, result, attemptArtifacts, auth, now);

      // 判据和写入同一句 WHERE；任何一步失败都由事务同时撤销 attempt 与当前任务更新。
      const r = db.prepare(`
        UPDATE b_intents
        SET state = 'submitted', result = ?, artifacts = ?, submit_auth = ?, last_activity_at = ?
        WHERE id = ? AND state = 'delegated'
      `).run(result, attemptArtifacts, auth, now, key);
      if (!r.changes) throw new IntentWriteConflict(
        `任务 ${key} 的状态在判定与写入之间被改了（并发交卷？），本次未写入`,
      );
      // 讨论回复不是成员手工再发一条消息：交卷状态、attempt 与时间线游标同事务成立。
      // 普通任务没有 dispatch 链接时这是 O(主键/索引) 的 no-op，不改变任何既有语义。
      projectDiscussionReceipt(db, { intentId: key, attempt, now });
      return { ok: true, id: key, state: 'submitted', auth, attempt };
    });
  } catch (e) {
    if (e instanceof IntentWriteConflict) return { ok: false, id: key, reason: e.message };
    throw e;
  }
}

/**
 * 任务可读域的唯一构造点。根 Lead 读全组织；其他会话只能凭当前活跃绑定得到
 * 责任席位与所拥有的项目。没有会话身份时不猜 Lead，也不把组织目录当授权。
 */
function intentReadScope(db, input = {}) {
  if (input.callerIsLead === true) {
    return { lead: true, seatIds: new Set(), ownerProjectIds: new Set() };
  }
  const sessionId = typeof input.callerSessionId === 'string' && input.callerSessionId.trim()
    ? input.callerSessionId.trim()
    : null;
  if (!sessionId) return { lead: false, seatIds: new Set(), ownerProjectIds: new Set() };
  const seatIds = new Set(db.prepare(
    "SELECT seat_id FROM b_seats WHERE session_id = ? AND state = 'active'",
  ).all(sessionId).map((row) => row.seat_id));
  const ownerProjectIds = new Set(db.prepare(`
    SELECT p.project_id FROM b_projects p
    JOIN b_seats s ON s.seat_id = p.owner_seat_id AND s.project_id = p.project_id
    WHERE s.session_id = ? AND s.state = 'active'
  `).all(sessionId).map((row) => row.project_id));
  return { lead: false, seatIds, ownerProjectIds };
}

function intentReadRole(row, scope) {
  if (scope.lead) return 'lead';
  if (row.seat_id && scope.seatIds.has(row.seat_id)) return 'seat';
  if (row.project_id && scope.ownerProjectIds.has(row.project_id)) return 'owner';
  return null;
}

function readableIntentRow(db, key, input = {}) {
  const row = db.prepare('SELECT * FROM b_intents WHERE id = ?').get(key);
  if (!row) return { ok: false, id: key, reason: `无此任务：${key}` };
  const auth = intentReadRole(row, intentReadScope(db, input));
  if (!auth) {
    return {
      ok: false,
      id: key,
      reason: `授权失败：任务 ${key} 只允许根 Lead、当前绑定责任席位或当前绑定项目 owner 读取`,
    };
  }
  return { ok: true, row, auth };
}

/** team_links 与 show 共用同一读闸，避免 Team 引用成为绕过任务可见性的旁路。 */
export function authorizeIntentRead(db, id, input = {}) {
  const key = String(id ?? '').trim();
  if (!key) throw new Error('intent show/team_links 需要 id');
  const access = readableIntentRow(db, key, input);
  return access.ok ? { ok: true, id: key, auth: access.auth } : access;
}

/**
 * 列任务摘要。**不含 `result` 正文**——列表是给人挑任务看的，交卷正文按 id 单独取。
 * 非 Lead 只返回同一读域里的任务；未绑定子会话与缺会话身份调用得到空列表。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{state?:string, callerIsLead?:boolean, callerSessionId?:string|null}} [input]
 * @returns {{id:string, title:string, seat:string|null, state:string, project:string|null,
 *   delegatedAt:number|null, lastActivityAt:number|null, blocked:boolean,
 *   blockedReason:string|null, blockedAt:number|null}[]}
 */
export function listIntents(db, input = {}) {
  const state = input.state;
  if (state !== undefined && !INTENT_STATES.includes(state)) {
    throw new Error(`未知任务状态：${state}（只有 ${INTENT_STATES.join(' / ')}）`);
  }
  const cols = `
    SELECT id, title, seat_id, state, project_id, delegated_at, last_activity_at,
           blocked_reason, blocked_at
    FROM b_intents
  `;
  const scope = intentReadScope(db, input);
  const rows = (state
    ? db.prepare(`${cols} WHERE state = ? ORDER BY created_at, id`).all(state)
    : db.prepare(`${cols} ORDER BY created_at, id`).all())
    .filter((row) => intentReadRole(row, scope));
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    seat: r.seat_id ?? null,
    state: r.state,
    project: r.project_id ?? null,
    delegatedAt: numberOrNull(r.delegated_at),
    lastActivityAt: numberOrNull(r.last_activity_at),
    blocked: r.blocked_reason != null,
    blockedReason: r.blocked_reason ?? null,
    blockedAt: numberOrNull(r.blocked_at),
  }));
}

/**
 * 取一条任务的全部内容（含交卷正文与交付物清单）。**列表不给正文，按 id 单独取**——
 * 验收的人要先看到"到底产出了什么、在哪"，这是唯一入口。
 *
 * `artifacts` 与 `result` 分开返回：前者是**能直接打开**的定位清单，后者是子代理原话。
 * 空清单**不等于没有产物**，它等于"没登记"——调用方要照这个口径渲染。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {{callerIsLead?:boolean, callerSessionId?:string|null}} [input]
 * @returns {{ok:boolean, id:string, title?:string, criteria?:string, state?:string, seat?:string|null,
 *   project?:string|null, result?:string|null, artifacts?:object[], artifactsRegistered?:boolean,
 *   submitAuth?:string|null, createdAt?:number, delegatedAt?:number|null, lastActivityAt?:number|null,
 *   closedAt?:number|null, blocked?:boolean, blockedReason?:string|null, blockedAt?:number|null,
 *   attempts?:object[], reason?:string}}
 */
export function getIntent(db, id, input = {}) {
  const key = String(id ?? '').trim();
  if (!key) throw new Error('intent show 需要 id');
  const access = readableIntentRow(db, key, input);
  if (!access.ok) return access;
  const row = access.row;
  const artifacts = parseArtifacts(row.artifacts);
  const attempts = db.prepare(`
    SELECT attempt, result, artifacts, submit_auth, verdict, note, submitted_at, decided_at,
           decided_by_role, decided_by_seat_id, decided_by_session_id
    FROM b_attempts WHERE intent_id = ? ORDER BY attempt ASC
  `).all(key).map((a) => ({
    attempt: Number(a.attempt),
    result: a.result,
    artifacts: parseArtifacts(a.artifacts),
    submitAuth: a.submit_auth ?? null,
    verdict: a.verdict ?? null,
    note: a.note ?? null,
    submittedAt: numberOrNull(a.submitted_at),
    decidedAt: numberOrNull(a.decided_at),
    decidedByRole: a.decided_by_role ?? null,
    decidedBySeatId: a.decided_by_seat_id ?? null,
    decidedBySessionTail: a.decided_by_session_id == null ? null : String(a.decided_by_session_id).slice(-8),
  }));
  return {
    ok: true,
    id: row.id,
    title: row.title,
    criteria: row.criteria,
    state: row.state,
    seat: row.seat_id ?? null,
    project: row.project_id ?? null,
    result: row.result ?? null,
    artifacts,
    artifactsRegistered: artifacts.length > 0,
    submitAuth: row.submit_auth ?? null,
    createdAt: Number(row.created_at),
    delegatedAt: numberOrNull(row.delegated_at),
    lastActivityAt: numberOrNull(row.last_activity_at),
    closedAt: numberOrNull(row.closed_at),
    blocked: row.blocked_reason != null,
    blockedReason: row.blocked_reason ?? null,
    blockedAt: numberOrNull(row.blocked_at),
    attempts,
  };
}

/** 一次性交卷凭据。**不是密码学安全**：只防"另一个会话顺手替别人交卷"，不防恶意。 */
function newSubmitToken() {
  return randomBytes(9).toString('base64url');
}

/** 席位职责只认字符串数组；坏 JSON / 错类型都表示没有可注入的职责，不影响派活。 */
function seatDuties(raw) {
  try {
    const value = JSON.parse(raw ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
  } catch { return []; }
}

const REWORK_NOTE_MAX = 500;
const REWORK_REFS_MAX = 5;
const REWORK_REF_MAX = 160;
const clipPrompt = (value, limit) => {
  const text = String(value ?? '').trim();
  return text.length > limit ? `${text.slice(0, limit)}…（已截断）` : text;
};

/** 最近一次带有效意见的拒收自动生成返工上下文，不需要 Lead 再手抄 note 或产物正文。 */
function latestReworkContext(db, intentId) {
  const row = db.prepare(`
    SELECT attempt, note, artifacts FROM b_attempts
    WHERE intent_id = ? AND verdict = 'rejected'
    ORDER BY attempt DESC LIMIT 1
  `).get(intentId);
  // 历史 rejected 可能没留下意见：这时不拿更旧的拒收冒充本次上下文。
  if (!row || !String(row.note ?? '').trim()) return null;
  const refs = [...new Set(parseArtifacts(row.artifacts)
    .map((a) => typeof a?.ref === 'string' ? a.ref.trim() : '')
    .filter(Boolean))];
  return {
    attempt: Number(row.attempt),
    note: clipPrompt(row.note, REWORK_NOTE_MAX),
    artifactRefs: refs.slice(0, REWORK_REFS_MAX).map((ref) => clipPrompt(ref, REWORK_REF_MAX)),
    artifactsTotal: refs.length,
  };
}

/**
 * 派活时注入的首条消息。**形状是实测的**（`messageSample.data.message`）：
 * `{ role, content: [{ type: 'text', text }] }`，不是字符串。
 *
 * 内容照 `docs/delegate-shape.md` §五：席位 / 任务 id / 判据 / 交卷契约 / 收尾行 / 别静默结束。
 * 反引号包住的每个字段名都必须是 `intent` 工具的参数（测试会钉住：把 `token` 换成
 * `secret` 必须红）——模型照着这段文字调工具，名字写错就被拒，而那时没人会回来查模板。
 *
 * @param {{seatId:string, postId:string|null, id:string, title:string, criteria:string, token:string,
 *   identity?:string|null, rules?:string|null, duties?:string[], isProjectOwner?:boolean,
 *   rework?:{attempt:number, note:string, artifactRefs:string[], artifactsTotal:number}|null}} v
 * @returns {{role:'user', content:{type:'text', text:string}[]}}
 */
export function firstContactMessage(v) {
  const duties = Array.isArray(v.duties)
    ? v.duties.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
    : [];
  const skills = Array.isArray(v.skills)
    ? v.skills.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
    : [];
  const reworkRefs = v.rework?.artifactRefs ?? [];
  const text = [
    `你是席位 ${v.seatId}（岗位 ${v.postId ?? '未知'}）。`,
    // 岗位卡的**身份部分**：被派的那一方读不到卡（卡在 Lead 那边扫进了库），
    // 不给它就会按"通用助手"的方式干活，而岗位的价值恰恰在"不做什么"。
    ...(v.identity ? ['', '你的身份核心：', v.identity] : []),
    ...(v.rules ? ['', '你的作业规则：', v.rules] : []),
    ...(skills.length ? [
      '',
      `你的岗位卡引用技能：${skills.map((s) => `「${s}」`).join('、')}。`,
      '开工前先用宿主的技能加载工具按需读取与当前任务相关的技能；读不到就向我报告，不要假装已加载。',
    ] : []),
    ...(duties.length ? ['', `你在本项目中的职责：${duties.join('；')}`] : []),
    ...(v.isProjectOwner === true ? [
      '',
      '你是本项目负责人：可验收或拒收本项目其他成员的提交；不可自审、不可跨项目验收、不可取消任务，也不可关闭 Project。',
    ] : []),
    ...(v.rework ? [
      '',
      '这是返工：先解决最近一次拒收意见，再开始本轮修改。',
      `最近拒收：attempt ${v.rework.attempt}；意见：${v.rework.note}`,
      ...(reworkRefs.length ? [
        '上次产物引用（仅 ref，正文请按需读取）：',
        ...reworkRefs.map((ref) => `- ${ref}`),
        ...(v.rework.artifactsTotal > reworkRefs.length ? [
          `- …（仅列前 ${reworkRefs.length} 条，共 ${v.rework.artifactsTotal} 条，其余已省略）`,
        ] : []),
      ] : []),
    ] : []),
    '',
    `你被派了一件事：任务 id ${v.id}；要做：${v.title}；判据：${v.criteria}`,
    `交卷凭据：${v.token}（下面调用若被拒，把它原样带上）`,
    '开工前必须先绑定席位，否则没有该席位的记忆视角，也不能使用 seat 授权交卷：',
    `调 org bind，参数：\`seat_id\` = ${v.seatId}，\`id\` = ${v.id}，\`token\` = ${v.token}。绑定失败先向我报告，不要开始实质修改。`,
    '完成后必须做两件事，缺一不算交付：',
    // 字段名**各自用反引号包住**：测试按「反引号里的名字」逐个查 intent 的 schema
    // （把 `token` 改名成 `secret` 必须红）——所以这里不许写成整段 JSON 再包一个大反引号。
    `1. 调 intent submit，参数：\`id\` = ${v.id}，\`result\` = 产物引用或结论，\`token\` = ${v.token}，` +
      '`artifacts` = [{ ref, kind, note }]（一条交付物一行，ref 要能直接打开）',
    '2. 回复末尾写一行：交付：<逐条说明判据是否满足>',
    '做不完、做不了、或需要澄清，也调 intent submit，在 result 里写明卡在哪。不要静默结束。',
  ].join('\n');
  return { role: 'user', content: [{ type: 'text', text }] };
}

/**
 * 从宿主 `subagent` 工具的 `result.value` 里找**会话 id**：按嵌套候选，取第一个非空字符串。
 *
 * 真机实测（`host-probe.json.delegateResult`）：这个工具**不回传会话 id**，所以这里通常返回
 * `{ id: null, path: null }`。**那不是缺陷，是事实**——所以绝不能为了主路"看起来可用"编一个 id。
 * 候选顺序照派单：`childSessionId / sessionId / session_id / id` → `child.*` → `agent.*` → `session.id`。
 *
 * @param {any} value `result.value`
 * @returns {{id:string|null, path:string|null}} 命中的值与其路径（写进探针，供下次扩候选）
 */
function pickChildSessionId(value) {
  const candidates = [
    ['value.childSessionId', () => value?.childSessionId],
    ['value.sessionId', () => value?.sessionId],
    ['value.session_id', () => value?.session_id],
    ['value.id', () => value?.id],
    ['value.child.session.id', () => value?.child?.session?.id],
    ['value.child.id', () => value?.child?.id],
    ['value.agent.session.id', () => value?.agent?.session?.id],
    ['value.agent.id', () => value?.agent?.id],
    ['value.session.id', () => value?.session?.id],
  ];
  for (const [path, get] of candidates) {
    try {
      const v = get();
      if (typeof v === 'string' && v) return { id: v, path };
    } catch { /* 单个候选抛错不影响其余 */ }
  }
  return { id: null, path: null };
}

/** 派发失败的唯一回滚实现；讨论只读 guard 接线失败也复用，不能留下 delegated 假在途。 */
export function rollbackDelegatedIntent(db, input = {}) {
  const id = String(input.id ?? '').trim();
  const now = input.now ?? Date.now();
  const reason = String(input.reason ?? '派发失败').trim() || '派发失败';
  db.prepare(`
    UPDATE b_intents SET state = 'open', child_session_id = NULL, submit_token = NULL,
      delegated_at = NULL, last_error = ?, last_activity_at = ?, blocked_reason = ?, blocked_at = ?
    WHERE id = ? AND state = 'delegated'
  `).run(reason, now, input.blockedReason ?? null, input.blockedAt ?? null, id);
  return { ok: false, id, state: 'open', woken: false, reason };
}

/**
 * 派活：校验 → 写库（先） → **叫官方 `subagent` 工具**（后）。每一跳都能单独失败、单独报。
 *
 * **不自己 `agents.create`**：真机实测那样造出来的会话体落在 `sessions/_no-cwd/`，
 * 打不开（`session/not-found`）、删不掉。
 * ⚠ 但**理由要写准**：缺 `cwd` 是**可修**的（`ctx.get('workingDirectory').get(args2.agent.session)`，
 * 兜底 `args2.agent.session.header.cwd`）——不是"信息只在宿主工具实现里"。
 * 仍然走宿主工具，是因为它一并包了 descriptor / catalog 投影 / preset / 模型 / 权限 /
 * 完成后自动投递回执；`cwd` 只是它承担的其中一项。**别为了补 cwd 又回去手搓那个 create。**
 *
 * ⚠ **宿主 `subagent` 工具不回传会话 id（真机实测）**。因此旧交卷主路通常不可用；
 * 子代理先绑定席位，之后走 seat；项目负责人可走 owner；token 仍是兼容备路。
 * 派发成功后 `child_session_id` 很可能是 NULL，`last_error` 会写明这件事；**不许编 id**。
 * 走官方工具，descriptor / catalog / preset / 模型 / 权限 / 完成后回执都由宿主包办。
 *
 * 失败归属（三种，不许自己发明第四种）：
 * | 失败 | state | 清理 |
 * |---|---|---|
 * | 无调用环境 / 抛错且无已提交成功回执 / 回执不可靠 | 保持或回 `open` | 已预占则清空 `child_session_id`、`submit_token` 并记录原因 |
 * | 派发成功但宿主未回传会话 id | **停在 `delegated`** + `last_error` | 无（已派发，只是不知道它是谁） |
 * | 子代理跑失败 / 不回 | **停在 `delegated`** | 无（我们知道派出去了，只是不知结果） |
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id?:string, seatId?:string, callerSession?:string|null, callerIsLead?:boolean,
 *   hasSkills?:boolean, now?:number,
 *   tools?:any, exec?:any, makeToken?:()=>string,
 *   onFail?:(stage:'dispatch', message:string)=>void, log?:(m:string)=>void,
 *   probeApi?:(handles:Record<string, any>)=>void,
 *   probeResult?:(payload:Record<string, any>)=>void}} [input]
 * @returns {Promise<{ok:boolean, id:string, state?:string, woken?:boolean, child?:string|null,
 *   stage?:string, reason?:string}>}
 */
export async function delegateIntent(db, input = {}) {
  requireIntentLead(input, 'delegate');
  const key = String(input.id ?? '').trim();
  if (!key) throw new Error('intent delegate 需要 id');
  const seatId = String(input.seatId ?? '').trim();
  if (!seatId) throw new Error('intent delegate 需要 seat_id');
  const now = input.now ?? Date.now();

  // 1 任务存在且 open
  const task = db.prepare(`
    SELECT id, title, criteria, state, project_id, blocked_reason, blocked_at FROM b_intents WHERE id = ?
  `).get(key);
  if (!task) return { ok: false, id: key, reason: `无此任务：${key}` };
  if (task.state !== 'open') {
    return { ok: false, id: key, state: task.state, reason: `任务 ${key} 当前状态是 ${task.state}，只有 open 能派` };
  }

  // 2 席位存在且 active
  const seat = db.prepare('SELECT seat_id, post_id, project_id, roles, state FROM b_seats WHERE seat_id = ?').get(seatId);
  if (!seat) return { ok: false, id: key, state: 'open', woken: false, reason: `席位 ${seatId} 不存在` };
  if (seat.state !== 'active') {
    return { ok: false, id: key, state: 'open', woken: false, reason: `席位 ${seatId} 已归档，不能派` };
  }
  if (task.project_id && seat.project_id && task.project_id !== seat.project_id) {
    return {
      ok: false, id: key, state: 'open', woken: false,
      reason: `任务属于项目 ${task.project_id}，席位 ${seatId} 属于 ${seat.project_id}，不能跨项目派发`,
    };
  }
  // 未显式挂项目的任务采用责任席位项目；已有项目归属时绝不随改派漂移。
  const projectId = task.project_id ?? seat.project_id ?? null;

  // 在预占与官方 subagent 调用之前检查；未指定项目也必须检查继承的项目。
  const ownerProblem = projectProblem(db, projectId, input.readiness);
  if (ownerProblem) return { ok: false, id: key, state: 'open', woken: false, reason: ownerProblem };
  const readiness = seatStatus(db, input.readiness ?? { hasSkills: input.hasSkills }).find(s => s.seatId === seatId);
  // 无正式项目、也没有任何技能声明的独立 M1 任务沿用旧行为。正式项目和技能声明都不能用未知顶替。
  const formal = db.prepare('SELECT 1 FROM b_projects WHERE project_id = ?').get(projectId);
  if (readiness?.state === 'blocked' || readiness?.state === 'pending' || (input.readiness && (formal || readiness?.checks.length) && !readiness?.ready)) {
    return {
      ok: false, id: key, state: 'open', woken: false,
      reason: seatProblem(db, projectId, seatId, input.readiness) ?? `席位 ${seatId} 不可用，请执行 org reindex 后重试`,
    };
  }

  /*
   * 3' 宿主工具面。**先查再写**：比"写进去再改回来"少一次假状态。
   *
   * ⚠ 这一版**不再自己 `agents.create`**：真机实测那样造出来的会话体落在 `sessions/_no-cwd/`，
   *   打不开（`session/not-found`）、删不掉。
   *   理由写准：**缺 `cwd` 是可修的**（`ctx.get('workingDirectory').get(args2.agent.session)`，
   *   兜底 `args2.agent.session.header.cwd`）——不是"信息只在宿主工具实现里"。
   *   仍然走官方 `subagent` 工具，是因为它一并包了 descriptor / catalog 投影 / preset / 模型 /
   *   权限 / 完成后自动投递回执；`cwd` 只是其中一项。
   */
  const tools = input.tools;
  const exec = input.exec ?? {};
  if (!tools || typeof tools.execute !== 'function') {
    return { ok: false, id: key, state: 'open', woken: false, reason: '宿主未提供 tools.execute（无法走官方 subagent 工具）' };
  }
  // DSH 根注册表取代了旧执行器。命令入口没有模型步骤，仍由 setRoot 识别批次。
  // 旧版 selectExecutor 批次和更早的平铺接口只在调用前区分，绝不失败换形重试。
  const registryBatch = typeof tools.setRoot === 'function' || exec.toolStep !== undefined;
  const batchApi = registryBatch || typeof tools.selectExecutor === 'function';
  if (registryBatch && (!exec.agent || !(exec.signal instanceof AbortSignal) || exec.signal.aborted)) {
    return { ok: false, id: key, state: 'open', woken: false,
      reason: '宿主 subagent 需要调用方 agent 和未取消的 AbortSignal' };
  }

  // 4 生成交卷备路凭据（主路仍是 `callerSessionId === child_session_id`）。
  //   **会话 id 不再由我们生成**——那是宿主的账，自己造一个只会再造一次 `_no-cwd`。
  const token = (input.makeToken ?? newSubmitToken)();

  // 5 **先写库再派发**：派发成功而库没写，子代理交卷时会找不到任务。
  const claim = db.prepare(`
    UPDATE b_intents SET state = 'delegated', seat_id = ?, project_id = ?, child_session_id = NULL,
      submit_token = ?, submit_auth = NULL, last_error = NULL, delegated_at = ?, last_activity_at = ?,
      blocked_reason = NULL, blocked_at = NULL
    WHERE id = ? AND state = 'open'
  `).run(seatId, projectId, token, now, now, key);
  if (!claim.changes) {
    return { ok: false, id: key, woken: false, reason: `任务 ${key} 已不在 open 状态，未重复派发` };
  }

  /**
   * 失败收口：回 `open` + `last_error`。这一跳**没有真派出去**，所以把痕迹清掉
   * （`child_session_id` / `submit_token` 都归 NULL，让重派从干净状态开始）。
   */
  const fail = (stage, message) => {
    try { input.onFail?.(stage, message); } catch { /* 探针不许影响主路径 */ }
    try { input.probeApi?.({}); } catch { /* 探针不许影响主路径 */ }
    try {
      rollbackDelegatedIntent(db, {
        id: key, reason: message, now,
        blockedReason: task.blocked_reason ?? null, blockedAt: task.blocked_at ?? null,
      });
    } catch { /* 写不进去也照原样返回，不吞掉真实原因 */ }
    return { ok: false, id: key, state: 'open', woken: false, stage, reason: message };
  };

  // 6 派发：**只给 description + prompt**。`cwd` 由宿主工具自己填，我们给了反而是第二次猜。
  // 岗位卡的身份部分：只读库（扫描时已投影），**这里不做文件 IO**
  const card = seat.post_id ? loadPostBody(db, seat.post_id) : null;
  const cardSkills = effectiveSeatSkills(db, seatId).effective;
  const isProjectOwner = projectId
    ? Boolean(db.prepare(
      'SELECT 1 AS ok FROM b_projects WHERE project_id = ? AND owner_seat_id = ?',
    ).get(projectId, seatId))
    : false;
  const contact = firstContactMessage({
    seatId, postId: seat.post_id, id: key, title: task.title, criteria: task.criteria, token,
    identity: card?.identity ?? null,
    rules: card?.rules ?? null,
    skills: cardSkills ?? [],
    duties: seatDuties(seat.roles),
    isProjectOwner,
    rework: latestReworkContext(db, key),
  });
  const callId = `mind-delegate-${randomUUID()}`;
  const dispatchArgs = {
    description: `${seatId} · ${task.title}`.slice(0, 200),
    prompt: contact.content[0].text,
  };

  let raw;
  try {
    raw = await tools.execute(batchApi
      ? {
        calls: [{ type: 'tool-call', id: callId, name: 'subagent', arguments: JSON.stringify(dispatchArgs) }],
        agent: exec.agent,
        signal: exec.signal,
        ...(exec.toolStep !== undefined ? { toolStep: exec.toolStep } : {}),
        ...(!registryBatch && exec.toolSet !== undefined ? { toolSet: exec.toolSet } : {}),
      }
      : {
        callId,
        rootCallId: exec.rootCallId,
        parent: exec.token,
        agent: exec.agent,
        name: 'subagent',
        arguments: dispatchArgs,
        signal: exec.signal,
      });
  } catch (e) {
    // SDK 的 partial 只含已提交的回执；已有本次启动结果不能回 open 造成二次派单。
    if (!registryBatch || e?.name !== 'ToolBatchExecutionError' || !e.partial?.results?.length) {
      return fail('dispatch', `派发失败：${e?.message ?? e}`);
    }
    raw = e.partial;
  }

  // batch 分支要**按 callId 认领自己那一条**——形状不符（长度≠1 / callId 对不上）就是不可靠回执，
  // 不能拿 undefined 当成功（v1.10 的原文在这一点上是抛 RESULT_UNKNOWN）。
  const result = batchApi
    ? (Array.isArray(raw?.results) && raw.results.length === 1 && raw.results[0]?.callId === callId
      ? raw.results[0].result : undefined)
    : raw;

  /*
   * **会话 id 只从宿主回执里取**，候选按嵌套逐层找（真机实测：`subagent` 工具**不回传会话 id**，
   * 所以这里大概率是 null——那是事实，不是缺陷）。
   * 探针把整份回执的形状落盘（截断 1500 字、只进 host-probe.json）：下一次要扩候选时，
   * 靠的是这份实测形状，而不是再猜一轮。
   */
  // 当前官方工具只回传 activation 名字，不能把它当作子会话身份。
  const picked = registryBatch ? { id: null, path: null } : pickChildSessionId(result?.value);
  try {
    input.probeResult?.({
      batchApi,
      rawKeys: Object.keys(raw ?? {}).slice(0, 30),
      resultKeys: Object.keys(result ?? {}).slice(0, 30),
      valueType: typeof result?.value,
      valueKeys: Object.keys(result?.value ?? {}).slice(0, 30),
      valueSample: JSON.stringify(result?.value ?? null)?.slice(0, 1500) ?? null,
      idPath: picked.path,
      id: picked.id ? String(picked.id).slice(-8) : null,
    });
  } catch { /* 探针不许影响主路径 */ }

  if (result === undefined || result?.isError !== false) {
    const why = String(
      result?.error?.message
      ?? (result === undefined
        ? '回执形状不可靠（results 长度不为 1 或 callId 对不上）'
        : (typeof result === 'object' && result ? JSON.stringify(result).slice(0, 160) : result)),
    ).slice(0, 200);
    return fail('dispatch', `宿主 subagent 工具未返回可靠成功：${why}`);
  }
  if (registryBatch && (result.value?.kind !== 'activation'
    || typeof result.value.name !== 'string' || !result.value.name.trim())) {
    return fail('dispatch', '宿主 subagent 工具未返回可靠成功：缺少有效的 activation 回执');
  }

  /*
   * 7 会话 id **只能来自宿主返回值**（`pickChildSessionId` 按嵌套候选取第一个非空字符串）。
   *   拿得到就写；拿不到留 NULL + `last_error`，并按"已派发、未回"处理——**停在 `delegated`**：
   *   回 `open` 会抹掉"有人试过"，重派会第二次投进同一个地方。
   *   **绝不为了主路"看起来可用"去编一个 id**——那会让 `submit_auth` 的统计变成假话。
   */
  const afterDispatch = db.prepare('SELECT state, last_error FROM b_intents WHERE id = ?').get(key);
  if (afterDispatch?.state === 'open') {
    return {
      ok: false, id: key, state: 'open', woken: false, stage: 'dispatch',
      reason: afterDispatch.last_error ?? '派发已由安全闸回滚，未继续执行',
    };
  }

  const childId = picked.id;
  if (childId) {
    db.prepare('UPDATE b_intents SET child_session_id = ?, last_activity_at = ? WHERE id = ?')
      .run(childId, now, key);
  } else {
    db.prepare('UPDATE b_intents SET last_error = ?, last_activity_at = ? WHERE id = ?')
      .run('已派发；宿主未回传会话 id（子代理先绑定席位，之后按 seat 或 token 交卷）', now, key);
  }

  return {
    ok: true, id: key, state: 'delegated', woken: true,
    child: childId ? childId.slice(-8) : null,
  };
}

/**
 * Lead 验收 / 打回 / 取消。
 *
 * | from | verdict | 含义 |
 * |---|---|---|
 * | `submitted` | `done` / `rejected` | 通过 / 打回返工；rejected 必须有 note |
 * | `open` / `delegated` / `rejected` | `cancelled` | 取消，和验收不通过是两种事实 |
 * | `done` / `cancelled` | 无 | 终态 |
 *
 * done / rejected 与当前 attempt 的 verdict、note、decided_at 及验收人审计同事务写入；
 * rejected 不是终态，closed_at 必须为 NULL。所有任务写都推进 last_activity_at。
 *
 * 同一 Lead 的任意根会话窗口都使用 Lead 处置语义，不为每个 root 另造 lead_id。
 * 非 Lead 只允许当前绑定活跃 owner 席位的项目负责人审本项目其他席位的提交；
 * owner 自己交卷或责任席位就是 owner 时禁止自审，只能 Lead 验收。cancelled 始终 Lead-only。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id?:string, verdict?:string, note?:string, now?:number,
 *   callerIsLead?:boolean, callerSessionId?:string|null}} [input]
 * @returns {{ok:boolean, id:string, state?:string, closed_at?:number|null, attempt?:number, reason?:string}}
 */
export function closeIntent(db, input = {}) {
  const key = String(input.id ?? '').trim();
  if (!key) throw new Error('intent close 需要 id');
  const verdict = String(input.verdict ?? '').trim();
  if (!['done', 'rejected', 'cancelled'].includes(verdict)) {
    throw new Error(`intent close 的 verdict 只能是 done / rejected / cancelled（收到 ${verdict || '空'}）`);
  }
  const note = String(input.note ?? '').trim();
  if (verdict === 'rejected' && !note) throw new Error('rejected 必须给非空 note（怎样才算改好）');
  const now = input.now ?? Date.now();
  const callerSessionId = typeof input.callerSessionId === 'string' && input.callerSessionId.trim()
    ? input.callerSessionId.trim()
    : null;
  const row = db.prepare('SELECT state, project_id, seat_id FROM b_intents WHERE id = ?').get(key);
  if (!row) return { ok: false, id: key, reason: `无此任务：${key}` };
  if (INTENT_TERMINAL_STATES.includes(row.state) || row.state === 'abandoned') {
    // abandoned 只允许出现在迁移前/手工旧数据中；即便跳过迁移也仍然是历史终态，不能复活。
    return { ok: false, id: key, state: row.state, reason: `任务 ${key} 当前状态是 ${row.state}（终态，不能再关）` };
  }
  if ((verdict === 'done' || verdict === 'rejected') && row.state !== 'submitted') {
    return {
      ok: false, id: key, state: row.state,
      reason: `任务 ${key} 当前状态是 ${row.state}，${verdict} 只能从 submitted 来`,
    };
  }
  if (verdict === 'cancelled') {
    // 取消是 Lead 的控制面决定；项目 owner 没有旁路，即使它本来就是本项目的 owner。
    if (input.callerIsLead !== true) {
      return { ok: false, id: key, state: row.state, reason: `授权失败：任务 ${key} 只有 Lead 能取消` };
    }
    if (!['open', 'delegated', 'rejected'].includes(row.state)) {
      return {
        ok: false, id: key, state: row.state,
        reason: `任务 ${key} 当前状态是 ${row.state}，cancelled 只适用于 open / delegated / rejected`,
      };
    }
    const r = db.prepare(`
      UPDATE b_intents SET state = 'cancelled', closed_at = ?, last_activity_at = ?
      WHERE id = ? AND state IN ('open','delegated','rejected')
    `).run(now, now, key);
    if (!r.changes) return { ok: false, id: key, state: row.state, reason: `任务 ${key} 的状态在验收前被改了，本次未写入` };
    return { ok: true, id: key, state: 'cancelled', closed_at: now };
  }

  let decidedByRole = 'lead';
  let decidedBySeatId = null;
  if (input.callerIsLead !== true) {
    if (!callerSessionId || !row.project_id) {
      return {
        ok: false, id: key, state: row.state,
        reason: `授权失败：任务 ${key} 的非 Lead 验收必须由已绑定的项目负责人会话发起`,
      };
    }
    const owner = db.prepare(`
      SELECT p.owner_seat_id FROM b_projects p
      JOIN b_seats s ON s.seat_id = p.owner_seat_id
      WHERE p.project_id = ? AND s.session_id = ? AND s.state = 'active'
    `).get(row.project_id, callerSessionId);
    if (!owner) {
      return {
        ok: false, id: key, state: row.state,
        reason: `授权失败：调用方不是项目 ${row.project_id} 当前绑定的活跃负责人，不能验收或跨项目验收`,
      };
    }
    decidedByRole = 'owner';
    decidedBySeatId = owner.owner_seat_id;
  }

  try {
    return transact(db, () => {
      const current = db.prepare(`
        SELECT attempt, submit_auth FROM b_attempts WHERE intent_id = ? ORDER BY attempt DESC LIMIT 1
      `).get(key);
      if (!current) throw new IntentWriteConflict(`任务 ${key} 没有可验收的 attempt，不能凭当前摘要伪造验收历史`);
      if (decidedByRole === 'owner'
          && (current.submit_auth === 'owner' || row.seat_id === decidedBySeatId)) {
        throw new IntentWriteConflict(
          `项目负责人不能自审：任务 ${key} 是负责人本人交卷或本人责任席位，只能由 Lead 验收`,
        );
      }
      const a = db.prepare(`
        UPDATE b_attempts
        SET verdict = ?, note = ?, decided_at = ?, decided_by_role = ?,
            decided_by_seat_id = ?, decided_by_session_id = ?
        WHERE intent_id = ? AND attempt = ? AND verdict IS NULL
      `).run(
        verdict, note || null, now, decidedByRole, decidedBySeatId, callerSessionId,
        key, current.attempt,
      );
      if (!a.changes) throw new IntentWriteConflict(`任务 ${key} 的 attempt ${current.attempt} 已有验收结论或不存在`);

      const closedAt = verdict === 'done' ? now : null;
      const r = db.prepare(`
        UPDATE b_intents SET state = ?, closed_at = ?, last_activity_at = ?
        WHERE id = ? AND state = 'submitted'
      `).run(verdict, closedAt, now, key);
      if (!r.changes) throw new IntentWriteConflict(`任务 ${key} 的状态在判定与写入之间被改了（并发验收？），本次未写入`);
      return { ok: true, id: key, state: verdict, closed_at: closedAt, attempt: Number(current.attempt) };
    });
  } catch (e) {
    if (e instanceof IntentWriteConflict) return { ok: false, id: key, state: row.state, reason: e.message };
    throw e;
  }
}

/** Lead 将 rejected 重开为 open；历史 attempts 不动，重派由 delegate 生成新凭据。 */
export function reopenIntent(db, input = {}) {
  const key = String(input.id ?? '').trim();
  if (!key) throw new Error('intent reopen 需要 id');
  const row = db.prepare('SELECT state, project_id FROM b_intents WHERE id = ?').get(key);
  if (!row) return { ok: false, id: key, reason: `无此任务：${key}` };
  if (input.callerIsLead !== true) {
    return { ok: false, id: key, state: row.state, reason: `授权失败：任务 ${key} 只能由 Lead 重开` };
  }
  if (row.state !== 'rejected') {
    return { ok: false, id: key, state: row.state, reason: `任务 ${key} 当前状态是 ${row.state}，只有 rejected 能重开` };
  }
  const problem = projectProblem(db, row.project_id, input.readiness);
  if (problem) return { ok: false, id: key, state: row.state, reason: problem };
  const now = input.now ?? Date.now();
  const r = db.prepare(`
    UPDATE b_intents SET state = 'open', closed_at = NULL, blocked_reason = NULL, blocked_at = NULL,
      last_activity_at = ?
    WHERE id = ? AND state = 'rejected'
  `).run(now, key);
  if (!r.changes) return { ok: false, id: key, state: row.state, reason: `任务 ${key} 的状态在重开前被改了，本次未写入` };
  return { ok: true, id: key, state: 'open', closed_at: null };
}

/**
 * 设置正交阻塞：只记录控制面为什么等待，不把 Team 的 ready/in_progress 复制进来。
 * block 仅适用于 open/delegated/rejected；unblock 只清字段，不改变任务状态。
 */
export function setIntentBlocked(db, input = {}) {
  const key = String(input.id ?? '').trim();
  if (!key) throw new Error('intent blocked 需要 id');
  if (typeof input.blocked !== 'boolean') throw new Error('blocked 必须是 boolean');
  const row = db.prepare('SELECT state FROM b_intents WHERE id = ?').get(key);
  if (!row) return { ok: false, id: key, reason: `无此任务：${key}` };
  if (input.callerIsLead !== true) {
    return { ok: false, id: key, state: row.state, reason: `授权失败：任务 ${key} 只能由 Lead 设置或解除阻塞` };
  }
  const now = input.now ?? Date.now();
  if (!input.blocked) {
    db.prepare(`
      UPDATE b_intents SET blocked_reason = NULL, blocked_at = NULL, last_activity_at = ? WHERE id = ?
    `).run(now, key);
    return { ok: true, id: key, state: row.state, blocked: false, blockedReason: null, blockedAt: null };
  }

  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new Error('设置阻塞必须给非空 reason');
  if (!['open', 'delegated', 'rejected'].includes(row.state)) {
    return {
      ok: false, id: key, state: row.state,
      reason: `任务 ${key} 当前状态是 ${row.state}，只有 open / delegated / rejected 能设置阻塞`,
    };
  }
  const r = db.prepare(`
    UPDATE b_intents SET blocked_reason = ?, blocked_at = ?, last_activity_at = ?
    WHERE id = ? AND state IN ('open','delegated','rejected')
  `).run(reason, now, now, key);
  if (!r.changes) return { ok: false, id: key, state: row.state, reason: `任务 ${key} 的状态在设置阻塞前被改了，本次未写入` };
  return { ok: true, id: key, state: row.state, blocked: true, blockedReason: reason, blockedAt: now };
}
