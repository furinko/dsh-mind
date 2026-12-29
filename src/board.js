/**
 * 心智空间（原「心智看板」）宿主半 —— 只读快照路由 + 认证动作路由（`/mind-board/action`）。
 *
 * 数据源只有一处：dsh-mind 自己的索引库（本插件打开的那一个，`db`）。
 * 这个模块不打开第二个连接、不写任何一行——它拿到的 `db` 就是 `apply()` 里那个。
 *
 * 路由经宿主适配层挂到 `webServer.register()`（宿主的路由注册插件，见
 * `@deepseek-ai/dsh-host-webserver` 的 `register()`）：**自己一条 `/mind-board/*`，
 * 不碰 `/api`**。`/api` 是 `dsh-api-*` 那一批官方插件共用的拦截器通道，一个通道一个拦截器，
 * 新插件挤不进去——这是 2026-12-01 真机撞过的墙。
 *
 * 保留本机只读快照入口（2026-12-01 的选择），宿主仍可要求认证。
 * 快照不回传记忆正文、归档候选预览和向量服务的错误原文。
 *
 * @module mind/board
 */
import { catalog, stats, orphans, parseScope } from './db.js';
import { ownerReady, seatStatus } from './org.js';
import { listProjects } from './projects.js';
import { memoryHealth } from './health.js';
import { embeddingStatus } from './embed.js';
import { listDocs, docCount } from './docs.js';
import { SKILLS } from './skills.js';
import { effectiveSeatSkills } from './skill-mounts.js';
import { executeBoardAction } from './board-actions.js';
import { DISPATCH_PENDING_NOTE } from './discussion-store.js';
import { callerIsRoot } from './host/caller.js';
import { listExternalSkillFiles } from './skill-mine.js';
import { listPlans } from './workflow.js';
import { PAUSED_LESSON_SQL } from './learning-policy.js';

/** 路由前缀。一条 exact 路由 + 一个路径，够用就不开第二种。 */
export const BOARD_PATH = '/mind-board/snapshot';
/** 认证写/读取入口：走宿主 webServer 的 auth:'required'，不写会话日志。 */
export const BOARD_ACTION_PATH = '/mind-board/action';

/** 「派出去很久没回」的门槛。 */
const STALE_DELEGATED_MS = 24 * 3600 * 1000;

/** 页面里最多给几条标题——看板是地图，不是仓库。 */
const TITLE_LIMIT = 40;

/**
 * 24 位、只读：给看板看的库视图（不暴露可变句柄）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{memoryOnly?:boolean, query?:string, hasSkills?:boolean, isSessionLive?:(sessionId:string)=>boolean|undefined}} [opts]
 */
export function boardSnapshot(db, opts = {}) {
  const now = Date.now();
  const query = String(opts.query ?? '').trim();
  const notices = [];

  const counts = stats(db);
  const health = memoryHealth(db);
  const { enabled, pending, lastError } = embeddingStatus(db);
  const scopes = catalog(db);

  // ② 记忆：列表与 scopes/kinds 同为 active/disputed 口径；kind/scope/q 在 LIMIT 前过滤
  const kindFilter = String(opts.kind ?? '').trim();
  const scopeFilter = String(opts.scope ?? '').trim();
  const where = ["state IN ('active','disputed')"];
  const params = [];
  if (query) { where.push('title LIKE ?'); params.push(`%${query}%`); }
  if (kindFilter && kindFilter !== 'all') { where.push('kind = ?'); params.push(kindFilter); }
  if (scopeFilter && scopeFilter !== 'all') {
    try {
      const sc = parseScope(scopeFilter);
      where.push('scope_kind = ? AND scope_id = ?');
      params.push(sc.kind, sc.id);
    } catch { where.push('1 = 0'); }
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const recent = db.prepare(`
    SELECT id, kind, title, scope_kind, scope_id, state, updated_at, if_wrong, ${PAUSED_LESSON_SQL} AS paused
    FROM b_items i
    ${whereSql}
    ORDER BY updated_at DESC, id DESC LIMIT ?
  `).all(...params, TITLE_LIMIT);
  const matchedCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM b_items ${whereSql}`).get(...params)?.n ?? 0);
  const activeTotal = counts.active;

  // 频次 / 最近条目上的 kind 分布：坐标系的粗版（不扫全表，只数可读存量）
  const kindRows = db.prepare(`
    SELECT kind, COUNT(*) AS n FROM b_items
    WHERE state IN ('active','disputed') GROUP BY kind ORDER BY n DESC
  `).all();
  // 成熟度证据存在 b_items.derived_from，不是 b_edges。后者当前是席位/handoff 等图关系，
  // 两种边必须分别报，否则三个活跃席位就会被看板误报成“三条结论证据”。
  let evidenceEdges = 0;
  for (const row of db.prepare(
    "SELECT derived_from FROM b_items WHERE state IN ('active','disputed')",
  ).all()) {
    try {
      const edges = JSON.parse(row.derived_from ?? '[]');
      if (Array.isArray(edges)) evidenceEdges += edges.filter((e) =>
        typeof e === 'string' || (e && typeof e.id === 'string')).length;
    } catch { /* 坏 JSON 没有可证明的证据边，不能拿图边顶替 */ }
  }
  const graphEdges = counts.edges;

  const base = {
    ok: true,
    at: now,
    schemaVersion: Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0),
    notices,
    memory: {
      totals: { all: counts.items, live: activeTotal, edges: evidenceEdges, graphEdges },
      health,
      // 只取运行时已有状态，不公开服务地址、模型名和错误原文。
      ...(enabled && { embedding: { failed: Boolean(lastError), pending } }),
      // 存量口径就是 `catalog()`：它只数可读存量（active / disputed），与目录层同一个来源
      scopes: scopes.map((s) => ({ scope: s.scope, n: s.n })),
      kinds: kindRows.map((r) => ({ kind: r.kind, n: Number(r.n) })),
      matchedCount,
      recent: recent.map((r) => ({
        id: r.id, kind: r.kind, title: r.title,
        scope: r.scope_kind === 'org' ? 'org' : `${r.scope_kind}:${r.scope_id}`,
        state: r.state, updatedAt: Number(r.updated_at),
        ...(r.paused && { recommendationPaused: true }),
        hasIfWrong: Boolean(r.if_wrong),
      })),
      query,
    },
  };
  if (opts.memoryOnly) return { ...base, mode: 'memory' };

  // ① 现在：席位在做什么、哪些等验收、哪些派出去没回
  let seats = [];
  try { seats = seatStatus(db, { isSessionLive: opts.isSessionLive, hasSkills: opts.hasSkills }); } catch (e) { notices.push(`读不到席位状态：${e?.message ?? e}`); }
  const projects = listProjects(db, { state: 'all' });
  // 只读失效信号：正文仍由认证 discussion 命令读取；无活动变化时 UI 不执行命令。
  const discussionActivity = new Map(db.prepare(`
    SELECT d.project_id, MAX(d.seq) AS latest_seq,
           MAX(MAX(COALESCE(i.last_activity_at, 0), d.created_at)) AS activity_at
      FROM b_project_discussion d
      LEFT JOIN b_intents i ON i.id = d.intent_id
     GROUP BY d.project_id
  `).all().map((row) => [row.project_id, {
    seq: Number(row.latest_seq ?? 0), activityAt: Number(row.activity_at ?? 0),
  }]));
  const projectsWithActivity = projects.map((project) => ({
    ...project,
    ownerReady: ownerReady(project, seats),
    discussionSeq: discussionActivity.get(project.projectId)?.seq ?? 0,
    discussionActivityAt: discussionActivity.get(project.projectId)?.activityAt ?? 0,
  }));
  const tasks = db.prepare(`
    SELECT id, title, seat_id, project_id, state, created_at, delegated_at, last_activity_at,
      closed_at, blocked_reason, blocked_at, last_error, submit_auth
    FROM b_intents ORDER BY created_at DESC
  `).all();
  const activityOf = (t) => Number(t.last_activity_at ?? t.delegated_at ?? t.created_at);
  const submitted = tasks.filter((t) => t.state === 'submitted');
  const rejected = tasks.filter((t) => t.state === 'rejected');
  const blocked = tasks.filter((t) => t.blocked_reason);
  const delegated = tasks.filter((t) => t.state === 'delegated');
  // 长任务不能用创建时刻判停滞；成员进展、交卷、阻塞与重派都会刷新 last_activity_at。
  const stale = delegated.filter((t) => now - activityOf(t) > STALE_DELEGATED_MS);
  const liveTasks = tasks.filter((t) => !['done', 'cancelled', 'abandoned'].includes(t.state));

  // ③ 谁：席位 × 岗位；岗位卡是否就绪由 seatStatus 给（与目录层同一处来源）
  const posts = db.prepare('SELECT post_id, status, reason, skills FROM b_posts').all();
  // 无主 scope：写了、数得出、谁也取不回
  let orphanRows = [];
  try { orphanRows = orphans(db); } catch { /* 同上 */ }
  let docsMeta = [];
  let docsTotal = 0;
  try { docsMeta = listDocs(db, { limit: 50 }); docsTotal = docCount(db); } catch { /* 老库没有文档层 */ }
  let draftsMeta = [];
  try {
    draftsMeta = db.prepare(`
      SELECT id, name, description, status, updated_at FROM b_skill_drafts
      ORDER BY updated_at DESC LIMIT 50
    `).all().map((r) => ({
      id: r.id, name: r.name, description: r.description, status: r.status, updatedAt: Number(r.updated_at),
    }));
  } catch { /* 老库没有技能草稿 */ }
  const builtinSkills = Object.entries(SKILLS).map(([name, def]) => ({
    name, description: def.description ?? '', readOnly: true,
  }));
  let docCandidates = [];
  try {
    // 草稿标题也可能来自用户原话。公开快照只给变化标识，预览由认证动作读取。
    docCandidates = db.prepare(`
      SELECT id, created_at AS createdAt FROM b_doc_candidates
      WHERE status = 'open' ORDER BY created_at DESC LIMIT 20
    `).all();
  } catch { /* 老库没有候选表 */ }
  let externalSkillFiles = [];
  try { externalSkillFiles = listExternalSkillFiles(); } catch { /* 技能目录不存在 */ }
  const draftNames = new Set(draftsMeta.map((d) => d.name));
  const externalSkills = externalSkillFiles.map((s) => ({
    name: s.name, dirName: s.dirName, description: s.description, file: s.file, bytes: s.bytes,
    imported: draftNames.has(s.name),
  }));
  let workflowPlans = [];
  try {
    const clip = (value, max) => {
      const s = value == null ? '' : String(value);
      return s.length > max ? `${s.slice(0, max)}…` : s;
    };
    // 快照是本地只读面，不携带根会话 id；长文本在快照侧截断，账本完整内容仍由 workflow 工具读取。
    workflowPlans = listPlans(db, { limit: 6 }).map((p) => {
      const root = p.rootSessionId ?? p.root_session_id;
      const redact = (v) => (v != null && root != null && String(v) === String(root) ? 'lead' : v);
      const safeId = (v, max = 200) => {
        if (v == null) return null;
        return clip(redact(v), max);
      };
      const pr = p.progress || null;
      return {
        id: p.id, goal: clip(p.goal, 600), profile: p.profile, status: p.status,
        revision: Number(p.revision ?? 1),
        projectId: p.projectId ?? p.project_id ?? null,
        roundCount: Number(p.roundCount ?? p.round_count ?? 0),
        stallCount: Number(p.stallCount ?? p.stall_count ?? 0),
        resetCount: Number(p.resetCount ?? p.reset_count ?? 0),
        maxRounds: Number(p.maxRounds ?? p.max_rounds ?? 20),
        maxStalls: Number(p.maxStalls ?? p.max_stalls ?? 2),
        maxResets: Number(p.maxResets ?? p.max_resets ?? 3),
        createdAt: Number(p.createdAt ?? p.created_at ?? 0),
        updatedAt: Number(p.updatedAt ?? p.updated_at ?? 0),
        progress: pr ? {
          satisfied: Boolean(pr.satisfied), inLoop: Boolean(pr.inLoop ?? pr.in_loop),
          progressing: pr.progressing === true, nextActor: safeId(pr.nextActor ?? pr.next_actor),
          instruction: clip(pr.instruction ?? '', 600), round: Number(pr.round ?? pr.round_count ?? 0),
        } : null,
        slices: (p.slices || []).map((s) => ({
          id: s.id, planId: s.planId ?? s.plan_id ?? p.id,
          title: clip(s.title, 300), deliverable: clip(s.deliverable ?? '', 600),
          writeScope: clip(s.writeScope ?? s.write_scope ?? '', 300),
          acceptance: clip(s.acceptance ?? '', 600), route: s.route,
          requiredRole: clip(s.requiredRole ?? s.required_role ?? '', 200) || null,
          assigneeKind: s.assigneeKind ?? s.assignee_kind ?? null,
          assigneeRef: safeId(s.assigneeRef ?? s.assignee_ref),
          reviewer: safeId(s.reviewer),
          status: s.status,
          m0Reason: clip(s.m0Reason ?? s.m0_reason ?? '', 600) || null,
          fallbackReason: clip(s.fallbackReason ?? s.fallback_reason ?? '', 600) || null,
          intentId: s.intentId ?? s.intent_id ?? null,
          resultRef: clip(s.resultRef ?? s.result_ref ?? '', 300) || null,
          evidence: clip(s.evidence ?? '', 600) || null,
          createdAt: Number(s.createdAt ?? s.created_at ?? 0),
          updatedAt: Number(s.updatedAt ?? s.updated_at ?? 0),
        })),
        gaps: (p.gaps || []).map((g) => ({ ...g, text: clip(g.text ?? '', 600) })),
      };
    });
  } catch { /* 老库尚无工作流账本 */ }
  // 最近交卷的几条（含产物条数）：验收的人先看这个
  const submittedFull = db.prepare(`
    SELECT id, title, seat_id, project_id, criteria, result, artifacts, closed_at, last_activity_at
    FROM b_intents WHERE state = 'submitted' ORDER BY created_at ASC
  `).all();
  const rejectedFull = db.prepare(`
    SELECT i.id, i.title, i.seat_id, i.project_id, i.last_activity_at,
           (SELECT a.note FROM b_attempts a
             WHERE a.intent_id = i.id AND a.verdict = 'rejected'
             ORDER BY a.attempt DESC LIMIT 1) AS last_note
    FROM b_intents i WHERE i.state = 'rejected'
    ORDER BY i.last_activity_at DESC LIMIT 10
  `).all();

  // 每个席位沉淀了多少：记忆（active/disputed）+ 文档。
  // 只看**自己席位 scope 下**的，不把项目级/岗位级算进某个人头上——
  // 否则"谁的贡献大"就变成"谁项目多"，那就滑向绩效表了。
  const memoryBySeat = new Map();
  const docsBySeat = new Map();
  try {
    for (const r of db.prepare(`
      SELECT scope_id, COUNT(*) AS n FROM b_items
      WHERE scope_kind = 'seat' AND state IN ('active','disputed') GROUP BY scope_id
    `).all()) memoryBySeat.set(r.scope_id, Number(r.n));
    for (const r of db.prepare(`
      SELECT scope_id, COUNT(*) AS n FROM b_docs WHERE scope_kind = 'seat' GROUP BY scope_id
    `).all()) docsBySeat.set(r.scope_id, Number(r.n));
  } catch { /* 老库没有文档层：计数为 0，不报错 */ }

  return {
    ...base,
    now: {
      totals: {
        activeSeats: seats.length,
        submitted: submitted.length,
        delegated: delegated.length,
        rejected: rejected.length,
        blocked: blocked.length,
        staleDelegated: stale.length,
        liveTasks: liveTasks.length,
      },
      staleMs: STALE_DELEGATED_MS,
      projects: projectsWithActivity,
      seats: seats.map((s) => ({
        seatId: s.seatId, project: s.project, post: s.post, state: s.state,
        bound: Boolean(s.bound), bindingStale: s.bindingStale, bindingLive: s.bindingLive, reasons: s.reasons,
        memory: memoryBySeat.get(s.seatId) ?? 0,
        docs: docsBySeat.get(s.seatId) ?? 0,
      })),
      submitted: submittedFull.map((t) => {
        let count = 0;
        let artifacts = [];
        try {
          const parsed = JSON.parse(t.artifacts ?? '[]');
          if (Array.isArray(parsed)) {
            count = parsed.length;
            // 验收时要点开产物：只带定位与说明，最多 8 条，不把整篇正文吐到快照里。
            artifacts = parsed.slice(0, 8).map((a) => ({
              ref: String(a?.ref ?? ''), kind: String(a?.kind ?? 'other'), note: String(a?.note ?? ''),
            }));
          }
        } catch { count = 0; }
        return {
          id: t.id, title: t.title, seat: t.seat_id,
          project: t.project_id ?? null,
          criteria: String(t.criteria ?? ''),
          // `result` 只给**首行**：验收的人先看结论，正文进对话里读（看板不整段回吐）
          resultHead: String(t.result ?? '').split('\n')[0].slice(0, 120),
          // 看板验收要看得见交卷说明：最多 1200 字，超出截断并标注。
          resultText: (() => {
            const full = String(t.result ?? '');
            return full.length > 1200 ? `${full.slice(0, 1200)}…` : full;
          })(),
          resultTruncated: String(t.result ?? '').length > 1200,
          artifactCount: count,
          artifacts,
          submittedAt: Number(t.last_activity_at ?? 0),
        };
      }),
      rejected: rejectedFull.map((t) => ({
        id: t.id, title: t.title, seat: t.seat_id, project: t.project_id ?? null,
        lastNote: String(t.last_note ?? ''),
        rejectedAt: Number(t.last_activity_at ?? 0),
      })),
      delegated: delegated.slice(0, 10).map((t) => ({
        id: t.id, title: t.title, seat: t.seat_id, project: t.project_id ?? null,
        hours: Math.round((now - activityOf(t)) / 3600000 * 10) / 10,
        lastActivityAt: activityOf(t),
        stale: now - activityOf(t) > STALE_DELEGATED_MS,
        blockedReason: t.blocked_reason ?? null,
        lastError: t.last_error && t.last_error !== DISPATCH_PENDING_NOTE ? t.last_error : null,
      })),
    },
    people: {
      seats: seats.map((s) => ({
        seatId: s.seatId, project: s.project, post: s.post, state: s.state,
        reasons: s.unverifiedReason ? [...s.reasons, s.unverifiedReason] : s.reasons, bound: Boolean(s.bound),
        bindingStale: s.bindingStale, bindingLive: s.bindingLive,
        // 这个席位引用了哪些技能、解析成功没有：装配前就能看出"缺哪一条"
        skills: s.checks,
        effectiveSkills: (() => {
          try { return effectiveSeatSkills(db, s.seatId).effective; } catch { return []; }
        })(),
        skillOverrides: (() => {
          try { return effectiveSeatSkills(db, s.seatId).overrides; } catch { return []; }
        })(),
      })),
      posts: posts.map((p) => ({
        postId: p.post_id, status: p.status, reason: p.reason,
        skills: (() => { try { const v = JSON.parse(p.skills ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } })(),
      })),
      orphans: orphanRows.map((o) => ({ kind: o.kind, id: o.id, n: o.n })),
    },
    docs: { total: docsTotal, recent: docsMeta, candidates: docCandidates },
    skills: { builtins: builtinSkills, drafts: draftsMeta, external: externalSkills },
    workflow: { plans: workflowPlans },
  };
}

/**
 * 把看板两条路由交给宿主适配层的路由端口挂到 webServer 上。**任何失败都不许让插件不加载**——
 * 看板是补充能力，记忆才是主功能。
 *
 * 本函数只产出路由定义与 HTTP 行为，不接收也不接触原始 Cordis Context：
 * - `opts.registerRoutes(routes, label)`：适配层负责现场软取 webServer、按序注册、合并
 *   disposer，并把清理归属到生命周期；缺 webServer、软取抛错、注册抛错的降级理由由它返回；
 * - `opts.getService(name)`：适配层提供的单一软取端口，供快照探测 skills 与动作 env.get 使用，
 *   这里不再自建读取闭包。
 *
 * @param {any} db
 * @param {{
 *   memoryOnly?:boolean,
 *   registerRoutes?: (routes:any[], label?:string)=>{registered:boolean, reason?:string},
 *   getService?: (name:string)=>any,
 *   isSessionLive?: (sessionId:string)=>boolean|undefined,
 *   skillViewFor?: (sessionId:string)=>object|undefined,
 * }} [opts]
 * @returns {{registered:boolean, reason?:string}}
 */
export function registerBoardRoute(db, opts = {}) {
  const { registerRoutes, getService } = opts ?? {};
  if (typeof registerRoutes !== 'function') {
    return { registered: false, reason: '宿主无 webServer 服务' };
  }
  const route = {
    kind: 'exact',
    path: BOARD_PATH,
    handler: async (req, res) => {
      // 只读 GET；其他方法明确拒（不在 handler 里假装支持）。
      // **405 的 body 写一个独特标记**：宿主 `serveResource` 对非 GET/HEAD 也回 405、
      // `allow` 头同样是 "GET, HEAD"，光看状态码分不清是谁在应答。带上这行字，
      // 一次 POST 就能判定"我的路由到底注册上没有"。2026-12-01 排查用。
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
        res.end(`mind-board-route-alive (${req.method} not allowed)`);
        return;
      }
      let body;
      try {
        const url = new URL(req.url ?? BOARD_PATH, 'http://local');
        body = JSON.stringify(boardSnapshot(db, {
          memoryOnly: opts.memoryOnly, query: url.searchParams.get('q') ?? '', isSessionLive: opts.isSessionLive,
          kind: url.searchParams.get('kind') ?? '', scope: url.searchParams.get('scope') ?? '',
          hasSkills: Boolean(getService?.('skills')),
        }));
      } catch (e) {
        body = JSON.stringify({ ok: false, error: String(e?.message ?? e) });
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
    },
  };
  if (opts.memoryOnly) return registerRoutes([route], 'mind-board-route');
  const actionRoute = {
    kind: 'exact',
    path: BOARD_ACTION_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, reason: 'mind-board/action 只接受 POST' }));
        return;
      }
      if (!peer || peer.principal?.kind !== 'owner') {
        send(403, { ok: false, reason: '看板动作需要已认证的本机用户身份' });
        return;
      }
      let raw = '';
      try {
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 2_000_000) { send(413, { ok: false, reason: '请求体过大' }); return; }
        }
      } catch { send(400, { ok: false, reason: '读取请求体失败' }); return; }
      let input;
      try { input = JSON.parse(raw || '{}'); }
      catch { send(400, { ok: false, reason: '看板动作需要 JSON 请求体' }); return; }
      // 认证由 webServer auth:'required' + peer.principal==='owner' 完成。
      // 讨论读写与退回重派需要真实根 Agent 调 subagent 工具：按 session_id 解析在线根会话，
      // 同时把它的真实会话 id 记入审计，不用合成 mind-board-web id 冒名。
      const isDiscussion = /^discussion_(list|post|reply|stop|settings|member|confirm|dismiss|review|rework)$/.test(input?.action ?? '');
      const useLiveRoot = isDiscussion || input?.action === 'retry';
      const sessionHint = useLiveRoot
        ? (typeof input?.session_id === 'string' ? input.session_id.trim() : '')
        : (typeof input?.skillSessionId === 'string' ? input.skillSessionId : '');
      let callAgent = { session: { id: `mind-board-web:${peer.id ?? 'owner'}`, header: {} } };
      let signal;
      if (useLiveRoot) {
        let liveAgent;
        try { liveAgent = sessionHint ? getService?.('agents')?.get?.(sessionHint) : undefined; }
        catch { liveAgent = undefined; }
        if (!liveAgent || liveAgent.session?.id !== sessionHint || !callerIsRoot({ agent: liveAgent })) {
          send(200, { ok: false, action: input?.action, reason: '讨论/重派操作需要一个在线根会话窗口：session_id 须对应已加载的根会话' });
          return;
        }
        callAgent = liveAgent;
        signal = new AbortController().signal;
      }
      const env = { withoutAgent: true, get: getService, ...(opts.extraEnv ?? {}), ...(useLiveRoot ? (opts.discussionEnv ?? {}) : {}) };
      if (sessionHint &&
        (useLiveRoot || input.action === 'reopen' || /^(post|seat)_skill_(mount|unmount)$/.test(input.action))) {
        try { env.boardSkillView = opts.skillViewFor?.(sessionHint); } catch { /* 无在线根视图：不借用其他窗口 */ }
      }
      const result = await executeBoardAction(db, input, {
        agent: callAgent,
        ...(signal ? { signal } : {}),
        boardOwner: true,
      }, env);
      send(200, result);
    },
  };
  return registerRoutes([route, actionRoute], 'mind-board-route');
}

/** 人设头像图片前缀路由（与看板双路由分开注册）：`GET /mind-avatar/<avatarId>` 返回图片二进制。 */
export const AVATAR_ROUTE_PATH = '/mind-avatar';

export function registerAvatarRoute(opts = {}) {
  const { registerRoutes } = opts ?? {};
  if (typeof registerRoutes !== 'function') return { registered: false, reason: '宿主无 webServer 服务' };
  const route = {
    kind: 'prefix',
    path: AVATAR_ROUTE_PATH,
    auth: 'required',
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
        res.end('method not allowed');
        return;
      }
      let id = '';
      try {
        const url = new URL(req.url ?? AVATAR_ROUTE_PATH, 'http://local');
        id = decodeURIComponent(url.pathname.slice(AVATAR_ROUTE_PATH.length).replace(/^\/+/, ''));
      } catch { id = ''; }
      const asset = id && typeof opts.getAvatar === 'function' ? opts.getAvatar(id) : null;
      if (!asset || !Buffer.isBuffer(asset.data)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': asset.mime || 'image/webp', 'cache-control': 'public, max-age=3600' });
      res.end(req.method === 'HEAD' ? undefined : asset.data);
    },
  };
  return registerRoutes([route], 'mind-avatar-route');
}
