/** 通用 HTTP 工具：JSON 响应、错误码、鉴权、限流。 */

import type { Env, UserRow } from "./types";

export const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extra },
  });
}

/** 客户端识别的错误码（见 docs/BACKEND-INTEGRATION.md §4）。 */
export type ErrorCode =
  | "unauthorized"
  | "invalid_credentials"
  | "banned"
  | "agreement_required"
  | "validation_values_mismatch"
  | "feature_required"
  | "plan_required"
  | "quota_exceeded"
  | "not_found"
  | "busy"
  | "invalid_or_used"
  | "redeem_disabled"
  | "rate_limited"
  | "internal";

export function fail(code: ErrorCode, message: string, status = 400): Response {
  return json({ code, message }, status);
}

export function bearer(req: Request): string | null {
  const h = req.headers.get("Authorization") || "";
  if (!h.startsWith("Bearer ")) return null;
  const t = h.slice(7).trim();
  return t || null;
}

export interface AuthContext {
  user: UserRow;
  token: string;
}

export async function requireAuth(env: Env, req: Request): Promise<AuthContext | Response> {
  const token = bearer(req);
  if (!token) return fail("unauthorized", "登录已过期，请重新登录", 401);

  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND s.revoked = 0`,
  )
    .bind(token)
    .first<UserRow>();

  if (!row) return fail("unauthorized", "登录已过期，请重新登录", 401);
  if (row.banned) return fail("banned", "账号已被封禁", 403);

  // 心跳更新（节流：>5 分钟才写，省 D1 写额度）
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE sessions SET last_seen_at = ? WHERE token = ? AND last_seen_at < ?`,
  )
    .bind(now, token, now - 5 * 60_000)
    .run()
    .catch(() => {});

  return { user: row, token };
}

export function isResponse(x: unknown): x is Response {
  return x instanceof Response;
}

/**
 * 滑动窗口限流（D1）。
 * @returns true = 允许，false = 超限
 */
export async function allowRate(
  env: Env,
  bucket: string,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  // 测试/本地调试可关闭（生产不要设）
  if ((env as unknown as { RATE_LIMIT_OFF?: string }).RATE_LIMIT_OFF === "1") return true;
  const now = Date.now();
  const row = await env.DB.prepare(`SELECT count, window_start FROM rate_limits WHERE bucket = ?`)
    .bind(bucket)
    .first<{ count: number; window_start: number }>();

  if (!row || now - row.window_start > windowMs) {
    await env.DB.prepare(
      `INSERT INTO rate_limits (bucket, count, window_start) VALUES (?, 1, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = 1, window_start = ?`,
    )
      .bind(bucket, now, now)
      .run();
    return true;
  }

  if (row.count >= limit) return false;

  await env.DB.prepare(`UPDATE rate_limits SET count = count + 1 WHERE bucket = ?`)
    .bind(bucket)
    .run();
  return true;
}

export function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") || req.headers.get("X-Real-IP") || "unknown";
}

/** 读取 JSON body，失败返回 null。 */
export async function readJson<T = Record<string, unknown>>(req: Request): Promise<T | null> {
  try {
    const text = await req.text();
    if (!text.trim()) return {} as T;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
