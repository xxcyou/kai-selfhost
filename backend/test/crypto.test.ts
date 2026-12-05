import { describe, it, expect } from "vitest";
import {
  b64Decode,
  b64Encode,
  b64urlDecode,
  b64urlEncode,
  hex,
  hmacSha256Hex,
  pbkdf2,
  sha256Hex,
  timingSafeEqual,
} from "../src/crypto";

describe("crypto 基础", () => {
  it("hex / base64 往返", () => {
    const data = new Uint8Array([0, 1, 2, 250, 255]);
    expect(hex(data)).toBe("000102faff");
    expect(Array.from(b64Decode(b64Encode(data)))).toEqual(Array.from(data));
    expect(Array.from(b64urlDecode(b64urlEncode(data)))).toEqual(Array.from(data));
  });

  it("b64url 不含 +/=", () => {
    const s = b64urlEncode(new Uint8Array(64).fill(255));
    expect(s).not.toMatch(/[+/=]/);
  });

  it("pbkdf2 确定性 + 长度", async () => {
    const a = await pbkdf2("pw", "salt", 1000);
    const b = await pbkdf2("pw", "salt", 1000);
    const c = await pbkdf2("pw2", "salt", 1000);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toHaveLength(64); // 32 字节 hex
  });

  it("pbkdf2 迭代次数影响结果", async () => {
    const a = await pbkdf2("pw", "salt", 1000);
    const b = await pbkdf2("pw", "salt", 2000);
    expect(a).not.toBe(b);
  });

  it("hmacSha256Hex 符合 RFC 4231 向量", async () => {
    // RFC 4231 Test Case 2: key="Jefe", data="what do ya want for nothing?"
    const out = await hmacSha256Hex("what do ya want for nothing?", "Jefe");
    expect(out).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });

  it("sha256Hex 空串", async () => {
    expect(await sha256Hex(new Uint8Array(0))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("timingSafeEqual", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "ab")).toBe(false);
  });
});
