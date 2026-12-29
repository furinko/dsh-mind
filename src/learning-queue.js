/**
 * 在宿主进程内处理有新增事实的工作。领取和登记批次在一个短事务中完成；
 * 调用模型时不持锁，写回须再次核对批次身份、租约与新增的负反馈。
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from './db.js';
import { learningConfig } from './learning-policy.js';
import { reviewSample } from './learning-sample.js';
import { workMaterial } from './work-events.js';
import { addLesson, cleanLesson, comparableLessons } from './lessons.js';
import { getRoot, visibleExtensions } from './lesson-links.js';

const MINUTE = 60_000;
const DEADLINE = 90_000;
const LEASE = 3 * MINUTE;
const BACKOFF = 10 * MINUTE;
// 缺口本身不是工作材料。正常执行中的进展留给原执行者，自动任务只补查已释放的材料。
const pending = "reviewed_at IS NULL AND run_id IS NULL AND kind<>'review_due'";
const released = `(execution_key IS NULL OR kind NOT IN ('checkpoint','tool_error','tool_ok') OR
  NOT EXISTS (SELECT 1 FROM b_intents i WHERE i.id=b_learning_events.intent_id
    AND i.state='delegated' AND i.child_session_id IS NOT NULL AND i.last_error IS NULL)
  OR EXISTS (SELECT 1 FROM b_learning_events e WHERE e.intent_id=b_learning_events.intent_id
    AND e.attempt=b_learning_events.attempt AND e.execution_key=b_learning_events.execution_key AND e.kind='interrupted'))`;
const same = 'intent_id=? AND attempt=? AND project_id=? AND post_id=? AND seat_id=?';
const argsOf = e => [e.intent_id, e.attempt, e.project_id, e.post_id, e.seat_id];
const summaries = ['note', 'result', 'verdictNote', 'feedback'];

export function dailyUsage(db, now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return db.prepare('SELECT count(*) AS n FROM b_learning_runs WHERE started_at>=?').get(+start).n;
}

function release(db, id, state, error, now) {
  const changed = db.prepare(`UPDATE b_learning_runs SET status=?,error=?,finished_at=? WHERE id=? AND status='running'`)
    .run(state, error, now, id).changes;
  if (!changed) return;
  const failed = state === 'failed';
  db.prepare(`UPDATE b_learning_events SET run_id=NULL,tries=MAX(0,tries-?),
    eligible_at=? + MIN(tries,6)*? WHERE run_id=? AND reviewed_at IS NULL`)
    .run(+!failed, now, failed ? BACKOFF : 0, id);
}

function expire(db, now) {
  for (const row of db.prepare("SELECT id FROM b_learning_runs WHERE status='running' AND lease_until<=?").all(now)) {
    release(db, row.id, 'expired', '上次整理中断，工作记录已重新排队', now);
  }
}

// 看板可以追溯完整交付，整理模型只取本次事件新增的依据。
// 唯一的回看机会是先前交卷已回顾但没有形成候选，后来又通过了正式验收。
function reviewMaterial(db, event) {
  const record = workMaterial(db, event);
  if (!record?.result || event.kind === 'submit') return record;
  if (event.kind === 'done') {
    const revisit = db.prepare(`SELECT 1 FROM b_learning_events WHERE ${same}
      AND kind='submit' AND outcome='reviewed'
      AND NOT EXISTS (SELECT 1 FROM b_lessons l JOIN b_learning_events e ON e.id=l.source_event
        WHERE e.intent_id=? AND e.attempt=? AND e.seat_id=?)`)
      .get(...argsOf(event), event.intent_id, event.attempt, event.seat_id);
    if (revisit) return record;
  }
  delete record.result;
  return record;
}

function nextBatch(db, now, manual) {
  // 仅测试状态或中断信息无法推出可靠经验，等进度说明、交付或反馈到达再合批。
  // 多次失败只隔离出错的记录，同单后续交付仍能整理。
  const available = manual ? pending : pending + ' AND tries<3 AND ' + released;
  const first = db.prepare(`SELECT intent_id,attempt,project_id,post_id,seat_id
    FROM b_learning_events WHERE ${available}
    GROUP BY intent_id,attempt,project_id,post_id,seat_id
    HAVING MAX(kind IN ('checkpoint','submit','feedback','rejected','done'))=1
      AND (? OR (MAX(eligible_at)<=? AND
        (MAX(created_at)<=? OR COUNT(*)>=12 OR MIN(created_at)<=?)))
    ORDER BY MAX(tries) ${manual ? 'DESC' : 'ASC'},MIN(id) LIMIT 1`)
    .get(+manual, now, now - 5 * MINUTE, now - 60 * MINUTE);
  if (!first) return null;
  // 交付和审核晚于执行事件。优先保留有正文的新事实，过长批次留下一组给下一轮。
  const rows = db.prepare(`SELECT * FROM b_learning_events WHERE ${available} AND ${same}
    ORDER BY (kind IN ('feedback','rejected')) DESC,id`)
    .all(...argsOf(first));
  const lastSeen = db.prepare(`SELECT MAX(id) AS n FROM b_learning_events WHERE ${same}`).get(...argsOf(first)).n;
  const records = [], events = [];
  let size = 2;
  for (const row of rows) {
    const record = ['tool_ok','tool_error','interrupted'].includes(row.kind) ? null : reviewMaterial(db, row);
    if (record && summaries.some(field => record[field])) {
      size += Buffer.byteLength(JSON.stringify(record)) + 1;
      if (size > 14000 || records.length >= 10) break;
      records.push(record);
    }
    events.push(row);
  }
  records.sort((a, b) => a.id - b.id);
  const signals = events.filter(e => ['tool_ok','tool_error','interrupted'].includes(e.kind));
  if (signals.length) records.unshift({
    signals: signals.length, recent: signals.slice(-12).map(e => [e.kind, e.detail]),
  });
  return { events, records, lastSeen, meaningful: records.some(r => r.id) };
}

// 同一次请求中的只读对照。不能用旧卡充当新事实，也不把其他成员的工单、反馈或来源发给模型。
function comparisons(db, { events, records }) {
  const known = [], versions = new Map();
  const query = records.flatMap(r => [...summaries.map(field => r[field]), r.task]).filter(Boolean).join(' ');
  for (const row of comparableLessons(db, events[0], query)) {
    let entry;
    try {
      entry = { id: row.id, ...cleanLesson(row) };
      const extensions = visibleExtensions(db, row.id, row.project_id, null).map(cleanLesson);
      if (extensions.length) entry.extensions = extensions;
    } catch { continue; }
    if (Buffer.byteLength(JSON.stringify({ records, known: [...known, entry] })) > 16384) delete entry.extensions;
    if (Buffer.byteLength(JSON.stringify({ records, known: [...known, entry] })) > 16384) continue;
    known.push(entry);
    versions.set(row.id, row.updated_at);
  }
  return { known, versions };
}

function claim(db, model, now, manual) {
  return withTransaction(db, () => {
    expire(db, now);
    const settings = learningConfig(db);
    if (!manual && !settings.enabled) return { skipped: '已暂停自动整理' };
    if (db.prepare("SELECT 1 FROM b_learning_runs WHERE status='running'").get()) return { skipped: '已有一批正在整理' };
    const batch = nextBatch(db, now, manual);
    if (!batch) return { skipped: '暂无可以整理的新摘要' };
    if (!batch.meaningful) {
      const mark = db.prepare("UPDATE b_learning_events SET reviewed_at=?,outcome='no_material' WHERE id=?");
      for (const row of batch.events) mark.run(now, row.id);
      return { progressed: true, skipped: '没有可用的新工作摘要，未调用模型' };
    }
    const { provider, model: name } = settings.model ? settings : model.preferred?.() ?? {};
    if (!model.routes().some(r => r.provider === provider && r.model === name)) {
      return { skipped: '请选择可用的 DSH 模型，待整理记录已保留' };
    }
    const id = randomUUID();
    db.prepare(`INSERT INTO b_learning_runs(id,started_at,lease_until,status,model,event_count)
      VALUES(?,?,?,'running',?,?)`).run(id, now, now + LEASE, provider + '/' + name, batch.events.length);
    const lock = db.prepare(`UPDATE b_learning_events SET run_id=?,tries=tries+1 WHERE id=? AND ${pending}`);
    for (const event of batch.events) {
      if (!lock.run(id, event.id).changes) throw new Error('claim');
    }
    return { ...batch, ...comparisons(db, batch), id, provider, model: name };
  });
}

function finish(db, batch, result, now) {
  return withTransaction(db, () => {
    const live = db.prepare(`SELECT 1 FROM b_learning_runs WHERE id=? AND status='running' AND lease_until>?`)
      .get(batch.id, now);
    if (!live) throw new Error('expired');
    if (db.prepare('SELECT count(*) n FROM b_learning_events WHERE run_id=? AND reviewed_at IS NULL')
      .get(batch.id).n !== batch.events.length) throw new Error('changed');
    if (!Array.isArray(result?.lessons) || result.lessons.length > 2) throw new Error('format');
    let count = 0, linked = 0;
    const stale = db.prepare(`SELECT 1 FROM b_learning_events WHERE ${same}
      AND id>? AND kind IN ('rejected','feedback')`).get(...argsOf(batch.events[0]), batch.lastSeen);
    if (stale) throw new Error('changed');
    // 所有引用一起校验，避免第一条补充更新主卡后误拒同一批的第二条。
    const sources = result.lessons.map(lesson => {
      const source = batch.events.find(r => r.id === lesson?.event);
      const record = batch.records.find(r => r.id === lesson?.event);
      const basis = lesson?.basis;
      if (!source || !record || typeof basis !== 'string' || basis.trim().length < 4 || basis.length > 48 ||
          !summaries.some(field => record[field]?.includes(basis))) throw new Error('evidence');
      if (lesson.related_id != null || lesson.relation != null) {
        if (!batch.versions.has(lesson.related_id) || !['same','extension'].includes(lesson.relation)) {
          throw new Error('evidence');
        }
        const target = getRoot(db, lesson.related_id, source);
        if (target?.updated_at !== batch.versions.get(lesson.related_id)) throw new Error('changed');
      }
      return source;
    });
    for (const [i, lesson] of result.lessons.entries()) {
      const saved = addLesson(db, sources[i], lesson, now, 'review');
      if (saved.created) count++;
      if (saved.linkedId) linked++;
    }
    // 找到已有经验也算完成整理。只有确实没有候选的交卷才可能在首次验收后再看一次。
    const outcome = count ? 'learned' : result.lessons.length ? 'matched' : 'reviewed';
    const changed = db.prepare(`UPDATE b_learning_events SET reviewed_at=?,outcome=?
      WHERE run_id=? AND reviewed_at IS NULL`)
      .run(now, outcome, batch.id).changes;
    if (changed !== batch.events.length) throw new Error('expired');
    db.prepare("UPDATE b_learning_runs SET status='done',finished_at=?,lesson_count=?,linked_count=? WHERE id=?")
      .run(now, count, linked, batch.id);
    return { ok: true, reviewed: changed, added: count, linked };
  });
}

const errors = {
  route: '模型不可用，请检查 DSH 配置', oversize: '输入超过整理上限', format: '模型未返回合规的候选',
  incomplete: '模型回复未完整结束', evidence: '来源或原文依据无法核对', changed: '成员已回顾、出现新的反馈或对照经验已变化，仅保留仍待处理的记录',
  expired: '批次超时，记录已保留',
};

export function createLearningQueue(db, model, { now = Date.now, signal, log = () => {} } = {}) {
  let active, timer, controller;
  let stopped = false;
  function sample() {
    if (active || stopped || signal?.aborted || db.prepare("SELECT 1 FROM b_learning_runs WHERE status='running' AND lease_until>?").get(now())) {
      return Promise.resolve({ ok: false, reason: '正在整理或宿主正在关闭，请稍后试跑' });
    }
    const config = learningConfig(db);
    const route = config.model ? config : model.preferred?.();
    if (!route || !model.routes().some(r => r.provider === route.provider && r.model === route.model)) {
      return Promise.resolve({ ok: false, reason: '请先选择可用的整理模型' });
    }
    controller = new AbortController();
    const abort = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    active = reviewSample({ ...route, sharing: config.sharing }, memory =>
      createLearningQueue(memory, model, { signal: abort }).run(true))
      .finally(() => { active = null; controller = null; });
    return active;
  }
  function run(manual = false) {
    if (stopped || signal?.aborted || active) return Promise.resolve({ ok: false, reason: '回顾已在运行或宿主正在关闭' });
    const batch = claim(db, model, now(), manual);
    if (!batch.id) return Promise.resolve({ ok: false, reason: batch.skipped, progressed: batch.progressed });
    controller = new AbortController();
    const deadline = AbortSignal.timeout(DEADLINE);
    const abort = AbortSignal.any([controller.signal, deadline, ...(signal ? [signal] : [])]);
    active = (async () => {
      try {
        const request = model.review({ provider: batch.provider, model: batch.model,
          records: batch.records, known: batch.known, signal: abort });
        const result = await Promise.race([request, new Promise((_, reject) => {
          abort.addEventListener('abort', () => reject(new Error('abort')), { once: true });
          abort.throwIfAborted();
        })]);
        abort.throwIfAborted();
        return finish(db, batch, result, now());
      } catch (error) {
        const cancelled = abort.aborted && !deadline.aborted;
        const reason = cancelled ? '整理暂停，工作记录已保留' : deadline.aborted ? '模型调用超时'
          : Object.hasOwn(errors, error?.message) ? errors[error.message] : '整理失败，原始记录已保留';
        const interrupted = cancelled || error?.message === 'changed';
        withTransaction(db, () => release(db, batch.id, interrupted ? 'cancelled' : 'failed', reason, now()));
        return { ok: false, reason };
      }
    })().finally(() => { active = null; controller = null; });
    return active;
  }
  function tick() {
    if (stopped || active || signal?.aborted) return;
    try {
      if (!learningConfig(db).enabled) return;
      run().then(result => {
        // 有工作就串行继续，给暂停、关停和其他宿主事件留出处理机会。
        if (!stopped && (result.ok || result.progressed)) setImmediate(tick).unref?.();
      }).catch(() => log('后台回顾失败，待办已保留'));
    } catch { log('后台回顾未能启动'); }
  }
  function stop() {
    stopped = true;
    clearInterval(timer);
    controller?.abort();
    return active;
  }
  return {
    start() {
      if (stopped || timer || signal?.aborted) return;
      withTransaction(db, () => expire(db, now()));
      timer = setInterval(tick, MINUTE);
      timer.unref?.();
    },
    run, sample, stop,
    pause: () => controller?.abort(),
    routes: model.routes,
    preferred: () => model.preferred?.() ?? null,
  };
}
