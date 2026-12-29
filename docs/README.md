# dsh-mind 文档索引

> 只列随仓库发布的文档。运行状态以 `STATUS.md` 为准，表结构与派生列以 `src/db.js` 为准。

## 现行（有读者，需要维护）

| 主题 | 文档 |
|---|---|
| 当前实现状态 | [STATUS.md](STATUS.md) |
| 四层记忆、Lead 私聊回顾、成员交卷回顾与后台补查、岗位共享与复用核验 | [LEARNING.md](LEARNING.md) |
| 备份、迁移预检、部署与恢复判据 | [DEPLOY-PRECHECK.md](DEPLOY-PRECHECK.md) |
| 开发、验证命令与发布边界 | [DEVELOPMENT.md](DEVELOPMENT.md) |
| 派活状态机与授权 | [delegate-shape.md](delegate-shape.md) |
| 项目群聊方案与实现契约（「心智空间 · 群聊」） | [DISCUSSION-GROUP-CHAT.md](DISCUSSION-GROUP-CHAT.md) |
| 跨 scope 策略：谁能看见什么 | [scope-policy.md](scope-policy.md) |
| 已延期事项与重开条件 | [DEFERRED.md](DEFERRED.md) |

## 历史（设计稿或切片档案，不再按现状维护）

> 这些记录**当时的设计意图或切片范围**，不代表现在的做法。与代码不一致时以代码和 `STATUS.md` 为准，不要照抄。

| 文档 | 状态 |
|---|---|
| [PROJECT-DISCUSSION.md](PROJECT-DISCUSSION.md) | P9 最小派单切片（`discussion/dispatch/receipt` 与 `intent submit` 投影）的契约与验收档案。现已被「心智空间 · 群聊」（`room.js` 单一房间服务）取代；保留其存储迁移与早期验收记录供追溯。 |
| [memory-spec.md](memory-spec.md) | 记忆层设计定稿 v2。已被 `spec-risk.md` 判定"不能直接照着实现"；其中"每轮注入标题 top-20"没有实现，现行是 `turn-context.js` 的窄口径（见 `STATUS.md` §一·五）。 |
| [org-skeleton.md](org-skeleton.md) | 组织层设计骨架。三个岔路至今没有全部拍板；`doesNot`/`selfCheck`/红线/共识均未实现。 |
| [seat-catalog.md](seat-catalog.md) | 目录层形状。变化计数一节已结案不做。 |
| [REJECTED-IDEAS.md](REJECTED-IDEAS.md) | 已否掉方案的判定与重开条件。 |

## 评审记录（按日期）

| 文档 | 内容 |
|---|---|
| [DESIGN-REVIEW-FULL.md](DESIGN-REVIEW-FULL.md) | 2026-12-10 全层设计审查：目的→记忆→组织→工作流→工程，含 7 条按严重度排序的缺陷。 |
| [CROSS-REVIEW-2026-12-10.md](CROSS-REVIEW-2026-12-10.md) | 2026-12-10 交叉评审（外部视角）：设计方向 / 方案可行性 / 代码与文档规范，附 5 件可执行事项与逐条证据行号。 |
| [spec-risk.md](spec-risk.md) | memory-spec 的实现风险清单（5 处阻断、6 处需定口径）。 |
