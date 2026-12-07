/** 宿主工具/命令调用方身份的唯一读取点。身份只来自宿主第二参，不接受工具参数自报。 */

/** @param {any} args2 @returns {string|null} */
export function callerSessionId(args2) {
  try {
    const value = args2?.agent?.session?.id;
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}

/** 根会话是 Lead；宿主给子代理 header 写 origin:'subagent'。 @param {any} args2 */
export function callerIsRoot(args2) {
  if (!callerSessionId(args2)) return false;
  try {
    return args2?.agent?.session?.header?.origin !== 'subagent';
  } catch {
    return false;
  }
}
