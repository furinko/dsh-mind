/**
 * 心智空间的认证读写操作（经宿主认证接口或命令调用）。
 *
 * 授权只读宿主注入的调用方身份（`args2.agent`），不接受输入自报。
 * 业务状态机全在各自模块：这里只收窄入口与错误形状，不复制第二套判定。
 *
 * @module mind/board-actions
 */
import { closeIntent, reopenIntent, retryDelegatedIntent } from './intents.js';
import { executeDiscussion } from './discussions.js';
import { decideChannelWork } from './channel-work.js';
import { callerIsRoot, callerSessionId } from './host/caller.js';
import { writeDoc, updateDoc, getDoc, searchDocs, listDocs, listDocRevisions, getDocRevision, restoreDocRevision, deleteDoc } from './docs.js';
import { saveSkillDraft, getSkillDraft, deleteSkillDraft, exportDraft, listDrafts, importSkillFile } from './skill-mine.js';
import { setCandidateStatus, prepareCandidate, listCandidates } from './doc-candidates.js';
import { recall as recallItems } from './recall.js';
import { updatePostSkills } from './posts.js';
import { setSeatSkillMounted } from './skill-mounts.js';
import { liveReadiness, recomputeSeatSkillRefs } from './org.js';
import { skillView } from './host/skill-view.js';
import { learningAction } from './learning-board.js';
import { leadBoardAction } from './lead-review.js';

const rootDocViewer = { lead: true };

const PERSONA_SETTINGS_ACTIONS = new Set([
  'persona_config_get', 'persona_card_save', 'persona_card_delete', 'persona_mount_save',
  'lead_persona_save', 'card_avatar_save', 'user_avatar_save',
  'avatar_upload', 'avatar_delete', 'persona_import', 'lead_persona_badge',
]);

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} input 看板动作 JSON
 * @param {any} args2 宿主给的命令上下文（含 agent）
 * @param {any} [env] apply 闭包环境（读取 ctx.get('skills')）
 */
export function executeBoardAction(db, input = {}, args2 = {}, env = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, action: '(空)', reason: '看板操作参数必须是 JSON 对象' };
  }
  const action = String(input.action ?? '').trim();
  const id = String(input.id ?? '').trim();
  // 身份只从宿主上下文取：根会话是 Lead；子代理或拿不到身份的一律不是。
  const caller = {
    callerIsLead: callerIsRoot(args2),
    callerSessionId: callerSessionId(args2),
    childBusy: env.childBusy,
  };
  const denied = () => ({ ok: false, action, reason: `看板动作 ${action} 只允许有宿主会话身份的根 Lead；子代理与缺少会话身份的调用均被拒绝` });
  try {
    if (action.startsWith('private_')) {
      if (args2?.boardOwner !== true || !caller.callerIsLead || !env.leadReview) return denied();
      return { action, ...leadBoardAction(db, { ...input, action, id }, env.leadReview) };
    }
    if (action.startsWith('learning_')) {
      if (args2?.boardOwner !== true || !caller.callerIsLead) return denied();
      return learningAction(db, { ...input, action, id }, env);
    }
    if (action === 'close') {
      if (!id) return { ok: false, action, reason: '看板操作缺少任务 id' };
      const verdict = String(input.verdict ?? '').trim();
      if (verdict !== 'done' && verdict !== 'rejected') {
        return { ok: false, action, id, reason: '看板只能验收通过（done）或打回（rejected）；取消等控制面动作请在对话中操作' };
      }
      const note = typeof input.note === 'string' ? input.note : '';
      return { action, ...closeIntent(db, { id, verdict, note, lessonChecks: input.lesson_checks, ...caller }) };
    }
    if (action === 'reopen') {
      if (!id) return { ok: false, action, reason: '看板操作缺少任务 id' };
      if (env.get && caller.callerIsLead) {
        return liveReadiness(db, env, args2, { intentId: id }).then(readiness => ({ action, ...reopenIntent(db, { id, ...caller, readiness }) }))
          .catch(e => ({ ok: false, action, id, reason: e.message }));
      }
      return { action, ...reopenIntent(db, { id, ...caller }) };
    }

    // ── 讨论读写与卡死工单退回重派：与 agent 工具/命令共用同一领域函数，不复制 SQL 或权限 ──
    if (action.startsWith('discussion_')) {
      const sub = action.slice('discussion_'.length);
      if (['confirm', 'dismiss', 'review', 'rework'].includes(sub)) {
        if (args2.boardOwner !== true || !caller.callerIsLead) return denied();
        return decideChannelWork(db, input, env, args2)
          .catch(error => ({ ok: false, action, reason: String(error?.message ?? error) }));
      }
      if (!['list', 'post', 'reply', 'stop', 'settings', 'member'].includes(sub)) {
        return { ok: false, action, reason: `未知讨论动作：${sub}` };
      }
      return executeDiscussion(db, { ...input, action: sub }, env, args2);
    }
    if (action === 'retry') {
      if (!caller.callerIsLead) return denied();
      if (!id) return { ok: false, action, reason: 'retry 需要任务 id' };
      if (typeof env.delivery !== 'function') {
        return { ok: false, action, id, reason: '宿主适配器未提供 delivery 派活端口' };
      }
      const runRetry = async () => {
        const readiness = env.get ? await liveReadiness(db, env, args2, { intentId: id }) : undefined;
        const ports = env.delivery(args2);
        return {
          action,
          ...await retryDelegatedIntent(db, {
            id,
            callerIsLead: true,
            callerSession: caller.callerSessionId,
            readiness,
            provider: input.provider,
            model: input.model,
            reasoningEffort: input.reasoning_effort,
            note: input.note,
            childBusy: env.childBusy,
            ...ports,
          }),
        };
      };
      return runRetry().catch((e) => ({ ok: false, action, id, reason: String(e?.message ?? e) }));
    }

    // ── 人设与头像用户设置（仅根 Lead/认证看板 owner；业务校验全在 personaSettings）──
    if (PERSONA_SETTINGS_ACTIONS.has(action)) {
      if (!caller.callerIsLead && args2?.boardOwner !== true) return denied();
      const ps = env.personaSettings;
      if (!ps) return { ok: false, action, reason: '人设设置服务未挂载（纯记忆模式下不可用）' };
      switch (action) {
        case 'persona_config_get': return ps.getConfigPayload();
        case 'persona_card_save': return ps.saveUserCard(input.card);
        case 'persona_card_delete': return ps.deleteUserCard(input.persona_id);
        case 'persona_mount_save': return ps.saveMounts({ modelRules: input.model_rules, seatBindings: input.seat_bindings });
        case 'lead_persona_save': return ps.saveLeadPersona(input.lead_persona ?? input.patch);
        case 'card_avatar_save': return ps.saveCardAvatar(input.persona_id, input.avatar_id ?? null);
        case 'user_avatar_save': return ps.saveUserAvatar(input.avatar_id ?? null);
        case 'avatar_upload': return ps.uploadAvatar(input);
        case 'avatar_delete': return ps.deleteAvatar(input.avatar_id);
        case 'persona_import': return ps.importCardsJson(input.json_text);
        case 'lead_persona_badge': return ps.badgePayload({ sessionId: input.session_id ?? caller.callerSessionId });
        default: return { ok: false, action, reason: `未支持的人设设置动作：${action}` };
      }
    }

    // ── 记忆正文详情（仅根 Lead；复用 recall 视角与投影，快照本身不带正文）──
    if (action === 'memory_get') {
      if (!caller.callerIsLead) return denied();
      if (!id) return { ok: false, action, reason: 'memory_get 需要 id' };
      const out = recallItems(db, { ids: [id], viewer: rootDocViewer, enforceScope: true });
      const item = Array.isArray(out?.items) ? out.items.find((x) => x.id === id) : null;
      if (!item) return { ok: false, action, id, reason: `记忆不存在或不可见：${id}` };
      return { ok: true, action, item };
    }

    // ── 文档手动管理（仅根 Lead；正文只经认证命令传输）──
    if (action === 'doc_list') {
      if (!caller.callerIsLead) return denied();
      const query = String(input.query ?? '').trim();
      const docs = query ? searchDocs(db, { query, viewer: rootDocViewer, limit: input.limit ?? 20 }).docs : listDocs(db, { limit: input.limit ?? 50 });
      return { ok: true, action, docs };
    }
    if (action === 'doc_get') {
      if (!caller.callerIsLead) return denied();
      if (!id) return { ok: false, action, reason: 'doc_get 需要 id' };
      const doc = getDoc(db, { id, viewer: rootDocViewer });
      if (!doc) return { ok: false, action, id, reason: `文档不存在或不可见：${id}` };
      return { ok: true, action, doc, revisions: listDocRevisions(db, { docId: id, limit: 10 }) };
    }
    if (action === 'doc_save') {
      if (!caller.callerIsLead) return denied();
      try {
        const editor = caller.callerSessionId ?? 'lead';
        let out;
        if (id) {
          const r = updateDoc(db, {
            id, title: input.title, body: input.body, sourceRef: input.source_ref, editor,
          });
          out = { action, ...r };
        } else {
          const written = writeDoc(db, {
            title: input.title, body: input.body, scope: input.scope ?? 'org',
            sourceRef: input.source_ref, owner: input.owner ?? 'lead',
            editor: caller.callerSessionId ?? 'lead',
            // 看板「新建」遇同 scope 同名必须拒绝并引导按 id 编辑；标题 upsert 仍归 writeDoc 工具/导入路径。
            createOnly: true,
          });
          out = { ok: true, action, ...written };
        }
        if (out.ok && input.candidate_id) {
          try { setCandidateStatus(db, { id: input.candidate_id, status: 'done' }); } catch { /* 候选表缺失不阻止保存 */ }
        }
        return out;
      } catch (e) {
        return { ok: false, action, id: id || null, reason: e?.message ?? String(e) };
      }
    }
    if (action === 'doc_revision_get') {
      if (!caller.callerIsLead) return denied();
      if (!id) return { ok: false, action, reason: 'doc_revision_get 需要文档 id' };
      const revision = getDocRevision(db, { docId: id, revisionId: input.revision_id });
      if (!revision) return { ok: false, action, id, reason: `历史版本不存在：${input.revision_id}` };
      return { ok: true, action, revision };
    }
    if (action === 'doc_restore') {
      if (!caller.callerIsLead) return denied();
      if (!id) return { ok: false, action, reason: 'doc_restore 需要文档 id' };
      try {
        const r = restoreDocRevision(db, { docId: id, revisionId: input.revision_id, editor: caller.callerSessionId ?? 'lead' });
        return { action, ...r };
      } catch (e) {
        return { ok: false, action, id, reason: e?.message ?? String(e) };
      }
    }
    if (action === 'doc_candidate_list') {
      if (!caller.callerIsLead) return denied();
      const candidates = listCandidates(db, { limit: 20 }).map((c) => ({
        ...c, title: c.title?.slice(0, 120), excerpt: c.excerpt?.slice(0, 151),
      }));
      return { ok: true, action, candidates };
    }
    if (action === 'doc_candidate_resolve') {
      if (!caller.callerIsLead) return denied();
      return { action, ...setCandidateStatus(db, { id, status: input.status }) };
    }
    if (action === 'doc_candidate_prepare') {
      if (!caller.callerIsLead) return denied();
      return { action, ...prepareCandidate(db, { id }) };
    }
    if (action === 'doc_delete') {
      if (!caller.callerIsLead) return denied();
      if (!id) return { ok: false, action, reason: 'doc_delete 需要文档 id' };
      try {
        const r = deleteDoc(db, { id, editor: caller.callerSessionId ?? 'lead' });
        return { action, ...r };
      } catch (e) {
        return { ok: false, action, id, reason: e?.message ?? String(e) };
      }
    }

    // ── 技能草稿手动增删改 / 导出（仅根 Lead）──
    if (action === 'skill_list') {
      if (!caller.callerIsLead) return denied();
      return {
        ok: true, action,
        drafts: [
          ...listDrafts(db, { status: 'draft', limit: input.limit ?? 50 }),
          ...listDrafts(db, { status: 'accepted', limit: input.limit ?? 50 }),
          ...listDrafts(db, { status: 'rejected', limit: input.limit ?? 50 }),
        ],
      };
    }
    if (action === 'skill_get') {
      if (!caller.callerIsLead) return denied();
      return { action, ...getSkillDraft(db, { id }) };
    }
    if (action === 'skill_save') {
      if (!caller.callerIsLead) return denied();
      return { action, ...saveSkillDraft(db, {
        id: id || undefined, name: input.name, description: input.description, content: input.content,
      }) };
    }
    if (action === 'skill_export') {
      if (!caller.callerIsLead) return denied();
      return { action, ...exportDraft(db, { id, force: input.force === true }) };
    }
    if (action === 'skill_delete') {
      if (!caller.callerIsLead) return denied();
      return { action, ...deleteSkillDraft(db, { id }) };
    }
    if (action === 'skill_import') {
      if (!caller.callerIsLead) return denied();
      return { action, ...importSkillFile(db, { name: input.name ?? input.skill }) };
    }

    // ── 岗位/席位技能装载与卸载（仅根 Lead）──
    if (action === 'post_skill_mount' || action === 'post_skill_unmount') {
      if (!caller.callerIsLead) return denied();
      const postId = String(input.post_id ?? '').trim();
      const skill = String(input.name ?? input.skill ?? '').trim();
      if (!postId) return { ok: false, action, reason: '需要 post_id' };
      if (!skill) return { ok: false, action, postId, reason: '需要技能 id（name）' };
      return runPostSkillAction(db, action, postId, skill, skillView(env, args2));
    }
    if (action === 'seat_skill_mount' || action === 'seat_skill_unmount') {
      if (!caller.callerIsLead) return denied();
      const seatId = String(input.seat_id ?? '').trim();
      const skill = String(input.name ?? input.skill ?? '').trim();
      if (!seatId) return { ok: false, action, reason: '需要 seat_id' };
      if (!skill) return { ok: false, action, seatId, reason: '需要技能 id（name）' };
      return runSeatSkillAction(db, action, seatId, skill, skillView(env, args2));
    }

    return { ok: false, action, id: id || undefined, reason: `未知看板动作：${action || '(空)'}` };
  } catch (e) {
    return { ok: false, action, id: id || undefined, reason: String(e?.message ?? e) };
  }
}

async function runPostSkillAction(db, action, postId, skill, skills) {
  const args = action === 'post_skill_mount' ? { postId, mount: [skill] } : { postId, unmount: [skill] };
  try {
    const result = await updatePostSkills(db, args, { skills });
    return { action, ...result };
  } catch (e) {
    return { ok: false, action, post_id: postId, reason: String(e?.message ?? e) };
  }
}

async function runSeatSkillAction(db, action, seatId, skill, skills) {
  try {
    const r = setSeatSkillMounted(db, { seatId, name: skill, mounted: action === 'seat_skill_mount' });
    if (!r.ok) return { action, ...r };
    if (r.changed) {
      const refs = await recomputeSeatSkillRefs(db, seatId, skills);
      return { action, ok: true, ...r, refs };
    }
    return { action, ...r };
  } catch (e) {
    return { ok: false, action, seat_id: seatId, reason: String(e?.message ?? e) };
  }
}
