# 自进化算法

> 三个回路是流程，不是算法。这篇给出可实现的算法。
> ⚠️ 业界没有公开的 agent 记忆自进化算法可抄（Mem0 / Graphiti 都是手工调参），
> 下面是**为标准场景改造过的组合**，标注了哪些是教科书算法、哪些是我为这里改的。

---

## 一、为什么不能直接用教科书算法

| 算法 | 为什么不行 |
|---|---|
| **梯度下降** | 没有可微目标函数。信号是离散事件（用户纠没纠正），不是连续损失 |
| **朴素 Bandit（独立多臂）** | 参数之间**不独立**：topK 调大，kind_weight 的效应就变了。独立优化会互相打架 |
| **A/B 固定时长** | 信号稀疏且延迟。跑满 7 天可能只积累了 3 个有效信号，统计上什么都没说明 |
| **在线学习（如 FTRL）** | 需要每个样本的即时反馈。这里一个"召回是否有用"要等到用户下一句话才知道 |

真实约束是四条：**参数少、信号稀疏、反馈延迟、不能停机**。

---

## 二、核心算法：坐标下降 + 汤普森采样 + 序贯检验

```
┌─ 坐标下降 ─────────────────────────────┐
│  参数分组，一次只优化一组（其余固定）      │
│              ↓                          │
│  ┌─ 组内每个参数 ─────────────────┐      │
│  │  汤普森采样选一个候选值          │      │
│  └───────────────────────────────┘      │
│              ↓                          │
│  部署 → 收集信号 → SPRT 序贯检验          │
│              ↓                          │
│  判决：采纳 / 回滚 / 继续观察              │
└────────────────────────────────────────┘
```

三件套各解决一个问题：

| 组件 | 使用的是 | 解决的问题 |
|---|---|---|
| **坐标下降** | 🔍 教科书 | 参数不独立 —— 一次只动一组 |
| **汤普森采样** | 🔍 教科书 | 探索-利用平衡 —— 自动决定"试新的"还是"用已知最好的" |
| **SPRT 序贯检验** | 🔍 教科书（Wald, 1945） | 信号稀疏、结束时间未知 —— 攒够就判，不用等满 N 天 |

---

## 三、完整算法

### 3.1 参数分组（依赖顺序）

```js
const GROUPS = [
  { id: 'retrieval', params: ['recall.topK', 'recall.rrf_k', 'recall.vector_weight'] },
  { id: 'ranking',   params: ['recall.kind_weight', 'recall.scope_weight', 'recall.trust_weight'] },
  { id: 'threshold', params: ['maturity.conclude_evidence', 'forget.dormant_score'] },
];
```

**为什么这个顺序**：检索决定"候选池里有什么"，排序只在候选池里排。
池子不对，排序再准也没用——所以 retrieval 先。

坐标下降按组轮转，一组收敛后再进下一组，一轮结束回到第一组（因为 ranking 变了，retrieval 的最优值也可能变）。

### 3.2 汤普森采样（连续参数离散化）

```js
// 每个参数把 bounds 切成 arms，每个 arm 维护 Beta 后验
function thompsonSample(param, state) {
  let best = null, bestDraw = -1;
  for (const arm of state.arms[param.id]) {
    // 悲观初始化：α=1, β=1 起步，前 3 次观测前不激进
    const draw = sampleBeta(arm.alpha, arm.beta);
    if (draw > bestDraw) { bestDraw = draw; best = arm; }
  }
  return best.value;
}
```

每个 arm 的后验更新：**观测到一个成功信号 α+1，失败信号 β+1**。

```js
function observe(param, value, success) {
  const arm = findArm(param, value);
  if (success) arm.alpha += 1; else arm.beta += 1;
}
```

**为什么不用 ε-greedy**：它把"探索"和"利用"硬性切开，且 ε 是个要手调的常数。
汤普森采样按后验不确定性自动调节——**没试过的 arm 方差大，自然被选中的机会高，不需要额外参数**。

### 3.3 信号怎么变成 success / failure

这是整个算法的关键。**没有干净的二值信号，前面全是空转。**

| 原始信号 | 延迟 | 转成 |
|---|---|---|
| 召回后用户**追问**了相关细节 | 几秒 | success |
| 召回内容**进入后续回答**（文本相似度 > 0.6） | 一两轮 | success |
| 召回后用户**没理会**（换话题） | 下一轮 | **不记**（中性，不是失败） |
| 召回后用户**纠正** | 即时 | failure |
| 召回后用户**又手动搜了同一主题** | 可能几分钟 | failure（漏检） |

**注意「没理会」不算失败**——这是最容易做错的地方。大多数召回用户都不会评论，
把它当失败会让所有参数一起往"召回更多"的方向跑，最后全是噪音。

**只有明确的纠正 / 重复搜 才算失败。**

### 3.4 SPRT 序贯检验

每来一个信号，累积对数似然比：

```js
// H0: 新参数不比旧的强（p ≤ p0）
// H1: 新参数更强（p ≥ p1）
const A = Math.log((1 - beta) / alpha);   // 接受边界
const B = Math.log((1 - alpha) / beta);   // 拒绝边界
// alpha = 0.05（误判为新好），beta = 0.10（漏判真好）

function sprtUpdate(llr, signal, p0, p1) {
  llr += signal
    ? Math.log(p1 / p0)
    : Math.log((1 - p1) / (1 - p0));
  if (llr >= A) return 'accept';    // 显著更好
  if (llr <= -B) return 'reject';   // 显著更差 → 回滚
  return 'continue';                // 数据不足，继续攒
}
```

**为什么不用「跑满 7 天」**：

| 情况 | 固定时长 | SPRT |
|---|---|---|
| 差异很明显 | 等满 7 天 | 第 2 天就判决 |
| 差异很小 | 7 天后仍无结论，但被迫选一个 | 一直 continue，不动 |
| 信号本来就少 | 7 天只有 3 个信号，白等 | 同样 continue，但**知道自己在等什么** |

SPRT 的核心好处：**平均样本量最小，且错误率可控**（α、β 是你指定的）。

### 3.5 一个完整周期

```js
function evolveTick(state) {
  // ① 有正在观察的实验 → 只看它
  if (state.trial) {
    // 信号在别处累积（onSignal），这里只检查判决
    return checkVerdict(state);
  }

  // ② 没有 → 开一个新实验
  const group = nextGroup(state);              // 坐标下降轮转
  const candidate = {};
  for (const p of group.params) candidate[p] = thompsonSample(p, state);

  // 棘轮约束：单次变动幅度 ≤ 20%
  if (!within20Pct(candidate, state.best[group.id])) {
    candidate = clampTo20Pct(candidate, state.best[group.id]);
  }

  state.trial = {
    group: group.id,
    candidate,
    baseline: { ...state.best[group.id] },
    llr: 0,
    startedAt: Date.now(),
    signals: 0,
  };
  deploy(candidate);
}

function checkVerdict(state) {
  const v = sprtUpdate(state.trial.llr, state.trial.lastSignal, P0, P1);
  if (v === 'accept') {
    state.best[state.trial.group] = state.trial.candidate;   // 固化为新基线
    state.trial = null;
  } else if (v === 'reject') {
    deploy(state.trial.baseline);                            // 回滚
    state.consecutiveFailures++;
    state.trial = null;
    if (state.consecutiveFailures >= 3) notifyHuman();       // 这时才打扰人
  }
  // continue：什么都不做
}
```

---

## 四、三个必须加的安全机制

### ① 棘轮（单次变动 ≤20%）

防止一个测量噪声把参数打飞。

```js
function clampTo20Pct(candidate, best) {
  for (const k in candidate) {
    const lo = best[k] * 0.8, hi = best[k] * 1.2;
    candidate[k] = Math.min(hi, Math.max(lo, candidate[k]));
  }
  return candidate;
}
```

### ② 悲观冷启动

新 arm 的 `α=1, β=1`（均匀先验）。**但前 3 次观测前不允许被采信为基线**——
避免一个幸运的早期信号就固化了坏参数。

### ③ 信号最小量闸门

```js
if (state.trial.signals < 5) return 'continue';   // 少于 5 个信号，SPRT 不给结论
```

**理由**：SPRT 在样本极少时 LLR 波动剧烈，容易假阳性。

---

## 五、用在记忆模块上，具体调什么

### 先分清：哪些能调，哪些不能

| 类型 | 标记 | 例子 | 能不能自调 |
|---|---|---|---|
| **拍的** | `[拍板]` | `CONCLUDE_MIN = 2`、胜率下限 2/3、`kind_weight` 初值、席位上下文 600 token | ✅ **进这张表** |
| **有据的** | `[有据]` | 四态优先级（「知道坏了」强于「不知道新旧」）、`tool_verify_at` 只标 stale 不降 maturity | ❌ **永不进这张表** |

**只有 `[拍板]` 值才该被自动调。`[有据]` 是设计决策，动了会破设计，不是"优化"。**

代码里也照这个格式标：

```js
/** [拍板] 2 —— 无实测依据，可按真实数据调 */
const CONCLUDE_MIN = 2;

/** [有据] ⚠️ 在 ? 之前 —— 「知道坏了」可行动，「不知道新旧」只能等 */
if (reason === 'blocked') state = 'blocked';
```

**混在一起将来没人知道哪个能动。**

### 参数表（只列 `[拍板]` 项）

| 参数 | 组 | 初始 | 边界 | 影响 |
|---|---|---|---|---|
| `recall.topK` | retrieval | 8 | 4–20 | 召回多少条 |
| `recall.rrf_k` | retrieval | 60 | 20–120 | 三路融合的平滑度 |
| `recall.kind_weight` | ranking | 见下 | 0.5–2.0 | 各类 kind 的竞争权重 |
| `recall.trust_weight` | ranking | A:1 B:.85 C:.6 | 0.4–1.0 | 权威档的影响强度 |
| `maturity.conclude_min` | threshold | 2 | 2–4 | 净值到几算「结论」 |
| `maturity.win_rate_floor` | threshold | 2 | 1–4 | `losses × N ≤ wins`，挡"以多打少" |

```yaml
kind_weight:
  initial: { fact: 1.0, preference: 1.2, decision: 1.1, lesson: 1.3, method: 1.1, tool: 0.8 }
```

**这几个初始值都是拍的**：

- **工具 0.8**：因为工具名短、字面匹配天然占优，先压一压。**它正是自进化要验证的第一个假设**
- **`conclude_min = 2`**：「两条证据算结论」没有任何实测支撑
- **`win_rate_floor = 2`**：等价胜率 ≥ 2/3，挡"10 成 8 败也算结论"这种以多打少。**阈值本身也是拍的**

这三个都应该由真实数据收敛，不该由文档决定。

---

## 六、这个算法会怎么失效

写算法要写它怎么坏。

| 失效方式 | 症状 | 缓解 |
|---|---|---|
| **信号太稀疏** | 一个月只攒到 3 个信号，永远 continue | 加代理信号（召回是否进入下一轮）；信号仍不足就**冻结该参数**，不假装在优化 |
| **参数互相抵消** | A 调好 B 变差，来回震荡 | 坐标下降已缓解；若仍震荡，说明该用联合优化——**先记录下来，不现在做** |
| **过拟合近期** | 最近 20 次对话的偏好压倒长期 | 信号按时间衰减加权（半衰期 30 天），但**只用于参数学习，不用于单条记忆** |
| **静默退化** | 参数慢慢漂到一个局部最优，谁都没发现 | 每季度一次**全量回放**：用历史数据重跑当前参数 vs 初始参数 |

最后一条最重要：**自进化系统最危险的不是变差，是悄悄地变差并被当成"正常"。**

---

## 七、一句话

> 自进化的核心不是「能自己调参数」，是**「调错了能自己退回来，而且退得比人类发现得快」**。
> 没有回滚能力的自进化，只是自动化地在腐坏。
