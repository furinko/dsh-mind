# 项目群聊房间方案与实现契约（「心智空间 · 群聊」）

Updated: 2026-12-28

> **状态**：阶段 0（止损与认证通道）与阶段 0.5（宿主真机 spike）已完成并实测通过；阶段 1（持久会话群聊核心、模型人设、界面与命名焕新）代码已落地，自动化门禁、真机后端持久会话链路与人设 A/B 已完成（实测数字与最新 GUI 视觉版待点击验收项见 [STATUS.md](STATUS.md)）；阶段 2（执行写权限与自动恢复/自动验收闭环）尚未实现。未实现部分不得写成已完成。
> 本文只记已拍板的目标、契约、边界和默认参数，不写真库计数、本机路径或个人数据。旧 P9 切片契约与验收记录归档在 [PROJECT-DISCUSSION.md](PROJECT-DISCUSSION.md)（历史档案）。

## 1. 目标与核心原则

把「讨论」从工单状态流水账改成**项目群聊房间**：

1. **一条时间线、发言只有一份正文**：用户与席位的话都是 `b_project_discussion` 里的消息行，不挂 `done`/`submitted` 工单徽标。席位发言由后端在子会话回合结束时自动写回（按事件幂等键去重），模型**不调发帖/交卷工具**。
2. **聊天与干活分层**：
   - 阶段 1 讨论轮一律**只读**：只读 guard 放行 `read / read_image / glob / grep / skill`，拒绝其余一切工具（包括写文件、shell、`intent`/`org`/`discussion` 工具）。
   - 阶段 2 才引入「执行轮」（挂正式 `intent`、自包含判据、单写者锁、写权限按次授权）与群内任务卡（只投影 `intent_id` 与状态，不复制判据/交付正文）。
3. **不随机挑人、不伪造流式**：不做概率冒泡；正在说的回合显示「发言中」占位泡与本地计时，交卷落库后占位消失、正式气泡出现。`pass`、错误、取消、`event` 提示**绝不进入其他成员的上下文**。
4. **权限与身份恒定，模型与化身可变**：`seat_id`、岗位卡规则、权限边界稳定；席位持久群会话 id 存在 `b_group_members.session_id`（**绝不放 `b_seats.session_id`**，后者会被 `agent/disposed` 清掉）。人设是当前模型的「化身皮相」，不能覆盖岗位职责、权限和证据要求。
5. **电子洁癖与单一实现**：所有讨论入口（GUI 认证 HTTP、`discussion` agent 工具、`/mind-discussion` 兼容命令）统一走 `src/discussions.js` 门面 → 同一个 `env.roomService`（`src/room.js`）。旧 P9 的 `dispatchReplyToSeat`/`replyMany` 已删除，不留两套派单实现；数据库 `b_project_discussion` 只追加新消息行、不 UPDATE 改写历史。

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
| 人设模式 `persona_mode` 与卡库 | **`medium`**（可切 `light` / `off`）；**出厂不设置人设**：公开代码不含二创人设卡，无私有卡时落 `general`（不注入风格、昵称用岗位名）。私有卡放 `<数据根>/private/personas.json`：`personaOverride=null` 跟随当前实际模型匹配带 `match` 的私有卡（含 `modelOverride` 顶班模型），也可手动锁定私有卡或 `'general'`；`off` 不注入风格与备注、显示名用岗位名 | 阶段 1 已实现 |
| 成员模型顶班 `modelOverride` | 成员设置里可填 `{ provider, model }`（或 `null` 清除）：首回合经 `startActivation` `agentOptions` 传入，续聊前按需 `selectModel`（内存缓存已应用值，切换才调） | 阶段 1 已实现 |
| 动手档位 `write_mode` | 列已建，阶段 1 **固定 `'readonly'`**（store 层只接受 `'readonly'`）；`confirm`（默认先问我再干）/ `direct` 留阶段 2 | 阶段 2（未实现） |
| 执行单写者锁 / 负责人先自动验收 / 任务卡与「通过/打回」 | 任务卡只在群投影引用 `b_intents`/`b_attempts`；负责人先验（禁自审），返工上限 2 次，异常才问用户 | 阶段 2（未实现） |
| 工单自动故障恢复三梯队与白名单候选池 / 冷却 | 手动版已在阶段 0 落地（`intent requeue` 与总览「退回重派」）；自动三层恢复梯、用户白名单候选池（不试未列模型）、10 分钟冷却表、`recovery_mode`（默认 `safe`）与写风险判定留阶段 2（用户手动停止绝不自动重试） | 阶段 0 手动部分已实现；自动部分阶段 2 |

## 3. 存储契约（schema v28）

- `b_project_discussion`（主键 `(project_id, seq)` 不变）：新增 `author_name TEXT`、`meta TEXT`（JSON 展示快照 `{ personaId, color, avatarKind, postLabel, modelLabel }`，历史气泡用当时快照，改人设不回写）。
  - 新 `kind`：`'message'`（`body` 存发言原文；`seat_id` 为空为用户发言、`author_name='你'`，非空为成员发言）、`'pass'`（`body` 为 NULL）、`'event'`（`body` 为系统灰字提示）。
  - 旧 `discussion` 行在视图里兼容映射为用户气泡；旧 `dispatch`/`receipt` 行不在群聊渲染（历史账本仍可在总览/`b_attempts` 查）。
  - `dedup_key` 沿用部分唯一索引 `(project_id, kind, dedup_key)`：用户消息用 `['client', clientId]`，成员回合用 `['room-turn', sessionId, eventSeq]`（事件序号唯一，重放返回 `created:false` 直接忽略、不重复触发接力）。
  - `store` 层保留 `listDiscussionEntries(db, { projectId, after, limit })` 的 `after` 严格增量游标；UI 的 `discussion_list` 返回最近 200 条构成的完整房间视图与真实最大 `lastSeq`。
- `b_group_members`（PK `(project_id, seat_id)`，索引 `b_group_members_session(session_id)`）：`session_id`（**仅 `startSession` 被宿主受理后才落库**，首包前用内存 `sessionIndex` 保证 guard/受管识别立即生效，避免失败留下续不上的幽灵 id）、`last_seen_seq`（只前进，只推进到实际注入的最后一条 `seq`）、`persona_override`、`display_name_override`、`persona_note`、`model_override`（JSON）、`enabled`（是否允许被 AI 接力拉起；用户显式 `seat_ids` 仍可指定）。
- `b_group_rooms`（PK `project_id`）：`admin_seat_id`、`reply_mode`、`max_hops`、`persona_mode`、`notice`、`write_mode`。
- 简报指纹 `briefStamps` 放内存 Map：内容未变不重复发简报，变了或插件重启首轮重发一次对齐规则/花名册/模型。两张新表已纳入 `scripts/backup-mind.mjs` 的 **`AUTHORITY_TABLES`（共 22 张）**；预检与对账口径见 [DEPLOY-PRECHECK.md](DEPLOY-PRECHECK.md)。

## 4. 宿主会话、事件与防伪造边界（阶段 0.5 真机 spike 已验证）

实现集中在 `src/host/group-bridge.js`（所有宿主形状封装在 `src/host/` 内，经 `createGroupBridgeFromHost(host)` 接入；`room.js` 只见领域参数与回调，不见 `ctx`/`agent`/`inbox` 对象）：

- 首回合 `subagents.startActivation({ provider:'spawn', childId, delivery:'caller', prompt:[{type:'text',text}], agentOptions? })`：指定 `childId`，首回合不往 Lead 发 `subagent-settled`；`act.result` 归一为恒 resolve `{ text, stopReason, diagnostic }`（仅作错误兜底，正常正文统一由 `turn/end` 单点写回，绝不双写）。
- 续聊 `subagents.prompt({ childSessionId, delivery:'queue', content, requestId }, signal)`：干净 `source:{kind:'user'}`，不依赖发起窗口 `sender`。
- **冷恢复 `subagent-settled` 拦截**：`agent/inbox/inserted` 同步窗口对受管群会话的 settled 通知调 `inbox.remove(message.id)`（`remove` 不存在时宁可跳过，**绝不调 `inbox.clear()`**）。真机实测：**零模型调用、零 `step/start`、零 `user/message` 提交，Lead 上下文不被污染**。已知无害簿记：宿主 emit 后无条件 `wakeDriver()`，根会话空闲（`next-turn`）撤回时会留一对无 `step` 的空壳 `turn/start`/`turn/end`（约 200ms，零 token），根会话忙时（`next-step`）撤回则无空 turn；不改宿主私有状态。
- 正文捕获：按子会话维护缓冲，`turn/start` 重置为空，非空 `assistant/message` 更新；`turn/end` 按 `event.seq` 高水位去重后回调（带 `model/selection` 最近模型标签）。只有 `reasonKind==='completed'` 才写发言正文；落库正文保留原文，**拼给其他模型 prompt 的快照文本才经 `cleanPromptText` 清洗**（形似标签 `<...>` 换全角 `＜…＞`、去零宽字符，普通 `a < b` 不变），防伪造 `<system-reminder>`。
- Guard 按 **agent 对象 `WeakSet`** 去重，在 `agent/created` 与 `agent/inbox/inserted` 里给每个新句柄重装（`tools.guard` 在 `agent.ctx` 上，冷恢复换新句柄必须重装）；`installGuard` 抛错时立刻 `inbox.remove` 撤回当前消息防裸跑并回调 `onGuardError`。
- 换模型用 `subagents.selectModel(childId, model, { kind:'user' }, signal)`（同 `childId` 切模型不丢对话记忆，已实测）；停止用 `subagents.interrupt(childId, { kind:'user' })`（实测约 19ms 终止）。`cwd` 默认继承父会话目录（遵守宿主约束）。

## 5. 人设与防影响工作护栏

- 三层解耦：岗位卡与只读 guard（最高优先）> 人设风格段（只写气质口吻）> 显示昵称。简报明确写「风格设定绝不改变岗位职责、权限与事实证据要求」与「只吸收同伴观点，不模仿口癖」。
- **出厂不设置人设**：公开代码 `src/personas.js` 只内置中性 `general`（空 `match`、空风格段、昵称回落岗位名），不含任何具体二创人设卡；UI 人设下拉不写死角色名，固定提供「跟随模型」（`personaOverride=null`）与「通用（不设人设）」（`personaOverride='general'`），其余选项全部来自后端 `listView.personaOptions`（精简元数据 `{ id, name, color, avatarKind }`，不带 prompt 正文）。有源码级守护测试防止二创卡回流到公开源码或公开测试夹具。
- **私有储备卡库文件**：位于数据根 `<indexPath 同级>/private/personas.json`（在公开仓库目录之外，不进 git、不随插件分发）。格式为 `{ "version": 1, "personas": [ ... ] }`（兼容顶层数组），每张卡字段：
  - `id`（必填，字母数字 `_ . : -`，不可为 `general`）、`name`（群昵称，缺省用 `id`）、`aliases`（可选 `@` 别名数组，去重最多 12 个）、`color`（可选 `#RRGGBB`，非法回退中性灰蓝）、`avatarKind`（可选纯 SVG 几何枚举：`dot/fish/dragon/cat/leaf/crescent/flower/fox/fan/wave/star/prism`，非法回退 `dot`，不引外部图片）；
  - `shortStyle`（`light` 浓度注入，缺省取 `stylePrompt` 首行）与 `stylePrompt`（`medium` 浓度注入；两者都为空则该卡只改昵称与头像、不改说话风格）；
  - `match`（可选字符串或字符串数组）：**不写 `match` 的是手动储备卡**，不自动匹配、只供下拉锁定；**写 `match` 的参与模型自动匹配**，规则按字符串子串（不区分大小写）或 `/pattern/` 正则（固定只带 `i` 标志，防 `lastIndex` 状态残留）匹配 `${provider}/${model}`，匹配失败只忽略该条规则不影响其他卡。
  - 占位示例（仅说明字段格式）：`{ "id": "my-card-1", "name": "示例昵称", "aliases": ["小示例"], "color": "#5B7C99", "avatarKind": "dot", "match": ["some-model-key"], "shortStyle": "一句短基调", "stylePrompt": "两三句说话风格与分寸说明。" }`。
- **优先级、去重与热重读**：`displayNameOverride` > `personaOverride`（存在时）> 模型匹配第一张命中卡 > `general`；`general` 不可被私有卡覆盖，同 `id` 重复只保留第一张；`listView.members` 同时返回原始 `personaOverride` 供前端准确区分「跟随模型落到 general」与「锁定 general」。文件按 `mtimeMs + size` 自动热重读（改完保存即生效，无需重载插件）；文件不存在返回空私有卡；JSON 暂时写坏时沿用上一份好缓存并返回内部 `error`（不抛异常中断群聊，修好自动恢复）；成员 `personaOverride` 指向已删除卡时回退模型匹配。`loadPrivatePersonas` 不向外暴露文件路径或私有卡正文。
- `modelOverride` 或模型切换后简报「本轮由模型 X 驱动、化身 Y 发言」与花名册同步更新，避免沿用旧化身口吻。执行轮（阶段 2）一律不注入人设风格段，并过 `off` vs `medium` A/B 对照评测闸（要点命中/证据完整率不掉、token 中位增幅 ≤10%、权限违规 0）。

## 6. 界面与通道（「心智空间」）

- **命名**：侧栏与标题为「心智空间」；页签依次为 `近况`（原 总览）、`群聊`（原 讨论）、`记忆`、`成员`（原 组织）、`档案`、`技能`。群聊内不出现英文状态徽标或平铺 `dispatch` 卡；项目下拉与按钮用中文状态与自然文案（「叫谁/成员胶囊」「请他们说说」「刷新」「发送」「仅记录」等）。
- **UI 组件 `DiscussionRoom`**（在单文件 `ui/client.js` 内，不引相对模块 import）：外壳与外层容器 `overflow:hidden` + flex 锁定，顶栏/输入区固定、时间线内部滚动不整页滚；顶部项目选择（页签选中态用品牌软底 `brandSoft` + 品牌色文字 `brand` 高亮）+ 成员胶囊条（点开成员卡：人设下拉由后端 `personaOptions` 动态提供、改模型覆盖、暂停参与）+ 房间设置（接话方式、跳数上限、人设浓度）+ 群公告与「停止」（成员发言时高亮）；用户右气泡、成员左气泡（人设色描边几何 SVG 头像 + 人设色点 + 主题正文色名字 + 岗位徽章 + 模型标签 + `RichText` 零 `innerHTML` 轻量富文本（粗体/行内代码/链接/标题/列表/引用/表格）与带复制按钮的代码块 + 消息复制）；引用回复与点击引用条跳转高亮；「再请 TA 说说」调用 `discussion_reply`（不重复发用户消息）；输入框支持快捷选中胶囊（传 `seat_ids`）与悬浮 `@` 候选浮层（↑↓ 键选、Enter 插入 `@名字 ` 由后端统一解析、组词 Enter 不发送），另有「仅记录」（`silent:true`）。
- **滚动与选区保护**：房间 3 秒可见时轮询认证接口（页面隐藏跳过），返回视图 `JSON.stringify` 与上次相同则**完全不 setState**；React 按稳定 `key` 复用历史 `<li>` DOM，配合 `PendingBubble` 独立子组件自计时，正在输入/选中的历史气泡不被重绘；只在贴底或本人刚发消息时吸底，上滚时浮出「↓ 有新消息」按钮。消息容器内部纵向滚动、不撑出页面横向溢出。
- **读写通道**：GUI 全部走认证 `POST /mind-board/action`（`auth:'required'` + owner `peer` 校验），动作 `discussion_list` / `discussion_post` / `discussion_reply` / `discussion_stop` / `discussion_settings` / `discussion_member`。`board.js` 按 `session_id` 解析在线根 `Agent`（校验非 subagent）并内部注入 `args2.boardOwner = true`（HTTP body 自报无效），`discussion_list` 也走此认证路由——讨论正文不进无鉴权 `/mind-board/snapshot`。`/mind-discussion` 命令与 `discussion` agent 工具保留，调同一个 `executeDiscussion`。

## 7. 分期与验收纪律

- **阶段 0（已完成并真机验证）**：认证 HTTP 替代 slash 命令、`last_error` 清理与红字过滤、`skill` guard 放行、`requeueIntent` 与总览 `retry`、模型参数支持、运行期 `b_intents` 错误落 `last_error`、早期 P9 探针数据在线备份后清理。
- **阶段 0.5（已完成真机 spike）**：`startActivation(delivery:'caller')`、冷恢复记忆、精确撤回 settled 免模型唤醒、`selectModel` 切模型保记忆、`interrupt` 快速停止全部实测通过（要点已沉淀在 §4）。
- **阶段 1（代码已落地；自动化门禁、真机后端链路与人设 A/B 已完成，最新 GUI 视觉版待刷新点击验收，以 `STATUS.md` 为准）**：v28 存储与备份对账、持久会话与增量简报、管理员接话与 `@` 护栏、`[PASS]`、插话与停止、模型人设与浓度开关、模型覆盖顶班、`DiscussionRoom` 与命名焕新（含外壳锁定内滚与零 `innerHTML` 轻量富文本）、单一 `executeDiscussion` 门面。schema v27→v28 幂等加表加列、保留旧行，升级前先做在线备份。
- **阶段 2（未实现）**：`write_mode` 三档与确认流、项目单写者锁、执行轮在同一持久会话挂 `intent` 并后端写回 `b_attempts`、负责人先自动验收/限次返工、群里请示与验收回复映射、自动三层恢复梯与白名单池/冷却表、「请某人总结收口」按钮、执行轮人设剥离与 A/B 评测。
- **阶段 3（可选）**：圆桌节奏模式（后端事实事件推进）、房间列表与未读提示、群纪要、隔离 worktree 并行写。

**验收纪律**：先红后绿与关键分支变异校验；`node --test "test/*.test.js"`、`node scripts/eval.mjs --min-recall=0.85`、`node scripts/smoke.mjs`、`node scripts/verify-profile-install.mjs --selftest` 与 `node --check` 全过；禁用→启用重载后做真实 GUI 验证并在 `STATUS.md` 如实记录（未实测项明确写未验证）。不推公开远端、不自动整机重启。
