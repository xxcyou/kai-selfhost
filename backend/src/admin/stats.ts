/**
 * 管理后台 · 统计与趋势。
 */

import type { Env } from "../types";
import { json } from "../http";
import { audit, many, one, requireAdmin, type AdminCtx } from "./core";

/** GET /api/admin/overview */
export async function handleOverview(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const now = Date.now();
  const dayAgo = now - 86400_000;
  const weekAgo = now - 7 * 86400_000;

  const [users, pro, banned, newToday, newWeek, sessions, sync, uploads, usage, errs] =
    await Promise.all([
      one(env, `SELECT COUNT(*) AS n FROM users`),
      one(
        env,
        `SELECT COUNT(*) AS n FROM memberships WHERE plan='pro' AND (expires_at=0 OR expires_at>?)`,
        now,
      ),
      one(env, `SELECT COUNT(*) AS n FROM users WHERE banned=1`),
      one(env, `SELECT COUNT(*) AS n FROM users WHERE created_at>?`, dayAgo),
      one(env, `SELECT COUNT(*) AS n FROM users WHERE created_at>?`, weekAgo),
      one(env, `SELECT COUNT(*) AS n FROM sessions WHERE revoked=0`),
      one(
        env,
        `SELECT COUNT(*) AS n, COALESCE(SUM(total_size),0) AS bytes FROM sync_manifests WHERE deleted=0`,
      ),
      one(env, `SELECT COUNT(*) AS n FROM uploads WHERE status IN ('uploading','ready')`),
      one(
        env,
        `SELECT COALESCE(SUM(runs_total),0) AS runs, COALESCE(SUM(minutes_total),0) AS mins FROM usage_reports`,
      ),
      one(env, `SELECT COUNT(*) AS n FROM error_reports WHERE ts>?`, weekAgo).catch(() => ({ n: 0 })),
    ]);

  const byKind = await many(
    env,
    `SELECT kind, COUNT(*) AS n, COALESCE(SUM(total_size),0) AS bytes
     FROM sync_manifests WHERE deleted=0 GROUP BY kind ORDER BY bytes DESC`,
  );

  const recent = await many(
    env,
    `SELECT id, email, created_at FROM users ORDER BY created_at DESC LIMIT 8`,
  );

  const activeSessions = await one(
    env,
    `SELECT COUNT(DISTINCT user_id) AS n FROM sessions WHERE revoked=0 AND last_seen_at>?`,
    dayAgo,
  );

  return json({
    users: Number(users.n ?? 0),
    pro_users: Number(pro.n ?? 0),
    free_users: Math.max(0, Number(users.n ?? 0) - Number(pro.n ?? 0)),
    banned: Number(banned.n ?? 0),
    new_today: Number(newToday.n ?? 0),
    new_week: Number(newWeek.n ?? 0),
    sessions: Number(sessions.n ?? 0),
    active_users_24h: Number(activeSessions.n ?? 0),
    sync_items: Number(sync.n ?? 0),
    sync_bytes: Number(sync.bytes ?? 0),
    uploads_active: Number(uploads.n ?? 0),
    runs_total: Number(usage.runs ?? 0),
    minutes_total: Number(usage.mins ?? 0),
    errors_week: Number(errs.n ?? 0),
    sync_by_kind: byKind,
    recent_users: recent,
    ts: new Date().toISOString(),
  });
}

/** GET /api/admin/stats/trend?days=14 */
export async function handleTrend(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const days = Math.min(90, Math.max(3, parseInt(u.searchParams.get("days") || "14", 10) || 14));

  // 按天聚合注册数
  const signups = await many(
    env,
    `SELECT date(created_at/1000,'unixepoch') AS day, COUNT(*) AS n
     FROM users WHERE created_at > ?
     GROUP BY day ORDER BY day`,
    Date.now() - days * 86400_000,
  );

  // 按天聚合登录（成功）
  const logins = await many(
    env,
    `SELECT date(ts/1000,'unixepoch') AS day, COUNT(*) AS n
     FROM login_history WHERE ok=1 AND ts > ?
     GROUP BY day ORDER BY day`,
    Date.now() - days * 86400_000,
  ).catch(() => []);

  // 按天聚合同步写入
  const syncs = await many(
    env,
    `SELECT date(updated_at/1000,'unixepoch') AS day, COUNT(*) AS n, COALESCE(SUM(total_size),0) AS bytes
     FROM sync_manifests WHERE updated_at > ?
     GROUP BY day ORDER BY day`,
    Date.now() - days * 86400_000,
  );

  // 补齐空缺日期
  const map = new Map<string, any>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    map.set(d, { day: d, signups: 0, logins: 0, sync_items: 0, sync_bytes: 0 });
  }
  for (const r of signups) {
    const e = map.get(r.day);
    if (e) e.signups = Number(r.n);
  }
  for (const r of logins) {
    const e = map.get(r.day);
    if (e) e.logins = Number(r.n);
  }
  for (const r of syncs) {
    const e = map.get(r.day);
    if (e) {
      e.sync_items = Number(r.n);
      e.sync_bytes = Number(r.bytes);
    }
  }

  return json({ days, series: [...map.values()] });
}

/** GET /api/admin/audit?page=&action=&target= */
export async function handleAudit(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const page = Math.max(0, parseInt(u.searchParams.get("page") || "0", 10) || 0);
  const size = Math.min(200, Math.max(5, parseInt(u.searchParams.get("size") || "50", 10) || 50));
  const action = (u.searchParams.get("action") || "").trim();
  const target = (u.searchParams.get("target") || "").trim();

  const conds: string[] = [];
  const binds: any[] = [];
  if (action) {
    conds.push(`action LIKE ?`);
    binds.push(`%${action}%`);
  }
  if (target) {
    conds.push(`(target_id LIKE ? OR target_type LIKE ?)`);
    binds.push(`%${target}%`, `%${target}%`);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

  const total = await one(env, `SELECT COUNT(*) AS n FROM audit_logs ${where}`, ...binds);
  const rows = await many(
    env,
    `SELECT * FROM audit_logs ${where} ORDER BY ts DESC LIMIT ? OFFSET ?`,
    ...binds,
    size,
    page * size,
  );

  return json({ total: Number(total.n ?? 0), page, size, items: rows });
}

/** GET /api/admin/errors?page= */
export async function handleErrors(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const page = Math.max(0, parseInt(u.searchParams.get("page") || "0", 10) || 0);
  const size = Math.min(200, Math.max(5, parseInt(u.searchParams.get("size") || "50", 10) || 50));

  const total = await one(env, `SELECT COUNT(*) AS n FROM error_reports`);
  const rows = await many(
    env,
    `SELECT * FROM error_reports ORDER BY ts DESC LIMIT ? OFFSET ?`,
    size,
    page * size,
  ).catch(() => []);

  return json({ total: Number(total.n ?? 0), page, size, items: rows });
}
