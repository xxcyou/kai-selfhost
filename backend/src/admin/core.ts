/**
 * 管理后台 · 基础设施（鉴权 / 审计 / 设置 / 通用查询）。
 */

import type { Env } from "../types";
import { bearer, fail, json, readJson } from "../http";
import { timingSafeEqual, randomHex, b64urlEncode } from "../crypto";

/** 管理员会话 TTL：12 小时 */
const ADMIN_TTL_MS = 12 * 3600_000;

export interface AdminCtx {
  label: string;
  /** root = 主令牌或其派生会话；admin/viewer = 子管理员 */
  role: "root" | "admin" | "viewer";
  token: string;
  ip: string;
}

/** 从 settings 表读覆盖值（后台可改，优先于 env）。 */
export async function getSetting(env: Env, key: string, fallback = ""): Promise<string> {
  try {
    const r = await env.DB.prepare(`SELECT value FROM settings WHERE key=?`).bind(key).first<any>();
    return r?.value ?? fallback;
  } catch {
    return fallback;
  }
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
  )
    .bind(key, value, Date.now())
    .run();
}

export async function allSettings(env: Env): Promise<Record<string, string>> {
  try {
    const r = await env.DB.prepare(`SELECT key, value FROM settings`).all<any>();
    const out: Record<string, string> = {};
    for (const row of r.results ?? []) out[row.key] = row.value;
    return out;
  } catch {
    return {};
  }
}

/** 写审计日志（失败不阻塞主流程）。 */
export async function audit(
  env: Env,
  ctx: AdminCtx | null,
  action: string,
  targetType = "",
  targetId = "",
  detail = "",
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO audit_logs (ts, actor, action, target_type, target_id, detail, ip)
       VALUES (?,?,?,?,?,?,?)`,
    )
      .bind(Date.now(), ctx?.label || "system", action, targetType, targetId, detail, ctx?.ip || "")
      .run();
  } catch {
    /* 审计失败不影响业务 */
  }
}

export function clientIpOf(req: Request): string {
  return (
    req.headers.get("CF-Connecting-IP") ||
    req.headers.get("X-Real-IP") ||
    req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

/**
 * 管理员鉴权：支持两种凭据
 *  1. 主令牌 ADMIN_TOKEN（Worker Secret）—— 用于首次登录/应急
 *  2. 会话令牌（admin_sessions 表）—— 登录后签发，12h 有效
 */
export async function requireAdmin(env: Env, req: Request): Promise<AdminCtx | Response> {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return fail("not_found", "管理后台未启用", 404);

  const got = bearer(req);
  if (!got) return fail("unauthorized", "缺少管理凭据", 401);

  const ip = clientIpOf(req);

  // 主令牌（常量时间比较）
  if (timingSafeEqual(got, expected)) {
    return { label: "root", role: "root", token: got, ip };
  }

  // 会话令牌
  const s = await env.DB.prepare(
    `SELECT * FROM admin_sessions WHERE token=? AND expires_at>?`,
  )
    .bind(got, Date.now())
    .first<any>();
  if (!s) return fail("unauthorized", "管理凭据无效或已过期", 401);

  // 心跳（节流 60s）
  const now = Date.now();
  if (now - s.last_seen > 60_000) {
    await env.DB.prepare(`UPDATE admin_sessions SET last_seen=? WHERE token=?`)
      .bind(now, got)
      .run()
      .catch(() => {});
  }
  return {
    label: s.label || "admin",
    role: (s.role === "root" || s.role === "viewer" ? s.role : "admin") as AdminCtx["role"],
    token: got,
    ip,
  };
}

/** 是否 root 权限（主令牌或主令牌派生的会话）。 */
export function isRoot(ctx: AdminCtx): boolean {
  return ctx.role === "root";
}

/** 是否只读（viewer 不能写）。 */
export function isReadOnly(ctx: AdminCtx): boolean {
  return ctx.role === "viewer";
}

/**
 * 写操作守卫：viewer 一律 403。
 * 用法：const denied = await requireWriter(env, req); if (denied) return denied;
 */
export async function requireWriter(env: Env, req: Request): Promise<AdminCtx | Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;
  if (isReadOnly(ctx)) {
    return fail("unauthorized", "只读账号（viewer）不能执行写操作", 403);
  }
  return ctx;
}

/** POST /api/admin/login  {token, label?} → {session, expires_at} */
export async function handleAdminLogin(env: Env, req: Request): Promise<Response> {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return fail("not_found", "管理后台未启用", 404);

  const b = await readJson<{ token?: string; label?: string }>(req);
  const got = (b?.token || "").trim();
  if (!got || !timingSafeEqual(got, expected)) {
    await audit(env, null, "admin.login.failed", "admin", "", "凭据错误");
    return fail("unauthorized", "管理令牌无效", 401);
  }

  const session = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  const ip = clientIpOf(req);
  const ua = (req.headers.get("User-Agent") || "").slice(0, 200);

  await env.DB.prepare(
    `INSERT INTO admin_sessions (token, label, role, created_at, last_seen, expires_at, ip, ua)
     VALUES (?,?,?,?,?,?,?,?)`,
  )
    .bind(session, b?.label || "root", "root", now, now, now + ADMIN_TTL_MS, ip, ua)
    .run();

  await audit(env, { label: b?.label || "root", role: "root", token: session, ip }, "admin.login", "admin", "", ip);
  return json({ session, expires_at: now + ADMIN_TTL_MS });
}

/** POST /api/admin/logout */
export async function handleAdminLogout(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;
  // 直接按 token 删：主令牌不在表里，删不到也无害
  if (ctx.token) {
    await env.DB.prepare(`DELETE FROM admin_sessions WHERE token=?`).bind(ctx.token).run();
  }
  await audit(env, ctx, "admin.logout");
  return json({ ok: true });
}

/** 分页参数解析。 */
export function pageParams(req: Request, defSize = 30): { page: number; size: number; offset: number } {
  const u = new URL(req.url);
  const page = Math.max(0, parseInt(u.searchParams.get("page") || "0", 10) || 0);
  const size = Math.min(200, Math.max(5, parseInt(u.searchParams.get("size") || String(defSize), 10) || defSize));
  return { page, size, offset: page * size };
}

/** 通用：取单值。 */
export async function one(env: Env, sql: string, ...binds: any[]): Promise<any> {
  const r = await env.DB.prepare(sql).bind(...binds).first<any>();
  return r ?? {};
}

/** 通用：取列表。 */
export async function many(env: Env, sql: string, ...binds: any[]): Promise<any[]> {
  const r = await env.DB.prepare(sql).bind(...binds).all<any>();
  return r.results ?? [];
}

/** 生成人类可读的兑换码：KAI-XXXX-XXXX-XXXX */
export function genCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 去掉易混字符
  const pick = (n: number) =>
    Array.from(crypto.getRandomValues(new Uint8Array(n)))
      .map((b) => alphabet[b % alphabet.length])
      .join("");
  return `KAI-${pick(4)}-${pick(4)}-${pick(4)}`;
}

export { randomHex, ADMIN_TTL_MS };
