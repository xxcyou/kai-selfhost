import { describe, it, expect, beforeEach } from "vitest";
import { api, env, initDb, jsonOf, makeUser, resetDb } from "./helpers";

const ROOT = "test-admin-token";
const adm = (p: string, i: RequestInit = {}) =>
  api(p, { ...i, headers: { Authorization: `Bearer ${ROOT}`, "Content-Type": "application/json", ...(i.headers as any) } });

describe("错误上报", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("客户端上报 → 后台可见", async () => {
    const u = await makeUser();
    const r = await api("/api/kai/errors", {
      method: "POST", token: u.token,
      body: JSON.stringify({ code: "sync_fail", message: "同步失败", detail: "stack..." }),
    });
    expect(r.status).toBe(200);

    const b = await jsonOf<any>(await adm("/api/admin/errors"));
    expect(b.total).toBe(1);
    expect(b.items[0].code).toBe("sync_fail");
    expect(b.items[0].user_id).toBe(u.id);
    expect(b.top[0].message).toBe("同步失败");
  });

  it("未登录不能上报", async () => {
    const r = await api("/api/kai/errors", { method: "POST", body: JSON.stringify({ message: "x" }) });
    expect(r.status).toBe(401);
  });

  it("缺 message 被拒", async () => {
    const u = await makeUser();
    const r = await api("/api/kai/errors", { method: "POST", token: u.token, body: "{}" });
    expect(r.status).toBe(400);
  });

  it("删除单条与全清", async () => {
    const u = await makeUser();
    for (let i = 0; i < 3; i++) {
      await api("/api/kai/errors", { method: "POST", token: u.token, body: JSON.stringify({ message: `e${i}` }) });
    }
    let b = await jsonOf<any>(await adm("/api/admin/errors"));
    expect(b.total).toBe(3);

    await adm(`/api/admin/errors?id=${b.items[0].id}`, { method: "DELETE" });
    b = await jsonOf<any>(await adm("/api/admin/errors"));
    expect(b.total).toBe(2);

    const all = await jsonOf<any>(await adm("/api/admin/errors?all=1", { method: "DELETE" }));
    expect(all.removed).toBe(2);
  });
});

describe("多管理员", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("root 创建管理员并可登录", async () => {
    const c = await jsonOf<any>(await adm("/api/admin/admins", {
      method: "POST", body: JSON.stringify({ username: "alice", password: "alicepass1", role: "admin" }),
    }));
    expect(c.ok).toBe(true);

    const login = await api("/api/admin/admins/login", {
      method: "POST", body: JSON.stringify({ username: "alice", password: "alicepass1" }),
    });
    expect(login.status).toBe(200);
    const s = await jsonOf<any>(login);
    expect(s.role).toBe("admin");

    // 会话可访问
    const ov = await api("/api/admin/overview", { headers: { Authorization: `Bearer ${s.session}` } });
    expect(ov.status).toBe(200);
  });

  it("错误密码被拒", async () => {
    await adm("/api/admin/admins", { method: "POST", body: JSON.stringify({ username: "bob", password: "bobpass12" }) });
    const r = await api("/api/admin/admins/login", {
      method: "POST", body: JSON.stringify({ username: "bob", password: "wrong" }),
    });
    expect(r.status).toBe(401);
  });

  it("停用后不能登录", async () => {
    const c = await jsonOf<any>(await adm("/api/admin/admins", {
      method: "POST", body: JSON.stringify({ username: "carol", password: "carolpass1" }),
    }));
    await adm(`/api/admin/admins/${c.id}/disable`, { method: "POST", body: JSON.stringify({ disabled: true }) });
    const r = await api("/api/admin/admins/login", {
      method: "POST", body: JSON.stringify({ username: "carol", password: "carolpass1" }),
    });
    expect(r.status).toBe(401);
  });

  it("改密码生效", async () => {
    const c = await jsonOf<any>(await adm("/api/admin/admins", {
      method: "POST", body: JSON.stringify({ username: "dave", password: "oldpass12" }),
    }));
    await adm(`/api/admin/admins/${c.id}/password`, { method: "POST", body: JSON.stringify({ password: "newpass12" }) });
    const bad = await api("/api/admin/admins/login", { method: "POST", body: JSON.stringify({ username: "dave", password: "oldpass12" }) });
    expect(bad.status).toBe(401);
    const ok = await api("/api/admin/admins/login", { method: "POST", body: JSON.stringify({ username: "dave", password: "newpass12" }) });
    expect(ok.status).toBe(200);
  });

  it("非 root 不能创建管理员", async () => {
    await adm("/api/admin/admins", { method: "POST", body: JSON.stringify({ username: "eve", password: "evepass12" }) });
    const s = await jsonOf<any>(await api("/api/admin/admins/login", {
      method: "POST", body: JSON.stringify({ username: "eve", password: "evepass12" }),
    }));
    const r = await api("/api/admin/admins", {
      method: "POST",
      headers: { Authorization: `Bearer ${s.session}`, "Content-Type": "application/json" },
      body: JSON.stringify({ username: "frank", password: "frankpass1" }),
    });
    expect(r.status).toBe(403);
  });

  it("删除管理员", async () => {
    const c = await jsonOf<any>(await adm("/api/admin/admins", {
      method: "POST", body: JSON.stringify({ username: "temp", password: "temppass1" }),
    }));
    await adm(`/api/admin/admins/${c.id}`, { method: "DELETE" });
    const r = await api("/api/admin/admins/login", { method: "POST", body: JSON.stringify({ username: "temp", password: "temppass1" }) });
    expect(r.status).toBe(401);
  });
});

describe("定时任务", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("手动触发清理与快照", async () => {
    const old = Date.now() - 200 * 86400_000;
    await env.DB.prepare(
      `INSERT INTO uploads (id,user_id,size,received,storage,storage_ref,status,created_at,expires_at)
       VALUES ('u1','x',1,0,'telegram','','uploading',?,0)`,
    ).bind(old).run();
    await env.DB.prepare(`INSERT INTO audit_logs (ts,actor,action) VALUES (?,?,?)`)
      .bind(old, "a", "old").run();
    await env.DB.prepare(
      `INSERT INTO sync_manifests (user_id,kind,key,rev,total_size,updated_at) VALUES ('ghost','n','k',1,5,?)`,
    ).bind(Date.now()).run();

    const r = await jsonOf<any>(await adm("/api/admin/cron/run", { method: "POST", body: "{}" }));
    expect(r.ok).toBe(true);
    expect(r.tasks.purge_uploads).toBe(1);
    expect(r.tasks.purge_audit).toBeGreaterThanOrEqual(1);
    expect(r.tasks.purge_orphans).toBe(1);
    expect(r.tasks.snapshot).toBe(1);

    // 快照写入
    const day = new Date().toISOString().slice(0, 10);
    const row = await env.DB.prepare(`SELECT * FROM daily_stats WHERE day=?`).bind(day).first<any>();
    expect(row).toBeTruthy();
  });

  it("cron 幂等：连续跑两次不报错", async () => {
    const a = await jsonOf<any>(await adm("/api/admin/cron/run", { method: "POST", body: "{}" }));
    const b = await jsonOf<any>(await adm("/api/admin/cron/run", { method: "POST", body: "{}" }));
    expect(a.ok && b.ok).toBe(true);
  });
});
