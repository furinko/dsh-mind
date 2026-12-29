/**
 * Project 群聊的共享操作门面：agent `discussion` 工具、认证看板动作路由与 `/mind-discussion` 兼容命令
 * 统一调用同一个 env.roomService（`src/room.js`），不另存第二套派单或回执逻辑。
 */
import { callerIsRoot, callerSessionId, workDirectory } from './host/caller.js';

function failure(action, projectId, reason, extra = {}) {
  return { ok: false, action, projectId: projectId || null, reason, ...extra };
}

function project(db, projectId) {
  return db.prepare('SELECT state FROM b_projects WHERE project_id = ?').get(projectId);
}

/** Lead/认证看板用户全可读；普通子代理只能读当前活跃绑定席位所属项目。 */
function access(db, projectId, args2) {
  const sessionId = callerSessionId(args2);
  const lead = callerIsRoot(args2) || args2?.boardOwner === true;
  if (lead) return { ok: true, lead: true, sessionId };
  if (!sessionId) return { ok: false, reason: '宿主未提供调用方会话身份' };
  const bound = db.prepare(`
    SELECT seat_id FROM b_seats WHERE session_id = ? AND project_id = ? AND state = 'active'
  `).get(sessionId, projectId);
  return bound
    ? { ok: true, lead: false, sessionId, seatId: bound.seat_id }
    : { ok: false, reason: `授权失败：当前会话不是根 Lead，也没有绑定项目 ${projectId} 的活跃席位` };
}

const ACTIONS = ['list', 'post', 'reply', 'stop', 'settings', 'member', 'propose'];

function compactPatch(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) if (v !== undefined) out[k] = v;
  return out;
}

export async function executeDiscussion(db, input = {}, env = {}, args2 = {}, { fromLead = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failure('(空)', null, 'discussion 参数必须是 JSON 对象');
  }
  const action = String(input.action ?? '').trim();
  const projectId = String(input.project_id ?? '').trim();
  try {
    if (!ACTIONS.includes(action)) {
      return failure(action || '(空)', projectId, `未知 discussion action：${action || '(空)'}（可用：${ACTIONS.join(' / ')}）`);
    }
    const room = env?.roomService;
    if (!room) return failure(action, projectId, '群聊房间服务未挂载');
    if (action === 'propose') return room.propose(projectId, input, callerSessionId(args2));
    const auth = access(db, projectId, args2);
    if (!auth.ok) return failure(action, projectId, auth.reason);

    if (action === 'list') {
      if (!project(db, projectId)) return failure(action, projectId, `项目 ${projectId || '(空)'} 不存在`);
      const view = room.listView(projectId, { sessionId: auth.sessionId, seq: input.seq, boardOwner: args2?.boardOwner === true });
      if (!view?.ok) return failure(action, projectId, view?.reason ?? '读取群聊失败');
      if (input.limit != null && input.seq == null && !args2?.boardOwner) {
        if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 200) return failure(action, projectId, 'limit 应为 1 到 200 的整数');
        const items = view.items.filter(item => item.seq != null).slice(-input.limit);
        return { ok: true, action, projectId, lastSeq: view.lastSeq, items };
      }
      return { ...view, entries: view.items,
        ...(args2?.boardOwner === true ? { workDirectory: workDirectory(env, args2) } : {}) };
    }

    if (!auth.lead) {
      return failure(action, projectId, `只有根 Lead/当前用户可以在群聊里执行 ${action}；成员发言由房间会话自动写回`);
    }

    if (action === 'post') {
      return room.postMessage(projectId, {
        body: input.body,
        client_id: input.client_id,
        session_id: auth.sessionId,
        seat_ids: input.seat_ids,
        silent: input.silent === true,
        reply_to_seq: input.reply_to_seq,
      }, { sessionId: auth.sessionId, signal: args2?.signal, boardOwner: args2?.boardOwner, fromLead });
    }
    if (action === 'reply') {
      return room.requestReply(projectId, {
        seq: input.seq,
        seat_id: input.seat_id,
        seat_ids: input.seat_ids,
        session_id: auth.sessionId,
      }, { sessionId: auth.sessionId, signal: args2?.signal, boardOwner: args2?.boardOwner });
    }
    if (action === 'stop') {
      return room.stop(projectId);
    }
    if (action === 'settings') {
      const patch = input.patch && typeof input.patch === 'object' && !Array.isArray(input.patch)
        ? input.patch
        : compactPatch({
            adminSeatId: input.admin_seat_id, replyMode: input.reply_mode, maxHops: input.max_hops,
            personaMode: input.persona_mode, notice: input.notice,
          });
      const r = room.updateSettings(projectId, patch);
      return r.ok ? { ok: true, action, projectId, room: r.room } : { ok: false, action, projectId, reason: r.reason };
    }
    if (action === 'member') {
      const seatId = String(input.seat_id ?? '').trim();
      if (!seatId) return failure(action, projectId, 'member 需要 seat_id');
      const patch = input.patch && typeof input.patch === 'object' && !Array.isArray(input.patch)
        ? input.patch
        : compactPatch({
            personaOverride: input.persona_override, displayNameOverride: input.display_name_override,
            personaNote: input.persona_note, modelOverride: input.model_override, enabled: input.enabled,
          });
      const r = room.updateMember(projectId, seatId, patch);
      return r.ok ? { ok: true, action, projectId, member: r.member } : { ok: false, action, projectId, reason: r.reason };
    }
    return failure(action, projectId, `未支持的 discussion 动作：${action}`);
  } catch (error) {
    return failure(action || '(空)', projectId, error?.message ?? String(error));
  }
}
