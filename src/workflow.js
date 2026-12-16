/**
 * Work Plan 账本 —— Lead 的工作路由与动态升级。
 *
 * 一个计划（b_work_plans）由若干个可独立验收的切片（b_work_slices）组成：
 * - `self`：Lead 自己做（M0），必须写明不派理由 `m0_reason`；
 * - `delegate`：派给席位或子代理，必须有交付物 / 写域 / 验收判据 / 角色，
 *   以及独立于作者的 `reviewer`。
 *
 * 所有路由变化都追加 `b_work_route_events`（append-only），
 * 缺口由 `planGaps` 统一计算（list/show/写动作返回同一份判据）。
 * 本模块只接受数据参数；「仅根 Lead」的权限判定在工具层用宿主第二参完成。
 *
 * @module mind/workflow
 */
import { randomBytes } from 'node:crypto';
import { callerIsRoot, callerSessionId } from './caller.js';

/** 工具 action 全集（顺序即 schema enum）。 */
export const WORKFLOW_ACTIONS = [
  'plan', 'show', 'list', 'assign', 'add_slice', 'escalate',
  'progress', 'complete', 'fallback', 'promote', 'close',
];

/** 计划档位。 */
export const WORK_PLAN_PROFILES = ['light', 'standard', 'strict'];

/** 计划状态：active → promoted → done，或停滞超限 → blocked。 */
export const WORK_PLAN_STATUSES = ['active', 'blocked', 'promoted', 'done'];

/** 切片路由。 */
export const SLICE_ROUTES = ['self', 'delegate'];

const DEFAULT_MAX_ROUNDS = 20;
const DEFAULT_MAX_STALLS = 2;
const DEFAULT_MAX_RESETS = 3;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 文本归一：只接受字符串/有限数字，去首尾空白；其它一律当空。 */
function txt(v) {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

/** 按 camelCase → snake_case 顺序取第一个非空（非 null/undefined）参数。 */
function pick(obj, ...keys) {
  if (!isObj(obj)) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

/** 行对象/映射对象字段读取：优先 camelCase，再 snake_case。 */
function field(obj, camel, snake) {
  if (obj == null) return null;
  if (obj[camel] !== undefined && obj[camel] !== null) return obj[camel];
  if (snake && obj[snake] !== undefined && obj[snake] !== null) return obj[snake];
  return null;
}

/** 宽松布尔：true/1/'true'/'yes'/'1' 为真，其余为假。 */
function flag(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
  return false;
}

/** 身份归一：trim + lowercase；所有 referee/承接者/Lead 身份比较都走同一归一。 */
function normIdentity(v) {
  return txt(v).toLowerCase();
}

/** 两个身份引用是否同一（trim + lowercase 后比较）。 */
function sameIdentity(a, b) {
  const x = normIdentity(a);
  return Boolean(x) && x === normIdentity(b);
}

/**
 * 统一 Lead 身份集合：`lead`（任意大小写）+ 当前 actor/rootSessionId
 * + 计划里 self / fallback 切片的 Lead 执行者引用。
 * 用于拒绝「把 Lead 冒充成 seat/subagent」「让 Lead 当独立 reviewer」的所有绕过。
 */
function leadIdentitySet(context = {}) {
  const ids = new Set(['lead']);
  const add = (v) => {
    const s = normIdentity(v);
    if (s) ids.add(s);
  };
  if (!context || typeof context !== 'object') return ids;
  add(context.actor);
  add(context.rootSessionId);
  if (context.plan) add(field(context.plan, 'rootSessionId', 'root_session_id'));
  const slices = context.slices ?? context.plan?.slices;
  if (Array.isArray(slices)) {
    for (const s of slices) {
      if (!s) continue;
      if (normIdentity(field(s, 'assigneeKind', 'assignee_kind')) === 'lead') {
        add(field(s, 'assigneeRef', 'assignee_ref'));
      }
    }
  }
  return ids;
}

/**
 * 判断引用是否 Lead 身份（trim + lowercase；'lead' 或 context 中的 actor/rootSessionId/计划内 Lead 执行者）。
 * @param {unknown} value
 * @param {{actor?:string, rootSessionId?:string, plan?:object, slices?:object[]}|Set<string>} [context]
 */
export function isLeadIdentity(value, context = {}) {
  const id = normIdentity(value);
  if (!id) return false;
  const ids = context instanceof Set ? context : leadIdentitySet(context);
  return ids.has(id);
}

/** 以 plan 行 + 当前 actor 组装 Lead 身份集（同时覆盖该计划各切片记录的 Lead 执行者）。 */
function leadIdsForPlan(db, planRow, actor) {
  let slices = [];
  try { slices = sliceRows(db, planRow.id); } catch { slices = []; }
  return leadIdentitySet({
    actor,
    rootSessionId: planRow.root_session_id,
    plan: planRow,
    slices,
  });
}

function positiveInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function stamp(now) {
  const n = Number(now);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : Date.now();
}

function fail(action, reason) {
  return { ok: false, action, reason };
}

/** 生成 `wp_` / `ws_` 前缀的随机 id，并在表内确认不撞车。 */
function newId(db, table, prefix) {
  for (let i = 0; i < 8; i += 1) {
    const id = `${prefix}${randomBytes(6).toString('hex')}`;
    // table 只来自本模块内部常量，不接受外部输入。
    if (!db.prepare(`SELECT 1 AS x FROM ${table} WHERE id = ?`).get(id)) return id;
  }
  throw new Error('生成 id 失败');
}

/** 同一事务里不再 BEGIN（SQLite 不支持嵌套）。 */
function withTx(db, fn) {
  let inTx = false;
  try { inTx = db.isTransaction === true; } catch { inTx = false; }
  if (inTx) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

function parseProgress(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const v = JSON.parse(raw);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

function mapPlan(r) {
  if (!r) return null;
  const n = (v) => Number(v);
  return {
    id: r.id,
    rootSessionId: r.root_session_id ?? null,
    root_session_id: r.root_session_id ?? null,
    goal: r.goal,
    profile: r.profile,
    status: r.status,
    revision: n(r.revision),
    projectId: r.project_id ?? null,
    project_id: r.project_id ?? null,
    roundCount: n(r.round_count),
    round_count: n(r.round_count),
    stallCount: n(r.stall_count),
    stall_count: n(r.stall_count),
    resetCount: n(r.reset_count),
    reset_count: n(r.reset_count),
    maxRounds: n(r.max_rounds),
    max_rounds: n(r.max_rounds),
    maxStalls: n(r.max_stalls),
    max_stalls: n(r.max_stalls),
    maxResets: n(r.max_resets),
    max_resets: n(r.max_resets),
    progress: parseProgress(r.progress_json),
    createdAt: n(r.created_at),
    created_at: n(r.created_at),
    updatedAt: n(r.updated_at),
    updated_at: n(r.updated_at),
  };
}

function mapSlice(r) {
  if (!r) return null;
  const n = (v) => Number(v);
  return {
    id: r.id,
    slice_id: r.id,
    planId: r.plan_id,
    plan_id: r.plan_id,
    title: r.title,
    deliverable: r.deliverable ?? '',
    writeScope: r.write_scope ?? '',
    write_scope: r.write_scope ?? '',
    acceptance: r.acceptance ?? '',
    route: r.route,
    requiredRole: r.required_role ?? null,
    required_role: r.required_role ?? null,
    assigneeKind: r.assignee_kind ?? null,
    assignee_kind: r.assignee_kind ?? null,
    assigneeRef: r.assignee_ref ?? null,
    assignee_ref: r.assignee_ref ?? null,
    reviewer: r.reviewer ?? null,
    status: r.status,
    m0Reason: r.m0_reason ?? null,
    m0_reason: r.m0_reason ?? null,
    fallbackReason: r.fallback_reason ?? null,
    fallback_reason: r.fallback_reason ?? null,
    intentId: r.intent_id ?? null,
    intent_id: r.intent_id ?? null,
    resultRef: r.result_ref ?? null,
    result_ref: r.result_ref ?? null,
    evidence: r.evidence ?? null,
    createdAt: n(r.created_at),
    created_at: n(r.created_at),
    updatedAt: n(r.updated_at),
    updated_at: n(r.updated_at),
  };
}

function mapEvent(r) {
  let payload = null;
  if (typeof r.payload === 'string' && r.payload) {
    try { payload = JSON.parse(r.payload); } catch { payload = r.payload; }
  } else if (r.payload && typeof r.payload === 'object') {
    payload = r.payload;
  }
  return {
    id: Number(r.id),
    planId: r.plan_id,
    plan_id: r.plan_id,
    sliceId: r.slice_id ?? null,
    slice_id: r.slice_id ?? null,
    kind: r.kind,
    fromRoute: r.from_route ?? null,
    from_route: r.from_route ?? null,
    toRoute: r.to_route ?? null,
    to_route: r.to_route ?? null,
    reason: r.reason ?? null,
    payload,
    actor: r.actor ?? null,
    createdAt: Number(r.created_at),
    created_at: Number(r.created_at),
  };
}

function getPlanRow(db, planId) {
  return db.prepare('SELECT * FROM b_work_plans WHERE id = ?').get(planId) ?? null;
}

function getSliceRow(db, planId, sliceId) {
  return db.prepare('SELECT * FROM b_work_slices WHERE id = ? AND plan_id = ?').get(sliceId, planId) ?? null;
}

function sliceRows(db, planId) {
  return db.prepare(
    'SELECT * FROM b_work_slices WHERE plan_id = ? ORDER BY created_at ASC, rowid ASC',
  ).all(planId).map(mapSlice);
}

function eventRows(db, planId) {
  return db.prepare(
    'SELECT * FROM b_work_route_events WHERE plan_id = ? ORDER BY id ASC',
  ).all(planId).map(mapEvent);
}

function appendEvent(db, e) {
  db.prepare(`
    INSERT INTO b_work_route_events(plan_id, slice_id, kind, from_route, to_route, reason, payload, actor, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    e.planId,
    e.sliceId ?? null,
    e.kind,
    e.fromRoute ?? null,
    e.toRoute ?? null,
    e.reason ?? null,
    e.payload == null ? null : JSON.stringify(e.payload),
    e.actor ?? null,
    e.now,
  );
}

function insertSliceRow(db, planId, sliceId, s, now) {
  db.prepare(`
    INSERT INTO b_work_slices(
      id, plan_id, title, deliverable, write_scope, acceptance, route, required_role,
      assignee_kind, assignee_ref, reviewer, status, m0_reason, fallback_reason,
      intent_id, result_ref, evidence, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sliceId, planId, s.title, s.deliverable ?? '', s.writeScope ?? '', s.acceptance ?? '',
    s.route, s.requiredRole ?? null, s.assigneeKind ?? null, s.assigneeRef ?? null,
    s.reviewer ?? null, s.status ?? 'planned', s.m0Reason ?? null, s.fallbackReason ?? null,
    s.intentId ?? null, s.resultRef ?? null, s.evidence ?? null, now, now,
  );
}

/**
 * 统一缺口判据：list / show / 写动作返回同一份 gaps。
 *
 * self 缺 m0_reason；delegate 缺承接者（且未显式 fallback）、缺独立 reviewer、
 * reviewer 与作者相同或是 Lead 身份；slice blocked；plan blocked。
 * fallback 的 delegate 不要求 assignee_ref，但仍必须有独立 reviewer，
 * 且 reviewer 不能是 `lead`（任意大小写）、当前 actor/rootSessionId 或 fallback 执行者。
 *
 * @param {object} plan
 * @param {object[]} slices
 * @param {{actor?:string, rootSessionId?:string}} [context] 当前 Lead 会话上下文；GET/list 时从 plan.root_session_id 取
 * @returns {{slice_id:string|null, code:string, text:string}[]}
 */
export function planGaps(plan, slices, context = {}) {
  const gaps = [];
  const leadIds = leadIdentitySet({
    ...(isObj(context) ? context : {}),
    plan,
    slices,
    rootSessionId: (isObj(context) ? context.rootSessionId : undefined)
      ?? field(plan, 'rootSessionId', 'root_session_id'),
  });
  const asLead = (v) => isLeadIdentity(v, leadIds);
  for (const s of Array.isArray(slices) ? slices : []) {
    if (!s) continue;
    const sid = field(s, 'id', 'slice_id');
    const title = txt(field(s, 'title', 'title')) || String(sid ?? '');
    const route = txt(field(s, 'route', 'route')) || 'self';
    const status = txt(field(s, 'status', 'status')) || 'planned';
    if (route === 'self') {
      if (!txt(field(s, 'm0Reason', 'm0_reason'))) {
        gaps.push({
          slice_id: sid,
          code: 'm0-reason-missing',
          text: `切片「${title}」走 self（Lead 自己做），但缺少非空 m0_reason（不派理由）`,
        });
      }
    } else if (route === 'delegate') {
      const ref = txt(field(s, 'assigneeRef', 'assignee_ref'));
      const kind = normIdentity(field(s, 'assigneeKind', 'assignee_kind'));
      const reviewer = txt(field(s, 'reviewer', 'reviewer'));
      const fallback = txt(field(s, 'fallbackReason', 'fallback_reason'));
      const refIsLead = asLead(ref);
      if (!fallback && (!ref || kind === 'lead' || refIsLead)) {
        gaps.push({
          slice_id: sid,
          code: 'delegate-unassigned',
          text: refIsLead
            ? `切片「${title}」的承接者 ${ref} 是 Lead 身份，不算有效派单`
            : `切片「${title}」待承接：delegate 还没有 assignee_ref，且未显式 fallback`,
        });
      }
      if (!reviewer) {
        gaps.push({
          slice_id: sid,
          code: 'reviewer-missing',
          text: `切片「${title}」缺独立 reviewer（验收人未安排）`,
        });
      } else if (asLead(reviewer)) {
        gaps.push({
          slice_id: sid,
          code: 'reviewer-is-author',
          text: `切片「${title}」的 reviewer（${reviewer}）是 Lead 身份，不能充当独立 reviewer`,
        });
      } else if (ref && sameIdentity(reviewer, ref)) {
        gaps.push({
          slice_id: sid,
          code: 'reviewer-is-author',
          text: fallback
            ? `切片「${title}」由 Lead 兜底执行，reviewer 不能是执行者本人（${reviewer}）`
            : `切片「${title}」的 reviewer 与承接者相同（${reviewer}），作者不能自评`,
        });
      }
    }
    if (status === 'blocked') {
      gaps.push({
        slice_id: sid,
        code: 'slice-blocked',
        text: `切片「${title}」处于 blocked 状态`,
      });
    }
  }
  if (field(plan, 'status', 'status') === 'blocked') {
    gaps.push({
      slice_id: null,
      code: 'plan-blocked',
      text: '计划已阻塞：达到轮次上限，或连续停滞且重规划次数耗尽，等待人工处理',
    });
  }
  return gaps;
}

function snapshot(db, planId, action, extra = {}, context = {}) {
  const row = getPlanRow(db, planId);
  if (!row) return fail(action, `计划 ${planId} 不存在`);
  const plan = mapPlan(row);
  const slices = sliceRows(db, planId);
  const gaps = planGaps(plan, slices, {
    actor: context.actor,
    rootSessionId: context.rootSessionId ?? plan.rootSessionId,
  });
  const events = eventRows(db, planId);
  return { ok: true, action, planId, plan, slices, events, gaps, ...extra };
}

function withSlice(result, sliceId) {
  if (!result?.ok) return result;
  const slice = result.slices.find((s) => s.id === sliceId) ?? null;
  return { ...result, slice };
}

/**
 * 校验并归一新建切片（createPlan / addSlice 共用）。
 * @returns {{ok:true, slice:object}|{ok:false, reason:string}}
 */
function normalizeNewSlice(raw, actor) {
  if (!isObj(raw)) return { ok: false, reason: 'slice 必须是对象' };
  const title = txt(pick(raw, 'title'));
  if (!title) return { ok: false, reason: 'slice 缺 title' };
  const routeRaw = txt(pick(raw, 'route'));
  const route = routeRaw ? routeRaw.toLowerCase() : 'self';
  if (!SLICE_ROUTES.includes(route)) {
    return { ok: false, reason: `slice「${title}」的 route 只能是 self 或 delegate（收到 ${routeRaw}）` };
  }
  const deliverable = txt(pick(raw, 'deliverable'));
  const writeScope = txt(pick(raw, 'writeScope', 'write_scope'));
  const acceptance = txt(pick(raw, 'acceptance'));
  const requiredRole = txt(pick(raw, 'requiredRole', 'required_role')) || null;
  const m0Reason = txt(pick(raw, 'm0Reason', 'm0_reason')) || null;
  const reviewer = txt(pick(raw, 'reviewer')) || null;
  const intentId = txt(pick(raw, 'intentId', 'intent_id')) || null;
  let assigneeKind = null;
  let assigneeRef = null;
  if (route === 'self') {
    if (!m0Reason) {
      return { ok: false, reason: `slice「${title}」走 self（Lead 自己做）必须提供非空 m0_reason（不派理由）` };
    }
    assigneeKind = 'lead';
    assigneeRef = actor || 'lead';
  } else {
    const missing = [];
    if (!deliverable) missing.push('deliverable');
    if (!writeScope) missing.push('write_scope');
    if (!acceptance) missing.push('acceptance');
    if (!requiredRole) missing.push('required_role');
    if (missing.length) {
      return { ok: false, reason: `slice「${title}」走 delegate 缺少必填字段：${missing.join('、')}` };
    }
  }
  return {
    ok: true,
    slice: {
      title,
      deliverable,
      writeScope,
      acceptance,
      route,
      requiredRole,
      assigneeKind,
      assigneeRef,
      reviewer,
      status: 'planned',
      m0Reason,
      fallbackReason: null,
      intentId,
      resultRef: null,
      evidence: null,
    },
  };
}

/**
 * 建计划：至少一个切片；每片按 route 校验必填；delegate 初始可无承接者。
 */
export function createPlan(db, input = {}) {
  const action = 'plan';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const goal = txt(input.goal);
    if (!goal) return fail(action, '计划缺 goal（要达成什么）');
    const profileInput = txt(input.profile);
    const profile = profileInput || 'standard';
    if (!WORK_PLAN_PROFILES.includes(profile)) {
      return fail(action, `profile 只允许 ${WORK_PLAN_PROFILES.join(' / ')}（收到 ${profileInput}）`);
    }
    const slicesInput = input.slices;
    if (!Array.isArray(slicesInput) || slicesInput.length === 0) {
      return fail(action, '计划至少需要一个 slice（切片）');
    }
    const actor = txt(input.actor) || 'lead';
    const normalized = [];
    for (let i = 0; i < slicesInput.length; i += 1) {
      const r = normalizeNewSlice(slicesInput[i], actor);
      if (!r.ok) return fail(action, `第 ${i + 1} 个切片校验失败：${r.reason}`);
      normalized.push(r.slice);
    }
    const limits = {};
    for (const [key, snake, def] of [
      ['maxRounds', 'max_rounds', DEFAULT_MAX_ROUNDS],
      ['maxStalls', 'max_stalls', DEFAULT_MAX_STALLS],
      ['maxResets', 'max_resets', DEFAULT_MAX_RESETS],
    ]) {
      const raw = pick(input, key, snake);
      if (raw === undefined || raw === '') { limits[key] = def; continue; }
      const n = positiveInt(raw);
      if (n === null) return fail(action, `${key} 必须是 >=1 的整数`);
      limits[key] = n;
    }
    const now = stamp(input.now);
    // 未显式传 rootSessionId 时回落为 actor（工具层传入的就是宿主 callerSessionId），
    // 这样后续 planGaps/list/show 仍能识别 Lead 会话身份，不会丢掉身份上下文。
    const rootSessionId = txt(pick(input, 'rootSessionId', 'root_session_id')) || actor || null;
    const planId = withTx(db, () => {
      const id = newId(db, 'b_work_plans', 'wp_');
      db.prepare(`
        INSERT INTO b_work_plans(
          id, root_session_id, goal, profile, status, revision, project_id,
          round_count, stall_count, reset_count, max_rounds, max_stalls, max_resets,
          progress_json, created_at, updated_at
        ) VALUES(?, ?, ?, ?, 'active', 1, NULL, 0, 0, 0, ?, ?, ?, NULL, ?, ?)
      `).run(id, rootSessionId, goal, profile, limits.maxRounds, limits.maxStalls, limits.maxResets, now, now);
      const sliceIds = [];
      for (const s of normalized) {
        const sliceId = newId(db, 'b_work_slices', 'ws_');
        sliceIds.push(sliceId);
        insertSliceRow(db, id, sliceId, s, now);
      }
      appendEvent(db, {
        planId: id,
        sliceId: null,
        kind: 'created',
        fromRoute: null,
        toRoute: null,
        reason: null,
        payload: {
          profile,
          sliceCount: normalized.length,
          sliceIds,
          maxRounds: limits.maxRounds,
          maxStalls: limits.maxStalls,
          maxResets: limits.maxResets,
        },
        actor,
        now,
      });
      return id;
    });
    return snapshot(db, planId, action, {}, { actor, rootSessionId });
  } catch (e) {
    return fail(action, `创建计划失败：${e?.message ?? e}`);
  }
}

/**
 * 读一个计划全量（plan / slices / events / gaps）。
 */
export function getPlan(db, planId) {
  try {
    const id = txt(planId);
    if (!id) return { ok: false, reason: '缺少 plan_id' };
    const row = getPlanRow(db, id);
    if (!row) return { ok: false, reason: `计划 ${id} 不存在` };
    const plan = mapPlan(row);
    const slices = sliceRows(db, id);
    return {
      ok: true,
      plan,
      slices,
      events: eventRows(db, id),
      gaps: planGaps(plan, slices),
    };
  } catch (e) {
    return { ok: false, reason: `读取计划失败：${e?.message ?? e}` };
  }
}

/**
 * 列计划摘要（按 updated_at DESC），每项带 slices 与 gaps。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{limit?:number, status?:string}} [opts]
 */
export function listPlans(db, { limit = 5, status } = {}) {
  const raw = Number(limit);
  const n = Number.isFinite(raw) ? Math.max(1, Math.min(50, Math.floor(raw))) : 5;
  const st = txt(status);
  const rows = st && st !== 'all'
    ? db.prepare('SELECT * FROM b_work_plans WHERE status = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(st, n)
    : db.prepare('SELECT * FROM b_work_plans ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(n);
  return rows.map((row) => {
    const plan = mapPlan(row);
    const slices = sliceRows(db, plan.id);
    return { ...plan, slices, gaps: planGaps(plan, slices) };
  });
}

/**
 * 追加一个切片；记录 slice_added，plan.revision++。
 */
export function addSlice(db, input = {}) {
  const action = 'add_slice';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const planId = txt(pick(input, 'planId', 'plan_id'));
    if (!planId) return fail(action, '缺少 plan_id');
    const planRow = getPlanRow(db, planId);
    if (!planRow) return fail(action, `计划 ${planId} 不存在`);
    if (planRow.status !== 'active') {
      return fail(action, `计划 ${planId} 当前状态是 ${planRow.status}，只有 active 计划能追加切片`);
    }
    const src = isObj(input.slice) ? input.slice : input;
    const actor = txt(input.actor) || 'lead';
    const r = normalizeNewSlice(src, actor);
    if (!r.ok) return fail(action, r.reason);
    const now = stamp(input.now);
    let sliceId = null;
    withTx(db, () => {
      sliceId = newId(db, 'b_work_slices', 'ws_');
      insertSliceRow(db, planId, sliceId, r.slice, now);
      db.prepare('UPDATE b_work_plans SET revision = revision + 1, updated_at = ? WHERE id = ?').run(now, planId);
      appendEvent(db, {
        planId,
        sliceId,
        kind: 'slice_added',
        fromRoute: null,
        toRoute: r.slice.route,
        reason: null,
        payload: { title: r.slice.title, route: r.slice.route },
        actor,
        now,
      });
    });
    return withSlice(snapshot(db, planId, action, {}, { actor, rootSessionId: planRow.root_session_id }), sliceId);
  } catch (e) {
    return fail(action, `追加切片失败：${e?.message ?? e}`);
  }
}

/**
 * 派单：只对 active 计划的 delegate 切片，承接者只能是 seat / subagent。
 * 正常派单会清掉 fallback_reason；reviewer 未传则保留原值。
 */
export function assignSlice(db, input = {}) {
  const action = 'assign';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const planId = txt(pick(input, 'planId', 'plan_id'));
    const sliceId = txt(pick(input, 'sliceId', 'slice_id'));
    if (!planId) return fail(action, '缺少 plan_id');
    if (!sliceId) return fail(action, '缺少 slice_id');
    const planRow = getPlanRow(db, planId);
    if (!planRow) return fail(action, `计划 ${planId} 不存在`);
    if (planRow.status !== 'active') {
      return fail(action, `计划 ${planId} 当前状态是 ${planRow.status}，只有 active 计划能派单`);
    }
    const slice = getSliceRow(db, planId, sliceId);
    if (!slice) return fail(action, `切片 ${sliceId} 不存在或不属于计划 ${planId}`);
    if (slice.route !== 'delegate') {
      return fail(action, `切片 ${sliceId} 的 route 是 ${slice.route}；只有 delegate 切片能派单，降级请走 fallback`);
    }
    if (slice.status === 'done') return fail(action, `切片 ${sliceId} 已完成，不能再派单`);
    if (slice.status === 'superseded') return fail(action, `切片 ${sliceId} 已被替代，不能再派单`);
    const actor = txt(input.actor) || 'lead';
    const leadIds = leadIdsForPlan(db, planRow, actor);
    const assigneeKind = txt(pick(input, 'assigneeKind', 'assignee_kind')).toLowerCase();
    if (assigneeKind !== 'seat' && assigneeKind !== 'subagent') {
      return fail(action, `assignee_kind 只能是 seat 或 subagent（收到 ${assigneeKind || '空'}；不允许 lead，Lead 兜底请走 fallback）`);
    }
    const assigneeRef = txt(pick(input, 'assigneeRef', 'assignee_ref'));
    if (!assigneeRef) return fail(action, 'assignee_ref 必填（承接者席位或子代理引用）');
    if (isLeadIdentity(assigneeRef, leadIds)) {
      return fail(action, `assignee_ref 不能是 Lead 身份（${assigneeRef}）：不能把 Lead 冒充成 seat/subagent 承接者；Lead 兜底请走 fallback`);
    }
    const reviewerRaw = pick(input, 'reviewer');
    const reviewerProvided = reviewerRaw !== undefined && reviewerRaw !== null && txt(reviewerRaw) !== '';
    const existingReviewer = txt(slice.reviewer);
    const finalReviewer = reviewerProvided ? txt(reviewerRaw) : (existingReviewer || null);
    if (finalReviewer && isLeadIdentity(finalReviewer, leadIds)) {
      return fail(action, `reviewer 不能是 Lead 身份（${finalReviewer}）：需要独立 reviewer，Lead 不能当自己的验收人`);
    }
    if (finalReviewer && sameIdentity(finalReviewer, assigneeRef)) {
      return fail(action, `reviewer 不能等于 assignee_ref（${assigneeRef}）：作者不能自评，需要独立验收人`);
    }
    const intentRaw = pick(input, 'intentId', 'intent_id');
    const intentId = intentRaw === undefined ? (slice.intent_id ?? null) : (txt(intentRaw) || null);
    const now = stamp(input.now);
    withTx(db, () => {
      db.prepare(`
        UPDATE b_work_slices
           SET assignee_kind = ?, assignee_ref = ?, reviewer = ?, fallback_reason = NULL,
               intent_id = ?, status = 'in_progress', updated_at = ?
         WHERE id = ? AND plan_id = ?
      `).run(assigneeKind, assigneeRef, finalReviewer, intentId, now, sliceId, planId);
      db.prepare('UPDATE b_work_plans SET updated_at = ? WHERE id = ?').run(now, planId);
      appendEvent(db, {
        planId,
        sliceId,
        kind: 'assigned',
        fromRoute: 'delegate',
        toRoute: 'delegate',
        reason: null,
        payload: {
          assigneeKind,
          assigneeRef,
          reviewer: finalReviewer,
          intentId,
          clearedFallback: Boolean(txt(slice.fallback_reason)),
        },
        actor,
        now,
      });
    });
    return withSlice(snapshot(db, planId, action, {}, { actor, rootSessionId: planRow.root_session_id }), sliceId);
  } catch (e) {
    return fail(action, `派单失败：${e?.message ?? e}`);
  }
}

/**
 * 动态升级路由/范围/角色/reviewer。
 *
 * - 路由变化：清空承接者 / reviewer / fallback / 结果证据，status=planned；
 * - delegate→delegate：可升级 required_role / write_scope / reviewer 等；
 *   角色变化时清空负责人待重派；仅改范围/reviewer 时保留原承接者；
 * - 目标与当前完全相同且无字段变化：拒绝「没有实际升级」；
 * - plan.revision++，追加 escalated 事件（payload 含 trigger 与 update）。
 */
export function escalateSlice(db, input = {}) {
  const action = 'escalate';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const planId = txt(pick(input, 'planId', 'plan_id'));
    const sliceId = txt(pick(input, 'sliceId', 'slice_id'));
    if (!planId) return fail(action, '缺少 plan_id');
    if (!sliceId) return fail(action, '缺少 slice_id');
    const planRow = getPlanRow(db, planId);
    if (!planRow) return fail(action, `计划 ${planId} 不存在`);
    if (planRow.status !== 'active') {
      return fail(action, `计划 ${planId} 当前状态是 ${planRow.status}，只有 active 计划能升级路由`);
    }
    const slice = getSliceRow(db, planId, sliceId);
    if (!slice) return fail(action, `切片 ${sliceId} 不存在或不属于计划 ${planId}`);
    if (slice.status === 'done') return fail(action, `切片 ${sliceId} 已完成，不能升级路由`);
    if (slice.status === 'superseded') return fail(action, `切片 ${sliceId} 已被替代，不能升级路由`);
    const trigger = txt(pick(input, 'trigger'));
    const reason = txt(pick(input, 'reason'));
    if (!trigger) return fail(action, 'escalate 必须提供 trigger（触发事件/信号）');
    if (!reason) return fail(action, 'escalate 必须提供 reason（为什么升级）');
    const toRaw = txt(pick(input, 'toRoute', 'to_route'));
    const toRoute = toRaw.toLowerCase();
    if (!SLICE_ROUTES.includes(toRoute)) {
      return fail(action, `to_route 只能是 self 或 delegate（收到 ${toRaw || '空'}）`);
    }
    const fromRoute = slice.route;
    const routeChanged = toRoute !== fromRoute;
    const actor = txt(input.actor) || 'lead';
    const leadIds = leadIdsForPlan(db, planRow, actor);
    const now = stamp(input.now);

    const before = {
      route: fromRoute,
      deliverable: slice.deliverable ?? '',
      writeScope: slice.write_scope ?? '',
      acceptance: slice.acceptance ?? '',
      requiredRole: slice.required_role ?? '',
      reviewer: slice.reviewer ?? '',
      m0Reason: slice.m0_reason ?? '',
    };
    const target = { ...before, route: toRoute };
    const provided = (key, snake) => {
      const v = pick(input, key, snake);
      return v !== undefined && txt(v) !== '' ? txt(v) : '';
    };
    const deliverableIn = provided('deliverable');
    const writeScopeIn = provided('writeScope', 'write_scope');
    const acceptanceIn = provided('acceptance');
    const roleIn = provided('requiredRole', 'required_role');
    const reviewerIn = provided('reviewer');
    const m0In = provided('m0Reason', 'm0_reason');
    if (deliverableIn) target.deliverable = deliverableIn;
    if (writeScopeIn) target.writeScope = writeScopeIn;
    if (acceptanceIn) target.acceptance = acceptanceIn;
    if (roleIn) target.requiredRole = roleIn;
    if (m0In) target.m0Reason = m0In;
    if (reviewerIn) target.reviewer = reviewerIn;
    if (reviewerIn && isLeadIdentity(reviewerIn, leadIds)) {
      return fail(action, `reviewer 不能是 Lead 身份（${reviewerIn}）：需要独立 reviewer，Lead 不能当自己的验收人`);
    }

    const reviewerProvided = Boolean(reviewerIn);
    if (routeChanged) {
      // 跨路由：旧执行字段全部作废；同一次调用传入的新 reviewer（转 delegate 时）保留。
      target.reviewer = toRoute === 'self' ? '' : (reviewerProvided ? target.reviewer : '');
    } else if (toRoute === 'self') {
      // self→self 不保留 reviewer 语义（self 不需要委派验收人）。
      target.reviewer = reviewerProvided ? '' : target.reviewer;
    }

    if (toRoute === 'self') {
      // 「转 self」必须显式给出 m0_reason：不沿用旧路由遗留的 M0 理由（它可能早已不成立）。
      if (routeChanged ? !m0In : !target.m0Reason) {
        return fail(action, '转为 self（Lead 自己做）必须提供非空 m0_reason（不派理由）');
      }
    } else {
      const missing = [];
      if (!target.deliverable) missing.push('deliverable');
      if (!target.writeScope) missing.push('write_scope');
      if (!target.acceptance) missing.push('acceptance');
      if (!target.requiredRole) missing.push('required_role');
      if (missing.length) {
        return fail(action, `${routeChanged ? '转为' : '保持'} delegate 缺少必填字段：${missing.join('、')}（请补齐后重试）`);
      }
    }

    const roleChanged = target.requiredRole !== before.requiredRole;
    const upgradeDelegate = !routeChanged && toRoute === 'delegate';
    const clearAssigneeForRoleChange = upgradeDelegate && roleChanged && Boolean(slice.assignee_kind || slice.assignee_ref);

    let newAssigneeKind = slice.assignee_kind ?? null;
    let newAssigneeRef = slice.assignee_ref ?? null;
    let newReviewer = target.reviewer || null;
    let newStatus = slice.status ?? 'planned';
    let newFallbackReason = slice.fallback_reason ?? null;
    let newResultRef = slice.result_ref ?? null;
    let newEvidence = slice.evidence ?? null;

    const update = {};
    if (routeChanged) update.route = toRoute;
    for (const [key, value] of [
      ['deliverable', target.deliverable],
      ['writeScope', target.writeScope],
      ['acceptance', target.acceptance],
      ['requiredRole', target.requiredRole],
      ['reviewer', target.reviewer],
      ['m0Reason', target.m0Reason],
    ]) {
      if (value !== before[key]) update[key] = value;
    }
    if (routeChanged) {
      newAssigneeKind = null;
      newAssigneeRef = null;
      newReviewer = target.reviewer || null;
      newFallbackReason = null;
      newResultRef = null;
      newEvidence = null;
      newStatus = 'planned';
      update.cleared = ['assignee_kind', 'assignee_ref', 'fallback_reason', 'result_ref', 'evidence'];
      if (!reviewerProvided) update.cleared.push('reviewer');
    } else if (toRoute === 'self') {
      newReviewer = null;
    }
    if (clearAssigneeForRoleChange) {
      newAssigneeKind = null;
      newAssigneeRef = null;
      newFallbackReason = null;
      newResultRef = null;
      newEvidence = null;
      newStatus = 'planned';
      const cleared = update.cleared ?? [];
      for (const k of ['assignee_kind', 'assignee_ref', 'fallback_reason', 'result_ref', 'evidence']) {
        if (!cleared.includes(k)) cleared.push(k);
      }
      update.cleared = cleared;
    }
    if (Object.keys(update).length === 0) {
      return fail(action, '没有实际升级：目标路由与字段均未变化');
    }

    // 升级后 reviewer 不能是 Lead 身份（任意大小写 / actor / rootSessionId / 计划内 Lead 执行者），
    // 也不能等于承接者或 fallback 实际执行者；非 fallback 的承接者也不能是 Lead 身份。
    if (newReviewer && isLeadIdentity(newReviewer, leadIds)) {
      return fail(action, `reviewer 不能是 Lead 身份（${newReviewer}）：需要独立 reviewer`);
    }
    if (newAssigneeRef && !newFallbackReason && isLeadIdentity(newAssigneeRef, leadIds)) {
      return fail(action, `assignee_ref 不能是 Lead 身份（${newAssigneeRef}）：不能冒充 seat/subagent 承接者`);
    }
    if (newReviewer && newAssigneeRef && sameIdentity(newReviewer, newAssigneeRef)) {
      return fail(action, newFallbackReason
        ? `fallback 由 Lead 执行时 reviewer 不能是执行者本人（${newReviewer}）（需要独立 reviewer）`
        : `reviewer 不能等于 assignee_ref（${newAssigneeRef}）：作者不能自评`);
    }

    withTx(db, () => {
      db.prepare(`
        UPDATE b_work_slices
           SET route = ?, deliverable = ?, write_scope = ?, acceptance = ?, required_role = ?,
               assignee_kind = ?, assignee_ref = ?, reviewer = ?, status = ?, m0_reason = ?,
               fallback_reason = ?, result_ref = ?, evidence = ?, updated_at = ?
         WHERE id = ? AND plan_id = ?
      `).run(
        target.route, target.deliverable, target.writeScope, target.acceptance,
        target.requiredRole || null, newAssigneeKind, newAssigneeRef, newReviewer, newStatus,
        target.m0Reason || null, newFallbackReason, newResultRef, newEvidence, now, sliceId, planId,
      );
      db.prepare('UPDATE b_work_plans SET revision = revision + 1, updated_at = ? WHERE id = ?').run(now, planId);
      appendEvent(db, {
        planId,
        sliceId,
        kind: 'escalated',
        fromRoute,
        toRoute,
        reason,
        payload: { trigger, update },
        actor,
        now,
      });
    });
    return withSlice(snapshot(db, planId, action, {}, { actor, rootSessionId: planRow.root_session_id }), sliceId);
  } catch (e) {
    return fail(action, `升级路由失败：${e?.message ?? e}`);
  }
}

/**
 * 记录一轮进展：round_count++；!progressing 或 inLoop 记一次连续停滞。
 *
 * 阻塞判定（按优先级）：
 * 1. 轮次上限：satisfied 不为 true 且 round_count >= max_rounds → blocked（payload.reason='达到轮次上限'）；
 *    satisfied=true 的轮次不受 max_rounds 限制。
 * 2. 停滞重规划：连续停滞达到 max_stalls 时尝试重规划；reset_count 只记**真实发生的重规划**，
 *    尝试次数 = reset_count + 1，超过 max_resets 则 blocked（reset_count 不增，payload 记 attempt），
 *    否则 reset_count++、stall_count=0、revision++ 并追加 replanned 事件。
 */
export function progressPlan(db, input = {}) {
  const action = 'progress';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const planId = txt(pick(input, 'planId', 'plan_id'));
    if (!planId) return fail(action, '缺少 plan_id');
    const planRow = getPlanRow(db, planId);
    if (!planRow) return fail(action, `计划 ${planId} 不存在`);
    if (planRow.status !== 'active') {
      return fail(action, `计划 ${planId} 当前状态是 ${planRow.status}，只有 active 计划能记录进展`);
    }
    const actor = txt(input.actor) || 'lead';
    const now = stamp(input.now);
    const satisfied = flag(pick(input, 'satisfied'));
    const inLoop = flag(pick(input, 'inLoop', 'in_loop'));
    const progressingRaw = pick(input, 'progressing');
    const progressing = progressingRaw === undefined ? true : flag(progressingRaw);
    const nextActor = txt(pick(input, 'nextActor', 'next_actor')) || null;
    const instruction = txt(pick(input, 'instruction')) || null;

    const roundCount = Number(planRow.round_count) + 1;
    const stalled = !progressing || inLoop;
    let stallCount = stalled ? Number(planRow.stall_count) + 1 : 0;
    let resetCount = Number(planRow.reset_count);
    let revision = Number(planRow.revision);
    const maxStalls = Number(planRow.max_stalls);
    const maxResets = Number(planRow.max_resets);
    const maxRounds = Number(planRow.max_rounds);
    const progress = { satisfied, inLoop, progressing, nextActor, instruction, round: roundCount };

    let replanned = false;
    let blocked = false;
    let status = 'active';
    let eventKind = 'progress';
    let eventReason = instruction;
    let eventPayload = { round: roundCount, satisfied, inLoop, progressing, nextActor, instruction };
    if (!satisfied && roundCount >= maxRounds) {
      // 轮次上限优先于停滞重规划：到上限仍未满足即阻塞，不消耗 reset_count。
      blocked = true;
      status = 'blocked';
      eventKind = 'blocked';
      eventReason = '达到轮次上限';
      eventPayload = {
        ...eventPayload,
        reason: '达到轮次上限',
        blocked: true,
        round: roundCount,
        maxRounds,
        stallCount,
        resetCount,
      };
    } else if (stalled && stallCount >= maxStalls) {
      const resetAttempt = resetCount + 1;
      if (resetAttempt > maxResets) {
        // 触发阻塞的这次不算真实重规划：reset_count 保持为已发生的 max_resets 次。
        blocked = true;
        status = 'blocked';
        eventKind = 'blocked';
        eventReason = `连续停滞达到上限（${maxStalls}）且重规划次数已达上限（${maxResets}），计划阻塞`;
        eventPayload = {
          ...eventPayload,
          reason: eventReason,
          blocked: true,
          stallCount,
          resetCount,
          resetAttempt,
          attempt: resetAttempt,
          maxStalls,
          maxResets,
        };
      } else {
        replanned = true;
        resetCount = resetAttempt;
        stallCount = 0;
        revision += 1;
        eventKind = 'replanned';
        eventReason = instruction || '连续停滞触发重规划';
        eventPayload = {
          ...eventPayload,
          previousStallCount: Number(planRow.stall_count) + 1,
          resetCount,
          resetAttempt,
          maxResets,
          revision,
          replanned: true,
        };
      }
    }
    withTx(db, () => {
      db.prepare(`
        UPDATE b_work_plans
           SET status = ?, revision = ?, round_count = ?, stall_count = ?, reset_count = ?,
               progress_json = ?, updated_at = ?
         WHERE id = ?
      `).run(status, revision, roundCount, stallCount, resetCount, JSON.stringify(progress), now, planId);
      appendEvent(db, {
        planId,
        sliceId: null,
        kind: eventKind,
        fromRoute: null,
        toRoute: null,
        reason: eventReason || null,
        payload: eventPayload,
        actor,
        now,
      });
    });
    return snapshot(db, planId, action, { replanned, blocked }, { actor, rootSessionId: planRow.root_session_id });
  } catch (e) {
    return fail(action, `记录进展失败：${e?.message ?? e}`);
  }
}

/**
 * 完成切片：
 * - self：要有 m0_reason 与非空 evidence；
 * - delegate：要有承接者（或显式 fallback）+ 非空 result_ref/evidence + 独立 reviewer；
 * - reviewer 不能等于 assignee_ref；fallback 由 Lead 执行时 reviewer 不能是 lead 或执行者。
 */
export function completeSlice(db, input = {}) {
  const action = 'complete';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const planId = txt(pick(input, 'planId', 'plan_id'));
    const sliceId = txt(pick(input, 'sliceId', 'slice_id'));
    if (!planId) return fail(action, '缺少 plan_id');
    if (!sliceId) return fail(action, '缺少 slice_id');
    const planRow = getPlanRow(db, planId);
    if (!planRow) return fail(action, `计划 ${planId} 不存在`);
    if (planRow.status !== 'active') {
      return fail(action, `计划 ${planId} 当前状态是 ${planRow.status}，只有 active 计划能完成切片`);
    }
    const slice = getSliceRow(db, planId, sliceId);
    if (!slice) return fail(action, `切片 ${sliceId} 不存在或不属于计划 ${planId}`);
    if (slice.status === 'done') return fail(action, `切片 ${sliceId} 已完成`);
    if (slice.status === 'superseded') return fail(action, `切片 ${sliceId} 已被替代，不能完成`);
    const actor = txt(input.actor) || 'lead';
    const leadIds = leadIdsForPlan(db, planRow, actor);

    const reviewerIn = txt(pick(input, 'reviewer'));
    const resultIn = txt(pick(input, 'resultRef', 'result_ref'));
    const evidenceIn = txt(pick(input, 'evidence'));
    const resultRef = resultIn || txt(slice.result_ref) || null;
    const evidence = evidenceIn || txt(slice.evidence) || null;
    const reviewer = reviewerIn || txt(slice.reviewer) || null;
    let assigneeKind = slice.assignee_kind ?? null;
    let assigneeRef = slice.assignee_ref ?? null;

    if (slice.route === 'self') {
      if (!txt(slice.m0_reason)) {
        return fail(action, `self 切片 ${sliceId} 缺少 m0_reason，不能完成；请先补齐或升级路由`);
      }
      if (!evidence) return fail(action, `self 切片 ${sliceId} 完成需要非空 evidence（自验证据）`);
    } else if (slice.route === 'delegate') {
      const fallbackActive = Boolean(txt(slice.fallback_reason));
      if (fallbackActive) {
        // 显式 fallback：允许 assignee_kind='lead'（且无 assignee_ref 时按 lead 记）。
        if (!assigneeRef) assigneeRef = 'lead';
        if (!assigneeKind) assigneeKind = 'lead';
      } else {
        if (normIdentity(assigneeKind) === 'lead') {
          return fail(action, `delegate 切片 ${sliceId} 由 Lead 执行必须先显式 fallback（记录 fallback_reason）`);
        }
        if (!assigneeRef) return fail(action, `delegate 切片 ${sliceId} 还没有承接者（assignee_ref），不能完成`);
        if (isLeadIdentity(assigneeRef, leadIds)) {
          return fail(action, `delegate 切片 ${sliceId} 的 assignee_ref（${assigneeRef}）是 Lead 身份，不算有效承接者`);
        }
      }
      if (!reviewer) return fail(action, `delegate 切片 ${sliceId} 缺少独立 reviewer，不能完成验收`);
      if (isLeadIdentity(reviewer, leadIds)) {
        return fail(action, fallbackActive
          ? `fallback 由 Lead 执行时 reviewer（${reviewer}）不独立：不能是 lead（任意大小写）、当前 Lead 会话或执行者本人`
          : `reviewer（${reviewer}）是 Lead 身份，不能充当独立 reviewer`);
      }
      if (sameIdentity(reviewer, assigneeRef)) {
        return fail(action, fallbackActive
          ? `fallback 由 Lead 执行时 reviewer（${reviewer}）不独立：不能是执行者本人`
          : `reviewer 不能等于 assignee_ref（${assigneeRef}）：作者不能自评`);
      }
      if (!resultRef) return fail(action, `delegate 切片 ${sliceId} 完成需要非空 result_ref（交付去向）`);
      if (!evidence) return fail(action, `delegate 切片 ${sliceId} 完成需要非空 evidence（验收证据）`);
    } else {
      return fail(action, `切片 ${sliceId} 的 route 非法：${slice.route}`);
    }

    const now = stamp(input.now);
    withTx(db, () => {
      db.prepare(`
        UPDATE b_work_slices
           SET status = 'done', result_ref = ?, evidence = ?, reviewer = ?, updated_at = ?
         WHERE id = ? AND plan_id = ?
      `).run(resultRef, evidence, reviewer, now, sliceId, planId);
      db.prepare('UPDATE b_work_plans SET updated_at = ? WHERE id = ?').run(now, planId);
      appendEvent(db, {
        planId,
        sliceId,
        kind: 'completed',
        fromRoute: slice.route,
        toRoute: slice.route,
        reason: null,
        payload: {
          route: slice.route,
          resultRef,
          evidence,
          reviewer,
          fallback: Boolean(txt(slice.fallback_reason)),
        },
        actor,
        now,
      });
    });
    return withSlice(snapshot(db, planId, action, {}, { actor, rootSessionId: planRow.root_session_id }), sliceId);
  } catch (e) {
    return fail(action, `完成切片失败：${e?.message ?? e}`);
  }
}

/**
 * 显式降级：delegate 切片由 Lead 临时兜底执行。
 * - `assignee_ref` 记**实际执行者**（actor || 'lead'，trim），不能写成审批人 approvedBy；
 * - `approvedBy` 只存事件 payload（与 executor 分开），不自动清 reviewer；
 * - 独立评审校验比较实际执行者与 Lead 身份，缺口由 gaps 继续提示（仍缺独立 reviewer）。
 */
export function fallbackSlice(db, input = {}) {
  const action = 'fallback';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const planId = txt(pick(input, 'planId', 'plan_id'));
    const sliceId = txt(pick(input, 'sliceId', 'slice_id'));
    if (!planId) return fail(action, '缺少 plan_id');
    if (!sliceId) return fail(action, '缺少 slice_id');
    const planRow = getPlanRow(db, planId);
    if (!planRow) return fail(action, `计划 ${planId} 不存在`);
    if (planRow.status !== 'active') {
      return fail(action, `计划 ${planId} 当前状态是 ${planRow.status}，只有 active 计划能执行 fallback`);
    }
    const slice = getSliceRow(db, planId, sliceId);
    if (!slice) return fail(action, `切片 ${sliceId} 不存在或不属于计划 ${planId}`);
    if (slice.route !== 'delegate') {
      return fail(action, `切片 ${sliceId} 的 route 是 ${slice.route}；只有 delegate 切片能 fallback 为 Lead 兜底`);
    }
    if (slice.status === 'done') return fail(action, `切片 ${sliceId} 已完成，不能 fallback`);
    if (slice.status === 'superseded') return fail(action, `切片 ${sliceId} 已被替代，不能 fallback`);
    const reason = txt(pick(input, 'reason'));
    if (!reason) return fail(action, 'fallback 必须提供 reason（为什么由 Lead 临时兜底）');
    const actor = txt(input.actor) || 'lead';
    const executor = actor;
    const approvedBy = txt(pick(input, 'approvedBy', 'approved_by')) || executor;
    const now = stamp(input.now);
    withTx(db, () => {
      db.prepare(`
        UPDATE b_work_slices
           SET assignee_kind = 'lead', assignee_ref = ?, fallback_reason = ?,
               status = 'in_progress', updated_at = ?
         WHERE id = ? AND plan_id = ?
      `).run(executor, reason, now, sliceId, planId);
      db.prepare('UPDATE b_work_plans SET updated_at = ? WHERE id = ?').run(now, planId);
      appendEvent(db, {
        planId,
        sliceId,
        kind: 'fallback',
        fromRoute: 'delegate',
        toRoute: 'delegate',
        reason,
        payload: {
          approvedBy,
          executor,
          reason,
          previousAssigneeKind: slice.assignee_kind ?? null,
          previousAssigneeRef: slice.assignee_ref ?? null,
        },
        actor,
        now,
      });
    });
    return withSlice(snapshot(db, planId, action, {}, { actor, rootSessionId: planRow.root_session_id }), sliceId);
  } catch (e) {
    return fail(action, `fallback 失败：${e?.message ?? e}`);
  }
}

/**
 * 立项：active 计划 → promoted，绑定 project_id，记录 promoted 事件。
 */
export function promotePlan(db, input = {}) {
  const action = 'promote';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const planId = txt(pick(input, 'planId', 'plan_id'));
    if (!planId) return fail(action, '缺少 plan_id');
    const projectId = txt(pick(input, 'projectId', 'project_id'));
    if (!projectId) return fail(action, 'promote 必须提供 project_id（立项到哪个项目）');
    const reason = txt(pick(input, 'reason'));
    if (!reason) return fail(action, 'promote 必须提供 reason（为什么立项）');
    const planRow = getPlanRow(db, planId);
    if (!planRow) return fail(action, `计划 ${planId} 不存在`);
    if (planRow.status !== 'active') {
      return fail(action, `计划 ${planId} 当前状态是 ${planRow.status}，只有 active 计划能 promote 立项`);
    }
    const actor = txt(input.actor) || 'lead';
    const now = stamp(input.now);
    withTx(db, () => {
      db.prepare("UPDATE b_work_plans SET status = 'promoted', project_id = ?, updated_at = ? WHERE id = ? AND status = 'active'")
        .run(projectId, now, planId);
      appendEvent(db, {
        planId,
        sliceId: null,
        kind: 'promoted',
        fromRoute: null,
        toRoute: null,
        reason,
        payload: { projectId, reason },
        actor,
        now,
      });
    });
    return snapshot(db, planId, action, {}, { actor, rootSessionId: planRow.root_session_id });
  } catch (e) {
    return fail(action, `promote 失败：${e?.message ?? e}`);
  }
}

/**
 * 收口：
 * - promoted：允许直接转 done，记录 closed；
 * - active：要求全部切片 done 且 gaps 为空，否则返回缺口与未完成切片；
 * - done：幂等返回 alreadyClosed:true。
 */
export function closePlan(db, input = {}) {
  const action = 'close';
  try {
    if (!isObj(input)) return fail(action, '参数必须是对象');
    const planId = txt(pick(input, 'planId', 'plan_id'));
    if (!planId) return fail(action, '缺少 plan_id');
    const planRow = getPlanRow(db, planId);
    if (!planRow) return fail(action, `计划 ${planId} 不存在`);
    const actor = txt(input.actor) || 'lead';
    const now = stamp(input.now);
    const reason = txt(pick(input, 'reason')) || null;
    const state = planRow.status;
    if (state === 'done') {
      return snapshot(db, planId, action, { alreadyClosed: true }, { actor, rootSessionId: planRow.root_session_id });
    }
    if (state === 'active') {
      const slices = sliceRows(db, planId);
      const gaps = planGaps(mapPlan(planRow), slices, { actor, rootSessionId: planRow.root_session_id });
      const incomplete = slices.filter((s) => s.status !== 'done').map((s) => s.id);
      if (incomplete.length > 0 || gaps.length > 0) {
        return {
          ok: false,
          action,
          planId,
          reason: '还不能关闭：仍有未完成切片/缺口',
          gaps,
          incomplete,
        };
      }
      withTx(db, () => {
        db.prepare("UPDATE b_work_plans SET status = 'done', updated_at = ? WHERE id = ? AND status = 'active'").run(now, planId);
        appendEvent(db, {
          planId,
          sliceId: null,
          kind: 'closed',
          fromRoute: null,
          toRoute: null,
          reason,
          payload: { from: 'active' },
          actor,
          now,
        });
      });
      return snapshot(db, planId, action, { alreadyClosed: false }, { actor, rootSessionId: planRow.root_session_id });
    }
    if (state === 'promoted') {
      withTx(db, () => {
        db.prepare("UPDATE b_work_plans SET status = 'done', updated_at = ? WHERE id = ? AND status = 'promoted'").run(now, planId);
        appendEvent(db, {
          planId,
          sliceId: null,
          kind: 'closed',
          fromRoute: null,
          toRoute: null,
          reason,
          payload: { from: 'promoted' },
          actor,
          now,
        });
      });
      return snapshot(db, planId, action, { alreadyClosed: false }, { actor, rootSessionId: planRow.root_session_id });
    }
    return fail(action, `计划 ${planId} 当前状态是 ${state}；只有 active（无未完成切片/缺口）或 promoted 计划能关闭`);
  } catch (e) {
    return fail(action, `关闭计划失败：${e?.message ?? e}`);
  }
}

/**
 * 宿主工具定义：`work_plan`。仅根 Lead（callerIsRoot(args2)）可调用。
 * 不叫 `workflow`：宿主（DSH 编排器）已注册同名工具 `workflow`（跑 JS 子代理脚本），
 * 插件同名工具会被它遮蔽——实测工具面里只剩宿主那个，本账本对模型不可见。
 */
export function workflowTool(db) {
  const sliceSchema = {
    type: 'object',
    properties: {
      title: { type: 'string', description: '切片标题（必填）' },
      route: { type: 'string', enum: ['self', 'delegate'], description: '默认 self；self 须 m0_reason，delegate 须 deliverable/write_scope/acceptance/required_role' },
      deliverable: { type: 'string', description: 'delegate：交付物' },
      write_scope: { type: 'string', description: 'delegate：写入范围（互斥写域）' },
      acceptance: { type: 'string', description: 'delegate：验收判据' },
      required_role: { type: 'string', description: 'delegate：承接角色/岗位' },
      m0_reason: { type: 'string', description: 'self：不派理由（必填）' },
      reviewer: { type: 'string', description: '独立验收人（不能等于承接者）' },
      intent_id: { type: 'string', description: '关联 intent id' },
    },
    required: ['title'],
  };
  return {
    name: 'work_plan',
    description: 'Lead 工作路由账本：先判定→缺承接者先建岗位/席位/子代理→派单→独立验收；动态升级/停滞重规划。仅根 Lead 可用。'
      + 'plan=建计划(goal+slices)；show/list=只读；assign=派 delegate 给 seat/subagent；add_slice=追加切片；'
      + 'escalate=升级路由/角色/写域/reviewer；progress=记录一轮进展（未满足到 max_rounds 即 blocked；连续停滞自动重规划，重规划尝试超 max_resets 则 blocked）；'
      + 'complete=完成并留证据（delegate 须独立 reviewer，作者不能自评）；fallback=显式降级 Lead 兜底（仍须独立 reviewer）；'
      + 'promote=立项到 project；close=收口（active 须无未完成切片与缺口）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: WORKFLOW_ACTIONS, description: '要执行的动作' },
        plan_id: { type: 'string', description: 'show/assign/add_slice/escalate/progress/complete/fallback/promote/close 必填：计划 id（wp_…）' },
        slice_id: { type: 'string', description: 'assign/escalate/complete/fallback 必填：切片 id（ws_…）' },
        goal: { type: 'string', description: 'plan：计划目标（必填）' },
        profile: { type: 'string', enum: WORK_PLAN_PROFILES, description: 'plan：档位，默认 standard' },
        slices: { type: 'array', description: 'plan：至少一个切片', items: sliceSchema },
        slice: { ...sliceSchema, description: 'add_slice：单个切片（也可把切片字段平铺在顶层）' },
        title: { type: 'string', description: 'add_slice（平铺写法）：切片标题' },
        route: { type: 'string', enum: ['self', 'delegate'], description: 'add_slice（平铺写法）：切片路由' },
        deliverable: { type: 'string', description: '切片交付物（add_slice / escalate 补齐）' },
        write_scope: { type: 'string', description: '切片写入范围（add_slice / escalate 补齐或升级）' },
        acceptance: { type: 'string', description: '切片验收判据（add_slice / escalate 补齐）' },
        required_role: { type: 'string', description: 'delegate 必需角色（add_slice / escalate 补齐或升级）' },
        m0_reason: { type: 'string', description: 'self 不派理由（create/add_slice；转 self 时必填）' },
        assignee_kind: { type: 'string', enum: ['seat', 'subagent'], description: 'assign：承接者类型（不允许 lead；Lead 兜底走 fallback）' },
        assignee_ref: { type: 'string', description: 'assign：承接者引用（席位 id 或子代理名）' },
        reviewer: { type: 'string', description: 'assign/escalate/complete：独立 reviewer（不能等于 assignee_ref）' },
        intent_id: { type: 'string', description: 'assign：关联的 intent id' },
        to_route: { type: 'string', enum: ['self', 'delegate'], description: 'escalate：目标路由' },
        trigger: { type: 'string', description: 'escalate：触发信号（必填）' },
        reason: { type: 'string', description: 'escalate/fallback/promote 必填；close 可选' },
        satisfied: { type: 'boolean', description: 'progress：目标是否已满足' },
        in_loop: { type: 'boolean', description: 'progress：是否检测到打转' },
        progressing: { type: 'boolean', description: 'progress：本轮是否有进展（默认 true；false 计为停滞）' },
        next_actor: { type: 'string', description: 'progress：下一棒谁接手' },
        instruction: { type: 'string', description: 'progress：下一步指令' },
        result_ref: { type: 'string', description: 'complete：交付物去向/引用' },
        evidence: { type: 'string', description: 'complete：验收证据（必填非空）' },
        approved_by: { type: 'string', description: 'fallback：谁批准 Lead 兜底（默认 actor）' },
        project_id: { type: 'string', description: 'promote：立项到哪个项目' },
        status: { type: 'string', description: 'list：按状态筛选 active/blocked/promoted/done/all' },
        limit: { type: 'number', description: 'list：返回条数，默认 5，上限 50' },
        max_rounds: { type: 'number', description: 'plan：最大轮次，默认 20；satisfied 不为 true 且 round_count 达到上限即 blocked' },
        max_stalls: { type: 'number', description: 'plan：允许连续停滞轮数，默认 2' },
        max_resets: { type: 'number', description: 'plan：最大真实重规划次数，默认 3；再次触发尝试即 blocked 且 reset_count 不增' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object' },
      // 宿主契约：render 返回模型内容块数组；裸字符串会在 post-execute 钩子里被当数组调用 .some()。
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    async execute(args, args2) {
      const a = isObj(args) ? args : {};
      const action = txt(a.action).toLowerCase();
      if (!callerIsRoot(args2)) {
        return {
          ok: false,
          action: action || null,
          reason: `${action ? `work_plan ${action}` : 'work_plan'} 只允许根 Lead 调用（子代理/无身份被拒）`,
        };
      }
      if (!WORKFLOW_ACTIONS.includes(action)) {
        return { ok: false, action: action || null, reason: `未知 action：${action || '空'}（允许：${WORKFLOW_ACTIONS.join(' / ')}）` };
      }
      const actor = callerSessionId(args2) ?? 'lead';
      const rootSessionId = callerSessionId(args2) ?? 'lead';
      try {
        if (action === 'plan') return createPlan(db, { ...a, actor, rootSessionId });
        if (action === 'show') {
          const planId = txt(pick(a, 'planId', 'plan_id'));
          if (!planId) return { ok: false, action, reason: 'show 需要 plan_id' };
          const res = getPlan(db, planId);
          return { action, ...res };
        }
        if (action === 'list') {
          const st = txt(a.status);
          if (st && st !== 'all' && !WORK_PLAN_STATUSES.includes(st)) {
            return { ok: false, action, reason: `未知 status：${st}（只有 ${WORK_PLAN_STATUSES.join(' / ')} 或 all）` };
          }
          const plans = listPlans(db, { limit: a.limit, status: st || undefined });
          return { ok: true, action, plans };
        }
        if (action === 'assign') return assignSlice(db, { ...a, actor });
        if (action === 'add_slice') return addSlice(db, { ...a, actor });
        if (action === 'escalate') return escalateSlice(db, { ...a, actor });
        if (action === 'progress') return progressPlan(db, { ...a, actor });
        if (action === 'complete') return completeSlice(db, { ...a, actor });
        if (action === 'fallback') return fallbackSlice(db, { ...a, actor });
        if (action === 'promote') return promotePlan(db, { ...a, actor });
        if (action === 'close') return closePlan(db, { ...a, actor });
        return { ok: false, action, reason: `未知 action：${action}` };
      } catch (e) {
        return { ok: false, action, reason: `work_plan ${action} 失败：${e?.message ?? e}` };
      }
    },
  };
}
