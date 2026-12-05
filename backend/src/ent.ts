/**
 * 权益（会员）。
 *
 * 契约对齐客户端：
 *  - GET  /api/kai/ent/snapshot   → {plan, plan_expires, ttl_sec, features:{name:{ok,reason,quota_left,quota_limit}}}
 *  - GET  /api/kai/ent/membership → {plan, member, expires, days_left, duration_label}
 *  - POST /api/kai/ent/check      → {ok, features:{name:{ok,reason}}}
 *  - POST /api/kai/ent/token      → {token, exp, plan, member}
 *  - POST /api/kai/ent/redeem     → {ok, plan, days}
 *
 * 云同步 / 云端环境 = 会员专属（min_plan=pro），与客户端固化逻辑一致。
 */

import type { Env, MembershipRow } from "./types";
import { fail, isResponse, json, readJson, requireAuth } from "./http";
import { b64urlEncode, randomHex } from "./crypto";

/** 功能点定义：min_plan 决定谁能用。 */
const FEATURES: Record<string, { minPlan: "free" | "pro"; label: string }> = {
  cloud_sync: { minPlan: "pro", label: "云同步" },
  cloud_build: { minPlan: "pro", label: "云端环境" },
  pro_pack: { minPlan: "pro", label: "会员内容包" },
};

export function isPro(m: MembershipRow | null): boolean {
  if (!m) return false;
  if (m.plan !== "pro") return false;
  // expires_at = 0 表示不限期（自建场景）；否则必须未过期
  return m.expires_at === 0 || m.expires_at > Date.now();
}

export async function loadMembership(env: Env, userId: string): Promise<MembershipRow | null> {
  return env.DB.prepare(`SELECT * FROM memberships WHERE user_id = ?`)
    .bind(userId)
    .first<MembershipRow>();
}

function featureState(name: string, pro: boolean) {
  const def = FEATURES[name];
  if (!def) return { ok: false, reason: "disabled", quota_left: 0, quota_limit: 0 };
  if (def.minPlan === "pro" && !pro) {
    return { ok: false, reason: "plan_required", quota_left: 0, quota_limit: 0 };
  }
  return { ok: true, reason: "ok", quota_left: -1, quota_limit: 0 };
}

export async function handleSnapshot(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const m = await loadMembership(env, ctx.user.id);
  const pro = isPro(m);
  const features: Record<string, unknown> = {};
  for (const name of Object.keys(FEATURES)) features[name] = featureState(name, pro);

  return json({
    plan: pro ? "pro" : "free",
    plan_expires: m && m.expires_at > 0 ? new Date(m.expires_at).toISOString() : "",
    ttl_sec: 300,
    features,
  });
}

export async function handleMembership(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const m = await loadMembership(env, ctx.user.id);
  const pro = isPro(m);
  const expires = m && m.expires_at > 0 ? new Date(m.expires_at).toISOString() : "";
  const daysLeft =
    m && m.expires_at > 0
      ? Math.max(0, Math.ceil((m.expires_at - Date.now()) / 86400_000))
      : -1;

  // 字段名对齐客户端 MembershipParsing.parseMembership：
  // plan / plan_expires / is_member / days_left / redeem_enabled / benefits / contact / card_url ...
  return json({
    plan: pro ? "pro" : "free",
    plan_expires: expires,
    is_member: pro,
    member: pro,
    days_left: daysLeft,
    duration_label: pro ? (m?.expires_at === 0 ? "自建·不限期" : `${daysLeft} 天`) : "免费",
    redeem_enabled: true,
    benefits: [
      "云同步（跨设备同步技能 / MCP / 记忆 / 会话）",
      "云端环境（构建与逆向，使用你自己的 GitHub 额度）",
      "会员内容包",
    ],
    contact: "",
    card_url: "",
    price_note: "本服务为自建部署，会员由管理员开通或使用兑换码。",
    free_mode: false,
    free_mode_label: "免费模式",
    free_mode_mode: "",
    free_mode_expires: "",
    free_mode_note: "",
  });
}

export async function handleCheck(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const body = await readJson<{ features?: string[]; feature?: string }>(req);
  let names = body?.features ?? [];
  if (!Array.isArray(names)) names = [];
  if (body?.feature) names = [...names, body.feature];

  const m = await loadMembership(env, ctx.user.id);
  const pro = isPro(m);
  const out: Record<string, { ok: boolean; reason: string }> = {};
  for (const n of names) {
    const s = featureState(n, pro);
    out[n] = { ok: s.ok, reason: s.reason };
  }
  return json({ ok: true, features: out });
}

export async function handleEntToken(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const m = await loadMembership(env, ctx.user.id);
  const pro = isPro(m);

  return json({
    token: b64urlEncode(crypto.getRandomValues(new Uint8Array(24))),
    exp: Math.floor(Date.now() / 1000) + 600,
    plan: pro ? "pro" : "free",
    member: pro,
  });
}

/** 兑换码：自建场景用固定前缀 + 时长（可改成 D1 表管理）。 */
export async function handleRedeem(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const body = await readJson<{ code?: string }>(req);
  const code = (body?.code || "").trim().toUpperCase();
  if (!code) return fail("invalid_or_used", "请输入兑换码", 400);

  const now = Date.now();

  // 优先查码池（管理后台生成）；查不到再走规则码（兼容旧行为）
  let row = await env.DB.prepare(`SELECT * FROM redeem_codes WHERE code = ?`)
    .bind(code)
    .first<any>();

  let days: number;
  if (row) {
    if (row.disabled) return fail("invalid_or_used", "兑换码无效、已使用或已过期", 400);
    if (row.used_count >= row.max_uses) return fail("invalid_or_used", "兑换码无效、已使用或已过期", 400);
    if (row.expires_at > 0 && row.expires_at < now) {
      return fail("invalid_or_used", "兑换码无效、已使用或已过期", 400);
    }
    days = Number(row.days);
    // 原子占用：只有 used_count 未变时才成功（防并发重复兑换）
    const upd = await env.DB.prepare(
      `UPDATE redeem_codes SET used_count = used_count + 1, used_by = ?, used_at = ?
       WHERE code = ? AND used_count = ? AND disabled = 0`,
    )
      .bind(ctx.user.id, now, code, row.used_count)
      .run();
    if (((upd.meta as any)?.changes ?? 0) === 0) {
      return fail("invalid_or_used", "兑换码无效、已使用或已过期", 400);
    }
  } else {
    // 规则码：KAI-<天数>D-<随机>
    const m = /^KAI-(\d{1,4})D-[A-Z0-9]{4,12}$/.exec(code);
    if (!m) return fail("invalid_or_used", "兑换码无效、已使用或已过期", 400);
    days = Math.min(3650, parseInt(m[1], 10));
  }

  const cur = await loadMembership(env, ctx.user.id);
  const base = cur && cur.expires_at > now ? cur.expires_at : now;
  const expires = base + days * 86400_000;

  await env.DB.prepare(
    `INSERT INTO memberships (user_id, plan, expires_at, updated_at) VALUES (?, 'pro', ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET plan = 'pro', expires_at = ?, updated_at = ?`,
  )
    .bind(ctx.user.id, expires, now, expires, now)
    .run();

  const daysLeft = Math.max(0, Math.ceil((expires - now) / 86400_000));
  // 字段名对齐客户端 MembershipParsing.parseRedeem（ok + plan/plan_expires/days_left/duration_label）
  return json({
    ok: true,
    plan: "pro",
    plan_expires: new Date(expires).toISOString(),
    days_left: daysLeft,
    duration_label: `${daysLeft} 天`,
    days,
    expires_at: expires,
  });
}

export async function handleEntEvent(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  return json({ ok: true });
}
