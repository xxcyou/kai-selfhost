/**
 * 管理后台 · 兑换码池。
 */

import type { Env } from "../types";
import { fail, json, readJson } from "../http";
import { audit, genCode, many, one, pageParams, requireAdmin, requireWriter } from "./core";

/** GET /api/admin/codes?page=&batch=&status= */
export async function handleCodesList(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const { page, size, offset } = pageParams(req, 50);
  const batch = (u.searchParams.get("batch") || "").trim();
  const status = (u.searchParams.get("status") || "").trim();

  const conds: string[] = [];
  const binds: any[] = [];
  if (batch) {
    conds.push(`batch=?`);
    binds.push(batch);
  }
  if (status === "unused") conds.push(`used_count=0 AND disabled=0`);
  if (status === "used") conds.push(`used_count>0`);
  if (status === "disabled") conds.push(`disabled=1`);
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

  const total = await one(env, `SELECT COUNT(*) AS n FROM redeem_codes ${where}`, ...binds);
  const rows = await many(
    env,
    `SELECT * FROM redeem_codes ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ...binds,
    size,
    offset,
  );

  const stats = await one(
    env,
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN used_count>0 THEN 1 ELSE 0 END) AS used,
            SUM(CASE WHEN used_count=0 AND disabled=0 THEN 1 ELSE 0 END) AS unused,
            SUM(CASE WHEN disabled=1 THEN 1 ELSE 0 END) AS disabled
     FROM redeem_codes`,
  );

  const batches = await many(
    env,
    `SELECT batch, COUNT(*) AS n, SUM(CASE WHEN used_count>0 THEN 1 ELSE 0 END) AS used
     FROM redeem_codes WHERE batch!='' GROUP BY batch ORDER BY MIN(created_at) DESC LIMIT 30`,
  );

  return json({
    total: Number(total.n ?? 0),
    page,
    size,
    items: rows,
    stats: {
      total: Number(stats.total ?? 0),
      used: Number(stats.used ?? 0),
      unused: Number(stats.unused ?? 0),
      disabled: Number(stats.disabled ?? 0),
    },
    batches,
  });
}

/** POST /api/admin/codes/generate  {count, days, plan?, max_uses?, expires_at?, note?} */
export async function handleCodesGenerate(env: Env, req: Request): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const b = await readJson<{
    count?: number;
    days?: number;
    plan?: string;
    max_uses?: number;
    expires_at?: number;
    note?: string;
  }>(req);
  if (!b) return fail("validation_values_mismatch", "请求格式异常", 400);

  const count = Math.min(500, Math.max(1, Number(b.count ?? 10)));
  const days = Math.min(3650, Math.max(1, Number(b.days ?? 365)));
  const plan = b.plan === "free" ? "free" : "pro";
  const maxUses = Math.min(100, Math.max(1, Number(b.max_uses ?? 1)));
  const batch = `b${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Math.random()
    .toString(36)
    .slice(2, 7)}`;
  const now = Date.now();

  const created: string[] = [];
  for (let i = 0; i < count; i++) {
    let code = genCode();
    // 极小概率碰撞，重试几次
    for (let t = 0; t < 3; t++) {
      const dup = await one(env, `SELECT code FROM redeem_codes WHERE code=?`, code);
      if (!dup.code) break;
      code = genCode();
    }
    await env.DB.prepare(
      `INSERT OR IGNORE INTO redeem_codes
        (code, days, plan, batch, max_uses, used_count, used_by, used_at, created_at, expires_at, disabled, note)
       VALUES (?,?,?,?,?,0,'',0,?,?,0,?)`,
    )
      .bind(code, days, plan, batch, maxUses, now, Number(b.expires_at ?? 0), b.note ?? "")
      .run();
    created.push(code);
  }

  await audit(env, ctx, "codes.generate", "batch", batch, `count=${created.length} days=${days} plan=${plan}`);
  return json({ ok: true, batch, count: created.length, codes: created });
}

/** POST /api/admin/codes/:code/disable  {disabled} */
export async function handleCodeDisable(env: Env, req: Request, code: string): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const b = await readJson<{ disabled?: boolean }>(req);
  const disabled = b?.disabled !== false;
  await env.DB.prepare(`UPDATE redeem_codes SET disabled=? WHERE code=?`)
    .bind(disabled ? 1 : 0, code)
    .run();
  await audit(env, ctx, disabled ? "codes.disable" : "codes.enable", "code", code);
  return json({ ok: true, disabled });
}

/** DELETE /api/admin/codes/:code */
export async function handleCodeDelete(env: Env, req: Request, code: string): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  await env.DB.prepare(`DELETE FROM redeem_codes WHERE code=?`).bind(code).run();
  await audit(env, ctx, "codes.delete", "code", code);
  return json({ ok: true });
}

/** DELETE /api/admin/codes?batch=xxx  批量删除未使用的 */
export async function handleBatchDelete(env: Env, req: Request): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const batch = u.searchParams.get("batch") || "";
  if (!batch) return fail("validation_values_mismatch", "缺少 batch", 400);

  const r = await env.DB.prepare(`DELETE FROM redeem_codes WHERE batch=? AND used_count=0`)
    .bind(batch)
    .run();
  const removed = (r.meta as any)?.changes ?? 0;
  await audit(env, ctx, "codes.batch.delete", "batch", batch, `removed=${removed}`);
  return json({ ok: true, removed });
}

/** GET /api/admin/codes/export?batch=  导出为纯文本（每行一个） */
export async function handleCodesExport(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const batch = u.searchParams.get("batch") || "";
  const rows = batch
    ? await many(env, `SELECT code, days FROM redeem_codes WHERE batch=? ORDER BY created_at`, batch)
    : await many(env, `SELECT code, days FROM redeem_codes WHERE used_count=0 AND disabled=0 ORDER BY created_at`);

  const text = rows.map((r) => `${r.code}\t${r.days}天`).join("\n");
  return new Response(text, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="kai-codes-${batch || "unused"}.txt"`,
    },
  });
}
