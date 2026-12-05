-- KAI 后端 · schema v3
CREATE TABLE IF NOT EXISTS admin_users (
  id          TEXT PRIMARY KEY,
  username    TEXT NOT NULL UNIQUE,
  pw_hash     TEXT NOT NULL,
  pw_salt     TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'admin',   -- root|admin|viewer
  created_at  INTEGER NOT NULL,
  last_login  INTEGER NOT NULL DEFAULT 0,
  disabled    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_admin_users_name ON admin_users(username);

-- admin_sessions 增加 role（已存在的库需 ALTER）
-- SQLite 不支持 IF NOT EXISTS 的 ADD COLUMN，重复执行会报错，忽略即可
ALTER TABLE admin_sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'admin';
