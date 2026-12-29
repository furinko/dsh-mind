/**
 * 人设卡字段规整与说话风格解析（纯函数，不含存储与模型匹配策略）。
 *
 * 职责边界：
 * - 模型规则、席位绑定、用户开关与持久化统一在 `src/persona-settings.js`；
 * - 本模块只负责把一张卡规整为安全字段，并按 medium/light/off 解析出昵称、配色、头像与风格段；
 * - 三层优先级由调用方与本模块共同保证：岗位卡与权限 guard > 人设风格 > 显示昵称。
 */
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
const SHORT_STYLE_MAX = 400;
const STYLE_PROMPT_MAX = 2000;

export const PERSONAS = Object.freeze({
  [DEFAULT_PERSONA_ID]: Object.freeze({
    id: DEFAULT_PERSONA_ID,
    name: '成员',
    color: DEFAULT_COLOR,
    avatarKind: 'dot',
    aliases: Object.freeze([]),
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

/** 规范化一张人设卡基础字段；不合法（缺 id、保留 id=general、格式错）返回 null。 */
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
  return {
    id,
    name,
    color,
    avatarKind,
    aliases,
    shortStyle: cleanPromptText(raw.shortStyle, SHORT_STYLE_MAX),
    stylePrompt: cleanPromptText(raw.stylePrompt, STYLE_PROMPT_MAX),
  };
}

/** 由卡数组或已构建 map 构造 { general, ...cards } 目录：general 固定为中性兜底且不可被覆盖。 */
export function buildPersonaMap(cardsOrMap = []) {
  const map = { [DEFAULT_PERSONA_ID]: PERSONAS[DEFAULT_PERSONA_ID] };
  if (cardsOrMap && typeof cardsOrMap === 'object' && !Array.isArray(cardsOrMap)) {
    for (const [k, card] of Object.entries(cardsOrMap)) {
      if (k !== DEFAULT_PERSONA_ID && card) map[k] = card;
    }
    return map;
  }
  for (const card of Array.isArray(cardsOrMap) ? cardsOrMap : []) {
    if (!card || card.id === DEFAULT_PERSONA_ID || map[card.id]) continue;
    map[card.id] = card;
  }
  return map;
}

/**
 * 按给定 personaOverride（调用方已解析出的目标卡 id，含 general）与浓度解析显示名与风格段。
 * - personaOverride 指向不存在的卡时回退 general（不擅自套用任何默认角色）；
 * - medium 用 stylePrompt；light 用 shortStyle（缺省取 stylePrompt 首行）；off 不注入风格与 personaNote、昵称用岗位名。
 */
export function resolveMemberStyle({
  personaOverride = null,
  displayNameOverride = null,
  personaMode = 'medium',
  postLabel = '',
  seatId = '',
  personaNote = null,
  cards = null,
} = {}) {
  const map = buildPersonaMap(cards);
  const baseId = personaOverride && map[personaOverride] ? personaOverride : DEFAULT_PERSONA_ID;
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

/** 同群重名顺延编号，保留 Lead 的称呼。大小写规则与 @ 解析一致。 */
export function dedupeDisplayNames(items = [], reserved = []) {
  const used = new Set(reserved.map(name => name.trim().toLowerCase()));
  const seatNames = new Set(items.map(item => String(item?.seatId ?? '').trim().toLowerCase()));
  const out = {};
  for (const item of items) {
    const seatId = String(item?.seatId ?? '');
    if (!seatId) continue;
    const base = String(item?.displayName ?? '').trim() || '成员';
    let candidate = base;
    let n = 2;
    const taken = name => used.has(name) || (name !== seatId.toLowerCase() && seatNames.has(name));
    while (taken(candidate.toLowerCase())) {
      candidate = `${base} ${n++}`;
    }
    used.add(candidate.toLowerCase());
    out[seatId] = candidate;
  }
  return out;
}
