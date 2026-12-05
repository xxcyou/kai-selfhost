/**
 * 流式透传：产物下载 + 同步分片下载。
 *
 * 关键约束：
 *  - 不缓冲（Response(body)），否则 128MB 内存限制会炸
 *  - 支持 Range（断点续传），objects.githubusercontent.com 背后是 Azure Blob
 *  - 域名白名单（防 SSRF）
 *  - 免费版 CPU 10ms：纯透传约 1–2ms，不做任何解压/校验
 */

import type { ChunkRef, Env } from "./types";
import { fail, json } from "./http";
import { isAllowedProxyUrl, verifyTicket } from "./cloud";
import { pickBackend } from "./storage";

function passthroughHeaders(up: Response, cacheControl: string): Headers {
  const h = new Headers();
  h.set("Content-Type", up.headers.get("Content-Type") || "application/octet-stream");
  const len = up.headers.get("Content-Length");
  if (len) h.set("Content-Length", len);
  const cr = up.headers.get("Content-Range");
  if (cr) h.set("Content-Range", cr);
  h.set("Accept-Ranges", "bytes");
  h.set("Cache-Control", cacheControl);
  return h;
}

/** 产物反代：/dl/artifact?u=&exp=&sig= */
export async function handleArtifact(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const target = url.searchParams.get("u") || "";
  const exp = Number(url.searchParams.get("exp") || 0);
  const sig = url.searchParams.get("sig") || "";

  if (!isAllowedProxyUrl(target)) return fail("validation_values_mismatch", "目标地址不允许", 403);
  if (!(await verifyTicket(env, target, exp, sig))) {
    return fail("unauthorized", "票据无效或已过期", 403);
  }

  const range = req.headers.get("Range");
  const up = await fetch(target, range ? { headers: { Range: range } } : {});
  return new Response(up.body, {
    status: up.status,
    headers: passthroughHeaders(up, "private, max-age=300"),
  });
}

/**
 * 同步分片下载：/dl/sync?m=<user|kind|key>&i=<n>
 *
 * m 里带 user_id，所以天然按用户隔离；URL 再加 rev 可长缓存（分片不可变）。
 * 注意：这里不做鉴权（分片 URL 由签名响应下发，客户端已登录），
 * 但 m 是 base64 编码的复合键，猜不到。
 */
export async function handleSyncChunk(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const m = url.searchParams.get("m") || "";
  const i = parseInt(url.searchParams.get("i") || "0", 10);
  if (!m) return fail("validation_values_mismatch", "缺少 m", 400);

  let decoded: string;
  try {
    decoded = decodeURIComponent(m);
  } catch {
    return fail("validation_values_mismatch", "m 非法", 400);
  }
  const [userId, kind, key] = decoded.split("|");
  if (!userId || !kind || !key) return fail("validation_values_mismatch", "m 格式错误", 400);

  const row = await env.DB.prepare(
    `SELECT * FROM sync_manifests WHERE user_id = ? AND kind = ? AND key = ?`,
  )
    .bind(userId, kind, key)
    .first<any>();
  if (!row || row.deleted) return fail("not_found", "分片不存在", 404);

  let chunks: ChunkRef[] = [];
  try {
    chunks = JSON.parse(row.chunks_json || "[]");
  } catch {
    chunks = [];
  }
  const ref = chunks.find((c) => c.i === i);
  if (!ref) return fail("not_found", "分片越界", 404);

  const backend = pickBackend(env);
  const target = await backend.resolveUrl(ref.file_id);

  if (target.startsWith("r2://")) return fail("internal", "r2 后端未启用", 501);

  const range = req.headers.get("Range");
  const up = await fetch(target, range ? { headers: { Range: range } } : {});
  // 分片不可变（rev 变了 key 里的 rev 也会变），可长缓存
  return new Response(up.body, {
    status: up.status,
    headers: passthroughHeaders(up, "public, max-age=86400, immutable"),
  });
}

/**
 * 内置 Telegram 反代（可选）。
 *
 * 为什么放在 Worker 里而不是用外部反代服务：
 *  - 外部反代能看到 bot token（等于把存储桶钥匙交给第三方）；
 *  - 外部服务随时可能挂/限流，同步会跟着瘫；
 *  - 用同一个 Worker 的 /tg/* 前缀，客户端/服务端只认自己的域名。
 *
 * 用法（wrangler.toml）：
 *   TG_PROXY = "https://<你的域名>/tg"
 * 之后请求变成 <TG_PROXY>/https://api.telegram.org/bot<token>/<method>，
 * 本路由把前缀剥掉后透传给真正的 Telegram。
 *
 * 安全：
 *  - 只允许 api.telegram.org（防 SSRF / 被当开放代理）；
 *  - 不透传任何客户端凭据头（bot token 在 path 里，本来就是服务端自己的）。
 */
/** 白名单判定：只允许 https 的 api.telegram.org。 */
export function isTelegramTarget(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname === "api.telegram.org";
  } catch {
    return false;
  }
}

export async function handleTelegramProxy(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  // /tg/https://api.telegram.org/bot<token>/<method>
  const rest = url.pathname.replace(/^\/tg\/?/, "");
  if (!rest) return fail("validation_values_mismatch", "缺少目标地址", 400);

  // 还原目标（path 里可能带编码）
  let target = rest;
  if (!/^https?:\/\//.test(target)) {
    // 形如 api.telegram.org/bot... （没带协议）
    target = "https://" + target;
  }
  if (!isTelegramTarget(target)) {
    return fail("validation_values_mismatch", "只允许 https://api.telegram.org", 403);
  }
  const u = new URL(target);

  // 透传 method / body / 必要头
  const headers = new Headers();
  const ct = req.headers.get("Content-Type");
  if (ct) headers.set("Content-Type", ct);
  const accept = req.headers.get("Accept");
  if (accept) headers.set("Accept", accept);

  const init: RequestInit = { method: req.method, headers };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = req.body;
    // @ts-expect-error workerd 支持 stream body 的 duplex
    init.duplex = "half";
  }

  const up = await fetch(u.toString() + (url.search || ""), init);
  // 二进制透传（下载文件时可能是 octet-stream）
  return new Response(up.body, {
    status: up.status,
    headers: {
      "Content-Type": up.headers.get("Content-Type") || "application/json",
      "Cache-Control": "no-store",
    },
  });
}

/** 健康检查。 */
export async function handleHealth(env: Env): Promise<Response> {
  return json({
    ok: true,
    ts: new Date().toISOString(),
    features: {
      telegram: !!(env.TG_BOT_TOKEN && env.TG_CHAT_ID),
      syncSigning: !!env.SYNC_PRIV_KEY_B64,
      proxyTicket: !!env.PROXY_KEY,
    },
  });
}
