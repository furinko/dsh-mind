/** Project 讨论回复的 Agent 级只读策略。 */

/** 从官方派单首条消息提取 intent id；没有完整生产句式时不猜。 */
export function discussionIntentFromMessage(message) {
  const text = Array.isArray(message?.content)
    ? message.content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('\n')
    : '';
  const match = /(?:^|\n)你被派了一件事：任务 id ([^；\s]+)；/.exec(text);
  return match?.[1] ?? null;
}

const READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep']);

/**
 * 所有工具（含 scoped/PTC）都经过 guard；只有只读工具与讨论回复必需的两个受控写动作放行。
 * intent/org/discussion 内仍由各自既有权限与状态机再次校验，guard 不是授权来源。
 */
export function discussionReadOnlyGuard(intentId) {
  if (!intentId) throw new Error('discussion guard 需要当前 intent id');
  return (execution) => {
    const name = String(execution?.name ?? '');
    const args = execution?.arguments ?? {};
    const action = args.action;
    if (READ_TOOLS.has(name)) return undefined;
    if (name === 'org' && (action === 'list' || (action === 'bind' && args.id === intentId))) return undefined;
    if (name === 'intent' && action === 'list') return undefined;
    if (name === 'intent' && ['submit', 'show', 'team_links'].includes(action) && args.id === intentId) return undefined;
    if (name === 'discussion' && action === 'list') return undefined;
    return `Project 讨论回复处于只读模式：拒绝 ${name || '未知工具'}${action ? ` ${action}` : ''}；只读检查后请用 intent submit 交回当前任务 ${intentId}`;
  };
}

/** 冷恢复不会为重放 inbox 再发 inserted；宿主 Agent 自带 nextTurn/nextStep 待处理消息。 */
export function discussionIntentFromPendingInbox(agent) {
  for (const message of [...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])]) {
    const intentId = discussionIntentFromMessage(message);
    if (intentId) return intentId;
  }
  return null;
}
