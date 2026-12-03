# 当前状态（v3）

Updated: 2026-12-02。**本文件只写"现在是什么样"，历史见 git 与 `归档/`。**

---

## 一、数字（实测，2026-12-02 部署前在线备份采）

```
分支 main（远端只有单提交 817eea1；完整 456 提交在 local-full-history/2026-11-30）
版本 3.0.0-alpha.1 · 测试 356 全绿（node --test "test/*.test.js"，2026-12-03 P1c 后）
真库 ~/.dsh/mind-data/mind-index.db · 当前运行 schema v12；源码迁移目标 v13，P1c 尚未提交/部署
b_items 86（部署前在线备份总量；未重新拆分 active / retired）
b_seats 1（repos/art-p1 ← post:plugin-eng）· b_intents 2（done 1 / cancelled 1）
工具面 9 个名字：7 个原语 + 2 个指路空壳
  实装 remember / recall / forget / correct / status / org / intent（含 submit artifacts · show）
  空壳 artifact → intent submit / show、delegate → intent delegate（同一动作不开第二个入口）
装配：2 段固定文本（目录层 mind:catalog · 提炼指令 mind:extract）+ **3 张自产技能**
  mind-memory（记忆怎么用）· mind-org（席位与派活）· mind-workflow（接需求走的标准流程）
```

## 一·五、P0 可信底座（2026-12-01）

- 未知 / 更高 `user_version` 拒绝加载，不再 `reset` 清库；`0` 版也必须真的没有 `b_*` 表才新建。
- `b_intents` 尚不能由事件重放；只要任务表非空，`rebuild()` 就在任何 DELETE / BEGIN 之前拒绝。
- 席位召回同时使用规范 `seat:<项目>/<席位>` 与旧短形式；目录层直接复用 `viewerScopes`，包含岗位级经验。
- `delegate` 只拦确定的 `blocked` 席位；`pending / unverified` 不冒充不可用。
- 子代理用派活首条消息里的 `seat_id + intent id + token` 调 `org bind`；根会话可直接绑定，子代理不能冒领。
- 交卷授权有 `session / seat / token` 三路径；责任席位绑定支持跨 root。`close` 仅当前根会话 Lead 可执行。
- `artifacts` 只有未提供才不更新；已提供但非法会拒收且无部分写入。单条与批量 `derivedFrom` 共用字符串 / 边对象 `oneOf` schema。

## 一·六、P1a 最小项目控制面（2026-12-02）

- schema v11 新增 `b_projects / b_attempts / b_intent_team_links`，迁移事务化；旧 `abandoned` 按是否交过卷拆为 rejected/cancelled，并保留真实验收时刻。
- 最小 Project 只有目标、负责人席位、active/done/cancelled；没有 phase、人员申请或群聊。未结任务阻止项目关闭。
- intent 可挂 `project_id`；交卷授权新增项目 owner。完整 attempts 保存每次 result/artifacts/auth/verdict/note，第二轮未登记产物不会继承第一轮。
- `submitted → rejected（note 必填）→ reopen → delegate` 构成返工环；取消独立为 cancelled。提交与验收均用事务防半写。
- `delegated_at / last_activity_at / blocked_reason / blocked_at` 记录长期工作单语义，不复制 Team 的 ready/in_progress/owner/revision。
- Team 引用一对多，仅存 intent/root/task id；同一 Team task 不能挂两个 intent。看板增加项目、拒收、阻塞与最近活动摘要。

## 一·七、P1b 分层验收与 Lead 身份（2026-12-02）

- Lead 是组织级单一身份，所有根会话都是同一 Lead 的工作窗口；长期信息经 mind 共享，Team/子代理运行态按窗口隔离。
- 项目 owner 可验收/拒收本项目内成员提交；不能自审、跨项目、取消或关闭 Project。owner 综合交卷只能由 Lead 最终验收。
- schema v12 为 attempts 增加 decided_by_role/seat/session；历史主体未知保持 NULL，不猜 Lead。
- Team 仍为可选执行面，不创建 Team task 不影响 Project、intent、交卷或验收。

## 一·八、P1c 真实试点反馈优化（2026-12-03）

- `org reindex`：Lead 可随时重扫岗位卡，新增/修改卡无需重启即可用于派活；复用 `indexPosts`，不另写扫描路径。
- schema v13 新增 `b_project_events`；Project 支持 Lead 带理由重开 done/cancelled，原关闭事件不改，状态与历史同事务。
- 派单首条消息自动携带 `seat.roles` 与 owner 边界；返工自动附最近 rejected attempt 的 note、编号和有限产物 refs，不再依赖 Lead 手抄。
- 可运行 UI/服务/插件的验收规则明确包含真实启动与最小用户操作，mock 不冒充真实试玩。
- 通用 `plugin-eng` 卡去掉固定机器测试命令与过宽宿主重启规则；新增独立 `game-designer` / `game-dev` 卡。卡文件尚未由当前运行实例装载。

## 二、端到端链路（每一环都有真机证据或生产入口用例）

```
岗位卡 mind-data/posts/<id>.md → 扫描 → b_posts（技能引用校验）
   └ 身份核心 + 规则 同时投影进 b_evolve → **派活时带进首条消息**（子代理读不到卡）
席位  org open / bind / archive → b_seats（图边 b_edges 是派生投影）
视角  recall 与目录层用**同一套身份来源**：本会话绑定的席位 + 它所属的项目
   └ 没绑席位时目录层退回全量，并明写"这些默认不可见，要取先 org bind"
任务  intent open（判据必填）→ delegate（带身份卡 + 一次性凭据）→ submit（artifacts）→ show → close
交付  artifacts 一条交付物一行，ref 要能直接打开；**不登记 ≠ 没有产物**（artifactsRegistered 分开报）
记忆  remember（ifWrong 必填 · 证据边 · pinned）→ recall（by id / by query，先排后截断）→ correct / forget
沉淀  mind:extract 教"两条观察 → 一条结论"；带证据边的条目不参与 Jaccard 合并
```

## 三、召回与排序的现状（真机验过）

| 环 | 现状 |
|---|---|
| 按 query 检索 | SQL 的 `state` 带表前缀后，真库能命中（「记忆」2~3 条、「岗位」1~3 条） |
| 缺省视角 | 不传 `projects` 时按本会话绑定的席位补；**显式传的优先**，两条线索都没有就不猜 |
| 成熟度排序 | 工具层传 `[{kind,stage,weight}]`，**先排后截断**；手工造的结论级确实排到了第一 |
| 单字查询 | 走前缀匹配（单字在词中间不成 bigram、不入索引） |
| 目录层 | 只列"我能取回的" scope，与 recall 的视角一致 |

## 四、没做的：先分清是哪一种

### 4.1 有意不做，且有依据（不要回头补）

| 蓝图里的东西 | 为什么不做 | 依据 |
|---|---|---|
| **能力库**（宿主技能那一层） | **不建自有技能目录**：内容以运行时技能登记进宿主的 `ctx.skills`（`src/skills.js` 三张卡）；v3 只对岗位卡里的技能引用做"还在不在"的校验（`b_skill_refs`） | `README.md` 二；`@deepseek-ai/dsh-skill` 的 `SkillRegistry.register()` |
| 知识的**运行时动态注册** | 工具执行器住宿主的 `ctx.tools` / MCP；全仓只有一处 `ctx.tools.register`，没有"按需造工具再注册"的路 | `README.md`「自制脚本 + 用法卡，不动态注册」 |
| 会审/debate、预算账本、审批 UI、宪章、岗位模板库、绩效考勤、指标型仪表盘、组织拓扑图、主题皮肤 | 判据一句话：**加进来是为了证明什么？答不上来就不做** | `README.md`「永远不做」（这份清单里**没有**"技能/工具"那一条） |

### 4.2 真缺口（该做，只是还没做）

| 缺口 | 现在为什么不做 |
|---|---|
| **工具库的「用法卡」这半边** | `tools/` 下的脚本还没有一张把它们写成可复用做法的卡；三张技能卡管的是记忆 / 组织 / 流程的**规矩**，不是脚本用法 |
| **知识库的形态没定义** | 蓝图只说"知识库"三个字，没定义它存什么（对应 `b_items` 的哪一类？还是另开表？）。在 73 条的规模上拆表只会多一套要维护的 schema |
| 召回语义（只有词面 bigram） | `b_edges` 只 1 条；先攒真实查询 |
| `maturity` 自运转 | 提炼指令已经教了「两条观察→一条结论」，真库只有 1 条手工结论——**模型还没在真实任务里自发用过** |
| 项目群聊 | 三屏**只读看板**已存在于 `ui/client.js` + `src/board.js`；项目群聊未实现 |

## 五、组织层：现状与下一条

`用户提问 → Lead 判断 → 派给席位 → 交付 → 汇报` 这条链已经在组件层完整：
派活带身份卡与判据、交卷带产物、验收能回看全部 attempts。

最小 M2 已有 Project（目标 / owner 席位 / 状态）与 intent.project_id；项目负责人可 owner 交卷，Lead 最终验收。
**还差的是**：成员之间不能直接协商（取消派活算违规），以及人员需求流转与项目群聊；这两项没有被最小 Project 冒充实现。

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
| ⑧ | **吞异常的 `catch` 要有出路** | `recall` 的 SQL 少表前缀被吞成空数组，查询整条死了一个版本没人发现 |

> 这八条背后是同一句话：**同一个事实只要存在两处，一处改了另一处不动，而且不报错。**

## 七、哪里看什么

| 要找什么 | 去哪 |
|---|---|
| 部署 / 迁移 / 重启预检 / 真库对账 / 判读表 | `docs/DEPLOY-PRECHECK.md` 当前**缺失**，需先恢复；不要按旧引用假装存在 |
| 设计定稿与偏差 | `docs/memory-spec.md`（顶部有偏差表，**可执行真源是 `src/db.js`**） |
| 组织模块骨架 | `docs/org-skeleton.md` |
| 已考虑并否掉的方案（含重开条件） | `docs/REJECTED-IDEAS.md` |
| 工具跑法 | `scripts/`（采 / 比 / 算 / 预检 都有测试） |

