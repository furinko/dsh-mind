/**
 * 宿主 `subagent` 工具的唯一适配入口。
 *
 * 当前宿主 `tools.execute(input)` 只接受 `ToolBatchInput`：
 * `{ calls:[{ id, name, arguments:<JSON 字符串> }], agent?, signal? }`。
 * 这里负责生成 callId、组装 batch 载荷、按 callId 认领回执并归一化 `{ok, value?, error?}`；
 * 业务层只传 `{ description, prompt }`，不接触宿主工具对象或回执内部形状。
 */
import { randomUUID } from 'node:crypto';

const NO_TOOLS = '宿主未提供 tools.execute（无法走官方 subagent 工具）';
const UNRELIABLE = '回执形状不可靠（results 长度不为 1 或 callId 对不上）';

/**
 * @param {any} tools 宿主 tools 服务（只需 `execute`）
 * @param {{description?:string, prompt?:string}} payload 业务载荷
 * @param {{agent?:any, signal?:any, callId?:string}} [options]
 * @returns {Promise<{ok:true, value:any} | {ok:false, error:string}>}
 */
export async function invokeSubagent(tools, payload = {}, options = {}) {
  if (!tools || typeof tools.execute !== 'function') {
    return { ok: false, error: NO_TOOLS };
  }

  const callId = options?.callId ?? `mind-delegate-${randomUUID()}`;
  let argsJson;
  try {
    argsJson = JSON.stringify({
      description: payload?.description,
      prompt: payload?.prompt,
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
      id: callId,
      name: 'subagent',
      arguments: argsJson,
    }],
    agent: options?.agent,
    signal: options?.signal,
  };

  let raw;
  try {
    raw = await tools.execute(input);
  } catch (e) {
    return { ok: false, error: `派发失败：${e?.message ?? e}` };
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

  return { ok: true, value: result.value };
}
