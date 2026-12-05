import { describe, it, expect, beforeEach } from "vitest";
import { api, initDb, jsonOf, makeUser } from "./helpers";

describe("账号", () => {
  beforeEach(async () => {
    await initDb();
  });

  it("注册 → 登录 → me", async () => {
    const { email, token, id } = await makeUser();
    expect(token).toBeTruthy();

    const me = await api("/api/kai/me", { token });
    expect(me.status).toBe(200);
    const body = await jsonOf(me);
    expect(body.user.email).toBe(email);
    expect(body.user.id).toBe(id);
    // 客户端按字符串 "true" 判定封禁
    expect(body.user.banned).toBe("false");
    expect(Array.isArray(body.announcements)).toBe(true);
    // 自建后端会下发默认提示词包，版本 >= 1（客户端据此拉取）
    expect(body.content.prompt_pack_version).toBeGreaterThanOrEqual(1);
  });

  it("重复邮箱注册失败", async () => {
    const { email } = await makeUser();
    const r = await api("/api/kai/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password: "abcdef", agreement_version: "2026-11-01" }),
    });
    expect(r.status).toBe(400);
    expect((await jsonOf(r)).code).toBe("validation_values_mismatch");
  });

  it("邮箱格式校验", async () => {
    const r = await api("/api/kai/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "bad", password: "abcdef", agreement_version: "v1" }),
    });
    expect(r.status).toBe(400);
  });

  it("缺协议版本被拒", async () => {
    const r = await api("/api/kai/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: `x${Date.now()}@t.local`, password: "abcdef" }),
    });
    expect(r.status).toBe(400);
    expect((await jsonOf(r)).code).toBe("agreement_required");
  });

  it("密码错误", async () => {
    const { email } = await makeUser();
    const r = await api("/api/collections/users/auth-with-password", {
      method: "POST",
      body: JSON.stringify({ identity: email, password: "wrong-password" }),
    });
    expect(r.status).toBe(400);
    expect((await jsonOf(r)).code).toBe("invalid_credentials");
  });

  it("未登录访问 me → 401", async () => {
    const r = await api("/api/kai/me");
    expect(r.status).toBe(401);
    expect((await jsonOf(r)).code).toBe("unauthorized");
  });

  it("refresh 换新 token，旧 token 失效", async () => {
    const { token } = await makeUser();
    const r = await api("/api/collections/users/auth-refresh", { method: "POST", token });
    expect(r.status).toBe(200);
    const fresh = (await jsonOf<{ token: string }>(r)).token;
    expect(fresh).not.toBe(token);

    const old = await api("/api/kai/me", { token });
    expect(old.status).toBe(401);
    const ok = await api("/api/kai/me", { token: fresh });
    expect(ok.status).toBe(200);
  });

  it("改密码后旧密码失效、其他设备下线", async () => {
    const { email, token } = await makeUser("oldpass1");
    // 第二个设备登录
    const second = await api("/api/collections/users/auth-with-password", {
      method: "POST",
      body: JSON.stringify({ identity: email, password: "oldpass1" }),
    });
    const token2 = (await jsonOf<{ token: string }>(second)).token;

    const r = await api("/api/kai/auth/password", {
      method: "POST",
      token,
      body: JSON.stringify({ old_password: "oldpass1", new_password: "newpass2" }),
    });
    expect(r.status).toBe(200);

    // 第二台设备被踢
    expect((await api("/api/kai/me", { token: token2 })).status).toBe(401);

    // 新密码可登录
    const login = await api("/api/collections/users/auth-with-password", {
      method: "POST",
      body: JSON.stringify({ identity: email, password: "newpass2" }),
    });
    expect(login.status).toBe(200);
  });

  it("logout-all 清空所有会话", async () => {
    const { token } = await makeUser();
    const r = await api("/api/kai/auth/logout-all", { method: "POST", token });
    expect(r.status).toBe(200);
    expect((await api("/api/kai/me", { token })).status).toBe(401);
  });

  it("封禁账号无法登录/访问", async () => {
    const { email, token } = await makeUser("banpass1");
    const { env } = await import("./helpers");
    await env.DB.prepare(`UPDATE users SET banned = 1 WHERE email = ?`).bind(email).run();

    // 已有会话被拒
    expect((await api("/api/kai/me", { token })).status).toBe(403);

    // 登录被拒
    const r = await api("/api/collections/users/auth-with-password", {
      method: "POST",
      body: JSON.stringify({ identity: email, password: "banpass1" }),
    });
    expect(r.status).toBe(403);
    expect((await jsonOf(r)).code).toBe("banned");
  });
});

describe("内容下发（门禁前提）", () => {
  beforeEach(async () => {
    await initDb();
  });

  it("prompt_pack 非空且字段齐全（否则客户端门禁拦住发送）", async () => {
    const { token } = await makeUser();
    const r = await api("/api/kai/content/prompt_pack", { token });
    expect(r.status).toBe(200);
    const b = await jsonOf<any>(r);
    expect(b.version).toBeGreaterThanOrEqual(1);
    expect(typeof b.base_rules).toBe("string");
    expect(b.base_rules.length).toBeGreaterThan(200);      // 客户端只拒空/超长
    expect(b.base_rules.length).toBeLessThanOrEqual(80000);
    expect(typeof b.extra_rules).toBe("string");
    expect(b.level_rules).toBeTruthy();
  });

  it("me 的内容版本与 prompt_pack 一致", async () => {
    const { token } = await makeUser();
    const me = await jsonOf<any>(await api("/api/kai/me", { token }));
    const pack = await jsonOf<any>(await api("/api/kai/content/prompt_pack", { token }));
    expect(me.content.prompt_pack_version).toBe(pack.version);
  });

  it("后台可改提示词并升版本", async () => {
    const ROOT = "test-admin-token";
    const r = await api("/api/admin/content/prompt_pack", {
      method: "PUT",
      headers: { Authorization: `Bearer ${ROOT}`, "Content-Type": "application/json" },
      body: JSON.stringify({ base_rules: "自定义规则正文", version: 7 }),
    });
    expect(r.status).toBe(200);

    const { token } = await makeUser();
    const pack = await jsonOf<any>(await api("/api/kai/content/prompt_pack", { token }));
    expect(pack.version).toBe(7);
    expect(pack.base_rules).toBe("自定义规则正文");
  });

  it("超长 base_rules 被拒", async () => {
    const ROOT = "test-admin-token";
    const r = await api("/api/admin/content/prompt_pack", {
      method: "PUT",
      headers: { Authorization: `Bearer ${ROOT}`, "Content-Type": "application/json" },
      body: JSON.stringify({ base_rules: "x".repeat(80001) }),
    });
    expect(r.status).toBe(400);
  });
});
