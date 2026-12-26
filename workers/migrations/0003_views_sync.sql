-- 2B-1：筛选台视图同步。墓碑长期保留；顺序单独带版本；generation 用于恢复 D1 后让设备先另存本机副本。
CREATE TABLE IF NOT EXISTS view_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL DEFAULT 1,
  order_revision INTEGER NOT NULL DEFAULT 0,
  order_json TEXT NOT NULL DEFAULT '[]',
  initialized INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO view_sync (id, generation, order_revision, order_json, initialized, updated_at)
VALUES (1, 1, 0, '[]', 0, 0);

CREATE TABLE IF NOT EXISTS views (
  id TEXT PRIMARY KEY,
  content TEXT,
  revision INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
