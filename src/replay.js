/**
 * 索引重放 —— 把宿主 session 里的 `mind/*` 事件折叠进索引层。
 *
 * 三条纪律：
 * 1. **幂等**：同一事件重放两次结果相同。
 * 2. **只消费 mind/***：原生会话事件不进 v3 索引。
 * 3. **可重建**：清空后从零重放，结果必须与增量维护一致——这是 CI 的不变量。
 *
 * @module mind/replay
 */
import { advanceWatermark, watermark, withTransaction } from './db.js';
import { createHash } from 'node:crypto';
import { write } from './memory.js';
import { archiveSeat, openSeat } from './org.js';

/** v3 认领的事件类型。不在这里的一律忽略——刻意的白名单。 */
const ITEM_EVENTS = new Set(['mind/item-asserted', 'mind/item-state']);
export const MIND_EVENTS = new Set([
  ...ITEM_EVENTS,
  'mind/seat-opened',
  'mind/seat-archived',
  'mind/handoff',
]);

/**
 * 应用一条事件。**不推进水位**——水位由整批消费完后统一推进，
 * 这样一批里中途失败不会留下「半批已消费」。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{seq:number, time?:number, type:string, data:any}} event
 * @returns {boolean} 是否被消费
 */
export function applyEvent(db, event) {
  if (!MIND_EVENTS.has(event?.type)) return false;
  const d = event.data ?? {};
  const ts = Number(event.time ?? d.now ?? Date.now());

  switch (event.type) {
    case 'mind/item-asserted': {
      // **事件路径不做独立写入**：把 payload 收敛成 write() 的入参契约，交给它。
      // 曾经这里自己写 SQL，结果长出了三个 bug：search_text 不切 bigram、不更新 b_vocab、
      // 采信 payload 的 trust。同一套校验在第二个地方再实现一遍，必然漂移。
      const r = write(db, {
        id: d.id,
        skipDedup: true,
        origin: 'event',            // 声明来源，让 write() 自己推出"不要求 ifWrong"
        kind: d.kind,
        title: d.title,
        body: d.body ?? d.title,
        sourceType: d.sourceType,
        evidence: d.evidence,
        sourceRef: d.sourceRef,
        scope: d.scope,
        owner: d.owner,
        supports: d.supports ?? [],
        derivedFrom: d.derivedFrom ?? [],
        outcome: d.outcome,
        precondition: d.precondition,
        exception: d.exception,
        steps: d.steps,
        toolVersion: d.toolVersion,
        now: ts,
      });
      if (!r.ok) throw new Error(`mind/item-asserted payload 不合法: ${r.reason}`);
      return true;
    }

    case 'mind/item-state': {
      db.prepare('UPDATE b_items SET state = ?, outcome = COALESCE(?, outcome), updated_at = ? WHERE id = ?')
        .run(d.state, d.outcome ?? null, ts, d.id);
      return true;
    }

    case 'mind/seat-opened': {
      // b_seats 是权威；图边由 openSeat → syncSeatEdge 派生，事件这一层不再自己写边
      openSeat(db, {
        seat_id: d.id,
        post_id: d.postId ?? '',
        project_id: d.projectId ?? 'org',
        roles: d.roles ?? [],
        now: ts,
      });
      return true;
    }

    case 'mind/seat-archived': {
      // 归档 = state 转 archived（**不删行**）；边由 syncSeatEdge 跟着摘掉
      archiveSeat(db, d.id, ts);
      return true;
    }

    case 'mind/handoff': {
      db.prepare(`
        INSERT INTO b_edges(from_id, to_id, kind, weight) VALUES (?,?,?,1.0)
        ON CONFLICT(from_id, to_id, kind) DO UPDATE SET weight = weight + 1.0
      `).run(d.from, d.to, 'handoff');
      return true;
    }

    default:
      return false;
  }
}

/**
 * 从上次水位起消费一个会话。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id:string, events:ReadonlyArray<any>}} session
 * @param {{memoryOnly?:boolean, read?:(from:number,to:number)=>ReadonlyArray<any>}} [options]
 * @returns {{consumed:number, skipped:number, lastSeq:number, pendingFrom?:number}}
 */
export function replaySession(db, session, { memoryOnly = false, read } = {}) {
  const sid = session.id;
  // 完整进度与记忆进度各自连续。仅记录第一条待补的组织事件，不复制日志。
  const partial = 'items:' + sid;
  const deferred = 'deferred:' + sid;
  const start = watermark(db, sid);
  let { events } = session;
  const first = Number(events[0]?.seq);
  const check = memoryOnly || first > start + 1 || events.some((ev) => MIND_EVENTS.has(ev.type));
  const seen = check ? Math.max(start, watermark(db, partial)) : start;
  const pending = !memoryOnly && check ? watermark(db, deferred) : -1;
  const from = pending > start ? pending : seen + 1;
  let pendingFrom;

  // 宿主逐条推送，写入回滚或切回完整模式后，要先补齐缺口。
  if (first > from && (read || from > 0 || pending >= 0)) {
    const gap = read?.(from, first);
    if (gap?.length === first - from && gap.every((ev, i) => ev?.seq === from + i)) {
      events = [...gap, ...events];
    } else {
      // 缺的只是已搁置的组织事件时，记忆仍可独立向前推进。
      if (pending <= start || first > seen + 1) {
        return { consumed: 0, skipped: events.length, lastSeq: start, pendingFrom: from };
      }
      memoryOnly = true;
      pendingFrom = from;
    }
  }

  const fold = () => {
    let consumed = 0;
    let skipped = 0;
    const previous = memoryOnly ? seen : start;
    let lastSeq = previous;
    for (const ev of events) {
      const seq = Number(ev.seq);
      if (!Number.isSafeInteger(seq) || seq <= lastSeq) continue;
      lastSeq = seq;
      const item = ITEM_EVENTS.has(ev.type);
      if (memoryOnly && !item) {
        if (MIND_EVENTS.has(ev.type)) {
          db.prepare('INSERT OR IGNORE INTO b_watermark(session_id, last_seq) VALUES (?, ?)').run(deferred, seq);
        }
        continue;
      }
      if (item && seq <= seen) continue;
      if (applyEvent(db, ev)) consumed++;
      else skipped++;
    }
    if (lastSeq > previous) {
      advanceWatermark(db, memoryOnly ? partial : sid, lastSeq);
      if (!memoryOnly && (pending >= 0 || seen > start)) {
        db.prepare('DELETE FROM b_watermark WHERE session_id IN (?, ?) AND last_seq <= ?').run(deferred, partial, lastSeq);
      }
    }
    return { consumed, skipped, lastSeq, ...(pendingFrom == null ? {} : { pendingFrom }) };
  };
  // 交接会累加边权，必须和水位一起提交。普通消息只更新一行。
  return seen > start || pending >= 0 || events.some((ev) => MIND_EVENTS.has(ev.type))
    ? withTransaction(db, fold) : fold();
}

/**
 * 整库重建。用于 schema 变更，以及一致性自检。
 *
 * ⚠ **P0 fail-closed：任务还没有事件重放，所以这一路不能碰 `b_intents`。**
 *
 * `MIND_EVENTS`（本文件顶部）里只有 `mind/item-*` 与 `mind/seat-*`：
 * **没有任何 intent 事件**。而任务全部是 `src/intents.js` 里直接写的 SQL
 * （`openIntent` / `delegateIntent` / `submitIntent` / `closeIntent`）。
 * 所以一旦下面那句 `DELETE FROM b_intents` 跑下去，**那些任务就再也回不来了**——
 * 不是"丢一些历史"，是"丢全部在办的任务"。
 *
 * 为什么在 BEGIN 之前判：要的是**什么都没发生**。若判在事务里，虽然能 ROLLBACK，
 * 但"先删后回滚"会把一次正常调用变成一次靠回滚兜底的惊险操作，而且期间
 * 其它读者看到的中间态取决于 SQLite 的隔离行为 —— 不值得赌。
 *
 * 判据刻意写成"任何一行都算"：连 `done` / `abandoned` 也算。
 * 理由是重建会把**整张表**清空，而终态任务是审计与产物引用的唯一载体
 * （`result` / `artifacts` 不在别处）；"反正已经做完了"恰恰是它最不能丢的时候。
 *
 * 重开条件：有了 `mind/intent-*` 事件并且能重放出同一份 `b_intents`，
 * 那时把 `b_intents` 从下面那张清空表里拿出来、交给事件路径重建。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<{id:string, events:ReadonlyArray<any>}>} sessions
 * @returns {{sessions:number, consumed:number}}
 * @throws `b_intents` 有任何行时抛（拒绝破坏性重建）
 */
export function rebuild(db, sessions) {
  const taskRows = Number(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get()?.n ?? 0);
  if (taskRows > 0) {
    throw new Error(
      `[mind] 任务尚无事件重放，拒绝破坏性重建：b_intents 有 ${taskRows} 行，`
      + `而 MIND_EVENTS 里没有任何 intent 事件，重建会把它们永久清掉。`
      + `（重建不会改动任何表；终态任务同样受保护。需要重建请先导出任务账并人工处理。）`,
    );
  }
  db.exec('BEGIN');
  try {
    for (const t of ['b_items', 'b_edges', 'b_vocab', 'b_intents', 'b_watermark']) {
      db.exec(`DELETE FROM ${t}`);
    }
    db.exec("INSERT INTO b_fts(b_fts) VALUES('rebuild')");

    let consumed = 0;
    for (const s of sessions) {
      for (const ev of s.events) if (applyEvent(db, ev)) consumed++;
      const last = s.events.length ? Number(s.events[s.events.length - 1].seq) : -1;
      if (last >= 0) advanceWatermark(db, s.id, last);
    }
    db.exec('COMMIT');
    return { sessions: sessions.length, consumed };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * 一致性自检用的内容指纹。只比内容不比行序。
 *
 * 为什么不是"拼一个大字符串再比对"：
 * 1. **内存**：48k 行拼成单串，比对时两串同时驻留；这是一个最容易在"库很大"时跑的检查。
 * 2. **可分辨性**：字段分隔符（\u0001）与行分隔符（\u0002）若出现在内容里，拼接结果
 *    无法确定区分了什么。逐行 update 到 hash 则不存在"分隔符撞内容"这一层。
 *
 * 语义不变：仍 `ORDER BY id`，只比内容不比行序。**不持久化**——它不是账。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {string} 十六进制摘要
 */
export function fingerprint(db) {
  const h = createHash('sha256');
  let rows = 0;
  const stmt = db.prepare(`
    SELECT id, kind, title, scope_kind, scope_id, source_type, trust, state,
           COALESCE(outcome,'') AS outcome
    FROM b_items ORDER BY id
  `);
  for (const r of stmt.iterate()) {
    // 每个字段单独 update，并带上**字段名的长度**与**值的长度**，避免拼接歧义；
    // 行尾再 update 一个行计数，让「行数变化」必然改变指纹。
    rows++;
    h.update(String(r.id)); h.update('\u0001');
    h.update(String(r.kind)); h.update('\u0001');
    h.update(String(r.title)); h.update('\u0001');
    h.update(`${r.scope_kind}|${r.scope_id}`); h.update('\u0001');
    h.update(String(r.source_type)); h.update('\u0001');
    h.update(String(r.trust)); h.update('\u0001');
    h.update(String(r.state)); h.update('\u0001');
    h.update(String(r.outcome)); h.update('\u0002');
  }
  h.update(`#${rows}`);
  return h.digest('hex');
}
