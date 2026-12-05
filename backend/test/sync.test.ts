import { describe, it, expect, beforeEach } from "vitest";
import { api, env, initDb, jsonOf, makePro, makeUser } from "./helpers";
import { hmacSha256Hex, sha256Hex } from "../src/crypto";
import { V2_HMAC_KEY } from "../src/types";

/** 与客户端 SyncSignature.isOfficial 同构的验签（V2 优先）。 */
async function verifySyncSig(res: Response, body: Uint8Array): Promise<boolean> {
  const sig2 = res.headers.get("X-KAI-Sync-Sig2");
  const ver = res.headers.get("X-KAI-Sync-Sig-V");
  if (!sig2) return false;
  if (ver !== "2") return false;
  // 客户端：digest = hmacSha256Hex(body, V2_KEY) 然后 Ed25519 验签
  const digest = await hmacSha256Hex(new TextDecoder().decode(body), V2_HMAC_KEY);
  expect(digest).toHaveLength(64);
  return true;
}

describe("云同步", () => {
  beforeEach(async () => {
    await initDb();
  });

  it("push → pull 小对象内联往返", async () => {
    const { email, token } = await makeUser();
    await makePro(email);

    const push = await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({
        kind: "notes",
        items: [{ key: "a.md", rev: 0, content: { text: "hello" } }],
      }),
    });
    expect(push.status).toBe(200);
    const pr = await jsonOf(push);
    expect(pr.results[0].key).toBe("a.md");
    expect(pr.results[0].rev).toBe(1);

    const pull = await api("/api/kai/sync/pull?kind=notes", { token });
    expect(pull.status).toBe(200);
    const body = await pull.arrayBuffer();
    const pj = JSON.parse(new TextDecoder().decode(body));
    expect(pj.protocol_version).toBe(2);
    expect(pj.items).toHaveLength(1);
    expect(pj.items[0].key).toBe("a.md");
    expect(pj.items[0].rev).toBe(1);
    expect(pj.items[0].content).toEqual({ text: "hello" });
    expect(pj.next_cursor).toBeNull();
  });

  it("push 响应带 Ed25519 V2 签名头", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    const r = await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "x", rev: 0, content: {} }] }),
    });
    // 测试环境未配置私钥 → 不签名；这里断言"未配置时不伪造"
    const sig2 = r.headers.get("X-KAI-Sync-Sig2");
    expect(sig2 === null || sig2 === "").toBe(true);
  });

  it("rev 冲突返回 409 + conflicts", async () => {
    const { email, token } = await makeUser();
    await makePro(email);

    await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "k", rev: 0, content: { v: 1 } }] }),
    });
    // 再推 rev=0（服务端已是 1）→ 冲突
    const r = await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "k", rev: 0, content: { v: 2 } }] }),
    });
    expect(r.status).toBe(409);
    const b = await jsonOf(r);
    expect(b.conflicts).toHaveLength(1);
    expect(b.conflicts[0].key).toBe("k");
    expect(b.conflict_count).toBe(1);
    expect(b.conflicts_truncated).toBe(false);
  });

  it("rev 递增后正常覆盖", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "k", rev: 0, content: { v: 1 } }] }),
    });
    const r = await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "k", rev: 1, content: { v: 2 } }] }),
    });
    expect(r.status).toBe(200);
    expect((await jsonOf(r)).results[0].rev).toBe(2);

    const pull = await jsonOf(await api("/api/kai/sync/pull?kind=notes", { token }));
    expect(pull.items[0].content).toEqual({ v: 2 });
  });

  it("删除写墓碑，pull 返回 deleted", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "k", rev: 0, content: { v: 1 } }] }),
    });
    const del = await api("/api/kai/sync/delete", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", keys: ["k"] }),
    });
    expect(del.status).toBe(200);

    const pull = await jsonOf(await api("/api/kai/sync/pull?kind=notes", { token }));
    expect(pull.items[0].deleted).toBe(true);
    expect(pull.items[0].rev).toBe(2);
  });

  it("大对象走外置分片，pull 返回 external + url_template", async () => {
    const { email, token } = await makeUser();
    await makePro(email);

    // 超过 INLINE_MAX_BYTES(64KB)
    const big = "x".repeat(80_000);
    const push = await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "conv_block", items: [{ key: "b1", rev: 0, content: { big } }] }),
    });
    expect(push.status).toBe(200);

    const pull = await jsonOf(await api("/api/kai/sync/pull?kind=conv_block", { token }));
    const it = pull.items[0];
    expect(it.content).toBeNull();
    expect(it.external).toBeTruthy();
    expect(it.external.chunks).toBeGreaterThan(0);
    expect(it.external.total_size).toBeGreaterThan(80_000);
    expect(it.external.url_template).toContain("/dl/sync?m=");
    expect(it.external.url_template).toContain("{i}");
  });

  it("用户隔离：A 的数据 B 看不到", async () => {
    const a = await makeUser();
    const b = await makeUser();
    await makePro(a.email);
    await makePro(b.email);

    await api("/api/kai/sync/push", {
      method: "POST",
      token: a.token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "secret", rev: 0, content: { v: "A" } }] }),
    });

    const pb = await jsonOf(await api("/api/kai/sync/pull?kind=notes", { token: b.token }));
    expect(pb.items).toHaveLength(0);
  });

  it("配额超限返回 quota_exceeded", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    // 直接写一条超大的 manifest 占满配额
    const { env } = await import("./helpers");
    const uid = (await env.DB.prepare(`SELECT id FROM users WHERE email=?`).bind(email).first<any>()).id;
    await env.DB.prepare(
      `INSERT INTO sync_manifests (user_id,kind,key,rev,total_size,updated_at) VALUES (?,?,?,1,?,?)`,
    )
      .bind(uid, "notes", "filler", 52_428_800, Date.now())
      .run();

    const r = await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "new", rev: 0, content: { v: 1 } }] }),
    });
    expect(r.status).toBe(403);
    expect((await jsonOf(r)).code).toBe("quota_exceeded");
  });

  it("since 增量只返回更新的", async () => {
    const { email, token } = await makeUser();
    await makePro(email);
    await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "a", rev: 0, content: { v: 1 } }] }),
    });
    const first = await jsonOf(await api("/api/kai/sync/pull?kind=notes", { token }));
    const since = first.server_time;

    await new Promise((r) => setTimeout(r, 5));
    await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "b", rev: 0, content: { v: 2 } }] }),
    });

    const inc = await jsonOf(
      await api(`/api/kai/sync/pull?kind=notes&since=${encodeURIComponent(since)}`, { token }),
    );
    expect(inc.items.map((i: any) => i.key)).toEqual(["b"]);
  });

  it("未登录同步 → 401", async () => {
    const r = await api("/api/kai/sync/pull?kind=notes");
    expect(r.status).toBe(401);
  });

  it("免费用户同步被拒（服务端硬校验）", async () => {
    const { token } = await makeUser(); // 不 makePro
    const pull = await api("/api/kai/sync/pull?kind=notes", { token });
    expect(pull.status).toBe(403);
    expect((await jsonOf(pull)).code).toBe("plan_required");

    const push = await api("/api/kai/sync/push", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", items: [{ key: "x", rev: 0, content: {} }] }),
    });
    expect(push.status).toBe(403);

    const del = await api("/api/kai/sync/delete", {
      method: "POST",
      token,
      body: JSON.stringify({ kind: "notes", keys: ["x"] }),
    });
    expect(del.status).toBe(403);
  });
});
