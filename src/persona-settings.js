/**
 * 人设与头像用户设置服务（唯一写入口）：持久化在 `b_mind_settings` KV 表，读写有内存快照缓存。
 *
 * 核心不变式：
 * - 出厂默认零挂载：`modelRules: []`、`seatBindings: {}`、`leadPersona.enabled: false`——预设卡只是可选模板；
 * - 群聊人设优先级：群成员手动锁（`b_group_members.persona_override`）> 席位绑定卡 > 模型规则卡 > `general`；
 * - Lead 会话人设只注入根会话（非子会话），且仅在 `leadPersona.enabled === true` 时注入；
 * - 岗位/工作流规则、工具参数、工单与代码正文、JSON 输出始终不受人设口吻影响（prompt 硬护栏 + off 剥离）；
 * - 私有自建卡、上传头像与 `private/` 目录文件不进公开仓、不随插件分发。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PERSONAS, normalizePersonaCard } from './personas.js';
import { BUILTIN_PERSONA_PRESETS, BUILTIN_AVATAR_PRESETS, LOCAL_AVATAR_SEEDS } from './persona-presets.js';

export const DEFAULT_PERSONA_SETTINGS = Object.freeze({
  userCards: Object.freeze([]),
  modelRules: Object.freeze([]),
  seatBindings: Object.freeze({}),
  leadPersona: Object.freeze({ enabled: false, mode: 'follow-model', personaId: null, personaMode: 'medium' }),
  cardAvatarOverrides: Object.freeze({}),
  userAvatarId: null,
  customAvatars: Object.freeze([]),
});

const PRESET_MAP = new Map(BUILTIN_PERSONA_PRESETS.map((c) => [c.id, c]));
const BUILTIN_AVATAR_MAP = new Map(BUILTIN_AVATAR_PRESETS.map((a) => [a.id, a]));
const AVATAR_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MIME_BY_EXT = { '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
const MAX_AVATAR_BYTES = 1_500_000;
const MAX_BASE64_CHARS = 2_200_000;

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

const cleanAliases = (arr) => {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const x of arr) {
    const s = String(x ?? '').trim().slice(0, 40);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 12) break;
  }
  return out;
};

/** 统一卡记录规整（卡本身不存 match；模型匹配只看 modelRules）。 */
function normalizeCardRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const base = normalizePersonaCard({ ...raw, match: [] });
  if (!base) return null;
  const avatarId = typeof raw.avatarId === 'string' && AVATAR_ID_RE.test(raw.avatarId.trim()) ? raw.avatarId.trim() : null;
  const suggestedMatch = Array.isArray(raw.suggestedMatch)
    ? raw.suggestedMatch.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim().toLowerCase().slice(0, 80)).slice(0, 8)
    : (typeof raw.suggestedMatch === 'string' && raw.suggestedMatch.trim() ? [raw.suggestedMatch.trim().toLowerCase().slice(0, 80)] : []);
  return {
    id: base.id, name: base.name, color: base.color, avatarKind: base.avatarKind, avatarId,
    aliases: cleanAliases(base.aliases),
    shortStyle: base.shortStyle, stylePrompt: base.stylePrompt,
    ...(raw.origin ? { origin: String(raw.origin).slice(0, 200) } : {}),
    suggestedMatch,
  };
}

function sanitizeModelRules(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const r of raw.slice(0, 100)) {
    const keyword = String(r?.keyword ?? '').trim().toLowerCase().slice(0, 100);
    const personaId = String(r?.personaId ?? '').trim();
    if (!keyword || !personaId) continue;
    out.push({ keyword, personaId });
  }
  return out;
}

function sanitizeSeatBindings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const sid = String(k ?? '').trim();
    const pid = String(v ?? '').trim();
    if (sid && sid.length <= 120 && pid) out[sid] = pid;
  }
  return out;
}

function sanitizeLeadPersona(raw) {
  const d = DEFAULT_PERSONA_SETTINGS.leadPersona;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...d };
  return {
    enabled: raw.enabled === true,
    mode: raw.mode === 'fixed' ? 'fixed' : 'follow-model',
    personaId: typeof raw.personaId === 'string' && raw.personaId.trim() ? raw.personaId.trim() : null,
    personaMode: raw.personaMode === 'light' ? 'light' : 'medium',
  };
}

function sanitizeAvatarOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k) continue;
    out[k] = typeof v === 'string' && AVATAR_ID_RE.test(v) ? v : null;
  }
  return out;
}

function sanitizeCustomAvatars(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const a of raw) {
    if (!a || typeof a !== 'object' || !AVATAR_ID_RE.test(String(a.id ?? ''))) continue;
    const file = String(a.file ?? '');
    if (!/^([a-zA-Z0-9_-]{1,64})\.(webp|png|jpe?g)$/i.test(file)) continue;
    out.push({
      id: String(a.id), file, label: String(a.label || a.id).slice(0, 60),
      group: String(a.group || 'custom'), author: String(a.author || '用户上传').slice(0, 80),
      license: String(a.license || '用户私有').slice(0, 80),
      sourceUrl: typeof a.sourceUrl === 'string' ? a.sourceUrl.slice(0, 300) : '',
    });
  }
  return out;
}

function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: '.png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

/**
 * 统一人设 ID 解析：群成员手动锁 > 席位绑定 > 模型规则 > general。
 * Lead 传 manualOverride=null 与 seatBindings={} 即只走模型规则。
 */
export function resolvePersonaIdForSeat({
  manualOverride = null, seatId = null, model = null,
  modelRules = [], seatBindings = {}, validIds,
} = {}) {
  if (manualOverride && validIds.has(manualOverride)) return manualOverride;
  const seatBound = seatId ? seatBindings[seatId] : null;
  if (seatBound && validIds.has(seatBound)) return seatBound;
  const raw = typeof model === 'string' ? model : `${model?.provider ?? ''}/${model?.model ?? ''}`;
  const s = String(raw ?? '').toLowerCase();
  if (s) {
    for (const rule of modelRules) {
      const kw = String(rule?.keyword ?? '').trim().toLowerCase();
      if (!kw || !validIds.has(rule.personaId)) continue;
      if (s.includes(kw)) return rule.personaId;
    }
  }
  return 'general';
}

const persistUserCard = (c) => {
  const { suggestedMatch: _sm, ...rest } = c;
  return rest;
};

const KV_KEYS = {
  userCards: 'persona.userCards',
  modelRules: 'persona.modelRules',
  seatBindings: 'persona.seatBindings',
  leadPersona: 'persona.leadPersona',
  cardAvatarOverrides: 'persona.cardAvatarOverrides',
  userAvatarId: 'persona.userAvatarId',
  customAvatars: 'persona.customAvatars',
  seeded: 'persona.localAvatarsSeeded',
};

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   customAvatarsDir?: string,
 *   builtinAvatarsDir?: string,
 *   now?: () => number,
 *   getLeadModelInfo?: (sessionId?: string|null) => ({provider:string, model:string}|null),
 * }} [deps]
 */
export function createPersonaSettings(db, deps = {}) {
  const now = deps.now ?? (() => Date.now());
  const builtinAvatarsDir = deps.builtinAvatarsDir || fileURLToPath(new URL('../assets/avatars/', import.meta.url));
  const customAvatarsDir = deps.customAvatarsDir || null;

  const readRaw = (key) => {
    try {
      const row = db.prepare('SELECT value FROM b_mind_settings WHERE key = ?').get(key);
      if (!row) return undefined;
      return JSON.parse(row.value);
    } catch { return undefined; }
  };
  const writeRaw = (key, value) => {
    db.prepare(`
      INSERT INTO b_mind_settings(key, value, updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, JSON.stringify(value ?? null), now());
  };

  const state = {
    userCards: null,
    modelRules: null,
    seatBindings: null,
    leadPersona: null,
    cardAvatarOverrides: null,
    userAvatarId: undefined,
    customAvatars: null,
  };

  function loadAll() {
    if (state.userCards === null) {
      const raw = readRaw(KV_KEYS.userCards) ?? DEFAULT_PERSONA_SETTINGS.userCards;
      state.userCards = Array.isArray(raw) ? raw.map(normalizeCardRecord).filter(Boolean).map(persistUserCard) : [];
    }
    if (state.modelRules === null) state.modelRules = sanitizeModelRules(readRaw(KV_KEYS.modelRules) ?? DEFAULT_PERSONA_SETTINGS.modelRules);
    if (state.seatBindings === null) state.seatBindings = sanitizeSeatBindings(readRaw(KV_KEYS.seatBindings) ?? DEFAULT_PERSONA_SETTINGS.seatBindings);
    if (state.leadPersona === null) state.leadPersona = sanitizeLeadPersona(readRaw(KV_KEYS.leadPersona));
    if (state.cardAvatarOverrides === null) state.cardAvatarOverrides = sanitizeAvatarOverrides(readRaw(KV_KEYS.cardAvatarOverrides));
    if (state.userAvatarId === undefined) {
      const u = readRaw(KV_KEYS.userAvatarId);
      state.userAvatarId = typeof u === 'string' && AVATAR_ID_RE.test(u) ? u : null;
    }
    if (state.customAvatars === null) state.customAvatars = sanitizeCustomAvatars(readRaw(KV_KEYS.customAvatars));
  }
  loadAll();

  // 本机私有预置头像（文件确实存在于私有目录才注册；只注册一次，之后用户删除不会被重建）
  if (customAvatarsDir && !readRaw(KV_KEYS.seeded)) {
    const found = LOCAL_AVATAR_SEEDS.filter((s) => existsSync(join(customAvatarsDir, s.file)));
    if (found.length) {
      const byId = new Map(state.customAvatars.map((a) => [a.id, a]));
      for (const s of found) if (!byId.has(s.id)) byId.set(s.id, { ...s });
      state.customAvatars = [...byId.values()];
      writeRaw(KV_KEYS.customAvatars, state.customAvatars);

      // 首次发现本机预置立绘头像时，给对应角色预设卡配上默认图片头像（仍不改任何挂载规则！只改外观头像）
      const overrides = { ...state.cardAvatarOverrides };
      const pairs = [
        ['gpt-dragon', 'zz-gpt'], ['claude-sister', 'zz-claude'], ['gemini-cat', 'zz-gemini'],
        ['kimi-flute', 'zz-kimi'], ['grok-vampire', 'zz-grok'], ['glm-fox', 'zz-glm'],
        ['qwen-fan', 'zz-qwen'], ['minimax-conch', 'zz-minimax'], ['doubao-sugar', 'zz-doubao'],
        ['wenxin-book', 'zz-ernie'],
      ];
      for (const [cardId, avId] of pairs) {
        if (found.some((s) => s.id === avId) && overrides[cardId] === undefined) overrides[cardId] = avId;
      }
      if (overrides['deepseek-fish'] === undefined) overrides['deepseek-fish'] = 'av-ds-zz-face';
      state.cardAvatarOverrides = overrides;
      writeRaw(KV_KEYS.cardAvatarOverrides, overrides);
    }
    writeRaw(KV_KEYS.seeded, true);
  }

  function customCardsRaw() { return state.userCards; }
  function allCardsRaw() { return [...BUILTIN_PERSONA_PRESETS.map((c) => normalizeCardRecord(c)), ...customCardsRaw()]; }

  function effectiveAvatarIdOf(cardId, ownAvatarId) {
    if (Object.prototype.hasOwnProperty.call(state.cardAvatarOverrides, cardId)) return state.cardAvatarOverrides[cardId];
    return ownAvatarId ?? null;
  }

  function avatarExists(avatarId) {
    if (!avatarId || !AVATAR_ID_RE.test(avatarId)) return false;
    return BUILTIN_AVATAR_MAP.has(avatarId) || state.customAvatars.some((a) => a.id === avatarId);
  }

  function avatarUrlFor(avatarId) {
    return avatarExists(avatarId) ? `/mind-avatar/${encodeURIComponent(avatarId)}` : '';
  }

  function avatarUrlForCard(cardOrId) {
    const card = typeof cardOrId === 'string'
      ? allCardsRaw().find((c) => c.id === cardOrId)
      : cardOrId;
    if (!card) return '';
    return avatarUrlFor(effectiveAvatarIdOf(card.id, card.avatarId));
  }

  function toPublicCard(card) {
    return {
      id: card.id, name: card.name, aliases: [...card.aliases], color: card.color,
      avatarKind: card.avatarKind, avatarId: effectiveAvatarIdOf(card.id, card.avatarId),
      shortStyle: card.shortStyle, stylePrompt: card.stylePrompt,
      ...(card.suggestedMatch ? { suggestedMatch: [...card.suggestedMatch] } : {}),
      ...(card.origin ? { origin: card.origin } : {}),
      avatarUrl: avatarUrlForCard(card),
    };
  }

  function cardsMap() {
    const map = { general: PERSONAS.general };
    for (const c of allCardsRaw()) {
      map[c.id] = {
        id: c.id, name: c.name, color: c.color, avatarKind: c.avatarKind,
        avatarId: effectiveAvatarIdOf(c.id, c.avatarId),
        aliases: c.aliases, shortStyle: c.shortStyle, stylePrompt: c.stylePrompt,
      };
    }
    return map;
  }

  function validPersonaIds() {
    return new Set(allCardsRaw().map((c) => c.id));
  }

  function personaOptions() {
    loadAll();
    return allCardsRaw().map((c) => ({
      id: c.id, name: c.name, color: c.color, avatarKind: c.avatarKind, avatarUrl: avatarUrlForCard(c),
    }));
  }

  function roomSnapshot() {
    loadAll();
    const map = cardsMap();
    return {
      map, modelRules: clone(state.modelRules), seatBindings: clone(state.seatBindings),
      validIds: new Set(Object.keys(map)),
    };
  }

  function listAvatars() {
    return [
      ...BUILTIN_AVATAR_PRESETS.map((a) => ({
        id: a.id, label: a.label, group: a.group, author: a.author,
        license: a.license, licenseUrl: a.licenseUrl, sourceUrl: a.sourceUrl,
        custom: false, url: avatarUrlFor(a.id),
      })),
      ...state.customAvatars.map((a) => ({
        id: a.id, label: a.label, group: a.group, author: a.author,
        license: a.license, licenseUrl: '', sourceUrl: a.sourceUrl || '',
        custom: true, url: avatarUrlFor(a.id),
      })),
    ];
  }

  function getConfigPayload() {
    loadAll();
    const seats = db.prepare("SELECT seat_id, project_id, post_id, state FROM b_seats WHERE state = 'active' ORDER BY project_id, seat_id")
      .all().map((r) => ({ seatId: r.seat_id, projectId: r.project_id, postId: r.post_id, state: r.state }));
    return {
      ok: true,
      presets: BUILTIN_PERSONA_PRESETS.map((c) => toPublicCard(normalizeCardRecord(c))),
      userCards: customCardsRaw().map(toPublicCard),
      modelRules: clone(state.modelRules),
      seatBindings: clone(state.seatBindings),
      leadPersona: { ...state.leadPersona },
      cardAvatarOverrides: clone(state.cardAvatarOverrides),
      userAvatarId: state.userAvatarId,
      seats,
      avatars: listAvatars(),
    };
  }

  function saveUserCard(rawCard) {
    loadAll();
    const card = normalizeCardRecord(rawCard);
    if (!card) return { ok: false, reason: '人设卡格式不正确：id 需为非空字母/数字/`_`/`-`/`.`（不含空格），长度不超过 64 字符，且不能为 general' };
    if (BUILTIN_PERSONA_PRESETS.some((p) => p.id === card.id)) {
      return { ok: false, reason: `id「${card.id}」是内置预设卡的 id；内置预设为只读模板，请换一个 id，或用「复制为我的卡」生成副本` };
    }
    if (!card.name) return { ok: false, reason: '人设卡昵称不能为空' };
    const idx = state.userCards.findIndex((c) => c.id === card.id);
    const next = [...state.userCards];
    if (idx >= 0) next[idx] = persistUserCard(card);
    else next.push(persistUserCard(card));
    state.userCards = next;
    writeRaw(KV_KEYS.userCards, state.userCards.map(persistUserCard));
    // 兼容前端随卡传 avatarId 与单独 card_avatar_save 两种方式：显式传 avatarId 时同步到覆盖表
    if (rawCard && Object.prototype.hasOwnProperty.call(rawCard, 'avatarId')) {
      const av = rawCard.avatarId == null ? null : String(rawCard.avatarId);
      if (av === null || avatarExists(av)) {
        state.cardAvatarOverrides = { ...state.cardAvatarOverrides, [card.id]: av };
        writeRaw(KV_KEYS.cardAvatarOverrides, state.cardAvatarOverrides);
      }
    }
    const saved = state.userCards.find((c) => c.id === card.id);
    return { ok: true, card: toPublicCard(saved) };
  }

  function deleteUserCard(personaId) {
    loadAll();
    const id = String(personaId ?? '').trim();
    if (!id) return { ok: false, reason: 'persona_id 不能为空' };
    if (BUILTIN_PERSONA_PRESETS.some((p) => p.id === id)) return { ok: false, reason: '内置预设卡不能删除（它默认不挂载，不引用它即可）' };
    state.userCards = state.userCards.filter((c) => c.id !== id);
    writeRaw(KV_KEYS.userCards, state.userCards.map(persistUserCard));

    state.modelRules = state.modelRules.filter((r) => r.personaId !== id);
    writeRaw(KV_KEYS.modelRules, state.modelRules);
    state.seatBindings = Object.fromEntries(Object.entries(state.seatBindings).filter(([, pid]) => pid !== id));
    writeRaw(KV_KEYS.seatBindings, state.seatBindings);
    if (state.leadPersona.personaId === id) {
      state.leadPersona = { ...state.leadPersona, personaId: null };
      writeRaw(KV_KEYS.leadPersona, state.leadPersona);
    }
    if (Object.prototype.hasOwnProperty.call(state.cardAvatarOverrides, id)) {
      const next = { ...state.cardAvatarOverrides };
      delete next[id];
      state.cardAvatarOverrides = next;
      writeRaw(KV_KEYS.cardAvatarOverrides, next);
    }
    db.prepare('UPDATE b_group_members SET persona_override = NULL, updated_at = ? WHERE persona_override = ?').run(now(), id);
    return { ok: true };
  }

  function saveMounts({ modelRules, seatBindings } = {}) {
    loadAll();
    const ids = validPersonaIds();
    if (modelRules !== undefined) {
      const clean = sanitizeModelRules(modelRules);
      const bad = clean.find((r) => !ids.has(r.personaId));
      if (bad) return { ok: false, reason: `模型规则引用了不存在的人设卡：${bad.personaId}` };
      state.modelRules = clean;
      writeRaw(KV_KEYS.modelRules, state.modelRules);
    }
    if (seatBindings !== undefined) {
      const clean = sanitizeSeatBindings(seatBindings);
      for (const pid of Object.values(clean)) {
        if (!ids.has(pid)) return { ok: false, reason: `席位绑定引用了不存在的人设卡：${pid}` };
      }
      state.seatBindings = clean;
      writeRaw(KV_KEYS.seatBindings, state.seatBindings);
    }
    return { ok: true, modelRules: clone(state.modelRules), seatBindings: clone(state.seatBindings) };
  }

  function saveLeadPersona(patch = {}) {
    loadAll();
    const next = sanitizeLeadPersona({ ...state.leadPersona, ...(patch ?? {}) });
    if (next.mode === 'fixed' && next.personaId != null && next.personaId !== 'general' && !validPersonaIds().has(next.personaId)) {
      return { ok: false, reason: `Lead 人设引用了不存在的卡：${next.personaId}` };
    }
    state.leadPersona = next;
    writeRaw(KV_KEYS.leadPersona, state.leadPersona);
    return { ok: true, leadPersona: { ...state.leadPersona } };
  }

  function saveCardAvatar(personaId, avatarId) {
    loadAll();
    const id = String(personaId ?? '').trim();
    if (!allCardsRaw().some((c) => c.id === id)) return { ok: false, reason: `人设卡不存在：${id || '(空)'}` };
    if (avatarId != null && !avatarExists(String(avatarId))) return { ok: false, reason: '指定的头像不存在' };
    const next = { ...state.cardAvatarOverrides, [id]: avatarId == null ? null : String(avatarId) };
    state.cardAvatarOverrides = next;
    writeRaw(KV_KEYS.cardAvatarOverrides, next);
    return { ok: true, cardAvatarOverrides: clone(next) };
  }

  function saveUserAvatar(avatarId) {
    loadAll();
    if (avatarId != null && !avatarExists(String(avatarId))) return { ok: false, reason: '指定的头像不存在' };
    state.userAvatarId = avatarId == null ? null : String(avatarId);
    writeRaw(KV_KEYS.userAvatarId, state.userAvatarId);
    return { ok: true, userAvatarId: state.userAvatarId };
  }

  function uploadAvatar({ label, dataBase64, data_base64, mime: _mime } = {}) {
    loadAll();
    if (!customAvatarsDir) return { ok: false, reason: '未配置自定义头像存储目录' };
    const rawText = String(data_base64 ?? dataBase64 ?? '').trim();
    const b64 = rawText.includes('base64,') ? rawText.slice(rawText.indexOf('base64,') + 7) : rawText;
    if (!b64 || b64.length > MAX_BASE64_CHARS || !/^[A-Za-z0-9+/=\s]+$/.test(b64)) {
      return { ok: false, reason: '头像数据为空、不是合法 base64 或超过大小上限' };
    }
    let buf;
    try { buf = Buffer.from(b64, 'base64'); } catch { return { ok: false, reason: 'base64 解码失败' }; }
    if (!buf.length || buf.length > MAX_AVATAR_BYTES) return { ok: false, reason: '头像文件大小超出 1.5MB 上限' };
    const sniffed = sniffImageMime(buf);
    if (!sniffed) return { ok: false, reason: '图片格式不支持：只接受真实的 PNG、JPEG 或 WebP 图片（按文件头识别）' };

    mkdirSync(customAvatarsDir, { recursive: true });
    const id = `uav-${randomBytes(6).toString('hex')}`;
    const file = `${id}${sniffed.ext}`;
    writeFileSync(join(customAvatarsDir, file), buf, { flag: 'wx' });
    const entry = {
      id, file, label: String(label ?? '').trim().slice(0, 60) || `自定义头像 ${state.customAvatars.length + 1}`,
      group: 'custom', author: '用户上传', license: '用户私有', sourceUrl: '',
    };
    state.customAvatars = [...state.customAvatars, entry];
    writeRaw(KV_KEYS.customAvatars, state.customAvatars);
    const out = listAvatars().find((a) => a.id === id);
    return { ok: true, avatar: out };
  }

  function deleteAvatar(avatarId) {
    loadAll();
    const id = String(avatarId ?? '').trim();
    const target = state.customAvatars.find((a) => a.id === id);
    if (!target) return { ok: false, reason: BUILTIN_AVATAR_MAP.has(id) ? '出厂预设头像不可删除（不用它即可）' : '该自定义头像不存在' };
    state.customAvatars = state.customAvatars.filter((a) => a.id !== id);
    writeRaw(KV_KEYS.customAvatars, state.customAvatars);
    if (customAvatarsDir) {
      try { rmSync(join(customAvatarsDir, target.file), { force: true }); } catch { /* 文件已不在也继续清理引用 */ }
    }
    let overridesChanged = false;
    const nextOverrides = { ...state.cardAvatarOverrides };
    for (const [k, v] of Object.entries(nextOverrides)) {
      if (v === id) { nextOverrides[k] = null; overridesChanged = true; }
    }
    if (overridesChanged) {
      state.cardAvatarOverrides = nextOverrides;
      writeRaw(KV_KEYS.cardAvatarOverrides, state.cardAvatarOverrides);
    }
    if (state.userAvatarId === id) {
      state.userAvatarId = null;
      writeRaw(KV_KEYS.userAvatarId, null);
    }
    let cardsChanged = false;
    const nextCards = state.userCards.map((c) => {
      if (c.avatarId === id) { cardsChanged = true; return { ...c, avatarId: null }; }
      return c;
    });
    if (cardsChanged) {
      state.userCards = nextCards;
      writeRaw(KV_KEYS.userCards, state.userCards);
    }
    return { ok: true };
  }

  /** 给群聊 user 气泡取「你」的头像 URL。 */
  function userAvatarUrl() {
    loadAll();
    return avatarUrlFor(state.userAvatarId);
  }

  function readAvatarById(avatarId) {
    const id = String(avatarId ?? '').trim();
    if (!AVATAR_ID_RE.test(id)) return null;
    const extMime = (file) => {
      const m = /\.(webp|png|jpe?g)$/i.exec(file);
      return m ? MIME_BY_EXT[m[0].toLowerCase()] || 'application/octet-stream' : 'application/octet-stream';
    };
    try {
      if (BUILTIN_AVATAR_MAP.has(id)) {
        const file = BUILTIN_AVATAR_MAP.get(id).file;
        return { data: readFileSync(join(builtinAvatarsDir, file)), mime: extMime(file) };
      }
      const target = state.customAvatars.find((a) => a.id === id);
      if (!target || !customAvatarsDir) return null;
      const base = target.file.split('/').pop().split('\\').pop();
      return { data: readFileSync(join(customAvatarsDir, base)), mime: extMime(base) };
    } catch { return null; }
  }

  function importCardsJson(jsonText) {
    loadAll();
    const text = String(jsonText ?? '').trim();
    if (!text) return { ok: false, reason: '粘贴的 JSON 为空' };
    if (text.length > 200_000) return { ok: false, reason: 'JSON 太长（上限 200KB）' };
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { return { ok: false, reason: `JSON 解析失败：${e?.message ?? e}` }; }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.personas) ? parsed.personas
      : (parsed && typeof parsed === 'object' && (parsed.name || parsed.stylePrompt || parsed.id) ? [parsed] : null);
    if (!list) return { ok: false, reason: 'JSON 需为卡片数组、{ "personas": [...] } 或单张卡片对象' };
    if (list.length > 50) return { ok: false, reason: '一次最多导入 50 张卡' };

    const skippedIds = [];
    let importedCount = 0;
    const merged = new Map(state.userCards.map((c) => [c.id, c]));
    for (const raw of list) {
      const c = normalizeCardRecord(raw);
      if (!c || BUILTIN_PERSONA_PRESETS.some((p) => p.id === c.id)) {
        skippedIds.push(String(raw?.id ?? '(无 id)'));
        continue;
      }
      merged.set(c.id, persistUserCard(c));
      importedCount += 1;
    }
    state.userCards = [...merged.values()];
    writeRaw(KV_KEYS.userCards, state.userCards.map(persistUserCard));
    return { ok: true, importedCount, skippedIds, userCards: state.userCards.map(toPublicCard) };
  }

  function leadEffectiveCard(leadModelObj) {
    loadAll();
    const l = state.leadPersona;
    const map = cardsMap();
    const validIds = new Set(Object.keys(map));
    let pid = 'general';
    if (l.mode === 'fixed' && l.personaId && map[l.personaId]) pid = l.personaId;
    else if (l.mode === 'follow-model' || l.mode === 'fixed') {
      pid = resolvePersonaIdForSeat({
        manualOverride: null, seatId: null, model: leadModelObj,
        modelRules: state.modelRules, seatBindings: {}, validIds,
      });
    }
    return { card: map[pid] ?? null, personaId: pid };
  }

  function modelLabelOf(m) {
    if (!m) return '';
    if (typeof m === 'string') return m;
    return String(m.model ?? '');
  }

  function badgePayload({ sessionId = null } = {}) {
    loadAll();
    const modelObj = typeof deps.getLeadModelInfo === 'function'
      ? (deps.getLeadModelInfo(sessionId) ?? null) : null;
    const { card, personaId } = leadEffectiveCard(modelObj);
    const effectiveOn = Boolean(state.leadPersona.enabled);
    return {
      ok: true,
      enabled: effectiveOn,
      mode: state.leadPersona.mode,
      personaId: state.leadPersona.personaId,
      personaMode: state.leadPersona.personaMode,
      effectivePersonaId: effectiveOn ? personaId : 'general',
      name: effectiveOn
        ? (card && personaId !== 'general' ? card.name : '未匹配人设卡')
        : (card ? card.name : '未指定人设卡'),
      avatarUrl: effectiveOn && card && personaId !== 'general' ? avatarUrlFor(effectiveAvatarIdOf(card.id, card.avatarId)) : '',
      modelLabel: modelLabelOf(modelObj),
    };
  }

  /**
   * 供宿主 `systemPrompt.section` 的 `text(context)` 动态调用：只对根会话（非子会话）注入 Lead 交流口吻。
   * @param {any} context 宿主提示段上下文（含 context.agent）
   * @param {(ctx:any)=>boolean} isRootFn 项目标准根会话判定（如 callerIsRoot）
   */
  function leadPromptForContext(context, isRootFn) {
    try {
      loadAll();
      const l = state.leadPersona;
      if (!l.enabled) return '';
      const agent = context?.agent;
      if (!agent || typeof isRootFn !== 'function' || !isRootFn(context)) return '';

      let modelObj = null;
      if (context?.modelSelection?.model) modelObj = context.modelSelection;
      if (!modelObj) {
        try { modelObj = typeof agent.model?.current === 'function' ? agent.model.current() : null; } catch { modelObj = null; }
      }
      if (!modelObj && typeof deps.getLeadModelInfo === 'function') {
        try { modelObj = deps.getLeadModelInfo(null); } catch { modelObj = null; }
      }
      const { card, personaId } = leadEffectiveCard(modelObj);
      if (!card || personaId === 'general') return '';
      let styleText = '';
      if (l.personaMode === 'light') styleText = card.shortStyle || (card.stylePrompt ? card.stylePrompt.split('\n')[0] : '');
      else styleText = card.stylePrompt || card.shortStyle;
      if (!styleText) return '';

      return [
        `【与你用户交流时的语气设定】用户已开启你的专属交流人设「${card.name}」（只是日常陪伴交流的语气花名，不改变你的岗位与职责身份，别人叫你花名或岗位名都是叫你）。与用户日常对话时可带以下语气：`,
        styleText,
        [
          '边界（优先级高于以上语气设定，冲突时一律以下列规则为准）：',
          '1. 岗位/Lead 职责规则、mind:workflow 路由规则与用户当前明确要求始终高于语气设定；',
          '2. 调用工具、派发或修改工单（intent/commission/work_plan）、写代码或文档正文、做验收裁决或输出 JSON 时，一律保持专业规范写法，绝不夹带人设口癖、花名自称或俏皮比喻；工单与任务正文只写清晰事实与要求；',
          '3. 风格只影响自然聊天时的语气分寸，不降低事实、证据与代码质量标准；拿不准就坦承不知道。',
        ].join('\n'),
      ].join('\n\n');
    } catch {
      return '';
    }
  }

  return {
    getConfigPayload,
    personaOptions,
    roomSnapshot,
    cardsMap,
    avatarUrlFor,
    avatarUrlForCard,
    userAvatarUrl,
    saveUserCard,
    deleteUserCard,
    saveMounts,
    saveLeadPersona,
    saveCardAvatar,
    saveUserAvatar,
    uploadAvatar,
    deleteAvatar,
    readAvatarById,
    importCardsJson,
    leadPromptForContext,
    badgePayload,
  };
}
