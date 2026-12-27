-- 2D-1：月度全量备份「本月是否已下载到本机」标记（只记月份，不存下载链接 / token）。
CREATE TABLE IF NOT EXISTS backup_monthly_downloads (
  month TEXT PRIMARY KEY,
  downloaded_at INTEGER NOT NULL,
  size_bytes INTEGER
);
