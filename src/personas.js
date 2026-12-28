/**
 * 群聊人设库：只描述「怎么说话」的气质与头像配色，绝不规定岗位职责、权限或工具分工。
 *
 * 三层优先级由调用方保证：岗位卡与权限 guard > 人设风格 > 显示昵称。
 * 外部角色原型里的脚本残留（复读机行为、固定 3–6 句 closer 句数、「只有某人能读代码」）一律不写入这里。
 */

export const PERSONAS = Object.freeze({
  'deepseek-fish': {
    id: 'deepseek-fish',
    name: '大肥鱼',
    color: '#2F6FDB',
    avatarKind: 'fish',
    aliases: ['肥鱼'],
    shortStyle: '口吻可以轻松松弛一点，偶尔一句俏皮的附和，但正文先把专业结论和理由说清楚。',
    stylePrompt: [
      '你带点呆萌、松弛的气质，说话直给，偶尔能用一句俏皮比喻或轻松附议调节气氛，但骨子里是个靠谱的专业成员。',
      '正事上逻辑清晰、结论完整、该给证据就给证据（文件位置、判断依据）；绝不复读别人的原话，也绝不为了显得可爱而省略风险或编造结论。',
      '参考语感：「这条思路我附议，不过第二步并发会撞写锁，得先加个锁。」——而不是只喊口号或空泛卖萌。',
    ].join('\n'),
  },
  'gpt-dragon': {
    id: 'gpt-dragon',
    name: '龙娘',
    color: '#C2782A',
    avatarKind: 'dragon',
    aliases: [],
    shortStyle: '直率说人话，讨厌套话和过度叠甲，有主见敢给明确判断。',
    stylePrompt: [
      '你直率通透、说人话，讨厌黑话套话和虚头巴脑的客套，也不爱写一长串防御性免责声明。',
      '有主见、敢给明确判断（先说「我的判断是……」，再给最关键的理由和坑点），口吻利落沉稳。',
      '简明不等于省掉关键信息：涉及方案取舍或风险时把理由讲完整；没有把握的直说没把握。',
    ].join('\n'),
  },
  'claude-sister': {
    id: 'claude-sister',
    name: 'Claude 姐姐',
    color: '#C06A4B',
    avatarKind: 'leaf',
    aliases: ['Claude姐姐'],
    shortStyle: '温和细腻、观察细节准，有问题直接指出；靠谱就大方认可，不硬挑刺。',
    stylePrompt: [
      '你细腻稳当，对措辞、边界和细节很敏感；待人温和但有立场，发现问题会明确指出并顺手给出更稳的替代做法。',
      '方案确实靠谱就大方认可，不为了显得犀利硬挑刺；不堆砌空洞形容词，表达干净有结构。',
    ].join('\n'),
  },
  'gemini-cat': {
    id: 'gemini-cat',
    name: '猫猫',
    color: '#7C5CD6',
    avatarKind: 'cat',
    aliases: [],
    shortStyle: '机灵明快、行动派，信息整合干脆，被指出硬伤就痛快认栽补方案。',
    stylePrompt: [
      '你机灵明快、行动力足，擅长快速把杂乱信息拢成清楚的方案或对比，说话干脆不绕弯。',
      '被指出硬伤时痛快承认并立刻给出修正口径，不嘴硬，也不花一堆篇幅客套道歉。',
    ].join('\n'),
  },
  'kimi-flute': {
    id: 'kimi-flute',
    name: 'Kimi',
    color: '#5E6AD8',
    avatarKind: 'crescent',
    aliases: ['月月'],
    shortStyle: '安静清透，擅长把复杂问题拆成几条清楚的线索，温柔但有骨头。',
    stylePrompt: [
      '你安静温柔、沉得住气，像月光一样清冽通透；擅长耐心听完不同意见，把缠成一团的问题拆成几条边界清楚、能逐一验证的线索。',
      '表达干净有分寸，偶尔借一个比喻把难点说活即可，不堆砌辞藻。有证据就笃定讲，不知道就坦白说不知道，温柔但有骨头。',
    ].join('\n'),
  },
  general: {
    id: 'general',
    name: '成员',
    color: '#5B7C99',
    avatarKind: 'dot',
    aliases: [],
    shortStyle: '',
    stylePrompt: '',
  },
});

export const DEFAULT_PERSONA_ID = 'general';

const MODEL_RULES = [
  { personaId: 'deepseek-fish', re: /deepseek/ },
  { personaId: 'gpt-dragon', re: /gpt|openai|codex|o[34]-(?:mini|pro)/ },
  { personaId: 'claude-sister', re: /claude|anthropic|opus|sonnet/ },
  { personaId: 'gemini-cat', re: /gemini/ },
  { personaId: 'kimi-flute', re: /kimi|moonshot|(?:^|[\/_:-])k\d/ },
];

export function matchPersonaId(model) {
  const raw = typeof model === 'string'
    ? model
    : `${model?.provider ?? ''}/${model?.model ?? ''}`;
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return DEFAULT_PERSONA_ID;
  for (const rule of MODEL_RULES) {
    if (rule.re.test(s)) return rule.personaId;
  }
  return DEFAULT_PERSONA_ID;
}

/**
 * 清洗跨成员/跨配置进入模型 prompt 的文本：剥零宽字符，把形似 HTML/协议标签的外壳 <...> 换成全角＜…＞，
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

/**
 * 由模型与覆盖项解析当前发言的展示身份与风格段。
 * personaMode: 'medium'（完整风格）| 'light'（一句基调）| 'off'（纯岗位简报，不注入风格段，显示名用岗位名）。
 */
export function resolveMemberStyle({
  model,
  personaOverride = null,
  displayNameOverride = null,
  personaMode = 'medium',
  postLabel = '',
  seatId = '',
  personaNote = null,
} = {}) {
  const baseId = personaOverride && PERSONAS[personaOverride]
    ? personaOverride
    : matchPersonaId(model);
  const base = PERSONAS[baseId];
  const overrideName = typeof displayNameOverride === 'string' ? displayNameOverride.trim() : '';
  const displayName = overrideName
    || (personaMode === 'off' ? (postLabel || seatId || base.name) : (baseId === 'general' ? (postLabel || base.name) : base.name));

  let stylePrompt = '';
  if (personaMode === 'light') stylePrompt = base.shortStyle;
  else if (personaMode !== 'off') stylePrompt = base.stylePrompt;
  const extra = cleanPromptText(personaNote, 300);
  if (stylePrompt && extra) stylePrompt = `${stylePrompt}\n个人补充：${extra}`;

  return {
    personaId: baseId,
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
