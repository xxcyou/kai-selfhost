/**
 * 账号与会话。
 *
 * 契约对齐客户端 KaiAccountClient：
 *  - 登录：POST /api/collections/users/auth-with-password  → {token, record}
 *  - 续期：POST /api/collections/users/auth-refresh        → {token, record}
 *  - 注册：POST /api/kai/auth/register                     → {ok}
 *  - 心跳：GET  /api/kai/me                                → {user, announcements, content}
 */

import type { Env, UserRow } from "./types";
import {
  allowRate,
  bearer,
  clientIp,
  fail,
  isResponse,
  json,
  readJson,
  requireAuth,
  type AuthContext,
} from "./http";
import { newId, newSessionToken, pbkdf2, randomHex, timingSafeEqual } from "./crypto";

/** 免费版 10ms CPU 上限：默认 6000 次（≈3.5ms）+ pepper 补偿强度。 */
function iterOf(env: Env): number {
  const n = parseInt(env.PBKDF2_ITER || "6000", 10);
  return Math.min(Math.max(n, 1000), 300_000);
}
function hashPw(env: Env, password: string, salt: string): Promise<string> {
  return pbkdf2(password, salt, iterOf(env), env.PW_PEPPER || "");
}

/** 记录登录历史（失败不阻塞）。 */
async function logLogin(
  env: Env,
  req: Request,
  userId: string,
  email: string,
  ok: boolean,
  reason: string,
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO login_history (ts, user_id, email, ok, reason, ip, ua) VALUES (?,?,?,?,?,?,?)`,
    )
      .bind(
        Date.now(),
        userId,
        email,
        ok ? 1 : 0,
        reason,
        clientIp(req),
        (req.headers.get("User-Agent") || "").slice(0, 160),
      )
      .run();
  } catch {
    /* ignore */
  }
}

function normEmail(s: string): string {
  return s.trim().toLowerCase();
}

function validEmail(s: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
}

async function issueSession(env: Env, userId: string): Promise<string> {
  const token = newSessionToken();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO sessions (token, user_id, created_at, last_seen_at, revoked)
     VALUES (?, ?, ?, ?, 0)`,
  )
    .bind(token, userId, now, now)
    .run();
  return token;
}

export async function handleRegister(env: Env, req: Request): Promise<Response> {
  const ip = clientIp(req);
  if (!(await allowRate(env, `reg:${ip}`, 5, 24 * 3600_000))) {
    return fail("busy", "注册过于频繁，请稍后再试", 429);
  }

  const body = await readJson<{
    email?: string;
    password?: string;
    agreement_version?: string;
    agree?: boolean;
  }>(req);
  if (!body) return fail("validation_values_mismatch", "请求格式异常", 400);

  const email = normEmail(body.email || "");
  const password = body.password || "";
  if (!validEmail(email)) return fail("validation_values_mismatch", "邮箱格式不正确", 400);
  if (password.length < 6) return fail("validation_values_mismatch", "密码至少 6 位", 400);
  if (!body.agreement_version) {
    return fail("agreement_required", "需要先同意用户协议与隐私政策", 400);
  }

  const exists = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`)
    .bind(email)
    .first();
  if (exists) return fail("validation_values_mismatch", "该邮箱已注册", 400);

  const id = newId("u_");
  const salt = randomHex(16);
  const hash = await hashPw(env, password, salt);
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO users (id, email, pw_hash, pw_salt, agreement_version, banned, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)`,
  )
    .bind(id, email, hash, salt, body.agreement_version, now)
    .run();

  await env.DB.prepare(
    `INSERT INTO memberships (user_id, plan, expires_at, updated_at) VALUES (?, 'free', 0, ?)`,
  )
    .bind(id, now)
    .run();

  return json({ ok: true, id });
}

export async function handleLogin(env: Env, req: Request): Promise<Response> {
  const body = await readJson<{
    identity?: string;
    email?: string;
    password?: string;
    agreement_version?: string;
  }>(req);
  if (!body) return fail("validation_values_mismatch", "请求格式异常", 400);

  const email = normEmail(body.identity || body.email || "");
  const password = body.password || "";
  if (!email || !password) {
    return fail("invalid_credentials", "账号或密码不正确", 400);
  }

  // 防爆破：同邮箱 10 次/10 分钟
  if (!(await allowRate(env, `login:${email}`, 10, 600_000))) {
    return fail("busy", "尝试过于频繁，请稍后再试", 429);
  }

  const user = await env.DB.prepare(`SELECT * FROM users WHERE email = ?`)
    .bind(email)
    .first<UserRow>();
  if (!user) {
    await logLogin(env, req, "", email, false, "no_user");
    return fail("invalid_credentials", "账号或密码不正确", 400);
  }

  const hash = await hashPw(env, password, user.pw_salt);
  if (!timingSafeEqual(hash, user.pw_hash)) {
    await logLogin(env, req, user.id, email, false, "bad_password");
    return fail("invalid_credentials", "账号或密码不正确", 400);
  }
  if (user.banned) {
    await logLogin(env, req, user.id, email, false, "banned");
    return fail("banned", "账号已被封禁", 403);
  }
  await logLogin(env, req, user.id, email, true, "");

  if (body.agreement_version && body.agreement_version !== user.agreement_version) {
    await env.DB.prepare(`UPDATE users SET agreement_version = ? WHERE id = ?`)
      .bind(body.agreement_version, user.id)
      .run();
  }

  const token = await issueSession(env, user.id);
  return json({ token, record: { id: user.id, email: user.email } });
}

export async function handleRefresh(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  // 旧 token 作废，换新（防重放）
  await env.DB.prepare(`UPDATE sessions SET revoked = 1 WHERE token = ?`)
    .bind(ctx.token)
    .run();
  const token = await issueSession(env, ctx.user.id);
  return json({ token, record: { id: ctx.user.id, email: ctx.user.email } });
}

export async function handleAgree(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  const body = await readJson<{ version?: string }>(req);
  const v = body?.version || env.AGREEMENT_VERSION;
  await env.DB.prepare(`UPDATE users SET agreement_version = ? WHERE id = ?`)
    .bind(v, ctx.user.id)
    .run();
  return json({ ok: true, version: v });
}

export async function handleChangePassword(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const body = await readJson<{ old_password?: string; new_password?: string }>(req);
  const oldPw = body?.old_password || "";
  const newPw = body?.new_password || "";
  if (newPw.length < 6) return fail("validation_values_mismatch", "新密码至少 6 位", 400);

  const hash = await hashPw(env, oldPw, ctx.user.pw_salt);
  if (!timingSafeEqual(hash, ctx.user.pw_hash)) {
    return fail("invalid_credentials", "原密码不正确", 400);
  }

  const salt = randomHex(16);
  const next = await hashPw(env, newPw, salt);
  await env.DB.prepare(`UPDATE users SET pw_hash = ?, pw_salt = ? WHERE id = ?`)
    .bind(next, salt, ctx.user.id)
    .run();

  // 其他设备全部下线，只保留当前
  await env.DB.prepare(`UPDATE sessions SET revoked = 1 WHERE user_id = ? AND token != ?`)
    .bind(ctx.user.id, ctx.token)
    .run();

  return json({ ok: true });
}

export async function handleLogoutAll(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  await env.DB.prepare(`UPDATE sessions SET revoked = 1 WHERE user_id = ?`)
    .bind(ctx.user.id)
    .run();
  return json({ ok: true });
}

export async function handleMe(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const anns = await env.DB.prepare(
    `SELECT id, title, body, level, created FROM announcements WHERE active = 1 ORDER BY created DESC LIMIT 20`,
  ).all<{ id: string; title: string; body: string; level: string; created: string }>();

  // 内容版本：必须与实际下发的 prompt_pack 一致，否则客户端不会去拉（版本号没变）
  const { contentVersion } = await import("./content");
  const promptVer = await contentVersion(env).catch(() => 1);

  return json({
    user: {
      id: ctx.user.id,
      email: ctx.user.email,
      // 客户端按字符串 "true" 判定
      banned: ctx.user.banned ? "true" : "false",
      agreement_version: ctx.user.agreement_version,
    },
    announcements: anns.results ?? [],
    content: {
      prompt_pack_version: promptVer,
      mcp_presets_version: 0,
      skills_bundle_version: 0,
    },
  });
}

export async function handleActivity(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  // 只记录，不阻塞
  return json({ ok: true });
}

export async function handleDeviceRegister(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  const dev = req.headers.get("X-KAI-Device") || randomHex(8);
  return json({ ok: true, device_id: dev, bound: true });
}
