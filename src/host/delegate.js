/**
 * 宿主 `subagent` 工具的唯一适配入口。
 *
 * 当前宿主 `tools.execute(input)` 只接受 `ToolBatchInput`：
 * `{ calls:[{ type:'tool-call', id, name, arguments:<JSON 字符串> }], agent, signal, toolStep? }`。
 * 这里负责生成 callId、组装 batch 载荷、按 callId 认领回执并归一化 `{ok, value?, error?}`；
 * 业务层传 `{ description, prompt }` 及可选模型路由字段（`provider/model/reasoning_effort`），不接触宿主工具对象或回执内部形状。
 */
import { randomUUID } from 'node:crypto';

const NO_TOOLS = '宿主未提供 tools.execute（无法走官方 subagent 工具）';
const UNRELIABLE = '回执形状不可靠（results 长度不为 1 或 callId 对不上）';

// 命令没有模型步骤，由根注册表识别；仅有 execute 的旧批次不强求步骤和 signal。
function isRegistryBatch(tools, options) {
  return typeof tools?.setRoot === 'function' || options?.toolStep !== undefined;
}

/** 在任务预占前检查调用环境；真正投递前也要重新检查取消状态。 */
export function subagentContextProblem(tools, options) {
  if (isRegistryBatch(tools, options)
    && (!options?.agent || !(options.signal instanceof AbortSignal) || options.signal.aborted)) {
    return '宿主 subagent 需要调用方 agent 和未取消的 AbortSignal';
  }
  return null;
}

/**
 * @param {any} tools 宿主 tools 服务（只需 `execute`）
 * @param {{description?:string, prompt?:string}} payload 业务载荷
 * @param {{agent?:any, signal?:any, toolStep?:any, callId?:string}} [options]
 * @returns {Promise<{ok:true, value:any} | {ok:false, error:string}>}
 */
export async function invokeSubagent(tools, payload = {}, options = {}) {
  if (!tools || typeof tools.execute !== 'function') {
    return { ok: false, error: NO_TOOLS };
  }
  const problem = subagentContextProblem(tools, options);
  if (problem) return { ok: false, error: problem };
  const registryBatch = isRegistryBatch(tools, options);

  const callId = options?.callId ?? `mind-delegate-${randomUUID()}`;
  let argsJson;
  try {
    const modelRoute = {};
    if (payload?.provider != null) modelRoute.provider = payload.provider;
    if (payload?.model != null) modelRoute.model = payload.model;
    if (payload?.reasoning_effort != null) modelRoute.reasoning_effort = payload.reasoning_effort;
    argsJson = JSON.stringify({
      description: payload?.description,
      prompt: payload?.prompt,
      ...modelRoute,
    });
  } catch (e) {
    let detail = '未知错误';
    try { detail = String(e?.message ?? e); } catch { /* 保留占位说明 */ }
    return { ok: false, error: `派发参数无法序列化：${detail}` };
  }
  if (typeof argsJson !== 'string') {
    return { ok: false, error: '派发参数无法序列化：结果不是 JSON 字符串' };
  }
  const input = {
    calls: [{
      ...(registryBatch ? { type: 'tool-call' } : {}),
      id: callId,
      name: 'subagent',
      arguments: argsJson,
    }],
    agent: options?.agent,
    signal: options?.signal,
    ...(options?.toolStep !== undefined ? { toolStep: options.toolStep } : {}),
  };

  let raw;
  try {
    raw = await tools.execute(input);
  } catch (e) {
    // partial 仅含已提交的回执；认领本次已启动的 activation，绝不换协议再派。
    if (!registryBatch || e?.name !== 'ToolBatchExecutionError' || !e.partial?.results?.length) {
      return { ok: false, error: `派发失败：${e?.message ?? e}` };
    }
    raw = e.partial;
  }

  // 只认"恰好一条、callId 就是本次生成的 id"的 batch 回执；其余形状一律不猜。
  const reliable = Array.isArray(raw?.results)
    && raw.results.length === 1
    && raw.results[0]?.callId === callId;
  const result = reliable ? raw.results[0].result : undefined;

  if (result === undefined || result?.isError !== false) {
    let why;
    const message = result?.error?.message;
    if (message != null && String(message).trim() !== '') {
      why = String(message);
    } else if (result === undefined) {
      why = UNRELIABLE;
    } else if (typeof result === 'object' && result !== null) {
      try { why = JSON.stringify(result); } catch { why = String(result); }
    } else {
      why = String(result);
    }
    return {
      ok: false,
      error: `宿主 subagent 工具未返回可靠成功：${String(why).slice(0, 200)}`,
    };
  }

  if (registryBatch && (result.value?.kind !== 'activation'
    || typeof result.value.name !== 'string' || !result.value.name.trim())) {
    return { ok: false, error: '宿主 subagent 工具未返回可靠成功：缺少有效的 activation 回执' };
  }
  return { ok: true, value: result.value };
}
