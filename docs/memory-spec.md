# 记忆模块 · 定稿 v2

> ⚠️ **历史设计稿，不代表现状。** 其中「每轮自动注入标题 top-20 + 坐标系」的做法**没有实现**：现行的是更窄的一条——`turn-context.js` 只在有用户原话时给标题、收窄到当前项目 + org、太短或零命中不注入（`STATUS.md` §一·五「每轮标题层」）。`headlines` 因此**有**生产调用点，但它跑的是这条窄口径，不是本文的 top-20；`spec-risk.md` 判定本文有 5 处阻断，不能照着实现。
> 现行做法以 `STATUS.md` 与 `src/` 为准；本文只保留设计意图与当时的推理。

> v1 的问题：**把「遗忘」当成了核心机制，而遗忘需要的两个信号（被用上 / 做完了）在这个系统里都拿不到。**
> v2 的中心从「怎么忘」改成「怎么让它知道自己知道」。遗忘降级为状态变化 + 体检。

> ⚠️ **本文是设计定稿，不是现状清单**（2026-11-24 注）。
> 下面 DDL 里的 `scope TEXT`、`b_vocab(scope, …)` 已经随实现演进。**可执行真源是 `src/db.js`**（`SCHEMA_VERSION` + 迁移梯级）。
> 文档不承载可执行真相：这里留设计意图，字段以代码为准。**看到文档与代码不一致时，改的是这里，不是代码。**

| 本文写的 | 现行（v7 / v8） | 为什么 |
|---|---|---|
| `scope TEXT` 单列 | `(scope_kind, scope_id)` 两列 | 两套编码迟早互相矛盾；改名要全表改写 |
| `scope_kind ∈ org / project / seat` | 四档，多了 **`post`** | 经验挂在岗位、跨项目；`seat` 只是项目内 |
| `b_vocab(scope, dim, value, cnt)` | `(scope_kind, scope_id, dim, value, cnt)` | 同上——不靠 `scopeKey()` 拼串维持一致 |
| 无 `if_wrong` | `b_items.if_wrong`（可空） | P0 提炼的闸：填不出反事实的，这条大概率不重要 |
| 无 `b_seats` / `b_skill_refs` / `b_posts` / `b_orphan_scope` | 都有 | 组织层：席位、技能预解析、岗位卡投影、无主 scope |
| 无部分索引 | `b_items_live … WHERE state IN ('active','disputed')` + `INDEXED BY` | 优化器会选冷索引再临时 B 树；**加索引不够，得钉执行计划** |

---

## 一、四层知晓（v2 的核心）

一个 AI 不知道自己有记忆，就不会去查。**所以第一件事不是存，是让它看见存货。**

```
第一层  目录      我知道有多少存货              → S0，每轮都在
第二层  坐标系    我知道按什么维度组织           → 命中不足时切换
第三层  标题      我知道有哪几条（附命中词）      → 每轮检索
第四层  正文      要用时去取                    → 工具调用
```

四层各解决一个问题：

| 层 | 解决 | 缺了会怎样 |
|---|---|---|
| 目录 | 我知道有记忆这回事 | 模型根本不查 |
| **坐标系** | **换了说法也知道该往哪儿查** | **开场「继续」时只能按时间给 20 条** |
| 标题 | 我知道具体是哪条 | 只能一条条打开试 |
| 正文 | 我能用上 | 只有标题没法用 |

**第二层是这轮讨论新加的，也是我原来漏得最狠的一层。** 详见 §六「空查询 / 低命中」。

### 第一层 · 目录（S0 必给，≈100 字）

> 这一段**必给**：由宿主 `systemPrompt.section()` 直接挂上去，不参与任何预算计算。
> 下面"≤2,700 tok"是设计估算，不是运行中的约束。

```
## 我的记忆
关于你：12 条（偏好 8 / 经历 4）
gameX：47    gameY：8    dsh-mind：23
通用：能力 23 · 工具 15
```

**不列内容，只列数量。** 作用是让 Lead 一眼看到：除了当前项目，我还记得什么。

### 第二层 · 标题 top-20（每轮动态，≈1,200 字）

用户一开口，检索出最相关的 20 条，**只带标题不带正文**：

```
## 可能相关（要详情请 recall）
- 主角立绘已完成三渲二          gameX · 11-18
- 美术资源统一放 assets/art     gameX · 11-15
- 用户偏好先给结论             关于你 · 11-20
```

这条解决了「Lead 只知道当前项目」的痛：**每轮都能看到这段对话牵扯到什么。**

### 第三层 · 正文（工具）

模型看到标题觉得相关，调 `recall` 取全文。

### 一句话原则

> **不注入「我记得什么」，注入「我可能记得什么」。**

---

## 二、Lead 的预注入是四样东西拼的

| | 内容 | 来源 | 预算 |
|---|---|---|---|
| 我是谁 | 人格 + 用户画像 | 文件 | 1,600 |
| 我在哪 | 当前项目卷宗 | 文件 | 800 |
| **还有哪些地方** | **所有项目名 + 状态**（一行一个） | 组织投影 | 200 |
| **我知道多少** | **记忆目录**（计数） | 一次聚合查询 | 100 |

合计 **≤2,700 tok（设计估算）**。每轮再叠 S2 的标题 top-20（≤1,500）。

---

## 三、表结构（修掉工程师报的 5 处阻断）

```sql
CREATE TABLE b_items (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,          -- ≤60 字，召回时给人看的一行
  body         TEXT NOT NULL,          -- 正文
  search_text  TEXT NOT NULL,          -- title+body 归一化后的 bigram 串，供 FTS

  -- 归属与可见
  owner        TEXT NOT NULL,          -- 'gameX/art' | 'lead' | '*'
  scope        TEXT NOT NULL,          -- 'org' | 'project:gameX' | 'member:gameX/art'

  -- 可信
  source_type  TEXT NOT NULL,          -- verified|user-stated|observed|external|inferred|imported
  trust        TEXT NOT NULL,          -- A|B|C，由 source_type 推导，不手填
  evidence     TEXT NOT NULL,          -- 逐字摘录 ≤50 字
  source_ref   TEXT,                   -- ← 阻断3：定位（文件路径/命令/URL），可超 50 字

  -- 生命周期（无"遗忘"，只有状态）
  state        TEXT NOT NULL,          -- active|disputed|superseded|retired
  pinned       INTEGER NOT NULL DEFAULT 0,   -- ← 阻断2：用户置顶，永不降权
  supports     TEXT NOT NULL DEFAULT '[]',   -- JSON [intentId]

  -- 成熟度（算的，不存）
  outcome      TEXT,                   -- ← 阻断1：'success'|'failure'|'corrected'|null，负证据靠它

  -- 能力/工具专属（可空）
  precondition TEXT, exception TEXT, steps TEXT,
  tool_version TEXT, tool_verify_at INTEGER,

  -- 诊断（不参与召回打分）
  hit_count    INTEGER NOT NULL DEFAULT 0,   -- ← 零命中体检用，**不是重要性**
  last_hit_at  INTEGER,

  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE INDEX b_items_scope  ON b_items(scope, state);
CREATE INDEX b_items_pinned ON b_items(pinned, state);
CREATE INDEX b_items_cold   ON b_items(state, last_hit_at);
```

**修掉的五处**：

| 阻断 | 修法 |
|---|---|
| 1 负证据无处存 | 加 `outcome` 列；`maturity` 读它，失败一次直接降 |
| 2 `isPermanent` 读不到 | 加 `pinned` 列，用户置顶即永久 |
| 3 `isRecoverable` 撞 50 字上限 | 加 `source_ref` 专存定位，不受 50 字约束 |
| 4 召回侧没 SELECT 字段 | **召回查询必须 SELECT 全字段**（写进接口契约，测试断言） |
| 5 参数 map 存不进 | `b_evolve` 的 key 用 `组.参数.子键`（如 `ranking.kind_weight.tool`），值仍是标量 |

---

## 四、成熟度：算的，看有效证据

```js
function maturity(item, db) {
  if (item.outcome === 'failure' || item.outcome === 'corrected') return 'observed'; // 负证据直接降
  const valid = JSON.parse(item.supports_evidence ?? '[]')
    .filter((id) => db.get(id)?.state === 'active').length;
  if (item.steps && valid >= 2) return 'actionable';
  if (valid >= 2) return 'concluded';
  return 'observed';
}
```

**降级自动发生**：证据被 superseded、或 `outcome` 变成 failure，成熟度自己掉。

---

## 五、没有「遗忘」，只有状态和体检

v1 的「遗忘曲线」整块删掉。**理由：它需要的两个信号都拿不到。**

| 想判断的 | 信号在哪 | 结论 |
|---|---|---|
| 这条有没有被用上 | 只能靠模型自报，不可靠 | **不判断** |
| 这件事做完了没有 | 宿主只有会话级目标，没有项目级完成事件 | **不判断** |

### 状态只有四个

| 状态 | 含义 | 怎么进入 |
|---|---|---|
| `active` | 正常 | 写入时 |
| `disputed` | 与另一条冲突，未裁决 | 对齐时发现矛盾 |
| `superseded` | 有更好的版本了 | 新条目取代 |
| `retired` | 指称物没了（文件删了/工具坏了） | 体检发现 |

**没有 `dormant`、没有自动删除、没有评分衰减。**

### 体检（每月一次，只报告不动作）

```
3 条半年零命中：可能是噪音，也可能检索坏了
  → 建议人看一眼（不自动处理）

2 条工具条目 health=broken
  → 建议复核

5 条 disputed 超过一个月未裁决
  → 建议裁决
```

**「零命中」是诊断信号，不是遗忘判据**——一条长期不被召回，可能是它没用，也可能是检索坏了，**这两件事分不开，所以不能自动处理。**

---

## 六、召回

### 两段式：先给标题，再取正文

```js
// 第一段：每轮自动，只返回标题
headlines(db, { query, viewer, limit: 20 })
// 第二段：模型主动调
recall(db, { ids: [...] })    // 取正文
recall(db, { query, viewer }) // 重新检索（可用向量）
```

### 排序（标题阶段）

```
硬过滤：state IN ('active','disputed') 且 scope 可达
排序：
  1. pinned 置顶
  2. 词面命中（FTS5 + bigram）
  3. 图关联（一跳邻居，**独立槽位：20 条里最多 5 条来自图**）
  4. 同分按 updatedAt

没有 importance，没有时间衰减，没有 scope 加权。
```

**图扩展必须限槽**：`gameX` 这种高 degree 节点一跳能拉进 45 条，
不限槽会把词面命中全挤掉。

### 标题旁必须附命中词

```
- 主角立绘已完成三渲二        [立绘·三渲二]   gameX · 11-18
- 美术资源统一放 assets/art   [assets]        gameX · 11-15
```

**理由**：标题是写入视角（「cookie 认证调整」），查询是使用视角（「昨天那个 401 咋回事」）。
模型从标题判断不了该不该打开，但看到命中词就能判断。

排序时已经算过命中词，**零成本**。

### 空查询 / 低命中：必须切换模式

**这是最容易漏的一处**：会话开场用户说「继续」「帮我看下这个」——无词可匹配、无锚点可跳，
排序只剩 `pinned → updatedAt`，等于**按最近更新注入 20 条**。

**不是按时间遗忘（那条守住了），是按时间召回——被禁的维度从遗忘挪到了召回，
而且恰好发生在最需要跨会话记忆的时刻。**

所以加一条硬规则：

```
if (词面命中 < 8 条) 切换到「坐标系模式」
```

坐标系模式不列标题，改列结构：

```
## 我的记忆分布
实体：gameX(47) · art(12) · dsh-mind(23) · 关于你(12)
类型：决策(9) · 事故(4) · 偏好(8) · 方法(6)
最近变化：11-18 立绘完成 · 11-20 偏好更新
```

**标题是点，坐标系是地图。** 模型看完表格能自己拼出该查什么——
这比给它 20 条按时间排的标题有用得多。

### 存储：坐标系是增量维护的计数表

```sql
CREATE TABLE b_vocab (
  scope   TEXT NOT NULL,
  dim     TEXT NOT NULL,   -- 'entity' | 'type' | 'tag'
  value   TEXT NOT NULL,
  cnt     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, dim, value)
);
```

写入时 ±1，**不重算、不扫表**。空查询时一次查询取出 top-N。

顺带解决另一件事：**它让时间以合规方式出场**——
「最近变化」是"告知什么变了"，不是"选出什么给你"，与「不按时间遗忘」不冲突。

### 向量放第二段，第一段暂不上

| 阶段 | 用什么 | 理由 |
|---|---|---|
| 第一段（每轮） | 词面 + 图 + **坐标系兜底** | 零增量延迟 |
| 第二段（模型主动） | 词面 + **向量** + 图 | 这时值得付 15–20 ms |

**一个反对意见我记得**：延迟预算投反了——第一段漏是静默不可挽回，第二段慢是可见按次付费。
这个批评是对的，但「每轮多 20ms」与「引入 ONNX 依赖（20–40MB 模型 + 运行时）」是两笔账。

**折中**：候选 < 8 条时，第二段允许补一次向量。第一段维持零依赖。

### 上线前必须测的两个数

```
取 100 段真实对话，人工标出「本该被想起的记忆」
① 纯词面覆盖率
② 词面 + 坐标系模式覆盖率

① ≥80% → 向量不做
① <80% → 第二段上向量
```

**现在这两个数字谁都不知道。** 先测，再决定要不要引入依赖。

---

## 七、自进化：只保留能验的

v1 的自进化那套（坐标下降 + 汤普森 + SPRT）**暂时不实现**（原 `evolve.md` 已于 2026-12-10 整理时删除，内容在 git 历史 `817eea1`）。

理由：它的输入是「这条召回有没有用」——**这个信号不可靠，整个闭环就是空转。**

保留两个能验的：

| 参数 | 信号来源 | 可信吗 |
|---|---|---|
| `headlines.limit`（20→?） | 模型实际调 `recall` 取正文的比率 | ✅ 可信，是行为 |
| `fts.k1`（bm25 调参） | 用户手动重搜同主题的比率 | ✅ 可信，是行为 |

**这两个也先手工调，等数据够了再谈自动。**

---

## 八、还没解决的三件

| | 问题 | 现状 |
|---|---|---|
| 1 | 「做完了」没有可靠信号 | 项目状态靠 Lead 手工标；标不了就一直是 open |
| 2 | 中文 FTS5 的 bigram 方案在 1 万条时性能未验 | 5,000 条时 P99 12.7ms，可接受 |
| 3 | 标题 top-20 的纯词面排序，可能漏掉语义相关 | 接受，等向量检索补 |

---

## 九、一句话

> v1 想的是「怎么忘记」，v2 想的是「怎么让它知道自己知道」。
> **前者需要两个拿不到的信号，后者只需要一个索引和一个提示。**

---

## 附 · 事件契约（2026-11-24 补）

> 这一条在两份"改 `post` scope 要动哪些地方"的清单里**都漏了**——因为它不在 `src/` 里，谁的 grep 都扫不到。
> 漏了它的后果：宿主侧按旧写法发事件，`parseScope` 直接抛错，`applyEvent` 让整批失败。

### 两条写入路径，一个契约

```
工具路径   remember 工具 → write()            origin = 'manual' / 'extract'
事件路径   mind/item-asserted → applyEvent → write()   origin = 'event'
```

**事件路径不做独立写入**——它只把 payload 收敛成 `write()` 的入参契约。曾经它自己写 SQL，结果同时长出三个 bug（`search_text` 不切 bigram、不更新 `b_vocab`、采信 payload 的 `trust`）。

### payload 里的 `scope` 是**字符串入口写法**

| 写法 | 落库 |
|---|---|
| `'org'` | `(org, '')` |
| `'project:gameX'` | `(project, 'gameX')` |
| `'seat:gameX/art'` | `(seat, 'gameX/art')` |
| `'post:art-lead'` | `(post, 'art-lead')` |

**库里从不存这个字符串**，只存两列；字符串由 `parseScope()` 解析、`scopeKey()` 拼回展示。
形态未知 → **抛错**（宁可响亮失败，不按 `org` 兜底——那等于静默放宽可见性）。

### 三条硬规则

1. **`isWrong` 之类的闸，由来源推出，不由调用方声明策略**：`applyEvent` 传 `origin:'event'`，`write()` 自己决定要不要 `ifWrong`。
2. **`lesson` 必须显式给 `scope`**（`post:<id>` 或 `seat:<id>`），两条路径都一样。从 `owner` 推、从席位反查，都是"第二处真相来源"。
3. **`post:<id>` 只校格式，不校存在**：`post_id` 拼错时写入仍然成功，但会进 `b_orphan_scope` 并在目录层显示「N 条经验挂在未登记的岗位上」——**不拒写**（`b_posts` 是扫目录出来的派生数据，没扫到时拒写会挡掉合法写入），但要可见，且扫到卡后自愈。
