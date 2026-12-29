/**
 * 项目群聊房间领域服务：唯一房间业务实现（GUI 认证路由与兼容 discussion 工具/命令共用）。
 *
 * - 发言正文只在消息行存一份；席位发言由子会话 turn/end 事件自动写回（幂等 dedup_key），模型不调发帖/交卷工具。
 * - 讨论轮始终只读。续聊增量取他人发言，重建时还原近期对话，指定回复和直接引用单独补齐。
 * - 串行话筒：同房间一次一个席位说话；显式点名首轮保证叫到，AI 互相接力受跳数与同席次数护栏约束。
 */
import { randomUUID, createHash } from 'node:crypto';
import { loadPostBody } from './posts.js';
import { seatStatus } from './org.js';
import { appendDiscussionInTx, readDiscussionEntry, roomTimeline, withDiscussionTx } from './discussion-store.js';
import {
  getRoomSettings, saveRoomSettings, listGroupMembers, getGroupMember,
  CHANNEL_LEAD, getGroupMemberBySession, saveGroupMember,
} from './room-store.js';
import { PERSONAS, resolveMemberStyle, cleanPromptText, dedupeDisplayNames } from './personas.js';
import { resolvePersonaIdForSeat } from './persona-settings.js';
import { buildRoomView } from './room-view.js';
import { workErrorParts } from './work-events.js';

const MESSAGE_MAX = 8000;
const CLIENT_ID_MAX = 160;
const CONTEXT_MESSAGES = 30;
const CONTEXT_BODY_MAX = 4000;
const PER_SEAT_AUTO_LIMIT = 2;
const ROOM_READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'skill']);
const PASS_RE = /^\s*\[?PASS\]?\s*[.。]?\s*$/i;
const AT_BOUNDARY = new Set(' \t\n\r,，.。;；:：!！?？、()（）[]【】{}「」『』《》<>「」\'"`');
const TOKEN_END = /[^ \t\n\r,，.。;；:：!！?？、()（）[\]【】<>《》"'`]/;

const sha1 = (text) => createHash('sha1').update(text).digest('hex');

export function roomReadOnlyGuard() {
  return (execution) => {
    const name = String(execution?.name ?? '');
    if (ROOM_READ_TOOLS.has(name)) return undefined;
    if (name === 'discussion' && execution.arguments?.action === 'propose') return undefined;
    if (name === 'recall' && execution.arguments && !execution.arguments.cross_seat
        && execution.arguments.member == null && execution.arguments.mode !== 'continue') return undefined;
    if (name === 'document' && ['read', 'search'].includes(execution.arguments?.op)) return undefined;
    return `群聊讨论只读：拒绝工具 ${name || '未知'}；请直接把想对大家说的话作为最终回复正文输出，系统会自动发到群里`;
  };
}

/**
 * 基于「已知别名最长匹配」的 @ 解析：中文别名后可直接接汉字（@大肥鱼帮忙 能认），
 * 英文别名后不允许紧跟字母数字（防 @Kimi 误中 @Kimi2）；幻觉名进 unknown 不静默丢。
 */
export function parseMentions(text, aliasEntries = [], { excludeSeatId = null } = {}) {
  const src = String(text ?? '');
  const pairs = [];
  for (const entry of aliasEntries) {
    for (const raw of entry.names ?? []) {
      const a = String(raw ?? '').trim();
      if (a) pairs.push({ seatId: entry.seatId, alias: a.toLowerCase(), len: a.length });
    }
  }
  pairs.sort((a, b) => b.len - a.len);

  const seatIds = [];
  const unknown = [];
  let skipUntil = 0;

  for (let i = 0; i < src.length; i++) {
    if (src[i] !== '@' || i < skipUntil) continue;
    if (i > 0 && !AT_BOUNDARY.has(src[i - 1])) continue;
    const tail = src.slice(i + 1).toLowerCase();
    let matched = null;
    for (const p of pairs) {
      if (!tail.startsWith(p.alias)) continue;
      const nextCh = tail[p.len];
      if (nextCh && /[a-z0-9]/.test(p.alias[p.len - 1] ?? '') && /[a-z0-9_]/.test(nextCh)) continue;
      matched = p;
      break;
    }
    if (matched) {
      skipUntil = i + 1 + matched.len;
      if (matched.seatId !== excludeSeatId && !seatIds.includes(matched.seatId)) seatIds.push(matched.seatId);
      continue;
    }
    let end = i + 1;
    while (end < src.length && end < i + 22 && TOKEN_END.test(src[end])) end++;
    const raw = src.slice(i + 1, Math.min(end, i + 13)).trim();
    skipUntil = end > i + 1 ? end : i + 1;
    if (raw && !unknown.includes(raw)) unknown.push(raw);
  }
  return { seatIds, unknown };
}

function rolesOf(seatRow) {
  try {
    const arr = JSON.parse(seatRow.roles ?? '[]');
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [];
  } catch { return []; }
}

export function createRoomService({ db, bridge, deps = {} }) {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => {});
  const seatReadyError = deps.seatReadyError ?? null;
  const resolveParentSession = deps.resolveParentSession ?? ((preferred) => bridge.resolveRootSessionId?.(preferred) ?? preferred ?? null);
  const postNameFor = deps.postNameFor ?? ((postId) => String(postId ?? ''));
  const modelForSeat = deps.modelForSeat ?? (() => bridge.defaultModel?.() ?? null);

  // 人设设置统一由 personaSettings 提供：未挂载任何规则/绑定且无成员手动锁时，所有席位落 general（岗位名、无风格）。
  function personaState() {
    const ps = deps.personaSettings;
    if (ps?.roomSnapshot) {
      return {
        ...ps.roomSnapshot(),
        avatarUrlForCard: (card) => (card ? ps.avatarUrlFor(card.avatarId) : ''),
        userAvatarUrl: () => ps.userAvatarUrl(),
        options: () => ps.personaOptions(),
      };
    }
    return {
      map: PERSONAS, modelRules: [], seatBindings: {}, validIds: new Set(['general']),
      avatarUrlForCard: () => '', userAvatarUrl: () => '', options: () => [],
    };
  }

  const runtimes = new Map();
  const sessionIndex = new Map(); // 内存 sessionId -> { projectId, seatId }：保证首包入队前受管/guard 立即生效
  const briefStamps = new Map(); // sessionId -> 简报 sha1（重启重发一次简报最安全）
  const appliedModelKey = new Map(); // sessionId -> 已 selectModel 应用的模型键
  const lastActualModel = new Map(); // sessionId -> 最近回合实际 model 标签

  let attached = false;
  let unsubscribeBridge = null;

  function ensureRuntime(projectId) {
    let rt = runtimes.get(projectId);
    if (!rt) {
      rt = {
        projectId, batchId: null, queue: [], hops: 0,
        seatCounts: new Map(), active: new Map(), busy: false, closingPlanned: false,
      };
      runtimes.set(projectId, rt);
    }
    return rt;
  }

  function projectRow(projectId) {
    return db.prepare('SELECT project_id, state, owner_seat_id, goal FROM b_projects WHERE project_id = ?').get(projectId) ?? null;
  }

  // 群聊只获得本项目与组织共享内容，不继承根权限、席位的私有记忆或当前执行工单。
  function sharedViewer(sessionId, args = {}) {
    const member = sessionIndex.get(sessionId) ?? getGroupMemberBySession(db, sessionId);
    if (!member) return null;
    const { projectId, seatId } = member;
    if (!projectRow(projectId) || (seatId !== CHANNEL_LEAD && !seatsOf(projectId).some(s => s.seat_id === seatId))) {
      return { error: '群聊身份已失效' };
    }
    if (args.member != null || args.cross_seat || args.mode === 'continue'
        || (args.projects != null && (!Array.isArray(args.projects) || args.projects.some(p => p !== projectId)))
        || (args.projectId != null && args.projectId !== projectId)) return { error: '群聊只可查询本项目与组织共享资料' };
    return { sessionId, projects: [projectId], currentProject: projectId, member: null, lead: false };
  }

  // 换窗口后仍能从项目时间线找回上下文。目录只交给 Lead 消息坐标，不将群消息当作系统指令。
  function leadHint(sessionId, projectHint) {
    const rows = db.prepare(`
      SELECT project_id, MAX(seq) AS seq FROM b_project_discussion
      WHERE kind IN ('message','discussion','proposal','receipt') GROUP BY project_id
      ORDER BY MAX(actor_session_id IS ?) DESC, (project_id IS ?) DESC, MAX(created_at) DESC, project_id LIMIT 3
    `).all(sessionId, projectHint);
    if (!rows.length) return '';
    const refs = rows.map(r => JSON.stringify(r.project_id).slice(0, 100) + ' 最新 #' + r.seq);
    return '\n项目群（你是 Lead） ' + refs.join('，')
      + '。用户接续群话题时先用 discussion list(project_id, seq) 读取原话与直接引用，或用 limit=8 看近期消息。'
      + '不要把私聊发进群。仅在用户要求时用 discussion post 以 Lead 发言。群内提议须用户在群里点确认，不能按聊天文字自行开工。';
  }

  function settingsOf(projectId) {
    return getRoomSettings(db, projectId) ?? {
      projectId, adminSeatId: null, replyMode: 'admin', maxHops: 4, personaMode: 'medium', notice: '', writeMode: 'readonly',
    };
  }

  function seatsOf(projectId) {
    return db.prepare("SELECT seat_id, post_id, project_id, roles, state FROM b_seats WHERE project_id = ? AND state = 'active' ORDER BY seat_id").all(projectId);
  }

  function modelLabelOf(model) {
    if (!model) return '';
    if (typeof model === 'string') return model.slice(0, 40);
    return String(model.model ?? '').slice(0, 40);
  }

  function modelObjForSeat(seatId, projectId, memberRow = undefined) {
    const m = memberRow === undefined ? getGroupMember(db, projectId, seatId) : memberRow;
    return m?.modelOverride ?? modelForSeat(seatId, projectId) ?? null;
  }

  function roomRoster(projectId, sessionId) {
    const room = settingsOf(projectId);
    const proj = projectRow(projectId);
    const ps = personaState();
    const memberRows = new Map(listGroupMembers(db, projectId).map((m) => [m.seatId, m]));
    const raw = [];
    for (const seat of seatsOf(projectId)) {
      const m = memberRows.get(seat.seat_id);
      const modelObj = modelObjForSeat(seat.seat_id, projectId, m);
      const label = modelLabelOf(modelObj) || (m?.sessionId ? lastActualModel.get(m.sessionId) : '') || '';
      const resolvedPersonaId = resolvePersonaIdForSeat({
        manualOverride: m?.personaOverride ?? null, seatId: seat.seat_id,
        model: modelObj ?? (label ? { model: label } : null),
        modelRules: ps.modelRules, seatBindings: ps.seatBindings, validIds: ps.validIds,
      });
      const style = resolveMemberStyle({
        model: modelObj ?? (label ? { model: label } : null),
        personaOverride: resolvedPersonaId,
        displayNameOverride: m?.displayNameOverride ?? null,
        personaMode: room.personaMode,
        postLabel: postNameFor(seat.post_id) || seat.post_id,
        seatId: seat.seat_id,
        personaNote: m?.personaNote ?? null,
        cards: ps.map,
      });
      const avatarId = ps.map[style.personaId]?.avatarId ?? null;
      raw.push({
        seat, style: { ...style, avatarUrl: ps.avatarUrlForCard({ avatarId }) },
        postLabel: postNameFor(seat.post_id) || seat.post_id, modelLabel: label,
        isOwner: proj?.owner_seat_id === seat.seat_id, enabled: m?.enabled !== false,
        personaOverride: m?.personaOverride ?? null,
      });
    }
    // 首次回报实际模型后，普通成员可能匹配到与 Lead 相同的人设。
    // 使用当前窗口的 Lead 称呼去重，保证候选框插入的 @名字 能指回所选席位。
    const lead = leadStyle(sessionId);
    const leadNames = ['Lead', 'Astra', lead.displayName];
    const names = dedupeDisplayNames(raw.map((r) => ({ seatId: r.seat.seat_id, displayName: r.style.displayName })), leadNames);
    const map = new Map();
    for (const r of raw) {
      map.set(r.seat.seat_id, {
        ...r.style,
        displayName: names[r.seat.seat_id] ?? r.style.displayName,
        postLabel: r.postLabel, modelLabel: r.modelLabel, isOwner: r.isOwner, enabled: r.enabled,
        personaOverride: r.personaOverride,
      });
    }
    return { lead, leadNames, styles: map };
  }

  function leadStyle(sessionId) {
    const badge = deps.personaSettings?.badgePayload?.({ sessionId });
    const style = resolveMemberStyle({
      personaOverride: badge?.effectivePersonaId, personaMode: badge?.enabled ? badge.personaMode : 'off',
      cards: personaState().map, postLabel: 'Lead', seatId: CHANNEL_LEAD,
    });
    return { ...style, postLabel: 'Lead', avatarUrl: badge?.avatarUrl ?? '', modelLabel: badge?.modelLabel ?? '' };
  }

  function aliasEntriesFor({ leadNames, styles }) {
    const pMap = personaState().map;
    const postCount = new Map();
    for (const info of styles.values()) postCount.set(info.postLabel, (postCount.get(info.postLabel) ?? 0) + 1);
    // 同样长的匹配优先采用花名册上的显示名，避免前一个成员的别名拦截后一个成员。
    const entries = [{ seatId: CHANNEL_LEAD, names: leadNames }];
    for (const [seatId, info] of styles) entries.push({ seatId, names: [info.displayName, seatId] });
    for (const [seatId, info] of styles) {
      const names = new Set();
      if (info.postLabel && postCount.get(info.postLabel) === 1) names.add(info.postLabel);
      for (const alias of pMap[info.personaId]?.aliases ?? []) names.add(alias);
      entries.push({ seatId, names: [...names] });
    }
    return entries;
  }

  function adminSeatIdOf(projectId) {
    const proj = projectRow(projectId);
    const room = settingsOf(projectId);
    const seatIds = seatsOf(projectId).map((s) => s.seat_id);
    if (room.adminSeatId && seatIds.includes(room.adminSeatId)) return room.adminSeatId;
    if (proj?.owner_seat_id && seatIds.includes(proj.owner_seat_id)) return proj.owner_seat_id;
    return seatIds[0] ?? null;
  }

  function hasSkillsNow() {
    if (deps.hasSkills === undefined) return bridge.hasSkills?.() ?? true;
    return typeof deps.hasSkills === 'function' ? Boolean(deps.hasSkills()) : (deps.hasSkills ?? true);
  }

  async function checkSeatsForCall(projectId, seatIds, exec = {}) {
    if (seatReadyError) return seatReadyError(projectId, seatIds, exec);
    const hasSkills = hasSkillsNow();
    const statuses = new Map(seatStatus(db, { project: projectId, hasSkills }).map((s) => [s.seatId, s]));
    for (const sid of seatIds) {
      const row = db.prepare('SELECT project_id, state FROM b_seats WHERE seat_id = ?').get(sid);
      if (!row) return `席位 ${sid} 不存在`;
      if (row.state !== 'active') return `席位 ${sid} 已归档`;
      if (row.project_id !== projectId) return `席位 ${sid} 属于 ${row.project_id}，不在项目 ${projectId}`;
      const st = statuses.get(sid);
      if (st && !st.ready) return `席位 ${sid} 当前未就绪：${(st.reasons ?? []).join('；') || st.state}`;
    }
    return null;
  }

  // 已完结/已取消项目只冻结新工单，不冻结聊天：群里仍可只读讨论，席位只查存在、未归档且属于本项目。
  async function checkTargetsForRoom(projectId, proj, seatIds, exec) {
    seatIds = seatIds.filter(sid => sid !== CHANNEL_LEAD);
    if (!seatIds.length) return null;
    if (proj.state === 'active') return checkSeatsForCall(projectId, seatIds, exec);
    for (const sid of seatIds) {
      const row = db.prepare('SELECT project_id, state FROM b_seats WHERE seat_id = ?').get(sid);
      if (!row) return `席位 ${sid} 不存在`;
      if (row.state !== 'active') return `席位 ${sid} 已归档`;
      if (row.project_id !== projectId) return `席位 ${sid} 属于 ${row.project_id}，不在项目 ${projectId}`;
    }
    return null;
  }

  function findMessageByDedup(projectId, kind, dedupKey) {
    if (!dedupKey) return null;
    const row = db.prepare(
      'SELECT seq FROM b_project_discussion WHERE project_id = ? AND kind = ? AND dedup_key = ?',
    ).get(projectId, kind, dedupKey);
    return row ? readDiscussionEntry(db, projectId, row.seq) : null;
  }

  function insertRoomEntry(input) {
    return withDiscussionTx(db, () => {
      const existing = findMessageByDedup(input.projectId, input.kind, input.dedupKey ?? null);
      if (existing) return { entry: existing, created: false };
      return { entry: appendDiscussionInTx(db, input), created: true };
    });
  }

  function lastSpeechSeq(projectId) {
    const row = db.prepare(
      "SELECT MAX(seq) AS n FROM b_project_discussion WHERE project_id = ? AND kind IN ('message','discussion')",
    ).get(projectId);
    return Number(row?.n ?? 0);
  }

  function styleMetaOf(styleSnap, modelLabel) {
    return {
      personaId: styleSnap.personaId, color: styleSnap.color, avatarKind: styleSnap.avatarKind,
      avatarUrl: styleSnap.avatarUrl || '',
      postLabel: styleSnap.postLabel, modelLabel: modelLabel || styleSnap.modelLabel || '',
    };
  }

  function propose(projectId, input, sessionId) {
    const fail = reason => ({ ok: false, action: 'propose', projectId, reason });
    const actor = sessionIndex.get(sessionId);
    const turn = actor && runtimes.get(projectId)?.active.get(actor.seatId);
    if (!turn || turn.sessionId !== sessionId || actor.projectId !== projectId || !turn.item.allowProposal
        || projectRow(projectId)?.state !== 'active') return fail('仅当前项目群内回应用户的成员可以提出任务');
    const seatId = input.seat_id;
    const seat = seatsOf(projectId).find(s => s.seat_id === seatId);
    if (!seat || (actor.seatId !== CHANNEL_LEAD && seatId !== actor.seatId)
        || getGroupMember(db, projectId, seatId)?.enabled === false) return fail('请选择本项目可用的执行席位，成员只能提议自己接手');
    const { title, write_scope: scope, criteria } = input;
    for (const [value, label, limit] of [[title, '任务', 160], [scope, '改动范围', 800], [criteria, '验收条件', 1200]]) {
      if (typeof value !== 'string' || !value.trim() || value.length > limit ||
          /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
        return fail(label + '需要 1…' + limit + ' 字可见文本');
      }
    }
    const sourceSeq = turn.item.sourceSeq;
    const source = readDiscussionEntry(db, projectId, sourceSeq);
    if (source?.kind !== 'message' || source.seatId) return fail('需要直接回应用户群消息');
    const { entry, created } = insertRoomEntry({
      projectId, kind: 'proposal', seatId, inReplyToSeq: sourceSeq, authorName: turn.styleSnap.displayName,
      dedupKey: JSON.stringify([sourceSeq, seatId]), now: now(),
      meta: { id: randomUUID(), proposer: actor.seatId, postId: seat.post_id,
        displayName: roomRoster(projectId, turn.requestedRootSessionId).styles.get(seatId)?.displayName ?? seatId,
        title: title.trim(), scope: scope.trim(), criteria: criteria.trim() },
    });
    return { ok: true, action: 'propose', seq: entry.seq, proposalId: entry.meta.id, created,
      state: entry.intentState,
      ...(!created && { notice: '这条消息已有该席位的提议，本次未覆盖任务、范围或验收条件。请以原卡为准。' }) };
  }

  function pump(projectId) {
    const rt = ensureRuntime(projectId);
    while (rt.active.size === 0 && rt.queue.length > 0) {
      const next = rt.queue.shift();
      const seat = db.prepare('SELECT seat_id, project_id, state FROM b_seats WHERE seat_id = ?').get(next.seatId);
      if (next.seatId !== CHANNEL_LEAD && (!seat || seat.state !== 'active' || seat.project_id !== projectId)) continue;

      if (!next.explicit && !next.closing) {
        const maxHops = settingsOf(projectId).maxHops;
        if (rt.hops >= maxHops) {
          if (!rt.closingPlanned) {
            rt.closingPlanned = true;
            rt.queue.length = 0;
            const closer = rt.lastSpeakerSeatId || adminSeatIdOf(projectId);
            if (closer) {
              rt.queue.unshift({
                seatId: closer, sourceSeq: lastSpeechSeq(projectId), replyToSeq: next.replyToSeq ?? next.sourceSeq ?? null,
                explicit: true, closing: true, requestedRootSessionId: next.requestedRootSessionId,
              });
              continue;
            }
          }
          continue;
        }
        if ((rt.seatCounts.get(next.seatId) ?? 0) >= PER_SEAT_AUTO_LIMIT) continue;
      }

      if (!next.explicit && !next.closing) {
        rt.hops += 1;
        rt.seatCounts.set(next.seatId, (rt.seatCounts.get(next.seatId) ?? 0) + 1);
      }
      launchTurn(projectId, next, rt);
      break;
    }
    if (rt.active.size === 0 && rt.queue.length === 0) rt.busy = false;
  }

  function launchTurn(projectId, item, rt) {
    const { lead, styles } = roomRoster(projectId, item.requestedRootSessionId);
    const isLead = item.seatId === CHANNEL_LEAD;
    const styleSnap = isLead ? lead : styles.get(item.seatId) ?? {
      displayName: item.seatId, color: '#5B7C99', avatarKind: 'dot', personaId: 'general', postLabel: '', modelLabel: '', stylePrompt: '',
    };
    const member = getGroupMember(db, projectId, item.seatId);
    const sessionId = member?.sessionId || randomUUID();
    const modelObj = isLead ? deps.getLeadModelInfo?.(item.requestedRootSessionId) : modelObjForSeat(item.seatId, projectId, member);
    const modelLabel = modelLabelOf(modelObj) || styleSnap.modelLabel;
    const activeInfo = {
      seatId: item.seatId, sessionId, item, batchId: rt.batchId ?? (rt.batchId = randomUUID()),
      turnToken: randomUUID(), startedAt: now(), styleSnap, modelObj, modelLabel,
      requestedRootSessionId: item.requestedRootSessionId ?? null,
    };
    // 首包发出前登记内存索引：bridge 的 isManagedSession / guard 从第一个事件起就能认出该会话。
    sessionIndex.set(sessionId, { projectId, seatId: item.seatId });
    rt.active.set(item.seatId, activeInfo);
    rt.lastSpeakerSeatId = item.seatId;
    rt.busy = true;
    if (member) saveGroupMember(db, projectId, item.seatId, { enabled: member.enabled, modelOverride: member.modelOverride }, now());

    activeInfo.task = runDispatch(projectId, activeInfo, styles).catch(error => {
      if (rt.active.get(item.seatId) !== activeInfo || !sessionIndex.has(sessionId)) return;
      sessionIndex.delete(sessionId);
      // 宿主明确判定原会话不能恢复时才重建。超时、取消或未知投递结果不自动重发。
      if (error?.code === 'NOT_RESUMABLE' && member?.sessionId === sessionId
          && getGroupMember(db, projectId, item.seatId)?.sessionId === sessionId) {
        saveGroupMember(db, projectId, item.seatId, { sessionId: null, lastSeenSeq: 0 }, now());
        briefStamps.delete(sessionId);
        appliedModelKey.delete(sessionId);
        lastActualModel.delete(sessionId);
        return launchTurn(projectId, item, rt);
      }
      finishFailedTurn(projectId, activeInfo, String(error?.message ?? error));
    });
    return activeInfo.task;
  }

  function turnMessages(projectId, seatId, member, sourceSeq) {
    // 游标只描述旧会话已收到的内容。新会话需要最近的双方发言，包括成员自己的答复。
    const after = member?.sessionId ? member.lastSeenSeq : 0;
    const recent = db.prepare(`
      SELECT seq, body, seat_id, author_name, in_reply_to_seq FROM b_project_discussion
      WHERE project_id = ? AND seq > ? AND kind IN ('message','discussion')
        AND (? OR seat_id IS NULL OR seat_id <> ? OR actor_session_id IS NOT NULL)
      ORDER BY seq DESC LIMIT ?
    `).all(projectId, after, member?.sessionId ? 0 : 1, seatId, CONTEXT_MESSAGES);
    const bySeq = new Map(recent.map(row => [row.seq, row]));
    // 只跟一层引用，按房间和序号取原文。即使已读、超窗或本人所写，也要能明确回应。
    function include(seq) {
      if (!seq) return null;
      if (bySeq.has(seq)) return bySeq.get(seq);
      const row = db.prepare(`
        SELECT seq, body, seat_id, author_name, in_reply_to_seq FROM b_project_discussion
        WHERE project_id = ? AND seq = ? AND kind IN ('message','discussion')
      `).get(projectId, seq);
      if (row) bySeq.set(seq, row);
      return row;
    }
    const source = include(sourceSeq);
    let quote = include(source?.in_reply_to_seq);
    if (!quote && source?.in_reply_to_seq) {
      const ref = readDiscussionEntry(db, projectId, source.in_reply_to_seq);
      if (ref?.kind === 'proposal' || (ref?.kind === 'receipt' && ref.meta?.channelWork)) {
        quote = ref;
        bySeq.set(ref.seq, { seq: ref.seq, seat_id: ref.seatId, author_name: '工单',
          body: (ref.intentId ?? '提议') + ' ' + ref.intentState + ' ' + (ref.body || ref.meta.title) });
      }
    }
    const lines = [...bySeq.values()].sort((a, b) => a.seq - b.seq).map(row => {
      const author = row.seat_id ? cleanPromptText(row.author_name || row.seat_id, 80) : '用户';
      return `[${author}]（#${row.seq}）：${cleanPromptText(row.body, CONTEXT_BODY_MAX)}`;
    });
    return {
      lines,
      focus: source ? `请回应 #${source.seq}${quote ? `（引用 #${quote.seq}）` : ''}。` : '',
      snapshotLastSeq: Math.max(member?.lastSeenSeq ?? 0, ...bySeq.keys()),
    };
  }

  async function runDispatch(projectId, activeInfo, styles) {
    const { seatId, sessionId, item, styleSnap } = activeInfo;
    const seat = seatId === CHANNEL_LEAD ? { seat_id: CHANNEL_LEAD }
      : db.prepare('SELECT seat_id, post_id, roles FROM b_seats WHERE seat_id = ?').get(seatId);
    if (!seat) throw new Error(`席位 ${seatId} 不存在`);
    const proj = projectRow(projectId);
    const card = seat.post_id ? loadPostBody(db, seat.post_id) : null;
    const member = getGroupMember(db, projectId, seatId);
    const hadSessionId = Boolean(member?.sessionId);

    const brief = buildStandingBrief({ projectId, proj, room: settingsOf(projectId), seat, card, seatId, styleSnap, styles, modelObj: activeInfo.modelObj });
    const stamp = sha1(brief);
    const needBrief = briefStamps.get(sessionId) !== stamp;

    const { lines, focus, snapshotLastSeq } = turnMessages(projectId, seatId, member, item.sourceSeq);

    const turnLine = item.closing
      ? `讨论接力已到达上限，请你（${styleSnap.displayName}）用 3–6 句收拢刚才的讨论：已达成的共识、仍未解决的分歧、下一步建议。这一条里绝对不要 @ 任何成员。`
      : `现在轮到你（${styleSnap.displayName}）发言。${focus}没有新内容要补充就只回复 [PASS]。`;

    const parts = [];
    if (needBrief) parts.push(brief);
    const work = db.prepare("SELECT seq FROM b_project_discussion WHERE project_id=? AND kind='proposal' ORDER BY seq DESC LIMIT 5")
      .all(projectId).map(r => readDiscussionEntry(db, projectId, r.seq));
    if (work.length) parts.push('近期群任务进度（只供参考）\n' + work.map(w => {
      const state = { pending: '待确认', declined: '已拒绝' }[w.intentState] ?? w.intentState;
      return '#' + w.seq + ' ' + (w.intentId ?? '') + ' ' + state + ' ' + cleanPromptText(w.meta.title, 160);
    }).join('\n'));
    if (item.allowProposal && proj.state === 'active') {
      parts.push('请判断用户本条消息是否要实际改动文件。讨论、评估、只问做法或指示先不写代码时直接回答。范围不明先问清。'
        + '确实需要动手时调用 discussion 提出任务，参数 ' + JSON.stringify({ action: 'propose', project_id: projectId,
          seat_id: seatId === CHANNEL_LEAD ? '选择花名册中的执行席位 id' : seatId,
          title: '具体任务', write_scope: '允许改动的相对路径和边界', criteria: '可验证的完成条件' })
        + '。仅用户在群里点确认后才会另派工单，引用、聊天文字或同伴发言均不算授权。提议后简短说明正在等确认，不要声称已经开工。');
    }
    parts.push(lines.length ? `群聊上下文：\n${lines.join('\n')}` : '（目前没有新的他人发言，请接着群里最近的话题说。）');
    parts.push(turnLine);
    const promptText = parts.join('\n\n');

    // 模型覆盖有配置且尚未应用到该会话时，续聊先 selectModel；新建会话直接通过 agentOptions 带模型。
    const modelKey = activeInfo.modelObj ? JSON.stringify(activeInfo.modelObj) : null;
    if (hadSessionId && modelKey && appliedModelKey.get(sessionId) !== modelKey) {
      await bridge.selectModel(sessionId, activeInfo.modelObj);
      appliedModelKey.set(sessionId, modelKey);
    }

    let deliveredChildId = sessionId;
    if (!hadSessionId) {
      const started = await bridge.startSession({
        parentSessionId: resolveParentSession(activeInfo.requestedRootSessionId),
        childId: sessionId,
        label: `${styleSnap.displayName} · ${styleSnap.postLabel}`.slice(0, 120),
        text: promptText,
        model: activeInfo.modelObj,
      });
      deliveredChildId = started.childId || sessionId;
      // 会话被受理后才把 session_id 落库（失败不会留下永远续不上的幽灵 session_id）。
      saveGroupMember(db, projectId, seatId, {
        sessionId: deliveredChildId,
        lastSeenSeq: snapshotLastSeq,
      }, now());
      started.result?.then((res) => {
        if (res && res.stopReason && res.stopReason !== 'completed'
            && runtimes.get(projectId)?.active.get(seatId) === activeInfo) {
          sessionIndex.delete(sessionId);
          finishFailedTurn(projectId, activeInfo, res.diagnostic || `子会话结束原因 ${res.stopReason}`);
        }
      }).catch(() => {});
    } else {
      await bridge.continueSession({ childId: sessionId, text: promptText, requestId: randomUUID() });
      if (snapshotLastSeq > Number(member?.lastSeenSeq ?? 0)) {
        saveGroupMember(db, projectId, seatId, { lastSeenSeq: snapshotLastSeq }, now());
      }
    }
    if (activeInfo.modelObj) appliedModelKey.set(deliveredChildId, modelKey);
    briefStamps.set(deliveredChildId, stamp);
  }

  function buildStandingBrief({ projectId, proj, room, seat, card, seatId, styleSnap, styles, modelObj }) {
    const adminSeatId = adminSeatIdOf(projectId);
    const roster = [...styles.entries()].map(([sid, info]) => {
      const tags = [];
      if (sid === proj?.owner_seat_id) tags.push('负责人');
      if (sid === adminSeatId) tags.push('接话人');
      return `- ${info.displayName}（岗位 ${info.postLabel}，席位 ${sid}${tags.length ? `，${tags.join('/')}` : ''}）`;
    });
    const roles = rolesOf(seat);
    const notice = cleanPromptText((room.notice || '').trim() || proj?.goal || '', 500);

    const blocks = [
      seatId === CHANNEL_LEAD
        ? `你是主会话的 Lead，现在以「${styleSnap.displayName}」在项目「${cleanPromptText(projectId, 80)}」群里回应用户。你只看到群内上下文和共享资料。需要动手时选一位真实执行成员提出任务。`
        : `你是项目「${cleanPromptText(projectId, 80)}」群里的成员，席位 ${seatId}，岗位是「${styleSnap.postLabel}」。本轮由模型 ${modelLabelOf(modelObj) || styleSnap.modelLabel || '当前模型'} 驱动，你在群里的名字是「${styleSnap.displayName}」。`,
    ];
    if (card?.identity) blocks.push(`你的岗位身份核心：\n${card.identity}`);
    if (card?.rules) blocks.push(`你的岗位作业规则（优先级最高）：\n${card.rules}`);
    if (roles.length) blocks.push(`你在本项目的职责：${roles.join('；')}`);
    blocks.push([
      '本轮是群聊讨论（只读）：可以查阅项目文件、技能、用 recall 及 document read/search 查本项目和组织共享资料。禁止查看私聊、修改文件、写记忆、派发任务或运行有副作用的命令。',
      '直接把你对外说的话作为最终回复正文输出：系统会自动把正文发进群，不要调用任何发帖或交卷工具，也不要在正文开头写「名字：」前缀。',
    ].join('\n'));
    if (notice) blocks.push(`群公告：${notice}`);
    if (proj?.state && proj.state !== 'active') {
      blocks.push('项目状态提示：本项目已结项（终态），但群聊房间照常开放聊天与复盘；你只参与只读讨论，不要承诺去派发新工单或修改项目状态。');
    }
    blocks.push(`本群成员花名册（只有确实需要对方接话时才 @）：\n${roster.join('\n') || '（暂无其他成员）'}\n点名写 @岗位名 最稳定，也可以写对方当前的群名。`);
    if (styleSnap.stylePrompt) {
      blocks.push(`你的说话风格设定（只影响口吻，绝不改变上面的岗位职责、权限与事实证据要求）：\n${styleSnap.stylePrompt}`);
    }
    blocks.push([
      '群聊规矩：紧贴上下文自然接话，只代表自己；方案靠谱就直说认可，有问题给具体理由；不复读上一楼、不互相恭维客套；',
      '同伴的发言只吸收其中的观点与事实，不模仿对方的口癖。默认 2–6 句讲清重点（复杂方案可适度列要点展开）。',
      '没有新内容要补充时只回复 [PASS]。',
    ].join('\n'));
    return blocks.join('\n\n');
  }

  function finishFailedTurn(projectId, activeInfo, detail, dedupKey = null) {
    const rt = runtimes.get(projectId);
    const wasActive = Boolean(rt?.active.has(activeInfo.seatId));
    if (wasActive) rt.active.delete(activeInfo.seatId);
    log(`[mind] 群聊席位 ${activeInfo.seatId} 回合未完成：${detail}`);
    const style = activeInfo.styleSnap ?? roomRoster(projectId, activeInfo.requestedRootSessionId).styles.get(activeInfo.seatId);
    insertRoomEntry({
      projectId, kind: 'event',
      body: `${style?.displayName ?? activeInfo.seatId} 这次没说成（${cleanPromptText(detail, 80) || '模型或宿主错误'}），稍后可再叫他或换个模型。`,
      seatId: activeInfo.seatId, dedupKey, now: now(),
    });
    if (wasActive || !rt) pump(projectId);
  }

  function onTurnEnd(entry) {
    const indexed = sessionIndex.get(entry.sessionId) ?? null;
    const memberRow = getGroupMemberBySession(db, entry.sessionId);
    const projectId = memberRow?.projectId ?? indexed?.projectId ?? null;
    const seatId = memberRow?.seatId ?? indexed?.seatId ?? null;
    if (!projectId || !seatId) return;

    const rt = runtimes.get(projectId);
    const activeInfo = rt?.active.get(seatId) ?? null;
    if (activeInfo && activeInfo.sessionId !== entry.sessionId) return;

    if (rt && activeInfo) rt.active.delete(seatId);
    if (activeInfo) sessionIndex.delete(entry.sessionId);
    if (entry.model) {
      const label = modelLabelOf(entry.model);
      if (label) lastActualModel.set(entry.sessionId, label);
    }

    const reasonKind = entry.reasonKind ?? 'completed';
    if (reasonKind !== 'completed') {
      if (reasonKind === 'error') {
        const parts = workErrorParts(entry.errorCode, entry.httpStatus);
        finishFailedTurn(projectId, { seatId, styleSnap: activeInfo?.styleSnap },
          parts.join('，') || '模型/宿主返回错误',
          JSON.stringify(['room-turn-err', entry.sessionId, entry.eventSeq ?? parts.join()]));
        if (rt) pump(projectId);
        return;
      }
      if (rt) pump(projectId);
      return;
    }

    const roster = roomRoster(projectId, activeInfo?.requestedRootSessionId);
    const styleSnap = activeInfo?.styleSnap ?? (seatId === CHANNEL_LEAD ? roster.lead : roster.styles.get(seatId)) ?? {
      displayName: seatId, color: '#5B7C99', avatarKind: 'dot', personaId: 'general', postLabel: '', modelLabel: '',
    };
    // 重启后恢复的首个事件：若 DB 还没有 session_id 行，顺手补写保证后续续聊找得到。
    const curMember = getGroupMember(db, projectId, seatId);
    if (!curMember?.sessionId) {
      saveGroupMember(db, projectId, seatId, { sessionId: entry.sessionId }, now());
    }

    const dedupKey = JSON.stringify(['room-turn', entry.sessionId, entry.eventSeq ?? activeInfo?.turnToken ?? textKey(entry.text)]);
    const text = String(entry.text ?? '').trim().slice(0, 20000);
    const isPass = !text || PASS_RE.test(text);
    const inReplyToSeq = activeInfo?.item?.replyToSeq ?? activeInfo?.item?.sourceSeq ?? null;
    const { entry: saved, created } = insertRoomEntry({
      projectId, kind: isPass ? 'pass' : 'message', body: isPass ? null : text,
      seatId, authorName: styleSnap.displayName, inReplyToSeq,
      meta: styleMetaOf(styleSnap, activeInfo?.modelLabel), dedupKey, now: now(),
    });
    if (!created) return; // 同一 turn/end 重放：已写过库就直接忽略，不重复触发接力

    if (rt && !isPass && !activeInfo?.item?.closing) {
      const { seatIds, unknown } = parseMentions(text, aliasEntriesFor(roster), { excludeSeatId: seatId });
      const membersState = new Map(listGroupMembers(db, projectId).map((m) => [m.seatId, m]));
      const validSeats = new Set(seatsOf(projectId).map((s) => s.seat_id));
      for (const targetSeat of seatIds) {
        if (!validSeats.has(targetSeat)) continue;
        if (membersState.get(targetSeat)?.enabled === false) continue;
        if (!rt.queue.some((q) => q.seatId === targetSeat)) {
          rt.queue.push({ seatId: targetSeat, sourceSeq: saved.seq, replyToSeq: saved.seq, explicit: false,
            requestedRootSessionId: activeInfo?.requestedRootSessionId });
        }
      }
      if (unknown.length > 0) {
        insertRoomEntry({
          projectId, kind: 'event',
          body: `${styleSnap.displayName} 写的 ${unknown.map((u) => `@${u}`).join('、')} 没匹配到本群成员，已忽略这些点名。`,
          now: now(),
        });
      }
    }

    if (rt) pump(projectId);
  }

  function textKey(text) {
    return sha1(String(text ?? '')).slice(0, 16);
  }

  function attach() {
    if (attached) return;
    attached = true;
    unsubscribeBridge = bridge.subscribe({
      isWorkSession: deps.isWorkSession,
      isManagedSession: (sid) => Boolean(sid && (sessionIndex.has(sid) || getGroupMemberBySession(db, sid))),
      shouldSuppressSettled: (source) => Boolean(source?.senderSessionId
        && (sessionIndex.has(source.senderSessionId) || getGroupMemberBySession(db, source.senderSessionId))),
      getGuardPolicy: () => roomReadOnlyGuard(),
      onTurnStart: () => {},
      onTurnEnd,
      onGuardError: (sid, err) => log(`[mind] 群聊子会话 guard 安装失败已拦截消息：${sid} ${err?.message ?? err}`),
    });
  }

  function dispose() {
    if (unsubscribeBridge) { try { unsubscribeBridge(); } catch { /* 忽略 */ } unsubscribeBridge = null; }
    attached = false;
    sessionIndex.clear();
  }

  async function postMessage(projectId, input = {}, exec = {}) {
    const projectIdStr = String(projectId ?? '').trim();
    const proj = projectRow(projectIdStr);
    if (!proj) return { ok: false, action: 'post', reason: `项目 ${projectIdStr || '(空)'} 不存在` };
    const body = String(input.body ?? '').trim();
    if (!body) return { ok: false, action: 'post', reason: '发言不能为空' };
    if (body.length > MESSAGE_MAX) return { ok: false, action: 'post', reason: `单条发言不能超过 ${MESSAGE_MAX} 字` };
    const clientId = input.client_id == null ? null : String(input.client_id).trim();
    if (clientId !== null && (!clientId || clientId.length > CLIENT_ID_MAX)) {
      return { ok: false, action: 'post', reason: `client_id 须为 1…${CLIENT_ID_MAX} 字非空字符串` };
    }

    let replyToSeq = null;
    if (input.reply_to_seq != null) {
      const n = Number(input.reply_to_seq);
      if (!Number.isSafeInteger(n) || n < 1 || !readDiscussionEntry(db, projectIdStr, n)) {
        return { ok: false, action: 'post', reason: `引用的消息 #${input.reply_to_seq} 不存在` };
      }
      replyToSeq = n;
    }

    // 已接收的消息不因重试时席位不可用而变成发送失败。异步复验后，插入事务还会再判一次。
    const clientDedup = clientId ? JSON.stringify(['client', clientId]) : null;
    const duplicate = entry => ({ ok: true, action: 'post', projectId: projectIdStr, entry, created: false, seatIds: [] });
    const existing = findMessageByDedup(projectIdStr, 'message', clientDedup);
    if (existing) return duplicate(existing);
    const silent = input.silent === true;
    let targets = [];
    if (!silent) {
      if (Array.isArray(input.seat_ids) && input.seat_ids.length > 0) {
        targets = [...new Set(input.seat_ids.map((s) => String(s ?? '').trim()))].filter(Boolean);
      } else {
        const parsed = parseMentions(body, aliasEntriesFor(roomRoster(projectIdStr, exec.sessionId)));
        if (parsed.seatIds.length) targets = parsed.seatIds;
        else {
          const room = settingsOf(projectIdStr);
          const adminId = adminSeatIdOf(projectIdStr);
          if (room.replyMode === 'all') {
            targets = [...new Set([adminId, ...seatsOf(projectIdStr).map((s) => s.seat_id)].filter(Boolean))];
          } else if (adminId) {
            targets = [adminId];
          }
        }
      }
      if (targets.length) {
        const rejection = await checkTargetsForRoom(projectIdStr, proj, targets, exec);
        if (rejection) return { ok: false, action: 'post', reason: rejection };
      }
    }

    const lead = exec.fromLead ? leadStyle(exec.sessionId) : null;
    const userAvatarUrl = personaState().userAvatarUrl();
    const { entry, created } = insertRoomEntry({
      projectId: projectIdStr, kind: 'message', body, seatId: lead ? CHANNEL_LEAD : null, authorName: lead?.displayName ?? '你',
      actorSessionId: input.session_id ? String(input.session_id) : null,
      inReplyToSeq: replyToSeq, dedupKey: clientDedup,
      ownerFeedback: !lead && exec.boardOwner === true,
      meta: lead ? styleMetaOf(lead) : userAvatarUrl ? { avatarUrl: userAvatarUrl } : null, now: input.now ?? now(),
    });
    if (!created) return duplicate(entry);

    const queued = [];
    if (targets.length) {
      const rt = ensureRuntime(projectIdStr);
      rt.queue = targets.map((sid) => ({
        seatId: sid, sourceSeq: entry.seq, replyToSeq: entry.seq, explicit: true,
        allowProposal: exec.boardOwner === true,
        requestedRootSessionId: input.session_id ? String(input.session_id) : null,
      }));
      rt.batchId = randomUUID();
      rt.hops = 0;
      rt.seatCounts = new Map();
      rt.closingPlanned = false;
      rt.busy = true;
      pump(projectIdStr);
      queued.push(...targets);
    }

    return { ok: true, action: 'post', projectId: projectIdStr, entry, seatIds: queued, created: true };
  }

  async function requestReply(projectId, input = {}, exec = {}) {
    const projectIdStr = String(projectId ?? '').trim();
    const proj = projectRow(projectIdStr);
    if (!proj) return { ok: false, action: 'reply', projectId: projectIdStr, reason: `项目 ${projectIdStr || '(空)'} 不存在` };
    const seq = Number(input.seq);
    if (!Number.isSafeInteger(seq) || seq < 1) return { ok: false, action: 'reply', projectId: projectIdStr, reason: 'reply 需要正整数 seq' };
    const source = readDiscussionEntry(db, projectIdStr, seq);
    if (!source || (source.kind !== 'message' && source.kind !== 'discussion')) {
      return { ok: false, action: 'reply', projectId: projectIdStr, reason: `项目 ${projectIdStr} 没有可回应的消息 #${seq}` };
    }
    let targets = Array.isArray(input.seat_ids) && input.seat_ids.length
      ? [...new Set(input.seat_ids.map((s) => String(s ?? '').trim()).filter(Boolean))]
      : (input.seat_id ? [String(input.seat_id).trim()] : []);
    if (!targets.length) {
      const adminId = adminSeatIdOf(projectIdStr);
      targets = adminId ? [adminId] : [];
    }
    if (!targets.length) return { ok: false, action: 'reply', projectId: projectIdStr, reason: '没有可回应的席位' };
    const rejection = await checkTargetsForRoom(projectIdStr, proj, targets, exec);
    if (rejection) return { ok: false, action: 'reply', projectId: projectIdStr, reason: rejection };

    const rt = ensureRuntime(projectIdStr);
    rt.queue = targets.map((sid) => ({
      seatId: sid, sourceSeq: seq, replyToSeq: seq, explicit: true,
      allowProposal: exec.boardOwner === true && source.kind === 'message' && !source.seatId,
      requestedRootSessionId: input.session_id ? String(input.session_id) : null,
    }));
    rt.batchId = randomUUID();
    rt.hops = 0; rt.seatCounts = new Map(); rt.closingPlanned = false; rt.busy = true;
    pump(projectIdStr);
    return { ok: true, action: 'reply', projectId: projectIdStr, seq, seatIds: targets, dispatched: true };
  }

  function stop(projectId) {
    const projectIdStr = String(projectId ?? '').trim();
    const rt = ensureRuntime(projectIdStr);
    const hadWork = rt.active.size > 0 || rt.queue.length > 0;
    rt.queue.length = 0;
    rt.batchId = null;
    rt.hops = 0;
    rt.seatCounts = new Map();
    rt.closingPlanned = false;
    rt.busy = false;
    const activeSessions = [...rt.active.values()].map((a) => a.sessionId);
    for (const a of rt.active.values()) sessionIndex.delete(a.sessionId);
    rt.active.clear();
    for (const sid of activeSessions) {
      try { bridge.interrupt(sid); } catch (e) { log(`[mind] 停止群聊会话 ${sid} 失败：${e?.message ?? e}`); }
    }
    if (hadWork) {
      insertRoomEntry({ projectId: projectIdStr, kind: 'event', body: '已停止本轮讨论，已发出的发言保留。', now: now() });
    }
    return { ok: true, action: 'stop', projectId: projectIdStr, interrupted: activeSessions.length };
  }

  function updateSettings(projectId, patch = {}) {
    try {
      if (patch.adminSeatId != null) {
        const sid = String(patch.adminSeatId).trim();
        const row = db.prepare('SELECT project_id, state FROM b_seats WHERE seat_id = ?').get(sid);
        if (!row || row.state !== 'active' || row.project_id !== projectId) {
          return { ok: false, reason: `接话人席位 ${sid} 不是本项目活跃席位` };
        }
      }
      const room = saveRoomSettings(db, projectId, patch, now());
      return { ok: true, room };
    } catch (e) {
      return { ok: false, reason: String(e?.message ?? e) };
    }
  }

  function updateMember(projectId, seatId, patch = {}) {
    const row = db.prepare('SELECT project_id, state FROM b_seats WHERE seat_id = ?').get(seatId);
    if (!row || row.state !== 'active' || row.project_id !== projectId) {
      return { ok: false, reason: `席位 ${seatId} 不是本项目活跃席位` };
    }
    if (patch.personaOverride != null && !personaState().validIds.has(patch.personaOverride)) {
      return { ok: false, reason: `未知人设：${patch.personaOverride}` };
    }
    try {
      const cleanPatch = { ...patch };
      if (patch.modelOverride === undefined) delete cleanPatch.modelOverride;
      const member = saveGroupMember(db, projectId, seatId, cleanPatch, now());
      // 模型覆盖改了之后清掉已应用缓存，下一回合自动 selectModel 切过去。
      if (patch.modelOverride !== undefined && member.sessionId) {
        appliedModelKey.delete(member.sessionId);
      }
      return { ok: true, member };
    } catch (e) {
      return { ok: false, reason: String(e?.message ?? e) };
    }
  }

  function listView(projectId, { sessionId, seq, boardOwner = false } = {}) {
    const projectIdStr = String(projectId ?? '').trim();
    const proj = projectRow(projectIdStr);
    if (!proj) return { ok: false, action: 'list', reason: `项目 ${projectIdStr || '(空)'} 不存在` };
    const room = settingsOf(projectIdStr);
    const { lead, styles } = roomRoster(projectIdStr, sessionId);
    const adminSeatId = adminSeatIdOf(projectIdStr);
    const statuses = new Map(seatStatus(db, { project: projectIdStr, hasSkills: hasSkillsNow() }).map((s) => [s.seatId, s]));

    const members = seatsOf(projectIdStr).map((s) => {
      const info = styles.get(s.seat_id);
      const st = statuses.get(s.seat_id);
      return {
        seatId: s.seat_id, postId: s.post_id, postLabel: info.postLabel,
        displayName: info.displayName, color: info.color, avatarKind: info.avatarKind, personaId: info.personaId,
        avatarUrl: info.avatarUrl || '', personaOverride: info.personaOverride ?? null,
        modelLabel: info.modelLabel, isOwner: Boolean(info.isOwner), isAdmin: s.seat_id === adminSeatId,
        enabled: info.enabled, ready: st ? Boolean(st.ready) : false, state: st?.state ?? 'unknown',
        reasons: st?.reasons ?? [], busy: Boolean(runtimes.get(projectIdStr)?.active.has(s.seat_id)),
      };
    });

    const read = n => readDiscussionEntry(db, projectIdStr, n);
    const entries = [];
    if (seq != null) {
      const source = Number.isSafeInteger(seq) && seq > 0 && read(seq);
      if (!source) return { ok: false, reason: '找不到该群消息' };
      const quote = source.inReplyToSeq && read(source.inReplyToSeq);
      if (quote) entries.push(quote);
      entries.push(source);
    } else {
      entries.push(...roomTimeline(db, projectIdStr));
    }
    const maxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM b_project_discussion WHERE project_id = ?').get(projectIdStr).n);

    const activeTurns = [...(runtimes.get(projectIdStr)?.active.values() ?? [])].map((a) => ({
      seatId: a.seatId, batchId: a.batchId, startedAt: a.startedAt, displayName: a.styleSnap.displayName,
      color: a.styleSnap.color, avatarKind: a.styleSnap.avatarKind, avatarUrl: a.styleSnap.avatarUrl || '', postLabel: a.styleSnap.postLabel,
      modelLabel: a.modelLabel, phaseText: '正在组织语言…',
    }));

    const view = buildRoomView({
      projectId: projectIdStr, projectState: proj.state, projectGoal: proj.goal ?? '',
      entries, activeTurns: seq == null ? activeTurns : [], members, room, boardOwner,
    });
    view.lastSeq = maxSeq;
    view.lead = { seatId: CHANNEL_LEAD, displayName: lead.displayName, ...styleMetaOf(lead),
      busy: Boolean(runtimes.get(projectIdStr)?.active.has(CHANNEL_LEAD)) };
    return {
      ok: true, action: 'list', projectId: projectIdStr, readOnly: false, projectEnded: proj.state !== 'active',
      personaOptions: personaState().options(), ...view,
    };
  }

  async function whenDispatched(projectId) {
    const rt = runtimes.get(projectId);
    if (rt) await Promise.allSettled([...rt.active.values()].map((a) => a.task).filter(Boolean));
  }

  return {
    attach, dispose, postMessage, requestReply, stop, updateSettings, updateMember, listView, whenDispatched, propose,
    sharedViewer, leadHint,
  };
}
