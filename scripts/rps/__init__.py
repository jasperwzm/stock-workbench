"""相对强度 RPS 数据管道：全市场日 K 缓存 + RPS 快照计算。

- fetch_kline.py：从 a-stock-data 使用的公开源抓取全市场股票清单与日 K（本地缓存、可断点续跑）
- compute.py：纯函数，计算 N 日涨幅与横截面 RPS 百分位并生成 / 校验快照
- build_snapshot.py：读取缓存生成 data/snapshots/rps.json，并更新 manifest
"""
