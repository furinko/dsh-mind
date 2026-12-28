# 派活形状 · 实现者照此写

> **设计稿，不是实现契约**。以真机事实为准（第七节记录派活闭环的实测结果）。
>
> **P1b 现行口径（2026-12-02）**：可执行真源是 `src/db.js`（2026-12-14 合并后 schema v23；讨论时间线仍是 v15/v16 那两级，未改动）与 `src/intents.js`。状态为 open/delegated/submitted/rejected/done/cancelled；attempts 保存每轮交卷、验收与验收主体，rejected 可 reopen，cancelled 与拒收分离。项目 owner 可审本项目成员提交但不能自审；owner 综合交卷只能由 Lead 最终验收。Lead 是组织级单一身份，根会话是其工作窗口。Team 只存一对多身份引用。`abandoned` 只存在于迁移前的历史数据（v10→v11 已按"交没交过卷"拆成 rejected / cancelled），不是新出口。
## 一、状态机 6 态

| 状态 | 入口 → 出口 | 谁有权写 |
|---|---|---|
| `open` | 新建（Lead 写 title+criteria）→ `delegated` / `cancelled` | Lead |
| `delegated` | delegate 投递成功 → `submitted`；投递失败回退 → `open`；→ `cancelled` | 该次派发的子会话提交；Lead 取消 |
| `submitted` | 子代理交卷 → `done` / `rejected`；→ `cancelled` | Lead（`intent close`） |
| `rejected` | 验收打回 → `open`（`reopen`，note 写清怎样才算改好）；→ `cancelled` | Lead |
| `done` / `cancelled` | 终态 | Lead |

**每个非终态都必须有出边**——已写成枚举断言（`INTENT_STATES` 的 6 个状态逐个断言能被某个动作推走）。这条比任何单点修复值钱：它今天拦下过两次死锁，两次都是靠人眼发现的。

> **2026-12-28 核对补充（尚未改代码）**：表中 `delegated → open`（投递失败回退）目前只覆盖 `delegateIntent` 同步调用失败时的 `rollbackDelegatedIntent`；子会话在运行期报错（如模型额度耗尽、未能 `submit`）卡在 `delegated` 时，现行代码没有非终态回 `open` 的出口（`reopen` 限 `rejected`，`close(rejected)` 限 `submitted`，`delegate` 限 `open`），只剩终态 `cancelled`。此外 `delegateIntent` 每次预占会把 `child_session_id` 置 `NULL`、随后由新绑定覆盖，与下文注释「`child_session_id` 为历史、永不判死」的字面含义不完全一致。运行期失败恢复、`requeueIntent` 与统一模型路由规划见 [DISCUSSION-GROUP-CHAT.md](DISCUSSION-GROUP-CHAT.md) §6A（待实现），落地前以 `src/intents.js` 为准。
`done` 只能从 `submitted` 来；`cancelled` 可从任何非终态来（Lead 关单）。
## 二、`b_intents` 列
业务列 8 + `id` + 两个时间戳 + `submit_auth` = 12 物理列（按"业务列"数是 8）。

```sql
CREATE TABLE b_intents (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, criteria TEXT NOT NULL,
  seat_id TEXT,                 -- NULL=未派；指向 b_seats.seat_id
  state TEXT NOT NULL,          -- open|delegated|submitted|rejected|done|cancelled（abandoned 仅历史数据）
  result TEXT,                  -- 交卷时写（产物引用/结论）；close 不许覆盖
  child_session_id TEXT,        -- **历史**：会话死了仍为真，永不判死
  last_error TEXT,              -- 最近一次投递失败原因（不是状态）
  submit_token TEXT,            -- 一次性凭据；寿命见第三节
  submit_auth TEXT,             -- 'session'|'token'：哪种授权写进来的
  created_at INTEGER NOT NULL, closed_at INTEGER);
```
**命名纪律**：`b_seats.session_id` 是**活指针**（要判死）；`child_session_id` 是**历史**（永不判死）。`submit_auth` 必须落库——只放返回值就"事后分不清"，正是 `checked_at` 只写不读那条路。
**"未结"用补集写**：`state NOT IN ('done','cancelled')`（`org.js` 的归档闸多带一个 `'abandoned'`，只为兼容迁移前的历史行）。枚举写法在加 `submitted` 那一刻就漏过一次。
## 三、授权：主路 + 责任席位 + 备路（P0 后）

| | 授权 | 来源 | 失效表现 |
|---|---|---|---|
| **主** | `callerSessionId === child_session_id` | `execute` 第二参 **`args2.agent.session.id`**（唯一正路） | 不等 → 继续判其他路径 |
| **席位** | 当前会话已绑定本任务的活跃责任席位 | 子代理先以任务 `id + token` 调 `org bind`，写入 `b_seats.session_id` | 未绑定/绑错 → 不命中 |
| **备** | 注入文本带一次性 `submit_token`，submit 必须带且匹配 | 仅当拿不到 `callerSessionId` 或它不等于 `child_session_id` | 缺/不匹配 → 拒，理由点名 |

⚠ **主路在生产上通常不可用**：宿主 `subagent` 工具**不回传会话 id** 时，`child_session_id` 为 NULL ⇒ 比对不成立。**`submit_auth` 全是 `token` 不等于主路实现有问题**，不要据此删掉主路。
⚠ **不许写 `ctx.session` / `ctx.sessionId` / `ctx.agent`**：真机上抛 `cannot get property … without inject`。会话身份只有一个来源：`args2.agent.session.id`。
`submit_token` **不是密码学安全**——只防"另一个会话顺手替别人交卷"，不防恶意。P0 前它曾是唯一实际生效的授权；现在也是子代理首次绑定的凭据与兼容备路，不再是唯一路径。
**token 的寿命 = 状态**：`submit 接受 token ⟺ state === 'delegated' AND token 匹配`。离开 `delegated` 即自动失效，**不要加"放弃时置 NULL"**——状态已表达这件事，再用一个 NULL 说一遍就是第二处写入点。
## 四、三种失败（**走 `tools.execute({name:'subagent'})`，不再自己 `agents.create`**）

| 失败 | state | last_error | 谁清理 |
|---|---|---|---|
| 无 `tools.execute` / `execute` 抛错 | 回 `open` | `派发失败：<msg>` | 无 |
| 回执 `isError !== false` / 形状不可靠 | 回 `open` | `宿主 subagent 工具未返回可靠成功` | 无（无本地资源） |
| 子代理跑失败 / 不回 | **停在 `delegated`** | 不写 | 无；靠 `close` + `cancelled` 收 |

第三条不许回 `open`——那会抹掉"有人试过"，重派会第二次投进同一个死会话。**它的出口是 `close` + `cancelled`**（`done` 只从 `submitted` 来）。所有 `close` 都只接受当前根会话 Lead；子代理与无会话身份的调用一律拒绝。
## 五、注入首条消息（照抄）

```
你是席位 <seat_id>（岗位 <post_id>）。
你被派了一件事：任务 id <intent_id>；要做：<title>；判据：<criteria>
交卷凭据：<submit_token>（下面调用若被拒，把它原样带上）
开工前先调 org bind：{ "action": "bind", "seat_id": "<seat_id>", "id": "<intent_id>", "token": "<submit_token>" }；绑定失败先向 Lead 报告。
完成后必须做两件事，缺一不算交付：
1. 调 intent submit：{ "id": "<intent_id>", "result": "<产物引用或结论>", "token": "<submit_token>" }
2. 回复末尾写一行：交付：<逐条说明判据是否满足>
做不完、做不了、或需要澄清，也调 intent submit，在 result 里写明卡在哪。不要静默结束。
```

**防漂移断言**：模板里反引号包住的每个字段名，都必须在 `intent open` / `intent submit` 的 schema 里；反证——`title` 改成 `claim` 必须红。
## 六、`## 待处理`：只做一行
```
## 待处理
· 1 条已交卷待验收：t-3 整理 docs 过期步骤
```

**第二行「已派发、目标会话尚无事件」→ 删除，不实现。** 原判据要用 `child_session_id` 查 `b_watermark`，而它**恒为 NULL**（见三）——输入不存在，判据永远不会触发。若将来真要做，得先让 id 有第二个来源（例如在事件流里自行归集会话 id 并作为产品数据落库；原 `sessionsSeen` 只是诊断探针字段，已随 2026-12-16 P0 整体移除，不复活）。
## 七、依赖（实测）
1. `import('@deepseek-ai/dsh-llm')` → **证伪**：`Cannot find package`。模块面拿不到，helper 要自己造或从服务面取。（该动态 import 只存在于原 host-probe 诊断，已随 2026-12-16 P0 整体删除；此条为当时实测结论。）
2. 工具侧会话 id → **成立**：`args2.agent.session.id`；其它路径一律抛 `without inject`。
3. 事件流经 hook → 成立（收到 `permission/preset`）；子代理事件是否也流经已实测为**是**。
4. **宿主 `subagent` 工具不回传会话 id** → 成立（`child_session_id=null` 时，通过 `submit_auth='token'` 仍可完成交卷）。
## 八、我最可能错在哪

1. **把"全是 token"读成"主路坏了"**：它更可能是"宿主不给素材"。删主路前先看 `child_session_id` 是否全为 NULL——全 NULL 就是环境事实，不是实现问题。
2. **`submit_auth` / `closed_at` 都可能没人读**：两者现在都没有消费者。三个月后若仍没人跑那条 SQL，它们就是第二个 `checked_at`。
