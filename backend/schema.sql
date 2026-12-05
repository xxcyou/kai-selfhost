-- KAI 自建后端 · D1 schema v1
-- 执行：wrangler d1 execute kai --file=schema.sql --remote

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  email             TEXT NOT NULL UNIQUE,
  pw_hash           TEXT NOT NULL,
  pw_salt           TEXT NOT NULL,
  agreement_version TEXT NOT NULL DEFAULT '',
  banned            INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  user_id    TEXT PRIMARY KEY,
  plan       TEXT NOT NULL DEFAULT 'free',
  expires_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token        TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS sync_manifests (
  user_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  rev         INTEGER NOT NULL,
  deleted     INTEGER NOT NULL DEFAULT 0,
  total_size  INTEGER NOT NULL DEFAULT 0,
  chunk_size  INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  sha256      TEXT NOT NULL DEFAULT '',
  chunks_json TEXT NOT NULL DEFAULT '[]',
  inline_json TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, key)
);
CREATE INDEX IF NOT EXISTS idx_sync_updated ON sync_manifests(user_id, kind, updated_at);

CREATE TABLE IF NOT EXISTS uploads (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  size        INTEGER NOT NULL DEFAULT 0,
  received    INTEGER NOT NULL DEFAULT 0,
  storage     TEXT NOT NULL DEFAULT 'telegram',
  storage_ref TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'uploading',
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_uploads_exp ON uploads(expires_at);

CREATE TABLE IF NOT EXISTS usage_reports (
  user_id        TEXT NOT NULL,
  month          TEXT NOT NULL,
  runs_total     INTEGER NOT NULL DEFAULT 0,
  runs_ok        INTEGER NOT NULL DEFAULT 0,
  runs_failed    INTEGER NOT NULL DEFAULT 0,
  minutes_total  INTEGER NOT NULL DEFAULT 0,
  last_run_at    INTEGER NOT NULL DEFAULT 0,
  last_run_id    TEXT NOT NULL DEFAULT '',
  last_run_state TEXT NOT NULL DEFAULT '',
  reported_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, month)
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket       TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);

-- 每用户的 Telegram 存储位置（topic 隔离）
CREATE TABLE IF NOT EXISTS user_storage (
  user_id    TEXT PRIMARY KEY,
  chat_id    TEXT NOT NULL,
  thread_id  INTEGER NOT NULL DEFAULT 0,   -- 0 = 无 topic（普通群/私聊）
  created_at INTEGER NOT NULL,
  note       TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS announcements (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL DEFAULT '',
  body       TEXT NOT NULL DEFAULT '',
  level      TEXT NOT NULL DEFAULT 'info',
  created    TEXT NOT NULL DEFAULT '',
  active     INTEGER NOT NULL DEFAULT 1
);

-- 内置公告（可选）
INSERT OR IGNORE INTO announcements (id, title, body, level, created, active)
VALUES ('welcome', '自建后端已启用', '云同步与云端环境为会员功能。', 'info', '2026-12-01', 1);
