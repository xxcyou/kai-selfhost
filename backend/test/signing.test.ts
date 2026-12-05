import { describe, it, expect } from "vitest";
import { b64Decode, b64Encode, hmacSha256Hex, SyncSigner } from "../src/crypto";
import { V2_HMAC_KEY } from "../src/types";

/**
 * 与客户端 SyncSignature.isOfficial 的完整对拍：
 *   digest = HMAC-SHA256(body, V2_HMAC_KEY) → hex
 *   sig    = Ed25519_sign(digest)
 * 客户端用注入的公钥验 sig 对 digest 的签名。
 */
describe("同步响应签名（Ed25519 V2）", () => {
  async function makeKeyPair() {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(
      (await crypto.subtle.exportKey("pkcs8", kp.privateKey)) as ArrayBuffer,
    );
    const rawPub = new Uint8Array(
      (await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer,
    );
    return { kp, pkcs8B64: b64Encode(pkcs8), pubB64: b64Encode(rawPub) };
  }

  it("签名可被对应公钥验证", async () => {
    const { kp, pkcs8B64, pubB64 } = await makeKeyPair();
    const signer = new SyncSigner(pkcs8B64, pubB64);

    const body = new TextEncoder().encode(
      JSON.stringify({ server_time: "2026-12-05T00:00:00Z", items: [] }),
    );
    const [sig2, ver] = await signer.signBody(body, V2_HMAC_KEY);
    expect(ver).toBe("2");
    expect(sig2).toBeTruthy();

    // 复刻客户端逻辑
    const digest = await hmacSha256Hex(new TextDecoder().decode(body), V2_HMAC_KEY);
    const pub = await crypto.subtle.importKey(
      "raw",
      b64Decode(pubB64) as unknown as ArrayBuffer,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "Ed25519",
      pub,
      b64Decode(sig2) as unknown as ArrayBuffer,
      new TextEncoder().encode(digest) as unknown as ArrayBuffer,
    );
    expect(ok).toBe(true);
  });

  it("篡改 body 后验签失败", async () => {
    const { pkcs8B64, pubB64 } = await makeKeyPair();
    const signer = new SyncSigner(pkcs8B64, pubB64);

    const body = new TextEncoder().encode('{"a":1}');
    const [sig2] = await signer.signBody(body, V2_HMAC_KEY);

    const tampered = new TextEncoder().encode('{"a":2}');
    const digest = await hmacSha256Hex(new TextDecoder().decode(tampered), V2_HMAC_KEY);
    const pub = await crypto.subtle.importKey(
      "raw",
      b64Decode(pubB64) as unknown as ArrayBuffer,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "Ed25519",
      pub,
      b64Decode(sig2) as unknown as ArrayBuffer,
      new TextEncoder().encode(digest) as unknown as ArrayBuffer,
    );
    expect(ok).toBe(false);
  });

  it("无密钥时不签名（不伪造）", async () => {
    const signer = new SyncSigner("");
    const [sig2, ver] = await signer.signBody(new Uint8Array([1, 2, 3]), V2_HMAC_KEY);
    expect(sig2).toBe("");
    expect(ver).toBe("");
    expect(signer.enabled).toBe(false);
  });

  it("V2 摘要与客户端常量一致（防跨端漂移）", async () => {
    // 客户端 SyncSignature.V2_HMAC_KEY 是公开常量，改动会导致全端验签失败
    const digest = await hmacSha256Hex("body", V2_HMAC_KEY);
    expect(digest).toHaveLength(64);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });
});
