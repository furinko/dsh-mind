# 已延期 / 已接受的事项（带重开条件）

> 写于 2026-11-30，组织层第一次闭环跑通之后；2026-12-03 复核并移除已解决的 pinned / abandoned 条目；2026-12-21 复核，把已由后续提交解决的条目改为现状并保留重开条件。
> 规则：**每条只写"现在为什么不做"和"什么条件下重开"**，不写待办清单式的愿望。

## 一、主路授权（`child_session_id`）——**已由绑定回填解决**

- **现状**：派发回执仍不含子会话 id（`delegate` 回执 `child:null`），所以“回执直接给出子会话 id”并不存在；但子代理按首条消息完成 `org bind` 后，绑定在同一事务回填真实 `child_session_id`（`src/index.js` 的 bind 分支），之后不带 token 交卷可按 `auth='session'` 通过；`org bind` 的 `seat_id + intent id + token`/根会话路径仍是授权依据。
- **`submit_auth` 的正确读法**：可能是 `session`（绑定回填后的子会话主路）、`owner`（项目负责人汇总）、`seat`（责任席位跨 root）或 `token`（一次性备路）之一。不要用“全是 token 且 `child_session_id` 全 NULL”推断主路缺陷——那是旧环境或未绑定样本的事实。⚠ 权威在 `src/intents.js` 的 `submitIntent` JSDoc，本文只做索引。
- **验收权限现状**：任一 Lead 根窗口可验收/打回/取消；已绑定活跃的项目 owner 席位可验收/打回本项目其他成员提交，但 owner 自交或本席位任务不能自审；`cancelled` 仅 Lead。
- **不再实施的原方向**：不需要 `b_intents.parent_session_id`，也不需要重引入 `host-probe` 一类探针字段（已随 Host-P0 移除，不要把它变成依赖）。
- **重开条件**：若未来需要在 `org bind` 之前就观测“已派发、目标会话尚无事件”，才需请宿主在派发回执里返回子会话 id；在此之前只做绑定后的关联与观测。

## 二、「已派发、目标会话尚无事件」告警——**未实现（有意）**

- **现状**：`child_session_id` 只在 `org bind` 成功后回填；绑定前没有权威子会话 id，不能按“尚无事件”告警。
- **重开条件**：宿主派发回执直接返回子会话 id，或出现绑定前的真实观测需求并能拿到该 id；届时再定判据。

## 三、其余已接受项

| 项 | 现状 | 重开条件 |
|---|---|---|
| `closed_at` | 已写可读：`getIntent`/`closeIntent` 返回 `closedAt`；仅未用于 `intent list` 排序 | `intent list` 需要按完成时间排序时 |
| `tool_verify_at` | `remember`/`correct`/去重合并可写入（`toolVerifyAt → tool_verify_at`）；过期的诊断在 `health`/`maintain` 标 stale，不降成熟度 | 出现“工具过期要降级”的真实场景 |
| 通用记忆自动提炼与 `maturity` 自运转 | 完整模式已支持[按工单整理岗位经验](LEARNING.md)。普通对话尚未自动提炼，通用记忆的冲突归因与自动处置仍待设计。已有只读体检 `runMaintain`、`health` 和 `scripts/maintain.mjs` | 有稳定抽取质量与可归因反馈后再评估 |
| `## 待处理` 的 ⏳ 行不带项目前缀 | 只有 id | 多项目并行、id 不足以定位时 |
| 召回只有词面 | **默认**仍只有词面 bigram；可选语义通道 v17 已落地（`embed.js`，未配 `MIND_EMBED_ENDPOINT/MODEL` 时零开销、全走词面） | 有真实误召回/漏召回查询集与 provider 成本数据后再调阈值权重 |
| **按人/按项目归档岗位经验** | 岗位级条目的 `owner` **默认是 `lead`**，写入时显式填 `owner: project:<id>` 才会投影到所属项目 | 出现"按项目回看某岗位经验"的真实需求时——那需要补写 `owner`，或改 remember 的缺省（缺省一改，旧数据仍不投影，得同时想清楚迁移） |

## 四、这一栏存在的理由

今天所有"临时记一下"的东西，最后都以两种方式死掉：**要么被忘掉，要么被当成已经做过**。
写在一处、带重开条件，至少让它死得明白。
