# 测试夹具：停机对账基准

两份**同一份真实数据**的基准快照，用来做**跨实现对照**（旧采集器 vs 本仓采集器）。
不是造出来的：来自 2026-11-24 那次 **v3 → v8** 迁移之后的真库
（`<DSH_HOME>\mind-data\mind-index.db`，**schema v8**，30 条，vocab 4 项）。

| 文件 | 谁产的 | 指纹字段 | 用途 |
|---|---|---|---|
| `baseline-v8-legacy.json` | 仓库外那套旧采集器（部署侧临时目录里的 `baseline.mjs`），原件已冻结迁入本目录 | `itemsHash`：**裸 hex**（`legacy-join-sha256/v0`） | 对照里「历史口径」的一方 |
| `baseline-v8-repo.json` | `scripts/snapshot-baseline.mjs --legacy` | `itemsHash`：`{algo: json-lines-sha256/v1}` + `itemsHashLegacy`：`{algo: legacy-join-sha256/v0}` | 对照里「本仓口径」的一方，且带逐条数据 |

**采集时刻**：2026-11-24（两份同一批数据，`itemsHashLegacy` 与 `itemsHash` 均已交叉核对）。

## 两条使用规则

1. **不同算法的指纹不许互比。** `baseline-v8-repo.json` 同时带两套算法，就是为了一次性对照：
   拿 `itemsHashLegacy` 去比历史那份的 `itemsHash`，**不要**拿 `itemsHash`（shared 算法）去比。
   `compare-baselines` 已按"先找共同算法"实现，直接跑它即可，别自己写比较。
2. **这两份是证据，不是模板。** 加新夹具照 `snapshot-baseline` 采，别手改这里的数字——
   改一个字节，指纹就不再证明任何事。

**本目录之外不再有测试依赖**：那套旧采集器的原始目录是历史证据，不参与任何测试，可以放心清理。
