/**
 * 每轮标题层：把「这一问可能相关的标题」拼进目录段。
 *
 * 为什么需要：目录只给计数（`gameX(47)`），模型知道"有 47 条"，但不知道是哪几条。
 * 于是它要么不查、要么乱查——标题层补的就是这一步。
 *
 * 为什么**不**全库取：Lead 会把别的项目的标题也拉进来，每轮 20 条纯噪声。
 * 有当前项目就只取「当前项目 + org」，没有才用 Lead 全视角。
 *
 * @module mind/turn-context
 */
import { headlines, renderHeadlines } from './headlines.js';

/** 标题层每轮最多几条。目录段本来就只有 ~100 字，标题再多就把预算吃掉了。 */
export const TURN_TITLE_LIMIT = 8;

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
  const stripped = String(raw ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').trim();
  if (!stripped) return '';
  // 注入段和用户原话常在同一条消息里，中间用空行分隔：逐段判断，只留人写的那段。
  const paragraphs = stripped.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const injected = (p) => p.startsWith('The following replaces')
    || p.startsWith('## ')            // 目录层快照
    || p.startsWith('[pinned')        // 固定记忆
    || p.startsWith('MNEMON');        // 记忆注入
  const kept = paragraphs.filter((p) => !injected(p));
  const text = (kept[kept.length - 1] ?? '').trim();
  if (!text) return '';
  return text.slice(0, 300);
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

  // 有当前项目：收窄到「项目 + org」；没有：只有根会话才给全视角。
  const viewer = projectHint
    ? { member: 'lead', projects: [projectHint], lead: false }
    : { member: 'lead', projects: [], lead: Boolean(isRoot) };

  try {
    const r = headlines(db, { query: text, viewer, limit });
    // 零命中时 `headlines` 会退回坐标系模式（"我的记忆分布"）。
    // 那是**主动浏览**时该看的东西，不是每轮都该塞进上下文的——所以这里只取标题模式。
    if (r.mode !== 'titles') return '';
    return renderHeadlines(r);
  } catch (e) {
    // 每轮都跑，抛一次就把用户整轮弄崩——降级成空串，但要说实话
    return `⚠️ 标题层暂不可用：${e?.message ?? e}`;
  }
}
