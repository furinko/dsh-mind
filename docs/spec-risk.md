# memory-spec.md · 实现风险清单

> ⚠️ **历史设计稿，不代表现状。** 风险清单对 `memory-spec.md` 仍然成立；它是评审记录，不是实现指南。
> 现行做法以 `STATUS.md` 与 `src/` 为准；本文只保留设计意图与当时的推理。


只列实现风险（字段/数据拿不到、纯函数算不出、索引支撑、依赖环）。不评价设计，不提改进。
判断依据只有 `docs/memory-spec.md` 正文，不参照 `src/` 现状。

---

## 风险 1 · 「负证据导致降级」没有任何一处可以存
位置：memory-spec.md §三 maturity() + §三 事件表（「方法用失败一次 → 记一条负证据 → 降」）+ §二 `derived_from`
问题：`derived_from` 的定义是「这条结论由哪些观察归纳而来」——语义只增不减；表中无 polarity / weight / outcome 列，也无独立的负证据表。`maturity` 只统计 `state === 'active'` 的条数（`valid`），没有任何可减项。事件表要求「失败一次 → 降」，但失败记录既不能进 `derived_from`（会把 `valid` 反而加一），也没有别的地方可落。
严重度：阻断

## 风险 2 · isPermanent() 要读的三类标记，表里一个都没有
位置：memory-spec.md §四 retention() ① / §二 b_entries
问题：① 判据写「用户明确要求 / 红线 / 共识」。`state` 枚举只有 `active|dormant|superseded`，无 `permanent` / `is_redline` 列；无 consensus 表；`source_type` 枚举里 `user-stated` 表示「用户说的」而不是「用户要求永久保留」，二者不可区分。函数拿不到任何可读字段。
严重度：阻断

## 风险 3 · isRecoverable() 要「evidence 提到文件路径」，但 evidence 上限 50 字装不下路径
位置：memory-spec.md §四 retention() ② / §八 第 3 条 / §二 `evidence TEXT NOT NULL -- ≤50 字` / §六 ③
问题：判据依赖 evidence 逐字摘录里出现路径，而 `<repo>\docs\memory-spec.md` 本身就是 52 字，已超 50 上限；表里没有 `source_ref` / `locator` 一类可存定位的列。实现只能对 ≤50 字文本做正则猜测，判不出的情况在 §八 里被定义为「一律 keep」——等于这条判据在多数真实路径上恒为 false。
严重度：阻断

## 风险 4 · recall 把融合后的 h 传给 maturity()，而 h 里没有 maturity 要读的字段
位置：memory-spec.md §五 recall() ④ `maturity(h, db)` / §三 maturity()
问题：`h` 来自 `ftsSearch` / `expandOneHop` 的候选，列集未定义；`maturity` 读的是 `entry.kind`、`entry.derived_from`、`entry.steps`。若召回侧的 SELECT 不带这三列，`JSON.parse(undefined ?? '[]')` 得到空数组、`valid` 恒为 0，全部条目被判成 `observed`——不抛错、不告警，`MATURITY_WEIGHT` 一律取 observed 档。这是一个静默错误，测试不专门断言就发现不了。
严重度：阻断

## 风险 5 · 自进化要调的 kind_weight / trust_weight 是映射，b_evolve 只能存标量
位置：memory-spec.md §七 参数表（`kind_weight` / `trust_weight`）/ §2.4 `b_evolve(key, alpha, beta, updated_at)`
问题：`kind_weight` 是 `{fact, preference, decision, lesson, method, tool}` 六键映射，`trust_weight` 是 A/B/C 三键映射；`b_evolve` 的行形状是「一个 key + alpha/beta」，示例 key 为 `arm:recall.topK:8`（一臂一标量）。表结构无法表达一个 key 下的嵌套映射，也没有定义 `kind_weight.fact` 这类 key 的拼接规则。另外 `recall()` 里出现的 `params` 对象没有任何来源定义（谁加载、从 `b_evolve` 还是别处、缺省值在哪）。
严重度：阻断

## 风险 6 · 成熟度的阈值同时被写成硬编码 2 和可调参数
位置：memory-spec.md §三 maturity() 两处 `valid >= 2` / §七 `threshold.conclude_evidence` 边界 2–4 / §五 `MATURITY_WEIGHT`
问题：函数体写死 2，参数表把同一个门槛列为可自进化（2–4）。实现时无法判断该读常量还是读 `params`；若按伪代码写死，`conclude_evidence` 的采样臂写进 `b_evolve` 也不会影响任何行为。同类问题：`MATURITY_WEIGHT` 在 §五 被使用，但全文没有给键集合（observed/concluded/actionable）与数值，§七 也没把它列为可调参数。
严重度：很别扭

## 风险 7 · tool_verify_at「到期退出默认召回」在 recall 里没有任何一行
位置：memory-spec.md §二 `tool_verify_at INTEGER -- 到期退出默认召回` / §五 recall()
问题：召回伪代码的过滤只有 scope（①）与 state（隐含在 FTS/邻居查询里），`score` 的四个因子是 rrf × trust × kind_weight × maturity，没有 `tool_verify_at` 项。而「退出默认召回」到底是「从结果里排除」还是「降权」，spec 未定；`maturity` 对 tool 又直接返回 `observed` 不进这一判断。照着伪代码写，这条字段会变成一个只写不读的列。
严重度：很别扭

## 风险 8 · supports 是 JSON 文本，hasLiveProcess 与 withReason 都要靠它反查 b_intents
位置：memory-spec.md §四 ③ hasLiveProcess() / §五 withReason（「支撑任务 #42（进行中）」）/ §二 `supports TEXT NOT NULL DEFAULT '[]'`、`b_intents`
问题：`supports` 存 JSON 数组，SQLite 无法为其中的元素建索引；`b_intents` 的索引只有主键，没有 `project` 与「哪些 entry 支撑我」的反向索引。两个函数都是单条签名 `(entry, db)`，一次调用至少 1 次 `JSON.parse` + 每个 intentId 一次查询。全库巡检 10,000 条 = 10,000 次 parse + 上万次点查；`withReason` 还要对每条返回结果再来一次。这是常数倍放大，加索引也救不了，需要批量化签名——但 spec 里的签名是单条的。
严重度：很别扭

## 风险 9 ·「孤立且久未触达」的「久未触达」没有数据可查
位置：memory-spec.md §四 ④ `degree(entry, db) === 0` / 结论 8「不用热度：只有否定信号，无强化信号」
问题：判据 ④ 的措辞是「孤立**且**久未触达」，但实现只能读到 `degree`（`b_edges` 双向计数，索引齐备）。表里没有 `last_access_at`、`touch_count` 一类字段，且结论 8 明确排除了强化信号——意味着「久未触达」这个维度既无字段、也按结论 8 不该新增。实现只能落地一半判据，而这一半会不会误伤新写入的孤立条目，spec 没说。
严重度：很别扭

## 风险 10 · 同一个归属被 owner 与 scope 两处表达，六道校验一条都不校验它们一致
位置：memory-spec.md §二 `owner` / `scope` 两列 / §六 六道校验 / §五 ① `scopes`
问题：`owner='gameX/art'` 与 `scope='member:gameX/art'` 语义重叠但格式不同（斜杠 vs 前缀冒号），是两套字符串编码。写入口六道校验没有一条检查二者是否指向同一主体；`owner` 没有索引，召回时也完全不参与过滤。因此 `owner='lead', scope='org'` 这类互相矛盾的记录可以顺利入库，且没有任何地方会暴露它。
严重度：很别扭

## 风险 11 · 同一条「派生关系」被 derived_from 与 b_edges(kind='derived') 双份记录，无一致性约束
位置：memory-spec.md §二 `derived_from` / §2.3 `b_edges.kind -- derived` / §三 maturity()
问题：`maturity` 只读 `derived_from`，图扩展只读 `b_edges`。两边不同步时（一侧更新失败、或只写了一侧），成熟度与「为什么会关联到它」会给出互相矛盾的结论，且无从检测。`derived_from` 是 JSON 文本，无法加外键，因此 `A derived_from A` 这种自环也拦不住——自环时 `valid` 会计 1，把一条无外部证据的条目算成有证据。
严重度：可接受

## 风险 12 · 关于「循环依赖」：无环，但有一个 spec 未定的口径
位置：memory-spec.md §三 maturity() / §二 `derived_from`
问题：不构成环——`maturity(A)` 只读证据条目的 `state` 字段，不会递归调用 `maturity(evidence)`，所以 A→B→A 的链终止于一次状态读取。但由此产生一个未定义口径：`valid` 只数条数，不看证据自身的 `trust` 或 `maturity`，于是两条 `source_type=inferred`（C 档）的观察也足以把一条结论顶到 `actionable`。spec 未说明这是否符合预期，实现会照字面写。
严重度：可接受

---

## 风险 13 · ftsSearch 的排序口径未定义，而 bigram OR 的候选面极宽
位置：memory-spec.md §五 ② `ftsSearch(db, query, scopes, 32)` / §2.2 bigram 说明
问题：§2.2 只说「入库与查询都切 bigram」，§五 只说取 32 条，**没有写按什么排序取前 32**（bm25？rowid？更新时间？）。实测（见文末附注）1 万条库里，一条 4 字短语的 bigram OR 查询命中 4,000 条——候选面 40%，取哪 32 条完全由这个未定义的排序决定，实现者自定一个 `ORDER BY` 就是一个不可复现的召回质量差异，且没有任何测试会红。
严重度：很别扭

---

## 附：判据 ↔ 数据 核对表（可复用的检查法）

把 spec 里每个「要做的判断」逐条拉出来，只问一句：**它读的那份数据，在哪一列、能不能取到。** 同一类死法（判据先写、字段后凑）在这份 spec 里出现了 8 次：

| 判据 | 它需要的数据 | spec 里的落点 | 能否取到 |
|---|---|---|---|
| `isPermanent()` | 「永久保留 / 红线 / 共识」标记 | 无列、无表；`state` 只有三值 | ✗ 无字段 |
| `isRecoverable()` | 权威源的定位（路径或引用） | `evidence` ≤50 字文本，无 locator 列 | ✗ 且长度与判据冲突 |
| `hasLiveProcess()` | 该条服务的任务是否仍 open | `supports` JSON → `b_intents.state` | ✓ 但无索引，O(n) |
| `degree()` | 图边双向计数 | `b_edges` 双侧索引齐备 | ✓ |
| 判据 ④ 的「久未触达」 | 上次触达时刻 / 触达次数 | 无 `last_access_at` / `touch_count`，且结论 8 排除强化信号 | ✗ 无字段 |
| `maturity()` 的「降级」 | 一条负证据（失败记录） | `derived_from` 只增不减，无 polarity 列 | ✗ 无字段 |
| `maturity()` 的输入 | `kind` / `derived_from` / `steps` | 候选列集未定义（召回侧 SELECT 未规定） | ✗ 有列但不在候选集 |
| `withReason()` 的「支撑任务 #42（进行中）」 | 任务状态 | `supports` → `b_intents.state` | ✓ 但每条结果一次查询 |
| `owner` 与 `scope` 一致 | 同一主体的单一编码 | 两列各自编码、六道校验不校验 | ✗ 无校验、无索引 |
| `tool_verify_at` 到期退出召回 | 该工具是否到期 | 有列，但 `recall()` 无任何读取点 | ✗ 有列但无读取点 |

计数：**5 处「有判据没字段」，3 处「有字段但取不到 / 无读取点 / 无索引」，2 处能取到。**

这套表不依赖本 spec 的具体形状，可以照搬到任何设计评审：把 §结论区里每个「算出来的」判断逐条落表，最后只看最右列。

---

## 附：实测附注（环境事实，不是设计评价）

在本机 `node`（node:sqlite，SQLite **3.54.1**）上实跑，探针脚本 98 行：

| 探测项 | 实测结果 |
|---|---|
| `ENABLE_FTS5` 编译项 | 有 |
| `tokenize='icu'` | **不可用**（`no such tokenizer: icu`）——ICU 未编译进来 |
| `tokenize='porter'` / `'ascii'` | 可用 |
| `tokenize='trigram'` | 可用，但 **2 字中文查询命中 0**（3 字起才命中） |
| `unicode61` 对中文 | 整句 = **1 个词元**（`用户喜欢先看结论`），查 `结论` → 0 条 |
| bigram 后 unicode61 | 词元正确切成 `用户/户喜/…/结论`，查 `结论` → 1 条 |

1 万条量级，同一短语 `回归索引与归档预算`，P99 / 50 次：

| 路线 | P99 | 命中 |
|---|---|---|
| `LIKE '%…%'` 全表扫描 | 1.09 ms | 500 |
| **bigram FTS（spec §2.2 的做法）** | **0.71 ms** | 4,000 |
| trigram FTS | 0.25 ms | 500 |

结论范围仅限实现层：**索引层不需要重做**——§2.2 的 bigram 方案在 3.54.1 + node:sqlite 上成立，1 万条时 P99 亚毫秒；ICU 不可用，所以没有「换 ICU 分词器」这个选项。bigram OR 的高召回（4,000/10,000）是风险 13 的成因，不是缺陷。

---

**结论：这份 spec 不能直接照着写代码——先补 5 处阻断（风险 1–5：负证据无处存、永久标记无字段、可重获性判据与 evidence 长度冲突、maturity 读不到候选字段、自进化参数形状与 b_evolve 不匹配），另有 6 处很别扭需要定口径（风险 6–10、13）才能动工。索引/分词层与依赖环两项已排除（见附注与风险 12）。**
