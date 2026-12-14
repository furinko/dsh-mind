# Project 讨论区：最小真实纵向切片（P9）

Updated: 2026-12-08

> P9b（多 Peer，2026-12-08，t-13）追加在文末「多 Peer 只读回复」一节；本文前面的“本切片只提供三件事”“不实现多 Peer”等描述是 **P9 当时**的范围，现状以文末一节为准。

## 范围

本切片只提供三件事：

1. 在现有「心智看板」React `main` 插槽中按 Project 查看统一时间线；Lead/当前用户可发送讨论，SQLite 在项目内分配递增 `seq`，以 `after=seq` 做严格增量读取，重开数据库后仍可读。
2. Lead/当前用户可对一个 `discussion` 消息显式指定本项目 `ready` 席位，经现有 `intent open → delegate → submit` 产生真实只读回复。用户不选择 receipt 类型，系统不随机挑人。
3. 时间线统一显示 `discussion / dispatch / receipt`，其中派发与回执的当前状态来自既有 `b_intents.state`。

**不实现**：订阅推送、私窗转发、随机出场、完整多人群聊平台、消息编辑/删除、第二套 receipt 或 artifact 权威。页面打开与操作成功后以 `after=seq` 增量读取；用户点击“刷新并对账”做全量读取。没有自动 slash 命令轮询——宿主每个命令都会持久化 `command/run/done`，不能拿它当无成本订阅。

## 单一操作与权限

- `src/discussions.js` 的 `executeDiscussion()` 是 `list / post / reply` 的唯一业务实现。
- agent 调 `discussion` 工具；Web GUI 通过 `remote.commands.execute()` 调 `/mind-discussion` Host 命令；两者进入同一函数。
- GUI 不新增 HTTP 写路由。既有 `/mind-board/snapshot` 仍只有 GET/HEAD 的只读看板，讨论正文也不经这条无鉴权路由输出。
- 根 Lead 可按项目读取、发送和请求回复；普通子代理只能读取当前活跃绑定席位所属项目，不能以 `post` 冒充 Lead，也不能以 `reply` 绕过 Lead-only 的 `delegateIntent`。
- `reply` 只接受同一项目、active 且 `seatStatus().ready === true` 的席位。跨项目、归档、非 ready 或无宿主身份的调用均拒绝。

## 数据与状态权威

`b_project_discussion`（建立于 schema v15/v16；2026-12-14 合并后总版本号为 v23，这两级的形状未变）以 `(project_id, seq)` 为主键。取号只有一个实现，在 `BEGIN IMMEDIATE` 事务内读取 `MAX(seq)+1`；不同项目各自从 1 开始。v15 只保存过初始讨论；v16 增加 `attempt`，让 dispatch/receipt 按真实任务尝试追加，而不是原地改写旧 seq。

| 行类型 | 谁产生 | 谁消费 | 哪条测试证明接上 |
|---|---|---|---|
| `discussion` | Lead 的 `post`；正文存本表；可选 `client_id` 生成结构化幂等键 | GUI/工具的统一时间线 | `讨论消息：项目内 seq 递增、client_id 幂等、after 增量读取且重开库仍在` |
| `dispatch` | Lead 的 `reply`；保存 `intent_id / seat_id / in_reply_to_seq / attempt`，状态不另存 | GUI 显示任务状态；`submitIntent` 找到同 attempt 投影目标 | `指定就绪席位：delegate/submit 自动投影，同一 attempt 幂等且返工产生新 seq` |
| `receipt` | `submitIntent` 在同一事务中为该 attempt 自动追加一次；同 intent+attempt 幂等 | GUI 显示真实回复 | 同上；检查原始行 `body IS NULL`，并验证 after=首次 receipt seq 仍能读到返工 |

`dispatch` 的说明文字由动作与目标派生；`receipt` 的 `body / attempt` 从其指向的现有 `b_attempts` 行投影。时间线不复制交卷正文，也不复制 artifacts。重复请求同一讨论、同一席位会复用原任务；同一 attempt 重放不增行，合法拒收后的新 attempt 追加新的 dispatch/receipt 对，因此增量客户端不会漏掉返工。

新增 `intentState / intentLastError / attempt` 均为读取时投影：生产者是现有 `b_intents / b_attempts`，消费者是时间线 UI 与工具返回；上述回复测试同时断言状态、attempt 与唯一性。`discussionSeq / discussionActivityAt` 由 `boardSnapshot` 从讨论行和 intent 活动时刻派生，UI 用它触发按需全量对账；`test/board.test.js` 的“讨论序号与活动时刻”用例证明两字段接上且不携带正文。

### Agent 级只读约束

官方 `subagent` 工具不接受 toolFilter，因此不能只靠 criteria 宣称只读。`agent/inbox/inserted` 在首条任务入队时提供确切 `agent + message`；插件从正式首联文本取得 intent id，并核对真实 dispatch 链接后，只给该 child 安装 monotonic `tools.guard()`。

guard 放行 `read / read_image / glob / grep`、必要的 `org bind/list`、`intent submit/show/list/team_links` 和 `discussion list`；其余工具（含 `write / edit / remember / pwsh / run_code`）均拒绝。`org`/`intent` 的既有身份与状态机仍是第二道权限校验。普通子代理不匹配 dispatch，不安装 guard。生产入口用例覆盖首条任务接线、允许/拒绝矩阵与普通 child 反例；P6 兼容用例另证明普通输入不会恢复词面预注入。

## 已执行验证

### 先红后绿

实现前先运行新增回归：

- `test/discussions.test.js`：因 `src/discussions.js` 不存在而 exit 1。
- `test/index.test.js`：3 个失败（工具数、Host 命令、缺 systemPrompt 时工具数）。
- `test/board.test.js`：1 个失败（没有认证 commands 通道与 after 游标）。
- `test/backup.test.js`：3 个失败（`b_project_discussion` 缺表）。

另将 `null` 输入加入共享操作回归，先实测 `TypeError` / exit 1，再修为结构化失败。两路只读审查后，receipt 返工增量用例先红（旧实现只有 1 条 receipt），guard 生产用例先红（没有 inbox 接线），活动信号用例先红（字段 undefined）；修复后聚焦回归转绿。没有把这些失败写成通过。

### 全量与静态验证（2026-12-07 → 2026-12-08）

使用指定 Node **v24.21.0**：

- 当前 v16 工作树（2026-12-08）：`node --test "test/*.test.js"` → **439 pass / 0 fail**，exit 0。
- 先前 v15 HEAD `6a6c04f`（2026-12-07）曾实测 435/435；审查新增用例后不能把该数字当成当前版本结果。
- `node scripts/smoke.mjs` → 新增 Project 讨论 seq/幂等/增量段后输出 **SMOKE OK**，exit 0。
- `node scripts/verify-profile-install.mjs --selftest` → **13 个正反例，SELFTEST OK**，exit 0。
- `node --check ui/client.js`、`node --check src/index.js` → exit 0。
- `git diff --check` → exit 0。

这些命令覆盖 SQLite、权限、状态机、迁移、UI 源码契约和安装形状，**不等于真实浏览器点击**。

### 真库备份、副本迁移与重载

- 在线一致性备份：`C:\Users\kuro\.dsh\mind-data\private\backup\mind-index-2026-12-07T09-12-31-263Z-2ca89b1446c5.db`。
- 备份时源库为 v14；源库与备份均 `integrity_check=ok`；160 条 `b_items` 及既有权威表逐项相等；`b_project_discussion` 在旧库中明确为“不适用（缺表）”，不是伪报 0 行。
- `scripts/preflight-migrate.mjs` 只打开系统临时目录中的副本，v14 → v15 为 `pass` / exit 0；160/160 条记忆 id、多重集 hash 与 vocab 均一致，源库未改。
- desktop profile 的 `node_modules/dsh-mind` 已核实为 Junction，目标 `C:\Users\kuro\.dsh\repos\dsh-mind`。
- 2026-12-07 的 `include:dsh-mind` 禁用与启用均返回 `application=applied`、`warnings=[]`；没有重启整机。上述加载证据只对应当时的 v15；最终 v16 的备份/中态漂移与真实加载见下一节，不混为同一时点。
- 重载后读取现有 Web GUI 同一地址的 `/mind-board/snapshot`，HTTP 200，`schemaVersion=15`，既有任务/席位/项目仍可见。
- 根 Lead 随后通过真实 `discussion post` 在 `repos` 写入 `seq=1`，正文含唯一标记 `P9-LIVE-d2160978-001`；以同一 `client_id=p9-live-d2160978-001` 重发返回 `created=false` 且仍为 `seq=1`。art-p1 另用 `node:sqlite` **readOnly** 打开真库，实读 `user_version=15`、`repos` 仅 1 行，kind=discussion，dedup_key=`["client","p9-live-d2160978-001"]`；只读查询 exit 0，没有调用 `openIndex()`。这是真实工具发送与持久化证据，仍不是 GUI 点击证据。

### 最终真实验收（2026-12-08，由 Lead/用户执行）

- Lead 对最终代码提交 `0c7878f` 独立复跑 **439/439**、`SMOKE OK`。禁用→启用 `include:dsh-mind` 均 `application=applied`；`http://127.0.0.1:6028/mind-board/snapshot` 随后出现 `discussionSeq / discussionActivityAt`，证明最终 Host 而不是旧中态已加载。
- **真实工具回复**：repos discussion `seq=1`（P9-LIVE-d2160978-001）→ t10 `dispatch seq=2` → `receipt seq=3`。回复确认看到唯一标记且未修改文件；重复 reply 返回 `existing=true / dispatched=false`，`after=3` 无新增；重载后原消息仍在。t10 已由 Lead close done。
- **真实 GUI 回复**：用户在现有 6028 页面发送 `P9-GUI-001` → `discussion seq=4`；点击指定 art-p1 后形成 t11 `dispatch seq=5` → `receipt seq=6`，正文逐字为“已看到 P9-GUI-001”，`submitAuth=session`；刷新后原讨论与回复持久化，t11 已由 Lead close done。
- art-p1 通过生产 `intent show` 读回 t10/t11 的结果、attempt=1 与 done 验收；再用 `node:sqlite` **readOnly** 独立读取真库，确认 `user_version=16`、repos 恰有 seq1…6 且每个意图只有一对 dispatch/receipt，receipt 原始 body 均为 NULL（正文继续由 attempts 投影）。八张权威表实数：items 169、seats 4、intents 11、attempts 10、projects 3、project_events 14、team_links 0、discussion 6。
- 2026-12-08 的在线备份为 `C:\Users\kuro\.dsh\mind-data\private\backup\mind-index-2026-12-08T08-50-03-361Z-c5a62e7a48b2.db`，备份时八表逐项一致。由于当时真库已被某个中态迁到 v16，副本预检按设计返回 exit 2（当前版本不重复迁移），**这不是 v15→v16 的 pass 证据**；最终 Host 的加载证据来自上述 applied 与新增字段实读。

## 尚未验证与后续阶段

- 非 owner 的 LiveShare Peer、多浏览器并发、窄屏/长文、键盘与明暗双主题的视觉检查仍未做真实验证；真实 GUI 已证明的是上述一次最小发送/指定回复/刷新流程，不外推成所有环境。
- 非 ready、跨项目、未绑定、越权提交其他 intent、guard 安装失败与返工增量已有自动反例/生产入口用例；真实子代理与 GUI 的两次成功链路也已留证。
- 本切片仍不实现订阅、私窗转发、随机出场或完整多人群聊平台。后续若需要更丰富能力，应先有新真实需求，不把当前验收结果冒充平台级覆盖。

## 多 Peer 只读回复（P9b，2026-12-08，t-13）

### 能力

`discussion reply` 多了一个可选参数 `seat_ids`（string[]）：一次把**同一条** `discussion` 派给多个本项目 `ready` 席位。`seat_id` 与 `seat_ids` 互斥；`seat_ids` 为空、含空值、含重复之外的坏值时明确失败，重复列出的同一席位只算一次。

- 每个席位各自 `openIntent` 一个任务、各写一条 `dispatch`，**不共享 intent**；单席位 `reply` 与多席位都以同一份实现派发，结果形状上单席位保持原样（不新增 `multi / results`）。
- **先整批校验，再逐席位派发**。任一席位不存在 / 归档 / 跨项目 / 非 ready，整批拒发（`ok=false`），不留下半批，也不先开任务。
- **逐席位独立执行**：某席位宿主派发失败（子代理未返回可靠成功）只记录在它自己那行，其他席位照常派发；整体 `ok=false`，`reason` 汇总失败项，`results[]` 逐席位给出 `ok / intentId / dispatchSeq / attempt / existing / dispatched / state`。
- 幂等沿用单席位既有查询：同一 `seq` + 同一席位重放返回 `existing=true / dispatched=false`，不再调用宿主 `subagent`，不新增 dispatch 行；重开数据库后仍成立。

### 与“第二套回执权威”的关系

没有新增。多席位只是多了多个独立 intent，receipt 仍由 `submitIntent` 在该席位自己 intent 的 attempt 上自动投影一次；`b_project_discussion` 的 receipt 行依旧 `body IS NULL`，正文继续由 `b_attempts` 提供。`discussions.js` 里 `dispatchReplyToSeat()` 是单席位派发的唯一实现，`seatRejection()` 是席位校验的唯一实现，`replyMany()` 只是逐席位编排。

### 谁产生 / 谁消费 / 哪条测试

| 字段或行为 | 谁产生 | 谁消费 | 哪条测试证明接上 |
|---|---|---|---|
| `seat_ids` 请求参数 | agent 工具的 `discussion reply`（`src/index.js` schema） | `discussions.js` 的 `reply()` → `replyMany()` | `多 Peer：一次指定多个 ready 席位…`（bad-input 用例另有拒绝组合） |
| `multi / seatIds / results` 结果 | `replyMany()` | agent 工具返回与调用方 | 同上；单席位用例断言 `results` 不存在、`multi` 不出现 |
| 每席位独立 dispatch | `dispatchReplyToSeat()` → `appendDiscussionInTx()` | `submitIntent` 的 `projectDiscussionReceipt()`、时间线 GUI | 同上：断言 3 条 dispatch / 3 个不同 intent |
| 同 seq+同席位幂等 | 既有最新 dispatch 查询 | 重放调用方 | 同上与 `坏席位整批拒发…` 用例 |

### 已执行验证（2026-12-08，art-p1）

- 先红：实现前新增 3 条回归全部失败（`reply 需要 seat_id`），0/3。
- 后绿：`node --test test/discussion-multi-peer.test.js` → 3/3。
- 全量：`node --test "test/*.test.js"` → **442 pass / 0 fail**（439 基线 + 3 新增，既有用例未改）。
- `node scripts/smoke.mjs` → `SMOKE OK`。
- `node scripts/verify-profile-install.mjs --selftest` → `SELFTEST OK（13 个正反例）`。
- `node --check src/index.js`、`node --check src/discussions.js`、`git diff --check` → exit 0。
- 执行环境 Node **v24.22.3**（本机 `node` 不在 PATH，用绝对路径）。

### 未覆盖边界（不冒充完整多人群聊）

- **真实多席位回复没验证**：本轮没有创建真实讨论消息、没有派真实子代理、没有重载，因此“多个真实子代理各自回复并投影 receipt”只有自动测试覆盖。
- **GUI 没有多选**（P9b 当时的现状）：看板是单席位下拉 + 单席位「请求只读回复」，只发 `seat_id`；`/mind-discussion` 命令接受 JSON 所以能透传 `seat_ids`，但没有 GUI 验证。→ **已由下文「GUI 多选席位（P9c）」取代**。
- 没有订阅/提醒（delivered/seen/unread 与已读分离）、没有随机出场、没有回复线程化、没有编辑/删除，也没有跨项目多席位。
- 没有并发保护意义上的调度器：多席位是**顺序**派发（逐席位 await），派发耗时随席位数线性增长；真实多席位下的超时/重试行为未知。
- 没有“取消整批”能力：某个席位失败后，已派出的席位任务照旧，需要逐个人工处理。

## GUI 多选席位（P9c，2026-12-08，t-14）

> 上面 P9b 一节里“**GUI 没有多选**”那条描述已被本节取代；其余 P9b 结论不变。

### 能力

看板「讨论」页的 ready 席位选择从单选框改为 **checkbox 多选**：

- 只列**本项目**的 `ready` 席位；首帧默认勾上第一个 ready 席位（至少一个）。
- 用户主动全部取消后保持「空选」状态，**不自动回填**；此时每条 discussion 的「请求只读回复」按钮禁用，不能派发。
- 按钮文案按全部选中席位显示：`请求只读回复 · dev-p1, ops-p1`。
- 提交时**统一发 `seat_ids`**（`action: 'reply', project_id, seq, seat_ids: [...]`），**绝不同时发 `seat_id`** —— 服务端两者互斥。调用仍经 `remote.commands.execute → /mind-discussion`，**没有新增 HTTP 写路由**。
- 逐席位结果：全成功 → 状态行显示「已派发到 A, B」；部分失败 → 失败席位在 `role="alert"` 里点名（`A（原因）、B（原因） 个席位派发失败`），**不显示派发成功**，成功的席位 dispatch 照常进时间线；整批被拒（`ok=false` 且无 `results`）→ 显示服务端 `reason`。
- **Lead 复验收尾（45e3ec2 之后）**：字典缺省翻译器原先只查字典、不处理 `{name}`，宿主若不做替换通知会露出 `{seats}` 原文——现缺省分支自己替换；同一讨论对已派过席位的重复请求（`existing=true / dispatched=false`）原会落进「已派发到」谎报，现单独提示「已派发过，未重复发送」。两条各被一次变异咬红后还原复绿，全量 **450/450**。
- **Lead 二次收尾（71f736b 之后）**：宿主 `t(key, params)` 对未收录词条原样返回 key 时，界面会露出 `discussion.xxx`；现命中即用宿主返回，未命中原样返回 key 时交给本地字典兜底（同时补上英文/中文 `{name}` 替换）。测试桩改为模拟“宿主词表落后于插件”这条真实路径，该回归被一次变异咬红后还原复绿。
- 只读项目（`state !== 'active'`）时 checkbox 一并禁用，与发讨论、请求回复一致。

### 新增派生状态（回答「谁产生 / 谁消费 / 哪条测试」）

| 字段或行为 | 谁产生 | 谁消费 | 哪条测试证明接上 |
|---|---|---|---|
| `seatIds: string[]`（选中集合） | checkbox 的 `onChange`；换项目 effect 重置 | 按钮禁用判定、按钮文案、`requestReply` 的 payload | `多选：勾选席位 → payload 含 seat_ids…` |
| `selectedSeatIds`（过滤掉不再 ready 的项） | 渲染期从 `seatIds ∩ readyIds` 派生 | 同上 | 同上 |
| `discussion.dispatchedMulti` / `discussion.partialFailure` 文案 | `requestReply` 消费 `replyMany` 的 `results` | 状态行 / 告警行 | `全成功时状态行…`、`部分失败在 UI 点名…` |
| 换代替换时释放 `inFlight.current` | `load` effect 的 cleanup | 下一次 `load()` 的单在途闸门 | `在飞时换代…inFlight 必须被释放` |

### 已执行验证（2026-12-08，art-p1）

- 先红：实现前 `node --test test/discussion-multi-select-ui.test.js` → **0/5**（席位选择仍是单个 `<select>`，找不到 checkbox）。
- 后绿：实现后 `node --test test/discussion-multi-select-ui.test.js` → **6/6**。
- 变异校验（临时改 `ui/client.js` 后还原，证明测试真的能咬住）：
  - 发 `seat_id` 而非 `seat_ids` → 4 条红；
  - 忽略 `results` 里的失败项 → 部分失败那条红；
  - 空选不禁用按钮 → 多选那条红；
  - `load` 的 finally 不清 `inFlight` → 单在途那条红；
  - effect cleanup 只 `generation++` 不置空 `inFlight.current` → 换代那条红。
- 全量：`node --test "test/*.test.js"` → **448 pass / 0 fail**（442 基线 + 6 新增）。
- `node scripts/smoke.mjs` → `SMOKE OK`。
- 执行环境 Node **v26.13.1**（本机 `node` 不在 PATH，用 `D:\nodejs\node.exe`）。DOM 用 `linkedom 0.18.15`（devDependencies）。

### 未覆盖边界

- **没有在真实 GUI 里点过**：本轮不重载、不做真实点击，多选、按钮文案、部分失败提示都只有 linkedom 渲染级自动测试覆盖；Host 加载 `ui/client.js` 后的实际观感未验证。
- **没有真实多席位回复链路**：没有为验证造势讨论消息，`seat_ids` 派发到真实子代理、各席位 receipt 回填时间线这条链路仍未实测。
- **linkedom 与浏览器有已知差异**，测试夹具里显式补齐而不是让组件迁就：`checkbox.click()` 不翻 `checked`/不发 `change`、`select.value` 只读、`Event` 派发时 `target` 为空。真实浏览器行为只有人工点击才算验证。
- 窄屏布局、双主题下多选 checkbox 的换行与对比度未验证。
- 换项目时用「点击 option」会被 linkedom 的 `target` 缺陷吞掉事件，所以**项目切换只验证了只读项目（静态断言），没有验证“切到另一 active 项目后重建列表”**。
