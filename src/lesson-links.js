/** 归并只建一层可拆关系。same 为代表做法增加来源，extension 按自己的编号采用、复验。
 * 归并和拆分均不搬动已有记录，也不给任何做法增加复验次数。 */
import { withTransaction } from './db.js';

// alias 只能来自下方固定 SQL，不能传入用户输入。
export const activeCandidate = alias => `${alias}.visibility<>'withdrawn' AND ${alias}.concern IS NULL AND
  (${alias}.item_id IS NULL OR EXISTS (SELECT 1 FROM b_items m WHERE m.id=${alias}.item_id AND m.state='active'
    AND m.kind='lesson' AND m.scope_kind='post' AND m.scope_id=${alias}.post_id))`;

export const isRoot = alias => `NOT EXISTS (SELECT 1 FROM b_lesson_links x WHERE x.child_id=${alias}.id)`;

export function getRoot(db, id, scope) {
  if (typeof id !== 'string') return null;
  return db.prepare(`SELECT l.* FROM b_lessons l WHERE l.id=? AND l.project_id=? AND l.post_id=?
    AND ${activeCandidate('l')} AND ${isRoot('l')}`).get(id, scope.project_id, scope.post_id);
}

// 模型只负责判断新材料和已知做法的关系，不能把已有记录并入其他记录或修改原文。
export function linkLessons(db, { id, parent_id, relation, updatedAt, parentUpdatedAt }, origin, now = Date.now()) {
  return withTransaction(db, () => {
    if (!['same', 'extension'].includes(relation) || !id || !parent_id || id === parent_id) {
      throw new Error('请选择另一条经验和有效的归并方式');
    }
    const child = db.prepare(`SELECT l.* FROM b_lessons l WHERE l.id=? AND l.item_id IS NULL
      AND ${activeCandidate('l')} AND ${isRoot('l')}
      AND NOT EXISTS (SELECT 1 FROM b_lesson_uses WHERE lesson_id=l.id)
      AND NOT EXISTS (SELECT 1 FROM b_lesson_links WHERE parent_id=l.id)`).get(id);
    if (!child || child.updated_at !== updatedAt) throw new Error('只能归并没有采用记录、补充或正式记忆的有效独立候选，请刷新');
    const parent = getRoot(db, parent_id, child);
    if (!parent || parent.updated_at !== parentUpdatedAt) throw new Error('原经验已变化或不在本项目本岗位，请刷新');
    const time = Math.max(now, child.updated_at + 1, parent.updated_at + 1);
    db.prepare('INSERT INTO b_lesson_links(child_id,parent_id,relation,origin,created_at) VALUES(?,?,?,?,?)')
      .run(id, parent.id, relation, origin, time);
    db.prepare('UPDATE b_lessons SET updated_at=? WHERE id IN (?,?)').run(time, id, parent.id);
    return { id: parent.id, linkedId: id, relation };
  });
}

export function unlinkLesson(db, { id, parent_id, updatedAt }, now = Date.now()) {
  return withTransaction(db, () => {
    const row = db.prepare(`SELECT c.updated_at, p.updated_at AS parent_time FROM b_lesson_links x
      JOIN b_lessons c ON c.id=x.child_id JOIN b_lessons p ON p.id=x.parent_id
      WHERE c.id=? AND p.id=? AND c.visibility<>'withdrawn' AND p.visibility<>'withdrawn'`).get(id, parent_id);
    if (!row || updatedAt !== row.updated_at) throw new Error('归并关系已变化，请刷新');
    db.prepare('DELETE FROM b_lesson_links WHERE child_id=? AND parent_id=?').run(id, parent_id);
    db.prepare('UPDATE b_lessons SET updated_at=? WHERE id IN (?,?)')
      .run(Math.max(now, row.updated_at + 1, row.parent_time + 1), id, parent_id);
  });
}

export function linkedEvidence(db, id) {
  return db.prepare(`SELECT l.*,x.relation,x.origin,e.intent_id AS source_intent,e.attempt AS source_attempt
    FROM b_lesson_links x JOIN b_lessons l ON l.id=x.child_id JOIN b_learning_events e ON e.id=l.source_event
    WHERE x.parent_id=? ORDER BY x.created_at DESC,l.id`).all(id);
}

// 只为可见的补充附上独立编号。同一做法只发主卡，局部补充的编号和正文都不能跨项目。
export function visibleExtensions(db, id, project, matched) {
  return db.prepare(`SELECT l.id,l.title,l.situation,l.method,l.validation,l.limits
    FROM b_lesson_links x JOIN b_lessons l ON x.child_id=l.id
    JOIN b_lessons p ON p.id=x.parent_id AND p.project_id=l.project_id AND p.post_id=l.post_id
    WHERE x.parent_id=? AND x.relation='extension' AND ${activeCandidate('l')}
      AND (l.project_id=? OR l.visibility='post')
    ORDER BY (l.id=?) DESC,x.created_at DESC,l.id LIMIT 2`).all(id, project, matched);
}
