// 只由看板认证后的本机用户访问。普通快照和模型工具没有这个管理入口。
import { withTransaction } from './db.js';
import { lessonStage, decideLesson, checkApplications, comparableLessons } from './lessons.js';
import { isRoot, linkedEvidence, linkLessons, unlinkLesson } from './lesson-links.js';
import { workMaterial, safeExcerpt } from './work-events.js';
import { sharingEnabled, setSharing, suspendLesson } from './learning-policy.js';
import { receiptAuthorLookup } from './discussion-store.js';

const head = `SELECT l.*,e.intent_id AS source_intent,e.attempt AS source_attempt,e.kind AS source_kind
  FROM b_lessons l JOIN b_learning_events e ON e.id=l.source_event`;

// 明确分开交卷、采用与复验。历史交付缺少回顾信息时不反推成员行为。
function status(db) {
  const reviews = db.prepare(`SELECT e.id,e.intent_id,e.attempt,e.project_id,e.post_id,e.seat_id,e.review_prompts,
      e.outcome,e.reviewed_at,CASE WHEN e.outcome='member_empty' THEN e.detail END AS reason,
      EXISTS (SELECT 1 FROM b_lesson_uses u WHERE u.intent_id=e.intent_id AND u.attempt=e.attempt
        AND u.seat_id=e.seat_id) AS adopted,
      (SELECT l.detail FROM b_learning_events l WHERE l.intent_id=e.intent_id AND l.attempt=e.attempt
        AND l.kind='lookup' AND l.execution_key=e.execution_key AND l.seat_id=e.seat_id
        AND l.detail IN ('hit','miss','unavailable') ORDER BY l.detail='hit' DESC,l.id DESC LIMIT 1) AS lookup
    FROM b_learning_events e WHERE e.kind='submit' AND e.review_prompts IS NOT NULL
      AND e.outcome IN ('member_empty','member_lesson')
    ORDER BY e.reviewed_at DESC,e.id DESC LIMIT 12`).all();
  const gaps = db.prepare(`SELECT id,intent_id,attempt,project_id,post_id,seat_id,review_prompts,created_at
    FROM b_learning_events WHERE kind='review_due' AND reviewed_at IS NULL ORDER BY id DESC LIMIT 12`).all();
  const evidence = db.prepare(`SELECT id,intent_id,attempt,seat_id,project_id,kind,detail,created_at
    FROM b_learning_events WHERE kind IN ('done','rejected','feedback') ORDER BY id DESC LIMIT 12`).all()
    .map(({ detail, ...entry }) => {
      const source = workMaterial(db, { detail, ...entry });
      return { ...entry, text: source?.verdictNote || source?.feedback || '' };
    });
  // 旧批次只读展示。未完结的历史记录不会被领取，也不改变它们原有的状态和时间。
  const history = db.prepare(`SELECT started_at,status,finished_at,model,event_count,lesson_count,linked_count,error
    FROM b_learning_runs ORDER BY started_at DESC,rowid DESC LIMIT 10`).all();
  return { sharing: sharingEnabled(db), reviews, gaps, evidence, history };
}

function list(db, input) {
  const search = typeof input.query === 'string' ? input.query.trim().slice(0, 120) : '';
  const filter = ['post','project','withdrawn','disputed'].includes(input.filter) ? input.filter : '';
  const children = `SELECT 1 FROM b_lesson_links x JOIN b_lessons c ON x.child_id=c.id
    JOIN b_learning_events ce ON ce.id=c.source_event WHERE x.parent_id=l.id`;
  const condition = ` WHERE ${isRoot('l')} AND (?='' OR instr(lower(l.title || ' ' || l.situation || ' ' || l.method || ' ' ||
    l.post_id || ' ' || l.project_id || ' ' || l.seat_id || ' ' || e.intent_id),lower(?))>0 OR
    EXISTS (${children} AND instr(lower(c.title || ' ' || c.situation || ' ' || c.method || ' ' ||
      c.seat_id || ' ' || ce.intent_id),lower(?))>0)) AND `
    + (filter === 'disputed' ? `(l.concern IS NOT NULL OR EXISTS (${children} AND c.concern IS NOT NULL)) AND l.visibility<>'withdrawn'`
      : filter ? 'l.visibility=?' : "l.visibility<>'withdrawn'");
  const params = [search, search, search];
  if (filter && filter !== 'disputed') params.push(filter);
  const page = Number.isSafeInteger(input.page) ? Math.max(0, Math.min(input.page, 1e6)) : 0;
  const rows = db.prepare(head + condition + ' ORDER BY l.updated_at DESC,l.id LIMIT 21 OFFSET ?')
    .all(...params, page * 20);
  const groups = db.prepare(`SELECT COUNT(*) AS linkedCount, COUNT(*) FILTER (WHERE c.concern IS NOT NULL) AS flaggedCount
    FROM b_lesson_links x JOIN b_lessons c ON c.id=x.child_id WHERE x.parent_id=?`);
  const entries = rows.slice(0, 20).map(row => ({ ...row, ...lessonStage(db, row), ...groups.get(row.id) }));
  return { entries, page, more: rows.length > 20 };
}

function detail(db, id) {
  const row = db.prepare(head + ` WHERE l.id=? AND ${isRoot('l')}`).get(id);
  if (!row) throw new Error('未找到经验');
  const event = db.prepare('SELECT * FROM b_learning_events WHERE id=?').get(row.source_event);
  const followups = db.prepare(`SELECT * FROM b_learning_events
    WHERE intent_id=? AND attempt=? AND seat_id=? AND id<>? AND kind IN ('feedback','rejected','done')
    ORDER BY id DESC LIMIT 10`).all(row.source_intent, row.source_attempt, row.seat_id, row.source_event)
    .reverse().map(e => {
      const material = workMaterial(db, e);
      return { kind: e.kind, text: material?.feedback || material?.verdictNote || '' };
    });
  const uses = db.prepare(`SELECT u.*,a.verdict,l.title AS lesson_title FROM b_lesson_uses u
    JOIN b_attempts a ON u.intent_id=a.intent_id AND u.attempt=a.attempt
    JOIN b_lessons l ON l.id=u.lesson_id
    WHERE u.lesson_id IN (SELECT ? UNION ALL SELECT child_id FROM b_lesson_links
      WHERE parent_id=? AND relation='extension')
    ORDER BY (u.finding IS NULL) DESC,u.applied_at DESC,u.lesson_id LIMIT 100`).all(id, id);
  const links = linkedEvidence(db, id);
  const lesson = { ...row, ...lessonStage(db, row) };
  // 汇总只用于展示。每种做法的阶段独立计算，不以截取的最近 100 条代替全量统计。
  let groupApplied = lesson.applied, groupVerified = lesson.verified;
  for (const link of links) {
    if (link.relation !== 'extension') continue;
    Object.assign(link, lessonStage(db, link));
    groupApplied += link.applied;
    groupVerified += link.verified;
  }
  const nameOf = receiptAuthorLookup(db);
  for (const entry of [lesson, ...uses, ...links]) {
    const name = nameOf(entry);
    if (name) entry.authorName = name;
  }
  const related = row.item_id || row.concern || row.visibility === 'withdrawn' || links.length || uses.length ? []
    : comparableLessons(db, event, [row.title,row.situation,row.method].join(' '), id)
      .map(({ id, title, method, limits, updated_at }) => ({ id, title, method, limits, updated_at }));
  return { lesson, groupApplied, groupVerified, source: workMaterial(db, event), followups, uses, links, related };
}

export async function learningAction(db, input, env) {
  const { action, id } = input;
  if (!env.memberLearning) return { ok: false, action, reason: '岗位回顾需要完整模式' };
  const result = data => ({ ok: true, action, ...data });
  try {
    switch (action) {
      case 'learning_status': return result(status(db));
      case 'learning_sharing': {
        setSharing(db, input.sharing);
        return result({ sharing: input.sharing });
      }
      case 'learning_list': return result(list(db, input));
      case 'learning_detail': return result(detail(db, id));
      case 'learning_link': return result(linkLessons(db, input, 'board'));
      case 'learning_unlink': {
        unlinkLesson(db, input);
        return result();
      }
      case 'learning_decide': {
        const r = decideLesson(db, input);
        if (r.itemId) env.embed?.schedule?.([r.itemId]);
        return result(r);
      }
      case 'learning_flag': {
        const reason = safeExcerpt(input.reason, 360);
        if (!reason || !id) throw new Error('请给出具体反例，不含敏感信息');
        withTransaction(db, () => {
          const row = db.prepare(`SELECT l.updated_at FROM b_lessons l WHERE l.id=? AND l.visibility<>'withdrawn' AND ${isRoot('l')}`).get(id);
          if (!row || row.updated_at !== input.updatedAt) throw new Error('经验已变化，请刷新');
          suspendLesson(db, id, reason, Date.now());
        });
        return result(detail(db, id));
      }
      case 'learning_check': {
        if (!input.intent_id || !Number.isSafeInteger(input.attempt)) throw new Error('请指定对应工单和交付轮次');
        return withTransaction(db, () => {
          checkApplications(db, input.intent_id, input.attempt,
            [{ id, finding: input.finding, evidence: input.evidence }], 'user', Date.now());
          const link = db.prepare('SELECT parent_id FROM b_lesson_links WHERE child_id=?').get(id);
          return result(detail(db, link?.parent_id ?? id));
        });
      }
      default: throw new Error('未知岗位经验操作');
    }
  } catch (e) { return { ok: false, action, reason: String(e?.message ?? '岗位经验操作失败') }; }
}
