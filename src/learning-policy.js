// 配置只从本机认证看板修改。默认跟随宿主指定的模型，不按可用列表顺序猜选。
const KEY = 'learning.v1';
const defaults = { enabled: true, sharing: true, provider: '', model: '' };

function valid(config) {
  return config && typeof config.enabled === 'boolean' && typeof config.sharing === 'boolean'
    && typeof config.provider === 'string' && typeof config.model === 'string'
    && config.provider.length <= 160 && config.model.length <= 160
    && (!!config.provider === !!config.model);
}

export function learningConfig(db) {
  const row = db.prepare('SELECT value FROM b_mind_settings WHERE key=?').get(KEY);
  if (!row) return { ...defaults };
  try {
    const config = JSON.parse(row.value);
    if (valid(config)) return config;
  } catch { /* 损坏的配置不能触发模型调用 */ }
  return { ...defaults, enabled: false, sharing: false };
}

export function saveLearningConfig(db, input, routes, now = Date.now()) {
  const config = learningConfig(db);
  for (const key of Object.keys(defaults)) {
    if (Object.hasOwn(input, key)) config[key] = input[key];
  }
  if (!valid(config)) throw new Error('请核对开关与模型设置');
  if (config.provider && (config.enabled || input.provider !== undefined || input.model !== undefined)
    && !routes.some(r => r.provider === config.provider && r.model === config.model)) {
    throw new Error('所选模型当前不可用，请核对 DSH 的可用模型');
  }
  db.prepare(`INSERT INTO b_mind_settings(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
    .run(KEY, JSON.stringify(config), now);
  return config;
}

// 共享范围只允许扩至同岗位。模型必须肯定适合共享，代码再剔除资源路径、项目标识、个人信息等。
// 访问方永远看不到源工单、事件和复验证据。未通过检查的条目只在来源项目试用。
export function mayShare(db, event, value) {
  const text = Object.values(value).join(' ').normalize('NFKC').toLowerCase();
  if (/[@\\\/`\u200b-\u200f\u202a-\u202e<>{}]|\d{5}|(?:\d+\.){3}\d+|[a-z0-9_-]+\.[a-z]{1,8}\b|编号|工单号|本项目|同事|姓名|客户|负责人|公司|联系人|敏感|内部|隐私|保密|私有|用户说|地址|账号|帐号|目录下|:\d+|\b(?:ssh|curl|powershell|sudo|cmd|http|file|git@)\b/i.test(text)) return false;
  if (/(?:项目名|群名|群号|真实姓名|电话|微信|邮箱|住址|群成员|项目代号|原话|验证码)|\b(?:npm|pnpm|pip|python|node|bash|sh|git|wget|chmod|npx)\s+[-\w.]+/i.test(text)) return false;
  const labels = db.prepare(`SELECT project_id AS name FROM b_projects
    UNION SELECT seat_id FROM b_seats UNION SELECT project_id FROM b_seats
    UNION SELECT display_name_override FROM b_group_members
    UNION SELECT seat_id FROM b_group_members UNION SELECT project_id FROM b_group_members`).all();
  const compact = text.replace(/\s/g, '');
  return ![event.project_id, event.seat_id, event.intent_id, ...labels.map(r => r.name)]
    .filter(v => v && v.length >= 2)
    .some(v => compact.includes(v.normalize('NFKC').toLowerCase().replace(/\s/g, '')));
}

// b_lessons.item_id 唯一。候选暂停时从所有推荐路径排除关联正文，按 id 查历史仍可核实。
// 用 b_items 的别名 i，避免把来源项目的反馈内容传给跨项目调用者。
export const PAUSED_LESSON_SQL = `(i.kind='lesson' AND EXISTS (
  SELECT 1 FROM b_lessons l WHERE l.item_id=i.id AND l.concern IS NOT NULL
))`;
export const SEARCHABLE_ITEM_SQL = `i.state IN ('active','disputed') AND NOT ${PAUSED_LESSON_SQL}`;

// 仅限本人确认“仅保留在本项目”或“撤回经验”。
export function stopSharing(db, id, now) {
  // 只退役本功能自己发布的记忆，不沿更正链去修改另一条用户记忆。
  db.prepare(`UPDATE b_items SET state='retired',updated_at=? WHERE id=
    (SELECT item_id FROM b_lessons WHERE id=?) AND state IN ('active','disputed')`).run(now, id);
}

export function suspendLesson(db, id, reason, now) {
  db.prepare(`UPDATE b_lessons SET concern=?,updated_at=MAX(updated_at+1,?) WHERE id=? AND visibility<>'withdrawn'`)
    .run(reason, now, id);
}

export function flagSource(db, intentId, attempt, reason, now) {
  const rows = db.prepare(`SELECT l.id FROM b_lessons l JOIN b_learning_events e ON e.id=l.source_event
    WHERE e.intent_id=? AND e.attempt=? AND l.visibility<>'withdrawn'`).all(intentId, attempt);
  for (const { id } of rows) suspendLesson(db, id, reason, now);
}
