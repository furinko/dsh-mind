# 项目群聊房间方案与实现契约（「心智空间 · 群聊」）

Updated: 2026-12-29

> **当前实现**支持点名 Lead、跨主会话回看、群内确认、正式派单、分轮交付与群内验收。打回后由本人确认返工。自动验收与工单自动故障恢复尚未实现。验证范围见 [STATUS.md](STATUS.md)。
> 本文只记已拍板的目标、契约、边界和默认参数，不写真库计数、本机路径或个人数据。旧 P9 切片契约与验收记录归档在 [PROJECT-DISCUSSION.md](PROJECT-DISCUSSION.md)（历史档案）。

## 1. 目标与核心原则

把「讨论」从工单状态流水账改成**项目群聊房间**：

1. **一条时间线、发言只有一份正文**：用户与席位的话都是 `b_project_discussion` 里的消息行，不挂 `done`/`submitted` 工单徽标。席位发言由后端在子会话回合结束时自动写回（按事件幂等键去重），模型**不调发帖/交卷工具**。
2. **聊天与干活分层**：
   - 发言会话保留只读文件与技能工具，另允许查组织和本项目的共享资料、用 `discussion propose` 提出任务。拒绝写文件、shell、写记忆、调用 `intent` 或 `org`。
   - 用户确认后另走普通工单。执行会话独立绑定实际席位，投递与交付沿用 `delegateIntent` 和 `submitIntent`。
3. **不随机挑人、不伪造流式**：不做概率冒泡；正在说的回合显示「发言中」占位泡与本地计时，交卷落库后占位消失、正式气泡出现。`pass`、错误、取消、`event` 提示**绝不进入其他成员的上下文**。
4. **权限与身份恒定，模型与化身可变**：`seat_id`、岗位卡规则、权限边界稳定；席位持久群会话 id 存在 `b_group_members.session_id`（**绝不放 `b_seats.session_id`**，后者会被 `agent/disposed` 清掉）。人设是当前模型的「化身皮相」，不能覆盖岗位职责、权限和证据要求。
5. **电子洁癖与单一实现**：所有讨论入口（GUI 认证 HTTP、`discussion` agent 工具、`/mind-discussion` 兼容命令）统一走 `src/discussions.js` 门面 → 同一个 `env.roomService`（`src/room.js`）。旧 P9 的 `dispatchReplyToSeat`/`replyMany` 已删除，不留两套派单实现；数据库 `b_project_discussion` 只追加新消息行、不 UPDATE 改写历史。

### 选群与未发送的消息

群聊页在当前窗口的 `sessionStorage` 里只保存上次成功打开的项目标识。项目不在最新列表时，按原来的进行中项目优先规则选择。窗口存储不可用时，只在当前客户端实例里记住选择。

正文、引用和点名暂存在心智空间的内存中，按项目与根会话隔离。切换页签可恢复草稿，关闭心智空间后释放。加载对应项目和窗口的视图后才可发送。同一份草稿首次发送时分配 `client_id`，响应不明时可用原编号重试。迟到的成功响应只清当时提交的草稿。群操作等待 30 秒，确认派单和返工可等 3 分钟。超时解除界面锁，请先核对最新卡片，后台可能已完成操作。

### Lead、群成员与工单如何接续

1. 用户在成员栏点 Lead，或输入 `@Lead`、`@Astra` 或当前 Lead 昵称。Lead 的群内身份保存在项目下，沿用选中根窗口的模型和人设。它不占用执行席位，默认接话、全员回应和成员互相点名都不会自动把它叫来。 花名册预留 Lead、Astra 和当前窗口的 Lead 昵称。其他成员重名时按序号区分。输入框选出的显示名优先于其他成员的人设别名，手动勾选直接使用席位编号。
2. 根窗口只收到最多三个近期群的项目标识与消息序号。需要接续时，调用 `discussion list`，用 `seq` 读指定消息和直接引用，或用 `limit` 取最近几条。根模型用 `discussion post` 公开发言时显示为 Lead。群内发言不会自动收到私聊正文。共享记忆的边界见[范围规则](scope-policy.md)。
3. 直接回应用户时，模型按本条请求判断是否需要实际修改。普通成员只能提议自己接手，Lead 可指定本项目的真实执行席位。自动接力、收尾和已结束项目不能提议。每条用户消息对同一席位只保留一条提议。 重提时返回 `created:false` 和未覆盖原卡的说明。
4. 用户核对卡片上的执行成员、任务、范围、验收和当前目录。在认证看板点「确认执行」或「暂不执行」。拒绝后原卡显示「已拒绝」，不再显示确认按钮，不创建工单。确认会重新检查根窗口、目录、项目状态、实际岗位、技能和占用情况，按数据库中的原卡开单。不同席位可以同时工作。同席有执行中任务时，本入口拒绝继续派发。宿主负责实际文件权限，改动范围是工单约束，未建立逐路径沙箱或文件冲突锁。
5. 由用户确认的原卡记录执行席位和岗位。派发前、审批后都复查。通用工单工具和看板重试同样受原席位、项目状态和占用检查约束。若宿主拒派，原单留在待派发，核对后点「重派原工单」。若审批被重载打断，只有能确定尚未启动的工单才回到待派发。停止群发言只影响群聊队列。
6. 确认卡分别显示执行成员、工作目录和交付位置。主窗口提供工作目录和宿主权限。多个窗口同时保留时暂停群聊操作，指定窗口离线时不改选其他空闲窗口。主会话仍可按需读取群记录、通过工单入口验收。

### 群内验收与返工

提议卡显示工单当前状态、审批进度、执行异常及返工入口。每张回执只显示当轮交付、产物引用和结论。群顶部的「待验收」跳到最新回执，「待返工」跳到原提议卡。返工只认最新一轮的打回意见，后来的状态变化不会覆盖旧回执。

| 本人操作 | 工单变化 | 是否派发执行模型 |
|---|---|---|
| 验收通过 → 确认通过 | `submitted → done`，可写核对依据 | 否 |
| 打回 → 确认打回 | `submitted → rejected`，必填改好标准，最多 500 字 | 否 |
| 安排返工 → 确认返工 | 检查原执行会话已停稳、原成员可用、工作目录与预览相同，再走 `rejected → open → delegated` | 是，沿用原工单与原席位，创建独立执行会话 |
| 重试返工 → 确认返工 | 启动失败留在 `open`，从原提议卡复核最近打回的回执再操作 | 是，沿用原轮次和席位 |

执行会话只收到本次所需的工单、原请求及直接引用、最近一次打回意见和有限的上轮产物引用。仅补证据时，提示执行者只读复验原产物。文件操作仍受宿主权限控制。若执行结束却没有正式交卷，请到「近况」检查原单后决定是否退回重派。

验收、打回、重新打开和退回重派须确认执行会话已停止。取消时可先请求中断，仍忙或无法确认就保留原状态。群内验收和返工还要核对项目、提议标识、工单号、回执序号、轮次及当下状态。旧窗口的迟到操作不能处理下一轮。

验收和打回复用 `closeIntent`。结论、意见、时间和操作窗口写入该轮 `b_attempts`，不会另发群消息。打回意见与产物引用在本人看板显示，普通 `discussion list` 不带这些字段。工作事件仍按[岗位经验](LEARNING.md)设置整理。打回使来源经验进入待复核状态，后续交付通过只认新一轮。

### 群聊工单的收件人

`decision` 把原提议关联到工单，确定回执所属项目。群派单使用 `src/host/group-dispatch.js`。先按当前 Agent 的作用域核对官方 `subagent` 工具和独立执行配置，经宿主 `ToolExecutionPipeline` 执行策略、审批、工具守卫和结果钩子。批准后才以 `subagents.startActivation` 的 `delivery=caller` 启动，沿用宿主的预设、深度限制和模型选择权限。工具缺失、配置有歧义或审批期间更换时拒派。首次派单、重试和返工共用这条路径。普通派单仍由 `src/host/delegate.js` 处理。

启动前先登记本轮 `child_session_id` 和 `b_channel_runs`。插件重载后，`delegated` 和 `submitted` 群单的所有已登记执行会话继续受守卫约束。只有当前执行中会话可用获准的工作工具、绑定本单、报告进度和交卷。已交卷或被替换的会话不能继续操作。守卫不开放私信、打断、二次派发或 `subagent_fork`。工单离开受管状态后，历史记录不再限制普通会话。

只有 `intent submit` 产生群内交付。登记执行会话后，只接受本轮执行会话交卷，旧会话关联的席位或负责人身份不能代交。工作会话的末条回复、内部诊断和进度私信都不会作为群发言发布。交付后等待验收。若执行结束仍未交卷，原单记录异常，迟到的结束通知不能改写下一轮状态。 异常提示使用工作状态与错误类别，内部错误原文不进群。

## 2. 默认参数（标注落地阶段）

| 参数 / 决策 | 当前默认 | 落地阶段 |
|---|---|---|
| 谁接话（没人 `@` 时） | `adminSeatId`（默认项目 owner）接话并可用 `@` 接力；用户显式 `@`（结构化 `seat_ids` 或正文 `@别名`）只叫被点的 | 阶段 1 已实现 |
| `reply_mode` / `max_hops` | `'admin'`（可切 `'all'`）/ **`4`**（允许 1–12）。`max_hops` 只计 **AI 互相接力**产生的跳数，用户显式点名首轮保证叫到不被截断；到顶由最后发言者做一次禁 `@` 短收口（最多一次） | 阶段 1 已实现 |
| 单批同席自动出场上限 | AI 自动接力中同一席位最多 **2** 次（显式首轮不计） | 阶段 1 已实现 |
| `@` 解析 | 已知别名最长匹配（当前显示名、`seat_id`、唯一岗位名、人设别名）：中文别名后可直接接汉字；英文别名后不接字母数字；排除自 `@`；**幻觉/未命中 `@` 落一条灰字 `event` 提示**，不静默丢 | 阶段 1 已实现 |
| `[PASS]` | 落 `kind='pass'` 行，UI 居中浅灰「某某 没有补充」，不进他人上下文、不触发接力 | 阶段 1 已实现 |
| 用户插话与停止 | 插话：**当前回合不打断让它说完**，未开始的旧自动队列作废，用户新消息批次优先入队（连续多条各自落库消息，按序在队首）。「停止」立即 `interrupt` 在途会话并清队列，落一条「已停止」事件，`aborted` 轮不写正文 | 阶段 1 已实现 |
| 群公告 `notice` | `b_group_rooms.notice` 可读写；留空时显示项目 `goal`（不复制进设置表） | 阶段 1 已实现 |
| 人设模式 `persona_mode` 与挂载 | **`medium`**（可切 `light` / `off`）。**预设卡可出厂但默认零挂载**：出厂 `modelRules: []`、`seatBindings: {}`、Lead 人设关闭，全部成员落 `general`（昵称用岗位名、不注入风格）。用户在「心智空间 → 设置」自行挂到模型（按模型关键词规则）或挂到席位，或在群成员卡临时锁定卡 / `'general'`；`off` 不注入风格与备注 | 阶段 1 已实现 |
| 成员模型顶班 `modelOverride` | 成员设置里可填 `{ provider, model }`（或 `null` 清除）：首回合经 `startActivation` `agentOptions` 传入，续聊前按需 `selectModel`（内存缓存已应用值，切换才调） | 阶段 1 已实现 |
| 发言权限 `write_mode` | 固定 `readonly`。群内提议在本人点确认后创建普通工单 | 已实现 |
| 工单状态与验收 | 提议卡跟踪 `b_intents`，回执跟踪各轮 `b_attempts`。本人可在群里验收、打回和确认返工 | 自动验收未实现 |
| 工单自动故障恢复三梯队与白名单候选池 / 冷却 | 手动版已在阶段 0 落地（`intent requeue` 与总览「退回重派」）；自动三层恢复梯、用户白名单候选池（不试未列模型）、10 分钟冷却表、`recovery_mode`（默认 `safe`）与写风险判定留阶段 2（用户手动停止绝不自动重试） | 阶段 0 手动部分已实现；自动部分阶段 2 |

## 3. 存储契约

群聊时间线沿用原结构。v30 在工单侧增加[岗位经验](LEARNING.md)记录。只有本机用户明确引用某次交付回执时，才会把反馈关联到原单原轮。普通发言和 Lead、成员的自动回复不进入该流程，经验整理也不向群聊或主会话发消息。

群提议确认前可以把**附带推荐**切到**仅主动查阅**。选择随确认记录保留，同一工单重派和返工仍然生效，不影响成员绑定后主动检索。交付回执使用提议时的执行昵称。成员归档后，旧回执和引用只从同群、同席位的原提议补回缺失的昵称，找不到时保留席位标识。

提议以 `proposal` 保存执行席位、标题、范围和验收快照。本人操作时追加 `decision`，用 `in_reply_to_seq` 指向原提议，按项目和提议序号去重，同时记录操作窗口与时间。确认记录和普通工单在同一事务写入，确认记录含工单 id，拒绝记录不含。群列表将决策投影回原卡。超过最近 200 条仍保留待操作卡片与对应的用户原话。新工单的 `receipt` 标记为 `channelWork`，按工单与交付轮次去重。

v32 的 `b_channel_runs` 按执行会话编号关联工单，保留重派前各轮的身份。旧库只能补录仍处于执行或待验收状态的当前指针，无法从历史回执恢复已被覆盖的会话编号。

- `b_project_discussion`（主键 `(project_id, seq)` 不变）：新增 `author_name TEXT`、`meta TEXT`（JSON 展示快照 `{ personaId, color, avatarKind, avatarUrl, postLabel, modelLabel }`，历史气泡用当时快照，改人设不回写）。
  - 新 `kind`：`'message'`（`body` 存发言原文；`seat_id` 为空为用户发言、`author_name='你'`，非空为成员发言）、`'pass'`（`body` 为 NULL）、`'event'`（`body` 为系统灰字提示）。
  - 旧 `discussion` 行在视图里兼容映射为用户气泡；旧 `dispatch`/`receipt` 行不在群聊渲染（历史账本仍可在总览/`b_attempts` 查）。
  - `dedup_key` 沿用部分唯一索引 `(project_id, kind, dedup_key)`：用户消息用 `['client', clientId]`，成员回合用 `['room-turn', sessionId, eventSeq]`（事件序号唯一，重放返回 `created:false` 直接忽略、不重复触发接力）。
  - `store` 层保留 `listDiscussionEntries(db, { projectId, after, limit })` 的 `after` 严格增量游标。UI 的 `discussion_list` 返回最近 200 条、未决提议及原话、尚待处理的最新回执及原提议和真实最大 `lastSeq`。即使消息序号没有增加，验收结论也随下一次读取更新。
- `b_group_members`（PK `(project_id, seat_id)`，索引 `b_group_members_session(session_id)`）：`session_id`（**仅 `startSession` 被宿主受理后才落库**，首包前用内存 `sessionIndex` 保证 guard/受管识别立即生效，避免失败留下续不上的幽灵 id）、`last_seen_seq`（只前进，只推进到实际注入的最后一条 `seq`）、`persona_override`、`display_name_override`、`persona_note`、`model_override`（JSON）、`enabled`（是否允许被 AI 接力拉起；用户显式 `seat_ids` 仍可指定）。
- `b_group_rooms`（PK `project_id`）：`admin_seat_id`、`reply_mode`、`max_hops`、`persona_mode`、`notice`、`write_mode`。
- 简报指纹 `briefStamps` 保存在内存。简报变化或插件重启后重新发一次。备份范围和核对步骤见 [DEPLOY-PRECHECK.md](DEPLOY-PRECHECK.md)。

## 4. 宿主会话、事件与防伪造边界（阶段 0.5 真机 spike 已验证）

宿主对旧会话明确返回 `NOT_RESUMABLE` 时，丢弃旧指针并按原成员身份重建一次，保留成员设置、群记录和未决提议。超时或中断不重发。

群聊卡片只接受认证用户的看板动作。`discussion_confirm` 和 `discussion_dismiss` 对应原提议，`discussion_review` 和 `discussion_rework` 对应具体回执。服务端逐项核对在线根窗口、项目、消息序号、提议标识、工单与交付轮次，返工还会核对预览时的状态和目录。技能复验后再次检查，拒绝旧卡重放、跨群和重复操作。模型工具、兼容命令、普通文本和引用均不能替用户点击群内按钮。

续聊取最近 30 条未读的他人发言。首次创建或丢弃会话后重建时，取最近 30 条有效发言，包括成员自己的历史答复。指定回复的消息及其直接引用即使已读、超窗或由本人发出，也会按当前项目和序号单独补齐。相同序号只发一次，保留当时署名，正文沿用清洗与长度限制。补读旧消息不会回退游标。系统事件、提议和工单回执不进入常规发言列表。明确引用本群提议或群聊工单回执时，会单独补入该卡片的摘要。

实现集中在 `src/host/group-bridge.js`（所有宿主形状封装在 `src/host/` 内，经 `createGroupBridgeFromHost(host)` 接入；`room.js` 只见领域参数与回调，不见 `ctx`/`agent`/`inbox` 对象）：

- 首回合 `subagents.startActivation({ provider:'spawn', childId, delivery:'caller', prompt:[{type:'text',text}], agentOptions? })`：指定 `childId`，首回合不往 Lead 发 `subagent-settled`；`act.result` 归一为恒 resolve `{ text, stopReason, diagnostic }`（仅作错误兜底，正常正文统一由 `turn/end` 单点写回，绝不双写）。
- 续聊 `subagents.prompt({ childSessionId, delivery:'queue', content, requestId }, signal)`：干净 `source:{kind:'user'}`，不依赖发起窗口 `sender`。
- **撤回群内通知**。冷恢复的群聊子会话结束时，宿主可能向父会话发送 `subagent-settled`。在 `agent/inbox/inserted` 同步窗口内核实受管发送者和消息类型，只用 `inbox.remove(message.id)` 撤回这一条。缺少精确撤回能力时跳过，绝不清空队列。
- **防止主会话空回复**。撤回成功后，宿主仍可能同步打开一轮，并在首步追加运行环境、工具模式和时间信息。仅对原本空闲、撤回后队列为空的根会话，按同一会话实例、代理句柄和同步 `turn/start` 绑定本轮。`agent/pre-step` 先等待其他插件完成检查。若首步没有领取消息、两个队列仍为空，且最终只剩 `runtime-context`、`ptc-mode`、`time-context`、`skill-catalog` 或 `agent-instructions`，则返回空消息列表。宿主可留下 `turn/start` 与 `turn/end`，无需进入模型。已有任务、真实输入、未知来源、拒绝或取消均按宿主原决定处理。
- 正文捕获：按子会话维护缓冲，`turn/start` 重置为空，非空 `assistant/message` 更新；`turn/end` 按 `event.seq` 高水位去重后回调（带 `model/selection` 最近模型标签）。只有 `reasonKind==='completed'` 才写发言正文；落库正文保留原文，**拼给其他模型 prompt 的快照文本才经 `cleanPromptText` 清洗**（形似标签 `<...>` 换全角 `＜…＞`、去零宽字符，普通 `a < b` 不变），防伪造 `<system-reminder>`。
- Guard 按 **agent 对象 `WeakSet`** 去重，在 `agent/created` 与 `agent/inbox/inserted` 里给每个新句柄重装（`tools.guard` 在 `agent.ctx` 上，冷恢复换新句柄必须重装）；`installGuard` 抛错时立刻 `inbox.remove` 撤回当前消息防裸跑并回调 `onGuardError`。
- 换模型用 `subagents.selectModel(childId, model, { kind:'user' }, signal)`（同 `childId` 切模型不丢对话记忆，已实测）；停止用 `subagents.interrupt(childId, { kind:'user' })`（实测约 19ms 终止）。`cwd` 默认继承父会话目录（遵守宿主约束）。

## 5. 人设与防影响工作护栏

- 三层解耦：岗位卡与只读 guard（最高优先）> 人设风格段（只写气质口吻）> 显示昵称。简报明确写「风格设定绝不改变岗位职责、权限与事实证据要求」与「只吸收同伴观点，不模仿口癖」。
- **预设可出厂，默认不挂载**（`src/persona-presets.js`）：出厂内置 11 张 ZipZipPipe 立绘角色预设卡 + 4 张通用气质预设卡（含昵称、别名、`color`、`avatarKind`、`shortStyle`、`stylePrompt`、`suggestedMatch` 推荐模型词与出处说明），但 **`suggestedMatch` 仅供设置页「按推荐模型一键挂载」按钮使用，人设解析器从不读取它**。持久化默认（`src/persona-settings.js` 的 `DEFAULT_PERSONA_SETTINGS`）恒为 `modelRules: []`、`seatBindings: {}`、`leadPersona.enabled: false`、`userCards: []`。
- **人设设置服务与存储**（`src/persona-settings.js`，`b_mind_settings` 按键持久化和缓存。成员经验分享开关沿用 `learning.v1` 键，备份清单见[部署预检](DEPLOY-PRECHECK.md)）
  - **群聊人设解析优先级**：群成员手动锁（`b_group_members.persona_override`，含 `'general'`）> **席位绑定**（`seatBindings[seatId]`：钉在具体席位上，换模型顶班也不变人设）> **模型规则**（`modelRules`：`[{ keyword, personaId }]`，按数组顺序对 `${provider}/${model}` 做大小写不敏感子串匹配，命中当前实际运行模型）> `'general'`。`resolveMemberStyle` 只负责按解析出的卡与浓度输出风格段。
  - **用户自建卡与卡编辑**：设置页可新建/编辑/删除自建卡（持久化于 `userCards`，`id` 不能与内置预设或 `'general'` 冲突）、把内置预设「复制为我的卡」再改文案。删除自建卡会自动清理 `modelRules`、`seatBindings`、`leadPersona.personaId`、`cardAvatarOverrides` 以及 `b_group_members.persona_override` 中对它的全部引用。内置预设本身只读不可删改。支持设置页导入 JSON 卡包（数组 / `{ personas }` / 单卡对象）与导出 JSON 备份。
  - **岗位卡 vs 人设卡冲突护栏**：
    1. 身份与权限：岗位身份核心与 `rules` 写在简报最前并声明最高优先，人设昵称定义为「群内花名」（叫花名或岗位名都是叫你）；风格块外层明示「只影响口吻，绝不改变岗位职责、权限与事实证据要求」；
    2. 输出格式与工具正文：Lead 人设段固定带豁免规则——工具调用、派发/修改工单（intent/commission/work_plan）、写代码与文档正文、验收裁决与 JSON 输出一律用规范写法，绝不夹带口癖或花名；群聊房间浓度 `off` 或成员锁 `'general'` 随时整段剥离；
    3. 视觉身份不混：气泡上岗位徽章常驻、`modelLabel` 如实显示当前模型 id，花名与头像只是外观层；同名成员自动 ` 2` 序号去重。
- **Lead 会话人设（默认关闭）**：设置项 `leadPersona: { enabled, mode: 'follow-model'|'fixed', personaId, personaMode: 'medium'|'light' }`。经 `systemPrompt.section` 动态段 `mind:lead-persona`（`interpolate: false`，`order: 55`）在每轮装配时现场读设置生成文本：`enabled=false` 或子会话（`callerIsRoot` 判定非根）一律返回空串，因此**改完设置下一轮对话立即生效，无需重载插件或新开窗口**，且子会话/工单执行代理永不受影响。`follow-model` 复用设置里的 `modelRules` 按当前轮模型（`context.modelSelection` 优先，回退 `agent.model.current()`）匹配卡；`fixed` 用指定卡。
- **头像预设与上传**：
  - 公开仓库 `assets/avatars/` 内置 10 款 CC 许可头像（均为 192×192 WebP 小图，共约 100KB；来源、作者与 `CC BY-NC-SA 4.0` / `CC BY-SA 4.0` 许可链接逐张记录在 `assets/avatars/CREDITS.md`）；仅收录许可明确允许非商业再分发的图，不收 `source-only` 图片。
  - 用户上传头像走认证动作 `avatar_upload`（前端 canvas 居中裁 256×256 webp 后上传，后端按**真实文件头 magic bytes** 校验 PNG/JPEG/WebP、≤1.5MB 上限），存私有目录 `<数据根>/private/avatars/`（不进 git、不分发）。后端也可在本机私有目录已放好 `LOCAL_AVATAR_SEEDS` 文件时一次性注册为本机可选外观头像（只配头像覆盖、绝不触碰挂载规则，只 seed 一次）。
  - 头像与卡解耦：`cardAvatarOverrides[personaId]`（不存在键用卡自带 `avatarId`，显式 `null` 回几何 SVG 头像）、`userAvatarId`（群聊里「你」的头像）。图片经认证路由 `GET /mind-avatar/<avatarId>`（`prefix`、`auth:'required'`、只允许 GET/HEAD）返回二进制，浏览器同源 `<img>` 直接加载；`avatarUrl` 随消息 `meta` 存入展示快照，UI `PersonAvatar` 有 `src` 显示圆图（人设色描边）、无 `src` 回退 12 种几何 SVG 头像。
- **群聊临时指定**：群聊成员卡下拉 `personaOptions` 提供全部预设+自建卡（含 `avatarUrl`），`personaOverride=null` 表示「跟随挂载/规则」、`'general'` 表示强制无人设；`listView.members` 同时返回原始 `personaOverride` 供下拉准确回显。

## 6. 界面与通道（「心智空间」）

- **命名**：侧栏与标题为「心智空间」；页签依次为 `近况`、`群聊`、`记忆`、`成员`、`档案`、`技能`、`设置`（tab key 分别为 `now/discussion/memory/people/docs/skills/settings`；纯记忆模式仍只显示「记忆」）。**「设置」页**集中管理：Lead 会话人设开关/选卡/浓度与我的头像、模型规则挂载（推荐一键挂载/清空/逐条编辑保存）与席位绑定、预设与自建卡卡片墙（含挂载状态徽标、复制预设、换头像、头像库选择器与上传）、JSON 导入导出。此外宿主官方插槽 `conversation.session.header.actions` 挂载一枚「Lead 人设小头像徽章」（未开启时低调置灰图标，开启时显示当前人设头像与名字），点击弹浮层可快速开关/选卡/切浓度，不修改宿主消息气泡 DOM。群聊内不出现英文状态徽标或平铺 `dispatch` 卡。
- **UI 组件 `DiscussionRoom`（QQ 风一体式群聊窗口）**（在单文件 `ui/client.js` 内，不引相对模块 import）：外壳为一张完整聊天窗口（左主区 + 右成员栏左右分栏，`overflow:hidden` 锁死整页不滚），不再顶/中/底三个厚卡片盒子相叠。左列从上到下为：QQ 式标题栏（群图标 + 项目下拉 + 人数/发言数 + 成员栏折叠按钮、`房间设置`、`刷新`、`停止`）、可展开房间设置条、薄公告/完结状态细条、成员详情小面板（点右侧成员行展开：人设/模型覆盖/启停、`@ 提到 TA`、去设置页配头像建卡）、灰层底白气泡消息流（成员左气泡 `T.bg` 白底细边 `3px 12px 12px 12px`、用户右气泡 `brandSoft` `12px 12px 3px 12px`；岗位徽章与模型标签常驻，小字低调操作按钮「复制/引用/再请 TA 说说」）、底部输入区（顶部 `1px` 分隔线，紧凑点名 chips 与「插入代码块」工具按钮、`@` 候选浮层紧贴输入框上方悬浮、Enter 发送 / Shift+Enter 换行 / 输入法组词不误发、「仅记录」ghost 按钮）。**右列「群成员」栏**（默认宽 224px，可点标题栏成员按钮收起；容器 `<840px` 窄屏时自动变右侧绝对定位浮层抽屉）：顶部显示成员数、成员搜索输入框（按昵称/岗位/seatId 过滤）、纵向成员行（圆头像 + 名字 + 状态小圆点（发言中品牌色 / 正常就绪绿 / 暂停灰 / 未就绪黄）+ 岗位与接话/负责人/发言中标签；未就绪成员行内保留警告小点）。
- **项目完结不冻结聊天**：项目 `state` 为 `done`/`cancelled` 只冻结新工单，不冻结群聊讨论（`room.js` 的 `postMessage` 与 `requestReply` 不再拒发，`listView` 返回 `readOnly:false`、`projectEnded:true`）。完结项目的群聊只检查目标席位「存在、`state='active'` 未归档、属于本项目」，不再走派单 `projectProblem` 或技能复验拦截，不自动 reopen 项目、不产生 `intent` 工单；成员简报额外提示「项目已结项但群聊照常开放聊天复盘，成员只参与只读讨论、不派新工单」。UI 顶部显示琥珀浅底提示「项目已结束，仍可继续聊天（不派新工单）」，输入与发送正常可用；`readOnly` 仅保留给服务端显式下发 `readOnly:true` 的兜底锁定。进行中（`active`）项目的席位与技能核验逻辑保持原样不变。
- **滚动与选区保护**：房间 3 秒可见时轮询认证接口（页面隐藏跳过），返回视图 `JSON.stringify` 与上次相同则**完全不 setState**；React 按稳定 `key` 复用历史 `<li>` DOM，配合 `PendingBubble` 独立子组件自计时，正在输入/选中的历史气泡不被重绘；只在贴底或本人刚发消息时吸底，上滚时浮出「↓ 有新消息」按钮。消息容器内部纵向滚动、不撑出页面横向溢出。
- **读写通道**：GUI 全部走认证 `POST /mind-board/action`（`auth:'required'` + owner `peer` 校验），讨论动作 `discussion_list` / `discussion_post` / `discussion_reply` / `discussion_stop` / `discussion_settings` / `discussion_member` / `discussion_confirm` / `discussion_dismiss` / `discussion_review` / `discussion_rework`，人设设置与头像动作 `persona_config_get` / `persona_card_save` / `persona_card_delete` / `persona_mount_save` / `lead_persona_save` / `card_avatar_save` / `user_avatar_save` / `avatar_upload` / `avatar_delete` / `persona_import` / `lead_persona_badge`（同样 `callerIsLead` 校验，子代理拒绝）；头像图片读取走 `GET /mind-avatar/<avatarId>`（`auth:'required'`，仅 GET/HEAD）。`board.js` 按 `session_id` 解析在线根 `Agent`（校验非 subagent）并内部注入 `args2.boardOwner = true`（HTTP body 自报无效），`discussion_list` 也走此认证路由——讨论正文不进无鉴权 `/mind-board/snapshot`。`/mind-discussion` 命令与 `discussion` agent 工具保留，调同一个 `executeDiscussion`。

## 7. 分期与验收纪律

- **阶段 0（已完成并真机验证）**：认证 HTTP 替代 slash 命令、`last_error` 清理与红字过滤、`skill` guard 放行、`requeueIntent` 与总览 `retry`、模型参数支持、运行期 `b_intents` 错误落 `last_error`、早期 P9 探针数据在线备份后清理。
- **阶段 0.5** 覆盖 `startActivation(delivery:'caller')`、冷恢复记忆、按消息撤回通知、`selectModel` 切模型保记忆和 `interrupt` 快速停止。撤回后首步的判定见第 4 节。
- **阶段 1（已实现，桌面验收范围见 `STATUS.md`）**：v28 存储与备份对账、持久会话与增量简报、管理员接话与 `@` 护栏、`[PASS]`、插话与停止、模型人设与浓度开关、模型覆盖顶班、`DiscussionRoom` 与命名焕新（含外壳锁定内滚与零 `innerHTML` 轻量富文本）、单一 `executeDiscussion` 门面。schema v27→v28 幂等加表加列、保留旧行，升级前先做在线备份。
- **阶段 2（部分落地）** 已实现群内提议、用户确认、原群交付、分轮验收、打回与确认返工。负责人自动验收、自动返工与工单自动恢复仍待讨论。
- **阶段 3（可选）**：圆桌节奏模式（后端事实事件推进）、房间列表与未读提示、群纪要、隔离 worktree 并行写。

**验收纪律**

- 先验证用例能抓住旧行为，再做关键分支变异校验。运行 `node --test "test/*.test.js"`、`node scripts/eval.mjs --min-recall=0.85`、`node scripts/smoke.mjs`、`node scripts/verify-profile-install.mjs --selftest` 和 `node --check`。
- 设置 `DSH_SDK_ROOT` 指向已安装的 SDK，分别运行 `scripts/verify-channel-host.mjs` 和加 `--global` 的版本。打包 SDK 在 ASAR 内时使用宿主可执行文件的 `ELECTRON_RUN_AS_NODE=1` 模式。两种装配均使用临时会话和本地模拟模型，核对审批、拒派、配置选择和父会话轮次。
- 禁用再启用插件，检查真实 GUI 并在 `STATUS.md` 区分桌面实测与隔离回归。不得自动重启整机或自行推送公开远端。
