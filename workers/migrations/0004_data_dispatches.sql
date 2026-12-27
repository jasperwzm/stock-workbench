-- 2C-3：盘后数据工作流派发幂等记录。
-- 同一交易日（Asia/Shanghai）同一档位只成功派发一次；派发失败会删除 pending 记录以便重试。
CREATE TABLE IF NOT EXISTS data_dispatches (
  run_date TEXT NOT NULL,
  slot TEXT NOT NULL,
  status TEXT NOT NULL,
  workflow TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  PRIMARY KEY (run_date, slot)
);
