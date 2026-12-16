# 停机对账：合成测试向量

两份夹具描述同一个虚构的 v8 数据集，不是迁移实录。`synthetic.db` 只是同源标记，无需创建数据库。
历史采集原件只留本地，保持原样，不参与测试或提交。

- `synthetic-v8-legacy.json`：旧格式，条数、裸十六进制 `itemsHash` 和单列词表键。
- `synthetic-v8-repo.json`：本仓 `--legacy` 格式的对账字段，含逆序条目、双列词表和两种指纹。

两种已知值均用 .NET SHA-256 独立计算，不由被测函数生成。按 `itemsHashCols` 取字符串字段，保留空字段，编码为 UTF-8：

1. `legacy-join-sha256/v0`：按 id 升序，字段间放 `0x1f`，每行末尾放 `0x1e`（共 79 字节）。这是两侧的共同算法，对应旧格式的 `itemsHash` 和本仓格式的 `itemsHashLegacy`。
2. `json-lines-sha256/v1`：每行写成紧凑 JSON 数组，按行排序，仅行间放 `0x0a`（共 106 字节）。只核对本仓格式的 `itemsHash`，不跨算法比较。

在仓库根目录运行 `node --test test/compare-baselines.test.js`，复算两种指纹并检查改动一个字节会报不符。
