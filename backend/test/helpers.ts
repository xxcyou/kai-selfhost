/**
 * 测试脚手架：跑 schema、造用户、发请求。
 */
import { env as rawEnv, SELF } from "cloudflare:test";
import type { Env } from "../src/types";

const env = rawEnv as unknown as Env;


let inited = false;

export async function initDb(): Promise<void> {
  if (inited) return;
  const ddl = [
    `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, agreement_version TEXT NOT NULL DEFAULT '', banned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS memberships (user_id TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'free', expires_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS sync_manifests (user_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, rev INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, total_size INTEGER NOT NULL DEFAULT 0, chunk_size INTEGER NOT NULL DEFAULT 0, chunk_count INTEGER NOT NULL DEFAULT 0, sha256 TEXT NOT NULL DEFAULT '', chunks_json TEXT NOT NULL DEFAULT '[]', inline_json TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind, key))`,
    `CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL DEFAULT 0, storage TEXT NOT NULL DEFAULT 'telegram', storage_ref TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'uploading', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS usage_reports (user_id TEXT NOT NULL, month TEXT NOT NULL, runs_total INTEGER NOT NULL DEFAULT 0, runs_ok INTEGER NOT NULL DEFAULT 0, runs_failed INTEGER NOT NULL DEFAULT 0, minutes_total INTEGER NOT NULL DEFAULT 0, last_run_at INTEGER NOT NULL DEFAULT 0, last_run_id TEXT NOT NULL DEFAULT '', last_run_state TEXT NOT NULL DEFAULT '', reported_at INTEGER NOT NULL, PRIMARY KEY (user_id, month))`,
    `CREATE TABLE IF NOT EXISTS rate_limits (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS user_storage (user_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, thread_id INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS admin_users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at INTEGER NOT NULL, last_login INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS admin_sessions (token TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'admin', created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL, ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL DEFAULT 'admin', action TEXT NOT NULL, target_type TEXT NOT NULL DEFAULT '', target_id TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS redeem_codes (code TEXT PRIMARY KEY, days INTEGER NOT NULL DEFAULT 30, plan TEXT NOT NULL DEFAULT 'pro', batch TEXT NOT NULL DEFAULT '', max_uses INTEGER NOT NULL DEFAULT 1, used_count INTEGER NOT NULL DEFAULT 0, used_by TEXT NOT NULL DEFAULT '', used_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS login_history (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, user_id TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', ok INTEGER NOT NULL DEFAULT 1, reason TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS user_notes (user_id TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS daily_stats (day TEXT PRIMARY KEY, users_new INTEGER NOT NULL DEFAULT 0, users_total INTEGER NOT NULL DEFAULT 0, pro_total INTEGER NOT NULL DEFAULT 0, sync_items INTEGER NOT NULL DEFAULT 0, sync_bytes INTEGER NOT NULL DEFAULT 0, runs INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS error_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'client', user_id TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS announcements (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', level TEXT NOT NULL DEFAULT 'info', created TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1)`,
  ];
  for (const s of ddl) await env.DB.exec(s);
  await env.DB.exec(
    `INSERT OR IGNORE INTO announcements (id,title,body,level,created,active) VALUES ('welcome','自建后端已启用','云同步与云端环境为会员功能。','info','2026-12-01',1)`,
  );
  inited = true;
}

/** 清空所有业务表（测试间隔离；miniflare 的 D1 在同文件内共享）。 */
export async function resetDb(): Promise<void> {
  const tables = [
    "users","memberships","sessions","sync_manifests","uploads","usage_reports",
    "rate_limits","announcements","user_storage","admin_sessions","audit_logs",
    "redeem_codes","settings","login_history","user_notes","daily_stats","error_reports","admin_users",
  ];
  for (const t of tables) {
    await env.DB.exec(`DELETE FROM ${t}`).catch(() => {});
  }
}

export async function api(
  path: string,
  init: RequestInit & { token?: string } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return SELF.fetch(`https://kai.test${path}`, { ...init, headers });
}

export async function jsonOf<T = any>(r: Response): Promise<T> {
  return (await r.json()) as T;
}

let seq = 0;
export async function makeUser(pw = "test1234"): Promise<{ email: string; token: string; id: string }> {
  const email = `u${Date.now()}_${seq++}@t.local`;
  const reg = await api("/api/kai/auth/register", {
    method: "POST",
    body: JSON.stringify({ email, password: pw, agreement_version: "2026-11-01" }),
  });
  if (!reg.ok) throw new Error(`register failed: ${reg.status} ${await reg.text()}`);
  const login = await api("/api/collections/users/auth-with-password", {
    method: "POST",
    body: JSON.stringify({ identity: email, password: pw }),
  });
  const j = await jsonOf<{ token: string; record: { id: string } }>(login);
  return { email, token: j.token, id: j.record.id };
}

export async function makePro(email: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO memberships (user_id, plan, expires_at, updated_at)
     SELECT id, 'pro', 0, ? FROM users WHERE email = ?
     ON CONFLICT(user_id) DO UPDATE SET plan = 'pro', expires_at = 0, updated_at = excluded.updated_at`,
  )
    .bind(now, email)
    .run();
}

export { env, SELF };
