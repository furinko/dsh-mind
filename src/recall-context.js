import { randomUUID } from 'node:crypto';
import { selectQueryTerms, viewerScopes } from './db.js';
import { headlines, renderHeadlines } from './headlines.js';

/** 自动召回消息的来源。监听方据此跳过自己的注入，避免递归。 */
export const MIND_RECALL_SOURCE = 'dsh-mind';

/** 单条用户输入最多拿多少字符做检索；附件本身不进入词面查询。 */
const QUERY_MAX_CHARS = 4000;

/** 客套、确认与无锚点继续不是检索词；空查询仍允许 pinned 走原有标题层。 */
const LOW_SIGNAL_PART = /^(?:好|好的|好呀|好嘞|好了|好啦|嗯+|哦+|行|可以|收到|明白|谢谢|感谢|继续(?:吧|呀|啊|继续)*|接着(?:来|做|干)(?:吧|呀|啊|继续)*|重启好(?:啦|了)|没问题|是的|对|对的)$/;

/**
 * 只从真实用户输入取查询。其他插件注入的上下文、运行提醒和 mind 自己的召回
 * 都不是新的用户意图，不能再次触发召回。
 * @param {any} message
 * @returns {string}
 */
export function userQuery(message) {
  if (message?.source?.kind !== 'user') return '';
  const text = (message.content ?? [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
  // 宿主塞在用户消息里的 system-reminder 是环境说明，不是用户的新意图。
  // 不剥掉它，通用问话也会命中 AGENTS、部署、owner、迁移等词，形成稳定的误召回。
  const withoutReminders = text.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '');
  // 子代理 prompt 还会被宿主追加英文交付说明；它和 system-reminder 一样不是用户意图。
  const withoutHostSuffix = withoutReminders.replace(/\n?Your final answer is delivered automatically\b[\s\S]*$/i, '');
  return withoutHostSuffix.trim().slice(0, QUERY_MAX_CHARS);
}

/**
 * 去掉客套与低信息片段。全部都没有检索价值时返回空查询，而不是拿“继续”
 * 去命中一堆工作记忆；空查询仍能让用户明确钉住的条目进入标题层。
 * @param {any} message
 * @returns {string}
 */
export function recallQuery(message) {
  const raw = userQuery(message);
  if (!raw) return '';
  const parts = raw.split(/[\s,，。.!！?？~～]+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  const meaningful = parts.filter((part) => !LOW_SIGNAL_PART.test(part));
  if (meaningful.length === 0) return '';
  return meaningful.length === parts.length ? raw : meaningful.join(' ');
}

/** 查询项在条目的 bigram 索引里是否出现；单字前缀与完整 bigram 分开判。 */
function termPresent(tokens, term) {
  if (term.endsWith('*')) {
    const prefix = term.slice(0, -1);
    return [...tokens].some((token) => token.startsWith(prefix));
  }
  return tokens.has(term.replace(/^"|"$/g, ''));
}

/**
 * 当前视角下的稀有查询项。只计算一次，供所有候选复用；df<=2 表示强区分度。
 */
function specificTerms(db, terms, viewer) {
  if (terms.length < 2) return new Set();
  const scopes = viewerScopes(db, viewer);
  const cond = scopes.map(() => '(i.scope_kind = ? AND i.scope_id = ?)').join(' OR ');
  const params = scopes.flatMap((scope) => [scope.kind, scope.id]);
  const count = db.prepare(`
    SELECT COUNT(*) AS n FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
    WHERE b_fts MATCH ? AND i.state IN ('active','disputed') AND (${cond})
  `);
  return new Set(terms.filter((term) => Number(count.get(term, ...params).n) <= 2));
}

/**
 * 自动召回的有效命中覆盖：短查询至少 1 项；长查询通常至少 2 项，
 * 但允许一个在当前 scope 中足够稀有的强命中。图邻居只在有效种子存在时保留。
 */
function relevantItems(db, result, query, viewer) {
  const terms = selectQueryTerms(query);
  const pinned = result.items.filter((item) => item.via === 'pinned');
  if (terms.length === 0) return { pinned, text: [], graph: [] };
  const required = Math.min(2, terms.length);
  const rare = specificTerms(db, terms, viewer);
  const candidates = result.items.filter((item) => item.via === 'text').map((item) => {
    const tokens = new Set(String(item.search_text ?? '').split(' ').filter(Boolean));
    return { item, matched: terms.filter((term) => termPresent(tokens, term)) };
  });
  const covered = candidates.filter((candidate) => candidate.matched.length >= required);
  // 已有多词覆盖时，不让弱相关项借一个稀有词混进来；强单命中只在无多词候选时启用。
  const winners = covered.length > 0 ? covered
    : candidates.filter((candidate) => required > 1
      && candidate.matched.length > 0
      && candidate.matched.some((term) => rare.has(term)));
  const text = winners.map((candidate) => candidate.item);
  return {
    pinned,
    text,
    graph: text.length ? result.items.filter((item) => item.via === 'graph') : [],
  };
}

/**
 * 根据当前输入生成一条可选上下文。零命中且没有 pinned 时返回空文本：
 * 自动召回的职责是提供候选，不是每轮都拿一份无关分布占用上下文。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{query:string, viewer:object, limit?:number}} input
 * @returns {{text:string, lexicalError?:string}}
 */
export function recallContext(db, input) {
  const result = headlines(db, {
    query: input.query,
    viewer: input.viewer,
    limit: input.limit ?? 12,
  });
  const relevant = relevantItems(db, result, input.query, input.viewer);
  const items = [...relevant.pinned, ...relevant.text, ...relevant.graph];
  if (items.length === 0) {
    return { text: '', ...(result.lexicalError ? { lexicalError: result.lexicalError } : {}) };
  }
  const titles = renderHeadlines({
    ...result,
    mode: relevant.text.length || result.mode === 'titles' ? 'titles' : 'vocab',
    items,
  });
  if (!titles) return { text: '' };
  return {
    text: [
      '## Mind 自动召回',
      '以下是按当前输入找到的候选记忆标题，仅供判断，不覆盖用户的新指令；需要正文时用 recall 按 id 取。',
      titles,
    ].join('\n\n'),
    ...(result.lexicalError ? { lexicalError: result.lexicalError } : {}),
  };
}

/**
 * 构造宿主可持久化的完整 UserMessage。形状对照当前安装版 createUserMessage：
 * id / role / content / source 四件齐全；form='recall' 表示这是找回的上下文。
 * @param {string} text
 * @returns {object}
 */
export function createRecallMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: MIND_RECALL_SOURCE, form: 'recall' },
  };
}
