/**
 * 云同步。
 *
 * 设计要点：
 *  - D1 只存 manifest（file_id 清单），正文在 Telegram
 *  - 小对象（< INLINE_MAX_BYTES）内联返回 content，大对象返回 external + url_template
 *  - 所有响应带 Ed25519 V2 签名（客户端 fail-closed：验签失败拒收）
 *  - 409 冲突语义与客户端一致（rev 单调递增）
 */

import type { ChunkRef, Env, SyncManifestRow } from "./types";
import { fail, isResponse, json, readJson, requireAuth } from "./http";
import { SyncSigner, sha256Hex, hex } from "./crypto";
import { V2_HMAC_KEY } from "./types";
import { chunkBuffer, pickBackend } from "./storage";
import { resolveSlot } from "./slots";
import { isPro, loadMembership } from "./ent";
import type { AuthContext } from "./http";

/** 签名器缓存（同一 isolate 内复用）。 */
let signer: SyncSigner | null = null;
export function getSigner(env: Env): SyncSigner {
  if (!signer) signer = new SyncSigner(env.SYNC_PRIV_KEY_B64 || "");
  return signer;
}

/** 构造带签名的 JSON 响应。 */
export async function signedJson(env: Env, data: unknown, status = 200): Promise<Response> {
  const body = new TextEncoder().encode(JSON.stringify(data));
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  const [sig2, ver] = await getSigner(env).signBody(body, V2_HMAC_KEY);
  if (sig2) {
    headers["X-KAI-Sync-Sig2"] = sig2;
    headers["X-KAI-Sync-Sig-V"] = ver;
  }
  return new Response(body, { status, headers });
}

/**
 * 云同步是会员专属（服务端硬校验）。
 * 客户端 ToolRegistry/CloudSync 已拦，这里是第二道：改包也拿不到。
 */
export async function requireSyncPlan(env: Env, ctx: AuthContext): Promise<Response | null> {
  const m = await loadMembership(env, ctx.user.id);
  if (!isPro(m)) {
    return fail("plan_required", "云同步是会员功能，请先开通会员", 403);
  }
  return null;
}

function chunkSizeOf(env: Env): number {
  const n = parseInt(env.CHUNK_BYTES || "8388608", 10);
  return Math.min(Math.max(n, 256 * 1024), 18 * 1024 * 1024);
}

function inlineMaxOf(env: Env): number {
  return parseInt(env.INLINE_MAX_BYTES || "65536", 10);
}

function quotaOf(env: Env): number {
  return parseInt(env.SYNC_QUOTA_BYTES || "52428800", 10);
}

/** 读后台覆盖的配额/阈值（settings 表优先）。 */
async function runtimeCfg(env: Env): Promise<{ quota: number; inlineMax: number }> {
  try {
    const { effectiveConfig } = await import("./admin/system");
    const c = await effectiveConfig(env);
    return { quota: c.syncQuota, inlineMax: c.inlineMax };
  } catch {
    return { quota: quotaOf(env), inlineMax: inlineMaxOf(env) };
  }
}

function parseChunks(row: SyncManifestRow): ChunkRef[] {
  try {
    const arr = JSON.parse(row.chunks_json || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/**
 * 拉取。
 * GET /api/kai/sync/pull?kind=<kind>&since=<iso>&cursor=<n>
 */
export async function handlePull(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  const denied = await requireSyncPlan(env, ctx);
  if (denied) return denied;

  const url = new URL(req.url);
  const kind = url.searchParams.get("kind") || "default";
  const since = url.searchParams.get("since") || "";
  const cursor = parseInt(url.searchParams.get("cursor") || "0", 10) || 0;
  const pageSize = 200;

  const rows = await env.DB.prepare(
    `SELECT * FROM sync_manifests
     WHERE user_id = ? AND kind = ? AND (? = '' OR updated_at > ?)
     ORDER BY updated_at ASC, key ASC
     LIMIT ? OFFSET ?`,
  )
    .bind(ctx.user.id, kind, since, since ? Date.parse(since) || 0 : 0, pageSize + 1, cursor)
    .all<SyncManifestRow>();

  const list = rows.results ?? [];
  const hasMore = list.length > pageSize;
  const page = hasMore ? list.slice(0, pageSize) : list;

  const items = page.map((r) => {
    const base = { key: r.key, rev: r.rev, deleted: !!r.deleted };
    if (r.deleted) return { ...base, content: null };

    // 小对象：内联在 D1（省一次 Telegram 往返，也让客户端拿到原始对象）
    if (r.inline_json) {
      let content: unknown = null;
      try {
        content = JSON.parse(r.inline_json);
      } catch {
        content = r.inline_json;
      }
      return { ...base, content };
    }

    // 大对象：外置分片，客户端按 url_template 拉取
    return {
      ...base,
      content: null,
      external: {
        chunks: r.chunk_count,
        total_size: r.total_size,
        sha256: r.sha256,
        url_template: `/dl/sync?m=${encodeURIComponent(`${r.user_id}|${r.kind}|${r.key}`)}&i={i}`,
      },
    };
  });

  return signedJson(env, {
    server_time: new Date().toISOString(),
    protocol_version: 2,
    items,
    next_cursor: hasMore ? cursor + pageSize : null,
  });
}

/**
 * 推送（元数据 + 小对象内联）。
 * POST /api/kai/sync/push {kind, items:[{key, rev, content}]}
 */
export async function handlePush(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  const denied = await requireSyncPlan(env, ctx);
  if (denied) return denied;

  const body = await readJson<{
    kind?: string;
    items?: { key?: string; rev?: number; content?: unknown }[];
  }>(req);
  if (!body) return fail("validation_values_mismatch", "请求格式异常", 400);

  const kind = body.kind || "default";
  const items = body.items || [];
  if (!items.length) return signedJson(env, { results: [], server_time: new Date().toISOString() });
  if (items.length > 200) return fail("validation_values_mismatch", "单批最多 200 条", 400);

  // 配额：该用户所有 kind 的 total_size 之和
  const sumRow = await env.DB.prepare(
    `SELECT COALESCE(SUM(total_size),0) AS total FROM sync_manifests WHERE user_id = ? AND deleted = 0`,
  )
    .bind(ctx.user.id)
    .first<{ total: number }>();
  const quota = (await runtimeCfg(env)).quota;

  const results: { key: string; rev: number }[] = [];
  const conflicts: { key: string; rev: number; content: unknown }[] = [];
  const now = Date.now();
  let projected = sumRow?.total ?? 0;

  for (const it of items) {
    const key = (it.key || "").trim();
    if (!key) continue;
    const clientRev = Number(it.rev || 0);

    const cur = await env.DB.prepare(
      `SELECT * FROM sync_manifests WHERE user_id = ? AND kind = ? AND key = ?`,
    )
      .bind(ctx.user.id, kind, key)
      .first<SyncManifestRow>();

    if (cur && cur.rev > clientRev) {
      conflicts.push({ key, rev: cur.rev, content: null });
      continue;
    }

    const payload = JSON.stringify(it.content ?? {});
    const bytes = new TextEncoder().encode(payload);
    if (projected + bytes.length > quota) {
      return fail("quota_exceeded", `同步空间已满（上限 ${Math.floor(quota / 1048576)}MB）`, 403);
    }

    const inlineMax = inlineMaxOf(env);
    const isInline = bytes.length <= inlineMax;
    const digest = await sha256Hex(bytes);

    let chunksJson = "[]";
    let inlineJson = "";
    let chunkCount = 0;
    let chunkSize = 0;

    if (isInline) {
      // 小对象：直接存 D1（几百字节到 64KB，不占外部存储）
      inlineJson = payload;
      chunkSize = bytes.length;
    } else {
      let backend;
      try {
        backend = pickBackend(env);
      } catch {
        return fail(
          "quota_exceeded",
          "对象过大且未配置外部存储（Telegram）；请压缩到 64KB 以内或配置 TG_BOT_TOKEN/TG_CHAT_ID",
          503,
        );
      }
      const cs = chunkSizeOf(env);
      const parts = chunkBuffer(bytes, cs);
      const slot = await resolveSlot(env, ctx.user.id);
      const refs: ChunkRef[] = [];
      for (let i = 0; i < parts.length; i++) {
        const stored = await backend.put(
          parts[i],
          `${ctx.user.id}-${kind}-${key}-${now}-${i}.bin`,
          slot.threadId,
        );
        refs.push({ i, file_id: stored.ref, size: parts[i].length, sha256: await sha256Hex(parts[i]) });
      }
      chunksJson = JSON.stringify(refs);
      chunkCount = parts.length;
      chunkSize = cs;
    }

    const newRev = (cur?.rev ?? 0) + 1;
    await env.DB.prepare(
      `INSERT INTO sync_manifests
        (user_id, kind, key, rev, deleted, total_size, chunk_size, chunk_count, sha256, chunks_json, inline_json, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, kind, key) DO UPDATE SET
         rev = excluded.rev, deleted = 0, total_size = excluded.total_size,
         chunk_size = excluded.chunk_size, chunk_count = excluded.chunk_count,
         sha256 = excluded.sha256, chunks_json = excluded.chunks_json,
         inline_json = excluded.inline_json,
         updated_at = excluded.updated_at`,
    )
      .bind(
        ctx.user.id,
        kind,
        key,
        newRev,
        bytes.length,
        chunkSize,
        chunkCount,
        digest,
        chunksJson,
        inlineJson,
        now,
      )
      .run();

    projected += bytes.length;
    results.push({ key, rev: newRev });
  }

  if (conflicts.length) {
    return signedJson(
      env,
      {
        conflicts,
        conflict_count: conflicts.length,
        conflicts_truncated: false,
        applied: results,
      },
      409,
    );
  }
  return signedJson(env, { results, server_time: new Date().toISOString() });
}

/**
 * 大对象分片上传（正文外置）。
 * POST /api/kai/sync/blob {kind,key,rev,chunk_size,total_size,sha256,data_b64}
 * 简化版：单次提交全部分片（客户端已分片，这里逐片落 Telegram）。
 */
export async function handleBlob(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  const denied = await requireSyncPlan(env, ctx);
  if (denied) return denied;

  const body = await readJson<{
    kind?: string;
    key?: string;
    rev?: number;
    total_size?: number;
    sha256?: string;
    data_b64?: string;
  }>(req);
  if (!body?.kind || !body?.key || !body?.data_b64) {
    return fail("validation_values_mismatch", "缺少 kind/key/data_b64", 400);
  }

  const bin = Uint8Array.from(atob(body.data_b64), (c) => c.charCodeAt(0));
  if (body.total_size && bin.length !== body.total_size) {
    return fail("validation_values_mismatch", "size 不匹配", 400);
  }

  const quota = quotaOf(env);
  const sumRow = await env.DB.prepare(
    `SELECT COALESCE(SUM(total_size),0) AS total FROM sync_manifests WHERE user_id = ? AND deleted = 0`,
  )
    .bind(ctx.user.id)
    .first<{ total: number }>();
  if ((sumRow?.total ?? 0) + bin.length > quota) {
    return fail("quota_exceeded", "同步空间已满", 403);
  }

  const backend = pickBackend(env);
  const cs = chunkSizeOf(env);
  const parts = chunkBuffer(bin, cs);
  const slot = await resolveSlot(env, ctx.user.id);
  const refs: ChunkRef[] = [];
  for (let i = 0; i < parts.length; i++) {
    const stored = await backend.put(
      parts[i],
      `${ctx.user.id}-${body.kind}-${body.key}-${i}.bin`,
      slot.threadId,
    );
    refs.push({ i, file_id: stored.ref, size: parts[i].length, sha256: await sha256Hex(parts[i]) });
  }

  const digest = await sha256Hex(bin);
  if (body.sha256 && body.sha256 !== digest) {
    return fail("validation_values_mismatch", "sha256 不匹配", 400);
  }

  const now = Date.now();
  const cur = await env.DB.prepare(
    `SELECT rev FROM sync_manifests WHERE user_id = ? AND kind = ? AND key = ?`,
  )
    .bind(ctx.user.id, body.kind, body.key)
    .first<{ rev: number }>();
  const newRev = (cur?.rev ?? 0) + 1;

  await env.DB.prepare(
    `INSERT INTO sync_manifests
      (user_id, kind, key, rev, deleted, total_size, chunk_size, chunk_count, sha256, chunks_json, inline_json, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, '', ?)
     ON CONFLICT(user_id, kind, key) DO UPDATE SET
       rev = excluded.rev, deleted = 0, total_size = excluded.total_size,
       chunk_size = excluded.chunk_size, chunk_count = excluded.chunk_count,
       sha256 = excluded.sha256, chunks_json = excluded.chunks_json,
       inline_json = '', updated_at = excluded.updated_at`,
  )
    .bind(
      ctx.user.id,
      body.kind,
      body.key,
      newRev,
      bin.length,
      cs,
      parts.length,
      digest,
      JSON.stringify(refs),
      now,
    )
    .run();

  return signedJson(env, { ok: true, rev: newRev, chunks: parts.length, sha256: digest });
}

/** 软删（墓碑）。 */
export async function handleDelete(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  const denied = await requireSyncPlan(env, ctx);
  if (denied) return denied;

  const body = await readJson<{ kind?: string; keys?: string[] }>(req);
  const kind = body?.kind || "default";
  const keys = body?.keys || [];
  const now = Date.now();

  for (const key of keys) {
    const cur = await env.DB.prepare(
      `SELECT rev FROM sync_manifests WHERE user_id = ? AND kind = ? AND key = ?`,
    )
      .bind(ctx.user.id, kind, key)
      .first<{ rev: number }>();

    await env.DB.prepare(
      `INSERT INTO sync_manifests (user_id, kind, key, rev, deleted, updated_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(user_id, kind, key) DO UPDATE SET
         rev = excluded.rev, deleted = 1, updated_at = excluded.updated_at`,
    )
      .bind(ctx.user.id, kind, key, (cur?.rev ?? 0) + 1, now)
      .run();
  }

  return signedJson(env, { ok: true });
}

/** 会话级同步（客户端预留接口）。 */
export async function handleConversations(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  const denied = await requireSyncPlan(env, ctx);
  if (denied) return denied;
  return signedJson(env, { ok: true, items: [] });
}

/** 分块拉取（客户端预留接口）。 */
export async function handleBlocks(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAuth(env, req);
  if (isResponse(ctx)) return ctx;
  const denied = await requireSyncPlan(env, ctx);
  if (denied) return denied;
  return signedJson(env, { ok: true, blocks: [] });
}
