import { releaseSeatIfBound } from './org.js';

export const WAITING_FOR_APPROVAL = '群单等待宿主审批，尚未启动执行会话';

// 看板、工具和群卡都在实际状态写入处核对原提议。身份与宿主能力只由入口注入。
export function channelTransition(db, id, action, input) {
  const row = db.prepare(`SELECT i.state,i.seat_id,i.child_session_id,i.project_id,
      d.project_id AS room,d.seat_id AS assigned,p.seat_id AS proposed,
      CASE WHEN json_valid(p.meta) THEN json_extract(p.meta,'$.postId') END AS post,
      s.post_id,s.state AS seat_state,m.enabled,project.state AS project_state
    FROM b_project_discussion d JOIN b_intents i ON i.id=d.intent_id
    LEFT JOIN b_project_discussion p ON p.project_id=d.project_id AND p.seq=d.in_reply_to_seq AND p.kind='proposal'
    LEFT JOIN b_seats s ON s.seat_id=p.seat_id AND s.project_id=p.project_id
    LEFT JOIN b_group_members m ON m.seat_id=p.seat_id AND m.project_id=p.project_id
    LEFT JOIN b_projects project ON project.project_id=p.project_id
    WHERE d.intent_id=? AND d.kind='decision'`).get(id);
  if (!row) return {};
  const refuse = reason => ({ error: { ok: false, id, state: row.state, reason } });
  const launching = action === 'delegate' || action === 'launch';
  if (launching) {
    if (!row.proposed || row.room !== row.project_id || row.proposed !== row.assigned ||
        row.proposed !== input.seatId || !row.post || row.post !== row.post_id || row.enabled === 0 ||
        row.seat_state !== 'active' || row.project_state !== 'active') {
      return refuse('群单只能派给原提议的有效席位，请核对群成员或重新点名');
    }
    if (db.prepare("SELECT 1 FROM b_intents WHERE id<>? AND seat_id=? AND state='delegated'")
      .get(id, input.seatId)) return refuse('原席位已有其他在途工单，请稍后重试');
  }
  const sid = row.child_session_id;
  if (!sid) return {};
  let busy = input.childBusy?.(sid);
  if (busy === true && action === 'cancelled' && input.interruptChild) {
    try { input.interruptChild(sid); } catch { return refuse('无法中断执行会话，请在原窗口停止后再取消'); }
    busy = input.childBusy?.(sid);
  }
  if (busy !== false) return refuse(busy === true
    ? '上轮执行会话尚未停稳，请确认停止后再操作'
    : '无法确认上轮执行会话已停止，请稍后重试');
  return { release() {
    releaseSeatIfBound(db, row.seat_id, sid);
    // v31 升级时只知道当前轮。覆盖指针前保留这一轮，不能凭相同昵称猜历史执行者。
    if (action === 'delegate') {
      db.prepare(`INSERT OR IGNORE INTO b_channel_runs(child_session_id,intent_id,started_at)
        SELECT child_session_id,id,coalesce(delegated_at,created_at) FROM b_intents
        WHERE id=? AND child_session_id=?`).run(id, sid);
    }
  } };
}
