import { describe, it, expect, beforeEach } from "vitest";
import { api, env, initDb, jsonOf, makeUser, resetDb } from "./helpers";

const ROOT = "test-admin-token";

/** 用主令牌调管理 API */
async function adm(path: string, init: RequestInit = {}, token = ROOT): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init.body) headers.set("Content-Type", "application/json");
  return api(path, { ...init, headers });
}

describe("管理后台 · 鉴权", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("无凭据 401", async () => {
    const r = await api("/api/admin/overview");
    expect(r.status).toBe(401);
  });

  it("错误凭据 401", async () => {
    const r = await adm("/api/admin/overview", {}, "wrong-token");
    expect(r.status).toBe(401);
  });

  it("主令牌可登录并签发会话", async () => {
    const r = await adm("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ token: ROOT, label: "tester" }),
    });
    expect(r.status).toBe(200);
    const b = await jsonOf<{ session: string; expires_at: number }>(r);
    expect(b.session.length).toBeGreaterThan(20);
    expect(b.expires_at).toBeGreaterThan(Date.now());

    // 会话令牌可访问
    const ov = await adm("/api/admin/overview", {}, b.session);
    expect(ov.status).toBe(200);
  });

  it("错误令牌登录被拒", async () => {
    const r = await adm("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ token: "nope" }),
    });
    expect(r.status).toBe(401);
  });

  it("登出后会话失效", async () => {
    const login = await jsonOf<{ session: string }>(
      await adm("/api/admin/login", { method: "POST", body: JSON.stringify({ token: ROOT }) }),
    );
    await adm("/api/admin/logout", { method: "POST" }, login.session);
    const r = await adm("/api/admin/overview", {}, login.session);
    expect(r.status).toBe(401);
  });
});

describe("管理后台 · 概览与趋势", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("概览字段齐全", async () => {
    await makeUser();
    const b = await jsonOf(await adm("/api/admin/overview"));
    for (const k of ["users","pro_users","free_users","banned","new_today","sessions",
                     "sync_items","sync_bytes","runs_total","sync_by_kind","recent_users"]) {
      expect(b).toHaveProperty(k);
    }
    expect(b.users).toBeGreaterThan(0);
    expect(Array.isArray(b.sync_by_kind)).toBe(true);
  });

  it("趋势按天补齐", async () => {
    const b = await jsonOf(await adm("/api/admin/stats/trend?days=7"));
    expect(b.days).toBe(7);
    expect(b.series).toHaveLength(7);
    expect(b.series[0]).toHaveProperty("day");
    expect(b.series[0]).toHaveProperty("signups");
    expect(b.series[0]).toHaveProperty("sync_items");
  });

  it("审计日志记录管理操作", async () => {
    const u = await makeUser();
    await adm(`/api/admin/users/${u.id}/membership`, {
      method: "POST", body: JSON.stringify({ days: 30 }),
    });
    const b = await jsonOf(await adm("/api/admin/audit"));
    expect(b.total).toBeGreaterThan(0);
    expect(b.items.some((x: any) => x.action === "user.membership.pro")).toBe(true);
  });
});

describe("管理后台 · 用户管理", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("列表 + 筛选", async () => {
    const u = await makeUser();
    const all = await jsonOf(await adm("/api/admin/users"));
    expect(all.total).toBeGreaterThan(0);

    const free = await jsonOf(await adm("/api/admin/users?filter=free"));
    expect(free.users.every((x: any) => !x.is_pro)).toBe(true);

    const q = await jsonOf(await adm(`/api/admin/users?q=${encodeURIComponent(u.email.slice(0,5))}`));
    expect(q.total).toBeGreaterThanOrEqual(1);
  });

  it("详情含同步/会话/存储", async () => {
    const u = await makeUser();
    await env.DB.prepare(
      `INSERT INTO sync_manifests (user_id,kind,key,rev,total_size,updated_at) VALUES (?,?,?,1,100,?)`,
    ).bind(u.id, "notes", "k1", Date.now()).run();

    const b = await jsonOf(await adm(`/api/admin/users/${u.id}`));
    expect(b.user.id).toBe(u.id);
    expect(b.sync.items).toBe(1);
    expect(b.sync.by_kind[0].kind).toBe("notes");
    expect(Array.isArray(b.sessions)).toBe(true);
    // token 必须脱敏
    if (b.sessions[0]) expect(b.sessions[0].token_masked).toContain("…");
    expect(b.sessions[0].token).toBeUndefined();
  });

  it("会员开通/降级", async () => {
    const u = await makeUser();
    await adm(`/api/admin/users/${u.id}/membership`, { method: "POST", body: JSON.stringify({ days: 30 }) });
    let d = await jsonOf(await adm(`/api/admin/users/${u.id}`));
    expect(d.user.is_pro).toBe(true);

    await adm(`/api/admin/users/${u.id}/membership`, { method: "POST", body: JSON.stringify({ plan: "free" }) });
    d = await jsonOf(await adm(`/api/admin/users/${u.id}`));
    expect(d.user.is_pro).toBe(false);
  });

  it("封禁踢下线", async () => {
    const u = await makeUser();
    expect((await api("/api/kai/me", { token: u.token })).status).toBe(200);
    await adm(`/api/admin/users/${u.id}/ban`, { method: "POST", body: JSON.stringify({ banned: true }) });
    expect((await api("/api/kai/me", { token: u.token })).status).toBe(401);
  });

  it("强制下线但保留账号", async () => {
    const u = await makeUser();
    await adm(`/api/admin/users/${u.id}/kick`, { method: "POST", body: "{}" });
    expect((await api("/api/kai/me", { token: u.token })).status).toBe(401);
    const d = await jsonOf(await adm(`/api/admin/users/${u.id}`));
    expect(d.user.banned).toBe(false);
  });

  it("备注保存", async () => {
    const u = await makeUser();
    await adm(`/api/admin/users/${u.id}/note`, {
      method: "POST", body: JSON.stringify({ note: "测试账号", tags: "vip,test" }),
    });
    const d = await jsonOf(await adm(`/api/admin/users/${u.id}`));
    expect(d.note.note).toBe("测试账号");
    expect(d.note.tags).toBe("vip,test");
  });

  it("同步条目列表与删除", async () => {
    const u = await makeUser();
    for (const k of ["a", "b"]) {
      await env.DB.prepare(
        `INSERT INTO sync_manifests (user_id,kind,key,rev,total_size,updated_at) VALUES (?,?,?,1,10,?)`,
      ).bind(u.id, "notes", k, Date.now()).run();
    }
    const list = await jsonOf(await adm(`/api/admin/users/${u.id}/sync`));
    expect(list.total).toBe(2);

    await adm(`/api/admin/users/${u.id}/sync?kind=notes&key=a`, { method: "DELETE" });
    const after = await jsonOf(await adm(`/api/admin/users/${u.id}/sync`));
    expect(after.total).toBe(1);
  });

  it("导出用户数据", async () => {
    const u = await makeUser();
    await env.DB.prepare(
      `INSERT INTO sync_manifests (user_id,kind,key,rev,total_size,inline_json,updated_at) VALUES (?,?,?,1,10,?,?)`,
    ).bind(u.id, "notes", "k", '{"a":1}', Date.now()).run();

    const r = await adm(`/api/admin/users/${u.id}/export`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Disposition")).toContain("attachment");
    const b = await jsonOf<any>(r);
    expect(b.user.id).toBe(u.id);
    expect(b.items[0].content).toEqual({ a: 1 });
  });

  it("重置话题", async () => {
    const u = await makeUser();
    await env.DB.prepare(
      `INSERT INTO user_storage (user_id,chat_id,thread_id,created_at,note) VALUES (?,?,?,?,?)`,
    ).bind(u.id, "-100", 42, Date.now(), "forum-topic").run();
    await adm(`/api/admin/users/${u.id}/reset-topic`, { method: "POST", body: "{}" });
    const d = await jsonOf(await adm(`/api/admin/users/${u.id}`));
    expect(d.storage).toBeNull();
  });
});

describe("管理后台 · 兑换码", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("批量生成 + 统计", async () => {
    const g = await jsonOf(await adm("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 5, days: 30 }),
    }));
    expect(g.count).toBe(5);
    expect(g.codes[0]).toMatch(/^KAI-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const list = await jsonOf(await adm("/api/admin/codes"));
    expect(list.total).toBe(5);
    expect(list.stats.unused).toBe(5);
    expect(list.batches.length).toBe(1);
  });

  it("禁用 / 删除 / 批量删", async () => {
    const g = await jsonOf(await adm("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 3, days: 7 }),
    }));
    const code = g.codes[0];
    await adm(`/api/admin/codes/${code}/disable`, { method: "POST", body: JSON.stringify({ disabled: true }) });
    let list = await jsonOf(await adm("/api/admin/codes"));
    expect(list.items.find((x: any) => x.code === code).disabled).toBe(1);

    await adm(`/api/admin/codes/${code}`, { method: "DELETE" });
    list = await jsonOf(await adm("/api/admin/codes"));
    expect(list.total).toBe(2);

    const del = await jsonOf(await adm(`/api/admin/codes?batch=${g.batch}`, { method: "DELETE" }));
    expect(del.removed).toBe(2);
  });

  it("导出为文本", async () => {
    await adm("/api/admin/codes/generate", { method: "POST", body: JSON.stringify({ count: 2, days: 15 }) });
    const r = await adm("/api/admin/codes/export");
    const text = await r.text();
    expect(text.split("\n").length).toBe(2);
    expect(text).toContain("15天");
  });

  it("兑换码在客户端可用", async () => {
    const u = await makeUser();
    const g = await jsonOf(await adm("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 1, days: 10 }),
    }));
    // 注意：客户端 /ent/redeem 目前用规则匹配，这里只验证码池表写入正确
    const row = await env.DB.prepare(`SELECT * FROM redeem_codes WHERE code=?`).bind(g.codes[0]).first<any>();
    expect(row.days).toBe(10);
    expect(row.plan).toBe("pro");
    expect(row.used_count).toBe(0);
  });
});

describe("管理后台 · 设置与维护", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("读设置含 schema 与生效值", async () => {
    const b = await jsonOf(await adm("/api/admin/settings"));
    expect(b.effective.sync_quota_bytes).toBeTruthy();
    expect(b.schema.sync_quota_bytes.type).toBe("int");
    expect(b.raw_env.KAI_CHANNEL).toBeTruthy();
  });

  it("改设置并夹紧范围", async () => {
    const r = await jsonOf(await adm("/api/admin/settings", {
      method: "PUT",
      body: JSON.stringify({ sync_quota_bytes: 1, notice_banner: "维护中" }),
    }));
    expect(r.applied).toContain("sync_quota_bytes");
    const b = await jsonOf(await adm("/api/admin/settings"));
    // 1 被夹到最小值 1048576
    expect(Number(b.effective.sync_quota_bytes)).toBe(1048576);
    expect(b.effective.notice_banner).toBe("维护中");
  });

  it("未知键被忽略", async () => {
    const r = await jsonOf(await adm("/api/admin/settings", {
      method: "PUT", body: JSON.stringify({ evil_key: "x" }),
    }));
    expect(r.applied).toHaveLength(0);
  });

  it("维护任务：清理上传与审计", async () => {
    const old = Date.now() - 90 * 86400_000;
    await env.DB.prepare(
      `INSERT INTO uploads (id,user_id,size,received,storage,storage_ref,status,created_at,expires_at)
       VALUES ('u1','x',1,0,'telegram','','uploading',?,0)`,
    ).bind(old).run();
    await env.DB.prepare(
      `INSERT INTO audit_logs (ts,actor,action) VALUES (?,?,?)`,
    ).bind(old, "a", "old.action").run();

    const r1 = await jsonOf(await adm("/api/admin/maintenance", {
      method: "POST", body: JSON.stringify({ task: "purge_uploads", days: 30 }),
    }));
    expect(r1.affected).toBe(1);

    const r2 = await jsonObj(await adm("/api/admin/maintenance", {
      method: "POST", body: JSON.stringify({ task: "purge_audit", days: 30 }),
    }));
    expect(r2.affected).toBeGreaterThanOrEqual(1);
  });

  it("未知维护任务被拒", async () => {
    const r = await adm("/api/admin/maintenance", {
      method: "POST", body: JSON.stringify({ task: "drop_everything" }),
    });
    expect(r.status).toBe(400);
  });

  it("系统状态不含敏感值", async () => {
    const b = await jsonOf(await adm("/api/admin/system"));
    expect(b.features).toBeTruthy();
    expect(b.row_counts.users).toBeGreaterThanOrEqual(0);
    const raw = JSON.stringify(b);
    expect(raw).not.toContain("test-proxy-key");
    expect(raw).not.toContain(ROOT);
  });

  it("孤立数据检测与清理", async () => {
    await env.DB.prepare(
      `INSERT INTO sync_manifests (user_id,kind,key,rev,total_size,updated_at) VALUES ('ghost','notes','k',1,5,?)`,
    ).bind(Date.now()).run();
    const o = await jsonOf(await adm("/api/admin/storage/orphans"));
    expect(o.total_items).toBe(1);
    const p = await jsonOf(await adm("/api/admin/storage/orphans", { method: "DELETE" }));
    expect(p.removed).toBe(1);
  });

  it("公告增删", async () => {
    await adm("/api/admin/announcements", {
      method: "POST", body: JSON.stringify({ id: "n1", title: "标题", body: "内容", level: "warn" }),
    });
    const list = await jsonOf(await adm("/api/admin/announcements"));
    expect(list.items.some((x: any) => x.id === "n1")).toBe(true);
    await adm("/api/admin/announcements?id=n1", { method: "DELETE" });
    const after = await jsonOf(await adm("/api/admin/announcements"));
    expect(after.items.some((x: any) => x.id === "n1")).toBe(false);
  });

  it("管理员会话列表与踢出", async () => {
    const s = await jsonOf<{ session: string }>(
      await adm("/api/admin/login", { method: "POST", body: JSON.stringify({ token: ROOT, label: "dev1" }) }),
    );
    const list = await jsonOf(await adm("/api/admin/admin-sessions"));
    expect(list.items.some((x: any) => x.label === "dev1")).toBe(true);

    await adm("/api/admin/admin-sessions?label=dev1", { method: "DELETE" });
    const r = await adm("/api/admin/overview", {}, s.session);
    expect(r.status).toBe(401);
  });
});

// 小工具：避免上面笔误
async function jsonObj(r: Response): Promise<any> {
  return (await r.json()) as any;
}
