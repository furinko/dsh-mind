# 当前状态（v3）

Updated: 2026-11-30。**本文件只写"现在是什么样"，历史见 git 与 `归档/`。**

---

## 一、数字（实测，2026-11-30 15:50 采）

```
分支 main（远端只有单提交 817eea1；完整 456 提交在 local-full-history/2026-11-30）
版本 3.0.0-alpha.1 · 测试 250 全绿（node --test "test/*.test.js"）· 2.43s
真库 ~/.dsh/mind-data/mind-index.db · schema v10（src/db.js SCHEMA_VERSION = 10；v9→v10 是 b_intents 加 artifacts 列，纯 ALTER）
b_items 64（active 63 / retired 1）· 带 ifWrong 22 · 带 derived_from 的 0
b_seats 1（repos/art-p1 ← post:plugin-eng）· b_posts 1 · b_edges 1 · b_intents 2（done 1 / abandoned 1）
工具面 9 个名字，实际 8 个原语 + 1 个占位：
  实装 remember / recall / forget / correct / status / org / intent（含 submit artifacts · show）
  占位 artifact（只把调用者指回 intent submit / show）、delegate（只把调用者指回 intent delegate）
装配：2 段固定文本（目录层 mind:catalog · 提炼指令 mind:extract）+ 2 张自产技能（mind-memory / mind-org）
检查点：wal 现场 4.2 MB —— 重启时全量 checkpoint 会收回来
```

## 二、已经打通的链路（每一环都有真机证据）

```
岗位卡 mind-data/posts/<id>.md → 扫描 → b_posts
席位  org 原语 / 事件 → b_seats（图边 b_edges 是派生投影）
装配  每轮拼出「## 我的记忆 / ## 我的席位 / ## 我的任务 / ## 待处理」→ 真进了模型上下文
提炼  模型在真任务里自己调 remember（20 分钟任务从 0 次 → 6 条）
闸门  ifWrong 必填 / evidence ≤50 / title ≤60 在真实调用里拒过 3 次，零写入
召回  **生产路径此前整条是坏的**：`WHERE … AND state IN(…)` 里 `state` 没有表前缀，
      而 `b_fts` 自己没有这一列 ⇒ 每条查询都抛错 ⇒ 被 `catch` 吞成空数组 ⇒ **永远 0 条**。
      因为 `recall(ids)`（标题层之后按 id 取）是好的，所以上线以来没人发现。2026-11-30 修复。
```

## 三、这一轮修掉的四处「函数对、路径断」

| # | 断在哪 | 现在 |
|---|---|---|
| 1 | `recall` 的 SQL 少表前缀 → 查询恒空（见上） | 修好了，并有"单字查询""先排后截断"的用例咬住 |
| 2 | `MATURITY_WEIGHT` 只在优先级测试里被读，排序从未用它 | 接在工具层：`recall` 收 `[{kind,stage,weight}]`，**先排后截断**（权重低的结论不会被挤出 limit） |
| 3 | 同标题再写一次会 `merged`，`derived_from` 被静默丢掉 → 结论永远停在「单次观察」 | 带证据边的条目不参与 Jaccard 合并（宁多一条，不许吃掉证据） |
| 4 | 岗位级条目按 `owner: project:<id>` 投影进所属项目的**计数**（可见性规则不变） | 增量与 `rebuildVocab` 同一份规则；真库已验证（但现有 26 条 post 条目的 owner 是 `lead`，投影不触发——按人/按项目归档仍然是缺口，见下） |

## 四、没做的：先分清是哪一种

> **"故意不做"和"漏了"是两件事，圆不回来。** 以前把脑图的"基础设施四库"整块记成
> "有意不做"，其实是把三种原因混成了一个借口——其中两库根本不是"有意"，而是**缺口**。

### 4.1 有意不做，且有依据（不要回头补）

| 蓝图里的东西 | 为什么不做 | 依据 |
|---|---|---|
| **能力库**（宿主技能那一层） | **不建自有技能目录**：内容以**运行时技能**登记进宿主的 `ctx.skills`（`src/skills.js`：`mind-memory` / `mind-org` 两张卡）；v3 只对岗位卡里的技能引用做"还在不在"的校验（`b_skill_refs`） | `README.md` 二·宿主已有 `ctx.skills`；`@deepseek-ai/dsh-skill` 的 `SkillRegistry.register()`（真源 `src/index.ts:439`） |
| 知识 / 能力 / 工具的**运行时动态注册** | **不动态注册**：工具执行器住宿主的 `ctx.tools` / MCP；全仓只有**一处** `ctx.tools.register`（`src/index.js:789`，注册的就是那 9 个原语），没有"按需造工具再注册"的路 | `README.md`「自制脚本 + 用法卡，不动态注册」；grep 可复核 |
| 会审/debate、预算账本、审批 UI、宪章、岗位模板库、绩效考勤、仪表盘、组织拓扑图、主题皮肤 | 判据一句话：**加进来是为了证明什么？答不上来就不做** | `README.md`「永远不做」（**注意：这份清单里没有"技能/工具"那一条**，它们常被混为一谈） |

### 4.2 真缺口（该做，只是还没做）

| 缺口 | 现在为什么不做 |
|---|---|
| **工具库的「用法卡」这半边** | `tools/` 下的脚本目前**没有一张把它们写成可复用做法的卡**；`mind-memory` / `mind-org` 两张卡管的是记忆与组织的**规矩**，不是脚本用法。按 `org-skeleton.md` 的判据（能被"读"的归技能），它们该落成技能卡 |
| **知识库的形态没定义** | 蓝图只说"知识库"三个字，没定义它存什么（对应 `b_items` 的哪一类？还是另开表？）。在 64 条的真实规模上拆表只会多一套要维护的 schema——**等它和记忆的边界能写出一句判据再拆** |
| `artifact` 原语 | 已经是空壳指路（`use_intent_artifacts`）：产物登记走 `intent submit { artifacts }`，回看走 `intent show` |
| 召回语义（只有词面 bigram） | `b_edges` 只 1 条；**先修好词面（已修），再攒真实查询** |
| `maturity` 停在 observed | 真库 `derived_from` 仍只有那 1 条手工结论：提炼指令已经教了「两条观察→一条结论」，但**模型还没在真实任务里自发用过**——机制通了，"自运转"还没验到 |
| 项目群聊 / 三屏界面 | `ui/` 不存在 |

## 五、组织层：现状与下一条

目标链 `用户提问 → Lead 判断 → 派给席位 → 交付 → 汇报` **已在真库跑通一次完整闭环**（`t-2`：delegate → 子代理交卷 → close done），靠的是 `submit_token` 备路（宿主不回传 `child_session_id`，见 `DEFERRED.md` 第一节）。

**下一个缺口**：界面上看不见（`ui/` 不存在，没有项目群聊/三屏），任务的可见性只靠目录层文字。

三条约束（不能越过）：
1. 子代理创建只能发生在**工具调用**里——装配期同步、零 await 是硬约束
2. **不许"每轮自动派活"**：不派只是慢，派错是错
3. **不许新增第二份席位状态**：`b_seats` 是权威，任务只引用 `seat_id`

## 六、工程纪律（全部来自真实事故）

| # | 纪律 | 从哪来 |
|---|---|---|
| ① | 规则必须从**生产入口**测（`apply()` / hook / provider） | `search_text` / `trust` / `knownPosts` / `b_posts` 四次同型 |
| ② | **派生字段**遍历全表重算比对 | 同一事实两处，七次 |
| ③ | 断言必须**能咬人**（先造 bug，必须变红） | 指纹测试第一版两种实现都能过 |
| ④ | **并列状态必须有序**（写清"相遇时谁赢"） | 席位四态、预检四态 |
| ⑤ | 比较用的键**不许是拼串**（用元组 / JSON） | 指纹碰撞 → 假绿 |
| ⑥ | 加一条规则，先造一个**能同时触发它**的输入 | 新条目与旧总括句互相否掉 |
| ⑦ | 接线时**照抄一个已在真机跑通的同类调用** | `{ id }` vs `{ name: 'mind:catalog' }` |
| ⑧ | **吞异常的 `catch` 要有出路**：要么留痕，要么让调用方看得见"这是坏了不是没有" | `recall` 的 SQL 少表前缀被 `catch` 吞成空数组，查询整条死了一个版本没人发现 |

> 七条背后是同一句话：**同一个事实只要存在两处，一处改了另一处不动，而且不报错。**

## 七、哪里看什么

| 要找什么 | 去哪 |
|---|---|
| 部署 / 迁移 / 重启预检 / 真库对账 / 判读表 | `docs/DEPLOY-PRECHECK.md`（**唯一出处**） |
| 设计定稿与偏差 | `docs/memory-spec.md`（顶部有偏差表，**可执行真源是 `src/db.js`**） |
| 组织模块骨架 | `docs/org-skeleton.md` |
| 已考虑并否掉的方案（含重开条件） | `docs/REJECTED-IDEAS.md` |
| 工具跑法 | `scripts/`（采 / 比 / 算 / 预检 都有测试） |
