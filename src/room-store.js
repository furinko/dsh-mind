/**
 * 群聊房间设置与席位群成员（持久会话与偏好）存储层。
 *
 * 席位在群里的会话指针只放 `b_group_members.session_id`，不写 `b_seats.session_id`：
 * 后者是宿主活会话指针，子 Agent 被 dispose 时会被 `agent/disposed` 清掉。
 */

export const DDL_GROUP_MEMBERS = `
CREATE TABLE IF NOT EXISTS b_group_members (
  project_id TEXT NOT NULL,
  seat_id TEXT NOT NULL,
  session_id TEXT,
  last_seen_seq INTEGER NOT NULL DEFAULT 0,
  persona_override TEXT,
  display_name_override TEXT,
  persona_note TEXT,
  model_override TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, seat_id)
);
CREATE INDEX IF NOT EXISTS b_group_members_session ON b_group_members(session_id) WHERE session_id IS NOT NULL;
`;

export const DDL_GROUP_ROOMS = `
CREATE TABLE IF NOT EXISTS b_group_rooms (
  project_id TEXT NOT NULL PRIMARY KEY,
  admin_seat_id TEXT,
  reply_mode TEXT NOT NULL DEFAULT 'admin',
  max_hops INTEGER NOT NULL DEFAULT 4,
  persona_mode TEXT NOT NULL DEFAULT 'medium',
  notice TEXT NOT NULL DEFAULT '',
  write_mode TEXT NOT NULL DEFAULT 'readonly',
  updated_at INTEGER NOT NULL
);
`;

export function ensureRoomTables(db) {
  db.exec(DDL_GROUP_MEMBERS);
  // 早期 v28/v29 同名表没有模型覆盖列，CREATE IF NOT EXISTS 不会更新已有表。
  const columns = db.prepare('PRAGMA table_info(b_group_members)').all();
  if (!columns.some(column => column.name === 'model_override')) {
    db.exec('ALTER TABLE b_group_members ADD COLUMN model_override TEXT');
  }
  db.exec(DDL_GROUP_ROOMS);
  // 即使未交卷，重派后也能识别原执行者。只存身份，活性、授权仍以当前工单为准。
  db.exec(`CREATE TABLE IF NOT EXISTS b_channel_runs (
    child_session_id TEXT PRIMARY KEY NOT NULL,
    intent_id TEXT NOT NULL,
    started_at INTEGER NOT NULL
  )`);
}

const ROOM_DEFAULTS = Object.freeze({
  adminSeatId: null,
  replyMode: 'admin',
  maxHops: 4,
  personaMode: 'medium',
  notice: '',
  writeMode: 'readonly',
});

function assertId(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} 必须是非空字符串`);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function toRoomSettings(row) {
  if (!row) return null;
  return {
    projectId: row.project_id,
    adminSeatId: row.admin_seat_id ?? null,
    replyMode: row.reply_mode,
    maxHops: Number(row.max_hops),
    personaMode: row.persona_mode,
    notice: row.notice,
    writeMode: row.write_mode,
    updatedAt: Number(row.updated_at),
  };
}

export function getRoomSettings(db, projectId) {
  assertId(projectId, 'projectId');
  return toRoomSettings(db.prepare('SELECT * FROM b_group_rooms WHERE project_id = ?').get(projectId));
}

function validateRoomSettings(value) {
  if (value.adminSeatId !== null && !isNonEmptyString(value.adminSeatId)) {
    throw new Error('adminSeatId 必须是 null 或非空字符串');
  }
  if (!['admin', 'all'].includes(value.replyMode)) {
    throw new Error(`replyMode 只支持 admin 或 all，收到：${value.replyMode}`);
  }
  if (!Number.isInteger(value.maxHops) || value.maxHops < 1 || value.maxHops > 12) {
    throw new Error(`maxHops 必须是 1…12 的整数，收到：${value.maxHops}`);
  }
  if (!['off', 'light', 'medium'].includes(value.personaMode)) {
    throw new Error(`personaMode 只支持 off、light 或 medium，收到：${value.personaMode}`);
  }
  if (typeof value.notice !== 'string' || value.notice.length > 500) {
    throw new Error('notice 必须是长度不超过 500 字的字符串');
  }
  if (value.writeMode !== 'readonly') {
    throw new Error(`writeMode 当前只支持 readonly，收到：${value.writeMode}`);
  }
}

export function saveRoomSettings(db, projectId, patch = {}, now = Date.now()) {
  assertId(projectId, 'projectId');
  const current = getRoomSettings(db, projectId) ?? ROOM_DEFAULTS;
  const next = { ...current };
  for (const key of Object.keys(ROOM_DEFAULTS)) {
    if (patch && patch[key] !== undefined) next[key] = patch[key];
  }
  validateRoomSettings(next);
  db.prepare(`
    INSERT INTO b_group_rooms(
      project_id, admin_seat_id, reply_mode, max_hops, persona_mode, notice, write_mode, updated_at
    ) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(project_id) DO UPDATE SET
      admin_seat_id = excluded.admin_seat_id,
      reply_mode = excluded.reply_mode,
      max_hops = excluded.max_hops,
      persona_mode = excluded.persona_mode,
      notice = excluded.notice,
      write_mode = excluded.write_mode,
      updated_at = excluded.updated_at
  `).run(
    projectId, next.adminSeatId, next.replyMode, next.maxHops,
    next.personaMode, next.notice, next.writeMode, now ?? Date.now(),
  );
  return getRoomSettings(db, projectId);
}

const MEMBER_DEFAULTS = Object.freeze({
  sessionId: null,
  lastSeenSeq: 0,
  personaOverride: null,
  displayNameOverride: null,
  personaNote: null,
  modelOverride: null,
  enabled: true,
});

function parseModelOverride(raw) {
  if (!raw) return null;
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return v && typeof v === 'object' && typeof v.provider === 'string' && typeof v.model === 'string'
      ? { provider: v.provider, model: v.model, ...(v.reasoningEffort ? { reasoningEffort: v.reasoningEffort } : {}) }
      : null;
  } catch { return null; }
}

function toGroupMember(row) {
  if (!row) return null;
  return {
    projectId: row.project_id,
    seatId: row.seat_id,
    sessionId: row.session_id ?? null,
    lastSeenSeq: Number(row.last_seen_seq),
    personaOverride: row.persona_override ?? null,
    displayNameOverride: row.display_name_override ?? null,
    personaNote: row.persona_note ?? null,
    modelOverride: parseModelOverride(row.model_override),
    enabled: Boolean(row.enabled),
    updatedAt: Number(row.updated_at),
  };
}

export function listGroupMembers(db, projectId) {
  assertId(projectId, 'projectId');
  return db.prepare('SELECT * FROM b_group_members WHERE project_id = ? ORDER BY seat_id ASC')
    .all(projectId).map(toGroupMember);
}

export function getGroupMember(db, projectId, seatId) {
  assertId(projectId, 'projectId');
  assertId(seatId, 'seatId');
  return toGroupMember(db.prepare(
    'SELECT * FROM b_group_members WHERE project_id = ? AND seat_id = ?',
  ).get(projectId, seatId));
}

// 项目群的 Lead 独立于任何一个根窗口。这个键只用于群内发言，不能绑定为工单席位。
export const CHANNEL_LEAD = '__mind_lead__';

export function getGroupMemberBySession(db, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  return toGroupMember(db.prepare(
    'SELECT * FROM b_group_members WHERE session_id = ?',
  ).get(sessionId));
}

function normalizeMemberPatch(patch, base) {
  const next = { ...base };
  for (const key of Object.keys(MEMBER_DEFAULTS)) {
    if (patch && patch[key] !== undefined) next[key] = patch[key];
  }
  if (next.sessionId !== null && typeof next.sessionId !== 'string') {
    throw new Error('sessionId 必须是字符串或 null');
  }
  if (!Number.isSafeInteger(next.lastSeenSeq) || next.lastSeenSeq < 0) {
    throw new Error(`lastSeenSeq 必须是非负安全整数，收到：${next.lastSeenSeq}`);
  }
  if (next.personaOverride !== null && typeof next.personaOverride !== 'string') {
    throw new Error('personaOverride 必须是字符串或 null');
  }
  if (next.displayNameOverride !== null) {
    if (typeof next.displayNameOverride !== 'string') {
      throw new Error('displayNameOverride 必须是字符串或 null');
    }
    next.displayNameOverride = next.displayNameOverride.trim() || null;
    if (next.displayNameOverride !== null && next.displayNameOverride.length > 40) {
      throw new Error('displayNameOverride 长度不能超过 40 字');
    }
  }
  if (next.personaNote !== null && (typeof next.personaNote !== 'string' || next.personaNote.length > 300)) {
    throw new Error('personaNote 必须是长度不超过 300 字的字符串或 null');
  }
  if (next.modelOverride !== null) {
    const candidate = next.modelOverride;
    if (typeof candidate !== 'object' || Array.isArray(candidate) || !isNonEmptyString(candidate.provider) || !isNonEmptyString(candidate.model)) {
      throw new Error('modelOverride 必须是含非空 provider 和 model 的对象，或 null');
    }
    next.modelOverride = {
      provider: candidate.provider.trim(),
      model: candidate.model.trim(),
      ...(isNonEmptyString(candidate.reasoningEffort) ? { reasoningEffort: candidate.reasoningEffort.trim() } : {}),
    };
  }
  if (typeof next.enabled !== 'boolean') {
    throw new Error('enabled 必须是布尔值');
  }
  return next;
}

export function saveGroupMember(db, projectId, seatId, patch = {}, now = Date.now()) {
  assertId(projectId, 'projectId');
  assertId(seatId, 'seatId');
  const current = getGroupMember(db, projectId, seatId) ?? MEMBER_DEFAULTS;
  const next = normalizeMemberPatch(patch, current);
  db.prepare(`
    INSERT INTO b_group_members(
      project_id, seat_id, session_id, last_seen_seq, persona_override,
      display_name_override, persona_note, model_override, enabled, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project_id, seat_id) DO UPDATE SET
      session_id = excluded.session_id,
      last_seen_seq = excluded.last_seen_seq,
      persona_override = excluded.persona_override,
      display_name_override = excluded.display_name_override,
      persona_note = excluded.persona_note,
      model_override = excluded.model_override,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(
    projectId, seatId, next.sessionId, next.lastSeenSeq, next.personaOverride,
    next.displayNameOverride, next.personaNote,
    next.modelOverride ? JSON.stringify(next.modelOverride) : null,
    next.enabled ? 1 : 0, now ?? Date.now(),
  );
  return getGroupMember(db, projectId, seatId);
}

export function advanceGroupMemberCursor(db, projectId, seatId, seq, now = Date.now()) {
  assertId(projectId, 'projectId');
  assertId(seatId, 'seatId');
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error(`群成员游标 seq 必须是非负安全整数，收到：${seq}`);
  }
  db.prepare(`
    UPDATE b_group_members
       SET last_seen_seq = MAX(last_seen_seq, ?), updated_at = ?
     WHERE project_id = ? AND seat_id = ?
  `).run(seq, now ?? Date.now(), projectId, seatId);
  const row = db.prepare(
    'SELECT last_seen_seq FROM b_group_members WHERE project_id = ? AND seat_id = ?',
  ).get(projectId, seatId);
  return row ? Number(row.last_seen_seq) : null;
}
