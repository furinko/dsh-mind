# 当前状态（v3）

更新于 2026-12-30。**本文件只写代码与契约的现状。本机运行数据、备份文件名和个人记忆不入库。历史见 git 与本地标签。**

---

## 一、仓库可验证的事实

```
分支 main（只保留这一条；合并前的本地状态只用本地标签保存，不入库）
版本 3.0.0-alpha.1 · 2026-12-30 全量自动测试 1101 项通过。覆盖群内点名、派单与审批、守卫重载、按轮交付与返工、经验查阅、归并、独立复验和迁移。
schema 目标 **v34**（讨论时间线 v15/v16 + 语义通道两列 v17 + 交接契约列 v18 + v19–v23 文档层/档案候选/负信号/访问台账/技能草稿 + v24 检索分词 + v25 文档修订表/席位技能覆盖表 + v26 工作流计划/切片/路由事件三张表 + v27 b_doc_candidates 增加 title/excerpt + v28 群成员、房间与讨论展示信息 + v29 用户设置 + v30 工作事件、整理批次、岗位经验与采用核验 + v31 同一做法与补充关系 + v32 群单执行会话 b_channel_runs 与整理批次 b_learning_runs.linked_count + v33 Lead 私聊消息定位和私有结论 + v34 回顾来源、提醒次数与依据坐标）。备份核对 31 张权威表，旧批次归并数保留为 NULL。
工具面 15 个名字：13 个实装 + 2 个指路空壳
  实装 remember / recall / forget / correct / status / org / intent / discussion / document / promote / report / skill_mine / work_plan
  空壳 artifact → intent submit / show、delegate → intent delegate（同一动作不开第二个入口）
  可见性：宿主支持 `tools.include` 时 `work_plan`/`report`/`skill_mine` 为 `rootOnly`（仅根会话可见，子代理见其余 12 个）；`discussion` 普通注册，由 `access()` 限定绑定本项目活跃席位只能 `list`、`post`/`reply` 限根 Lead；`promote` 保留给子代理（`not_applicable`/post/project 分支依赖成员或 owner 席位身份）；无 `include` 时回退全量普通注册
装配：3 段固定文本（**路由闸 mind:workflow** · 目录层 mind:catalog · 提炼指令 mind:extract）+ **5 张自产技能**
  `mind:workflow` 与 `mind:extract` 对子代理分流：`mind:workflow` 子代理为空串；`mind:extract` 子代理版不含 `report` 指令，保留召回与写记忆规则
  mind-memory（记忆怎么用）· mind-org（席位与派活）· mind-workflow（接需求走的标准流程）· mind-verify（验证与取证）· mind-change-safety（改动安全与边界）
  当前上下文由 mind:catalog 确定性提供；recall search/continue 由模型理解意图后按需调用
模式：默认 full（记忆+协作）；config.mode='memory' 只注册 remember/recall/correct/forget/document 五个工具，提示段只有 mind:catalog 与 mind:extract（不含 mind:workflow 和 report 指令），只登记 mind-memory 一张技能，看板只读、不装配组织/工作流动作
岗位卡重扫 refreshPosts：启动首趟同步起跑（时序同原实现）并挂 refreshPosts.initial，后续触发串行入队不重叠；apply() 返回 refreshPosts（memory 模式为 null），skills/change 回调返回该次入队的重扫 Promise
宿主边界（Host-P0–P3）。原始 ctx 只在 src/host/** 内使用。createHostAdapter(ctx) 集中 20 项能力，含工具、提示、技能、命令与路由注册，生命周期、日志、服务和事件，派单、会话活性、守卫及收件箱操作。普通派单经 src/host/delegate.js，群工单经 src/host/group-dispatch.js 核对授权，再由 src/host/group-bridge.js 启动隔离会话。board.js 只收适配器端口，discussion-readonly.js 保留解析与守卫策略。工具结果契约见 src/host/tool-contract.js。
残留耦合（未在本批迁移）：caller.js 读调用参数里的会话身份；skill-view.js 深层读 session/workingDirectory/tools/skills/toolExecHosts 的服务对象形状；看板动作与事件载荷仍读宿主对象字段。
运行边界：工具与装配有自动化测试覆盖；真实宿主装载、真实 GUI 点击等本机验收结论只留本机，不写进仓库
```

## 一·五、已完成切片（一行一条；过程、证据与当时的未验证边界在 git 提交里）

| 切片 | 现在仍起作用的结论 |
|---|---|
| 四层记忆与交卷回顾（2026-12-29） | 项目岗位记忆以项目和岗位共同限定，同岗可接续，旧席位笔记不扩大范围。Lead 私聊结论归入组织的 Lead 岗位，独立保管。正常执行者须随每轮交卷交回顾，允许零产出。设置区分首次提交、提醒补交和未完成回顾。对照 [整理规范](LEARNING.md)和[范围规则](scope-policy.md)。 |
| Lead 私聊回顾（2026-12-29） | [完整模式的私聊提醒](LEARNING.md#lead-私聊回顾)按消息 ID 记录缺口。Lead 在有用户输入的私聊中按需读取，明确提交私有结论或无新增回执。跨会话只提示数量，不后台调用模型，不向群聊、向量服务或岗位经验开放。设置和记忆页提供开关、待办和撤回。打包 SDK 隔离测试使用两个根会话，关闭旧窗口后按编号查阅，未使用外部模型。 |
| 成员主动查阅与回顾（2026-12-30） | 完整模式下共用工作规范。工单成员按需查岗位经验，交卷前提交候选、补充原做法或说明无新增的依据。群内可逐单关闭推荐，归档后的交付与引用保留执行昵称。读完材料后可用 [`recall` 的 `lessons` 模式](LEARNING.md)只查同岗经验。首包只预览补充，按完整编号可查当前有权使用的正文。相同做法用代表编号，新增步骤或适用边界按补充编号单独采用、核验与拆分。正文精确查重仍使用 `b_lessons_match`，词项匹配使用临时索引。收到质疑可以暂停推荐，保留原记忆和核验证据，恢复时重新检查共享条件。隔离测试覆盖从主动查询到独立复验、暂停与恢复，未自动改岗位卡或发布技能。 |
| 岗位经验（2026-12-30） | [成员学习](LEARNING.md)保留分享设置、交卷、查阅状态、验收与反馈。后台整理、手动跑批和模型试跑入口已移除。旧事件和批次原样保留。仅向其他项目同岗位分享通过脱敏检查的通用候选。采用需关联本轮产物，交付通过且有独立核验才计为验证。退回轮次只留记录。记忆页可查证据、收回分享或撤回。 |
| 群内验收（2026-12-29） | [原单分轮处理](DISCUSSION-GROUP-CHAT.md#群内验收与返工)。桌面真实模型用临时清单实测点名、提议、确认、未派出后重载并重派原单、只读交付、打回、确认返工、再交付和验收。另一条提议点「暂不执行」后没有建单。重载后保留每轮结论，旧卡没有操作按钮。无串单或重复派发。并发、跨消息窗口、换目录、撤销授权及同名成员点名由隔离测试覆盖。 |
| 群聊工单投递（2026-12-29） | [群内交付](DISCUSSION-GROUP-CHAT.md#群聊工单的收件人)经宿主授权后只派给原席位，`delivery=caller`。桌面首轮和返工均未唤醒主会话。另一次普通群聊续聊结束时，宿主发出的完成通知被精确撤回，主会话记录了空回合，无模型步骤和助手回复。执行中和待验收时，已登记各轮会话在重载后继续受守卫约束。v31 只能找回当前指针。验收、重开和退回重派先核实停稳，取消可请求中断。 |
| 宿主与迁移验收（2026-12-29） | 桌面 SDK 的双预设与全局工具两种离线装配都通过 `scripts/verify-channel-host.mjs`，分别覆盖策略拒绝、审批拒绝、守卫拒绝以及批准派发。真机未故意触发拒绝审批或中断写任务。v31 在线备份、副本预检、插件重载及 v32 在线对账通过，流程见[部署预检](DEPLOY-PRECHECK.md)。 |
| 群成员表兼容（2026-12-28） | `0c3b0ba` 修复旧表缺少 `model_override` 时无法保存群成员的问题。v28 升级和 v29 重开均有回归测试。副本预检及重载前后对账通过，真实模型已在群内生成待确认提议。 |
| 群聊与主会话（2026-12-28） | [项目群](DISCUSSION-GROUP-CHAT.md)可点名 Lead 或成员。主会话按需读取群记录。群内提议须本人点击确认，再派普通工单，交付按轮次回到原群。聊天会话始终只读，宿主明确报告无法恢复时按项目记录重建。 |
| 群聊验证（2026-12-28） | `1990c85` 通过全量回归、语法、冒烟、安装自检与四个关键分支的变异测试。Recall@5 为 0.882，跨项目误召回率为 0。在线备份核验通过。桌面禁用再启用后组件运行中，实测群成员栏点名 Lead、发送提示与取消点名。提议、派发、交付与返工用隔离宿主验证，未在真实群发言，未调用真实模型。 |
| 会话权限（2026-12-28） | 记忆和文档遵循[范围规则](scope-policy.md)。未绑定的普通子会话只能读公共记忆和文档。受管群聊发言会话还可查本项目共享资料。升级、候选与撤回都核实宿主身份、目标和每条来源。非根会话的 `status` 只提供统计和体检摘要。 |
| 退回与引用（2026-12-28） | 退回旧工单只解除原执行会话仍持有的绑定。群聊会单独补齐指定消息及一层直接引用，重建会话时恢复最近双方发言。隔离测试覆盖了工具入口和发给成员的实际提示文本，未调用真实模型。 |
| 本轮验证（2026-12-28） | 在 `5fe42c4` 上完成全量回归、语法检查、冒烟测试和安装自检。仓内评测 Recall@5 为 0.882，跨项目误召回率为 0。桌面插件管理页禁用再启用 Mind，组件从已关闭恢复为运行中，心智空间的近况和内建技能列表加载成功。未在真实群聊发消息或在真库构造测试工单。 |
| P0 可信底座 | 未知/更高 `user_version` 拒绝加载；`b_intents` 非空时 `rebuild()` 拒绝；**迁移失败会关连接**（2026-12-10 补） |
| P1a–P1c 项目控制面 | 项目 open/close/reopen、分层验收、owner 不可自审；Lead 在工作流层成立 |
| P2 写入正确性 | `search_text`/`trust`/`b_vocab` 三条写入路径统一走 `write()`；`FULL_COLUMNS` 是召回契约 |
| P3 组织权限 | 席位四态有序列（`SEAT_STATE_RANK`）；子代理不能用 `member`/`projects` 换身份 |
| P4 召回基线 | bigram 词面 + 成熟度重排；通用时间/问话词不单独构成查询；先剥 `<system-reminder>` 再算命中 |
| P5 体检 | `health` 只诊断不动作；零命中是诊断信号，不是遗忘判据 |
| **P6 反转预注入** | 旧的宽泛词面预注入没有回来。2026-12-14 合并后 `turn-context.js` 接的是一条**收窄**的标题层：只有用户原话才给、只当前项目 + org、太短或零命中不注入（见 §一·五「每轮标题层」）。`headlines` 因此重新有生产调用点，和 memory-spec §六 的「top-20 每轮注入」不是同一件事；`DESIGN-REVIEW-FULL.md` §二 的判据仍成立。 |
| P7 项目交接 | `handoff_summary`/`next_action` 由 Lead 或 owner 写；目录层与 `continue` 同源展示 |
| P8 低信息输入 | 缺交接时只问**一个**关键澄清；不按用户句式硬路由 |
| P9 讨论区 | 单一时间线 `(project_id, seq)`；receipt 由 `b_attempts` 投影，不存第二份正文 |
| P10 召回评测 | 两套：`scripts/eval.mjs` 用仓内 18 条种子 + 20 条查询，Recall@5 **0.882**、误召回 0.333、串项目 0，已并入 `npm test` 当闸（<0.85 红）；`scripts/eval-recall.mjs` 仅用于私人评测，样本与结果不入仓 |
| P11 真库维护 | 补证据边、去重、分支时点事实更正等维护动作已实测可用 |

以下为 2026-12-14 合并 `origin/main`（33 提交）后新进主链的切片：

| 切片 | 现在仍起作用的结论 |
|---|---|
| 文档层（v19） | `b_docs` + `b_docs_fts` 与断言分开存；`document` 工具 op=write/search/read/candidates；可见性沿用 `viewerScopes` |
| 档案候选（v20） | 有用户请求后，按请求和助手正文的关键词、篇幅判断。宿主通知和代理转发不计入。提示及 `document op=candidates` 默认只显示本会话，根会话可传 `scope=org` 查看全部。主动写入文档成功会清除本轮累计，已有候选仅在展示时清理提醒，不批量回写。目录层提醒（`docCandidateNotice`）按会话内存游标只报 `created_at` 大于游标的 open 候选一次：首次渲染只记基线不报存量，报过即推进游标，重载后不重翻旧账，`agent/disposed` 清游标。 |
| 技能沉淀（v23） | `skill_mine`：lesson/method → SKILL.md 草稿 → 确认后才写 `~/.dsh/skills/`，已存在拒绝覆盖 |
| 跨 scope 升级（v21） | `promote` 三动作（升级/撤回/不适用）；post 由成员定、project 由 owner、org 仅 Lead；"不适用"是席位级负信号。晋升未填的 `kind`/`title`/`body`/`sourceType`/`evidence`/`ifWrong`/`sourceRef`/`supports`/`pinned` 在来源条目一致时自动继承，多条来源不一致的字段须显式给（由 `write()` 校验拒绝）；工具 `execute` 生产入口升级/撤回/冲突有回归（修复工具 `patch` 漏传 `supports`/`ifWrong` 导致入口必拒）。来源血缘只写 `b_edges` 的 `promotes` 边，不重复写入 `derived_from`（后者是成熟度证据字段，写旧来源 id 会在旧条 superseded 后把新晋升条判成非活跃证据 / `stale_evidence` 并触发体检 `attention`）；调用方显式传 `patch.derivedFrom` 时才写 `derived_from`；晋升后健康保持 `ok` 与 `rollback` 撤回有回归 |
| 语义通道（v17） | `embed.js` 可选：只认 `MIND_EMBED_ENDPOINT/MODEL`（可选 `MIND_EMBED_KEY` 鉴权），缺省完全走词面；命中与 bm25 用 RRF(k=60) 融合，不配 provider 时零开销。2026-12-15 用仓内种子集 + 本地 512 维中文模型实测（`eval.mjs --vector`，阈值 0.5）：Recall@5 0.882→**0.941**、MRR@10 0.853→**0.912**、paraphrase 6/8→**7/8**，误召回 0.333 不变、串项目 0；阈值 0.4 会把误召回升到 0.667，0.6 起收益消失，故保持 0.5。**向量新鲜度（2026-12-15）**：remember/correct/promote 成功后后台增量补算（`embedItems`）；合并改正文会清空旧向量，provider 等待期间内容再变则不写回过期响应；启动回填 + 每 5 分钟重试失败/遗漏（`createEmbeddingScheduler`）；失败不影响写入、查询退回词面并记日志，`status` 返回 `embedding{enabled,model,active,pending,lastSuccessAt,lastError,...}` 供观测 |
| 访问台账（v22） | 召回命中留痕（同 item+session 一分钟一次）。根 Lead 可通过 `status` 查看台账，使用 `recall cross_seat` 须填 reason，只回标题、上限 5 条。 |
| 每轮标题层 | `turn-context.js` 只在**有用户原话**时给标题，收窄到当前项目 + org，太短或零命中不注入——与 memory-spec §六「top-20 每轮注入」不是同一件事 |
| 节点汇报 / 巩固体检 | `report` 只按节点（立项/方案/交卷/验收/阻塞/结项）与待拍板清单，不做日报；`maintain` 装配时只读体检，`scripts/maintain.mjs` 管周期 |
| 交接契约（v18） | `project_handoff` 可带五段 JSON（决策/假设/未决/风险/影响面），续接读回；同一 `b_projects` 行，不加五列。`recordHandoff` 拒绝超长交接：`summary` ≤300 字、`next_action` ≤200 字（`HANDOFF_SUMMARY_MAX`/`HANDOFF_NEXT_ACTION_MAX`），超限不改旧交接，schema 描述同步写上限 |
| 判重保护 | 标题里数值或拉丁词不同 ⇒ 判为两条断言，不合并（参数被改值不再被吞） |
| 备份对账（2026-12-15） | `AUTHORITY_TABLES` 扩到 18 张：v19–v23 的 `b_docs` / `b_doc_candidates` / `b_not_applicable` / `b_access_log` / `b_skill_drafts`、v25 的 `b_doc_revisions` / `b_seat_skill_overrides` 与 v26 的 `b_work_plans` / `b_work_slices` / `b_work_route_events` 也源库与备份逐项比行数，缺表/缺一侧仍报错或明示"不适用"；`b_docs_fts` 是 `b_docs` 的派生索引，不单列 |
| 工作流路由账本（2026-12-15） | 新增认证工具 `workflow`（仅根 Lead；2026-12-16 改名 `work_plan`）与账本：Work Plan（目标/档位/切片）+ 切片路由（self 需 M0 理由；delegate 需交付/写域/验收/角色）+ 路由事件；`assign` 只允许 seat/subagent 且校验独立评审；`complete` 要结果与证据、delegate 需独立 reviewer；`fallback` 显式记录降级并仍要独立评审；`escalate`/`add_slice` 支持动态升级并保留历史/revision；`progress` 记录 satisfied/in_loop/progressing，连续停滞触发自动 replan（有 max_stalls/max_resets，超限 blocked）；`promote` 支持 M2 立项；`close` 前校验切片完成与 gaps；`cancel` 须给 `reason` 把 `active`/`blocked` 废计划标为 `cancelled`（写 `b_work_route_events` 审计事件、不改切片状态；`done`/`promoted` 拒绝作废不改写历史，重复作废幂等返回 `alreadyCancelled`），`WORK_PLAN_STATUSES` 与 `list` 支持 `cancelled`，看板「工作流路由」只展示非 `done`/`cancelled` 计划。内建 `mind-workflow` 改为“先判定→定边界→缺岗位/席位/子代理先创建→派单→独立验收”的顺序；看板总览新增只读「工作流路由」面板展示承接/评审/缺口/进度与降级 |
| 版本线重排兼容（2026-12-15） | 合并前的本地线把 v16–v21 用作语义列/交接/文档层等，没有讨论表；合并后从这些版本升级会跳过 v14→v15 建表。`openIndex` 现在对 ≥16 且 ≤当前版本且缺讨论表的库幂等补 `DDL_DISCUSSION`（含 `attempt` 列与当前唯一索引）；已到 v23 但缺表的库再次打开也自愈；其余缺项仍由结构证明拒绝 |
| 心智空间 UI 与读写契约 | 侧栏入口与标题为「心智空间」，七屏为「近况 / 群聊 / 记忆 / 成员 / 档案 / 技能 / 设置」（tab key 为 `now/discussion/memory/people/docs/skills/settings`，纯记忆模式仍只显示「记忆」），用宿主主题变量与单行可横滚页签。近况为紧凑摘要条 + 待验收/已打回/在途优先 + 项目卡 active 优先，「工作流路由」只列非 `done`/`cancelled` 计划且排在待办之后；验收通过/打回/重开走认证 POST `/mind-board/action`（复用 `closeIntent`/`reopenIntent` 与 Lead/owner 判定，打回必填理由）。群聊页为 `DiscussionRoom`：持久会话房间视图（`room.js` 的 `listView`），外壳与群聊外层容器 `overflow: hidden` + flex 传递锁定（整页不滚，时间线 `flex: 1 1 auto` + `overflow-y: auto` 内滚且不用视口硬算 maxHeight，上翻不强吸底并给「↓ 有新消息」，`overscroll-behavior: contain` 防滚轮穿透）；用户气泡靠右、成员气泡带几何 SVG 人设色描边头像/色点/岗位徽章/模型标签靠左，昵称用主题正文色保证深浅色可读；`pass`/`event` 浅灰字，`pending` 独立计时占位泡；正文用零 `innerHTML` 的 `RichText` 轻量渲染 `**粗体**`、`` `行内代码` ``、http(s) 链接、标题、列表、引用与 Markdown 表格（HTML/脚本标签只作纯文本），代码块带语言栏与独立复制按钮、气泡带消息复制（复制状态只重绘自身并清理定时器，剪贴板不可用显示「请手动复制」）；引用块点击跳原文并高亮 1.5s、Esc 可取消引用草稿；3 秒可见时轮询、JSON 不变不 setState；快捷点名胶囊（`seat_ids`）、`@` 浮层（绝对定位不推挤输入框，支持显示名/岗位名/seatId 过滤与 ArrowUp/ArrowDown 循环选择、Enter 选中、Esc 关闭）插文本由后端解析、输入法组词 Enter 不发送不选人；「仅记录」（`silent:true`）、引用/再叫某人、「停止」（有成员在发言时高亮为停止发言）、接话模式/接力上限/人设浓度设置与成员卡片（人设下拉完全由后端 `listView.personaOptions` 动态生成，固定含「跟随模型」（`personaOverride=null`）与「通用（不设人设）」（`'general'`），按原始 `personaOverride` 准确回显；模型顶班覆盖、启用开关）全走认证 `/mind-board/action` 的 `discussion_*` 动作。成员页席位状态徽章显示中文标签；页签选中态用品牌软底 `brandSoft` + 品牌色文字 `brand`；群聊 `PersonAvatar` 有 `avatarUrl` 显示人设色描边圆图头像、无 `src` 回退 12 种几何 SVG，成员胶囊/气泡/占位泡/`personaOptions` 均带头像 URL，用户设了 `userAvatarId` 时「你」的气泡旁也显示头像；成员卡含「去设置」跳转按钮。设置页早期的四个分区（Lead 会话人设开关/方式/选卡/浓度与我的头像、模型规则与席位绑定（一键推荐挂载/清空/本地草稿保存）、预设与自建卡卡片墙（挂载状态徽标、换头像、复制预设、二次确认删除、新建/编辑器内嵌头像选择与几何头像下拉）、JSON 导入导出与头像库面板（上传经前端 canvas 裁 256×256 webp 后走认证上传））。宿主官方插槽 `conversation.session.header.actions` 挂 `LeadPersonaBadge`（`conversation.session.header.actions` 与 `sidebar.panellist` 两处 `slots.inject`，10 秒可见时轮询，点击浮层改设置即时调 `lead_persona_save`，卸载清定时器与监听）。页头副标题按页签显示人话短语（schema 版本号只放悬停 title）。备份权威表对账 31 张（含私聊回执和私有结论）。群聊桌面布局为 QQ 风一体式窗口（单卡片外壳内左聊天区 + 右 224px 群成员栏：成员搜索框、状态圆点、成员折叠按钮，窄屏 <840px 右栏变绝对定位浮层抽屉；底部输入区为细线分隔工具栏 + 点名胶囊 + 插入代码块按钮 + 紧贴输入框上方的 @ 浮层，灰层底白气泡），项目完结（done/cancelled）不再冻结群聊（只冻结新工单、不自动 reopen、不产生 intent，readOnly 仅保留给服务端显式锁定）。记忆快照 `recent` 只列 `active`/`disputed`（与 `scopes`/`kinds` 同口径），`kind`/`scope`/`q` 在 SQL `LIMIT` 前过滤并给 `matchedCount`；点标题展开走认证 `memory_get`（仅根 Lead，复用 `recall` 视角与投影，快照本身不含正文；`memoryOnly` 模式无 action 路由时回退显示元数据）。档案页禁用外层整页滚动（外层容器 `overflow: hidden`、纯 CSS flex 高度传递撑满剩余视口，看板最大宽 1560px），左右面板各自内部滚动并带 `overscroll-behavior: contain` 防滚轮穿透（正文输入框内部滚动、外层框架与按钮不动），textarea 显式 `box-sizing: border-box` 防横向溢出；宽屏双栏并排，容器宽 <760px 在列表与编辑器间单栏切换（吸顶返回按钮常驻顶部不随内滚移动），候选面板限高内部滚动；技能岗位/席位/技能输入挂 `datalist` 与「选择」按钮，强制覆盖导出与删除二次确认。2026-12-30 UI 优化：样式集中为随 BoardView 根节点挂载、卸载即移除的 `<style data-mind-ui-style>`，选择器限定 `[data-mind-board="root"]`，仅引用宿主 `--dsw-*` 变量与既有回退令牌，统一按钮/页签/卡片/可点击行/输入的 hover、active、focus-visible 与 `prefers-reduced-motion`；近况指标改四格强调卡、同类空态合并、任务卡以左侧色条区分状态且主行动用主按钮；记忆按六类 kind 分色徽章、行内重复提示改为末端箭头、检索区可清除搜索/重置条件、无结果给退出按钮，详情保持纯文本；技能与设置统一为同一分区卡片（Panel），岗位/席位装载共用带字段标签、说明、状态行与禁用态的表单，技能行标题改为可聚焦按钮；新增 6 项 UI 回归（样式作用域与令牌、页签、近况空态与层级、记忆清除与安全渲染、技能表单、设置分区与草稿）。无鉴权路由仍只有 GET `/mind-board/snapshot` |
| 设置分区折叠与披露统一（2026-12-30） | 设置页六个顶层分区（成员学习、Lead 私聊回顾、Lead 会话人设、群聊人设挂载、人设卡库、导入/导出）统一走 `CollapsibleSection`：收起控件固定在分区头最右（刷新/新建等分区操作之后），统一 chevron 方向、“收起/展开”文案、`aria-expanded`/`aria-controls`/`aria-label` 与 `focus-visible`；默认全部展开；收起时仅保留标题、副标题、状态摘要与展开按钮，分区专属操作与正文不渲染（`aria-controls` 目标留隐藏空壳），展开后挂载规则/席位绑定草稿、导入文本、卡编辑器与头像选择器状态仍在。折叠选择由 BoardView 在本次会期内按分区纯内存记住：配置刷新、成功/错误提示与切页签不重置，关闭面板后回到默认全部展开，不写 localStorage/不持久化。设置内嵌套 details（成员交卷回顾、最近验收与反馈、历史批次）、岗位经验、上轮要求与产物引用统一用 `Disclosure`（原生 details + 自绘同向 chevron + 统一焦点样式，默认收起）；岗位经验按钮式披露改为“展开/收起证据与管理”，其 `aria-controls` 落点收起时保留同 id 的隐藏空容器（无内容、不可聚焦），展开加载期也保留同一容器、加载完成后填入详情，与记忆行/房间设置一致；群聊房间设置与成员栏改为 `aria-expanded` + `aria-controls` + 同向 chevron，记忆行保留专用 chevron 仅对齐方向与焦点。UI 回归覆盖：六个分区均可收起/展开且 aria 一致、收起后正文无可聚焦控件、刷新与提示不重置、切页签会期记忆、草稿/选择器保留、嵌套披露与房间/成员栏披露、经验行收起时隐藏空目标/展开后有内容/再次收起回空。 |
| 内建派活规则与决策表（2026-12-15） | 运行时技能 `mind-workflow` / `mind-org` 对所有用户给出派活优先决策表：G1 清晰度 → G2 写域冲突 → D1 M2 立项 → D2 M1 派席位 → D3 M1 派子代理 → D4 M0 自己做（须同时满足全部条件并先写例外理由）→ G3 缺能力兜底 → G4 执行中复判；统一记录路由、写域、验收证据与回退。新增 `org post_create`（仅根 Lead）：按模板创建岗位卡、校验必填与 id、同名/同 id 拒绝覆盖、写后立即 `indexPosts` 重扫并落库；缺技能只标待复验/缺技能，不谎称 ready。规则在插件内建技能与工具里，不依赖某个用户保存偏好 |
| 内建通用技能与技能清单提示（2026-12-15） | 新增两张运行时技能：`mind-verify`（先复现、真命令/退出码、负控、分层、真实最小用户操作、未验证边界）与 `mind-change-safety`（改动前查状态、权威数据先备份、删除覆盖先核实、高危动作要明确授权、外部内容不可信、留回退点、并行写隔离）；共 5 张内建技能。派活首条消息新增岗位卡引用技能 id 清单与“先用宿主技能工具按需读取，读不到就报告”指令（`loadPostSkills` 投影读取，不内嵌技能正文）；无技能引用时不写空清单 |
| 归档候选可提取草稿（2026-12-16） | v27：b_doc_candidates 新增 title/excerpt；新候选在会话触发时从会话摘取标题/用户请求/助手正文（仅 text block，排除 reasoning/tool-call）；老候选首次点「据此新建」时从本机会话存储（jsonl 或首尾相接多 frame zstd）提取并回填，再打开预填编辑器；看板候选列表显示标题/摘要，保存文档时带 candidate_id 自动标记候选 done；提取不到会话正文时返回可读错误，不静默改为空白 |
| 工作流入常驻与账本工具改名（2026-12-16） | `systemPrompt` 新增静态段 `mind:workflow`（order 45，排在 `mind:catalog` / `mind:extract` 之前）：每轮常驻「接到需求先过 Lead 路由闸」——问建议只回答但仍按 Lead 口径给判断 / 边界与验收判据 / 承接建议 / 待拍板项；授权执行先看控制面；默认派活；自己做要过 M0 闸并先写例外理由；先记账再动手；点名「跳过路由直接自己下场」「给出方案又顺势说我来做」两种反模式；`header.origin === 'subagent'` 不注入。`mind-workflow` 技能保留为细则手册并修正「问建议」口径。账本工具 `workflow` 改名 `work_plan`：宿主编排器已占用 `workflow`，插件同名工具在真实工具面被遮蔽；测试断言不再注册 `workflow` |
| 档案候选、修订回滚与技能纳管（2026-12-15） | 看板「档案」页接入 b_doc_candidates 待归档候选（据此新建 / 忽略，保存时自动标 done），可见历史版本正文并一键恢复（恢复前内容继续入修订表，FTS 同步）；支持手动删除文档（编辑区二次确认，删除前当前版本完整写入 b_doc_revisions 审计快照，FTS 同步移除）；「技能」页扫描宿主技能目录中已有 SKILL.md，可纳入 b_skill_drafts 管理（状态 accepted，不重写文件）；org project_bootstrap（仅根 Lead）一步创建岗位卡（缺时可建）+ 负责人席位 + M2 项目开立，可幂等重入 |
| 档案/技能管理面板（2026-12-15） | 看板新增「档案」「技能」两屏；读写正文与写操作走宿主 `auth:'required'` 的 POST `/mind-board/action` 认证路由（仅 root Lead；不写会话日志，替代原会污染会话区的 slash 命令调用；`mind-board` agent 命令保留兼容），快照仍只读且只带元数据：文档按 id 手动编辑（保留 id/owner/scope，旧版本写 b_doc_revisions，FTS 同步）；技能草稿手动新建/编辑/导出/删除（内建名只读、同名拒绝、导出已存在拒绝覆盖、改已导出先备份并同步 SKILL.md、仍被引用拒绝删除）；岗位级技能装载卸载写回岗位卡 `## 技能` 并备份旧卡+重扫；席位级采用继承+覆盖（b_seat_skill_overrides：追加/停用/恢复继承），有效技能投影到 b_skill_refs 并参与 seatStatus 就绪判定；快照新增 docs/skills 元数据，不吐正文 |
| 宿主适配器收口（Host-P0–P3，2026-12-16→21） | 宿主接触面集中到 `src/host/`：`src/host/index.js` 的 `createHostAdapter(ctx)` 只暴露 20 项能力（工具/提示段/技能/Host 命令/路由注册、effect 与 Agent 生命周期、日志、服务软取 `getService`、事件 `on`/`inject`、派活 `invokeSubagent`/`dispatchGroupTool`、会话活性/`childBusy`/Agent 列表、Agent 级只读 guard 与 inbox 读写撤回），不泄漏 raw ctx/get；`src/index.js` 去注释后 `ctx` 只剩 `apply(ctx)` 与 `createHostAdapter(ctx)`，`env.get` 用 `host.getService`；`board.js` 只收 `{registerRoutes,getService,…}` 端口、不接收也不接触 `ctx`，看板双路由及 405/403/413/400 语义保持；`discussion-readonly.js` 只留纯解析与 guard 策略；原始 ctx 成员访问与 `agent.ctx`/`agent.inbox` 访问只在 `src/host/**`（静态不变式 + 生产入口回归）。后续 P4 已把 `caller.js` 与 `skill-view.js` 整体迁入 `src/host/**` 并以 `callerCwd`/`hasSkillSnapshot`/`hasSkillResolver` 关闭剩余业务残留；看板动作、事件/prompt 载荷与派活 `args2.agent` 透传等已登记宿主形状仍留业务层（见 P4 行）。 |
| 会话级技能核验与负责人恢复（2026-12-17） | 根会话 `org reindex` 后按当前 Agent、工作目录与执行主机查宿主合并技能（模型调用权限、可见目录、定义可加载），岗位默认技能叠加席位增减项；blocked/pending/unverified 按序压过就绪，负责人未就绪时不开立/重开/派发，正式动作重新核验；详见 README「岗位技能核验与负责人恢复」 |
| 测试临时目录零泄漏（2026-12-21） | 测试临时目录统一经 `test/helpers/temp-dir.js` 的 `createTempDir(prefix)` 创建并登记（保留原前缀），在测试文件进程退出时按记录路径逆序递归清理；只清 helper 自建目录，不按通配符扫 `%TEMP%`；失败/抛错仍清理且保留原始错误与非零退出码；Windows 下 SQLite 句柄未释放时由只接收记录路径的延迟重试进程在父进程退出后清理。`withTempRoot(prefix, fn)` 把生产脚本内部按 `os.tmpdir()` 建的 staging 收进托管根（`preflight.test.js`）。34 个测试文件共 106 处 `mkdtempSync` 迁到该 helper。防回归：`test/temp-dir-lifecycle.test.js` 初版 11 项（含子进程通过/断言失败/抛错/顶层抛错/清理失败/未关 sqlite 句柄/扫描器自证/静态不变式）；`test/helpers/temp-dir-scan.js` 扫 `test/*.test.js` 裸 `mkdtempSync`/`mkdtemp`，副本注入裸调用与禁用 exit hook 的负控均先红后绿；全量 738 项测试后新增 `%TEMP%` 下 `mind-*` 目录为 0。原边界（扫描器别名/可选链/下标/成员调用、两脚本清理、helper 诊断容错）已在下一行 T2 关闭。 |
| 临时目录清理边界加固（T2，2026-12-21） | 静态扫描器改为 token + 别名不动点：覆盖成员链、重赋值、可选链、字符串下标、`.call`/`.apply`/`.bind`、`Reflect.apply`、解构、动态 import 与别名组合，并修复 `if (cond) /re/` 后的正则失同步；多行 finding 按源码字符偏移计算 `line`/`column`/`index`（7 个多行样本逐项断言）。`temp-dir.js` 退出清理先调度延迟重试，再用 try/catch/finally 写 stderr 诊断：诊断写失败不跳过延迟清理、不从 exit handler 抛出、不覆盖原始断言与退出码（Windows 只读 fd 实测 EBADF + SQLite 句柄阻挡子进程回归；非 Windows 显式 skip 不假绿）。`scripts/snapshot-baseline.mjs` 只读路径不建临时目录，copy 回退的 `mind-snapshot-*` 在成功、采集体抛错及复制/打开/integrity 失败时先关库再删除；`scripts/eval.mjs` 把 `mkdtemp`/`openIndex` 纳入 try/finally，关库与删目录各自兜底，正常摘要数字与阈值不变（含 `--min-recall=0.999` 退出 1）。防回归：新增 7 项守护（`temp-dir-lifecycle.test.js` +4、`snapshot-baseline.test.js` +3），全量 745 项测试后新增 `%TEMP%` 下 `mind-*` 目录为 0。原边界（扫描器参数/解构/逻辑赋值/for await 正则、`scripts/preflight-migrate.mjs` CLI 清理）已在下一行 T3 补齐；`verify-profile-install --selftest` 的临时根已有 finally 清理。 |
| 临时目录清理收尾（T3，2026-12-21） | `scripts/preflight-migrate.mjs`：`stageCopy` 复制中途失败先递归删除已建 `mind-preflight-*` 再抛原始错误；CLI `main()` 用 `finally` 清理所有已建 `staged.destDir`（checked/refused/unreadable/torn/migration-error/意外抛错），保留原退出码与诊断、不删源库；库函数 `preflight()`/`stageCopy()` 成功契约不变（`preflight()` 仍返回 `staged` 由调用方托管）。扫描器补齐函数/箭头/方法参数、catch、for-of 解构别名，逻辑赋值 `??=`/`||=`/`&&=`，`for await (...)` 后正则同步，具名 `default`（含字符串键）导入、无插值模板模块路径、`import(...).then(回调形参)`；改用正向花括号上下文区分 class/object/block 方法定义，`;`/`}`/`{` 后及已闭合 `class` 后普通函数/if/裸块中的 ASI 裸调用不再被吞，私有/对象/类方法定义不误报；控制块 `{}` 后正则同步。防回归：新增 11 项自测（`preflight.test.js` +5、`temp-dir-lifecycle.test.js` +6），全量 756 项测试后新增 `%TEMP%` 下 `mind-*` 目录为 0。边界：扫描器仍是词法启发式非 AST（变量 shadowing、对象/数组包装、跨函数返回、动态属性名、下标成员别名、可选 `.then?.()`、未括号函数或带插值标签模板作为 `extends`、`catch/switch/function/class {}` 后正则等未完全覆盖）；CLI `torn`/`result=FAIL` 走同一 finally 但未逐条单测，`stageCopy` 清理失败诊断未单独注入。 |
| 宿主形状边界 P4（2026-12-21） | `src/caller.js`、`src/skill-view.js` 整体迁入 `src/host/caller.js`、`src/host/skill-view.js`（旧文件删除；`index`/`board-actions`/`discussions`/`org`/`workflow` 共 8 行 import 改 `./host/**`；导出名/签名/行为与 package exports 不变）。原三处业务残留改经 host helper：`callerCwd(args2)` 供 `viewerOf` 派生 cwd 项目；`hasSkillSnapshot(env)` 供 org open 技能快照探测；`hasSkillResolver(skills)` 供 `refreshSkillRefs` 的 get/resolve 协议判定（原早退返回值与异常传播保持一致）。新增 `test/host-p4.test.js` 9 项与 `test/helpers/skill-alias-scan.js`：旧路径/旧 import 零引用；22 条非 host 深层形状规则 + 精确行指纹白名单仅剩 12 条/13 次允许命中（`db.js` SQL 注释 2、派活 `args2.agent` 透传 2、P3 prompt/事件载荷 9）；别名扫描覆盖 `env.get('skills')` 别名链、`??`/逻辑或包装、对象解构与下标访问，复核别名样本命中 5 条、安全样例 0 误报；负控注入旧 import、cwd、snapshot 与完整别名样本均先红后绿。全量 765 项测试后新增 `%TEMP%` 下 `mind-*` 目录 0。边界：静态深层形状与别名扫描均为词法/正则启发式而非 AST（参数遮蔽可误报，rest/跨函数/对象包装/`(env).get` 等未覆盖）；看板动作、事件/prompt 载荷、派活透传等 P3 已登记宿主形状仍在业务层。 |
| 记忆写入 origin 闸门（M1，2026-12-21） | `src/index.js` 工具边界新增唯一业务字段白名单 `MEMORY_TOOL_FIELDS`、`pickToolFields()`（`Object.create(null)`）与 `rememberInputOf()`：`remember` 单条、批量 `items` 与 `correct` patch 一律按白名单收敛，`origin`（及内部 `id`/`skipDedup`/`now`）不再从工具入参透传；`origin:'event'` 不能豁免 `ifWrong`，缺 `ifWrong` 返回 `ok:false`/`rejected` 且原因含「缺 ifWrong」，合法 `ifWrong` 与不传 `origin` 行为/存储一致。兼容旧可写字段：批量保留旧 13 字段（含 `owner`，排除 `precondition`/`exception`/`steps`/`toolVersion`/`toolVerifyAt`），单条 `remember`/`correct` 保留 `toolVerifyAt` 并在 schema 声明可选 number；`src/replay.js` 显式 `origin:'event'` 与 `memory.write()` 直接契约不变；`promoteTool` 固定字段不接受用户 `origin`。`remember` schema 另补齐单条 `sourceType`/`supports` 与批量各子字段说明，批量 `items.required` 固定为 `kind`/`sourceType`/`evidence`/`ifWrong`/`supports`（与 `write()` 硬闸逐项一致，不强制 `title` 以保留 `claim` 别名）；`REMEMBER_FIELDS` 与 `remember.scope` 描述引导跨项目通用偏好写 `org`（`project` 只写确属项目专属偏好）。新增 `test/memory-origin-gate.test.js` 6 项生产入口回归（单条/批量/更正/拒绝前后快照/replay/静态不变式与字段兼容）；恢复旧直传负控 4 项变红，字段 parity 探针与旧路径一致。全量 771 项后新增 `%TEMP%` 下 `mind-*` 目录 0。边界：静态不变式为词法/正则级；`id`/`skipDedup`/`now` 属主动收紧（原可被工具自报）；批量 `owner` 仍运行时透传未写批量 schema。 |

> **不要在这个文件里追加新的流水节。** 每次施工的完整过程写在提交 message 里；
> 这里只保留"现在是什么样"。要看某次为什么这么决定，用 `git log -S` 或 `git show`。


## 二、端到端链路（每一环都有真机证据或生产入口用例）

```
岗位卡 mind-data/posts/<id>.md → 扫描 → b_posts（技能引用校验）
   └ 身份核心 + 规则 同时投影进 b_evolve → **派活时带进首条消息**（子代理读不到卡）
席位  org open / bind / archive → b_seats（图边 b_edges 是派生投影）
视角  recall 与目录层用同一套 viewerScopes：绑定席位看本项目/岗位/席位；未绑根 Lead 看全组织
   └ 未绑子会话不继承 Lead；显式 member/projects 优先，不被自动扩宽
召回  模型理解意图 → search(query/ids) 或 continue(项目目标/任务/进度)；scope 与 ids 受会话权限约束
任务  intent open（判据必填）→ delegate（带身份卡 + 一次性凭据）→ submit（artifacts）→ show → close
总单 commission → 负责人 schedule → 成员分工交付 → 独立复验 → 负责人按需 rework → 提交总单 → Lead 终审
交付  artifacts 一条交付物一行，ref 要能直接打开；**不登记 ≠ 没有产物**（artifactsRegistered 分开报）
记忆  remember（ifWrong 必填 · 证据边 · pinned）→ recall（by id / by query，先排后截断）→ correct / forget
沉淀  mind:extract 教"两条观察 → 一条结论"；证据观察保持 active，重复证据边稳定并集
文档  断言与长文分开：document(op=write) 进 `b_docs`；结论仍用 remember 记一条并指回文档
技能  lesson/method → skill_mine(draft) → 人确认 → export 成 `~/.dsh/skills/<name>/SKILL.md`（已存在拒绝覆盖）
```

## 三、召回与排序的现状（真机验过）

| 环 | 现状 |
|---|---|
| 按 query 检索 | SQL 的 `state` 带表前缀后才能命中；已有回归测试覆盖，不记录本机命中条数 |
| 缺省视角 | 不传 `projects` 时按本会话绑定的席位补；**显式传的优先**，两条线索都没有就不猜 |
| 成熟度排序 | 工具层传 `[{kind,stage,weight}]`，**先排后截断**；结论级条目按相应权重参与排序 |
| 单字查询 | 走前缀匹配（单字在词中间不成 bigram、不入索引） |
| 目录层 | 只列"我能取回的" scope，与 recall 的视角一致 |

## 四、没做的：先分清是哪一种

### 4.1 有意不做，且有依据（不要回头补）

| 蓝图里的东西 | 为什么不做 | 依据 |
|---|---|---|
| **能力库**（宿主技能那一层） | **不建自有技能目录**：内容以运行时技能登记进宿主的 `ctx.skills`（`src/skills.js` 五张卡）；v3 只对岗位卡里的技能引用做"还在不在"的校验（`b_skill_refs`） | `README.md` 二；`@deepseek-ai/dsh-skill` 的 `SkillRegistry.register()` |
| 知识的**运行时动态注册** | 工具执行器住宿主的 `ctx.tools` / MCP；全仓只有一处 `ctx.tools.register`，没有"按需造工具再注册"的路 | `README.md`「自制脚本 + 用法卡，不动态注册」 |
| 会审/debate、预算账本、审批 UI、宪章、岗位模板库、绩效考勤、指标型仪表盘、组织拓扑图、主题皮肤 | 判据一句话：**加进来是为了证明什么？答不上来就不做** | `README.md`「永远不做」（这份清单里**没有**"技能/工具"那一条） |

### 4.2 真缺口（该做，只是还没做）

| 缺口 | 现在为什么不做 |
|---|---|
| **工具库的「用法卡」这半边** | `tools/` 下的脚本还没有一张把它们写成可复用做法的卡；五张技能卡管的是记忆 / 组织 / 流程 / 验证 / 改动安全的**规矩**，不是脚本用法 |
| **知识库的形态没定义** | 已由 v19 文档层回答：整篇 PRD/方案/纪要走 `b_docs`（独立 FTS），一条断言仍走 `b_items`。**仍未做的**是"哪段该进文档"的判定——候选判定仍只按关键词/篇幅、不自动成文（目录层提醒频率已收敛为只报新候选一次，判定逻辑未变） |
| 召回语义（默认仅词面 bigram，语义通道可选） | 语义通道已落地（v17，`embed.js`）但**默认关闭**：不配 `MIND_EMBED_ENDPOINT/MODEL`（及可选 `MIND_EMBED_KEY`）就完全走词面。缺的是真实 provider 上的增益与成本数据，不是代码骨架 |
| 自动提炼与冲突归因 | 工单由成员交卷时回顾，允许没有新增经验。健康检查仍只读，未自动归因或处置冲突。 |
| 低信息输入的交接与澄清 | P8b 已独立复核，专用缺交接场景只问一个关键澄清；仍需积累自然缺交接项目、后续回答与其他措辞样本，不做句式路由 |
| 记忆可见性的安全边界 | P3 已收口任务动作与席位绑定活性；但 scope 仍是检索过滤，显式 member/projects/ids 不能被当成安全授权 |
| 项目群聊 | P9 最小讨论切片已由 Lead 验收（真实工具、真实 GUI 两条链路均完成 discussion→dispatch→receipt，`c862f3d`）：唯一性、幂等、`after` 增量、重载/刷新持久化全部实测；P9b 补了 agent 工具面的多 Peer 一次派发；P9c 补了看板讨论页的 GUI 多选并统一走 `seat_ids`，有 linkedom 渲染级回归但未在真实 GUI 点过、无真实多席位回复；订阅、窄屏/双主题、完整多人群聊仍留待真实新需求再议，不冒充完整多人群聊。**2026-12-28 群聊化重设计方案已拍板并精简定稿（`docs/DISCUSSION-GROUP-CHAT.md`）；阶段 0 止损已在源码实现（GUI 讨论读写改走认证 `/mind-board/action` 不再刷命令日志、`last_error` 与按 attempt verdict 投影修复、空白卡根因修复、guard 放行 `skill`、`discussion` 移出 `rootOnly` 统一走 `access()`、`delegateIntent` 可选模型参数、`requeueIntent` 与看板 `retry`、运行期子会话错误落 `last_error`），单测与门禁通过且已完成真机重载与 GUI 实测（HTTP 发帖/派席位回复走通，`last_error` 清为 null，无 `command/run` 日志，无红字；`submitted` 待验收属 P9 账本预期）；阶段 0.5 宿主链路真机 spike 已通过（持久会话、冷恢复、settled 精确撤回免模型唤醒、`selectModel` 换模型保记忆、`interrupt` 快速停止均验证）。**阶段 1 持久会话群聊主体代码已实现**：`src/room.js`（唯一房间服务）+ `src/host/group-bridge.js`（`startActivation`/`subagents.prompt`/`selectModel`/`interrupt`/`subagent-settled` 精确 `inbox.remove` 撤回）+ `src/room-store.js`（`b_group_members` 持久 `session_id`、`model_override` 顶班，`b_group_rooms` 设置，`write_mode` 固定 `'readonly'`）+ `src/room-view.js` 与 `src/personas.js`（私有卡加载与匹配、浓度 `medium`/`light`/`off`、手动锁定优先、三层解耦）；发言由后端在 `turn/end` 幂等写回 `b_project_discussion`，不建 `dispatch/receipt`、模型不调发帖/交卷工具；所有入口统一走 `env.roomService`，早期阶段 1 只读 guard 放行 `read/read_image/glob/grep/skill`，现有群聊读取与提议权限见群聊契约；侧栏/标题改名「心智空间」、页签为「近况/群聊/记忆/成员/档案/技能/设置」，旧 P9 `discussion` 行映射为用户气泡、旧 P9 `dispatch/receipt` 不在群聊渲染。全量 961 项单测、召回闸、smoke、安装 selftest 与真实 profile 安装核对均通过；10 项关键守卫变异检查全抓到。升级前在线备份通过，重载后真库已升至 `user_version=29` 且 `integrity_check=ok`（升级前后既有权威表对账无丢失）。**真机后端链路已实测通过**（在独立临时库与临时项目中由真机宿主内生产 `roomService` + `groupBridge` 运行，不写真库业务数据）：持久 `session_id` 落库、后续轮次经 `continueSession` 续同一子会话且暗号记忆保留、`modelOverride` 切换经 `selectModel` 生效后暗号仍记得且显示名/人设自动从「大肥鱼」变为「龙娘」（`deepseek-fish` → `gpt-dragon`）、`stop` 立即 `interrupt` 且 0 条半截正文落库、全程 0 条新 `dispatch/receipt` 行；`subagent-settled` 精确撤回后根会话只出现宿主自身的无 `step`、无 `user/message`、无 `assistant/message` 的空壳 `turn/start`→`turn/end`（约 110ms），核对会话日志确认 **0 次模型调用、0 token 消耗**。**人设浓度 A/B 真机结果**（`deepseek-v4.1-flash` 与 `gpt-6.3-astra` 两组各 4 题自包含代码题，`off` vs `medium`）：核心要点人评两组 `medium` 均不丢点；脚本字面匹配命中 DS `91.7% → 91.7%`、GPT `100% → 100%`（字面小漏项仅因输出写作 `` `3 / 3 / 3` `` 未在分隔符词表中，人评已答对三次 3）；正文长度中位数 GPT `264.5 → 274` 字符（比值 **1.036**，在 ≤1.10 参考线内），DS `316 → 367` 字符（比值 **1.161**，**略超 1.10 参考线**——逐条复核是 `var-closure` 一题多写了 `setTimeout` 透传参数这一有效修法，非卖萌客套灌水，未为压字数删有效信息，后续可按需微调 DS 风格文案）；两组只读 guard 安装率 100%、工具调用 0、只读绕过 0。**人设与头像机制后续两次按用户拍板演进（后于上述 A/B 实测落地，当前状态以此为准）**：最终形态为「预设可出厂、默认零挂载」——`src/persona-presets.js` 内置 15 张可选预设卡（11 张 ZipZipPipe 角色卡 + 4 张社区常见性格卡，`suggestedMatch` 仅作设置页一键挂载建议词，解析器从不读取）与 `assets/avatars/` 10 款许可清晰的 CC 头像（192×192 WebP 共约 100KB，`CREDITS.md` 逐张署名与许可链接；`source-only` 图不入库）；默认持久化 `modelRules: []`、`seatBindings: {}`、`leadPersona.enabled: false`（默认值单一来源 `DEFAULT_PERSONA_SETTINGS`），所有群成员默认 `general` 岗位名无人设。所有用户配置统一走 `persona-settings.js` 写 `b_mind_settings`（v29 新增的 KV 表，随 v33 的 31 张权威表备份），不再读取外部 `personas.json`。群聊优先级：成员手动 `personaOverride`（含 `general`）> 席位绑定 `seatBindings`（换模型不变人设）> 模型规则 `modelRules`（子串按序匹配 `${provider}/${model}`，含 `modelOverride` 顶班模型）> `general`；Lead 会话人设默认关闭，开启后经动态 `systemPrompt.section` `mind:lead-persona`（`interpolate:false`）仅对根会话（`callerIsRoot` 判定）注入，下一轮立即生效，带岗位/路由优先、工单/代码正文/工具参数/JSON 豁免的硬护栏文本；岗位身份与规则在简报最前且高于风格段。自建卡与预设副本只改外观或文案、删除时全链路清理引用（含 `b_group_members.persona_override`）；上传头像按文件头 magic bytes 校验 PNG/JPEG/WebP（≤1.5MB）存私有 `private/avatars/`；头像读取走 `GET /mind-avatar/<id>`（`prefix`、`auth:required`、仅 GET/HEAD）。本机私有目录 `private/avatars/` 预置的 10 张 ZipZipPipe 立绘头像由 seed 首次注册为可选外观头像并写入 `cardAvatarOverrides`（只配头像、绝不改挂载规则，只 seed 一次）。上文 A/B 数字为早期内置卡实测记录。**真机重载与使用核对**：已完成桌面插件禁用→启用重载与页面刷新，设置中心、预设/头像加载与群聊自动写回均已在桌面运行使用；细粒度双主题搭配与长期陪伴手感按日常使用反馈继续打磨** |

## 五、组织层：现状与下一条

`用户提问 → Lead 判断 → 派给席位 → 交付 → 汇报` 这条链已经在组件层完整：
派活带身份卡与判据、交卷带产物、验收能回看全部 attempts。

M2 支持项目总单。Lead 确定本单的作者和独立验收人。负责人用本单授权拆分、退回或验收，Mind 依据已提交记录衔接下一步。计划、成员工单和各轮尝试仍用原账本。新增授权与复验两表，备份对账覆盖 22 张权威表。具体调用和中断恢复见 README 的「授权项目负责人调度」。
**仍待验证和讨论的部分**包括人员需求流转、工单自动恢复与自动验收。现有[群内确认流程](DISCUSSION-GROUP-CHAT.md)由认证看板接收用户决定，沿用普通工单。旧 P9 的派发与回执保留供审计，群聊只显示新版工单的分轮交付。桌面已验证点名、提议、确认执行、交付、打回、返工与验收。已结项群交互仍待桌面实测。人设 A/B 历史数据、验证边界与预设说明见上文。

三条约束（不能越过）：
1. 装配期同步注册，不启动子代理。普通工单经工具调用派发，群发言由用户点名或群内接话触发，群工单经本人确认和宿主授权后启动。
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
| 部署 / 迁移 / 重启预检 / 真库对账 / 判读表 | `docs/DEPLOY-PRECHECK.md`（已恢复，唯一出处） |
| 设计定稿与偏差 | `docs/memory-spec.md`（顶部有偏差表，**可执行真源是 `src/db.js`**） |
| 组织模块骨架 | `docs/org-skeleton.md` |
| 已考虑并否掉的方案（含重开条件） | `docs/REJECTED-IDEAS.md` |
| 工具跑法 | `scripts/`（采 / 比 / 算 / 预检 都有测试） |
