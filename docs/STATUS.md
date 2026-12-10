# 当前状态（v3）

Updated: 2026-12-10。**本文件只写"现在是什么样"，历史见 git 与本地完整历史标签。**

---

## 一、数字（2026-12-10 P10/P11 与 Lead 复验之后；历史累计项保留原口径）

```
分支 main（本地提交未推；origin/main 当前 9e99790；领先数随每次本地提交变化，引用前重跑 git rev-list --count origin/main..HEAD）
版本 3.0.0-alpha.1 · 测试 455 全绿（含 P10 两条 FTS 回归与 openIndex 解锁回归，2026-12-10 实测）
真库 ~/.dsh/mind-data/mind-index.db · 当前 schema v16；运行中的插件仍是 6738470 的旧客户端，未重载
b_items 192（active 152；superseded 36 / retired 4，历史保留不物理删除）· health status=ok、orphans 0、无效边 0、重复组 0
b_seats 4（probe-owner 已归档）· b_intents 11（t-9 done；t10/t11 done）· b_projects 3（repos active，mind-no-handoff-probe cancelled，starport-dash done）· b_project_events 14 · b_attempts 10 · b_project_discussion 6（两条真实讨论与各自唯一 dispatch/receipt）
工具面 10 个名字：8 个原语 + 2 个指路空壳
  实装 remember / recall / forget / correct / status / org / intent / discussion（含 submit artifacts · show）
  空壳 artifact → intent submit / show、delegate → intent delegate（同一动作不开第二个入口）
装配：2 段固定文本（目录层 mind:catalog · 提炼指令 mind:extract）+ **3 张自产技能**
  mind-memory（记忆怎么用）· mind-org（席位与派活）· mind-workflow（接需求走的标准流程）
  当前上下文由 mind:catalog 确定性提供；recall search/continue 由模型理解意图后按需调用
运行边界：P0–P7 已装载并做生产核验；P8a 技能已重载并读回；P8b 两类真实新根会话样本经 t-8 独立复核并由 Lead 验收；三屏点击未自动验证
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
- 通用 `plugin-eng` 卡去掉固定机器测试命令与过宽宿主重启规则；新增独立 `game-designer` / `game-dev` 卡。三张卡已由当前运行实例索引。

## 一·九、P2 写入正确性与召回接线（2026-12-03，已重载并做生产核验）

- 批量 `remember` 回执递归保持 lossless JSON，不再出现“已落库但宿主报 invalid output”；成功、部分失败和 conflict 都有生产入口测试。
- 查重收窄到同 scope + kind；跨项目同标题不再误合并。数组型证据/支持关系统一并集，pinned 可置位；标量或正文分叉时明确 conflict，不静默丢新证据。`supersede` 强制新建，不会 merged 回旧行后一起退役。
- `mind-index.db` 明确为权威存储；`scripts/backup-mind.mjs` 提供只读源库 + `VACUUM INTO` 在线一致性备份，核对完整性和七张权威表。部署唯一出处恢复为 `docs/DEPLOY-PRECHECK.md`。
- 自动召回通过 `agent/inbox/inserted → agent.inject()` 写入 durable 上下文；只处理真实用户输入，零命中且无 pinned 时不打扰，召回消息带条目 id，自己的注入不递归。
- 标题层只在零词面命中时切坐标系，少量精准命中不再被 8 条阈值隐藏；未绑根会话 Lead 可查全组织项目与岗位，未绑子会话不继承。
- 看板把 `derived_from` 证据边与席位/handoff 图边分开；只读页不再写“等你点验收”。
- `smoke.mjs` 实跑 `SMOKE OK`；v3 安装自检 13 个正反例通过；真实 desktop profile 只读安装检查通过；CI 改为 Node 24 × Ubuntu/Windows；v1 布局/目录迁移脚本删除，旧备份命令改为安全兼容入口。
- 活动脚本的默认库路径统一走 `MIND_INDEX_DB / DSH_HOME / ~/.dsh`；v3 性能基准实测 5000 条 recall P99 12.572ms、1000 次写入均值 0.564ms，均通过既有门槛。
- 真库清理前后均留在线一致性备份；20 条重复或过期记录仅转 superseded/retired，另 1 条 owner 决策用 supersede 更新；active 重复组归零，integrity_check=ok。
- 生产核验：用户重启后实际收到自动召回注入；不传 projects 能召回 post 与其他项目；看板含 graphEdges；批量 remember 对已有条目返回 merged、added=0，未再出现 lossless JSON 错误。
- 全量 382/382 通过，约 3.6s；仍超过 README 的 2.5s 减耗线，后续不能靠再抬高阈值解决。

## 一·十、P2.1 召回降噪（2026-12-03，已重载）

- 客套、收到、继续吧、重启好啦等低信息输入归一为空查询，只保留 pinned；不再拿“继续”命中工作记忆。生产入口用“继续执行部署流程”做过反例校准。
- `selectQueryTerms` 将长查询的最多 6 个 bigram 等距覆盖到首末；真实召回测试证明只含末尾“没做”的条目也能命中。
- 真库“预检文档缺失”已通过 correct 更新为“文档已恢复”；旧条退出默认召回。
- 全量 385/385 通过；5000 条 recall P99 9.672ms、1000 次写入均值 0.503ms，均通过既有门槛。
- 重载核验：插件禁用→启用均 application=applied；新版技能含低信息过滤说明；真实长查询将“低信息输入不触发词面召回，长查询覆盖首末”排在第一。

## 一·十一、P3 组织权限与席位活性（2026-12-04，已重载并做生产核验）

- `intent open / delegate`、`org open / archive` 只允许根 Lead；子代理与缺会话明确拒绝。submit 四路与 Lead/owner 分层验收保持原样。
- `show / team_links` 共用 Lead、当前责任席位、当前项目 owner 的读域；`list` 只返回该域内任务，无项目未派任务仅 Lead 可读。
- `org unbind` 支持根 Lead 或当前绑定会话，其他会话不能解绑；`agent/disposed` 自动清理其全部活跃席位绑定，不改 readiness/roles/任务。
- `bindingLive` 分在线、失效、未知三态；目录、看板和 UI 不再把历史绑定冒充在线，活性不改写席位状态。
- `t-6` 已通过 seat 授权交卷并由 Lead 验收 done，attempts 与 artifacts 留痕；reindex 新增/修改岗位卡用例通过。
- 生产核验：重载后 org unbind 成功，历史绑定显示 bindingLive=false；真实未绑子代理的 intent open 与 show t-6 均被拒绝，未创建任务。
- 全量 397/397 通过；较 P2.1 增加 12 项权限与生命周期用例，没有删用例。

## 一·十二、P4 召回质量基线与低信噪比（2026-12-04，已重载并做生产核验）

- 新增真实中文问句评测：泛化问话与客套继续应静默，组织权限、部署文档、整窗改造等主题只带相关项，长查询保留末尾意图。
- 通用时间/问话词不再独立构成查询；先剥离用户消息中的 `<system-reminder>` 与子代理英文交付后缀，再计算有效命中，避免宿主说明冒充用户意图。
- 自动注入区分多词覆盖与稀有单命中，稀有度按当前 scope 的 df≤2 计算。
- 已有多词覆盖时，弱相关不能借一个稀有词混入；没有多词候选时才允许稀有单命中，pinned 不受这道闸影响。
- 真库只读验证：现在应该做什么 → 空；部署预检文档 → 仅“文档已恢复”；整窗改造 → 仅相关工作台记忆。
- 生产核验：generic-recall-probe-5 第一条无自动召回块；topic-recall-probe 仅返回“部署预检文档已恢复”及 i_6ac38486。
- 全量 404/404 通过；5000 条 recall P99 10.204ms、1000 次写入均值 0.478ms，均通过既有门槛。

## 一·十三、P5 记忆体检与可见待办（2026-12-04，已重载并做生产核验）

- 新增只读 `memoryHealth()`：重复、缺失/失效/自引用证据边、成熟度、争议、过期工具、长期零命中、缺 ifWrong 与 orphan scope 都有有界诊断。
- `duplicateMemoryGroups()` 是轻量重复检测唯一实现，memoryHealth 与目录待办共用；目录不做每轮全量成熟度扫描。
- `status` 返回完整 health，目录只在有行动项时提示，看板增加健康摘要；快照只读，数据库 size/mtime 不变。
- 真库体检暴露并修复 correct 混淆取代与证据的问题：supersedes 改存独立图边，旧条不再混入 derived_from；4 组已核对历史关系完成迁移，invalidEdges/staleEvidence 归零。
- “继续继续”补入低信息规则，真实问句反例由红转绿。
- 生产核验：status.health.summary=ok；duplicates/invalidEdges/orphans 均为 0，缺 ifWrong 与长期零命中只作诊断。
- 全量 418/418 通过，较 P4 新增 13 项健康/关系测试与 1 项生产接线测试。

## 一·十四、P6 受约束的混合召回与项目续接（2026-12-04，已重载并做生产核验）

- 原始用户消息上的宽泛词面预注入退出主链；mind:catalog 改为确定性当前项目、目标、未结任务和 pinned，未绑子代理不看到项目任务。
- `recall mode=continue` 返回项目目标、未结任务和 project scope 最近进度正文；普通 search 仍按 query/ids 工作，`need=false` 可明确跳过。
- continue 的任务继续套 P3 可读域；普通子代理不能通过 member/projects 换身份或跨项目，ids 未授权进入 denied，不泄漏正文、不记 hit。
- 不新增独立 LLM planner；当前模型先理解意图，再选择 search/continue，根据结果迭代。
- 生产核验：根 Lead continue 返回 repos 进度；未绑子代理跨项目 projects 被拒，continue 的 tasks=0；p6-silence-probe 第一条无自动召回块。
- 旧预注入模块及测试移除，新增续接、按 id 权限与生产入口测试；全量 420/420 通过。


## 一·十五、P7 结构化项目交接与低信息输入推进（2026-12-04，已重载并做生产核验）

- schema v14 为 Project 增加 handoff_summary / next_action / handoff_source_ref / handoff_updated_at；迁移可重入并保留旧项目、席位、任务和事件。
- `org project_handoff` 由根 Lead 或当前 active owner 写入，状态行与 handoff 事件同事务回滚；其他会话不能写。
- 目录与 recall continue 直接展示交接摘要和下一步；缺失信息只报告 no_project/no_handoff/no_next_action，供模型判断是否需要澄清，不做自然语言句式路由。
- 关闭项目写入终态下一步，重开只清当前 nextAction，历史事件不变。
- 生产核验：v13 备份后真库迁移到 v14；repos 项目建立并写入交接，project_list 暴露四字段，recall continue 返回 handoffSummary/nextAction 且 gaps=[]。
- 全量 429/429 通过，包含交接权限、回滚、迁移、目录与生产入口测试。

## 一·十六、P8a 真实模糊输入评估与推进次序（2026-12-07，技能已重载）

- 同窗口真实序列覆盖“问进度 → 问建议 → 授权继续”：用户说“那就继续吧”后，Lead 按 repos 交接恢复唯一下一步，未反问，建立 t-7 并开始评估；问进度与问建议没有被当成执行授权。
- `mind-workflow` 的 whenToUse 明确覆盖低信息续接；动作次序固定为：问进度/问建议只答不执行；active 且交接与 nextAction 足够时直接推进；no_project/no_handoff/no_next_action 会改变动作时只问一个关键问题；done/cancelled 不自动重开，明确新主题不套旧下一步。
- 已有任务不重复开单：submitted 先验收，rejected 先返工，open/delegated 先接原任务。判断依据是结构化项目与任务状态，不是“继续”等自然语言句式。
- 新提示词结构断言与 whenToUse 断言均先红后绿；全量 429/429 通过，核心 smoke 输出 `SMOKE OK`。smoke 旧的 supersede/derived_from 断言已按 P5 契约修正，并接入 `pnpm test` 与 CI，避免手动脚本再次静默过期。
- 插件禁用→启用均 `application=applied`；重载后实际读回新版技能，continue 返回 repos 交接、t-7 与 gaps=[]，真库 health.summary=ok。
- 本轮 continue 的无关候选经真库只读核对全部属于 project:repos，不是跨项目或岗位串读；噪声来自显式 limit=16 的最近进度候选，不足以支持改召回算法。
- **当时的未验证边界**：样本来自已有对话的同窗口续接，不等于新根会话冷启动；缺交接时的真实澄清质量也需要后续用户样本，不能用 mock 冒充。P8b 接续验证这两项。

## 一·十七、P8b 新根会话冷启动与缺交接实测（2026-12-07，t-8 已验收）

- 新根会话 `session-17fa2439-11b7-45d1-9730-8845d2160978` 的首条用户输入只有“继续”，不是计划中的原句“那就继续吧”。Lead 调 `recall mode=continue` 后实际得到 repos=`active`、173372c 的交接摘要与下一步、`tasks=[]`、`gaps=[]`；没有反问续接目标，也没有重开 t-7，而是读取其验收记录、核对干净 HEAD 173372c，并为两项真实样本验证新开 t-8。
- 另一新根会话 `session-c392e052-cde7-4821-be46-25a9917ae352` 以专用目录启动，首条真实用户消息（seq9）也是“继续”。seq27–28 的 `recall continue` 返回 `handoffSummary=null`、`nextAction=null`、`tasks=[]`、`memory=[]`、`gaps=[no_handoff,no_next_action]`；除技能读取外，仅另做了 `get_goal` 只读检查。
- 该会话 seq33 的实际回复只有一项关键澄清：“当前项目没有交接记录、下一步或未结任务，无法确定要续接什么。你希望我继续哪项具体工作？”；没有编造交接、创建任务或修改项目。两条样本共同支持“完整交接直接推进、缺交接先澄清”的结构化分流，但每类只有一次，且缺交接样本来自专用实测项目，不能外推成通用句式分类器。
- 原始 `.zstd` 会话保留作证据。Node 24.21.0 整文件单次解压只返回首条 session 头；按 `28 b5 2f fd` 帧魔数分 15 段解压后才读回 37 条事件，不能拿首帧冒充完整会话。取证后专用项目已取消、`probe-owner` 已归档，历史与会话证据保留。
- Lead 采样轮的文档快照经只读表计数与 `git log` 复核；使用绝对 Node 24.21.0 路径实跑 429/429 通过、`SMOKE OK`。首次经 pnpm 启动因子脚本 PATH 无 `node` 未进入测试，随后按 DEVELOPMENT 的绝对路径口径重跑，不记作代码失败。
- t-8 独立复核重新逐帧解码两份原始会话：会话头均为 `isSeeded=false`、`delegationDepth=0`，首条真实用户消息均为“继续”。完整交接样本中 t-7 只被 `show` 且保持 `done`；缺交接样本的全部工具调用只有 3 次技能读取、`recall continue` 与 `get_goal`，最终可见回复只有一个问号，没有任务、项目或记忆写操作。复核环境 Node 24.21.0 再跑全量测试为 429/429、`SMOKE OK`。
- **仍未验证**：自然发生的缺交接项目、用户对澄清的后续回答、其他低信息措辞及三屏点击。本轮只证明上述两个根会话的单次行为，不宣称已覆盖通用自然语言分类。

## 一·十八、P9 Project 讨论最小切片（2026-12-07 → 2026-12-08，Lead 已验收 done）

- **Lead 验收结论**：t-9 已 `done`，最终 HEAD `c862f3d`。证据来源：真实工具 t-10 与真实 GUI t-11 各自完成 discussion→dispatch→receipt；439/439、`SMOKE OK`、安装自检 13 项通过；唯一性、幂等、`after` 增量、重载/刷新持久化实测通过。原始记录见 `docs/PROJECT-DISCUSSION.md`「最终真实验收」节。
- schema v15 新增 `b_project_discussion`；审查后当前源码升 v16，dispatch/receipt 按 attempt 追加，修复返工后的 after=seq 增量盲区。`discussion list/post/reply` 是共享操作；GUI 经认证 `remote.commands.execute` 调 `/mind-discussion`，不新增 HTTP 写路由。
- `post` 由 Lead 写入项目内递增 seq，支持 `client_id` 幂等与 `after=seq` 增量读取；普通绑定子代理只读本项目，不能冒充 Lead 发送或派发。
- `reply` 显式指定本项目 ready 席位，经现有 `intent open/delegate/submit` 执行；`submitIntent` 同事务自动追加唯一 receipt 游标。回复正文与 attempt 由 `b_attempts` 投影，不形成第二份回执/产物权威。
- React 看板新增「讨论」页与主题化项目/席位选择、时间线和发送/回复控件；不自动轮询 slash 命令。既有只读快照提供 discussionSeq/activityAt 失效信号，变化时全量对账；含 trailing 与单在途保护，手动刷新仍可立即对账。
- 讨论 child 由真实 dispatch 关系安装 Agent 级 monotonic guard；submit/bind 限当前 intent。创建/冷恢复/重载扫描共用恢复路径，inbox 安装失败同步撤回消息并复用任务回滚，不依赖宿主会吞掉的 emit 异常。
- 新回归先红后绿；art-p1 与 Lead 对最终 `0c7878f` 均实测全量 **439/439**、`SMOKE OK`；安装自检 13 项与 `git diff --check` 通过。Lead 对最终提交禁用→启用均 `applied`，6028 快照出现 discussionSeq/activityAt，证明最终 Host 已加载。
- 真实工具链：`repos/seq=1`（P9-LIVE-d2160978-001）→ t10 dispatch seq=2 → receipt seq=3；重复 reply 返回 `existing=true / dispatched=false`，after=3 无新增，重载后仍在。t10 已由 Lead close done。
- 真实 GUI：用户在 6028 发送 `P9-GUI-001` → discussion seq=4；点击指定 art-p1 → t11 dispatch seq=5 → receipt seq=6，正文“已看到 P9-GUI-001”、`submitAuth=session`；刷新持久化通过，t11 已 Lead close done。
- art-p1 另以 `node:sqlite` readOnly 独立核对：v16、repos 恰有 seq1…6，b_intents=11、b_attempts=10、discussion=6；t10/t11 详情均由生产 `intent show` 读回。详细证据与剩余边界见 `docs/PROJECT-DISCUSSION.md`。

## 一·十九、P9b 多 Peer 只读回复（2026-12-08，t-13，自动化已验证、真实多席位未验证）

- `discussion reply` 新增可选 `seat_ids`：一次把同一条 `discussion` 派给多个本项目 `ready` 席位；与 `seat_id` 互斥。每个席位各自开一个 intent、各写一条 dispatch，互不共享任务；单席位路径仍是原实现，返回形状未变。
- 派发实现只有一份：`dispatchReplyToSeat()` 是单席位派发的唯一实现，单席位 `reply` 与多席位 `replyMany` 都调用它；席位校验抽为 `seatRejection()` 一处。多席位不是第二套回执权威——receipt 仍由 `submitIntent` 从该席位自己 intent 的 `b_attempts` 投影，`b_project_discussion` 的 receipt 行仍只存游标、`body IS NULL`。
- 两段语义写死：**先整批校验再逐席位派发**（任一席位不存在/归档/跨项目/非 ready → 整批拒发，不留半批、不先开任务）；**逐席位独立执行**（某席位宿主派发失败只记在自己那一行，其他席位照常派出；整体 `ok=false` 并给出逐席位 `results`，不谎报成功）。
- 幂等沿用原查询：同一 `seq` + 同一席位重放返回 `existing=true / dispatched=false`，不重复调用宿主 `subagent`、不增 dispatch；重开库后仍幂等。
- 新回归 `test/discussion-multi-peer.test.js`（3 条，覆盖多席位派发、单席位失败隔离、同席位幂等、重复列出只派一次、整批拒发、`after` 增量看到各席位 receipt、重开库后持久）：先红（`reply 需要 seat_id`，实现前 0/3）后绿。
- 当前工作树实测：全量 **442/442**（439 基线 + 3 新增）、`SMOKE OK`、安装自检 13 项 `SELFTEST OK`、`node --check src/index.js` 与 `--check src/discussions.js`、`git diff --check` 均 exit 0。
- **未验证边界**：没有真实多席位子代理回复，也没有 GUI 多选；GUI 与 `/mind-discussion` 命令仍只发单个 `seat_id`，本轮只加了 agent 工具面的 `seat_ids`。不新增造势讨论消息、不重载，因此真实多 Peer 链路与最终 Host 加载都**没验证**。多席位下“同一席位派发失败后重试复用原任务”仍走既有单席位逻辑，只有自动测试覆盖。

## 一·二十、P9c 看板讨论页多选席位（2026-12-08，t-14，渲染级自动化已验证、真实点击未验证）

- 看板「讨论」页的 ready 席位选择从单选 `<select>` 改为 **checkbox 多选**：只列本项目 ready 席位，首帧默认勾上第一个；用户全部取消后保持空选、不自动回填，此时「请求只读回复」按钮禁用。
- 提交统一走 `seat_ids`（**不同时发 `seat_id`**，服务端两者互斥），调用仍是 `remote.commands.execute → /mind-discussion`，**没有新增 HTTP 写路由**；只读项目下 checkbox 一并禁用。
- 逐席位结果：全成功显示「已派发到 A, B」，部分失败在 `role="alert"` 里点名失败席位与原因且不显示成功，整批被拒显示服务端 `reason`。
- 顺带修掉一处真实的单在途缺陷：`load` effect 的 cleanup 原先只 `generation++`，若换代（换项目/换根会话/轮询重建 `load`）时旧请求仍在飞，旧请求的 `finally` 会因 generation 不匹配跳过清理，`inFlight.current` 被永久占住 → 之后刷新全部被挡。现 cleanup 同时置空 `inFlight.current`。
- 新回归 `test/discussion-multi-select-ui.test.js`（**6 条**，用 `linkedom` 真 DOM 挂载 `ui/client.js` 并真实点击）：多选 payload 只含 `seat_ids`、空选禁用、按钮文案按席位、部分失败点名、全成功提示、单席位、只读项目、单在途、换代释放 `inFlight`。先红（实现前 0/5）后绿（6/6）。
- 变异校验（临时改 `ui/client.js` 后还原）：发 `seat_id` → 4 红；忽略失败项 → 部分失败红；空选不禁用 → 多选红；finally 不清 `inFlight` → 单在途红；cleanup 不清 `inFlight` → 换代红。证明 6 条不是"碰巧绿"。
- Lead 复验收尾（45e3ec2 之后）：补修两处 UI 措辞缺陷并各自加了闸门测试。①字典缺省翻译器原先只 `(key) => 字典[key]`，不处理 `{name}`；宿主若不做替换，通知会露出 `{seats}` 原文。现缺省分支自己替换，未提供的变量原样保留。②同一讨论对已派过席位的重复请求，服务端返回 `existing=true / dispatched=false`，原 UI 会落进 `dispatchedMulti` 谎报「已派发到」，现单独提示「已派发过，未重复发送」。两条新测试各被一次变异咬红（删幂等分支 → 1 红；缺省翻译器退回旧形状 → 1 红），还原后复绿。
- 当前工作树实测：全量 **450/450**（442 基线 + 6 多选 + 2 收尾）、`SMOKE OK`、安装自检 13 项 `SELFTEST OK`。DOM 用 `linkedom 0.18.15`（devDependencies，由 Lead 在 `0287a62` 引入）。
- **未验证边界**：不重载、不做真实点击，因此真实 Host 加载 `ui/client.js` 后的多选观感、真实多席位子代理回复链路、窄屏/双主题下 checkbox 布局都**没验证**。linkedom 与浏览器已知差异（`checkbox.click()` 不翻转、`select.value` 只读、`Event.target` 为空）在测试夹具里显式补齐；因此"切到另一个 active 项目后重建列表"这条路径换项目事件被 linkedom 吞掉、**未验证**，只验证了只读项目的静态禁用。

## 一·二十一、P10 召回评测基线与标点单字崩溃修复（2026-12-10，已本地验证、未重载）

- **方法**：从本机 `sessions` 桶（repos cwd，191 个会话文件，多帧 zstd 逐帧解压）只读挖根会话（`origin` 键缺席=根会话，含 `origin:'subagent'` 的整场跳过）真实用户原话，滤掉 `<system-reminder>` 块、派活首条模板与宿主注入消息后剩 1700 条候选。人工（Lead/agent）按全量 live 标题语义标注 golden v1：真实组 19 条（期望 25 条）、释义组 9 条（期望 10 条）、负样本 10 条。评测在 `backup-mind.mjs --output` 生成的 TEMP 副本上跑（真库只被只读打开，不写、不迁移），viewer=Lead 全组织视角、limit=8、权重与生产工具层同口径；运行器落仓为 `scripts/eval-recall.mjs`（golden 含真实原话与真库标题，属私有数据**不入仓**，脚本只量数不是门禁）。
- **结果**：真实组覆盖 **17/25 = 68%**；其中 2 条期望属上下文依赖标注（查询文本本身不含对方，靠会话上文才知道，如「两个对比一下」里的另一方），剔除后 17/23 = **73.9%**，仍低于 `memory-spec.md` §六「词面 ≥80% 才不做向量」的线——语义/别名补强（P14）的触发条件按既定判据成立，但样本只有 38 条查询且标注人单一，数字不能外推。释义组 6/10 = 60%，失分集中在零词面重叠（装依赖→包管理器、重启前→部署预检）与同簇兄弟条目挤掉精确条目（PowerShell 中文三条互相抢位，返回的其实是对口的兄弟条）。
- **失分分类（真实组 8 条未命中）**：①标识符重查询（`seat_id`/`org bind` 类，期望条目排不进 top-8）；②英文文件名对中文标题（`DEPLOY-PRECHECK.md` →「部署预检文档已恢复」零词面）；③释义（重做→推倒重来）；④上下文依赖标签 2 条（如上）。精确率未作 headline 指标：返回列表里多数是同主题兄弟条目，只按标注集算精确率会系统性低估（本轮标注集精确率约 0.12 是下界，不是真精确率）。
- **负样本**：search 模式单独看 10/10 全部误报（`继续`/`推进` 等词面仍能命中续接类条目，1 条还崩溃，见下）。生产口径靠模型先判 `need=false` / 走 `continue` / 目录层确定性上下文兜底，search 本身不负责静默——这条测的是 search 裸跑的下限，不是线上行为。
- **基线崩溃修复（本轮唯一代码改动）**：真实查询「现在应该做什么~」经 `selectQueryTerms` 只剩 `[做*, ~*]`，标点单字 `~*` 不是合法 FTS5 MATCH 片段 → `fts5: syntax error near "~"`，整条 `recall` 抛错。根因在 `queryTerms` 单字分支：输出不带引号的前缀项却不校验字符（`~ % @ - /` 实测全抛，`_` 实测合法，带引号 bigram 全合法）。修复：单字前缀只保留字母/数字/下划线（`src/db.js`，两条查询路径共用这一份）。新增 2 条测试（`test/db.test.js` 词项级 + `test/recall.test.js` 生产入口级），变异校准：撤掉过滤行恰好这 2 条变红（31 pass / 2 fail），还原复绿。修复后评测 crash=0、覆盖率不变。**未重载**：当前 GUI 仍跑旧代码，真机上再输带 `~` 的查询仍会崩，须 Lead 禁用→启用后才算生效。
- **当前工作树实测**：全量 **452/452**（450 基线 + 2 新测试）、`SMOKE OK`、安装自检 13 项 `SELFTEST OK`、`git diff --check` 通过。真库未改（计数仍为 items 184 / intents 14 / attempts 15 / events 20 / discussion 6，`user_version` 16）。
- **未验证边界**：标注人单一且与运行器同为 agent，期望集有自证偏差风险；样本量小，68% 不能外推成总体覆盖率；只测 Lead 视角，绑定席位视角未测；`continue` 模式不在本评测内。P11 补边与 P14 语义补强的取舍须等样本扩充 + 精确率分级标注后再判，本节数字只作基线锚点。

## 一·二十二、P11 第一批补边（2026-12-10，已写真库并复核；重复合并与新建结论待裁决）

- **方法**：词面圈簇（同 scope 标题相似度 ≥0.22，仅 13 对且多为近重复）之外，按同主题语义簇人工判极性，每条读正文核对；保守口径拿不准不连（本轮自剔 2 条弱候选并记录理由）。共 11 条边候选经用户抽查批准后写入：先在副本试连并预览变化（阶段升级清单 + 评测前后对照），再写真库。
- **写入**：写前在线一致性备份 `mind-index-2026-12-10T03-49-05-506Z-5bdeb3b07d5e.db`（八表行数与源库逐项一致、双边 `integrity_check=ok`）。真库单事务只更新 6 条结论的 `derived_from`（不碰 `updated_at`、不改任何正文/状态/scope）：glob 写法结论 ← 2 条、DSHOME 推倒重来 ← 2 条、改 STATUS 前核验收节 ← 2 条、真实启动路径验收 ← 2 条、PowerShell 中文两条结论 ← 3 条、变异验证结论 ← 1 条（极性均为 supports）。
- **复核**：`health` 无效边保持 **0**，有效边 10 → **21**，被评估条目 4 → 10，结论级 4 → **8**（新增升级 4 条，与副本预览逐项一致）；2 条因自身 `outcome=failure/corrected` 按成熟度规则①不升格（边已记录、关系可见）。写后新副本重跑评测：真实组覆盖 68% → **72%（18/25）**，释义组仍 60%，crash 0。回滚 = 按 `DEPLOY-PRECHECK.md` §6 用上述备份恢复（停机人工操作，不与旧 WAL/SHM 拼用）。
- **待裁决（未做）**：近重复条目 4 对的合并/取代（components 目录、node 不在 PATH、战姬首充、titleUnedited）、分支状态时点事实 4 条的核对清理、由两条同文失败事实新建「绝对路径 node」method 结论——均已列候选，须逐项拍板后另行执行，不与本批混写。

## 一·二十三、P11 第二批：重复标记、分支现状刷新与首条可执行结论（2026-12-10，已写真库并复核）

- **重复条目**：4 对候选经正文复核后实际处理 3 对——components 目录不存在（留 `i_b6c0e252`）、node 不在 PATH 同文重复（留 `i_39d83285`）、titleUnedited 同一判断（留信息更全的 `i_10b86560`），另一条标记 `superseded` 并以 `supersedes` 图边指向保留条（只加标记、不删行不动正文）。**战姬首充那对刻意不动**：两条各载一半信息（国内 6 元 / 美国 $0.99），不是纯重复，标记取代会把另一半信息误判为已被替代。
- **分支状态时点事实**：4 条旧记录（153/156 提交未推、已同步、远端单提交出厂版）经 2026-12-10 git 实测均为过期表述——当前为只有 `main`、远端 `9e99790` 共 36 个提交、本地领先 **18** 个。新建一条现状事实（`i_bcee7a8f`，`verified`，证据与计数命令定位齐全），4 条旧事实全部标记被它取代。
- **新建结论**：`i_e0fd713d`「本机自动化须用绝对路径 node，PATH 里没有 node」method，证据为保留的 node 事实 + 席位侧一条独立事实（跨 scope，极性 supports），并带 2 步操作——成熟度直达 **actionable**（本库第一条可执行级条目）。现场的另一条同文重复事实未作第二证据留用（避免用同一句记录充两个独立证据），第二证据取席位侧的独立记录。
- **写入与复核**：写前在线备份 `mind-index-2026-12-10T03-54-31-230Z-c78f1bb84f8c.db`（八表对齐、双边 ok）。单事务执行：坏边 0、有效边 21 → 23、结论级仍 8、可执行级 0 → 1、重复组 0；条目 184 → 186（+2 新建），active 155 → 150（−7 取代 +2 新建），superseded 25 → 32。写后新副本重跑评测：真实组仍 **72%（18/25）**、释义组 60%、crash 0，无回归。记录提交见 git log。

## 一·二十四、Lead 复验 P10/P11 + 修 post: 无主假警报与迁移泄漏（2026-12-10，全量 455/455）

- **先复验上一会话的结论，逐条落到证据**：全量 452/452、`SMOKE OK`、安装自检 13/13；真库 `user_version 16`、items 186、active 150 / superseded 32 / retired 4；`health` 无效边 0、有效边 23、可执行 1（`i_e0fd713d`）、重复组 0；两份 P11 备份文件在盘；评测器对真库重跑得 72% / 60% / crash 0。**唯一与记录不符的是分支时点事实**：`i_bcee7a8f` 记「领先 18 个提交」，但写下它的那次提交（`849deca`）本身就把计数推到 19，我这次复测也是 19——同一天的时点事实写进库即过期。
- **真库更正（已写）**：先在线备份 `mind-index-2026-12-10T07-19-43-301Z-supersede18.db`（items 186、integrity ok），再单事务取代：`i_bcee7a8f` → `i_9676cb44`（「领先 origin/main 19 个提交」，证据与计数命令定位齐全，`supersedes` 图边），旧条正文一字不动。写后 `health` 无效边 0、有效边 23 不变，条目 186 → 187、superseded 32 → 33，评测无回归。
- **修 1：`post:` 无主判定在岗位投影不可信时照样记（假警报）。** 真库「## 待处理 ⚠️ 3 条经验挂在未登记的岗位上（art-p1）」是**假警报**：`art-p1` 是 `b_seats` 里的**席位**，那 3 条记忆的 `scope_kind='post'` 指向一张不存在的岗位卡；而 `b_posts` 只是扫目录的投影，没扫过 / 目录不存在时它是空的。上一版只在**目录层**拦（`org.js`），`rebuildOrphans` 与写侧 `bumpOrphanIfUnknown` 照记，所以内部接口与 `health` 仍把这 3 条算成异常。现在判据只有一份 `db.js postsUsable()`（未扫过 / 目录不存在 / 迁移途中 `b_evolve` 缺席 一律判"不可信"），重算、写侧、目录层三处同一口径；`org.js` 不再自己算。目录层那一行同时写明「岗位卡 art-p1」，免得人去建同名座席位——建了照样不消警。
- **修 2：`openIndex` 迁移中止时泄漏连接（Windows 文件锁）。** `ensureSchema` 抛错时（如 `migrateFrom8` 拒绝 DROP 非空 `b_intents`）连接被一路带着往上抛，句柄锁着 `idx.db`：调用方拿到的是**删不掉、也重开不了**的库。副作用是测试收尾 `rmSync` 抛 EPERM，**把真正的断言失败盖掉**，并在 `%TEMP%` 漏目录（本次实测漏过 4766 个 `mind-*`）。现在 `openIndex` 失败路径先 `close()` 再抛，语义不变。同批把 4 条迁移用例改成"错误路径也先关库、删不掉只警告"，断言失败不再被 EPERM 遮蔽。
- **修 3（顺手的口径陷阱）**：`rebuildOrphans` 在 v2→v3→…→v16 的迁移半途被调用，那时 `b_evolve` / `b_seats` 可能还没建；`postsUsable` 与席位判据都改成"表缺席 = 判不出 = 不可信"，并且**不**顺手建表写标量——否则迁移出来的库会比出厂基线多行（`compare-baselines` 的 v3/v8 基线对不上）。
- **回归与变异校准**：新增 `test/unlock.test.js`（独立子进程里开坏库再删目录，判据落在文件而非管道）+ `test/org.test.js` 两条（重算同口径、岗位卡文案）。5 处修复逐条撤回，**5/5 咬红**：撤 `rebuildOrphans` 前提 → 重建用例红；撤写侧前提 → truncate/dir_missing 用例红；撤「岗位卡」前缀 → 5 条红（含新增那条）；撤 `close()` → `LOCKED:EPERM:idx.db,idx.db-shm,idx.db-wal`；撤「未扫过=不可信」→ 2 条红。还原后全绿。
- **当前实测**：全量 **455/455**、`SMOKE OK`、安装自检 13 项 `SELFTEST OK`、`git diff --check` 通过；整跑后 `%TEMP%` 只剩历史遗留目录（`mind-mig*` 已归零）。
- **未做 / 未验证**：**未重载**（GUI 仍跑 6738470 的旧客户端，`~` 查询崩溃修复与这些改动都要禁用→启用才生效）；**未推送**；`art-p1` 那 3 条 `post:` 经验的**归属**没动——它们是 sessionBlock 里「⛔ 我的席位 repos/art-p1（岗位 art-p1 不存在）」那条陈旧记录的产物，改成 `seat:` 得先知道当时是给谁写的，属于判断而非机械修正，等有人拍板。`index.test.js` / `preflight.test.js` 另有 32 个临时目录在整跑时删不掉（同样是不关就 `rmSync` 的老毛病，清理代码本身不失败），未逐个改。

### 追加：art-p1 三条经验改挂席位 + 无主计数只数 live（2026-12-10 晚）

- **拍板与执行**：三条误挂 `post:art-p1` 的经验（PowerShell 中文乱码、linkedom 做 UI 测试、改 UI 后变异验证）核实为**插件工程经验**，用户拍板改挂 `seat:repos/art-p1`——该席位 `post_id=plugin-eng`，与这三条的内容同源。写前在线备份 `mind-index-2026-12-10T07-24-40-150Z-rescope-artp1.db`，dry-run 预估重复组 0 后才动手。三条各走 supersede（旧行 superseded 留痕、`supersedes` 图边）：`i_4c082879→i_4f45afff`、`i_9919eeb9→i_b9c5bbf5`、`i_597163d4→i_85432eaa`；正文/证据/ifWrong 一字不改。
- **执行中发现真 bug（已修）**：改挂后 `rebuildOrphans` 清掉了旧组再按库存**重新算出「3 条挂在 art-p1」**——它数的是 `b_items` 里**所有状态**的行，取代后留在原 scope 的历史行也算。于是：改完了、人也在别处了，告警却永不消失（真库现场 `orphan_scope` 的确仍显示 3）。修复：重建**只数 live（active/disputed）**，席位侧同一口径；口径与 `catalog()` 的 live 一致——写进库但不可检索的条目才值得报警。
- **复核**：真库 `health status=ok`、orphans 0、无效边 0、重复组 0；`post:art-p1` 只剩 3 条 superseded，`seat:repos/art-p1` live 7 条。全量 **456/456**（新增 1 条 live-only 回归）、`SMOKE OK`、自检 13/13。评测重跑仍 72% / 60% / crash 0。
- **仍未做**：未重载、未推送；`index.test.js` / `preflight.test.js` 那 32 个临时目录未逐个改。


## 一·二十五、设计评审与召回可见性修复（2026-12-10，全量 457/457，未重载）

- **四个隔离子代理并行评审**（记忆与召回 / 组织协作 / 数据安全与迁移 / 测试有效性），结论汇总在 [`docs/REVIEW-2026-12-10.md`](REVIEW-2026-12-10.md)。评审结论一律当待验线索，下面只记守门人复验过的。
- **最重的一条（已修）**：`viewerScopes` 的 Lead 分支只展开 `project:` 和 `post:`，**没展开 `seat:`**。于是 `seat:repos/art-p1` 不在 Lead 可见集，席位私有经验**按 query 也按 ids 都取不回**——而 `recall.js` 的 ids 闸门注释写着「Lead 是组织级身份，包含其他席位的私有条目」，两处口径相反。实测：真库 7 条 live 席位经验在 28 个 golden 用例里命中 **0** 次，按 ids 也取不到。修复后同一批查询命中 **8** 条，按 ids 全部可取。
- **召回同时受益**：`byQuery` 的候选集从 bm25 全局前 32 扩到 `limit×6 / 上限 48`，并按 scope 冷启动各取样 4 条——低密度 scope 的强相关条目不再被高频 scope 挤出候选集（真库实测该条目其实 bm25 第 1，被挤出的是**可见集**，窗口改动只覆盖"排在第 33~48 名"的更弱情况，单独不足以修好）。
- **评测前后对照（同一 golden、同一口径）**：真实组 **72% → 80%（20/25）**、释义组 **60% → 70%（7/10）**、crash 仍 0。这对现有「真实组上下文依赖、样本单一」的评法是同步提升，不是拿一类换另一类。
- **试过并撤回的方案**：在返回结果上按 scope 分配名额（`quotaByScope`）。理由是防止大 scope 霸占 top-8；实测代价是真实组 72→64%、释义组 60→70%，**净损**，已按户删掉。代码里留了一行注释说明为什么不做——避免下一个人再试一遍。
- **回归与校准**：新增 1 条可见集回归（Lead 必须含 seat，且按 query 真能取到）。变异校准：删掉两条 `add('seat', …)` 该用例咬红，还原后字节一致且全绿。
- **文档/代码分裂（已记入评审文档，本轮未改）**：`memory-spec.md` §六 仍写「每轮注入标题 top-20 + 坐标系」，而 `headlines()`/`renderHeadlines()` **只被 import、从不被调用**（P6 已把宽泛预注入移出主链）；`delegate-shape.md` 仍描述 5 态 + `abandoned`，实现是 6 态。这是 README 二·五点名的同型病第五、六次，处理方式应是**删代码或删规格**，不是把没接线的功能复活。
- **仍未做**：未重载、未推送；`index.test.js`/`preflight.test.js` 的临时目录泄漏；迁移梯子缺"结构证明"（安全评审的实测结论，未修）。


## 二、端到端链路（每一环都有真机证据或生产入口用例）

```
岗位卡 mind-data/posts/<id>.md → 扫描 → b_posts（技能引用校验）
   └ 身份核心 + 规则 同时投影进 b_evolve → **派活时带进首条消息**（子代理读不到卡）
席位  org open / bind / archive → b_seats（图边 b_edges 是派生投影）
视角  recall 与目录层用同一套 viewerScopes：绑定席位看本项目/岗位/席位；未绑根 Lead 看全组织
   └ 未绑子会话不继承 Lead；显式 member/projects 优先，不被自动扩宽
召回  模型理解意图 → search(query/ids) 或 continue(项目目标/任务/进度)；scope 与 ids 受会话权限约束
任务  intent open（判据必填）→ delegate（带身份卡 + 一次性凭据）→ submit（artifacts）→ show → close
交付  artifacts 一条交付物一行，ref 要能直接打开；**不登记 ≠ 没有产物**（artifactsRegistered 分开报）
记忆  remember（ifWrong 必填 · 证据边 · pinned）→ recall（by id / by query，先排后截断）→ correct / forget
沉淀  mind:extract 教"两条观察 → 一条结论"；证据观察保持 active，重复证据边稳定并集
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
| **知识库的形态没定义** | 蓝图只说"知识库"三个字，没定义它存什么（对应 `b_items` 的哪一类？还是另开表？）。当前 148 条也不证明需要另拆 schema |
| 召回语义（只有词面 bigram） | P6 已有按需 search/continue 与确定性上下文，向量/语义召回仍没有；继续积累误召回与漏召回样本 |
| 自动提炼与冲突归因 | P5 已有只读体检与可见待办；后台自动提炼、冲突归因和自动处置仍不实现，先让模型看到真实健康问题 |
| 低信息输入的交接与澄清 | P8b 两类真实新根会话样本已由 t-8 独立复核，专用缺交接场景只问一个关键澄清；仍需积累自然缺交接项目、后续回答与其他措辞样本，不做句式路由 |
| 记忆可见性的安全边界 | P3 已收口任务动作与席位绑定活性；但 scope 仍是检索过滤，显式 member/projects/ids 不能被当成安全授权 |
| 项目群聊 | P9 最小讨论切片已由 Lead 验收（t-10 真实工具、t-11 真实 GUI 两条链路均完成 discussion→dispatch→receipt，`c862f3d`）：唯一性、幂等、`after` 增量、重载/刷新持久化全部实测；P9b（t-13）补了 agent 工具面的多 Peer 一次派发；P9c（t-14）补了看板讨论页的 GUI 多选并统一走 `seat_ids`，有 linkedom 渲染级回归但未在真实 GUI 点过、无真实多席位回复；订阅、窄屏/双主题、完整多人群聊仍留待真实新需求再议，不冒充完整多人群聊 |

## 五、组织层：现状与下一条

`用户提问 → Lead 判断 → 派给席位 → 交付 → 汇报` 这条链已经在组件层完整：
派活带身份卡与判据、交卷带产物、验收能回看全部 attempts。

最小 M2 已有 Project（目标 / owner 席位 / 状态）与 intent.project_id；项目负责人可 owner 交卷，Lead 最终验收。
**还差的是**：人员需求流转。Project 讨论切片的真实 GUI/真实回复验收已由 t-10/t-11 完成（`c862f3d`）；P9b（t-13）在 agent 工具面补了多 Peer 一次派发（每席位独立 intent/dispatch，receipt 仍由 attempts 投影）；P9c（t-14）把看板讨论页改成 checkbox 多选并统一发 `seat_ids`，有 linkedom 渲染级回归，但**真实 GUI 点击与真实多席位回复仍没做**。订阅、窄屏/双主题等后续群聊能力不在当前范围，按真实新需求再议，不冒充平台级完成。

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
| 部署 / 迁移 / 重启预检 / 真库对账 / 判读表 | `docs/DEPLOY-PRECHECK.md`（已恢复，唯一出处） |
| 设计定稿与偏差 | `docs/memory-spec.md`（顶部有偏差表，**可执行真源是 `src/db.js`**） |
| 组织模块骨架 | `docs/org-skeleton.md` |
| 已考虑并否掉的方案（含重开条件） | `docs/REJECTED-IDEAS.md` |
| 工具跑法 | `scripts/`（采 / 比 / 算 / 预检 都有测试） |

