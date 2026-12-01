/**
 * 心智看板 · 宿主半 —— 快照与页面路由（**只读**）。
 *
 * 数据源只有一处：dsh-mind 自己的索引库（本插件打开的那一个，`db`）。
 * 这个模块不打开第二个连接、不写任何一行——它拿到的 `db` 就是 `apply()` 里那个。
 *
 * 路由走 `ctx.get('webServer').register()`（宿主的路由注册插件，见
 * `@deepseek-ai/dsh-host-webserver` 的 `register()`）：**自己一条 `/mind-board/*`，
 * 不碰 `/api`**。`/api` 是 `dsh-api-*` 那一批官方插件共用的拦截器通道，一个通道一个拦截器，
 * 新插件挤不进去——这是 2026-12-01 真机撞过的墙。
 *
 * ⚠ **本路由不做鉴权**（用户 2026-12-01 明确选择）：只绑定 127.0.0.1，同机程序可读。
 * 所以这里**只输出看板需要的聚合与标题**，不整段回吐记忆正文。
 *
 * @module mind/board
 */
import { catalog, stats } from './db.js';
import { seatStatus } from './org.js';

/** 路由前缀。一条 exact 路由 + 一个路径，够用就不开第二种。 */
export const BOARD_PATH = '/mind-board/snapshot';

/** 「派出去很久没回」的门槛。 */
const STALE_DELEGATED_MS = 24 * 3600 * 1000;

/** 页面里最多给几条标题——看板是地图，不是仓库。 */
const TITLE_LIMIT = 40;

/** 24 位、只读：给看板看的库视图（不暴露可变句柄）。 */
export function boardSnapshot(db, opts = {}) {
  const now = Date.now();
  const query = String(opts.query ?? '').trim();
  const notices = [];

  const counts = stats(db);
  const scopes = catalog(db);

  // ① 现在：席位在做什么、哪些等验收、哪些派出去没回
  let seats = [];
  try { seats = seatStatus(db); } catch (e) { notices.push(`读不到席位状态：${e?.message ?? e}`); }
  const tasks = db.prepare(`
    SELECT id, title, seat_id, state, created_at, closed_at, last_error, submit_auth
    FROM b_intents ORDER BY created_at DESC
  `).all();
  const submitted = tasks.filter((t) => t.state === 'submitted');
  const delegated = tasks.filter((t) => t.state === 'delegated');
  const stale = delegated.filter((t) => now - Number(t.created_at) > STALE_DELEGATED_MS);
  const liveTasks = tasks.filter((t) => t.state !== 'done' && t.state !== 'abandoned');

  // ② 记得：按作用域的可读存量 + 最近条目（只给标题，不给正文）
  const recent = db.prepare(`
    SELECT id, kind, title, scope_kind, scope_id, state, updated_at, if_wrong
    FROM b_items
    ${query ? 'WHERE title LIKE ?' : ''}
    ORDER BY updated_at DESC LIMIT ?
  `).all(...(query ? [`%${query}%`, TITLE_LIMIT] : [TITLE_LIMIT]));
  const activeTotal = counts.active;

  // ③ 谁：席位 × 岗位；岗位卡是否就绪由 seatStatus 给（与目录层同一处来源）
  const posts = db.prepare('SELECT post_id, status, reason FROM b_posts').all();

  return {
    ok: true,
    at: now,
    schemaVersion: Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0),
    notices,
    now: {
      totals: {
        activeSeats: seats.length,
        submitted: submitted.length,
        delegated: delegated.length,
        staleDelegated: stale.length,
        liveTasks: liveTasks.length,
      },
      staleMs: STALE_DELEGATED_MS,
      seats: seats.map((s) => ({
        seatId: s.seatId, project: s.project, post: s.post, state: s.state,
        bound: Boolean(s.bound), reasons: s.reasons,
      })),
      submitted: submitted.slice(0, 10).map((t) => ({ id: t.id, title: t.title, seat: t.seat_id })),
      delegated: delegated.slice(0, 10).map((t) => ({
        id: t.id, title: t.title, seat: t.seat_id,
        hours: Math.round(((now - Number(t.created_at)) / 3600000) * 10) / 10,
        stale: now - Number(t.created_at) > STALE_DELEGATED_MS,
        lastError: t.last_error ?? null,
      })),
    },
    memory: {
      totals: { all: counts.items, live: activeTotal, edges: counts.edges },
      // 存量口径就是 `catalog()`：它只数可读存量（active / disputed），与目录层同一个来源
      scopes: scopes.map((s) => ({ scope: s.scope, n: s.n })),
      recent: recent.map((r) => ({
        id: r.id, kind: r.kind, title: r.title,
        scope: r.scope_kind === 'org' ? 'org' : `${r.scope_kind}:${r.scope_id}`,
        state: r.state, updatedAt: Number(r.updated_at),
        hasIfWrong: Boolean(r.if_wrong),
      })),
      query,
    },
    people: {
      seats: seats.map((s) => ({
        seatId: s.seatId, project: s.project, post: s.post, state: s.state, reasons: s.reasons,
      })),
      posts: posts.map((p) => ({ postId: p.post_id, status: p.status, reason: p.reason })),
    },
  };
}

/**
 * 把 `/mind-board/snapshot` 挂到宿主路由上。**任何失败都不许让插件不加载**——
 * 看板是补充能力，记忆才是主功能。
 *
 * @param {any} ctx
 * @param {any} db
 * @returns {{registered:boolean, reason?:string}}
 */
export function registerBoardRoute(ctx, db) {
  let webServer;
  try { webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined; } catch { webServer = undefined; }
  if (!webServer || typeof webServer.register !== 'function') {
    return { registered: false, reason: '宿主无 webServer 服务' };
  }
  try {
    webServer.register({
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
          body = JSON.stringify(boardSnapshot(db, { query: url.searchParams.get('q') ?? '' }));
        } catch (e) {
          body = JSON.stringify({ ok: false, error: String(e?.message ?? e) });
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : body);
      },
    });
    return { registered: true };
  } catch (e) {
    // 路由撞车会抛（宿主对重复 (kind, path) 直接抛）：报出来，别假装成功
    return { registered: false, reason: `注册失败：${e?.message ?? e}` };
  }
}
