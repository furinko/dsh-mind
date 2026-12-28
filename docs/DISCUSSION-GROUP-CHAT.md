# Project 讨论区：群聊化方案

Updated: 2026-12-28

> **状态：方案已拍板，正在分阶段实现（阶段 0 与阶段 0.5 已完成并实测；阶段 1 群聊主体未实现）。** 未实现部分不得写成已完成；当前代码行为以 `src/` 和 `STATUS.md` 为准。
> 本文只记已拍板的目标、边界和默认参数，不堆未来实现的内部函数清单，也不写真库计数、本机路径或个人数据。

## 1. 一句话目标

把「讨论」从 **工单状态流水账** 改成 **项目群聊房间**：

- 用户和席位像群友一样说话，气泡就是发言，不挂 `done`/`submitted` 工单徽标，也不需要用户去「验收一句话」。
- 想动手干活时**直接说人话**，由模型判断「聊聊还是开干」、自己整理任务书和判据；用户不填表单、不点「转为任务」。
- 模型没额度或换模型时**不丢记忆、不重复改文件**：优先原会话换模型接着干，救不了再换人带交接继续，最后才问人。

## 2. 核心原则（任何阶段不破）

1. **一条时间线，两种内容**：
   - **发言**：存自己的正文，只有一份；回合结束由后端自动写群，幂等只出现一次，模型不调发帖/交卷工具。
   - **任务**：只有真正执行才走既有 `intent` 账本；群里只投影一张轻量任务卡，正文/交付/判据仍从 `b_intents`/`b_attempts` 现取，不复制。
2. **聊天与干活分层，不搞两套交卷逻辑**：
   - 讨论轮：只读、带岗位规则和简报上下文。
   - 执行轮：挂正式 `intent`、带自包含判据和来源引用、受写权限与项目单写锁约束。
   - 两条轮次都由后端在回合收尾统一回收正文：讨论轮写成群发言，执行轮走 `submitIntent` 写进 `b_attempts`。同一件事没有第二条写回路径。
3. **不随机挑人、不伪造流式**：第一版不做概率冒泡；没交卷前只显示「发言中」占位泡和本地计时，交卷后原位替换。失败、取消、`[PASS]` 的文本绝不混进成员发言上下文。
4. **权限与身份恒定，模型与化身可变**：`seat_id`、岗位卡规则、权限边界、工单 `id` 稳定不变；换模型不换工单身份、不轻易丢会话记忆。人设只是当前模型的「化身皮相」，不能覆盖岗位、权限和证据要求。
5. **电子洁癖与简洁维护**：复用既有模块与认证路由；新表/新边只在确有必要时加；派活适配收拢为一个实现；公开仓库不提交个人运行数据、临时脚本或备份文件。

## 3. 已拍板默认参数

| 项 | 默认值 |
|---|---|
| 谁接话（没人 `@` 时） | 群管理员（`admin_seat_id`，默认项目 owner）接话并可用 `@` 接力；用户显式 `@` 席位时只叫被点的 |
| 接力护栏 | `max_hops` 默认 **4**（1–12），到顶做一次禁 `@` 短收口；同席位单批次最多自动出场 **2** 次 |
| `[PASS]` | 允许，UI 居中浅灰小字，不进他人上下文 |
| 用户插话 | 默认**当前回合说完后插队到最前**（连续多条合并）；点「停止」立即中断当前与清空队列 |
| 动手档位 `write_mode` | `readonly` / **`confirm`（默认，先问我再干）** / `direct`；写权限按单次执行授权，干完收回只读 |
| 执行并发 | 同席位串行排队；同项目写操作加**单写者锁**；只读讨论可并发 |
| 验收默认 | **负责人先验**（禁自审），不合格自动返工最多 **2** 次；负责人自干、拿不准或用户勾亲自验时才在群里问用户。任务卡上的通过/打回按钮保留为可选快捷方式 |
| 故障恢复默认 `recovery_mode` | **`safe`**：只读/无写副作用自动换模型恢复；已写文件优先原会话换模型续跑，重开新会话重派先问人（`direct`/`auto` 档可放开，上限 2 次）。**用户手动停止绝不自动重试** |
| 候选模型池 | **用户显式列出的白名单模型列表**，系统绝不自动试未列出的模型；刚报额度/限流失败的模型进 **10 分钟冷却**（已在正常跑的不打断，排队任务绕开） |
| 模型套人设 | 默认**跟随本轮实际运行模型**（可手动锁定 `persona_override`）；浓度默认 **`medium`**（可切 `off`/`light`/`medium`），**执行轮一律不注入人设风格段** |

## 4. 关键边界（实现时最容易踩的坑）

### 数据与存储

- `b_project_discussion` 保留 `(project_id, seq)` 与 `after` 游标：游标永远取服务端返回过的最大 `seq`，不按视觉排序后的末尾取。扩展区分 `user`/`seat`/`system` 发言与轻量系统事件、引用目标 `in_reply_to_seq`、批次 `batch_id`、关联 `intent_id`/`attempt` 及**发言时展示快照**（显示名/颜色/头像/模型 tag/岗位名，改人设不回写历史）。
- 席位持久群会话单独建表（如 `b_group_members`）存 `session_id`、`last_seen_seq` 等：**不能存进 `b_seats.session_id`**——宿主 activation 空闲收尾会 dispose 子 Agent，触发 `agent/disposed` 清掉 `b_seats.session_id`。
- 运行期故障与「每次运行用了哪个模型」如需落账，建一张精简运行记录表（如 `b_intent_runs`），**不要塞进 `b_attempts`**（`b_attempts` 只记真实交卷，混入未交卷记录会被误读成待验收）。新表同步进 `AUTHORITY_TABLES` 与备份对账。

### 宿主会话与换模型（接口与语义已经阶段 0.5 真机 spike 验证）

- 首次建会话走 `ctx.get('subagents').startActivation({ provider: 'spawn', childId, delivery: 'caller', ... })`：支持调用方预指定 `childId`（可在首包入队前注册受管集合），同步返回 `{ childId, name, result, dispose, messageId }`；不向根会话发 `subagent-settled`；`result` Promise 在 activation 空闲收尾时 resolve `{ output, stopReason }` 并释放句柄（进入冷态）。
- 续聊用公开外观方法 **`subagents.prompt({ childSessionId, delivery: 'queue', content, requestId }, signal)`**（或 `subagents.sendMessage`；注意 `deliverPrompt` 是内部 manager 方法不在公开外观层，`sendMessage` 会包 `Agent ... sent a message:` 前缀而 `prompt` 用干净 `source:{kind:'user'}`）。模型层服务通过 `host.getService('subagents')` 软取、事件通过 `host.on` 订阅，不直接依赖裸 `ctx` 闭包变量。
- **冷恢复 `subagent-settled` 拦截（真机已验证可行，但有精确边界）**：冷恢复/续聊默认仍发 `subagent-settled` 并会真唤醒 Lead 跑一轮模型（不拦截时实测根会话出现 `user/message` 提交与 `turn/start`）。在 `agent/inbox/inserted` 同步窗口仅对受管群会话的 settled 通知调 `inbox.remove(message.id)`（**禁用 `inbox.clear()` 兜底**）后，实测：消息被精确移除（`removedCount:1`）、**零 `step/start`、零模型调用、零 token、零 `user/message` 提交，Lead 上下文不被污染**。已知无害簿记：宿主在 `inserted` emit 后无条件 `wakeDriver()`，当根会话空闲（`queue` 进 `next-turn`）撤回时可能留下一对**空壳 `turn/start`/`turn/end`**（约 200ms 即闭合，无任何 step），根会话忙时（`steer` 进 `next-step`）撤回则连空 turn 都没有；不为消除该空壳去改宿主 manager 私有状态。
- 正文由 `session/event` 折叠 `assistant/message` 捕获，**必须按子会话 `turn/start` 重置本轮累积器**（否则被 `interrupt` 中止的轮会沿用上一轮文本）；只有 `turn/end` 且 `reason.kind === 'completed'` 才写发言/交卷，`aborted`/`error` 不写正文也不进他人上下文。
- **按轮 guard 必须按 Agent 句柄生命周期重装**：`tools.guard` 装在 `agent.ctx.tools` 上（随句柄销毁），冷恢复会创建新 Agent 句柄，所以必须像现有 `restoreDiscussionGuard` 一样挂 **`agent/created`**（并在 inbox 首包兜底）对每个新句柄重装当轮只读/执行 guard，**不能按 sessionId 去重只装一次**。
- 换模型续跑用 `subagents.selectModel(childId, selection, { kind: 'user' }, signal)`（冷态维护恢复切换与驻留切换均已支持）在同一 `childId` 上切模型，保留完整对话记忆与工具轨迹；`session` 交卷授权因 `child_session_id` 不变而继续有效。子会话 `cwd` 默认继承父会话目录（遵守宿主同执行宿主目录约束）。
- `childBusy` 端口（无活 Agent → `false`；`agent.status !== 'idle'` 或 inbox 非空 → `true`）已在真机核验准确；停止用 `subagents.interrupt(childId, { kind: 'user' })`（实测十几毫秒级终止，`reason.kind='aborted'`、`childBusy` 归 `false`）。
- 注入简报的人设补充、群公告、他人发言统一清洗 `<system-reminder>` 等宿主/插件标签，防伪造系统指令。

### 故障恢复三梯队（群聊与正式工单共用一套底座）

1. **第一梯队：原会话原地换模型接着干**（首选）。工单保持 `delegated`、不换 `child_session_id`；发「现场续跑说明」（附错误码/HTTP 状态、提醒先只读核查 `git status`/`git diff` 再续做、判据不变）。记忆和工具轨迹都在会话里，不重来。
2. **第二梯队：原会话救不了 → 同工单退回 `open` 重派**（不作废原单）。硬前置：先确认旧子会话已停稳（必要时 `interrupt` 并等空闲）；事务内 CAS 把 `delegated → open`、清旧 `submit_token`（旧会话醒来也无法用旧会话/token 交卷）；保留原 `intent.id` 重派，首包附「现场交接包」（前次改过的文件、跑过的命令结果、中断原因、先查现场续做）。
3. **第三梯队：自动救不了 → 标 `blocked_reason` 打包问人一次**。候选池全冷却/全失败、超过恢复次数上限（默认 2 次）或写副作用大且规则不允许自动重开时，写明「试过哪些模型、各报什么错、已改哪些文件」，只汇报一次等用户拍板，不反复刷、不叫醒 Lead 空转。
- **错误判断看结构化字段**：`turn/end` 的 `reason.error.code` 与 `status` + `agent/error`，不靠匹配报错文案；可自动换模型的仅限额度/计费、429 限流、明确配额权限不足、模型下架不可用。
- **副作用诚实边界**：只读工具与严格只读命令白名单外，**非白名单 shell 一律按有写风险算**。

### 人设护栏（不影响实际工作）

- 三层解耦：岗位与权限（`posts/*.md` + `b_seats` + guard）> 人设风格（只写 150–300 字气质口吻，洗掉复读机脚本、固定 3–6 句 closer 句数、特定成员禁读代码等规则）> 展示身份。
- 「昵称/外号」框架：简报先写岗位与职责，再写本轮化身昵称；口癖点到为止，全群契约写明「只吸收同伴观点事实，不模仿其口癖」。
- 内置映射（可配置）：`deepseek`→大肥鱼系、`gpt/codex`→龙娘系、`claude`→Claude 姐姐系、`gemini`→猫猫系、`kimi`→Kimi 系、未命中→通用形象。头像用纯代码 SVG，不引外部图片二进制；模型 tag 如实显示。
- 同模型多席位自然同人设：靠名字旁**岗位徽章** + 默认同名编号后缀（可关）+ 顶部「N 个席位同模型」提示防混淆；调度走结构化 `seat_id`，AI 接力解析 `@` 认「当前化身名 + 岗位名 + `seat_id`」别名集，未命中的 `@` 给灰字提示不静默丢。
- 交付前过 A/B 对照评测：`off` vs `medium` 在要点命中、证据完整率上不掉、token 中位增幅 ≤10%、权限违规 0；不过线改文案，不降标准。

### 界面与通道

- 心智看板「讨论」页改群聊主区：顶部房间选择 + 成员头像条（可看/改模型、设人设）+ 群公告 + 动手档位 + 停止；用户右气泡、成员左气泡（名字 + 岗位徽章 + 模型标签）、引用回复可跳回高亮、`pass`/系统事件居中灰字、任务卡紧凑可展开（含可选通过/打回）、工具明细收进折叠执行记录、输入框 `@` 浮层绑定结构化 `seat_ids`。
- **滚动与选区保护**：上滚或划选文本时退出吸底，被选中 DOM 在选区释放前只标脏不重绘，浮出「↓ 新消息 / 回到底部」。
- **读写走认证 HTTP，不再走 `remote.commands.execute('/mind-discussion …')`**：避免每次 `list` 都把全量正文写进根会话日志 `command/run/done`。读走带 `auth: 'required'` 的认证路由，写走既有认证 `POST /mind-board/action`；讨论正文不进无鉴权的 `/mind-board/snapshot` 正文流。

## 5. 分期计划与验收

### 阶段 0：止损与地基（当前进行中）

- 讨论 GUI `list/post/reply` 迁移到认证 HTTP 通道（`/mind-board` 体系），不再写 `command/run/done`；保留 `/mind-discussion` 命令作外部兼容薄壳。
- 修投影与 UI 小硬伤：`last_error` 在交卷/完成/绑定回填时清理且 receipt 不刷红字；receipt 状态按对应 `attempt.verdict/note` 投影（旧 attempt 不被新结果串染）；`requestReply` 不再用残缺对象覆盖导致空白卡；只读 guard 放行 `skill`；消除 `discussion` 工具 `rootOnly` 与成员 `list` 口径矛盾；消除 owner 席位讨论回复身份 prompt 冲突；同步 `docs/PROJECT-DISCUSSION.md`。
- 模型故障止损：`delegateIntent` 支持显式模型参数（过宿主 preflight/白名单校验）；监听子会话运行期异常终止，让 `delegated` 工单把真实错误原因与 HTTP 状态落 `last_error`/`blocked_reason` 可见；提供受守卫的同工单安全重派 `requeueIntent`（确认旧会话停稳、CAS 退回 `open`、换 token，经既有 `delegateIntent` 重派，不另造派活路径）并配 GUI 入口。
- 在线备份后清理早期 P9 探针测试讨论数据与对应残留 `last_error`（测试 `intent` 工单与交卷底账保留为 `done` 审计）。

### 阶段 0.5：宿主真机 spike（2026-12-28 已实测通过）

真机隔离纯文本子会话（禁工具 guard）实测结果：

1. `startActivation({ delivery:'caller', childId })` 同步返回指定 `childId` 与 `result` Promise，首回合正常完成并输出正文，`subagent-settled` 为 0、Lead 无新增回合、收尾后进入冷态（`childBusy=false`）。
2. `sendMessage` 冷恢复续聊保留暗号记忆；默认 `delivery` 会产生 `subagent-settled` 并真唤醒 Lead 模型一轮（`rootTurnStarts` +1），证实拦截必要性。
3. 开启 `inbox.remove(id)` 精确撤回后，后续续聊仍能召回多轮暗号，settled 消息被移除（`beforeCount=1 → afterCount=0`），无模型调用、无 `user/message` 提交、无 Lead 上下文污染（仅根空闲时出现无 step 的空 turn 日志对，详见 §4）。
4. 冷态 `selectModel` 切换推理档位/模型选择成功且历史记忆完整保留（两个暗号全部召回）。
5. 运行中 `interrupt` 在几十毫秒内以 `aborted` 结束回合，`childBusy` 归 `false`；同时暴露出正文累积器须按 `turn/start` 重置与 guard 须按句柄在 `agent/created` 重装的实现要求（已写入 §4）。

以上核心链路均成立，无需退回「每次新会话 + 上下文包」兜底。`requeue` 后旧会话无法交卷已有阶段 0 自动回归与变异测试覆盖；`work_plan`/`commissions` 关联不变量在阶段 2 接正式执行闭环时补全链路测试。

### 阶段 1：群聊核心闭环

持久成员会话与增量简报（30 条/单条 4000 字上限、简报 stamp 去重）、管理员接话 + 结构化 `@` + 有上限接力、`[PASS]`、用户插队与停止、自动收正文写群、群聊 UI 与滚动选区保护；模型套人设（跟随实际模型 + `selectModel` 换模型 + 浓度开关 + A/B 评测）。

### 阶段 2：讨论到执行与自动恢复闭环

群公告、`write_mode` 确认流、项目单写锁、执行轮在同一持久会话内挂 `intent` 执行与自动写回、负责人先自动验收/限次返工、群里请示与回复确认、自动三层恢复梯 + 候选白名单池 + 模型冷却表、「请某人总结收口」。

### 阶段 3：可选增强

圆桌节奏模式（主答→跟评→回应，挂在后端事实事件上）、房间列表与未读提示、群纪要、隔离 worktree 并行写。

### 验收纪律

先红后绿与关键分支变异校验；`node --test "test/*.test.js"`、`node scripts/eval.mjs --min-recall=0.85`、`node scripts/smoke.mjs`、`node scripts/verify-profile-install.mjs --selftest` 与 `node --check` 全过；禁用→启用重载后真实 GUI 验证，未实测项在 `STATUS.md` 如实写明。不推远端、不自动重启整机。
