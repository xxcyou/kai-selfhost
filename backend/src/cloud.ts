/**
 * 云端环境：平台只做两件事，且全程不接触 GitHub token。
 *
 *  ① GET  /api/kai/cloud/config        能力清单（会员门禁）
 *  ② GET  /api/kai/cloud/ticket?u=<url> 产物反代票据（HMAC，10 分钟）
 *  ③ POST /api/kai/cloud/upload         项目 zip 瞬态中转（15 分钟 TTL）
 *  ④ GET  /api/kai/usage                用量（APP 上报，平台不校验）
 *  ⑤ PUT  /api/kai/usage
 *
 * 平台不调用 api.github.com —— 这是设计约束 C2，代码里不存在该 fetch。
 */

import type { Env } from "./types";
import { allowRate, fail, isResponse, json, readJson, requireAuth } from "./http";
import { hmacSha256Hex, newId, timingSafeEqual } from "./crypto";
import { isPro, loadMembership } from "./ent";
import { pickBackend } from "./storage";
import { resolveSlot } from "./slots";

const TICKET_TTL_MS = 10 * 60_000;
const UPLOAD_TTL_MS = 15 * 60_000;

/** 反代只允许这些域名（防 SSRF）。 */
const ALLOWED_PROXY_HOSTS = new Set([
  "objects.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

export function isAllowedProxyUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && ALLOWED_PROXY_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export async function signTicket(env: Env, payload: string, exp: number): Promise<string> {
  const key = env.PROXY_KEY || "dev-proxy-key";
  return hmacSha256Hex(`${payload}|${exp}`, key);
}

export async function verifyTicket(
  env: Env,
  payload: string,
  exp: number,
  sig: string,
): Promise<boolean> {
  if (!exp || Date.now() > exp) return false;
  const want = await signTicket(env, payload, exp);
  return timingSafeEqual(want, sig);
}

/** 能力清单（客户端 CloudEnvTool 依赖）。 */
export async function handleCloudConfig(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const m = await loadMembership(env, ctx.user.id);
  const pro = isPro(m);

  if (!pro) {
    return json({
      allowed: false,
      plan: "free",
      chunk_kb: 384,
      max_zip_mb: 800,
      capabilities: [],
      reason: "plan_required",
      message: "云端环境是会员功能。",
    });
  }

  return json({
    allowed: true,
    plan: "pro",
    chunk_kb: 384,
    max_zip_mb: 800,
    capabilities: [
      {
        id: "android_build",
        name: "Android 构建",
        input_kind: "project",
        output_kind: "apk",
        installable: true,
        limits: { max_input_mb: 800, timeout_sec: 1800 },
      },
      {
        id: "native_build",
        name: "Native 构建",
        input_kind: "project",
        output_kind: "binary",
        installable: false,
        limits: { max_input_mb: 800, timeout_sec: 1800 },
      },
    ],
    note: "构建由用户自己的 GitHub Actions 执行；平台只提供文件中转与产物反代。",
  });
}

/** 产物反代票据。 */
export async function handleTicket(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const m = await loadMembership(env, ctx.user.id);
  if (!isPro(m)) return fail("plan_required", "云端环境是会员功能", 403);

  const url = new URL(req.url);
  const target = url.searchParams.get("u") || "";
  if (!isAllowedProxyUrl(target)) {
    return fail("validation_values_mismatch", "只允许 GitHub 对象存储地址", 400);
  }

  const exp = Date.now() + TICKET_TTL_MS;
  const sig = await signTicket(env, target, exp);
  const q = new URLSearchParams({ u: target, exp: String(exp), sig });
  return json({
    url: `/dl/artifact?${q.toString()}`,
    expires_in: Math.floor(TICKET_TTL_MS / 1000),
  });
}

/** 项目 zip 中转：创建。 */
export async function handleUploadCreate(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const m = await loadMembership(env, ctx.user.id);
  if (!isPro(m)) return fail("plan_required", "云端环境是会员功能", 403);

  if (!(await allowRate(env, `upload:${ctx.user.id}`, 20, 3600_000))) {
    return fail("busy", "上传过于频繁", 429);
  }

  const body = await readJson<{ size?: number }>(req);
  const size = Number(body?.size || 0);
  const maxZip = 800 * 1024 * 1024;
  if (size <= 0 || size > maxZip) {
    return fail("validation_values_mismatch", `项目大小需在 1B–800MB`, 400);
  }

  const id = newId("up_");
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO uploads (id, user_id, size, received, storage, storage_ref, status, created_at, expires_at)
     VALUES (?, ?, ?, 0, 'telegram', '', 'uploading', ?, ?)`,
  )
    .bind(id, ctx.user.id, size, now, now + UPLOAD_TTL_MS)
    .run();

  const exp = now + UPLOAD_TTL_MS;
  const putSig = await signTicket(env, `${id}|put`, exp);
  const getSig = await signTicket(env, `${id}|get`, exp);

  return json({
    id,
    put_url: `/dl/upload/${id}?exp=${exp}&sig=${putSig}`,
    get_url: `/dl/upload/${id}?exp=${exp}&sig=${getSig}&get=1`,
    expires_in: Math.floor(UPLOAD_TTL_MS / 1000),
    max_size: maxZip,
  });
}

/** 项目 zip 中转：写入（Worker 收流 → 存 Telegram 分片）。 */
export async function handleUploadPut(env: Env, req: Request, id: string): Promise<Response> {
  const url = new URL(req.url);
  const exp = Number(url.searchParams.get("exp") || 0);
  const sig = url.searchParams.get("sig") || "";
  if (!(await verifyTicket(env, `${id}|put`, exp, sig))) {
    return fail("unauthorized", "上传票据无效或已过期", 403);
  }

  const row = await env.DB.prepare(`SELECT * FROM uploads WHERE id = ?`).bind(id).first<any>();
  if (!row) return fail("not_found", "上传任务不存在", 404);
  if (row.status !== "uploading") return fail("validation_values_mismatch", "该任务已结束", 409);
  if (Date.now() > row.expires_at) return fail("validation_values_mismatch", "已过期", 410);

  const data = new Uint8Array(await req.arrayBuffer());
  if (data.length === 0) return fail("validation_values_mismatch", "空文件", 400);
  if (data.length > row.size) return fail("validation_values_mismatch", "超过声明大小", 400);

  const backend = pickBackend(env);
  const slot = await resolveSlot(env, row.user_id);
  const stored = await backend.put(data, `${id}.zip`, slot.threadId);

  await env.DB.prepare(
    `UPDATE uploads SET received = ?, storage_ref = ?, status = 'ready' WHERE id = ?`,
  )
    .bind(data.length, stored.ref, id)
    .run();

  return json({ ok: true, size: data.length });
}

/** 项目 zip 中转：读出（GitHub workflow 拉取）。 */
export async function handleUploadGet(env: Env, req: Request, id: string): Promise<Response> {
  const url = new URL(req.url);
  const exp = Number(url.searchParams.get("exp") || 0);
  const sig = url.searchParams.get("sig") || "";
  if (!(await verifyTicket(env, `${id}|get`, exp, sig))) {
    return new Response("ticket invalid", { status: 403 });
  }

  const row = await env.DB.prepare(`SELECT * FROM uploads WHERE id = ?`).bind(id).first<any>();
  if (!row || row.status !== "ready") return new Response("not ready", { status: 404 });

  const backend = pickBackend(env);
  const target = await backend.resolveUrl(row.storage_ref);

  // 标记已消费（后续可清理）
  await env.DB.prepare(`UPDATE uploads SET status = 'consumed' WHERE id = ?`).bind(id).run();

  if (target.startsWith("r2://")) {
    return new Response("r2 backend not wired in this build", { status: 501 });
  }
  const up = await fetch(target, {
    headers: req.headers.get("Range") ? { Range: req.headers.get("Range")! } : {},
  });
  return new Response(up.body, {
    status: up.status,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": up.headers.get("Content-Length") ?? "",
      "Accept-Ranges": "bytes",
    },
  });
}

/** 用量：读。 */
export async function handleUsageGet(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const url = new URL(req.url);
  const month = url.searchParams.get("month") || new Date().toISOString().slice(0, 7);
  const row = await env.DB.prepare(
    `SELECT * FROM usage_reports WHERE user_id = ? AND month = ?`,
  )
    .bind(ctx.user.id, month)
    .first<any>();

  return json({
    month,
    runs_total: row?.runs_total ?? 0,
    runs_ok: row?.runs_ok ?? 0,
    runs_failed: row?.runs_failed ?? 0,
    minutes_total: row?.minutes_total ?? 0,
    last_run_at: row?.last_run_at ?? 0,
    last_run_id: row?.last_run_id ?? "",
    last_run_state: row?.last_run_state ?? "",
    reported_at: row?.reported_at ?? 0,
    note: "由 APP 上报的估算值；GitHub 无额度查询 API，以 GitHub 账单为准。",
  });
}

/** 用量：写（APP 上报）。 */
export async function handleUsagePut(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;

  const b = await readJson<{
    month?: string;
    runs_total?: number;
    runs_ok?: number;
    runs_failed?: number;
    minutes_total?: number;
    last_run_at?: number;
    last_run_id?: string;
    last_run_state?: string;
  }>(req);
  if (!b) return fail("validation_values_mismatch", "请求格式异常", 400);

  const month = b.month || new Date().toISOString().slice(0, 7);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO usage_reports
      (user_id, month, runs_total, runs_ok, runs_failed, minutes_total, last_run_at, last_run_id, last_run_state, reported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, month) DO UPDATE SET
       runs_total = excluded.runs_total, runs_ok = excluded.runs_ok,
       runs_failed = excluded.runs_failed, minutes_total = excluded.minutes_total,
       last_run_at = excluded.last_run_at, last_run_id = excluded.last_run_id,
       last_run_state = excluded.last_run_state, reported_at = excluded.reported_at`,
  )
    .bind(
      ctx.user.id,
      month,
      Math.max(0, Number(b.runs_total || 0)),
      Math.max(0, Number(b.runs_ok || 0)),
      Math.max(0, Number(b.runs_failed || 0)),
      Math.max(0, Number(b.minutes_total || 0)),
      Number(b.last_run_at || 0),
      String(b.last_run_id || ""),
      String(b.last_run_state || ""),
      now,
    )
    .run();

  return json({ ok: true });
}
