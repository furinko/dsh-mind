# DEPLOY-PRECHECK：备份、迁移预检、对账与恢复

截至 2026-12-29，结构版本为 **v32**。备份逐项核对 **29 张**权威表，完整清单以 `scripts/backup-mind.mjs` 的 `AUTHORITY_TABLES` 为准。v28 加入群成员与房间设置，v29 加入 `b_mind_settings` 用户设置。v30 新增 `b_learning_events`、`b_learning_runs`、`b_lessons`、`b_lesson_uses` 四张表。v31 新增 `b_lesson_links` 和检索索引，不扫描历史会话或自动归并已有经验。v32 增加 `b_channel_runs`、整理批次的可空列 `linked_count` 和群决策查询索引。

> **这是部署 / 迁移 / 重启预检 / 真库对账 / 恢复的唯一可执行出处。** 其他文档、旧脚本头注释和历史记录只作背景，不另起一套流程。
>
> **2026-12-03 长期授权：源码修改、测试、本地提交、在线备份、真库维护和插件禁用→启用重载无需逐项询问。整机重启只能由用户手动执行；推送到公开远端仍需逐次明确同意。** 真库替换必须先备份、通过副本预检并由用户手动停机，agent 不执行整机停止/启动。

## 0. 不可再写反的事实

- `mind-index.db` 是记忆、组织、任务、交卷、项目及项目事件的**权威存储**，生产工具直接写它；不是可从宿主 session 完整重放出来的可丢弃读模型。
- 当前事件流不具备全量权威状态重放能力。禁止用 `reset()`、`rebuild()` 或“删库后从事件重建”充当备份、迁移或恢复方案。
- `openIndex()` 会按版本执行迁移；预检和备份不得拿它打开真库。备份入口只使用 `node:sqlite` 只读打开源库，再用 `VACUUM INTO` 生成一致性快照。
- 备份只证明所生成的快照通过核对；**不等于已经部署、已经恢复或当前宿主已经加载新代码**。

## 1. 固定环境与路径

以下 PowerShell 变量是本文命令的唯一环境设定。把两个占位符换成本机路径：`Node` 用满足 `engines`（≥24.9.0）的 Node 运行时，`Repo` 用本仓库克隆目录。文档不写死任何人的用户名或机器路径。

```powershell
$Node = '<本机 Node ≥24.9.0 的 node.exe 绝对路径>'
$Repo = '<本仓库克隆的绝对路径>'
if (-not $env:DSH_HOME) { $env:DSH_HOME = Join-Path $HOME '.dsh' }
$MindData = Join-Path $env:DSH_HOME 'mind-data'
$Source = Join-Path $MindData 'mind-index.db'
$BackupDir = Join-Path $MindData 'private\backup'
Set-Location $Repo
```

备份脚本路径解析规则：

1. 源库：命令行 `--source` → `MIND_INDEX_DB` → `DSH_HOME/mind-data/mind-index.db`；未设 `DSH_HOME` 时为 `~/.dsh/mind-data/mind-index.db`。
2. 备份目录：命令行 `--dest-dir` → `MIND_BACKUP_DIR` → `DSH_HOME/mind-data/private/backup`。
3. 精确输出文件：命令行 `--output` → `MIND_BACKUP_FILE`。精确输出优先于目录参数。
4. 未指定精确文件时生成带 UTC 时间与随机后缀的唯一 `.db` 文件；任何已存在的输出路径都拒绝覆盖。

## 2. 在线一致性备份（停机前先做）

```powershell
& $Node (Join-Path $Repo 'scripts\backup-mind.mjs') --source $Source --dest-dir $BackupDir
if ($LASTEXITCODE -ne 0) { throw '备份或核对失败：停止后续部署/迁移/重启准备' }
```

成功输出必须逐项保留，至少包括：

- 实际源库与实际备份的绝对路径；源库标记为 `node:sqlite 只读`。
- 源库、备份的 `PRAGMA integrity_check` 都是 `ok`。
- `user_version` 一致。
- `b_items / b_seats / b_intents / b_attempts / b_projects / b_project_events / b_intent_team_links / b_project_discussion` 的源库与备份行数逐项一致。
- 老库缺表显示 `不适用（源库与备份均缺表，不按 0 行计）`。`不适用` 不等于 0 行，也不等于当前 schema 已完整。

任何打开失败、坏库、完整性错误、版本/表存在性/行数不一致、目标已存在都以非零退出；不得把失败文件当备份。失败时不得改用“直接复制正在写入的 .db”绕过。

## 3. 停机 / 重启前检查

在每次停机或重启准备阶段，由 Lead 明确确认并记录：

1. 本轮改动与差异已审阅，相关测试已有真实退出码；没有执行中的迁移脚本或恢复脚本。
2. 已完成上一节在线备份，退出码为 0，实际源路径就是本次要操作的库；成功摘要和备份路径已留存。
3. 备份核对中不能把缺表的“不适用”抄成 0，也不能只看 `b_items` 而漏掉任务、交卷、项目及 Team 引用表。
4. 若伴随 schema 迁移，必须先完成第 4 节副本预检且结果为 `pass`；`fail / unknown / refused / torn / unreadable` 都不是绿灯。
5. 停机后不再接受生产写入。若停机后复制 `db/-wal/-shm`，三件必须来自同一时点；不能只拿 `.db` 留下仍在 WAL 中的数据。
6. **真正停机和重启由用户手动执行。** agent 不得自动停止或替换整机 DSH，也不能承诺关闭自身后还能成功启动；预检通过不构成整机重启授权。

## 4. 迁移预检：只允许迁移副本

当前副本预检入口是 `scripts/preflight-migrate.mjs`。仍建议显式传源库目录，避免把别的数据根误当本次源库；缺省路径按 `DSH_HOME/mind-data` 解析：

```powershell
& $Node (Join-Path $Repo 'scripts\preflight-migrate.mjs') $MindData
$PreflightExit = $LASTEXITCODE
Write-Output "PREFLIGHT_EXIT=$PreflightExit"
```

它把 `mind-index.db` 及存在的 `-wal/-shm` 复制到新的系统临时目录；源库只读，只有输出中指名的临时副本会进入 `openIndex()` 和迁移梯子。报告里的“副本（实际打开的就是它）”路径必须确实位于临时目录，不能是真库路径。

| 退出码 | 含义 | 处置 |
|---:|---|---|
| 0 | `pass`，已核对副本迁移与源库未变 | 只准许进入下一步人工审批，不准自动迁移真库或重启 |
| 1 | `fail` / 副本迁移抛错 | 停止；保留报告，修副本上的根因后重跑 |
| 2 | `unknown` 或前提不成立 / `refused` | 停止；空集缺依据、版本不在支持范围等都不能洗成通过 |
| 3 | 副本不完整 / `torn` | 停止；在已停机且三件同一时点后重新取副本 |
| 4 | 源库不可读 / `unreadable` | 停止；不要改用可写打开真库来“修好”它 |

边界：此脚本当前只接受 `user_version` v3 至当前目标版本之前；已经是目标版本时会拒绝出迁移报告，这不是失败备份，也不表示需要再迁移。预检产生的临时副本只用于验证，不能未经验证就替换真库。

### 同版本旧群成员表的兼容核对

部分旧库的 `b_group_members` 缺少 `model_override`，即使版本已到 v29 也可能在群成员首次保存时失败。可用只读连接执行 `PRAGMA table_info(b_group_members)` 检查。当前 `ensureRoomTables` 只在列缺失时追加可空的 `model_override TEXT`，不更改版本号或已有设置。

保留第 2 节核验通过的在线备份，在单独的临时副本上连续打开两次。检查完整性、原有权威表行数、原成员字段值和新增列的空值，在副本事务内试写成员设置并回滚。正常重载后按第 5 节再核对一次。旧版本升级仍走本节的迁移预检。

## 5. 真库对账

对账基准必须来自**实际真库的只读快照**，不能拿副本自比，也不能把预期数字抄成实际数字。

### 5.1 停机 / 重启但不变更 schema

1. 保留停机前在线备份摘要。
2. 用户明确同意并完成人工操作后，再次运行第 2 节命令，取得实际真库的新只读快照与摘要；确认输出源路径仍是 `$Source`。
3. 若没有安排业务写入，v32 的 29 张权威表行数应与停机前一致，`user_version` 应一致。持续运行的自动整理也可能更新批次、事件和经验。任何差异都要先归因并记录。
4. 宿主启动后另用 mind `status` 核对实际打开的数据库路径；磁盘路径正确但宿主打开别处，仍算未通过。

### 5.2 伴随 schema 迁移

- v31 到 v32 用隔离副本对比原有 28 张表的所有旧字段。检查旧批次的 `linked_count` 为 NULL，迁移本身不向 `b_channel_runs` 写历史。插件加载后仅补录仍在执行或待验收群单的当前执行会话。若已有新派发，按工单和执行轮次核对新增记录。不要从旧回执推测已被替换的会话身份。
- v30 到 v31 要逐表比较原有 27 张表，检查新增关系表为空，原候选和采用证据完整。用核验过的在线快照作预检基准时，将其放入独立临时目录并命名为 `mind-index.db`。若数据根中存在 `posts/`，同时复制对应岗位卡，保持预检所依赖的目录结构。
- v29 到 v30 要逐表比较原有 23 张表，并检查四张新增表的结构及初始内容。若启动后已有工作，依据对应工单和批次核对增量。设置中的示例试跑只写内存库，不应增加真实工单、席位、学习事件、批次、候选或采用记录。
- 需要暂时停止模型调用时可直接在设置暂停。结构升级后不能仅切回旧代码或下调 `user_version`。确需恢复时保留当前快照并先评估升级后新数据，再按第 6 节配对恢复对应版本的代码和备份。

- 以“停机前备份摘要 + 副本预检报告 + 迁移后实际真库新摘要”三份证据对账。
- `user_version` 必须等于本次批准的目标版本，而不是“版本越高越好”。
- `b_items / b_seats / b_intents / b_attempts / b_projects / b_intent_team_links` 不得因迁移丢行；`b_project_events` 等因明确迁移规则产生的预期增量必须能由预检报告解释。
- 行数对账是最低护栏，不冒充逐字段业务验收。涉及具体任务、项目或席位时，还需用相应只读查询核对关键记录。

## 6. 恢复与恢复演练

### 6.1 先验证所选备份可读、可再生成一致快照

把 `$RecoverySource` 设为第 2 节成功输出中的备份绝对路径，然后执行：

```powershell
$RecoverySource = '<已验证备份的绝对路径>'
$RecoveryCheckDir = Join-Path $env:TEMP 'mind-recovery-check'
& $Node (Join-Path $Repo 'scripts\backup-mind.mjs') --source $RecoverySource --dest-dir $RecoveryCheckDir
if ($LASTEXITCODE -ne 0) { throw '恢复演练失败：禁止使用这份备份替换真库' }
```

这是只读恢复演练，所选备份作为源，新快照落在临时目录。对应版本的全部权威表、版本和完整性必须逐项通过。源备份不会被改写。

### 6.2 真库恢复边界

1. 真库替换前必须先完成一致性备份并通过副本预检；替换前后的停机和启动由用户手动执行，agent 不操作整机生命周期。
2. 保留恢复前真库及对应 `-wal/-shm` 作为回退证据，不删除唯一副本。恢复用的 `.db` 不能与旧 WAL/SHM 拼用，否则可能重放旧事务。
3. **本文故意不提供自动覆盖真库、清理旧 WAL/SHM 或重启的命令。** 这些是需要逐路径确认的人工授权动作，不能把未验证命令当恢复护栏。
4. 人工放置恢复文件后、宿主启动前，先对实际 `$Source` 再跑第 2 节命令。纯恢复的 `user_version` 与对应版本的全部权威表行数必须和所选备份一致，随后才允许申请人工启动。
5. 启动后再按第 5 节核对实际打开路径与关键记录；不能把“文件已复制”写成“恢复已完成”。

## 7. 明确禁止

- 禁止 agent 自动执行整机重启或推送公开远端；自动迁移或覆盖真库也必须先备份、通过副本预检，并由用户手动完成停机。
- 备份实现只维护 `scripts/backup-mind.mjs` 一份；旧 `scripts/check-backup.mjs` 已改为不接收覆盖路径的安全兼容入口，不得恢复旧版“先删固定目标”的实现。
- 禁止在真库上调用 `openIndex()` 做“检查”，因为检查可能直接触发迁移。
- 禁止只复制活库 `.db` 而忽略 WAL，也禁止把旧 `-wal/-shm` 留在恢复文件旁。
- 禁止把缺表写成 0、把 `unknown / na / refused` 写成通过、把测试夹具结果写成真库结果。

## 8. 本文命令的验证范围

- 指定 Node 实测为 v24.21.0。
- `test/backup.test.js` 在隔离临时目录覆盖默认路径成功、唯一新文件、八表对账、拒绝覆盖、缺源、坏源及老库缺表；测试不读取或修改真库。
- 第 4 节预检命令已在临时 v12 库实跑：实际迁移路径为系统临时副本，迁移后 v13，`b_items` 1/1 对齐，源库语义签名未变，退出码 0。
- 未在真库执行上述命令，未执行停机、替换、部署或重启；这些状态保持未验证，不由本文伪造。
