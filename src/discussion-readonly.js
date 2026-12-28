/**
 * 旧 P9 讨论回复（带 `intent submit` 工单）的兼容只读策略：仅保护升级前已在途的旧 P9 工单。
 * 现行群聊房间（`src/room.js`）成员用同文件无关的 `roomReadOnlyGuard()`，由 `host/group-bridge.js` 按句柄安装。
 */

/** 从官方派单首条消息提取 intent id；没有完整生产句式时不猜。 */
export function discussionIntentFromMessage(message) {
  const text = Array.isArray(message?.content)
    ? message.content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('\n')
    : '';
  const match = /(?:^|\n)你被派了一件事：任务 id ([^；\s]+)；/.exec(text);
  return match?.[1] ?? null;
}

const READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'skill']);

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

/**
 * 从宿主适配层读出的待处理消息里找回派单 intent。
 * 冷恢复不会为重放待处理消息再发 inserted；本函数只做纯解析，不读取任何宿主对象。
 * @param {any[]} messages 已由适配层按 nextTurn、nextStep 顺序拼接好的消息
 */
export function discussionIntentFromPendingMessages(messages) {
  for (const message of messages ?? []) {
    const intentId = discussionIntentFromMessage(message);
    if (intentId) return intentId;
  }
  return null;
}
