import { describe, it, expect, beforeEach } from "vitest";
import { api, env, initDb, jsonOf, makeUser, resetDb } from "./helpers";

const ROOT = "test-admin-token";
const adm = (p: string, i: RequestInit = {}) =>
  api(p, { ...i, headers: { Authorization: `Bearer ${ROOT}`, "Content-Type": "application/json", ...(i.headers as any) } });

/** 建一个指定角色的子管理员并返回其会话 */
async function mkAdmin(username: string, role: "admin" | "viewer"): Promise<string> {
  const pw = "Passw0rd!x";
  await adm("/api/admin/admins", {
    method: "POST", body: JSON.stringify({ username, password: pw, role }),
  });
  const r = await api("/api/admin/admins/login", {
    method: "POST", body: JSON.stringify({ username, password: pw }),
  });
  return (await jsonOf<any>(r)).session;
}

const as = (session: string) => (p: string, i: RequestInit = {}) =>
  api(p, { ...i, headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json", ...(i.headers as any) } });

describe("角色权限（viewer 只读）", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("viewer 可读所有 GET 接口", async () => {
    const v = await mkAdmin("viewer1", "viewer");
    const V = as(v);
    for (const p of [
      "/api/admin/overview", "/api/admin/users", "/api/admin/codes",
      "/api/admin/announcements", "/api/admin/audit", "/api/admin/errors",
      "/api/admin/system", "/api/admin/settings", "/api/admin/admins",
      "/api/admin/stats/trend", "/api/admin/storage/orphans", "/api/admin/admin-sessions",
    ]) {
      const r = await V(p);
      expect(r.status, `GET ${p}`).toBe(200);
    }
  });

  it("viewer 写操作一律 403", async () => {
    const v = await mkAdmin("viewer2", "viewer");
    const V = as(v);
    const u = await makeUser();

    const writes: [string, string, RequestInit][] = [
      ["membership", `/api/admin/users/${u.id}/membership`, { method: "POST", body: JSON.stringify({ days: 30 }) }],
      ["ban", `/api/admin/users/${u.id}/ban`, { method: "POST", body: JSON.stringify({ banned: true }) }],
      ["kick", `/api/admin/users/${u.id}/kick`, { method: "POST", body: "{}" }],
      ["note", `/api/admin/users/${u.id}/note`, { method: "POST", body: JSON.stringify({ note: "x" }) }],
      ["reset-topic", `/api/admin/users/${u.id}/reset-topic`, { method: "POST", body: "{}" }],
      ["sync-delete", `/api/admin/users/${u.id}/sync`, { method: "DELETE" }],
      ["codes-gen", "/api/admin/codes/generate", { method: "POST", body: JSON.stringify({ count: 1 }) }],
      ["codes-batch-del", "/api/admin/codes?batch=x", { method: "DELETE" }],
      ["settings", "/api/admin/settings", { method: "PUT", body: JSON.stringify({ notice_banner: "x" }) }],
      ["maintenance", "/api/admin/maintenance", { method: "POST", body: JSON.stringify({ task: "purge_uploads" }) }],
      ["orphans", "/api/admin/storage/orphans", { method: "DELETE" }],
      ["announce", "/api/admin/announcements", { method: "POST", body: JSON.stringify({ title: "t" }) }],
      ["errors-del", "/api/admin/errors?all=1", { method: "DELETE" }],
      ["cron", "/api/admin/cron/run", { method: "POST", body: "{}" }],
      ["admins-create", "/api/admin/admins", { method: "POST", body: JSON.stringify({ username: "x", password: "12345678" }) }],
      ["admin-session-kill", "/api/admin/admin-sessions?label=x", { method: "DELETE" }],
    ];

    for (const [name, path, init] of writes) {
      const r = await V(path, init);
      expect(r.status, `写操作 ${name} 应被拒`).toBe(403);
      const b = await jsonOf<any>(r);
      // 写守卫返回"只读"；管理员管理类由 isRoot 先拦（"只有 root"）
      expect(b.message).toMatch(/只读|只有 root/);
    }
  });

  it("admin 角色可写", async () => {
    const a = await mkAdmin("admin1", "admin");
    const A = as(a);
    const u = await makeUser();

    expect((await A(`/api/admin/users/${u.id}/membership`, {
      method: "POST", body: JSON.stringify({ days: 30 }),
    })).status).toBe(200);

    expect((await A("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 2 }),
    })).status).toBe(200);

    expect((await A("/api/admin/settings", {
      method: "PUT", body: JSON.stringify({ notice_banner: "维护" }),
    })).status).toBe(200);
  });

  it("admin 角色不能管管理员（需 root）", async () => {
    const a = await mkAdmin("admin2", "admin");
    const A = as(a);
    const r = await A("/api/admin/admins", {
      method: "POST", body: JSON.stringify({ username: "sneaky", password: "12345678" }),
    });
    expect(r.status).toBe(403);
    expect((await jsonOf<any>(r)).message).toContain("root");
  });

  it("viewer 不能通过降级绕过（仍受写守卫）", async () => {
    const v = await mkAdmin("viewer3", "viewer");
    const V = as(v);
    const r = await V("/api/admin/users/xxx/membership", {
      method: "POST", body: JSON.stringify({ plan: "free" }),
    });
    expect(r.status).toBe(403);
  });

  it("root 会话（主令牌派生）可写", async () => {
    const login = await jsonOf<any>(await adm("/api/admin/login", {
      method: "POST", body: JSON.stringify({ token: ROOT, label: "rootcli" }),
    }));
    const R = as(login.session);
    expect((await R("/api/admin/settings", {
      method: "PUT", body: JSON.stringify({ notice_banner: "ok" }),
    })).status).toBe(200);
  });

  it("角色写进会话，列表可查", async () => {
    await mkAdmin("viewer4", "viewer");
    const list = await jsonOf<any>(await adm("/api/admin/admins"));
    expect(list.items.find((x: any) => x.username === "viewer4").role).toBe("viewer");
    expect(list.role).toBe("root");
  });

  it("viewer 删除自己的会话（登出）仍允许", async () => {
    const v = await mkAdmin("viewer5", "viewer");
    const V = as(v);
    const r = await V("/api/admin/logout", { method: "POST", body: "{}" });
    expect(r.status).toBe(200);
    // 登出后失效
    expect((await V("/api/admin/overview")).status).toBe(401);
  });
});
