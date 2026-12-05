/**
 * 管理后台 · 系统设置 / 维护 / 存储巡检 / 公告。
 */

import type { Env } from "../types";
import { fail, json, readJson } from "../http";
import { allSettings, audit, many, one, requireAdmin, requireWriter, setSetting } from "./core";

/** 可在线修改的配置项（白名单，避免改坏） */
const EDITABLE: Record<string, { label: string; type: "int" | "string" | "bool"; min?: number; max?: number }> = {
  sync_quota_bytes: { label: "单用户同步配额（字节）", type: "int", min: 1048576, max: 1073741824 },
  inline_max_bytes: { label: "内联阈值（字节）", type: "int", min: 1024, max: 1048576 },
  chunk_bytes: { label: "分片大小（字节）", type: "int", min: 262144, max: 18874368 },
  register_enabled: { label: "允许注册", type: "bool" },
  sync_enabled: { label: "允许云同步", type: "bool" },
  cloud_enabled: { label: "允许云端环境", type: "bool" },
  notice_banner: { label: "全局公告横幅", type: "string" },
  min_app_version: { label: "最低客户端版本码", type: "int", min: 0, max: 999999 },
};

/** GET /api/admin/settings */
export async function handleSettingsGet(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const overrides = await allSettings(env);
  const effective: Record<string, string> = {
    sync_quota_bytes: overrides.sync_quota_bytes ?? env.SYNC_QUOTA_BYTES ?? "52428800",
    inline_max_bytes: overrides.inline_max_bytes ?? env.INLINE_MAX_BYTES ?? "65536",
    chunk_bytes: overrides.chunk_bytes ?? env.CHUNK_BYTES ?? "8388608",
    register_enabled: overrides.register_enabled ?? "1",
    sync_enabled: overrides.sync_enabled ?? "1",
    cloud_enabled: overrides.cloud_enabled ?? "1",
    notice_banner: overrides.notice_banner ?? "",
    min_app_version: overrides.min_app_version ?? "0",
  };

  return json({
    effective,
    overrides,
    schema: EDITABLE,
    raw_env: {
      KAI_CHANNEL: env.KAI_CHANNEL,
      AGREEMENT_VERSION: env.AGREEMENT_VERSION,
      TG_PROXY: env.TG_PROXY || "(直连)",
      PBKDF2_ITER: env.PBKDF2_ITER || "6000",
    },
  });
}

/** PUT /api/admin/settings  {key:value,...} */
export async function handleSettingsPut(env: Env, req: Request): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const b = await readJson<Record<string, unknown>>(req);
  if (!b) return fail("validation_values_mismatch", "请求格式异常", 400);

  const applied: string[] = [];
  for (const [k, raw] of Object.entries(b)) {
    const def = EDITABLE[k];
    if (!def) continue;
    let v = String(raw ?? "");
    if (def.type === "int") {
      const n = parseInt(v, 10);
      if (Number.isNaN(n)) return fail("validation_values_mismatch", `${k} 必须是整数`, 400);
      const clamped = Math.min(def.max ?? 1e12, Math.max(def.min ?? 0, n));
      v = String(clamped);
    }
    if (def.type === "bool") v = v === "1" || v === "true" ? "1" : "0";
    await setSetting(env, k, v);
    applied.push(k);
  }

  await audit(env, ctx, "settings.update", "settings", applied.join(","), JSON.stringify(b).slice(0, 300));
  return json({ ok: true, applied });
}

/** 读生效配置（供业务代码调用）。 */
export async function effectiveConfig(env: Env): Promise<{
  syncQuota: number;
  inlineMax: number;
  chunkBytes: number;
  registerEnabled: boolean;
  syncEnabled: boolean;
  cloudEnabled: boolean;
  notice: string;
  minAppVersion: number;
}> {
  const s = await allSettings(env);
  return {
    syncQuota: parseInt(s.sync_quota_bytes ?? env.SYNC_QUOTA_BYTES ?? "52428800", 10),
    inlineMax: parseInt(s.inline_max_bytes ?? env.INLINE_MAX_BYTES ?? "65536", 10),
    chunkBytes: parseInt(s.chunk_bytes ?? env.CHUNK_BYTES ?? "8388608", 10),
    registerEnabled: (s.register_enabled ?? "1") === "1",
    syncEnabled: (s.sync_enabled ?? "1") === "1",
    cloudEnabled: (s.cloud_enabled ?? "1") === "1",
    notice: s.notice_banner ?? "",
    minAppVersion: parseInt(s.min_app_version ?? "0", 10),
  };
}

/** GET /api/admin/system */
export async function handleSystem(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const { probeIsolation } = await import("../slots");
  const probe = await probeIsolation(env);

  const d1 = await one(env, `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'`).catch(() => ({ n: 0 }));
  const counts: Record<string, number> = {};
  for (const t of ["users", "sessions", "sync_manifests", "uploads", "usage_reports", "audit_logs", "redeem_codes", "login_history", "error_reports"]) {
    const r = await one(env, `SELECT COUNT(*) AS n FROM ${t}`).catch(() => ({ n: 0 }));
    counts[t] = Number(r.n ?? 0);
  }

  const cfg = await effectiveConfig(env);

  return json({
    features: {
      telegram: !!(env.TG_BOT_TOKEN && env.TG_CHAT_ID),
      syncSigning: !!env.SYNC_PRIV_KEY_B64,
      proxyTicket: !!env.PROXY_KEY,
      pwPepper: !!env.PW_PEPPER,
      admin: !!env.ADMIN_TOKEN,
    },
    config: {
      chunk_bytes: cfg.chunkBytes,
      inline_max: cfg.inlineMax,
      sync_quota: cfg.syncQuota,
      pbkdf2_iter: Number(env.PBKDF2_ITER || 6000),
      tg_proxy: env.TG_PROXY || "(直连)",
      channel: env.KAI_CHANNEL,
      register_enabled: cfg.registerEnabled,
      sync_enabled: cfg.syncEnabled,
      cloud_enabled: cfg.cloudEnabled,
    },
    storage: probe,
    tables: Number(d1.n ?? 0),
    row_counts: counts,
    ts: new Date().toISOString(),
  });
}

/** POST /api/admin/maintenance  {task:'purge_uploads'|'purge_audit'|'purge_errors'|'vacuum'} */
export async function handleMaintenance(env: Env, req: Request): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const b = await readJson<{ task?: string; days?: number }>(req);
  const task = (b?.task || "").trim();
  const days = Math.min(365, Math.max(1, Number(b?.days ?? 30)));
  const cutoff = Date.now() - days * 86400_000;

  let affected = 0;
  switch (task) {
    case "purge_uploads": {
      const r = await env.DB.prepare(`DELETE FROM uploads WHERE created_at < ?`).bind(cutoff).run();
      affected = (r.meta as any)?.changes ?? 0;
      break;
    }
    case "purge_audit": {
      const r = await env.DB.prepare(`DELETE FROM audit_logs WHERE ts < ?`).bind(cutoff).run();
      affected = (r.meta as any)?.changes ?? 0;
      break;
    }
    case "purge_errors": {
      const r = await env.DB.prepare(`DELETE FROM error_reports WHERE ts < ?`).bind(cutoff).run();
      affected = (r.meta as any)?.changes ?? 0;
      break;
    }
    case "purge_login_history": {
      const r = await env.DB.prepare(`DELETE FROM login_history WHERE ts < ?`).bind(cutoff).run();
      affected = (r.meta as any)?.changes ?? 0;
      break;
    }
    case "purge_rate_limits": {
      const r = await env.DB.prepare(`DELETE FROM rate_limits WHERE window_start < ?`).bind(cutoff).run();
      affected = (r.meta as any)?.changes ?? 0;
      break;
    }
    case "purge_admin_sessions": {
      const r = await env.DB.prepare(`DELETE FROM admin_sessions WHERE expires_at < ?`).bind(Date.now()).run();
      affected = (r.meta as any)?.changes ?? 0;
      break;
    }
    case "snapshot_daily": {
      // 记录今日指标快照
      const day = new Date().toISOString().slice(0, 10);
      const [u, p, s] = await Promise.all([
        one(env, `SELECT COUNT(*) AS n FROM users`),
        one(env, `SELECT COUNT(*) AS n FROM memberships WHERE plan='pro'`),
        one(env, `SELECT COUNT(*) AS n, COALESCE(SUM(total_size),0) AS b FROM sync_manifests WHERE deleted=0`),
      ]);
      await env.DB.prepare(
        `INSERT INTO daily_stats (day, users_new, users_total, pro_total, sync_items, sync_bytes, runs, updated_at)
         VALUES (?,?,?,?,?,?,0,?)
         ON CONFLICT(day) DO UPDATE SET users_total=excluded.users_total, pro_total=excluded.pro_total,
           sync_items=excluded.sync_items, sync_bytes=excluded.sync_bytes, updated_at=excluded.updated_at`,
      )
        .bind(day, 0, Number(u.n ?? 0), Number(p.n ?? 0), Number(s.n ?? 0), Number(s.b ?? 0), Date.now())
        .run();
      affected = 1;
      break;
    }
    default:
      return fail("validation_values_mismatch", `未知任务: ${task}`, 400);
  }

  await audit(env, ctx, "maintenance.run", "task", task, `days=${days} affected=${affected}`);
  return json({ ok: true, task, affected });
}

/** GET /api/admin/storage/orphans  找孤立的 manifest（用户已删） */
export async function handleOrphans(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const rows = await many(
    env,
    `SELECT s.user_id, COUNT(*) AS n, COALESCE(SUM(s.total_size),0) AS bytes
     FROM sync_manifests s LEFT JOIN users u ON u.id=s.user_id
     WHERE u.id IS NULL GROUP BY s.user_id`,
  );
  const total = rows.reduce((a, r) => a + Number(r.n), 0);
  return json({ orphans: rows, total_items: total });
}

/** DELETE /api/admin/storage/orphans  清理孤立数据 */
export async function handleOrphansPurge(env: Env, req: Request): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const r = await env.DB.prepare(
    `DELETE FROM sync_manifests WHERE user_id NOT IN (SELECT id FROM users)`,
  ).run();
  const removed = (r.meta as any)?.changes ?? 0;
  await audit(env, ctx, "storage.orphans.purge", "storage", "", `removed=${removed}`);
  return json({ ok: true, removed });
}

/** 公告 CRUD */
export async function handleAnnouncements(env: Env, req: Request): Promise<Response> {
  const method = req.method.toUpperCase();
  // GET 只读（viewer 可看）；写操作要求非 viewer
  const ctx = method === "GET"
    ? await requireAdmin(env, req)
    : await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;


  if (method === "GET") {
    const rows = await many(
      env,
      `SELECT id, title, body, level, created, active FROM announcements ORDER BY created DESC`,
    );
    return json({ items: rows });
  }

  if (method === "POST") {
    const b = await readJson<{
      id?: string;
      title?: string;
      body?: string;
      level?: string;
      active?: boolean;
    }>(req);
    if (!b?.title) return fail("validation_values_mismatch", "标题必填", 400);
    const id = b.id || `a_${Math.random().toString(36).slice(2, 10)}`;
    await env.DB.prepare(
      `INSERT INTO announcements (id, title, body, level, created, active) VALUES (?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body,
         level=excluded.level, active=excluded.active`,
    )
      .bind(
        id,
        b.title,
        b.body ?? "",
        b.level ?? "info",
        new Date().toISOString().slice(0, 10),
        b.active === false ? 0 : 1,
      )
      .run();
    await audit(env, ctx, "announcement.save", "announcement", id, b.title.slice(0, 80));
    return json({ ok: true, id });
  }

  if (method === "DELETE") {
    const u = new URL(req.url);
    const id = u.searchParams.get("id") || "";
    if (!id) return fail("validation_values_mismatch", "缺少 id", 400);
    await env.DB.prepare(`DELETE FROM announcements WHERE id=?`).bind(id).run();
    await audit(env, ctx, "announcement.delete", "announcement", id);
    return json({ ok: true });
  }

  return fail("not_found", "不支持的方法", 405);
}

/** GET /api/admin/admin-sessions  当前管理员会话 */
export async function handleAdminSessions(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const rows = await many(
    env,
    `SELECT token, label, created_at, last_seen, expires_at, ip, ua FROM admin_sessions
     WHERE expires_at > ? ORDER BY last_seen DESC`,
    Date.now(),
  );
  return json({
    items: rows.map((r) => ({
      label: r.label,
      created_at: r.created_at,
      last_seen: r.last_seen,
      expires_at: r.expires_at,
      ip: r.ip,
      ua: r.ua,
      current: r.token === ctx.token,
    })),
  });
}

/** DELETE /api/admin/admin-sessions?label=  踢掉某个管理会话 */
export async function handleAdminSessionKill(env: Env, req: Request): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const label = u.searchParams.get("label") || "";
  if (!label) return fail("validation_values_mismatch", "缺少 label", 400);

  const r = await env.DB.prepare(`DELETE FROM admin_sessions WHERE label=?`).bind(label).run();
  await audit(env, ctx, "admin.session.kill", "admin", label);
  return json({ ok: true, removed: (r.meta as any)?.changes ?? 0 });
}
