/**
 * 每轮标题层：把「这一问可能相关的标题」拼进目录段。
 *
 * 为什么需要：目录只给计数（`gameX(47)`），模型知道"有 47 条"，但不知道是哪几条。
 * 于是它要么不查、要么乱查——标题层补的就是这一步。
 *
 * 为什么**不**全库取：Lead 会把别的项目的标题也拉进来，每轮 20 条纯噪声。
 * 自动检索只看当前项目与组织共用记录。其他项目由调用方按需主动查证。
 *
 * @module mind/turn-context
 */
import { headlines, renderHeadlines } from './headlines.js';
import { stripReminders } from './session-digest.js';
import { stripQueryPayload } from './db.js';

/** 标题层每轮最多几条。目录段本来就只有 ~100 字，标题再多就把预算吃掉了。 */
export const TURN_TITLE_LIMIT = 8;
const FALLBACK_LIMIT = 3;

/**
 * 从一条 `user/message` 里取出**用户真正说的话**。
 *
 * 宿主会把注入内容也塞进同一条消息（`<system-reminder>`、记忆快照、"The following replaces…"）。
 * 直接拿全文当查询词，就会把 "to"/"in" 这类英文碎片当命中词——标题层显示成 `[to]`，
 * 而且会误召回（"desktop" 里正好含 "to"）。
 *
 * @param {string} raw
 * @returns {string} 空串表示这条不是"人说的话"
 */
export function visibleUserText(raw) {
  // 先剥掉整段代码与路径，避免截断后丢失围栏而把片段当作自然语言。
  const stripped = stripQueryPayload(stripReminders(raw));
  if (!stripped) return '';
  // 多段请求的主题常写在开头，末段可能只有格式要求。
  const paragraphs = stripped.split(/(?:\r?\n){2,}/).map((p) => p.trim()).filter(Boolean);
  const injected = (p) => p.startsWith('The following replaces')
    || p.startsWith('## ')            // 目录层快照
    || p.startsWith('[pinned')        // 固定记忆
    || p.startsWith('MNEMON');        // 记忆注入
  const text = paragraphs.filter((p) => !injected(p)).join('\n');
  return text.length <= 300 ? text : text.slice(0, 150) + '\n' + text.slice(-149);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{query?:string, projectHint?:string|null, isRoot?:boolean, limit?:number}} opts
 * @returns {string} 空串表示这一轮没有可展示的标题
 */
export function turnHeadlines(db, { query, projectHint = null, isRoot = false, limit = TURN_TITLE_LIMIT } = {}) {
  const text = String(query ?? '').trim();
  if (!text) return '';                       // 没有查询词 → 不给"按时间排的 20 条"
  // 太短的查询没有判别力（"好"/"可以"），按它去检索只会得到噪声。
  if (text.length < 4) return '';
  // 既没有项目线索、又不是根会话：没有可查的范围，不给（也不泄露别的项目的分布）
  if (!projectHint && !isRoot) return '';

  try {
    const viewer = { projects: projectHint ? [projectHint] : [] };
    // 整句优先，余量留给末段问题与开头主题。各段共用读域和相关性门槛。
    const lines = text.split('\n');
    const items = new Map();
    for (const part of new Set([text, lines.at(-1).trim(), lines[0].trim()])) {
      if (part.length < 4) continue;
      const result = headlines(db, { query: part, viewer, limit, titlesOnly: true });
      if (result.lexicalError) return `⚠️ 标题检索暂不可用：${result.lexicalError}`;
      for (const item of result.items) items.set(item.id, item);
      if (items.size >= limit) break;
    }
    // 仅在常规检索未命中时补查末段问题。末段很短时，主题通常在开头。
    if (!items.size) {
      const last = lines.at(-1).trim();
      const passage = last.length >= 24 ? last : lines[0].trim();
      if (passage.length >= 24) {
        const result = headlines(db, { query: passage, viewer, limit: Math.min(FALLBACK_LIMIT, limit), titlesOnly: true, passage: true });
        if (result.lexicalError) return `⚠️ 标题检索暂不可用：${result.lexicalError}`;
        if (result.items.length) return renderHeadlines(result);
      }
    }
    return items.size ? renderHeadlines({ mode: 'titles', items: [...items.values()].slice(0, limit) }) : '';
  } catch (e) {
    // 每轮都跑，抛一次就把用户整轮弄崩——降级成空串，但要说实话
    return `⚠️ 标题层暂不可用：${e?.message ?? e}`;
  }
}
