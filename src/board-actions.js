/**
 * 心智看板的认证写操作（经宿主 commands Remote 调用，不开无鉴权 HTTP 路由）。
 *
 * 授权只读宿主注入的调用方身份（`args2.agent`），不接受输入自报。
 * 业务状态机全在 intents.js：这里只收窄入口与错误形状，不复制第二套判定。
 *
 * @module mind/board-actions
 */
import { closeIntent, reopenIntent } from './intents.js';
import { callerIsRoot, callerSessionId } from './caller.js';

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} input {action:'close'|'reopen', id, verdict?, note?}
 * @param {any} args2 宿主给的工具/命令上下文（含 agent）
 */
export function executeBoardAction(db, input = {}, args2 = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, action: '(空)', reason: '看板操作参数必须是 JSON 对象' };
  }
  const action = String(input.action ?? '').trim();
  const id = String(input.id ?? '').trim();
  if (!id) return { ok: false, action, reason: '看板操作缺少任务 id' };
  // 身份只从宿主上下文取：根会话是 Lead；子代理或拿不到身份的一律不是。
  const caller = {
    callerIsLead: callerIsRoot(args2),
    callerSessionId: callerSessionId(args2),
  };
  try {
    if (action === 'close') {
      const verdict = String(input.verdict ?? '').trim();
      if (verdict !== 'done' && verdict !== 'rejected') {
        return { ok: false, action, id, reason: '看板只能验收通过（done）或打回（rejected）；取消等控制面动作请在对话中操作' };
      }
      const note = typeof input.note === 'string' ? input.note : '';
      return { action, ...closeIntent(db, { id, verdict, note, ...caller }) };
    }
    if (action === 'reopen') {
      return { action, ...reopenIntent(db, { id, ...caller }) };
    }
    return { ok: false, action, id, reason: `未知看板动作：${action || '(空)'}（只有 close / reopen）` };
  } catch (e) {
    return { ok: false, action, id, reason: String(e?.message ?? e) };
  }
}
