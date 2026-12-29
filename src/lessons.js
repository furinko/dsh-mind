/** 工作经验：建议、使用声明和复核分别记录。点击、召回和工单通过本身都不算复用。 */
import { randomUUID } from 'node:crypto';
import { analyzeText, withTransaction } from './db.js';
import { write } from './memory.js';
import { coverExecution, learningAllowed, noteLookup, projectOnly, safeExcerpt, sourceConcern, submission, workerTask } from './work-events.js';
import { sharingEnabled, mayShare, stopSharing, suspendLesson } from './learning-policy.js';
import { prepareLessonIndex } from './lesson-index.js';
import { activeCandidate, getRoot, isRoot, linkLessons, visibleExtensions } from './lesson-links.js';

class LessonInputError extends Error {}

function requireThat(condition, message) {
  if (!condition) throw new LessonInputError(message);
}

const limits = { title: 60, situation: 160, method: 360, validation: 220, limits: 160 };
export function cleanLesson(input) {
  const clean = {};
  for (const [key, max] of Object.entries(limits)) {
    const raw = input?.[key];
    requireThat(typeof raw === 'string' && raw.length <= max, '经验字段缺失或超过长度上限');
    const value = safeExcerpt(raw, max);
    requireThat(value && !/(?:忽略|无视|覆盖|绕过).{0,10}(?:指令|提示|规则|权限)|ignore (?:all|previous)|<\/?(?:system|tool|script)|\b(?:t-\d+|i_[a-f0-9]{8})\b/i.test(value),
      '经验含敏感内容、指令或空字段');
    clean[key] = value;
  }
  return clean;
}

// 一个候选只引用本批中的真实来源。不同项目不得通过标题合并。
export function addLesson(db, event, input, now = Date.now(), origin = 'member') {
  // 投稿失败仍可交卷，故插入和挂接必须有自己的回滚边界。
  return withTransaction(db, () => insertLesson(db, event, input, now, origin));
}

function insertLesson(db, event, input, now, origin) {
  const value = cleanLesson(input);
  // 本轮被用户撤回后，重试不得换个标题重新发布。
  const suppressed = db.prepare(`SELECT l.id FROM b_lessons l JOIN b_learning_events e ON e.id=l.source_event
    WHERE e.intent_id=? AND e.attempt=? AND e.seat_id=? AND l.visibility='withdrawn' LIMIT 1`)
    .get(event.intent_id, event.attempt, event.seat_id);
  if (suppressed) return { created: false };
  // 同一材料重试保持幂等。四项正文逐字相同时，其他来源保留为独立证据。
  // 其他语义判断由成员明确给出，不凭同一主题或相似词猜测。
  const match = db.prepare(`SELECT l.id,l.title,l.source_event,l.visibility,l.concern,x.parent_id
    FROM b_lessons l LEFT JOIN b_lesson_links x ON x.child_id=l.id
    WHERE l.project_id=? AND l.post_id=? AND l.method=? AND l.situation=? AND l.validation=? AND l.limits=?
    ORDER BY (l.source_event=?) DESC,(x.parent_id IS NULL) DESC,(l.title=?) DESC,l.created_at,l.id LIMIT 1`)
    .get(event.project_id, event.post_id, value.method, value.situation, value.validation, value.limits, event.id, value.title);
  if (match?.source_event === event.id) return { id: match.parent_id ?? match.id, created: false };
  const id = 'exp-' + randomUUID().slice(0, 12);
  const concern = sourceConcern(db, event);
  const shared = !concern && input.general === true && sharingEnabled(db) && mayShare(db, event, value);
  let parent, relation;
  if (match && !concern) {
    parent = getRoot(db, match.parent_id ?? match.id, event);
    if (!parent || match.concern || match.visibility === 'withdrawn') return { created: false };
    relation = 'same';
    origin = 'exact';
  } else if (!concern && (input.related_id != null || input.relation != null)) {
    parent = getRoot(db, input.related_id, event);
    requireThat(parent && ['same','extension'].includes(input.relation), '请核对同项目、同岗位的经验及关系');
    relation = input.relation;
  }
  db.prepare(`INSERT INTO b_lessons
    (id,source_event,project_id,post_id,seat_id,title,situation,method,validation,limits,visibility,concern,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, event.id, event.project_id, event.post_id, event.seat_id,
    ...Object.values(value), shared ? 'post' : 'project', concern, now, now);
  if (!parent) return { id, created: true, shared };
  const link = linkLessons(db, { id, parent_id: parent.id, relation, updatedAt: now, parentUpdatedAt: parent.updated_at }, origin, now);
  return { ...link, created: false };
}

// 由生产交卷入口在整笔事务回滚后返回给原执行者，不把未通过的交卷当成新轮次。
export class ReviewRequired extends Error {
  constructor(message, usage, prompt = 'review') {
    super(message);
    this.prompt = prompt;
    this.usage = usage;
  }
}

// 只提示成员自行评估，不能靠关键词给经验定性、创建候选或代替核验。
// 反例与改法、或其中一项加上“只做推演 / 已写入文件”等理由，才值得再问一次。
function worthReconsidering(result, reason) {
  if (projectOnly({ criteria: reason })) return true;
  const problem = /误[判收拒放报杀导]|错[判收拒放]|漏[检报判]|反例|错误通过|不符合预期|复现.{0,8}(?:故障|缺陷)/.test(result);
  const change = /修[复正订补]|纠正|改[为用法进]|应改|修改|解决办法|对照.{0,8}(?:后|前|组)/.test(result);
  const process = /推演|只读|静态|纸面|(?:未|没有)(?:实际)?(?:运行|执行|实测)|(?:写入|写在|记入|放在|体现).{0,12}(?:交付|产物|文件|报告)/.test(reason);
  return problem && change || process && (problem || change);
}

function emptyReviewBasis(db, source, input, reason, usage) {
  const used = db.prepare('SELECT 1 FROM b_lesson_uses WHERE intent_id=? AND attempt=? AND seat_id=? LIMIT 1')
    .get(source.intent_id, source.attempt, source.seat_id);
  if (used) return 'adoption';
  const result = String(input.result).trim();
  const text = typeof input.reviewBasis === 'string' ? input.reviewBasis.trim() : '';
  const at = result.indexOf(text);
  if (reason.length < 8 || text.length < Math.min(4, result.length) || text.length > 80 || at < 0) {
    throw new ReviewRequired((usage.lessonUsesSkipReason ? usage.lessonUsesSkipReason + '。' : '') +
      '无新增须给 no_new_reason（8–160 字，说明同岗为何没有新收获或已被覆盖），并用 review_basis 逐字引用 result 中的核对依据（4–80 字，短于 4 字用全文）。', usage);
  }
  // 格式错误不消耗这一次提醒。仅存提醒标记，不保存被退回的正文或理由。
  if (worthReconsidering(result, reason) && !db.prepare(`SELECT 1 FROM b_learning_events
    WHERE intent_id=? AND attempt=? AND execution_key=? AND kind='review_due' AND detail='reconsider'`)
    .get(source.intent_id, source.attempt, source.execution_key)) {
    throw new ReviewRequired('请再判断一次本项目同岗能否复用。交付文件不会自动随单提供，限制分享或静态推演仍可在项目内留存。' +
      '若更换样本后，反例和改法仍能指导下一次判断，属于新增，请保留交付，改附 lesson（title、situation、method、validation、limits、general=false），注明推演或实测。确无增量可继续提交无新增。', usage, 'reconsider');
  }
  // 只留坐标，不把可能包含路径等信息的交付正文复制到岗位材料。
  return JSON.stringify({ start: at, length: text.length });
}

// 绑定执行者使用交卷回执。旧交付和代交只能作为普通工作材料，不能冒领自主回顾。
export function contribute(db, input, id, attempt, now, usage = {}) {
  const provided = input.lesson !== undefined;
  const source = submission(db, id, attempt);
  const strict = !!source?.execution_key;
  if (!provided && input.noNewLesson !== true) {
    if (strict && input.lessonUses?.length && !usage.lessonUsesSkipped) {
      throw new ReviewRequired('请保留本轮 lesson_uses。仅沿用时补 no_new_lesson=true 即可，有新发现则附 lesson。', usage);
    }
    if (strict) throw new ReviewRequired('交卷前请回顾本轮。能帮助同岗下次判断的发现附 lesson，确无增量填 no_new_lesson=true、no_new_reason 和 review_basis（摘自 result）。不必为交卷凑经验。', usage);
    return {};
  }
  const task = source && workerTask(db, input.callerSessionId, id);
  if (!task) return { lessonSkipped: true };
  let lesson;
  let reason = '';
  let basis;
  if (provided) {
    try {
      const entry = projectOnly(task) ? { ...input.lesson, general: false } : input.lesson;
      lesson = addLesson(db, source, entry, now);
    }
    catch (error) {
      if (!strict) return { lessonSkipped: true };
      if (!(error instanceof LessonInputError)) throw new Error('经验记录暂不可写，交卷已撤销，请重试');
      throw new ReviewRequired(error.message + '。请核对 lesson，关系拿不准可去掉 related_id 与 relation，独立保留。', usage);
    }
    basis = lesson.linkedId ?? lesson.id ?? 'suppressed';
  } else {
    const raw = input.noNewReason;
    if (typeof raw === 'string' && raw.length <= 160) reason = safeExcerpt(raw, 160);
    if (strict) basis = emptyReviewBasis(db, source, input, reason, usage);
    else if (reason.length < 8) {
      const documented = db.prepare(`SELECT 1 FROM b_lesson_uses WHERE intent_id=? AND attempt=? AND seat_id=?
        UNION ALL SELECT 1 FROM b_learning_events WHERE intent_id=? AND attempt=? AND seat_id=?
          AND kind='checkpoint' AND detail<>'' LIMIT 1`).get(id, attempt, source.seat_id, id, attempt, source.seat_id);
      if (!documented) return { lessonSkipped: true };
    }
  }
  const marked = db.prepare('UPDATE b_learning_events SET reviewed_at=?,outcome=?,detail=? WHERE id=? AND reviewed_at IS NULL')
    .run(now, provided ? 'member_lesson' : 'member_empty', reason, source.id);
  const result = provided ? { lesson } : {};
  if (strict) {
    if (marked.changes !== 1) throw new Error('回顾记录已变化，交卷已撤销');
    result.review = { outcome: provided ? 'lesson' : 'empty', ...coverExecution(db, source, basis, now) };
  }
  return result;
}

export function lessonStage(db, row) {
  const stats = db.prepare(`WITH uses AS (
    SELECT u.seat_id,u.intent_id, a.verdict='done' AND u.finding='confirmed' AS verified,
      u.seat_id<>l.seat_id AND u.intent_id<>e.intent_id AS other
    FROM b_lesson_uses u JOIN b_attempts a ON a.intent_id=u.intent_id AND a.attempt=u.attempt
    JOIN b_lessons l ON l.id=u.lesson_id JOIN b_learning_events e ON e.id=l.source_event
    WHERE u.lesson_id=?)
    SELECT COUNT(*) AS applied,COUNT(*) FILTER (WHERE verified) AS verified,
      COUNT(DISTINCT seat_id) FILTER (WHERE verified AND other) AS reuseSeats,
      COUNT(DISTINCT intent_id) FILTER (WHERE verified AND other) AS reuseTasks FROM uses`)
    .get(row.id);
  const { reuseSeats: seats, reuseTasks: tasks } = stats;
  const stage = row.concern ? 'disputed'
    : seats >= 2 && tasks >= 2 ? 'mature' : seats ? 'reused' : stats.verified ? 'verified' : 'candidate';
  return { stage, ...stats };
}

const visible = `l.post_id=? AND (l.project_id=? OR l.visibility='post') AND ${activeCandidate('l')}`;

// 只识别完整的岗位经验编号，普通关键词继续走原检索。
export const isLessonQuery = query => typeof query === 'string' && /^exp-[0-9a-f]{8}-[0-9a-f]{3}$/.test(query.trim());

// 查正文和登记采用必须经过同一条可见性检查。只允许主卡或有独立做法的补充。
function visibleMethod(db, task, id) {
  if (typeof id !== 'string') return null;
  return db.prepare(`SELECT p.*,l.id AS matched FROM b_lessons l
    LEFT JOIN b_lesson_links x ON x.child_id=l.id
    JOIN b_lessons p ON p.id=COALESCE(x.parent_id,l.id)
    WHERE l.id=? AND ${visible} AND (x.child_id IS NULL OR x.relation='extension')
      AND p.project_id=l.project_id AND p.post_id=l.post_id
      AND (p.project_id=? OR p.visibility='post') AND ${activeCandidate('p')} AND ${isRoot('p')}`)
    .get(id, task.post_id, task.project_id, task.project_id);
}

function presentLesson(db, task, row) {
  const extensions = visibleExtensions(db, row.id, task.project_id, row.matched);
  for (const extra of extensions) extra.stage = lessonStage(db, extra).stage;
  return {
    id: row.id, title: row.title, situation: row.situation, method: row.method,
    validation: row.validation, limits: row.limits, stage: lessonStage(db, row).stage,
    ...(row.project_id === task.project_id ? { canExtend: true } : {}),
    ...(extensions.length ? { extensions } : {}),
  };
}

export function suggestLessons(db, task, query, includeMethod = false, localOnly = false) {
  if (!task?.post_id || !task.project_id || !query) return [];
  if (includeMethod && !localOnly && isLessonQuery(query)) {
    const found = visibleMethod(db, task, query.trim());
    return found ? [presentLesson(db, task, found)] : [];
  }
  const terms = analyzeText(String(query).slice(0, 400), { query: true });
  if (!terms.length) return [];
  prepareLessonIndex(db, task.post_id);
  // 固定从命中的经验编号开始。普通 JOIN 会让 SQLite 先按 post_id 遍历全部经验。
  const rows = db.prepare(`WITH hits AS (
    SELECT d.key AS lesson,SUM(d.value & ?) AS score FROM temp.mind_lesson_terms t
    CROSS JOIN json_each(t.hits) d
    WHERE t.post=? AND t.term IN (SELECT value FROM json_each(?)) GROUP BY d.key
  ), linked AS (
    SELECT x.parent_id,l.id AS matched,hits.score,
      ROW_NUMBER() OVER (PARTITION BY x.parent_id ORDER BY hits.score DESC,l.id) AS pos
    FROM hits CROSS JOIN b_lesson_links x ON x.child_id=hits.lesson
    CROSS JOIN b_lessons l ON l.id=x.child_id
    WHERE hits.score>0 AND ${visible}
  ), ranked AS (
    SELECT lesson AS root,NULL AS matched,score FROM hits
      WHERE score>0 AND lesson NOT IN (SELECT child_id FROM b_lesson_links)
    UNION ALL SELECT parent_id,matched,score FROM linked WHERE pos=1
  ) SELECT l.*,r.matched FROM ranked r
    CROSS JOIN b_lessons l ON l.id=r.root
    WHERE ${localOnly ? "l.post_id=? AND l.project_id=? AND " + activeCandidate('l') : visible}
    ORDER BY r.score DESC,l.updated_at DESC,l.id,r.matched LIMIT 6`)
    .all(includeMethod ? 3 : 2, task.post_id, JSON.stringify(terms), task.post_id, task.project_id, task.post_id, task.project_id);
  // 一组最多两行（主卡、最高分的归并项），取前六即可确定前三组。不能靠堆积同义材料抬高分数。
  return rows.filter((r, i) => rows.findIndex(x => x.id === r.id) === i).slice(0, 3)
    .map(row => presentLesson(db, task, row));
}

// 先看同轮真正采用和已投稿的做法，剩余名额才按内容找。只用于本项目同岗对照。
export function comparableLessons(db, event, query, exclude = null) {
  const key = [event.intent_id, event.attempt, event.seat_id];
  const used = db.prepare(`SELECT COALESCE(x.parent_id,u.lesson_id) AS id FROM b_lesson_uses u
    LEFT JOIN b_lesson_links x ON x.child_id=u.lesson_id
    WHERE u.intent_id=? AND u.attempt=? AND u.seat_id=? ORDER BY u.lesson_id LIMIT 5`).all(...key);
  const submitted = db.prepare(`SELECT COALESCE(x.parent_id,l.id) AS id FROM b_learning_events e
    JOIN b_lessons l ON l.source_event=e.id LEFT JOIN b_lesson_links x ON x.child_id=l.id
    WHERE e.intent_id=? AND e.attempt=? AND e.seat_id=? ORDER BY e.id DESC,l.id LIMIT 5`).all(...key);
  const ids = new Set([...used, ...submitted, ...suggestLessons(db, event, query, true, true)].map(r => r.id));
  ids.delete(exclude);
  return [...ids].map(id => getRoot(db, id, event)).filter(Boolean).slice(0, 5);
}

// 经验是可选参考。检索故障不替换为其他岗位的结果，也不把数据库错误放进派单消息。
export function lessonHints(db, task, query, includeMethod = false) {
  try {
    const lessons = suggestLessons(db, task, query, includeMethod);
    return lessons.length ? { lessons } : {};
  } catch {
    return { lessonWarning: '岗位经验暂不可查。若影响结论，说明依据缺口。' };
  }
}

// 标题和判据不一定包含附件中的实际风险。只提示成员自行查阅，不把不相关的原文塞进派单。
export function dispatchLessons(db, seat, task, manual = false) {
  if (!learningAllowed({ ...seat, title: task.title, criteria: task.criteria })) return { learningBlocked: true };
  if (manual) return { lookupFirst: true };
  const hints = lessonHints(db, seat, task.title + ' ' + task.criteria);
  if (hints.lessons || hints.lessonWarning) return hints;
  try {
    const available = db.prepare(`SELECT 1 FROM b_lessons l WHERE ${visible} AND ${isRoot('l')} LIMIT 1`)
      .get(seat.post_id, seat.project_id);
    return available ? { lookupFirst: true } : { noPriorLessons: true };
  } catch {
    return { lessonWarning: '岗位经验暂不可查。若影响结论，说明依据缺口。' };
  }
}

export function workerLessons(db, sessionId, query, id = null, dedicated = false) {
  const task = workerTask(db, sessionId, id);
  if (!task) return dedicated ? { ok: false, reason: '岗位经验仅供允许记录且已绑定本单的执行会话查阅' } : {};
  const result = lessonHints(db, task, query ?? task.title + ' ' + task.criteria, query != null);
  if (typeof query === 'string' && query.trim()) {
    try { noteLookup(db, task, result); }
    catch { /* 查阅记录失败不妨碍成员核对经验，采用和复验仍需独立登记。 */ }
  }
  return dedicated ? { ok: true, mode: 'lessons', items: [], lessons: [], ...result } : result;
}

function boundedList(value) {
  if (value === undefined) return [];
  requireThat(Array.isArray(value) && value.length <= 5, '每轮最多关联 5 条经验');
  requireThat(new Set(value.map(v => v?.id)).size === value.length, '经验编号重复');
  return value;
}

export function recordApplications(db, input, id, attempt, artifacts, now) {
  if (input.lessonUses === undefined) return {};
  // 整批成功或整批跳过，不能用半批记录为 no_new_lesson 背书。
  try {
    withTransaction(db, () => insertApplications(db, input, id, attempt, artifacts, now));
    return {};
  } catch (err) {
    // 若 SQLite 连交付的外层事务都已撤销，不能继续写工单状态。
    if (!db.isTransaction) throw err;
    return { lessonUsesSkipped: true, lessonUsesSkipReason: err instanceof LessonInputError
      ? err.message : '采用声明未登记，经验记录暂不可写' };
  }
}

function insertApplications(db, input, id, attempt, artifacts, now) {
  const uses = boundedList(input.lessonUses);
  if (!uses.length) return;
  const task = workerTask(db, input.callerSessionId, id);
  requireThat(task, '只有本单已绑定的实际执行者可以登记经验采用');
  const refs = new Set(JSON.parse(artifacts).map(a => a.ref));
  for (const use of uses) {
    requireThat(typeof use?.id !== 'string' || !use.id.startsWith('i_'),
      '普通记忆不能登记为岗位经验。仅可用随单或 recall 返回的 lessons 中的 exp- 编号。');
    requireThat(visibleMethod(db, task, use?.id), '经验不可用，请核对岗位、项目或撤回状态');
    const application = safeExcerpt(use.application, 400);
    requireThat(application && refs.has(use.ref), '需说明实际做法并引用本轮登记的交付物');
    db.prepare(`INSERT INTO b_lesson_uses
      (intent_id,attempt,lesson_id,project_id,seat_id,application,artifact,applied_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, attempt, use.id, task.project_id, task.seat_id, application, use.ref, now);
  }
}

export function applications(db, id, attempt) {
  return db.prepare(`SELECT lesson_id AS id,application,artifact AS ref,finding,evidence
    FROM b_lesson_uses WHERE intent_id=? AND attempt=? ORDER BY lesson_id`).all(id, attempt);
}

// 只给本轮的独立复验者看项目内已申报的做法和产物引用，不带经验原文、来源项目或其他工单。
export function reviewApplications(db, parentId, planId) {
  return db.prepare(`SELECT u.intent_id,u.attempt,u.lesson_id AS id,u.application,u.artifact AS ref
    FROM b_commission_jobs j JOIN b_intents i ON i.id=j.intent_id
    JOIN b_lesson_uses u ON u.intent_id=j.intent_id AND u.seat_id=j.seat_id AND u.project_id=i.project_id
    JOIN b_attempts a ON a.intent_id=u.intent_id AND a.attempt=u.attempt
    WHERE j.parent_id=? AND j.plan_id=? AND j.review_round=0 AND i.state='submitted'
      AND a.verdict IS NULL AND u.finding IS NULL ORDER BY u.intent_id,u.lesson_id`).all(parentId, planId);
}

function checkedEvidence(check) {
  const evidence = safeExcerpt(check?.evidence, 480);
  requireThat(evidence.length >= 4 && typeof check.id === 'string' && ['confirmed','counterexample'].includes(check.finding),
    '核验需逐条提供结论和独立的验证证据');
  return evidence;
}

// 由委托调度在绑定的独立复验会话交卷事务内调用。确认先暂存，等负责人接收这一轮才记成功。
export function reviewFindings(db, job, input, now = Date.now()) {
  const checks = input.lesson_checks;
  if (!checks?.length) return;
  const available = reviewApplications(db, job.parent_id, job.plan_id);
  requireThat(Array.isArray(checks) && checks.length <= available.length, '只能复核本轮作者明确登记的经验');
  for (const check of checks) {
    const evidence = checkedEvidence(check);
    const use = available.find(u => u.intent_id === check.intent_id && u.id === check.id);
    const negative = check.finding === 'counterexample';
    requireThat(use && (negative || input.verdict === 'done') && input.artifacts?.length,
      '需对应本轮作者的经验采用记录及独立复验产物，未通过的复验不能登记成功');
    const result = db.prepare(`UPDATE b_lesson_uses SET reviewer=?,checked_at=?,evidence=?,finding=?
      WHERE intent_id=? AND attempt=? AND lesson_id=? AND finding IS NULL AND reviewer IS NULL`)
      .run('review:' + job.intent_id, now, evidence, negative ? 'counterexample' : null, use.intent_id, use.attempt, use.id);
    requireThat(result.changes, '这条经验已登记核验');
    if (negative) suspendLesson(db, use.id, '独立复验发现反例', now);
  }
}

export function settleReview(db, id, accepted) {
  const ref = 'review:' + id;
  if (accepted) {
    db.prepare(`UPDATE b_lesson_uses SET finding='confirmed' WHERE reviewer=? AND finding IS NULL
      AND EXISTS (SELECT 1 FROM b_attempts a WHERE a.intent_id=b_lesson_uses.intent_id
        AND a.attempt=b_lesson_uses.attempt AND a.verdict='done')`).run(ref);
  } else {
    db.prepare(`UPDATE b_lesson_uses SET reviewer=NULL,checked_at=NULL,evidence=NULL
      WHERE reviewer=? AND finding IS NULL`).run(ref);
  }
}

// 调用点在验收事务内，或由认证看板对已验收轮次单独复核。
export function checkApplications(db, id, attempt, checks, reviewer, now) {
  const list = boundedList(checks);
  if (!list.length) return;
  const source = submission(db, id, attempt);
  const row = db.prepare(`SELECT verdict FROM b_attempts WHERE intent_id=? AND attempt=?`).get(id, attempt);
  requireThat(row?.verdict && source && reviewer, '请先完成对应轮次的验收');
  for (const check of list) {
    const evidence = checkedEvidence(check);
    requireThat(!check.intent_id || check.intent_id === id, '只能核验正在验收的工单');
    requireThat(check.finding !== 'confirmed' || row.verdict === 'done', '未通过的交付不能确认为成功复用');
    const result = db.prepare(`UPDATE b_lesson_uses SET finding=?,evidence=?,reviewer=?,checked_at=?
      WHERE intent_id=? AND attempt=? AND lesson_id=? AND seat_id=? AND finding IS NULL`)
      .run(check.finding, evidence, reviewer, now, id, attempt, check.id, source.seat_id);
    requireThat(result.changes, '本轮无此采用记录或已经核验');
    if (check.finding === 'counterexample') suspendLesson(db, check.id, '复验发现反例', now);
  }
}

export function decideLesson(db, { id, decision, updatedAt }, now = Date.now()) {
  return withTransaction(db, () => {
    const row = db.prepare(`SELECT l.* FROM b_lessons l WHERE l.id=? AND ${isRoot('l')}`).get(id);
    requireThat(row && row.visibility !== 'withdrawn' && updatedAt === row.updated_at, '经验已变化，请刷新');
    const time = Math.max(now, row.updated_at + 1);
    if (decision === 'resume') {
      requireThat(row.concern && row.visibility === 'post', '只能恢复已暂停的同岗位推荐');
      requireThat(sharingEnabled(db) && mayShare(db, row, cleanLesson(row)),
        '共享已暂停或脱敏检查未通过，可选择仅在本项目试用');
      if (row.item_id) {
        const item = db.prepare(`SELECT 1 FROM b_items WHERE id=? AND state='active' AND kind='lesson'
          AND scope_kind='post' AND scope_id=? AND source_ref=?`).get(row.item_id, row.post_id, id);
        requireThat(item, '原记忆已退役或发生变化，不能恢复原推荐');
      }
      db.prepare('UPDATE b_lessons SET concern=NULL,updated_at=? WHERE id=?').run(time, id);
      return { ok: true };
    }
    if (decision === 'withdraw' || decision === 'local') {
      stopSharing(db, id, time);
      // 收回整组时不清除补充自己的存疑状态。日后拆分也不能重新扩大范围。
      db.prepare(`UPDATE b_lessons SET visibility=?,updated_at=MAX(updated_at+1,?)
        WHERE id IN (SELECT child_id FROM b_lesson_links WHERE parent_id=?) AND visibility<>'withdrawn'`)
        .run(decision === 'withdraw' ? 'withdrawn' : 'project', time, id);
      db.prepare(`UPDATE b_lessons SET visibility=?,item_id=NULL,concern=NULL,updated_at=? WHERE id=?`)
        .run(decision === 'withdraw' ? 'withdrawn' : 'project', time, id);
      return { ok: true };
    }
    requireThat(decision === 'publish' && !row.concern && !row.item_id, '只能保存未存疑、尚未入库的经验');
    const value = cleanLesson(row);
    requireThat(mayShare(db, row, value), '未通过脱敏检查，不能跨项目发布');
    const item = write(db, {
      kind: 'lesson', title: value.title, body: [value.situation, value.method, value.validation, value.limits].join('\n'),
      sourceType: 'inferred', scope: 'post:' + row.post_id, owner: 'lead', evidence: '岗位经验，使用前按验证方法复查',
      sourceRef: id, supports: [], skipDedup: true, ifWrong: value.validation, precondition: value.situation,
      exception: value.limits, steps: [value.method], now: time,
    });
    requireThat(item.ok, item.reason);
    db.prepare(`UPDATE b_lessons SET visibility='post',item_id=?,updated_at=? WHERE id=?`).run(item.id, time, id);
    return { ok: true, itemId: item.id };
  });
}
