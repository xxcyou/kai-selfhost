/**
 * 客户端错误上报 + 服务端异常汇总。
 */

import type { Env } from "../types";
import { fail, json, readJson, requireAuth, isResponse } from "../http";
import { many, one, pageParams, requireAdmin, requireWriter } from "./core";

/** POST /api/kai/errors  客户端上报（需登录，限流） */
export async function handleReportError(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const b = await readJson<{ code?: string; message?: string; detail?: string }>(req);
  if (!b?.message) return fail("validation_values_mismatch", "缺少 message", 400);

  try {
    await env.DB.prepare(
      `INSERT INTO error_reports (ts, source, user_id, code, message, detail) VALUES (?,?,?,?,?,?)`,
    )
      .bind(
        Date.now(),
        "client",
        ctx.user.id,
        String(b.code || "").slice(0, 60),
        String(b.message).slice(0, 500),
        String(b.detail || "").slice(0, 2000),
      )
      .run();
  } catch {
    /* 上报失败不影响客户端 */
  }
  return json({ ok: true });
}

/** GET /api/admin/errors?page=&source= */
export async function handleErrorsList(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const { page, size, offset } = pageParams(req, 50);
  const source = (u.searchParams.get("source") || "").trim();

  const where = source ? `WHERE source=?` : "";
  const binds: any[] = source ? [source] : [];

  const total = await one(env, `SELECT COUNT(*) AS n FROM error_reports ${where}`, ...binds).catch(() => ({ n: 0 }));
  const rows = await many(
    env,
    `SELECT * FROM error_reports ${where} ORDER BY ts DESC LIMIT ? OFFSET ?`,
    ...binds,
    size,
    offset,
  ).catch(() => []);

  // 按 message 聚合 Top 10
  const top = await many(
    env,
    `SELECT code, message, COUNT(*) AS n FROM error_reports GROUP BY code, message ORDER BY n DESC LIMIT 10`,
  ).catch(() => []);

  return json({ total: Number(total.n ?? 0), page, size, items: rows, top });
}

/** DELETE /api/admin/errors?id= 或 ?all=1 */
export async function handleErrorsDelete(env: Env, req: Request): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  if (u.searchParams.get("all") === "1") {
    const r = await env.DB.prepare(`DELETE FROM error_reports`).run();
    return json({ ok: true, removed: (r.meta as any)?.changes ?? 0 });
  }
  const id = parseInt(u.searchParams.get("id") || "0", 10);
  if (!id) return fail("validation_values_mismatch", "缺少 id", 400);
  await env.DB.prepare(`DELETE FROM error_reports WHERE id=?`).bind(id).run();
  return json({ ok: true });
}
