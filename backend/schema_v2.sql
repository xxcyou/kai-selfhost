-- KAI 后端 · schema v2（管理后台所需）
-- 幂等：可重复执行

-- 管理员会话（登录后拿 cookie/token，避免每次都传主令牌）
CREATE TABLE IF NOT EXISTS admin_sessions (
  token       TEXT PRIMARY KEY,
  label       TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ip          TEXT NOT NULL DEFAULT '',
  ua          TEXT NOT NULL DEFAULT ''
);

-- 审计日志：所有管理操作
CREATE TABLE IF NOT EXISTS audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  actor       TEXT NOT NULL DEFAULT 'admin',
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id   TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs(target_type, target_id);

-- 兑换码池
CREATE TABLE IF NOT EXISTS redeem_codes (
  code        TEXT PRIMARY KEY,
  days        INTEGER NOT NULL DEFAULT 30,
  plan        TEXT NOT NULL DEFAULT 'pro',
  batch       TEXT NOT NULL DEFAULT '',
  max_uses    INTEGER NOT NULL DEFAULT 1,
  used_count  INTEGER NOT NULL DEFAULT 0,
  used_by     TEXT NOT NULL DEFAULT '',
  used_at     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL DEFAULT 0,   -- 0 = 码本身不过期
  disabled    INTEGER NOT NULL DEFAULT 0,
  note        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_codes_batch ON redeem_codes(batch);

-- 系统设置（键值，后台可改，覆盖 wrangler vars）
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL
);

-- 登录历史（风控/排查）
CREATE TABLE IF NOT EXISTS login_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  user_id     TEXT NOT NULL DEFAULT '',
  email       TEXT NOT NULL DEFAULT '',
  ok          INTEGER NOT NULL DEFAULT 1,
  reason      TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT '',
  ua          TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_login_ts ON login_history(ts DESC);
CREATE INDEX IF NOT EXISTS idx_login_email ON login_history(email);

-- 用户备注（后台标注）
CREATE TABLE IF NOT EXISTS user_notes (
  user_id     TEXT PRIMARY KEY,
  note        TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL
);

-- 每日指标快照（趋势图用，避免每次全表扫）
CREATE TABLE IF NOT EXISTS daily_stats (
  day         TEXT PRIMARY KEY,          -- YYYY-MM-DD
  users_new   INTEGER NOT NULL DEFAULT 0,
  users_total INTEGER NOT NULL DEFAULT 0,
  pro_total   INTEGER NOT NULL DEFAULT 0,
  sync_items  INTEGER NOT NULL DEFAULT 0,
  sync_bytes  INTEGER NOT NULL DEFAULT 0,
  runs        INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL
);

-- 错误上报（客户端崩溃/服务端异常汇总）
CREATE TABLE IF NOT EXISTS error_reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  source      TEXT NOT NULL DEFAULT 'client',
  user_id     TEXT NOT NULL DEFAULT '',
  code        TEXT NOT NULL DEFAULT '',
  message     TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_err_ts ON error_reports(ts DESC);
