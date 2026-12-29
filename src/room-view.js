/**
 * 房间视图模型纯函数投影：把数据库消息行 + 运行时「正在发言」占位 + 成员花名册
 * 组装成前端可直接 map 渲染的 JSON，不含任何 DOM/React 逻辑，便于纯函数单测。
 */

import { receiptStage } from './discussion-store.js';

/** 把正文切成 text/code 段（只切完整闭合的 ``` 块；未闭合围栏原样保留为文本，不吞内容）。 */
export function splitContentSegments(text) {
  const src = String(text ?? '');
  const re = /```([^\n`]*)\n([\s\S]*?)```/g;
  const segments = [];
  let last = 0;
  for (const m of src.matchAll(re)) {
    const start = m.index ?? 0;
    if (start > last) segments.push({ type: 'text', text: src.slice(last, start), lang: '' });
    const code = m[2].endsWith('\n') ? m[2].slice(0, -1) : m[2];
    segments.push({ type: 'code', text: code, lang: (m[1] ?? '').trim() });
    last = start + m[0].length;
  }
  if (last < src.length || segments.length === 0) {
    segments.push({ type: 'text', text: src.slice(last), lang: '' });
  }
  return segments;
}

function quoteFor(bySeq, anchor) {
  if (anchor == null) return null;
  const target = bySeq.get(Number(anchor));
  if (!target) return { seq: Number(anchor), authorName: null, excerpt: '' };
  return {
    seq: Number(target.seq),
    authorName: target.authorName || target.seatId || (target.kind === 'discussion' ? '你' : null),
    excerpt: String(target.body || target.meta?.title || '').replace(/\s+/g, ' ').slice(0, 80),
  };
}

/**
 * @param {object} input
 * @param {string} input.projectId
 * @param {string} [input.projectState]
 * @param {string} [input.projectGoal]
 * @param {Array} [input.entries] toEntry 行（含 seq/kind/body/seatId/authorName/meta/inReplyToSeq/createdAt）
 * @param {Array} [input.activeTurns] 正在发言占位 [{ seatId, batchId, startedAt, phaseText, displayName, color, avatarKind, postLabel, modelLabel }]
 * @param {Array} [input.members] 已组装好的花名册
 * @param {object|null} [input.room] getRoomSettings 返回的房间设置
 * @param {boolean} [input.boardOwner] 仅本人看板显示验收意见和产物引用
 */
export function buildRoomView({
  projectId,
  projectState = 'active',
  projectGoal = '',
  entries = [],
  activeTurns = [],
  members = [],
  room = null,
  boardOwner = false,
} = {}) {
  const sorted = [...entries].sort((a, b) => Number(a.seq) - Number(b.seq));
  const bySeq = new Map(sorted.map((e) => [Number(e.seq), e]));
  const items = [];
  let lastSeq = 0;

  for (const e of sorted) {
    const seq = Number(e.seq);
    if (Number.isSafeInteger(seq) && seq > lastSeq) lastSeq = seq;
    const createdAt = Number(e.createdAt ?? 0);

    if (e.kind === 'message' || e.kind === 'discussion') {
      const isSeat = e.kind === 'message' ? Boolean(e.seatId) : false;
      const body = String(e.body ?? '');
      items.push({
        key: `m-${seq}`,
        kind: isSeat ? 'seat' : 'user',
        seq,
        seatId: e.seatId ?? null,
        authorName: e.authorName || (isSeat ? String(e.seatId) : '你'),
        color: e.meta?.color ?? (isSeat ? '#5B7C99' : null),
        avatarKind: e.meta?.avatarKind ?? 'dot',
        avatarUrl: e.meta?.avatarUrl ?? '',
        postLabel: e.meta?.postLabel ?? '',
        modelLabel: e.meta?.modelLabel ?? '',
        personaId: e.meta?.personaId ?? null,
        body,
        segments: splitContentSegments(body),
        quote: quoteFor(bySeq, e.inReplyToSeq ?? null),
        inReplyToSeq: e.inReplyToSeq ?? null,
        createdAt,
      });
    } else if (e.kind === 'proposal') {
      const { id, title, scope, criteria, displayName } = e.meta;
      items.push({
        key: `m-${seq}`, kind: 'proposal', seq, createdAt, seatId: e.seatId, authorName: e.authorName,
        proposalId: id, title, scope, criteria, displayName, intentId: e.intentId,
        state: e.intentState,
        ...(boardOwner && e.latestAttempt && { latestAttempt: e.latestAttempt }),
        ...(boardOwner && e.lessonHints === false && { lessonHints: false }),
        ...(boardOwner && e.intentState === 'delegated' && e.intentLastError && { deliveryProblem: true }),
        inReplyToSeq: e.inReplyToSeq, quote: quoteFor(bySeq, e.inReplyToSeq),
      });
    } else if (e.kind === 'receipt' && e.meta?.channelWork) {
      const proposal = bySeq.get(e.inReplyToSeq);
      const stage = boardOwner && receiptStage(e, proposal);
      items.push({
        key: `m-${seq}`, kind: 'receipt', seq, createdAt, seatId: e.seatId, intentId: e.intentId,
        authorName: e.authorName ?? (proposal?.kind === 'proposal' && proposal.seatId === e.seatId
          ? proposal.meta?.displayName : null),
        attempt: e.attempt, state: e.intentState, body: e.body, segments: splitContentSegments(e.body),
        ...(boardOwner && {
          reviewNote: e.attemptNote,
          ...(e.previousNote && { previousNote: e.previousNote }),
          refs: Array.isArray(e.attemptArtifacts)
            ? e.attemptArtifacts.map(a => a?.ref).filter(ref => typeof ref === 'string' && ref.trim()) : [],
        }),
        ...(stage && { stage, proposalId: proposal.meta.id, scope: proposal.meta.scope, criteria: proposal.meta.criteria }),
        ...(stage === 'delegated' && proposal.intentLastError && { deliveryProblem: true }),
        inReplyToSeq: e.inReplyToSeq, quote: quoteFor(bySeq, e.inReplyToSeq),
      });
    } else if (e.kind === 'pass') {
      items.push({
        key: `m-${seq}`,
        kind: 'pass',
        seq,
        seatId: e.seatId ?? null,
        text: `${e.authorName || e.seatId || '成员'} 没有补充`,
        createdAt,
      });
    } else if (e.kind === 'event') {
      items.push({
        key: `m-${seq}`,
        kind: 'event',
        seq,
        text: String(e.body ?? ''),
        createdAt,
      });
    }
    // 旧 P9 的 dispatch/receipt 行不在群聊里渲染成卡片（历史账本仍在总览/工单里可查）。
  }

  const pending = [...activeTurns]
    .sort((a, b) => Number(a.startedAt ?? 0) - Number(b.startedAt ?? 0))
    .map((t) => ({
      key: `turn-${t.batchId}-${t.seatId}`,
      kind: 'pending',
      batchId: t.batchId,
      seatId: t.seatId,
      authorName: t.displayName || t.authorName || String(t.seatId),
      color: t.color ?? '#5B7C99',
      avatarKind: t.avatarKind ?? 'dot',
      avatarUrl: t.avatarUrl ?? '',
      postLabel: t.postLabel ?? '',
      modelLabel: t.modelLabel ?? '',
      startedAt: Number(t.startedAt ?? 0),
      phaseText: t.phaseText || '正在组织语言…',
    }));

  const noticeText = String(room?.notice ?? '').trim();
  return {
    projectId: String(projectId ?? ''),
    projectState,
    room: {
      adminSeatId: room?.adminSeatId ?? null,
      replyMode: room?.replyMode ?? 'admin',
      maxHops: Number(room?.maxHops ?? 4),
      personaMode: room?.personaMode ?? 'medium',
      writeMode: room?.writeMode ?? 'readonly',
      notice: noticeText || String(projectGoal || ''),
      hasCustomNotice: Boolean(noticeText),
    },
    members: members.map((m) => ({ ...m })),
    items: [...items, ...pending],
    lastSeq,
    messageCount: items.filter((i) => i.kind === 'seat' || i.kind === 'user').length,
  };
}
