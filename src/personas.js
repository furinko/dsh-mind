/**
 * 群聊人设机制（不含任何出厂角色卡）：只描述「怎么说话」的气质解析与私有卡加载，绝不规定岗位职责、权限或工具分工。
 *
 * 边界：
 * - 出厂代码只内置中性兜底 `general`（无风格段、昵称回落岗位名），不预置任何具体二创人设；
 * - 具体人设卡由使用者在私有文件（默认 `<数据根>/private/personas.json`，不随公开包分发）自行配置；
 * - 三层优先级由调用方与本模块共同保证：岗位卡与权限 guard > 人设风格 > 显示昵称。
 */
import { readFileSync, statSync } from 'node:fs';

export const DEFAULT_PERSONA_ID = 'general';

export const AVATAR_KINDS = Object.freeze([
  'dot', 'fish', 'dragon', 'cat', 'leaf', 'crescent', 'flower', 'fox', 'fan', 'wave', 'star', 'prism',
]);
const AVATAR_SET = new Set(AVATAR_KINDS);

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_COLOR = '#5B7C99';
const ID_MAX = 64;
const NAME_MAX = 40;
const ALIAS_MAX = 12;
const ALIAS_NAME_MAX = 40;
const MATCH_RULE_MAX = 12;
const SHORT_STYLE_MAX = 400;
const STYLE_PROMPT_MAX = 2000;

export const PERSONAS = Object.freeze({
  [DEFAULT_PERSONA_ID]: Object.freeze({
    id: DEFAULT_PERSONA_ID,
    name: '成员',
    color: DEFAULT_COLOR,
    avatarKind: 'dot',
    aliases: Object.freeze([]),
    match: Object.freeze([]),
    shortStyle: '',
    stylePrompt: '',
  }),
});

/**
 * 清洗进入模型 prompt 的文本：剥零宽字符，把形似 HTML/协议标签的外壳 <...> 换成全角＜…＞，
 * 普通数学比较「a < b」不受影响，防伪造 <system-reminder> 等系统块。
 */
export function cleanPromptText(value, maxLen = 4000) {
  const text = String(value ?? '')
    .replace(/[​-‍﻿]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/<\/?[A-Za-z][^>\n]{0,80}>/g, (tag) => `＜${tag.slice(1, -1)}＞`)
    .trim();
  if (maxLen > 0 && text.length > maxLen) return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
  return text;
}

/** 规范化一张私有卡；不合法（缺 id、保留 id=general、格式错）返回 null。 */
export function normalizePersonaCard(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id ?? '').trim();
  if (!id || id === DEFAULT_PERSONA_ID || id.length > ID_MAX || !/^[\w.:-]+$/.test(id)) return null;
  const name = cleanPromptText(raw.name ?? id, NAME_MAX).trim() || id;
  const color = typeof raw.color === 'string' && HEX_COLOR.test(raw.color.trim()) ? raw.color.trim() : DEFAULT_COLOR;
  const avatarKind = AVATAR_SET.has(raw.avatarKind) ? raw.avatarKind : 'dot';

  const aliases = [];
  if (Array.isArray(raw.aliases)) {
    for (const item of raw.aliases) {
      const a = cleanPromptText(item, ALIAS_NAME_MAX).trim();
      if (a && a !== name && !aliases.includes(a)) aliases.push(a);
      if (aliases.length >= ALIAS_MAX) break;
    }
  }

  const match = [];
  const rawMatch = Array.isArray(raw.match) ? raw.match : (raw.match != null ? [raw.match] : []);
  for (const item of rawMatch) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s || s.length > 120) continue;
    if (s.startsWith('/')) {
      const endSlash = s.lastIndexOf('/');
      if (endSlash <= 0) continue;
      const flags = s.slice(endSlash + 1).replace(/[^i]/g, '');
      try {
        // 校验正则合法性；编译失败跳过这一条规则，不影响整卡与其他规则。
        // eslint-disable-next-line no-new
        new RegExp(s.slice(1, endSlash), flags);
        const normalized = `/${s.slice(1, endSlash)}/${flags}`;
        if (!match.includes(normalized)) match.push(normalized);
      } catch { /* 非法正则忽略该条 */ }
    } else {
      const low = s.toLowerCase();
      if (!match.includes(low)) match.push(low);
    }
    if (match.length >= MATCH_RULE_MAX) break;
  }

  const shortStyle = cleanPromptText(raw.shortStyle, SHORT_STYLE_MAX);
  const stylePrompt = cleanPromptText(raw.stylePrompt, STYLE_PROMPT_MAX);
  return { id, name, color, avatarKind, aliases, match, shortStyle, stylePrompt };
}

/** 由私有卡数组（或已构建的 map）构造目录 map：始终含 general，私有卡不可覆盖 general，同 id 保留第一张。 */
export function buildPersonaMap(cardsOrMap) {
  if (cardsOrMap && typeof cardsOrMap === 'object' && !Array.isArray(cardsOrMap)) {
    if (cardsOrMap[DEFAULT_PERSONA_ID]) return cardsOrMap;
    const out = { [DEFAULT_PERSONA_ID]: PERSONAS[DEFAULT_PERSONA_ID] };
    for (const [k, v] of Object.entries(cardsOrMap)) if (k !== DEFAULT_PERSONA_ID && v) out[k] = v;
    return out;
  }
  const out = { [DEFAULT_PERSONA_ID]: PERSONAS[DEFAULT_PERSONA_ID] };
  const list = Array.isArray(cardsOrMap) ? cardsOrMap : [];
  for (const raw of list) {
    const card = raw && raw.match && Array.isArray(raw.match) && raw.aliases && Array.isArray(raw.aliases)
      ? raw
      : normalizePersonaCard(raw);
    if (!card || card.id === DEFAULT_PERSONA_ID || out[card.id]) continue;
    out[card.id] = card;
  }
  return out;
}

/** 给 UI 下拉框用的精简目录（不含 stylePrompt 正文），不含 general（由前端固定提供「跟随模型/通用」项）。 */
export function personaOptionsFrom(cardsOrMap) {
  const map = buildPersonaMap(cardsOrMap);
  return Object.values(map)
    .filter((p) => p.id !== DEFAULT_PERSONA_ID)
    .map((p) => ({ id: p.id, name: p.name, color: p.color, avatarKind: p.avatarKind }));
}

function ruleMatches(rule, haystackLower) {
  if (rule.startsWith('/')) {
    const last = rule.lastIndexOf('/');
    try { return new RegExp(rule.slice(1, last), 'i').test(haystackLower); } catch { return false; }
  }
  return haystackLower.includes(rule);
}

export function matchPersonaId(model, cardsOrMap = PERSONAS) {
  const raw = typeof model === 'string'
    ? model
    : `${model?.provider ?? ''}/${model?.model ?? ''}`;
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return DEFAULT_PERSONA_ID;
  const map = buildPersonaMap(cardsOrMap);
  for (const card of Object.values(map)) {
    if (card.id === DEFAULT_PERSONA_ID) continue;
    if (Array.isArray(card.match) && card.match.some((rule) => ruleMatches(rule, s))) return card.id;
  }
  return DEFAULT_PERSONA_ID;
}

/**
 * 由当前运行模型与覆盖项解析展示身份与风格段。
 * personaMode: 'medium'（完整风格）| 'light'（一句基调）| 'off'（纯岗位简报，不注入风格或备注，显示名用岗位名）。
 */
export function resolveMemberStyle({
  model,
  personaOverride = null,
  displayNameOverride = null,
  personaMode = 'medium',
  postLabel = '',
  seatId = '',
  personaNote = null,
  cards = null,
} = {}) {
  const map = buildPersonaMap(cards);
  const baseId = personaOverride && map[personaOverride]
    ? personaOverride
    : matchPersonaId(model, map);
  const base = map[baseId] ?? PERSONAS[DEFAULT_PERSONA_ID];
  const overrideName = typeof displayNameOverride === 'string' ? displayNameOverride.trim() : '';
  const displayName = overrideName
    || (personaMode === 'off' || base.id === DEFAULT_PERSONA_ID
      ? (postLabel || seatId || base.name)
      : base.name);

  let stylePrompt = '';
  if (personaMode === 'light') stylePrompt = base.shortStyle || (base.stylePrompt ? base.stylePrompt.split('\n')[0] : '');
  else if (personaMode !== 'off') stylePrompt = base.stylePrompt;
  const extra = cleanPromptText(personaNote, 300);
  if (personaMode !== 'off' && extra) stylePrompt = stylePrompt ? `${stylePrompt}\n个人补充：${extra}` : `个人补充：${extra}`;

  return {
    personaId: base.id,
    displayName,
    color: base.color,
    avatarKind: base.avatarKind,
    stylePrompt,
  };
}

/** 同群同名显示名加序号去重（保留第一个原名；与已有「名字 2」冲突时顺延），返回 seatId -> 名称对象。 */
export function dedupeDisplayNames(items = []) {
  const used = new Set();
  const out = {};
  for (const item of items) {
    const seatId = String(item?.seatId ?? '');
    if (!seatId) continue;
    const base = String(item?.displayName ?? '').trim() || '成员';
    let candidate = base;
    let n = 2;
    while (used.has(candidate)) {
      candidate = `${base} ${n++}`;
    }
    used.add(candidate);
    out[seatId] = candidate;
  }
  return out;
}

const privateFileCache = new Map(); // filePath -> { mtimeMs, size, result }

function parsePersonasFileText(text) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.personas) ? parsed.personas : null;
  if (!list) throw new Error('personas.json 顶层必须是数组或 { "personas": [...] }');
  const cards = [];
  const seen = new Set();
  for (const raw of list) {
    const card = normalizePersonaCard(raw);
    if (!card || seen.has(card.id)) continue;
    seen.add(card.id);
    cards.push(card);
  }
  return { cards, map: buildPersonaMap(cards), options: personaOptionsFrom(cards) };
}

/**
 * 读取私有 persona JSON 文件（格式 { version, personas: [...] } 或直接数组）。
 * - 不存在时返回空私有卡（只剩内置 general），不报错；
 * - mtimeMs 与 size 未变直接复用内存缓存；文件内容暂时写坏时回退上一份好缓存（下次再重试），不让群聊裸奔或中断。
 */
export function loadPrivatePersonas(filePath) {
  const empty = { cards: [], map: PERSONAS, options: [] };
  const p = typeof filePath === 'string' ? filePath.trim() : '';
  if (!p) return empty;
  let st;
  try { st = statSync(p); } catch { return empty; }
  const cached = privateFileCache.get(p);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.result;
  try {
    const result = parsePersonasFileText(readFileSync(p, 'utf8'));
    privateFileCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, result });
    return result;
  } catch (error) {
    const fallback = cached?.result ?? empty;
    return { ...fallback, error: String(error?.message ?? error) };
  }
}
