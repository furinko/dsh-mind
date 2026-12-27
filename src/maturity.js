/**
 * 成熟度 —— 纯函数，不落库，可升可降。
 *
 * 为什么必须是算的：存成字段，降级就要靠人记得去改，而人一定会忘。
 * 算的话，证据一旦失效，成熟度自动掉下来。
 *
 * @module mind/maturity
 */

/** 成熟度三档。tool 恒为 observed，不参与升格。 */
export const STAGES = ['observed', 'concluded', 'actionable'];

/**
 * [拍板] 2 —— 无实测依据，可按真实数据调。
 * 将来进自进化参数前，先用真实证据分布量一次「2 是否过早/过晚」。
 */
const CONCLUDE_MIN = 2;

/**
 * [拍板] 2 —— 胜率下限的倒数：`losses * WIN_RATE_FLOOR <= wins` ⟺ 胜率 ≥ 2/3。
 * 挡的是"以多打少"（10 成 8 败净值 2 但只有 55%）。阈值本身无依据，是产品口味。
 */
const WIN_RATE_FLOOR = 2;

/**
 * @typedef {object} MaturityInput
 * @property {string} outcome       'success'|'failure'|'corrected'|null
 * @property {string} derived_from  JSON: [itemId]
 * @property {string} [steps]       JSON: [string]，能力型条目才有
 */

/**
 * 算成熟度。
 *
 * 四条规则（**有序**，先判的不许被后面的覆盖）：
 * 1. 自己被负证据否掉（failure / corrected）→ observed / refuted
 * 2. 没有证据边 → observed / insufficient
 * 3. 证据全失效（无 active）→ observed / stale_evidence
 * 4. net = supports − refutes；net ≥ CONCLUDE_MIN **且** refutes ≤ supports/2 → 升级
 *
 * **极性在边上，不在条目上**：同一条观察可以支持一个结论、同时削弱另一个
 * （「A 段在十万行时耗时 3 秒」支持"该重构"、削弱"够用"）。
 * 条目只有一个 outcome，装不下两个方向，所以 `derived_from` 里的每条边可以自带
 * `polarity`；没带时才从条目 outcome 继承（见 resolvePolarity）。
 * 例外：被引用观察本身转为 failure/corrected 时是负证据，显式 supports 不能继续撑住结论。
 *
 * 中性边（neutral）**不计入分子也不计入分母**：`outcome=null` 意味着"没表态"，
 * 不该被当成支持票。代价是：没有极性声明的证据永远推不出结论——这是要接受的。
 *
 * 第 4 条为什么要两条判据：净值把**数量**与**比例**混成一个数。
 *   2 成 0 败 → 净值 2（对）；10 成 8 败 → 净值也是 2，但成功率 55%（错）。
 * 所以除了净额门槛，还要一条比例下限：`losses * WIN_RATE_FLOOR <= wins`，即**胜率 ≥ 2/3**。
 *
 * ⚠ `CONCLUDE_MIN`、`WIN_RATE_FLOOR`、以及"中性不计入分母"三处都是**拍的**，
 *   改动它们等于改产品口径，不要当成实现细节顺手调。
 *
 * @param {MaturityInput} item
 * @param {(id:string)=>{state:string, outcome?:string}|undefined} lookup  按 id 取条目
 * @returns {{stage:'observed'|'concluded'|'actionable', because:'ok'|'insufficient'|'refuted'|'stale_evidence'}}
 */
export function maturity(item, lookup) {
  // ① 自己被负证据否掉：被推翻 > 从未证明
  if (item.outcome === 'failure' || item.outcome === 'corrected') {
    return { stage: 'observed', because: 'refuted' };
  }

  const edges = parseEdges(item.derived_from);
  if (edges.length === 0) return { stage: 'observed', because: 'insufficient' };

  const { wins, losses, active } = tallyEdges(edges, lookup);
  if (active === 0) return { stage: 'observed', because: 'stale_evidence' };
  if (wins - losses < CONCLUDE_MIN) {
    return { stage: 'observed', because: losses > 0 ? 'refuted' : 'insufficient' };
  }
  // 净额够了，还要看胜率：反对边不得超过支持边的一半（⟺ 胜率 ≥ 2/3）
  // because 用 insufficient 而不是 refuted：这些证据没有推翻结论，只是比例不足以定论。
  if (losses * WIN_RATE_FLOOR > wins) return { stage: 'observed', because: 'insufficient' };

  return {
    stage: readSteps(item.steps).length ? 'actionable' : 'concluded',
    because: 'ok',
  };
}

/** 边上的极性枚举。 */
export const POLARITIES = ['supports', 'refutes', 'neutral'];

/**
 * 解析证据边，**同时接受新旧两种格式**：
 *   `["a","b"]`  → `[{id:'a'},{id:'b'}]`            （旧格式，极性待继承）
 *   `[{"id":"a","polarity":"refutes"}]`             （新格式，极性在边上）
 * @param {string} [json]
 * @returns {{id:string, polarity?:string}[]}
 */
function parseEdges(json) {
  let raw;
  try {
    raw = JSON.parse(json ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const e of raw) {
    if (typeof e === 'string' && e) out.push({ id: e });
    else if (e && typeof e.id === 'string' && e.id) out.push({ id: e.id, polarity: e.polarity });
  }
  return out;
}

/**
 * 解析一条边的极性：通常边上有就用边上的，没有才从条目 outcome 继承；
 * 但被引用观察已转为 failure/corrected 时，除显式 neutral 外一律算 refutes。
 *
 * 名字里带 resolve 是因为它将来可能不只从 outcome 推（还可能有人工标注、任务回执、
 * 提炼管线的推断），所以它是"求出一个极性"，不是"读一个字段"。
 *
 * 「边上的压过条目属性」是这套模型的核心：同一条目可以在甲的结论里支持、在乙里削弱。
 * 观察后来转为 failure/corrected 时，负证据压过显式 supports（显式 neutral 仍不表态）。
 * `outcome=null` → neutral：没表态不等于支持，不计入分子分母。
 *
 * @param {{polarity?:string}} edge
 * @param {{outcome?:string}} hit
 * @returns {'supports'|'refutes'|'neutral'}
 */
function resolvePolarity(edge, hit) {
  // 被引用观察后来转为 failure/corrected：它已是负证据，显式 supports 不能继续撑住结论。
  // 显式 neutral 仍表示不表态；保留原有反对边。
  if (hit.outcome === 'failure' || hit.outcome === 'corrected') {
    return edge.polarity === 'neutral' ? 'neutral' : 'refutes';
  }
  if (edge.polarity && POLARITIES.includes(edge.polarity)) return edge.polarity;
  if (hit.outcome === 'success') return 'supports';
  return 'neutral';
}

/**
 * 按边的极性统计。
 *
 * **两件事都要判，而且顺序不能反**：先 liveness（`state === 'active'`）再极性。
 * 一条 `polarity:'supports'` 但指向 superseded 条目的边，是"已作废的支持"——不是支持。
 * 把它写成 `edges.filter(e => resolvePolarity(e) === 'supports').length` 就会把这层
 * 判据弄丢，而现有测试仍会是绿的（老测试走的是旧格式），所以这里先 continue 掉死证据。
 *
 * 同一条目（有效来源 ID）只计一票；历史数据里同源重复边、甚至正反并存，
 * 都按最保守的一票处理（有反对即计反对），既不重复计票也不丢掉反对证据。
 *
 * @param {{id:string, polarity?:string}[]} edges
 * @param {(id:string)=>{state:string, outcome?:string}|undefined} lookup
 * @returns {{wins:number, losses:number, neutrals:number, active:number}}
 */
function tallyEdges(edges, lookup) {
  let wins = 0;
  let losses = 0;
  let neutrals = 0;
  const bySource = new Map();
  for (const edge of edges) {
    const hit = lookup(edge.id);
    if (!hit || hit.state !== 'active') continue;   // ← liveness 必须先判
    const p = resolvePolarity(edge, hit);
    let seen = bySource.get(edge.id);
    if (!seen) {
      seen = new Set();
      bySource.set(edge.id, seen);
    }
    seen.add(p);
  }
  for (const seen of bySource.values()) {
    if (seen.has('refutes')) losses++;
    else if (seen.has('supports')) wins++;
    else neutrals++;
  }
  return { wins, losses, neutrals, active: bySource.size };
}

/** 旧数据可能缺少步骤或含损坏的 JSON。成熟度和返回正文用同一份定义。 */
export function readSteps(json) {
  if (!json) return [];
  try {
    const steps = JSON.parse(json);
    return Array.isArray(steps) && steps.every((s) => typeof s === 'string') ? steps.filter((s) => s.trim()) : [];
  } catch {
    return [];
  }
}

/**
 * [拍板] 三档对召回排序的权重（0.9 / 1.0 / 1.05）——无实测依据。
 * 语义：越低越靠后，但不排除。等真实数据跑起来再校准，或进自进化参数。
 */
export const MATURITY_WEIGHT = {
  observed: 0.9,
  concluded: 1.0,
  actionable: 1.05,
};
