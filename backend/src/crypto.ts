/**
 * 加密原语：PBKDF2 / HMAC / Ed25519 / base64url。
 *
 * 全部走 WebCrypto（Workers 原生），无第三方依赖。
 * 关键约束：Ed25519 私钥只存在于 Worker Secret，签名在边缘完成。
 */

const enc = new TextEncoder();

export function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function b64Encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64Decode(s: string): Uint8Array {
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomHex(nBytes: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(nBytes)));
}

/**
 * 密码哈希：HMAC(password, pepper) → PBKDF2-SHA256。
 *
 * 为什么这样设计（免费版 CPU 只有 10ms/请求）：
 *  - PBKDF2 120k 次在 Workers 里要 67ms，免费版直接被杀 → 500；
 *  - 因此迭代次数降到可配置的低值（默认 6000 ≈ 3.5ms），
 *  - 用**服务端 pepper**（Worker Secret，不在 D1 里）补偿强度：
 *    库泄露但 pepper 不泄露时，攻击者无法离线爆破。
 *  - 付费版可把 PBKDF2_ITER 调到 100000+（CPU 30s 上限）。
 */
export async function pbkdf2(
  password: string,
  salt: string,
  iterations = 6000,
  pepper = "",
): Promise<string> {
  const secret = pepper ? await hmacSha256Hex(password, pepper) : password;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(salt), iterations, hash: "SHA-256" },
    key,
    256,
  );
  return hex(new Uint8Array(bits));
}

/** 常量时间比较（避免时序侧信道）。 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hmacSha256Hex(message: string, key: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(message));
  return hex(new Uint8Array(sig));
}

export async function hmacSha256Bytes(
  data: ArrayBuffer | Uint8Array,
  key: string,
): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
  const sig = await crypto.subtle.sign("HMAC", k, buf as unknown as ArrayBuffer);
  return new Uint8Array(sig);
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
  const d = await crypto.subtle.digest("SHA-256", buf as unknown as ArrayBuffer);
  return hex(new Uint8Array(d));
}

/**
 * Ed25519 签名（同步响应）。
 * 私钥格式：PKCS8 DER，base64。密钥只来自 Worker Secret。
 */
export class SyncSigner {
  private key: CryptoKey | null = null;
  private ready: Promise<void> | null = null;
  readonly publicKeyB64: string;

  constructor(private readonly privKeyB64: string, publicKeyB64 = "") {
    this.publicKeyB64 = publicKeyB64;
    if (privKeyB64) {
      this.ready = this.load();
    }
  }

  private async load(): Promise<void> {
    const der = b64Decode(this.privKeyB64);
    this.key = await crypto.subtle.importKey(
      "pkcs8",
      der as unknown as ArrayBuffer,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
  }

  get enabled(): boolean {
    return !!this.privKeyB64;
  }

  /**
   * 对响应体签名，返回 [X-KAI-Sync-Sig2, X-KAI-Sync-Sig-V]。
   * V2 协议：签名对象 = HMAC-SHA256(body, V2_KEY) 的 64 位十六进制文本。
   */
  async signBody(body: Uint8Array, v2Key: string): Promise<[string, string]> {
    if (!this.key) {
      if (this.ready) await this.ready;
      if (!this.key) return ["", ""];
    }
    const digestHex = hex(await hmacSha256Bytes(body, v2Key));
    const sig = await crypto.subtle.sign(
      "Ed25519",
      this.key,
      enc.encode(digestHex) as unknown as ArrayBuffer,
    );
    return [b64Encode(new Uint8Array(sig)), "2"];
  }
}

/** 会话 token：随机 32 字节 + 派生标识，不落明文密码。 */
export function newSessionToken(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

export function newId(prefix = ""): string {
  return prefix + randomHex(8);
}
