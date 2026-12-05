import { describe, it, expect, beforeEach } from "vitest";
import { api, env, initDb, jsonOf, makeUser, resetDb } from "./helpers";

const ROOT = "test-admin-token";
const adm = (p: string, i: RequestInit = {}) =>
  api(p, { ...i, headers: { Authorization: `Bearer ${ROOT}`, "Content-Type": "application/json", ...(i.headers as any) } });

describe("兑换码池 · 端到端", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("后台生成的码可被客户端兑换", async () => {
    const u = await makeUser();
    const g = await jsonOf<any>(await adm("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 1, days: 30 }),
    }));
    const code = g.codes[0];

    const r = await api("/api/kai/ent/redeem", {
      method: "POST", token: u.token, body: JSON.stringify({ code }),
    });
    expect(r.status).toBe(200);
    const b = await jsonOf<any>(r);
    expect(b.ok).toBe(true);
    expect(b.days).toBe(30);

    // 会员已生效
    const snap = await jsonOf<any>(await api("/api/kai/ent/snapshot", { token: u.token }));
    expect(snap.plan).toBe("pro");

    // 码已被标记使用
    const row = await env.DB.prepare(`SELECT * FROM redeem_codes WHERE code=?`).bind(code).first<any>();
    expect(row.used_count).toBe(1);
    expect(row.used_by).toBe(u.id);
  });

  it("同一个码不能兑换两次", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const g = await jsonOf<any>(await adm("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 1, days: 7 }),
    }));
    const code = g.codes[0];

    expect((await api("/api/kai/ent/redeem", { method: "POST", token: a.token, body: JSON.stringify({ code }) })).status).toBe(200);
    const second = await api("/api/kai/ent/redeem", { method: "POST", token: b.token, body: JSON.stringify({ code }) });
    expect(second.status).toBe(400);
    expect((await jsonOf<any>(second)).code).toBe("invalid_or_used");
  });

  it("禁用码不能兑换", async () => {
    const u = await makeUser();
    const g = await jsonOf<any>(await adm("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 1, days: 7 }),
    }));
    await adm(`/api/admin/codes/${g.codes[0]}/disable`, { method: "POST", body: JSON.stringify({ disabled: true }) });
    const r = await api("/api/kai/ent/redeem", {
      method: "POST", token: u.token, body: JSON.stringify({ code: g.codes[0] }),
    });
    expect(r.status).toBe(400);
  });

  it("多次使用的码可被 N 人兑换", async () => {
    const g = await jsonOf<any>(await adm("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 1, days: 3, max_uses: 2 }),
    }));
    const code = g.codes[0];
    for (let i = 0; i < 2; i++) {
      const u = await makeUser();
      const r = await api("/api/kai/ent/redeem", { method: "POST", token: u.token, body: JSON.stringify({ code }) });
      expect(r.status).toBe(200);
    }
    const u3 = await makeUser();
    const third = await api("/api/kai/ent/redeem", { method: "POST", token: u3.token, body: JSON.stringify({ code }) });
    expect(third.status).toBe(400);
  });

  it("旧规则码仍兼容", async () => {
    const u = await makeUser();
    const r = await api("/api/kai/ent/redeem", {
      method: "POST", token: u.token, body: JSON.stringify({ code: "KAI-30D-TEST" }),
    });
    expect(r.status).toBe(200);
    expect((await jsonOf<any>(r)).days).toBe(30);
  });

  it("过期码被拒", async () => {
    const u = await makeUser();
    const g = await jsonOf<any>(await adm("/api/admin/codes/generate", {
      method: "POST", body: JSON.stringify({ count: 1, days: 7, expires_at: Date.now() - 1000 }),
    }));
    const r = await api("/api/kai/ent/redeem", {
      method: "POST", token: u.token, body: JSON.stringify({ code: g.codes[0] }),
    });
    expect(r.status).toBe(400);
    expect((await jsonOf<any>(r)).code).toBe("invalid_or_used");
  });
});

describe("登录历史", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("成功与失败都记录", async () => {
    const u = await makeUser("TestPass123!");
    await api("/api/collections/users/auth-with-password", {
      method: "POST", body: JSON.stringify({ identity: u.email, password: "TestPass123!" }),
    });
    await api("/api/collections/users/auth-with-password", {
      method: "POST", body: JSON.stringify({ identity: u.email, password: "wrong" }),
    });
    const rows = await env.DB.prepare(`SELECT * FROM login_history ORDER BY id`).all<any>();
    const list = rows.results ?? [];
    expect(list.some((r: any) => r.ok === 1)).toBe(true);
    expect(list.some((r: any) => r.ok === 0 && r.reason === "bad_password")).toBe(true);
  });

  it("后台能看到登录历史", async () => {
    const u = await makeUser("TestPass123!");
    const d = await jsonOf<any>(await adm(`/api/admin/users/${u.id}`));
    expect(d.login_history.length).toBeGreaterThan(0);
  });
});
