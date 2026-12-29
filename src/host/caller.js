/** 宿主工具/命令调用方身份的唯一读取点。身份只来自宿主第二参，不接受工具参数自报。 */

/** @param {any} args2 @returns {string|null} */
export function callerSessionId(args2) {
  try {
    const value = args2?.agent?.session?.id;
    return typeof value === 'string' && value.trim() ? value : null;
  } catch {
    return null;
  }
}

/** 根会话是 Lead；宿主给子代理 header 写 origin:'subagent'。 @param {any} args2 */
export function callerIsRoot(args2) {
  if (!callerSessionId(args2)) return false;
  try {
    const { session } = args2.agent;
    return Boolean(session.header && session.header.origin !== 'subagent');
  } catch {
    return false;
  }
}

/**
 * 调用方会话 header 里的工作目录（原样返回，缺失为 undefined）。
 * 与原先业务层的 `args2?.agent?.session?.header?.cwd` 表达式等价：不额外吞读取异常，
 * 返回值的类型/空值判断仍由调用方负责。 @param {any} args2
 */
export function callerCwd(args2) {
  return args2?.agent?.session?.header?.cwd;
}

/** 与技能复验使用同一个根会话。远端工作目录同时展示宿主，避免同路径串到另一台机器。 */
export function workDirectory(env, exec) {
  const session = exec?.agent?.session;
  const wd = env.get?.('workingDirectory');
  const remote = wd?.host?.(session);
  const cwd = remote?.cwd ?? wd?.get?.(session) ?? callerCwd(exec);
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  return remote ? (remote.id && remote.cwd ? '[' + remote.id + '] ' + cwd : null) : cwd;
}

/** 只信子代理的宿主会话头。转发正文里的角色和父会话声明无效。 */
export function callerParent(args2) {
  const header = args2?.agent?.session?.header;
  return header?.origin === 'subagent' ? header.parentSession ?? null : null;
}

/** 回合结束事件只有会话对象，不能据普通会话或消息正文推断成员身份。 */
export function workSessionId(session) {
  return session?.header?.origin === 'subagent' ? session.id ?? session.header.id : null;
}
