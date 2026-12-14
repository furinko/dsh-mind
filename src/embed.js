/**
 * 语义通道：可选。**没有 provider 时整个模块是空转，召回退回词面**。
 *
 * 设计口径（2026-12-13 定）：
 * - 向量只补「词面完全对不上」的那一段（实测 paraphrase 8 条里丢 2 条），
 *   不替代 BM25——两者在召回里做 RRF 融合，谁也不压谁。
 * - provider 由环境变量给：`MIND_EMBED_ENDPOINT` / `MIND_EMBED_MODEL` / `MIND_EMBED_KEY`。
 *   端点按 OpenAI 兼容写法（`/v1` 之后自动拼 `/embeddings`）。
 * - 向量存在 `b_items.embedding`（Float32 BLOB）。写入时不嵌入（写入是同步的），
 *   由 `embedMissing()` 补：启动后补一批、或定时补。
 * - 维度不同即视为不可用（同一个库不许混模型），`embed_model` 存模型名用于自检。
 *
 * 为什么不做 ANN：单用户 5,000 条约 10 MB，暴力余弦 ~5ms；上索引是负债不是优化。
 *
 * @module mind/embed
 */

/** 余弦相似度；长度不等返回 -1（当作不相关，不抛）。 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return -1;
  return dot / Math.sqrt(na * nb);
}

/**
 * Float32Array → BLOB。用 Buffer.from(arrayBuffer) 会共享内存，拷贝一份更安全。
 * @param {ArrayLike<number>} vec
 * @returns {Buffer}
 */
export function serialize(vec) {
  const f = Float32Array.from(vec);
  return Buffer.from(f.buffer.slice(0));
}

/**
 * BLOB → Float32Array；空或长度不是 4 的倍数返回 null（坏数据当没有，不抛）。
 * @param {Buffer|Uint8Array|null} buf
 * @returns {Float32Array|null}
 */
export function deserialize(buf) {
  if (!buf) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length === 0 || b.length % 4 !== 0) return null;
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
}

/**
 * 建一个 embedder。参数不全就返回 null——**调用方据此判断"有没有语义通道"**，
 * 不要返回一个"能创建但一调就抛"的对象。
 *
 * @param {{endpoint?:string, model?:string, apiKey?:string, fetchImpl?:Function, timeoutMs?:number}} spec
 * @returns {{model:string, dim:number, embed:(texts:string[])=>Promise<Float32Array[]>, embedOne:(text:string)=>Promise<Float32Array|null>}|null}
 */
export function createEmbedder({ endpoint, model, apiKey = '', fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  const base = String(endpoint ?? '').trim().replace(/\/+$/, '');
  const name = String(model ?? '').trim();
  if (!base || !name || typeof fetchImpl !== 'function') return null;

  async function embed(texts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model: name, input: texts }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`embedding HTTP ${res.status}`);
      const body = await res.json();
      const data = Array.isArray(body?.data) ? body.data : [];
      if (data.length !== texts.length) throw new Error(`embedding 返回 ${data.length} 条，期望 ${texts.length}`);
      return data.map((d) => Float32Array.from(d.embedding ?? []));
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    model: name,
    dim: 0,
    embed,
    /** 单条；失败返回 null（召回降级回词面，不因 provider 抖动而报错）。 */
    async embedOne(text) {
      try {
        const [v] = await embed([text]);
        return v && v.length ? v : null;
      } catch {
        return null;
      }
    },
  };
}

/** 当前配置的 embedder（装配期设置；没配就是 null）。 */
let current = null;

/** @param {object|null} embedder */
export function configureEmbedder(embedder) { current = embedder; }

/** @returns {object|null} */
export function getEmbedder() { return current; }

/**
 * 补齐缺失向量。**幂等**：已有向量的行不动；模型变了则整批重算（维度可能变）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} embedder
 * @param {{limit?:number, batch?:number}} [opts]
 * @returns {Promise<{embedded:number, failed:number, remaining:number}>}
 */
export async function embedMissing(db, embedder, { limit = 500, batch = 32 } = {}) {
  const rows = db.prepare(`
    SELECT id, title, body FROM b_items
    WHERE embedding IS NULL OR embed_model IS NULL OR embed_model <> ?
    ORDER BY updated_at DESC LIMIT ?
  `).all(embedder.model, limit);

  let embedded = 0, failed = 0;
  for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    try {
      const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.body ?? ''}`));
      const stmt = db.prepare('UPDATE b_items SET embedding = ?, embed_model = ? WHERE id = ?');
      for (let j = 0; j < slice.length; j += 1) {
        if (!vecs[j]?.length) { failed += 1; continue; }
        stmt.run(serialize(vecs[j]), embedder.model, slice[j].id);
        embedded += 1;
      }
    } catch {
      failed += slice.length;
    }
  }
  const left = db.prepare(
    'SELECT COUNT(*) AS n FROM b_items WHERE embedding IS NULL OR embed_model IS NULL OR embed_model <> ?',
  ).get(embedder.model).n;
  return { embedded, failed, remaining: Number(left) };
}
