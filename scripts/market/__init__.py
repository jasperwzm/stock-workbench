"""全市场日 K 云端存储（Cloudflare R2）。

- `scripts.market.parquet`：DuckDB 读写 Parquet 列式文件（本地离线测试用同一接口的假实现）。
- `scripts.market.store`：独立 R2 桶配置（`MARKET_R2_*`），不与备份桶混用。
- `scripts.market.sync`：本机缓存 → R2 的一次性导入、每日增量同步与 R2 → 本机缓存恢复。
"""
