/**
 * 工具返回契约的唯一实现：宿主 `output.render` 必须返回模型可读的 `ContentBlock[]`。
 *
 * `textBlocks` 永远产出一个 `{ type:'text', text:<string> }` 块：
 * 字符串原样保留，其余值尽量 JSON 格式化；`undefined` / 非有限数 / 函数 / 循环引用等
 * JSON 无法直接表示的值退回字符串，避免 `text` 变成 undefined 而被宿主判成非法块。
 */

/**
 * @param {unknown} v
 * @returns {{type:'text', text:string}[]}
 */
export function textBlocks(v) {
  if (typeof v === 'string') return [{ type: 'text', text: v }];
  try {
    const json = JSON.stringify(v, null, 2);
    if (typeof json === 'string') return [{ type: 'text', text: json }];
  } catch { /* 循环引用 / BigInt 等：下面退回字符串 */ }
  let fallback;
  try { fallback = String(v); } catch { fallback = '[无法序列化的值]'; }
  return [{ type: 'text', text: fallback }];
}

/**
 * 工具 `output` 的唯一工厂。
 * @param {object} [schema]
 * @returns {object}
 */
export function toolOutput(schema = { type: 'object' }) {
  return { schema, render: (_a, v) => textBlocks(v) };
}
