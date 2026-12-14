# 开发、验证与发布边界

## 本地工作区

本文原有目录约定描述 Windows 环境。旧文引用的 `LOCAL-LINUX.md` 当前不在仓库中；Linux 命令与验收步骤需另行实测，不能按失效链接执行。两台机器的运行状态分别取证。

遵守父目录 `AGENTS.md`：**v3 直接在 `dsh-mind` 上开发、验证、提交**（2026-11-30 起；`<legacy-dev-checkout>` 那份独立开发检出已删除）。桌面 profile 的 `node_modules/dsh-mind` 是 junction 指向本仓库，所以磁盘改动对下次重启即生效——"源码已改"不等于"当前 GUI 已加载"，后者仍要看重启后的实机证据。

> ⚠️ **2026-12-03 复核**：`dsh-mind` 是 **v3 目录（`package.json` 3.0.0-alpha.1，分支 `main`）**，桌面 profile 的 `dsh-mind` junction 指向 `C:/Users/kuro/.dsh/repos/dsh-mind`。此前实跑确认：
> · 仓库没有 `components/` 目录（board/guard/kernel 不再是独立联结点）；
> · 当前 `package.json` 导出 `.`、`./client` 与 `./package.json`，没有 board 的独立导出；
> · 「三个组件装配」这类说法、`components/board/test/*` 与 `client-harness.mjs` 这两条验证命令**都属 v2，在 v3 下确实不存在**——处置见下节勘误表。

本轮开始前的全部未提交候选曾逐文件保存于 `audits/mind-restructure-baseline-20261020-173655`；该目录（连同整个 `repos/audits/`，4.1 GB 构建扫描）已于 2026-11-30 删除，只抢救出其中的本地产物 tgz（见 `repos/归档/audits-抢救-20261130/`）。所以**下文凡引用 `audits/...` 的证据链接都已失效**；档案类文档只记当时事实，不追改。

## 验证命令

项目无运行时 npm 依赖。使用 `package.json` 支持的 Node 版本（`engines` 要求 ≥24.9.0，本轮实测 24.21.0），在仓库根目录执行：

```powershell
node --test "test/*.test.js"        # 2026-12-14 实测 532 pass / 0 fail
node scripts/smoke.mjs              # 同日实测 SMOKE OK / exit 0
node scripts/eval.mjs               # 召回闸：Recall@5 低于 0.85 即红
node scripts/verify-profile-install.mjs --selftest
node scripts/backup-mind.mjs --help
git diff --check
```

`npm test` / `pnpm test` 依次执行**全量单测 → 召回闸（`node scripts/eval.mjs --min-recall=0.85`）→ `node scripts/smoke.mjs`**，三段落一段即红。召回闸并入 `npm test` 是为了不改 `.github/workflows/`——改 workflow 文件需要 OAuth App 的 `workflow` scope，当前凭据没有。2026-12-14 实测 532 pass / 0 fail、召回基线以上、`SMOKE OK`。本机 PATH 没有 node 时，用 `load_workspace_dependencies` 返回的绝对 Node 路径，不要把 PATH 失败误判为项目测试失败。

真库召回另有私人评测：`node scripts/eval-recall.mjs --golden <本机 golden.json>`。golden 不入仓（原话与标题来自真库），它只量数、不是门禁。

### v3 勘误（2026-11-30 实跑复核）

> 本节保留当时排障事实，不是当前命令清单。2026-12-03 起 smoke 与 v3 安装自检已修复，现行命令以上节为准。

下表每一条都在 v3（`3.0.0-alpha.1`，分支 `v3`）仓库根目录实跑过：

| 命令 | 实跑结果 | 处置 |
| --- | --- | --- |
| `node test/preflight.mjs` | **已失效**：`Cannot find module ...\test\preflight.mjs`（exit 1）。v3 无此脚本，v2 那份在 `docs/归档/v1.10/test/preflight.mjs` | **删除**，替换为测试池命令 |
| `node components/board/test/client-harness.mjs` | **已失效**：`Cannot find module ...\components\board\test\client-harness.mjs`（exit 1）。v3 无 `components/` | **删除** |
| `node --test "test/*.test.js" "components/board/test/*.test.js"` | 能跑通（244 pass / 0 fail），但第二段 glob **静默匹配 0 个文件**：单独跑它也是 exit 0、`pass 0`，等于什么都没测 | 把第二段 glob **删掉**（留着是假绿） |
| `node scripts/verify-profile-install.mjs --selftest` | 当时因 `src/paths.js` 缺失而失败 | **已解决**：2026-12-03 已迁移为 v3 单包自检；`check-deployment-layout.mjs`、`migrate-memory-layout.mjs` 与旧兼容清单已删除，历史只从 Git 取 |
| `npm test`（`node --test test/`） | **已失效**：`Cannot find module ...\dsh-mind\test`（exit 1） | 用 `node --test "test/*.test.js"` |

⚠️ 两条**静默假绿**（比报错更危险）：缺失的 glob 让整条命令 exit 0；`node --test test/` 这类路径错误则直接崩，别用。

先跑改动相关的正反例，涉及执行、权限或跨模块行为时再按影响范围运行完整池。纯文档与历史材料归档核对链接、文件清单、发布边界，不重复业务测试。测试应验证用户可见行为和实际边界；文案与可逆低影响编辑不另建照抄实现的测试。

### 冒烟脚本曾失效（2026-11-30 历史；2026-12-03 已修复）

> 当前 `node scripts/smoke.mjs` 已实跑 `SMOKE OK`。以下保留旧根因，防止再让 write 被拒后继续读 id。

`node scripts/smoke.mjs` 在 v3 下 **exit 1**，根因已定位：`src/memory.js` 的 `validate()` 现在要求 `ifWrong` 必填（`origin` 非 `event` 时），而 `scripts/smoke.mjs` 的写入夹具全都没给 ⇒ `write()` 一律返回 `{ ok: false, action: 'rejected', reason: '缺 ifWrong…' }`，脚本不检查 `ok` 就直接取 `.id` ⇒ 第 42 行 `TypeError: Provided value cannot be bound to SQLite parameter 1`。

复现（不写盘，`scripts/smoke.mjs` 用的是同一组输入）：

```powershell
node --input-type=module -e "import {openIndex} from './src/db.js';import {write} from './src/memory.js';const db=openIndex(':memory:');console.log(write(db,{kind:'preference',title:'用户偏好先给结论',sourceType:'user-stated',evidence:'先说结论',supports:[]}))"
# → {"ok":false,"action":"rejected","reason":"缺 ifWrong（填不出说明这条不重要）"}
```

**历史根因：该脚本当时未随 `src/memory.js` 的 `ifWrong` 闸演进。** 2026-12-03 已给夹具补齐 `ifWrong`，并在每次 `write()` 后断言 `ok === true`；当前 smoke 可作补充门禁，但仍不替代 `test/*.test.js`。

### 那份 preflight 还回不回得来

v2 期 preflight 检查过出厂文档、岗位能力引用、包导出、三组件装配、浏览器经典脚本限制与模块可加载。当前 v3 已有 `ui/client.js` 和单包安装自检，但没有把真实浏览器点击纳入自动门禁；安装 selftest 只证明包形状检查器能发现反例，不证明真实 profile 已安装或当前运行代码已生效。2026-12-03 已对 desktop profile 做过一次只读安装检查，这与“新源码已重载”仍是两件事。

## 变更记录

每轮验收记录包含修改范围、实际命令与结果、源码是否冻结、日志位置，以及未验证的宿主与迁移边界。历史测试数只对应当时版本，README 不维护一份永久落后的测试总数。

领域服务拥有事实和业务规则；适配器转换参数、调用服务、返回结果。新增命令如有副作用，执行、预览及审批计划必须覆盖同一实际步骤。反馈、指标和缓存不能成为新的授权源。

## 部署

> ⚠️ **先看真库迁移/重启：** 涉及 schema 升级或「停机 → 备份 → 重启 → 对账」时，按[重启预检](DEPLOY-PRECHECK.md)执行；本节只讲提交、同步与验收的边界。
> 本节写的是 **v2（npm 1.x）** 期的部署边界。2026-11-30 实跑复核（v3，`3.0.0-alpha.1`）：
> · **`scripts/deploy*` 不存在**——`scripts/` 下无任何 `deploy` 开头的脚本（已核实）；
> · **`runtime/deployed-*` 分支停在 v2 时代**，v3 尚无部署回执；
> · v1 的 `check-deployment-layout.mjs`、`migrate-memory-layout.mjs` 与 `storage-compatibility.json` 已于 2026-12-03 删除；它们依赖 v3 不存在的目录与迁移器，历史只从 Git 取；`verify-profile-install.mjs` 已迁移为 v3 单包检查；
> · `scripts/local-dsh.sh` 已于 2026-12-03 删除：它包含旧组件检查与自动停机/切换/回滚，不符合现行逐次授权边界；
> ⇒ **本节整段照抄即失效**，部署/重启一律按 [DEPLOY-PRECHECK.md](DEPLOY-PRECHECK.md)，不要把这里的命令当可执行步骤。

开发、提交、推送、包发布与本机源码同步是分开的操作。2026-12-03 起，本地修改、测试、提交、备份、真库维护和插件禁用→启用重载无需逐项询问；整机重启只能由用户手动执行，公开远端推送仍需逐次明确同意。当前状态见[状态页](STATUS.md)。运行部署前需核对成员文件范围、历史项目绑定、原有私有叠加与岗位钉版，以及实际宿主接口；新出厂卡不会自动重写已有实例的权限。

部署后的真实工具、审批界面、项目归属、guard 回执和采集健康需要在目标环境验证。无法确认的运行状态保持未知；不要把 Git HEAD、安装退出码或文件时间当作 HMR 已成功的证据。

真实宿主验收先使用独立profile和数据根，隔离DSH_HOME、DSH_AGENTS_HOME、USERPROFILE、AppData与Temp；不复制真实凭证。核对实际桌面安装的CLI及ASAR包版本，不把旧profile的SDK版本当当前宿主。Windows解档后逐文件SHA核对中文路径，失败不继续启动。恢复前确认本轮持有的子进程已退出及对应端口关闭，恢复字节和目录/链接拓扑，再冷启动检查未安装Mind；冷启动会自然写状态，停机后需再次恢复并比较。实例启动日志中的测试认证令牌不能公开。实际结果见归档的《隔离宿主验收》（2026-10-21）；`docs/归档/` 已删除，原文只在本机 `local-full-history/2026-11-30` 标签里可取。

## 历史材料与日常产物

当前源码不再携带一次性 `docs/归档/v1.10/__recovery/` 源码副本、SDK抽取物和 `docs/归档/v1.10/__ops/` 安装/回退脚本；原件、哈希及恢复方式原在 `docs/归档/README.md`（该目录已删除，只在本机 `local-full-history/2026-11-30` 标签里可取）。旧维护授权与固定PID不成为当前许可，不执行归档脚本。

新日志、取证、临时副本和测试截图统一放在系统 `%TEMP%` 的本轮独立子目录，用完即清；不要写进产品源码，也不要在 `repos/` 根下新建 `audits` / `归档`。已有历史报告只记原时点事实，新增状态与后续优先级都更新到 `STATUS.md`；不要引用当前不存在的 `ROADMAP.md`。

日常同步顺序：在开发工作区验证并提交/推送，核对运行工作区干净及目标配置/链接，保留当前部署分支作为回退，再切换运行工作区到已验证提交。安装检查和源码核对后记录部署回执；需要完整重启时明确交给用户验收。不要自动回到旧固定分支，也不要改写用户私有配置或据磁盘提交宣称实机通过。
