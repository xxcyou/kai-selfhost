/**
 * 多管理员账号（独立于用户账号）。
 */

import type { Env } from "../types";
import { fail, json, readJson } from "../http";
import { pbkdf2, randomHex, timingSafeEqual } from "../crypto";
import { audit, isRoot, many, one, requireAdmin, type AdminCtx } from "./core";

/** GET /api/admin/admins */
export async function handleAdminsList(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const rows = await many(
    env,
    `SELECT id, username, role, created_at, last_login, disabled FROM admin_users ORDER BY created_at`,
  );
  return json({ items: rows, me: ctx.label, role: ctx.role });
}

/** POST /api/admin/admins  {username,password,role} */
export async function handleAdminsCreate(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;
  if (!isRoot(ctx)) return fail("unauthorized", "只有 root 可管理管理员", 403);

  const b = await readJson<{ username?: string; password?: string; role?: string }>(req);
  const username = (b?.username || "").trim().toLowerCase();
  const password = b?.password || "";
  const role = b?.role === "viewer" ? "viewer" : "admin";

  if (!/^[a-z0-9_.-]{3,32}$/.test(username)) {
    return fail("validation_values_mismatch", "用户名需 3-32 位字母数字", 400);
  }
  if (password.length < 8) return fail("validation_values_mismatch", "密码至少 8 位", 400);

  const dup = await one(env, `SELECT id FROM admin_users WHERE username=?`, username);
  if (dup.id) return fail("validation_values_mismatch", "用户名已存在", 400);

  const id = `ad_${randomHex(6)}`;
  const salt = randomHex(16);
  const hash = await pbkdf2(password, salt, 6000, env.PW_PEPPER || "");
  await env.DB.prepare(
    `INSERT INTO admin_users (id, username, pw_hash, pw_salt, role, created_at, last_login, disabled)
     VALUES (?,?,?,?,?,?,0,0)`,
  )
    .bind(id, username, hash, salt, role, Date.now())
    .run();

  await audit(env, ctx, "admin.user.create", "admin_user", id, `${username} role=${role}`);
  return json({ ok: true, id, username, role });
}

/** POST /api/admin/admins/:id/password  {password} */
export async function handleAdminPassword(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;
  if (!isRoot(ctx)) return fail("unauthorized", "只有 root 可改密码", 403);

  const b = await readJson<{ password?: string }>(req);
  const password = b?.password || "";
  if (password.length < 8) return fail("validation_values_mismatch", "密码至少 8 位", 400);

  const salt = randomHex(16);
  const hash = await pbkdf2(password, salt, 6000, env.PW_PEPPER || "");
  await env.DB.prepare(`UPDATE admin_users SET pw_hash=?, pw_salt=? WHERE id=?`)
    .bind(hash, salt, id)
    .run();
  await audit(env, ctx, "admin.user.password", "admin_user", id);
  return json({ ok: true });
}

/** POST /api/admin/admins/:id/disable  {disabled} */
export async function handleAdminDisable(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;
  if (!isRoot(ctx)) return fail("unauthorized", "只有 root 可停用", 403);

  const b = await readJson<{ disabled?: boolean }>(req);
  const disabled = b?.disabled !== false;
  await env.DB.prepare(`UPDATE admin_users SET disabled=? WHERE id=?`).bind(disabled ? 1 : 0, id).run();
  await audit(env, ctx, disabled ? "admin.user.disable" : "admin.user.enable", "admin_user", id);
  return json({ ok: true, disabled });
}

/** DELETE /api/admin/admins/:id */
export async function handleAdminDelete(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;
  if (!isRoot(ctx)) return fail("unauthorized", "只有 root 可删除", 403);

  await env.DB.prepare(`DELETE FROM admin_users WHERE id=?`).bind(id).run();
  await audit(env, ctx, "admin.user.delete", "admin_user", id);
  return json({ ok: true });
}

/** POST /api/admin/admins/login  {username,password} → 会话 */
export async function handleAdminUserLogin(env: Env, req: Request): Promise<Response> {
  const b = await readJson<{ username?: string; password?: string }>(req);
  const username = (b?.username || "").trim().toLowerCase();
  const password = b?.password || "";
  if (!username || !password) return fail("unauthorized", "用户名或密码错误", 401);

  const row = await one(env, `SELECT * FROM admin_users WHERE username=?`, username);
  if (!row.id || row.disabled) return fail("unauthorized", "用户名或密码错误", 401);

  const hash = await pbkdf2(password, row.pw_salt, 6000, env.PW_PEPPER || "");
  if (!timingSafeEqual(hash, row.pw_hash)) {
    await audit(env, null, "admin.user.login.failed", "admin_user", row.id, username);
    return fail("unauthorized", "用户名或密码错误", 401);
  }

  const session = randomHex(24);
  const now = Date.now();
  const ttl = 12 * 3600_000;
  await env.DB.prepare(
    `INSERT INTO admin_sessions (token, label, role, created_at, last_seen, expires_at, ip, ua)
     VALUES (?,?,?,?,?,?,?,?)`,
  )
    .bind(session, username, row.role === "viewer" ? "viewer" : "admin", now, now, now + ttl, "", "")
    .run();
  await env.DB.prepare(`UPDATE admin_users SET last_login=? WHERE id=?`).bind(now, row.id).run();
  await audit(env, { label: username, role: row.role === "viewer" ? "viewer" : "admin", token: session, ip: "" }, "admin.user.login", "admin_user", row.id);

  return json({ session, expires_at: now + ttl, username, role: row.role });
}
