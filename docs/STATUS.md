# 当前状态（v3）

Updated: 2026-11-30。**本文件只写"现在是什么样"，历史见 git 与 `归档/`。**

---

## 一、数字（实测，2026-11-30 10:26 采）

```
分支 v3 · 版本 3.0.0-alpha.1 · 测试 244 全绿（node --test "test/*.test.js"，npm test 已改指向它）
真库 ~/.dsh/mind-data/mind-index.db · schema v9（src/db.js SCHEMA_VERSION = 9）
b_items 52（active 51 / retired 1）· 带 ifWrong 22
b_seats 1（repos/art-p1 ← post:plugin-eng）· b_posts 1 · b_edges 1 · b_intents 2（done 1 / abandoned 1）
工具面 9 个名字，实际 7 个原语 + 2 个占位：
  实装 remember / recall / forget / correct / status / org / intent
  占位 artifact（not_implemented）、delegate（只把调用者指回 intent delegate）
装配：2 段（目录层 mind:catalog · 提炼指令 mind:extract）
检查点：wal 现场 4.18 MB，stale checkpoint 轮不到——要 shrink 必须做一次全量 checkpoint
```

## 二、已经打通的链路（每一环都有真机证据）

```
岗位卡 mind-data/posts/<id>.md → 扫描 → b_posts（仓库里的 members/ 现在只剩 _template.md）
席位  org 原语 / 事件 → b_seats（图边 b_edges 是派生投影）
装配  每轮拼出「## 我的记忆 / ## 我的席位」→ 真进了模型上下文
提炼  模型在真任务里自己调 remember（20 分钟任务从 0 次 → 6 条）
闸门  ifWrong 必填 / evidence ≤50 / title ≤60 在真实调用里拒过 3 次，零写入
召回  同 scope 内命中（跨项目靠 post scope，跨席位不可见——设计如此）
```

## 三、没做的（明确，不是遗漏）

| 缺口 | 现在为什么不做 |
|---|---|
| `artifact` 原语 | 仍是占位（`not_implemented`）；见 `DEFERRED.md` |
| 召回语义（只有词面 bigram） | `b_edges` 只 1 条，融合空的东西没意义；先攒真实查询 |
| `maturity` 空转（`outcome` 基本 null） | 需要真实任务累积 |
| 同义改写没去重（Jaccard 0.9 拦不住） | 等 20+ 条真实记忆再调阈值 |
| `seat:` 孤儿记忆（写进不存在的席位就永久不可见） | `b_orphan_scope` 目前只管 `post:`，待加 seat 维度 |

## 四、组织层：现状与下一条

目标链 `用户提问 → Lead 判断 → 派给席位 → 交付 → 汇报` **已在真库跑通一次完整闭环**（`t-2`：delegate → 子代理交卷 → close done），靠的是 `submit_token` 备路（宿主不回传 `child_session_id`，见 `DEFERRED.md` 第一节）。

**下一个缺口**：界面上看不见（`ui/` 不存在，没有项目群聊/三屏），任务的可见性只靠目录层文字。

三条约束（不能越过）：
1. 子代理创建只能发生在**工具调用**里——装配期同步、零 await 是硬约束
2. **不许"每轮自动派活"**：不派只是慢，派错是错
3. **不许新增第二份席位状态**：`b_seats` 是权威，任务只引用 `seat_id`

## 五、工程纪律（全部来自真实事故）

| # | 纪律 | 从哪来 |
|---|---|---|
| ① | 规则必须从**生产入口**测（`apply()` / hook / provider） | `search_text` / `trust` / `knownPosts` / `b_posts` 四次同型 |
| ② | **派生字段**遍历全表重算比对 | 同一事实两处，七次 |
| ③ | 断言必须**能咬人**（先造 bug，必须变红） | 指纹测试第一版两种实现都能过 |
| ④ | **并列状态必须有序**（写清"相遇时谁赢"） | 席位四态、预检四态 |
| ⑤ | 比较用的键**不许是拼串**（用元组 / JSON） | 指纹碰撞 → 假绿 |
| ⑥ | 加一条规则，先造一个**能同时触发它**的输入 | 新条目与旧总括句互相否掉 |
| ⑦ | 接线时**照抄一个已在真机跑通的同类调用** | `{ id }` vs `{ name: 'mind:catalog' }` |

> 七条背后是同一句话：**同一个事实只要存在两处，一处改了另一处不动，而且不报错。**

## 六、哪里看什么

| 要找什么 | 去哪 |
|---|---|
| 部署 / 迁移 / 重启预检 / 真库对账 / 判读表 | `docs/DEPLOY-PRECHECK.md`（**唯一出处**） |
| 设计定稿与偏差 | `docs/memory-spec.md`（顶部有偏差表，**可执行真源是 `src/db.js`**） |
| 组织模块骨架 | `docs/org-skeleton.md` |
| 已考虑并否掉的方案（含重开条件） | `docs/REJECTED-IDEAS.md` |
| 工具跑法 | `scripts/`（采 / 比 / 算 / 预检 都有测试） |
