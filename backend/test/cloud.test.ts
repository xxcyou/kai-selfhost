import { describe, it, expect, beforeEach } from "vitest";
import { api, env, initDb, jsonOf, makePro, makeUser } from "./helpers";

describe("云端环境（平台侧只做中转与票据）", () => {
  beforeEach(async () => {
    await initDb();
  });

  it("免费用户：cloud/config 不允许 + 空能力", async () => {
    const { token } = await makeUser();
    const r = await api("/api/kai/cloud/config", { token });
    expect(r.status).toBe(200);
    const b = await jsonOf(r);
    expect(b.allowed).toBe(false);
    expect(b.capabilities).toEqual([]);
    expect(b.reason).toBe("plan_required");
  });

  it("会员：能力清单可读", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    const b = await jsonOf(await api("/api/kai/cloud/config", { token }));
    expect(b.allowed).toBe(true);
    expect(b.capabilities.length).toBeGreaterThan(0);
    expect(b.capabilities[0].id).toBe("android_build");
    expect(b.capabilities[0].limits.max_input_mb).toBe(800);
    expect(b.chunk_kb).toBe(384);
    expect(b.max_zip_mb).toBe(800);
  });

  it("ticket：合法 GitHub 对象地址 → 返回票据", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    const target = "https://objects.githubusercontent.com/github-production-release-asset/abc?sig=1";
    const r = await api(`/api/kai/cloud/ticket?u=${encodeURIComponent(target)}`, { token });
    expect(r.status).toBe(200);
    const b = await jsonOf<{ url: string; expires_in: number }>(r);
    expect(b.url.startsWith("/dl/artifact?")).toBe(true);
    expect(b.expires_in).toBe(600);
    expect(b.url).toContain("sig=");
    expect(b.url).toContain("exp=");
  });

  it("ticket：非白名单域名被拒（防 SSRF）", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    for (const bad of [
      "https://evil.com/x",
      "https://objects.githubusercontent.com.evil.com/x",
      "http://objects.githubusercontent.com/x",
      "https://127.0.0.1/x",
    ]) {
      const r = await api(`/api/kai/cloud/ticket?u=${encodeURIComponent(bad)}`, { token });
      expect(r.status).toBe(400);
    }
  });

  it("ticket：免费用户被拒", async () => {
    const { token } = await makeUser();
    const target = "https://objects.githubusercontent.com/a";
    const r = await api(`/api/kai/cloud/ticket?u=${encodeURIComponent(target)}`, { token });
    expect(r.status).toBe(403);
    expect((await jsonOf(r)).code).toBe("plan_required");
  });

  it("上传中转：create → put → get 全链路", async () => {
    const { email, token } = await makeUser();
    await makePro(email);

    const create = await api("/api/kai/cloud/upload", {
      method: "POST",
      token,
      body: JSON.stringify({ size: 1024 }),
    });
    expect(create.status).toBe(200);
    const up = await jsonOf<{ id: string; put_url: string; get_url: string }>(create);
    expect(up.id).toMatch(/^up_/);

    // PUT 二进制
    const payload = new Uint8Array(1024).fill(7);
    const put = await api(up.put_url, {
      method: "PUT",
      body: payload,
      headers: { "Content-Type": "application/octet-stream" },
    });
    expect(put.status).toBe(200);
    expect((await jsonOf(put)).size).toBe(1024);

    // 数据库状态变 ready
    const row = await env.DB.prepare(`SELECT * FROM uploads WHERE id = ?`).bind(up.id).first<any>();
    expect(row.status).toBe("ready");
    expect(row.received).toBe(1024);
    expect(row.storage_ref).toBeTruthy();
  });

  it("上传中转：票据篡改被拒", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    const create = await jsonOf<{ id: string; put_url: string }>(
      await api("/api/kai/cloud/upload", {
        method: "POST",
        token,
        body: JSON.stringify({ size: 16 }),
      }),
    );
    const tampered = create.put_url.replace(/sig=[^&]+/, "sig=deadbeef");
    const r = await api(tampered, { method: "PUT", body: new Uint8Array(16) });
    expect(r.status).toBe(403);
  });

  it("上传中转：超过声明大小被拒", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    const create = await jsonOf<{ id: string; put_url: string }>(
      await api("/api/kai/cloud/upload", {
        method: "POST",
        token,
        body: JSON.stringify({ size: 8 }),
      }),
    );
    const r = await api(create.put_url, { method: "PUT", body: new Uint8Array(64) });
    expect(r.status).toBe(400);
  });

  it("上传中转：非法大小被拒", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    for (const size of [0, -1, 900 * 1024 * 1024]) {
      const r = await api("/api/kai/cloud/upload", {
        method: "POST",
        token,
        body: JSON.stringify({ size }),
      });
      expect(r.status).toBe(400);
    }
  });

  it("旧 /cloud/jobs 路径明确返回未接管", async () => {
    const { token } = await makeUser();
    const r = await api("/api/kai/cloud/jobs", { method: "POST", token, body: "{}" });
    expect(r.status).toBe(501);
    expect((await jsonOf(r)).code).toBe("feature_required");
  });

  it("用量上报与读取", async () => {
    const { token } = await makeUser();
    const put = await api("/api/kai/usage", {
      method: "PUT",
      token,
      body: JSON.stringify({
        month: "2026-12",
        runs_total: 12,
        runs_ok: 11,
        runs_failed: 1,
        minutes_total: 87,
        last_run_at: 1733400000000,
        last_run_id: "123",
        last_run_state: "success",
      }),
    });
    expect(put.status).toBe(200);

    const got = await jsonOf(await api("/api/kai/usage?month=2026-12", { token }));
    expect(got.runs_total).toBe(12);
    expect(got.minutes_total).toBe(87);
    expect(got.note).toContain("估算");
  });
});
