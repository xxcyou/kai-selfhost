import { describe, it, expect, beforeEach } from "vitest";
import { api, initDb, jsonOf, makePro, makeUser } from "./helpers";

describe("权益（会员门禁）", () => {
  beforeEach(async () => {
    await initDb();
  });

  it("免费用户：cloud_sync / cloud_build 均 plan_required", async () => {
    const { token } = await makeUser();
    const r = await api("/api/kai/ent/snapshot", { token });
    expect(r.status).toBe(200);
    const b = await jsonOf(r);
    expect(b.plan).toBe("free");
    expect(b.features.cloud_sync.ok).toBe(false);
    expect(b.features.cloud_sync.reason).toBe("plan_required");
    expect(b.features.cloud_build.ok).toBe(false);
    expect(b.ttl_sec).toBeGreaterThan(0);
  });

  it("会员：全部 ok", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    const b = await jsonOf(await api("/api/kai/ent/snapshot", { token }));
    expect(b.plan).toBe("pro");
    for (const k of ["cloud_sync", "cloud_build", "pro_pack"]) {
      expect(b.features[k].ok).toBe(true);
      expect(b.features[k].reason).toBe("ok");
    }
  });

  it("会员过期后降级", async () => {
    const { email, token } = await makeUser();
    const { env } = await import("./helpers");
    await env.DB.prepare(
      `INSERT INTO memberships (user_id, plan, expires_at, updated_at)
       SELECT id, 'pro', ?, ? FROM users WHERE email = ?
       ON CONFLICT(user_id) DO UPDATE SET plan = 'pro', expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    )
      .bind(Date.now() - 1000, Date.now(), email)
      .run();

    const b = await jsonOf(await api("/api/kai/ent/snapshot", { token }));
    expect(b.plan).toBe("free");
    expect(b.features.cloud_sync.ok).toBe(false);
  });

  it("ent/check 按功能点返回", async () => {
    const { email, token } = await makeUser();
    const free = await jsonOf(
      await api("/api/kai/ent/check", {
        method: "POST",
        token,
        body: JSON.stringify({ features: ["cloud_sync", "cloud_build"] }),
      }),
    );
    expect(free.features.cloud_sync.ok).toBe(false);

    await makePro(email);
    const pro = await jsonOf(
      await api("/api/kai/ent/check", {
        method: "POST",
        token,
        body: JSON.stringify({ features: ["cloud_sync"] }),
      }),
    );
    expect(pro.features.cloud_sync.ok).toBe(true);
  });

  it("ent/membership 字段与客户端对齐", async () => {
    const { email, token } = await makeUser();
    const free = await jsonOf(await api("/api/kai/ent/membership", { token }));
    expect(free.member).toBe(false);
    expect(free.plan).toBe("free");
    expect(typeof free.days_left).toBe("number");

    await makePro(email);
    const pro = await jsonOf(await api("/api/kai/ent/membership", { token }));
    expect(pro.member).toBe(true);
    expect(pro.plan).toBe("pro");
  });

  it("兑换码生效", async () => {
    const { token } = await makeUser();
    const r = await api("/api/kai/ent/redeem", {
      method: "POST",
      token,
      body: JSON.stringify({ code: "KAI-30D-ABCD" }),
    });
    expect(r.status).toBe(200);
    const b = await jsonOf(r);
    expect(b.ok).toBe(true);
    expect(b.days).toBe(30);

    const snap = await jsonOf(await api("/api/kai/ent/snapshot", { token }));
    expect(snap.plan).toBe("pro");
  });

  it("非法兑换码被拒", async () => {
    const { token } = await makeUser();
    const r = await api("/api/kai/ent/redeem", {
      method: "POST",
      token,
      body: JSON.stringify({ code: "FREE-PLEASE" }),
    });
    expect(r.status).toBe(400);
  });

  it("ent/token 返回短期凭据", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    const b = await jsonOf(
      await api("/api/kai/ent/token", { method: "POST", token, body: "{}" }),
    );
    expect(b.token).toBeTruthy();
    expect(b.member).toBe(true);
    expect(b.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });
});
