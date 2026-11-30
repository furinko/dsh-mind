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
 *    离开 `delegated`（submitted / done / abandoned / 回 open）即自动失效，
 *    **不加"置 NULL"的清理动作**——状态已经表达过这件事，再写一次就是第二个写入点。
 *    回 `open` 后重派天然换新 token。
 * 3. **先写库再叫醒**：叫醒成功而库没写，子代理交卷时会找不到任务；
 *    反过来（库写了、叫醒失败）可以靠状态回滚补救，所以顺序只有一个方向。
 *
 * @module mind/intents
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { loadPostBody } from './posts.js';

/** 任务 5 态。`abandoned` 任何状态可达；`done` 只能由 `submitted` 验收而来。 */
export const INTENT_STATES = ['open', 'delegated', 'submitted', 'done', 'abandoned'];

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
 * @param {{title?:string, criteria?:string, now?:number}} [input]
 * @returns {{ok:true, id:string, state:'open'}}
 * @throws title / criteria 缺失或为空时抛（由工具层转成 ok:false + reason）
 */
export function openIntent(db, input = {}) {
  const title = String(input.title ?? '').trim();
  const criteria = String(input.criteria ?? '').trim();
  if (!title) throw new Error('intent open 需要 title');
  if (!criteria) throw new Error('intent open 需要 criteria（怎样算完成）——写不出就不许开');
  const now = input.now ?? Date.now();
  const id = nextIntentId(db);
  db.prepare("INSERT INTO b_intents(id, title, criteria, state, created_at) VALUES(?,?,?,'open',?)")
    .run(id, title, criteria, now);
  return { ok: true, id, state: 'open' };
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
 * @param {unknown} list
 * @returns {string|null} 规范化后的 JSON；不合法时返回 null（调用方据此拒绝）
 */
export function normalizeArtifacts(list) {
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
 * 交卷。授权主 / 备两路，**返回必须带 `auth`**（降级必须可见），并写进 `submit_auth` 列。
 *
 * | | 授权 | 来源 | 失效表现 |
 * |---|---|---|---|
 * | 主 | `callerSessionId === child_session_id` | `execute` 第二参 `args2.agent.session.id` | 不等 → 拒，理由点名 |
 * | 备 | `submit_token` 匹配 **且** `state === 'delegated'` | 注入文本里那串一次性凭据 | 缺/不匹配 → 拒，理由点名 |
 *
 * `submit_auth` 必须落库：只放返回值就"事后分不清"，正是 `checked_at` 只写不读那条路。
 *
 * ⚠ **判读 `submit_auth` 的 SQL 时，不许只看"是不是全是 token"**：真机实测宿主 `subagent` 工具
 * **不回传会话 id**，所以派发成功后 `child_session_id` 常为 NULL，交卷必然落 `token` 备路——
 * **那是环境事实，不是实现缺陷**。判据要带第二个条件：
 * - 全部 `auth='token'` **且** `child_session_id` 全为 NULL ⇒ 宿主不给素材，**主路保留**（别删第一套）；
 * - 出现 `child_session_id` 非 NULL 却仍记 `token` ⇒ 那才说明主路实现有问题。
 * "全是 token 就删主路"会删掉一个**环境一改就能用**的能力。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id?:string, result?:string, token?:string, artifacts?:object[], callerSessionId?:string|null,
 *   callerSessionHeader?:object|null, probeHeader?:(header:object|null)=>void}} [input]
 * @returns {{ok:boolean, id:string, state?:string, auth?:'session'|'token', reason?:string}}
 */
export function submitIntent(db, input = {}) {
  // **只记一次探针**（不参与任何判断）：交卷方会话的 `header` 长什么样。
  // 用途：若活体 `args2.agent.session.header` 也带 `parentSession`，交卷就能**当场**判断
  // "我是不是这任务派出去的孩子"——不需要事件时序、不需要 `child_session_id`、不需要新表；
  // 代价只是 `b_intents` 将来加一列 `parent_session_id`。**本单只读不判，授权逻辑一字不动。**
  try { input.probeHeader?.(input.callerSessionHeader ?? null); } catch { /* 探针不许影响主路径 */ }
  const key = String(input.id ?? '').trim();
  if (!key) throw new Error('intent submit 需要 id');
  const result = String(input.result ?? '').trim();
  // 空 result 不是"交了个空卷"，是"没有交"——静默收卷比拒收更糟，所以这里拒
  if (!result) throw new Error(`任务 ${key} 的 result 是空的——交卷必须写产物引用或结论（卡住了也要写明卡在哪）`);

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
  } else if (input.token && row.submit_token
      && String(input.token) === String(row.submit_token)) {
    auth = 'token';
  }
  if (!auth) {
    return {
      ok: false, id: key, state: row.state,
      reason: `授权失败：任务 ${key} 只接受派发给它的那次子会话交卷（主路），或匹配的 submit_token（备路）`,
    };
  }

  // 条件写：判据和写入是同一句 WHERE，避免"判完再写"之间被别的路径改掉。
  // `artifacts` 只在**明确给了**的时候覆盖：不给就保留原值（NULL 会把"没登记"变成"空清单"）。
  const art = normalizeArtifacts(input.artifacts);
  const r = art === null
    ? db.prepare(
      "UPDATE b_intents SET state = 'submitted', result = ?, submit_auth = ? WHERE id = ? AND state = 'delegated'",
    ).run(result, auth, key)
    : db.prepare(
      "UPDATE b_intents SET state = 'submitted', result = ?, submit_auth = ?, artifacts = ? WHERE id = ? AND state = 'delegated'",
    ).run(result, auth, art, key);
  if (!r.changes) {
    return { ok: false, id: key, reason: `任务 ${key} 的状态在判定与写入之间被改了（并发交卷？），本次未写入` };
  }
  return { ok: true, id: key, state: 'submitted', auth };
}

/**
 * 列任务摘要。**不含 `result` 正文**——列表是给人挑任务看的，交卷正文按 id 单独取。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{state?:string}} [input]
 * @returns {{id:string, title:string, seat:string|null, state:string}[]}
 */
export function listIntents(db, input = {}) {
  const state = input.state;
  if (state !== undefined && !INTENT_STATES.includes(state)) {
    throw new Error(`未知任务状态：${state}（只有 ${INTENT_STATES.join(' / ')}）`);
  }
  const cols = 'SELECT id, title, seat_id, state FROM b_intents';
  const rows = state
    ? db.prepare(`${cols} WHERE state = ? ORDER BY created_at, id`).all(state)
    : db.prepare(`${cols} ORDER BY created_at, id`).all();
  return rows.map((r) => ({ id: r.id, title: r.title, seat: r.seat_id ?? null, state: r.state }));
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
 * @returns {{ok:boolean, id:string, title?:string, criteria?:string, state?:string, seat?:string|null,
 *   result?:string|null, artifacts?:object[], artifactsRegistered?:boolean, submitAuth?:string|null,
 *   createdAt?:number, closedAt?:number|null, reason?:string}}
 */
export function getIntent(db, id) {
  const key = String(id ?? '').trim();
  if (!key) throw new Error('intent show 需要 id');
  const row = db.prepare('SELECT * FROM b_intents WHERE id = ?').get(key);
  if (!row) return { ok: false, id: key, reason: `无此任务：${key}` };
  let artifacts = [];
  try { artifacts = JSON.parse(row.artifacts ?? '[]'); } catch { artifacts = []; }
  return {
    ok: true,
    id: row.id,
    title: row.title,
    criteria: row.criteria,
    state: row.state,
    seat: row.seat_id ?? null,
    result: row.result ?? null,
    artifacts,
    artifactsRegistered: artifacts.length > 0,
    submitAuth: row.submit_auth ?? null,
    createdAt: Number(row.created_at),
    closedAt: row.closed_at == null ? null : Number(row.closed_at),
  };
}

/** 一次性交卷凭据。**不是密码学安全**：只防"另一个会话顺手替别人交卷"，不防恶意。 */
function newSubmitToken() {
  return randomBytes(9).toString('base64url');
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
 *   identity?:string|null, rules?:string|null}} v
 * @returns {{role:'user', content:{type:'text', text:string}[]}}
 */
export function firstContactMessage(v) {
  const text = [
    `你是席位 ${v.seatId}（岗位 ${v.postId ?? '未知'}）。`,
    // 岗位卡的**身份部分**：被派的那一方读不到卡（卡在 Lead 那边扫进了库），
    // 不给它就会按"通用助手"的方式干活，而岗位的价值恰恰在"不做什么"。
    ...(v.identity ? ['', '你的身份核心：', v.identity] : []),
    ...(v.rules ? ['', '你的作业规则：', v.rules] : []),
    '',
    `你被派了一件事：任务 id ${v.id}；要做：${v.title}；判据：${v.criteria}`,
    `交卷凭据：${v.token}（下面调用若被拒，把它原样带上）`,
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
 * ⚠ **宿主 `subagent` 工具不回传会话 id（真机实测）**。因此**交卷主路（会话 id 比对）在生产上
 * 通常不可用**，口令备路是实际生效的那条——`submit_auth` 会记录是哪一条（`'session'` / `'token'`）。
 * 派发成功后 `child_session_id` 很可能是 NULL，`last_error` 会写明这件事；**不许编 id**。
 * 走官方工具，descriptor / catalog / preset / 模型 / 权限 / 完成后回执都由宿主包办。
 *
 * 失败归属（三种，不许自己发明第四种）：
 * | 失败 | state | 清理 |
 * |---|---|---|
 * | 拿不到 `tools.execute` / `execute` 抛 / 结果 `isError !== false` | 回 `open` + `last_error` | 痕迹清空（`child_session_id`、`submit_token` 归 NULL） |
 * | 派发成功但宿主未回传会话 id | **停在 `delegated`** + `last_error` | 无（已派发，只是不知道它是谁） |
 * | 子代理跑失败 / 不回 | **停在 `delegated`** | 无（我们知道派出去了，只是不知结果） |
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id?:string, seatId?:string, callerSession?:string|null,
 *   tools?:any, exec?:any, makeToken?:()=>string,
 *   onFail?:(stage:'dispatch', message:string)=>void, log?:(m:string)=>void,
 *   probeApi?:(handles:Record<string, any>)=>void,
 *   probeResult?:(payload:Record<string, any>)=>void}} [input]
 * @returns {Promise<{ok:boolean, id:string, state?:string, woken?:boolean, child?:string|null,
 *   stage?:string, reason?:string}>}
 */
export async function delegateIntent(db, input = {}) {
  const key = String(input.id ?? '').trim();
  if (!key) throw new Error('intent delegate 需要 id');
  const seatId = String(input.seatId ?? '').trim();
  if (!seatId) throw new Error('intent delegate 需要 seat_id');

  // 1 任务存在且 open
  const task = db.prepare('SELECT id, title, criteria, state FROM b_intents WHERE id = ?').get(key);
  if (!task) return { ok: false, id: key, reason: `无此任务：${key}` };
  if (task.state !== 'open') {
    return { ok: false, id: key, state: task.state, reason: `任务 ${key} 当前状态是 ${task.state}，只有 open 能派` };
  }

  // 2 席位存在且 active
  const seat = db.prepare('SELECT seat_id, post_id, state FROM b_seats WHERE seat_id = ?').get(seatId);
  if (!seat) return { ok: false, id: key, state: 'open', woken: false, reason: `席位 ${seatId} 不存在` };
  if (seat.state !== 'active') {
    return { ok: false, id: key, state: 'open', woken: false, reason: `席位 ${seatId} 已归档，不能派` };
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
   *   形状照抄 v1.10 跑通过的那一次（`archived/v1.10/src/host-creation-bridge.js:127`）。
   */
  const tools = input.tools;
  const exec = input.exec ?? {};
  if (!tools || typeof tools.execute !== 'function') {
    return { ok: false, id: key, state: 'open', woken: false, reason: '宿主未提供 tools.execute（无法走官方 subagent 工具）' };
  }

  // 4 生成交卷备路凭据（主路仍是 `callerSessionId === child_session_id`）。
  //   **会话 id 不再由我们生成**——那是宿主的账，自己造一个只会再造一次 `_no-cwd`。
  const token = (input.makeToken ?? newSubmitToken)();

  // 5 **先写库再派发**：派发成功而库没写，子代理交卷时会找不到任务。
  db.prepare(`
    UPDATE b_intents SET state = 'delegated', seat_id = ?, child_session_id = NULL, submit_token = ?,
      submit_auth = NULL, last_error = NULL
    WHERE id = ? AND state = 'open'
  `).run(seatId, token, key);

  /**
   * 失败收口：回 `open` + `last_error`。这一跳**没有真派出去**，所以把痕迹清掉
   * （`child_session_id` / `submit_token` 都归 NULL，让重派从干净状态开始）。
   */
  const fail = (stage, message) => {
    try { input.onFail?.(stage, message); } catch { /* 探针不许影响主路径 */ }
    try { input.probeApi?.({}); } catch { /* 探针不许影响主路径 */ }
    try {
      db.prepare(`
        UPDATE b_intents SET state = 'open', child_session_id = NULL, submit_token = NULL, last_error = ?
        WHERE id = ? AND state = 'delegated'
      `).run(message, key);
    } catch { /* 写不进去也照原样返回，不吞掉真实原因 */ }
    return { ok: false, id: key, state: 'open', woken: false, stage, reason: message };
  };

  // 6 派发：**只给 description + prompt**。`cwd` 由宿主工具自己填，我们给了反而是第二次猜。
  //
  // ⚠ **两种形状都要会**：v1.10 那次调用是二选一的（`archived/v1.10/src/host-creation-bridge.js:127`）：
  //   batch 分支 `{ calls: [{ id, name, arguments: JSON.stringify(args) }], agent, signal, toolSet? }`
  //   非 batch  `{ callId, rootCallId, parent, agent, name, arguments: args, signal }`
  //   差别是**致命的**（`calls[]` vs 平铺；`arguments` 是字符串 vs 对象），判定照抄 v1.10：
  //   `typeof tools?.selectExecutor === 'function'`。抄一半等于没抄——另一半决定这一半什么时候用。
  // 岗位卡的身份部分：只读库（扫描时已投影），**这里不做文件 IO**
  const card = seat.post_id ? loadPostBody(db, seat.post_id) : null;
  const contact = firstContactMessage({
    seatId, postId: seat.post_id, id: key, title: task.title, criteria: task.criteria, token,
    identity: card?.identity ?? null,
    rules: card?.rules ?? null,
  });
  // 判定也要抄：v1.10 是 `typeof tools?.selectExecutor === 'function'`
  const batchApi = typeof tools.selectExecutor === 'function';
  const callId = `mind-delegate-${randomUUID()}`;
  const dispatchArgs = {
    description: `${seatId} · ${task.title}`.slice(0, 200),
    prompt: contact.content[0].text,
  };

  let raw;
  try {
    raw = await tools.execute(batchApi
      ? {
        calls: [{ id: callId, name: 'subagent', arguments: JSON.stringify(dispatchArgs) }],
        agent: exec.agent,
        signal: exec.signal,
        ...(exec.toolSet !== undefined ? { toolSet: exec.toolSet } : {}),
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
    return fail('dispatch', `派发失败：${e?.message ?? e}`);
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
  const picked = pickChildSessionId(result?.value);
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

  /*
   * 7 会话 id **只能来自宿主返回值**（`pickChildSessionId` 按嵌套候选取第一个非空字符串）。
   *   拿得到就写；拿不到留 NULL + `last_error`，并按"已派发、未回"处理——**停在 `delegated`**：
   *   回 `open` 会抹掉"有人试过"，重派会第二次投进同一个地方。
   *   **绝不为了主路"看起来可用"去编一个 id**——那会让 `submit_auth` 的统计变成假话。
   */
  const childId = picked.id;
  if (childId) {
    db.prepare('UPDATE b_intents SET child_session_id = ? WHERE id = ?').run(childId, key);
  } else {
    db.prepare('UPDATE b_intents SET last_error = ? WHERE id = ?')
      .run('已派发；宿主未回传会话 id（已确认按 token 备路交卷）', key);
  }

  return {
    ok: true, id: key, state: 'delegated', woken: true,
    child: childId ? childId.slice(-8) : null,
  };
}

/**
 * 验收（关任务）。**这是 `submitted` 唯一的出口**。
 *
 * 没有它，三件事会互相锁死：`## 待处理` 的「⏳ 已交卷待验收」永远亮着没人能清、
 * `archiveSeat` 的闸（未结任务不许归档）会把这个席位**永久锁死**、任务走到 `submitted` 就没有下一跳。
 * **"让它可见"和"让它可处置"是同一件事的两半**——只做前半，得到的是一个关不掉的灯。
 *
 * 只接受 `state === 'submitted'`：其余状态要么还没交卷（`open`/`delegated`，该走 submit），
 * 要么已经结过（`done`/`abandoned`，重复验收会把结论覆盖掉）。
 *
 * **出口按状态给，不是一刀切**（状态机里最贵的是"某个状态没有出边"）：
 * | from | 允许的 verdict | 含义 |
 * |---|---|---|
 * | `submitted` | `done` / `abandoned` | 验收通过 / 打回 |
 * | `open` / `delegated` | 仅 `abandoned` | 放弃：没派出去 / 派出去没回（#397 明确接受的失败形态） |
 * | `done` / `abandoned` | 无（终态） | 拒，理由点名当前状态 |
 *
 * 判据一句话：**`done` 只能从 `submitted` 来**（没交卷不能说完成），
 * **`abandoned` 从任何非终态都能来**（放弃不需要理由充分）。
 * ⚠ 所以 `delegated`（派出去没人回）不会再把席位锁死——那是本设计里**最常见的**停滞态。
 *
 * ⚠ **现在任何会话都能关**：`b_intents` 里没有存"派发方会话"，所以没有"只有 Lead 能验收"的判据。
 * 这是一个**待收窄的口子**（要收窄得先加列），先记在这里，不假装已经收窄。
 *
 * **没有 `note` 参数**：收了不存就是假参数（`open` 的 `scope` 上已经定过这条）。
 * 交卷正文（`result`）是子代理的原话，验收不许覆盖它。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id?:string, verdict?:string, now?:number}} [input]
 * @returns {{ok:boolean, id:string, state?:string, closed_at?:number, reason?:string}}
 */
export function closeIntent(db, input = {}) {
  const key = String(input.id ?? '').trim();
  if (!key) throw new Error('intent close 需要 id');
  const verdict = String(input.verdict ?? '').trim();
  if (verdict !== 'done' && verdict !== 'abandoned') {
    throw new Error(`intent close 的 verdict 只能是 done / abandoned（收到 ${verdict || '空'}）`);
  }
  const now = input.now ?? Date.now();
  const row = db.prepare('SELECT state FROM b_intents WHERE id = ?').get(key);
  if (!row) return { ok: false, id: key, reason: `无此任务：${key}` };
  // **`done` 只能从 submitted 来**；**`abandoned` 从任何非终态都能来**。
  // 终态用补集写，不枚举——加新状态时不会静默把它当成"可以再关一次"。
  const terminal = row.state === 'done' || row.state === 'abandoned';
  if (terminal) {
    return { ok: false, id: key, state: row.state, reason: `任务 ${key} 当前状态是 ${row.state}（终态，不能再关）` };
  }
  if (verdict === 'done' && row.state !== 'submitted') {
    return { ok: false, id: key, state: row.state, reason: `任务 ${key} 当前状态是 ${row.state}，done 只能从 submitted 来（没交卷不能说完成）` };
  }
  // 交卷正文（`result`）是子代理的原话：验收只改状态与 `closed_at`，**不碰 result**。
  // 判据与写入同一句 WHERE：**非终态**都能走（不是只 submitted）——枚举法会和上面那条判据漂移。
  const r = db.prepare(`
    UPDATE b_intents SET state = ?, closed_at = ?
    WHERE id = ? AND state NOT IN ('done','abandoned')
  `).run(verdict, now, key);
  if (!r.changes) return { ok: false, id: key, reason: `任务 ${key} 的状态在判定与写入之间被改了（并发验收？），本次未写入` };
  return { ok: true, id: key, state: verdict, closed_at: now };
}
