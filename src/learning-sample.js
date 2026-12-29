// 设置中的单次诊断。只接收模型路由与分享开关，没有真库句柄或自定义提示词入口。
import { openIndex } from './db.js';
import { openSeat } from './org.js';
import { bindOrder } from './commission-scope.js';
import { openIntent, delegateIntent, submitIntent, closeIntent } from './intents.js';
import { decideLesson, suggestLessons } from './lessons.js';
import { saveLearningConfig } from './learning-policy.js';

const source = { project_id: 'sample-origin', post_id: 'engineering', seat_id: 'sample-author' };
const other = { project_id: 'sample-other', post_id: source.post_id, seat_id: 'sample-reader' };
const unrelated = { ...other, post_id: 'design', seat_id: 'sample-designer' };

function requireSuccess(result) {
  if (!result?.ok) throw new Error('示例工单准备失败');
  return result;
}

async function prepare(db) {
  for (const seat of [source, other, unrelated]) openSeat(db, seat);
  const { id } = requireSuccess(openIntent(db, {
    callerIsLead: true, title: '修复群聊交付回执重复发送', criteria: '仅向任务来源群投递一次',
  }));
  // 走工单状态机，但不连接真实群、会话、执行者或文件系统。
  requireSuccess(await delegateIntent(db, {
    callerIsLead: true, id, seatId: source.seat_id, delegate: async () => ({ ok: true }),
  }));
  const token = db.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(id).submit_token;
  bindOrder(db, { id, token, seat_id: source.seat_id }, 'sample-worker', 'sample-root');
  requireSuccess(submitIntent(db, {
    id, callerSessionId: 'sample-worker',
    result: '群聊工单完成后，来源群收到回执，另一个会话也收到了通知。原因是执行会话被当成了收件人。'
      + '将执行会话与投递目标分开，固定投递至来源群，关闭额外的完成通知。'
      + '复测同时核对目标群和其他会话，目标群只收到一份回执，其他会话没有收到通知。此做法适用于存在多条通知通道的任务。',
    artifacts: [{ kind: 'test', ref: 'delivery-check' }],
  }));
  requireSuccess(closeIntent(db, {
    id, callerIsLead: true, callerSessionId: 'sample-root', verdict: 'done',
    note: '独立复验通过。目标群恰好收到一份回执，其他会话均未收到通知。',
  }));
}

function verify(db, row) {
  const canFind = seat => suggestLessons(db, seat, row.title + ' ' + row.situation).some(e => e.id === row.id);
  const local = canFind(source), shared = canFind(other), isolated = !canFind(unrelated);
  const noUse = db.prepare('SELECT COUNT(*) AS n FROM b_lesson_uses').get().n === 0;
  decideLesson(db, { decision: 'withdraw', id: row.id, updatedAt: row.updated_at });
  const withdrawn = !canFind(source) && !canFind(other);
  if (!local || shared !== (row.visibility === 'post') || !isolated || !noUse || !withdrawn) {
    throw new Error('示例经验的召回、可见范围、复用计数或撤回检查失败');
  }
  const { title, situation, method, validation, limits } = row;
  return { title, situation, method, validation, limits, shared };
}

export async function reviewSample({ provider, model, sharing }, runOnce) {
  const db = openIndex(':memory:');
  try {
    saveLearningConfig(db, { enabled: false, sharing, provider, model }, [{ provider, model }]);
    await prepare(db);
    const result = await runOnce(db);
    if (!result.ok) return result;
    const entries = db.prepare(`SELECT * FROM b_lessons WHERE id NOT IN (SELECT child_id FROM b_lesson_links)
      ORDER BY rowid`).all().map(row => verify(db, row));
    return { ...result, entries, model, provider };
  } finally { db.close(); }
}
