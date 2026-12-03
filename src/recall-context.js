import { randomUUID } from 'node:crypto';
import { headlines, renderHeadlines } from './headlines.js';

/** 自动召回消息的来源。监听方据此跳过自己的注入，避免递归。 */
export const MIND_RECALL_SOURCE = 'dsh-mind';

/** 单条用户输入最多拿多少字符做检索；附件本身不进入词面查询。 */
const QUERY_MAX_CHARS = 4000;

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
    .join('\n')
    .trim();
  return text.slice(0, QUERY_MAX_CHARS);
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
  if (result.mode === 'vocab' && result.items.length === 0) {
    return { text: '', ...(result.lexicalError ? { lexicalError: result.lexicalError } : {}) };
  }
  const titles = renderHeadlines(result);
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
