# Project 讨论区：最小真实纵向切片（P9）

Updated: 2026-12-07

## 范围

本切片只提供三件事：

1. 在现有「心智看板」React `main` 插槽中按 Project 查看统一时间线；Lead/当前用户可发送讨论，SQLite 在项目内分配递增 `seq`，以 `after=seq` 做严格增量读取，重开数据库后仍可读。
2. Lead/当前用户可对一个 `discussion` 消息显式指定本项目 `ready` 席位，经现有 `intent open → delegate → submit` 产生真实只读回复。用户不选择 receipt 类型，系统不随机挑人。
3. 时间线统一显示 `discussion / dispatch / receipt`，其中派发与回执的当前状态来自既有 `b_intents.state`。

**不实现**：订阅推送、私窗转发、随机出场、完整多人群聊平台、消息编辑/删除、第二套 receipt 或 artifact 权威。本页以 3 秒轮询调用 `after=seq`，不是订阅。

## 单一操作与权限

- `src/discussions.js` 的 `executeDiscussion()` 是 `list / post / reply` 的唯一业务实现。
- agent 调 `discussion` 工具；Web GUI 通过 `remote.commands.execute()` 调 `/mind-discussion` Host 命令；两者进入同一函数。
- GUI 不新增 HTTP 写路由。既有 `/mind-board/snapshot` 仍只有 GET/HEAD 的只读看板，讨论正文也不经这条无鉴权路由输出。
- 根 Lead 可按项目读取、发送和请求回复；普通子代理只能读取当前活跃绑定席位所属项目，不能以 `post` 冒充 Lead，也不能以 `reply` 绕过 Lead-only 的 `delegateIntent`。
- `reply` 只接受同一项目、active 且 `seatStatus().ready === true` 的席位。跨项目、归档、非 ready 或无宿主身份的调用均拒绝。

## 数据与状态权威

`b_project_discussion`（schema v15）以 `(project_id, seq)` 为主键。取号只有一个实现，在 `BEGIN IMMEDIATE` 事务内读取 `MAX(seq)+1`；不同项目各自从 1 开始。

| 行类型 | 谁产生 | 谁消费 | 哪条测试证明接上 |
|---|---|---|---|
| `discussion` | Lead 的 `post`；正文存本表；可选 `client_id` 生成结构化幂等键 | GUI/工具的统一时间线 | `讨论消息：项目内 seq 递增、client_id 幂等、after 增量读取且重开库仍在` |
| `dispatch` | Lead 的 `reply`；保存 `intent_id / seat_id / in_reply_to_seq`，状态不另存 | GUI 显示任务状态；`submitIntent` 找到投影目标 | `指定就绪席位：真实 delegate/submit 路径自动投影一次回复，返工也不复制 receipt` |
| `receipt` | `submitIntent` 在同一事务中自动追加一次；同 intent 幂等 | GUI 显示真实回复 | 同上；并检查原始行 `body IS NULL` |

`dispatch` 的说明文字由动作与目标派生；`receipt` 的 `body / attempt` 从现有 `b_attempts` 投影。时间线不复制交卷正文，也不复制 artifacts。重复请求同一讨论、同一席位会复用原任务；合法拒收返工沿用同一 receipt 游标并展示最新 attempt，**已经读过旧 seq 的增量客户端不会另收到一条“正文已更新”事件**，这是本切片未解决的修订通知边界。

新增 `intentState / intentLastError / attempt` 均为读取时投影：生产者是现有 `b_intents / b_attempts`，消费者是时间线 UI 与工具返回；上述回复测试同时断言状态、attempt 与唯一性。

## 已执行验证

### 先红后绿

实现前先运行新增回归：

- `test/discussions.test.js`：因 `src/discussions.js` 不存在而 exit 1。
- `test/index.test.js`：3 个失败（工具数、Host 命令、缺 systemPrompt 时工具数）。
- `test/board.test.js`：1 个失败（没有认证 commands 通道与 after 游标）。
- `test/backup.test.js`：3 个失败（`b_project_discussion` 缺表）。

另将 `null` 输入加入共享操作回归，先实测 `TypeError` / exit 1，再修为结构化失败。没有把这些失败写成通过。

### 全量与静态验证（2026-12-07）

使用指定 Node **v24.21.0**：

- `node --test "test/*.test.js"` → **435 pass / 0 fail**，exit 0。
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
- `include:dsh-mind` 禁用与启用均返回 `application=applied`、`warnings=[]`；没有重启整机。
- 重载后读取现有 Web GUI 同一地址的 `/mind-board/snapshot`，HTTP 200，`schemaVersion=15`，既有任务/席位/项目仍可见。
- 根 Lead 随后通过真实 `discussion post` 在 `repos` 写入 `seq=1`，正文含唯一标记 `P9-LIVE-d2160978-001`；以同一 `client_id=p9-live-d2160978-001` 重发返回 `created=false` 且仍为 `seq=1`。art-p1 另用 `node:sqlite` **readOnly** 打开真库，实读 `user_version=15`、`repos` 仅 1 行，kind=discussion，dedup_key=`["client","p9-live-d2160978-001"]`；只读查询 exit 0，没有调用 `openIndex()`。这是真实工具发送与持久化证据，仍不是 GUI 点击证据。

## 尚未验证与后续阶段

- **判据⑥的真实 GUI 最小用户操作尚未完成。** 当前执行会话没有浏览器控制工具；源码审查、React 轻量渲染夹具、命令 mock 和 HTTP 快照都不能证明点击发送、真实回复、唯一性及页面刷新持久化。不得据此宣称 GUI 已可用。
- 尚需根 Lead 对上述真实 `repos/seq=1` 指定 `art-p1` 请求回复，检查只有一个 dispatch 与一个 receipt；还需用户在现有页面完成同样的发送/回复操作并刷新页面核对原 seq 与正文。Lead 的真实工具发送已经完成，不替代其中任何一项 GUI/回复验证。
- 真实子代理回复与真实 GUI 操作需要同一轮留证；假 `tools.execute` 的回归只证明生产编排与投影，不冒充模型实际回复。
- 非 ready 状态、跨项目与未绑定身份已有自动反例；非 owner 的 LiveShare Peer 与多浏览器并发未做真实验证。
- 下一候选阶段应先完成上述真实操作，再决定是否值得做订阅、消息修订通知或更完整的群聊能力；本切片不提前实现这些扩张。
