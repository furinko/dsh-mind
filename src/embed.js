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

/**
 * 运行时可观测状态（进程内，易失）：供 status 工具报告语义通道是否真的在工作。
 * 不落库——它只描述当前进程最近一次调用向量服务的结果。
 */
const embedRuntime = {
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastErrorAt: null,
};

function recordEmbedError(error) {
  const at = Date.now();
  embedRuntime.lastAttemptAt = at;
  embedRuntime.lastErrorAt = at;
  embedRuntime.lastError = String(error?.message ?? error).slice(0, 300);
}

function recordEmbedSuccess() {
  const at = Date.now();
  embedRuntime.lastAttemptAt = at;
  embedRuntime.lastSuccessAt = at;
  embedRuntime.lastError = null;
}

/** 仅供测试隔离：清空进程内向量服务状态。 */
export function resetEmbedRuntime() {
  embedRuntime.lastAttemptAt = null;
  embedRuntime.lastSuccessAt = null;
  embedRuntime.lastError = null;
  embedRuntime.lastErrorAt = null;
}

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
        recordEmbedSuccess();
        return v && v.length ? v : null;
      } catch (error) {
        recordEmbedError(error);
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
 * @param {{limit?:number, batch?:number, signal?:AbortSignal}} [opts] 卸载时只完成在途批次。
 * @returns {Promise<{embedded:number, failed:number, remaining:number}>}
 */
export async function embedMissing(db, embedder, { limit = 500, batch = 32, signal } = {}) {
  const rows = db.prepare(`
    SELECT id, title, body FROM b_items
    WHERE embedding IS NULL OR embed_model IS NULL OR embed_model <> ?
    ORDER BY updated_at DESC LIMIT ?
  `).all(embedder.model, limit);

  let embedded = 0, failed = 0, skipped = 0;
  for (let i = 0; i < rows.length; i += batch) {
    if (signal?.aborted) break;
    const slice = rows.slice(i, i + batch);
    try {
      const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.body ?? ''}`));
      // 只在标题/正文仍是本次读取的那一版时写回：等待 provider 期间内容被改了，绝不写回过期向量。
      const stmt = db.prepare('UPDATE b_items SET embedding = ?, embed_model = ? WHERE id = ? AND title = ? AND body = ?');
      for (let j = 0; j < slice.length; j += 1) {
        if (!vecs[j]?.length) { failed += 1; continue; }
        const res = stmt.run(serialize(vecs[j]), embedder.model, slice[j].id, slice[j].title, slice[j].body);
        if (Number(res.changes) > 0) embedded += 1;
        else skipped += 1;
      }
      recordEmbedSuccess();
    } catch (error) {
      failed += slice.length;
      recordEmbedError(error);
    }
  }
  const left = db.prepare(
    'SELECT COUNT(*) AS n FROM b_items WHERE embedding IS NULL OR embed_model IS NULL OR embed_model <> ?',
  ).get(embedder.model).n;
  return { embedded, failed, remaining: Number(left), ...(skipped ? { skipped } : {}) };
}

/**
 * 只给指定 id 补/重算向量（写入、合并改正文后的增量路径）。
 * - 只处理 active/disputed 且确实缺向量或模型不同的行；已有同模型向量不重算。
 * - 单批失败不抛，返回 failed 计数并记录 lastError；条目保持“缺向量”，等待回填重试。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object|null} embedder
 * @param {string[]} ids
 * @param {{signal?:AbortSignal}} [opts] 卸载时只完成在途批次。
 * @returns {Promise<{embedded:number, failed:number, skipped:number}>}
 */
export async function embedItems(db, embedder, ids = [], { signal } = {}) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id))];
  if (!embedder || wanted.length === 0) return { embedded: 0, failed: 0, skipped: 0 };
  let embedded = 0, failed = 0, skipped = 0;
  const BATCH = 32;
  for (let i = 0; i < wanted.length; i += BATCH) {
    if (signal?.aborted) break;
    const sliceIds = wanted.slice(i, i + BATCH);
    const rows = db.prepare(`
      SELECT id, title, body FROM b_items
      WHERE id IN (${sliceIds.map(() => '?').join(',')})
        AND state IN ('active','disputed')
        AND (embedding IS NULL OR embed_model IS NULL OR embed_model <> ?)
    `).all(...sliceIds, embedder.model);
    if (rows.length === 0) { skipped += sliceIds.length; continue; }
    try {
      const vecs = await embedder.embed(rows.map((r) => `${r.title}\n${r.body ?? ''}`));
      const stmt = db.prepare('UPDATE b_items SET embedding = ?, embed_model = ? WHERE id = ? AND title = ? AND body = ?');
      for (let j = 0; j < rows.length; j += 1) {
        if (!vecs[j]?.length) { failed += 1; continue; }
        const res = stmt.run(serialize(vecs[j]), embedder.model, rows[j].id, rows[j].title, rows[j].body);
        if (Number(res.changes) > 0) embedded += 1;
        else skipped += 1;
      }
      recordEmbedSuccess();
    } catch (error) {
      failed += rows.length;
      recordEmbedError(error);
    }
  }
  return { embedded, failed, skipped };
}

/**
 * 语义通道的运行状态（给 status 工具与排障看）：是否启用、模型、活跃条目数、
 * 还有多少条缺当前模型的向量、最近一次成功/失败。
 */
export function embeddingStatus(db, embedder = current) {
  const status = {
    enabled: Boolean(embedder),
    model: embedder?.model ?? null,
    active: 0,
    pending: 0,
    lastAttemptAt: embedRuntime.lastAttemptAt,
    lastSuccessAt: embedRuntime.lastSuccessAt,
    lastError: embedRuntime.lastError,
    lastErrorAt: embedRuntime.lastErrorAt,
  };
  if (!embedder) return status;
  try {
    const active = Number(db.prepare("SELECT COUNT(*) AS n FROM b_items WHERE state IN ('active','disputed')").get().n);
    const pending = Number(db.prepare(
      "SELECT COUNT(*) AS n FROM b_items WHERE state IN ('active','disputed') AND (embedding IS NULL OR embed_model IS NULL OR embed_model <> ?)",
    ).get(embedder.model).n);
    return { ...status, active, pending };
  } catch {
    return status;
  }
}

/**
 * 增量补向量调度器（每个插件实例一个）：
 * - schedule(ids)：remember/correct/promote 成功后立刻排队补；同一 id 合并，串行调用 provider。
 * - start()：周期回填，重试失败/遗漏的条目；定时器 unref，不阻止进程退出。
 * - stop() 只暂停周期回填；shutdown() 永久停止入队，等当前批次写回后才可关库。
 * - 失败只记日志与运行时状态，绝不影响写入或召回主路径。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object|null} embedder
 * @param {{logger?:object|null, retryMs?:number}} [opts]
 */
export function createEmbeddingScheduler(db, embedder, { logger = null, retryMs = 5 * 60 * 1000 } = {}) {
  const pending = new Set();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let chain = Promise.resolve();
  let timer = null;
  const warn = (message) => {
    try { logger?.warn?.(message); } catch { /* 日志失败不影响主流程 */ }
  };
  function warnFailed(label, result) {
    if (result && result.failed > 0) {
      warn(`[mind] 向量${label}失败 ${result.failed} 条（${embedRuntime.lastError ?? '未知错误'}），条目保持缺向量等待回填`);
    }
  }
  function enqueue(label, task) {
    const run = chain.then(async () => {
      if (signal.aborted) return null; // 已排队但尚未开始的任务留给下次启动回填。
      try {
        const result = await task();
        warnFailed(label, result);
        return result;
      } catch (error) {
        recordEmbedError(error);
        warn(`[mind] 向量${label}失败：${String(error?.message ?? error).slice(0, 200)}`);
        return null;
      }
    });
    chain = run.then(() => undefined);
    return run;
  }
  function backfill() {
    if (signal.aborted) return Promise.resolve(null);
    if (!embedder) return Promise.resolve({ embedded: 0, failed: 0, remaining: 0 });
    return enqueue('回填', () => embedMissing(db, embedder, { limit: 500, signal }));
  }
  function schedule(ids = []) {
    if (!embedder || signal.aborted) return Promise.resolve(null);
    const before = pending.size;
    for (const id of ids) if (typeof id === 'string' && id) pending.add(id);
    if (pending.size === before) return chain;
    return enqueue('补算', async () => {
      const batch = [...pending];
      pending.clear();
      return embedItems(db, embedder, batch, { signal });
    });
  }
  function start() {
    if (!embedder || timer || signal.aborted) return;
    timer = setInterval(() => { void backfill(); }, retryMs);
    timer.unref?.();
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }
  async function drain() {
    let tail;
    do {
      tail = chain;
      await tail;
    } while (tail !== chain || pending.size > 0);
  }
  function shutdown() {
    lifetime.abort();
    stop();
    pending.clear(); // 已取消的补算不会再取走 pending；不能让 drain 空转。
    return drain();
  }
  return { schedule, backfill, start, stop, drain, shutdown };
}
