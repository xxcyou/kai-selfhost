/**
 * 管理后台 · 用户管理（列表 / 详情 / 会员 / 封禁 / 同步数据 / 备注 / 强制下线）。
 */

import type { Env } from "../types";
import { fail, json, readJson } from "../http";
import { audit, many, one, pageParams, requireAdmin, requireWriter, setSetting } from "./core";

/** GET /api/admin/users?page=&size=&q=&filter=all|pro|free|banned */
export async function handleUsers(env: Env, req: Request): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const { page, size, offset } = pageParams(req);
  const q = (u.searchParams.get("q") || "").trim();
  const filter = (u.searchParams.get("filter") || "all").toLowerCase();
  const now = Date.now();

  const conds: string[] = [];
  const binds: any[] = [];
  if (q) {
    conds.push(`u.email LIKE ?`);
    binds.push(`%${q}%`);
  }
  if (filter === "banned") conds.push(`u.banned=1`);
  if (filter === "pro")
    conds.push(`(m.plan='pro' AND (m.expires_at=0 OR m.expires_at>${now}))`);
  if (filter === "free")
    conds.push(`(m.plan IS NULL OR m.plan!='pro' OR (m.expires_at>0 AND m.expires_at<=${now}))`);
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

  const total = await one(
    env,
    `SELECT COUNT(*) AS n FROM users u LEFT JOIN memberships m ON m.user_id=u.id ${where}`,
    ...binds,
  );

  const rows = await many(
    env,
    `SELECT u.id, u.email, u.created_at, u.banned, u.agreement_version,
            COALESCE(m.plan,'free') AS plan, COALESCE(m.expires_at,0) AS expires_at,
            (SELECT COUNT(*) FROM sync_manifests s WHERE s.user_id=u.id AND s.deleted=0) AS sync_items,
            (SELECT COALESCE(SUM(total_size),0) FROM sync_manifests s WHERE s.user_id=u.id AND s.deleted=0) AS sync_bytes,
            (SELECT COUNT(*) FROM sessions se WHERE se.user_id=u.id AND se.revoked=0) AS sessions,
            (SELECT MAX(last_seen_at) FROM sessions se WHERE se.user_id=u.id) AS last_seen,
            (SELECT thread_id FROM user_storage us WHERE us.user_id=u.id) AS thread_id,
            (SELECT note FROM user_notes un WHERE un.user_id=u.id) AS note
     FROM users u LEFT JOIN memberships m ON m.user_id=u.id
     ${where}
     ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
    ...binds,
    size,
    offset,
  );

  const users = rows.map((r) => ({
    ...r,
    is_pro: r.plan === "pro" && (r.expires_at === 0 || r.expires_at > now),
  }));

  return json({ total: Number(total.n ?? 0), page, size, users });
}

/** GET /api/admin/users/:id */
export async function handleUserDetail(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const now = Date.now();
  const u = await one(
    env,
    `SELECT u.*, COALESCE(m.plan,'free') AS plan, COALESCE(m.expires_at,0) AS expires_at
     FROM users u LEFT JOIN memberships m ON m.user_id=u.id WHERE u.id=?`,
    id,
  );
  if (!u.id) return fail("not_found", "用户不存在", 404);

  const [syncStats, kinds, sessions, logins, storage, note, usage] = await Promise.all([
    one(
      env,
      `SELECT COUNT(*) AS n, COALESCE(SUM(total_size),0) AS bytes
       FROM sync_manifests WHERE user_id=? AND deleted=0`,
      id,
    ),
    many(
      env,
      `SELECT kind, COUNT(*) AS n, COALESCE(SUM(total_size),0) AS bytes
       FROM sync_manifests WHERE user_id=? AND deleted=0 GROUP BY kind ORDER BY bytes DESC`,
      id,
    ),
    many(env, `SELECT token, created_at, last_seen_at, revoked FROM sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 20`, id),
    many(env, `SELECT * FROM login_history WHERE user_id=? ORDER BY ts DESC LIMIT 20`, id).catch(() => []),
    one(env, `SELECT * FROM user_storage WHERE user_id=?`, id),
    one(env, `SELECT * FROM user_notes WHERE user_id=?`, id),
    one(env, `SELECT * FROM usage_reports WHERE user_id=? ORDER BY month DESC LIMIT 1`, id).catch(() => ({})),
  ]);

  return json({
    user: {
      id: u.id,
      email: u.email,
      created_at: u.created_at,
      banned: !!u.banned,
      agreement_version: u.agreement_version,
      plan: u.plan,
      expires_at: u.expires_at,
      is_pro: u.plan === "pro" && (u.expires_at === 0 || u.expires_at > now),
    },
    sync: {
      items: Number(syncStats.n ?? 0),
      bytes: Number(syncStats.bytes ?? 0),
      by_kind: kinds,
    },
    sessions: sessions.map((s) => ({
      // 只暴露前后各 6 位，避免 token 泄露
      token_masked: s.token ? `${s.token.slice(0, 6)}…${s.token.slice(-6)}` : "",
      created_at: s.created_at,
      last_seen_at: s.last_seen_at,
      revoked: !!s.revoked,
    })),
    login_history: logins,
    storage: storage.user_id ? storage : null,
    note: note.user_id ? { note: note.note, tags: note.tags, updated_at: note.updated_at } : null,
    usage: usage.month ? usage : null,
  });
}

/** GET /api/admin/users/:id/sync?kind=&page= */
export async function handleUserSync(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const { page, size, offset } = pageParams(req, 50);
  const kind = (u.searchParams.get("kind") || "").trim();

  const conds = [`user_id=?`];
  const binds: any[] = [id];
  if (kind) {
    conds.push(`kind=?`);
    binds.push(kind);
  }
  const where = conds.join(" AND ");

  const total = await one(env, `SELECT COUNT(*) AS n FROM sync_manifests WHERE ${where}`, ...binds);
  const rows = await many(
    env,
    `SELECT kind, key, rev, deleted, total_size, chunk_count, sha256, updated_at, inline_json, chunks_json
     FROM sync_manifests WHERE ${where}
     ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    ...binds,
    size,
    offset,
  );

  return json({
    total: Number(total.n ?? 0),
    page,
    size,
    items: rows.map((r) => ({
      ...r,
      inline: !!r.inline_json,
      inline_json: undefined,
      chunks: (() => {
        try {
          return JSON.parse(r.chunks_json || "[]").length;
        } catch {
          return 0;
        }
      })(),
      chunks_json: undefined,
    })),
  });
}

/** DELETE /api/admin/users/:id/sync?kind=&key=  删除单条或全部 */
export async function handleUserSyncDelete(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const u = new URL(req.url);
  const kind = u.searchParams.get("kind") || "";
  const key = u.searchParams.get("key") || "";

  let sql = `DELETE FROM sync_manifests WHERE user_id=?`;
  const binds: any[] = [id];
  if (kind) {
    sql += ` AND kind=?`;
    binds.push(kind);
  }
  if (key) {
    sql += ` AND key=?`;
    binds.push(key);
  }
  const r = await env.DB.prepare(sql).bind(...binds).run();
  const removed = (r.meta as any)?.changes ?? null;

  await audit(env, ctx, "user.sync.delete", "user", id, `kind=${kind || "*"} key=${key || "*"} removed=${removed}`);
  return json({ ok: true, removed });
}

/** POST /api/admin/users/:id/membership  {days} | {plan:'free'} | {expires_at} */
export async function handleUserMembership(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const b = await readJson<{ days?: number; plan?: string; expires_at?: number }>(req);
  if (!b) return fail("validation_values_mismatch", "请求格式异常", 400);

  const exists = await one(env, `SELECT id FROM users WHERE id=?`, id);
  if (!exists.id) return fail("not_found", "用户不存在", 404);

  const now = Date.now();

  if (b.plan === "free") {
    await env.DB.prepare(
      `INSERT INTO memberships (user_id, plan, expires_at, updated_at) VALUES (?, 'free', 0, ?)
       ON CONFLICT(user_id) DO UPDATE SET plan='free', expires_at=0, updated_at=excluded.updated_at`,
    )
      .bind(id, now)
      .run();
    await audit(env, ctx, "user.membership.free", "user", id);
    return json({ ok: true, plan: "free" });
  }

  let expires: number;
  if (typeof b.expires_at === "number" && b.expires_at > 0) {
    expires = b.expires_at;
  } else {
    const days = Math.min(3650, Math.max(1, Number(b.days ?? 365)));
    const cur = await one(env, `SELECT expires_at FROM memberships WHERE user_id=?`, id);
    const base = cur.expires_at && cur.expires_at > now ? cur.expires_at : now;
    expires = base + days * 86400_000;
  }

  await env.DB.prepare(
    `INSERT INTO memberships (user_id, plan, expires_at, updated_at) VALUES (?, 'pro', ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET plan='pro', expires_at=excluded.expires_at, updated_at=excluded.updated_at`,
  )
    .bind(id, expires, now)
    .run();

  await audit(env, ctx, "user.membership.pro", "user", id, `expires=${new Date(expires).toISOString()}`);
  return json({ ok: true, plan: "pro", expires_at: expires });
}

/** POST /api/admin/users/:id/ban  {banned} */
export async function handleUserBan(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const b = await readJson<{ banned?: boolean }>(req);
  const banned = b?.banned === true;

  await env.DB.prepare(`UPDATE users SET banned=? WHERE id=?`).bind(banned ? 1 : 0, id).run();
  if (banned) {
    await env.DB.prepare(`UPDATE sessions SET revoked=1 WHERE user_id=?`).bind(id).run();
  }
  await audit(env, ctx, banned ? "user.ban" : "user.unban", "user", id);
  return json({ ok: true, banned });
}

/** POST /api/admin/users/:id/kick  强制下线（保留账号） */
export async function handleUserKick(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const r = await env.DB.prepare(`UPDATE sessions SET revoked=1 WHERE user_id=? AND revoked=0`)
    .bind(id)
    .run();
  await audit(env, ctx, "user.kick", "user", id, `revoked=${(r.meta as any)?.changes ?? 0}`);
  return json({ ok: true, revoked: (r.meta as any)?.changes ?? 0 });
}

/** POST /api/admin/users/:id/note  {note, tags} */
export async function handleUserNote(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  const b = await readJson<{ note?: string; tags?: string }>(req);
  if (!b) return fail("validation_values_mismatch", "请求格式异常", 400);

  await env.DB.prepare(
    `INSERT INTO user_notes (user_id, note, tags, updated_at) VALUES (?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET note=excluded.note, tags=excluded.tags, updated_at=excluded.updated_at`,
  )
    .bind(id, b.note ?? "", b.tags ?? "", Date.now())
    .run();

  await audit(env, ctx, "user.note", "user", id);
  return json({ ok: true });
}

/** POST /api/admin/users/:id/reset-topic  重置话题（下次同步重建） */
export async function handleUserResetTopic(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (ctx instanceof Response) return ctx;

  await env.DB.prepare(`DELETE FROM user_storage WHERE user_id=?`).bind(id).run();
  await audit(env, ctx, "user.topic.reset", "user", id);
  return json({ ok: true });
}

/** GET /api/admin/users/:id/export  导出该用户全部同步数据（JSON） */
export async function handleUserExport(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const user = await one(env, `SELECT id, email, created_at FROM users WHERE id=?`, id);
  if (!user.id) return fail("not_found", "用户不存在", 404);

  const rows = await many(
    env,
    `SELECT kind, key, rev, deleted, total_size, sha256, inline_json, chunks_json, updated_at
     FROM sync_manifests WHERE user_id=?`,
    id,
  );

  await audit(env, ctx, "user.export", "user", id, `items=${rows.length}`);

  const payload = {
    exported_at: new Date().toISOString(),
    user,
    items: rows.map((r) => ({
      kind: r.kind,
      key: r.key,
      rev: r.rev,
      deleted: !!r.deleted,
      size: r.total_size,
      sha256: r.sha256,
      updated_at: r.updated_at,
      // 内联内容直接带；外置只给分片清单（正文在 Telegram）
      content: r.inline_json ? safeParse(r.inline_json) : null,
      chunks: r.chunks_json ? safeParse(r.chunks_json) : [],
    })),
  };

  return new Response(JSON.stringify(payload, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="kai-user-${id}.json"`,
    },
  });
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** GET /api/admin/users/:id/sessions */
export async function handleUserSessions(env: Env, req: Request, id: string): Promise<Response> {
  const ctx = await requireAdmin(env, req);
  if (ctx instanceof Response) return ctx;

  const rows = await many(
    env,
    `SELECT token, created_at, last_seen_at, revoked FROM sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 50`,
    id,
  );
  return json({
    items: rows.map((s) => ({
      token_masked: s.token ? `${s.token.slice(0, 6)}…${s.token.slice(-6)}` : "",
      created_at: s.created_at,
      last_seen_at: s.last_seen_at,
      revoked: !!s.revoked,
    })),
  });
}
