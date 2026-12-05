import { describe, it, expect, beforeEach } from "vitest";
import { api, env, initDb, jsonOf, makePro, makeUser } from "./helpers";

describe("流式反代", () => {
  beforeEach(async () => {
    await initDb();
  });

  it("/dl/artifact 无票据被拒", async () => {
    const r = await api("/dl/artifact?u=https://objects.githubusercontent.com/a");
    expect(r.status).toBe(403);
  });

  it("/dl/artifact 票据签名错误被拒", async () => {
    const target = "https://objects.githubusercontent.com/a";
    const r = await api(
      `/dl/artifact?u=${encodeURIComponent(target)}&exp=${Date.now() + 60000}&sig=wrong`,
    );
    expect(r.status).toBe(403);
  });

  it("/dl/artifact 过期票据被拒", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    const target = "https://objects.githubusercontent.com/a";
    const t = await jsonOf<{ url: string }>(
      await api(`/api/kai/cloud/ticket?u=${encodeURIComponent(target)}`, { token }),
    );
    // 篡改 exp 为过去
    const tampered = t.url.replace(/exp=\d+/, `exp=${Date.now() - 1000}`);
    const r = await api(tampered);
    expect(r.status).toBe(403);
  });

  it("/dl/artifact 非白名单 host 被拒（即使票据合法）", async () => {
    // 直接用真实密钥签一个 evil.com 的票据，验证域名白名单独立生效
    const { signTicket } = await import("../src/cloud");
    const target = "https://evil.com/steal";
    const exp = Date.now() + 60000;
    const sig = await signTicket(env as any, target, exp);
    const r = await api(`/dl/artifact?u=${encodeURIComponent(target)}&exp=${exp}&sig=${sig}`);
    expect(r.status).toBe(403);
  });

  it("/dl/sync 分片不存在 → 404", async () => {
    const r = await api("/dl/sync?m=u%7Cnotes%7Cnone&i=0");
    expect(r.status).toBe(404);
  });

  it("/dl/sync 参数缺失 → 400", async () => {
    const r = await api("/dl/sync?i=0");
    expect(r.status).toBe(400);
  });

  it("外置对象的分片可被下载（mock 后端）", async () => {
    const { email, token } = await makeUser();
    await makePro(email);

    // 触发外置存储（>64KB）
    const big = "y".repeat(70_000);
    await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "conv_block", items: [{ key: "bk", rev: 0, content: { big } }] }),
    });

    const pull = await jsonOf(await api("/api/kai/sync/pull?kind=conv_block", { token }));
    const tpl: string = pull.items[0].external.url_template;
    expect(tpl).toContain("{i}");

    // mock 后端 resolveUrl 指向 /__mock/...，本后端不实现该路由 → 只验证 manifest 正确
    const row = await env.DB.prepare(
      `SELECT * FROM sync_manifests WHERE kind='conv_block' AND key='bk'`,
    ).first<any>();
    expect(row.chunk_count).toBeGreaterThan(0);
    const chunks = JSON.parse(row.chunks_json);
    expect(chunks.length).toBe(row.chunk_count);
    expect(chunks[0].file_id).toContain("mock:");
  });

  it("健康检查暴露能力开关", async () => {
    const r = await api("/health");
    expect(r.status).toBe(200);
    const b = await jsonOf(r);
    expect(b.ok).toBe(true);
    expect(b.features.telegram).toBe(true);
  });
});

describe("内置 Telegram 反代", () => {
  beforeEach(async () => { await initDb(); });

  it("非 telegram 域名被拒（防 SSRF）", async () => {
    const r = await api("/tg/https://evil.com/bot123/getMe");
    expect(r.status).toBe(403);
  });

  it("缺少目标地址被拒", async () => {
    const r = await api("/tg/");
    expect(r.status).toBe(400);
  });

  it("本地回环/内网地址被拒", async () => {
    for (const bad of [
      "/tg/https://127.0.0.1/x",
      "/tg/https://169.254.169.254/latest/meta-data",
      "/tg/https://localhost/x",
    ]) {
      const r = await api(bad);
      expect(r.status, bad).toBe(403);
    }
  });

  it("白名单判定函数：只放行 api.telegram.org", async () => {
    // 测试环境不出网，直接测路由里的域名判定逻辑（不触发 fetch）
    const { isTelegramTarget } = await import("../src/proxy");
    expect(isTelegramTarget("https://api.telegram.org/bot123/getMe")).toBe(true);
    expect(isTelegramTarget("https://api.telegram.org/file/bot123/x")).toBe(true);
    expect(isTelegramTarget("https://evil.com/x")).toBe(false);
    expect(isTelegramTarget("https://api.telegram.org.evil.com/x")).toBe(false);
    expect(isTelegramTarget("http://api.telegram.org/x")).toBe(false); // 必须 https
    expect(isTelegramTarget("https://127.0.0.1/x")).toBe(false);
    expect(isTelegramTarget("not a url")).toBe(false);
  });
});
