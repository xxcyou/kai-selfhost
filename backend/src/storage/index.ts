/**
 * 存储后端抽象：同步正文 / 项目 zip 的实际存放位置。
 *
 * 平台只存 manifest（file_id 清单），正文在外部。
 * 默认 Telegram；可切 r2 / mock（测试）。
 */

import type { Env } from "../types";
import { b64Decode, b64Encode } from "../crypto";

export interface StoredBlob {
  /** 后端私有引用：Telegram = file_id，R2 = object key。 */
  ref: string;
  size: number;
}

export interface BlobBackend {
  readonly name: string;
  put(data: Uint8Array, name: string, threadId?: number): Promise<StoredBlob>;
  /** 返回可直接流式透传的 URL（Telegram 为现场换到的 file_path）。 */
  resolveUrl(ref: string): Promise<string>;
  del(ref: string): Promise<void>;
}

/** 测试用：内存后端，URL 指向 /__mock/<ref>。 */
export class MockBackend implements BlobBackend {
  readonly name = "mock";
  private store = new Map<string, Uint8Array>();

  async put(data: Uint8Array, name: string, _threadId?: number): Promise<StoredBlob> {
    const ref = `mock:${name}:${this.store.size}`;
    this.store.set(ref, data);
    return { ref, size: data.length };
  }
  async resolveUrl(ref: string): Promise<string> {
    return `/__mock/${encodeURIComponent(ref)}`;
  }
  async del(ref: string): Promise<void> {
    this.store.delete(ref);
  }
  get(ref: string): Uint8Array | undefined {
    return this.store.get(ref);
  }
}

/**
 * Telegram 后端。
 *
 * - 上传：sendDocument（multipart），单文件 ≤ 20MB（bot API 硬限），实际用 8MB 分片
 * - 取 URL：getFile → file_path（约 1 小时有效）→ 拼下载地址
 * - file_path 用 KV 缓存，降低 getFile 调用次数（全局速率限制是主要瓶颈）
 */
export class TelegramBackend implements BlobBackend {
  readonly name = "telegram";

  /** 注意：Workers 里 fetch 不能当方法调用（Illegal invocation），必须绑定。 */
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly token: string,
    private readonly chatId: string,
    private readonly kv: KVNamespace,
    private readonly proxyPrefix = "",
    fetchImpl: typeof fetch = fetch,
  ) {
    this.fetchImpl = fetchImpl.bind(globalThis);
  }

  /**
   * Telegram API 基址。
   *
   * 默认**直连** api.telegram.org —— Cloudflare 边缘节点访问 Telegram 通常没问题，
   * 不需要外部反代（外部反代会把 bot token 暴露给第三方）。
   *
   * 只有在边缘确实连不上时才配置 TG_PROXY（自建反代，或同一 Worker 的 /tg/* 路由）。
   */
  private base(): string {
    const p = this.proxyPrefix.trim();
    const origin = "https://api.telegram.org";
    if (!p) return `${origin}/bot${this.token}`;
    // 反代形态：<prefix> + https://api.telegram.org/bot<token>
    return `${p.replace(/\/$/, "")}/${origin}/bot${this.token}`;
  }

  async put(data: Uint8Array, name: string, threadId?: number): Promise<StoredBlob> {
    const form = new FormData();
    form.set("chat_id", this.chatId);
    if (threadId && threadId > 0) form.set("message_thread_id", String(threadId));
    form.set("caption", name.slice(0, 900));
    form.set(
      "document",
      new Blob([data as unknown as ArrayBuffer], { type: "application/octet-stream" }),
      name,
    );

    const resp = await this.fetchImpl(`${this.base()}/sendDocument`, {
      method: "POST",
      body: form,
    });
    const text = await resp.text();
    let j: any;
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error(`telegram sendDocument: invalid json (${resp.status})`);
    }
    if (!j.ok) throw new Error(`telegram sendDocument: ${j.description || resp.status}`);
    const doc = j.result.document;
    return { ref: doc.file_id, size: doc.file_size ?? data.length };
  }

  async resolveUrl(ref: string): Promise<string> {
    const cacheKey = `tgpath:${ref}`;
    const cached = await this.kv.get(cacheKey);
    if (cached) return cached;

    const resp = await this.fetchImpl(
      `${this.base()}/getFile?file_id=${encodeURIComponent(ref)}`,
    );
    const j: any = await resp.json();
    if (!j.ok) throw new Error(`telegram getFile: ${j.description || resp.status}`);
    const path = j.result.file_path as string;

    // 下载地址与 API 同源策略：默认直连，配了反代才走前缀
    const prefix = this.proxyPrefix.trim();
    const origin = "https://api.telegram.org";
    const url = prefix
      ? `${prefix.replace(/\/$/, "")}/${origin}/file/bot${this.token}/${path}`
      : `${origin}/file/bot${this.token}/${path}`;

    // 缓存 50 分钟（file_path 约 1 小时有效，留余量）
    await this.kv.put(cacheKey, url, { expirationTtl: 3000 });
    return url;
  }

  /**
   * 在论坛型超级群里创建一个话题（每用户一个），返回 message_thread_id。
   *
   * 前提（一次性配置，非每用户）：
   *  1. 建一个超级群，开启 Topics（论坛模式）
   *  2. 把 bot 拉进群并设为管理员，勾选 "Manage Topics"
   *  3. TG_CHAT_ID 填该群的 id（-100...）
   *
   * 机器人**不能**创建频道/群（Bot API 无此方法），但可以创建话题。
   * 失败时返回 0，调用方回退到"单 chat 混存"。
   */
  async createTopic(name: string): Promise<number> {
    try {
      const form = new FormData();
      form.set("chat_id", this.chatId);
      form.set("name", name.slice(0, 120));
      const resp = await this.fetchImpl(`${this.base()}/createForumTopic`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(8000),
      });
      const j: any = await resp.json();
      if (!j.ok) return 0;
      return Number(j.result?.message_thread_id ?? 0);
    } catch {
      return 0;
    }
  }

  /**
   * 读 bot 在该 chat 的真实权限（是否管理员 + 能否管理话题）。
   * 比 isForum 更准：is_forum=true 但没勾 Manage Topics 时仍建不了话题。
   */
  async botRights(): Promise<{ isAdmin: boolean; canManageTopics: boolean }> {
    try {
      const me = await this.fetchImpl(`${this.base()}/getMe`, {
        signal: AbortSignal.timeout(8000),
      });
      const mj: any = await me.json();
      if (!mj.ok) return { isAdmin: false, canManageTopics: false };
      const botId = mj.result.id;

      const resp = await this.fetchImpl(
        `${this.base()}/getChatMember?chat_id=${encodeURIComponent(this.chatId)}&user_id=${botId}`,
        { signal: AbortSignal.timeout(8000) },
      );
      const j: any = await resp.json();
      if (!j.ok) return { isAdmin: false, canManageTopics: false };
      const st = j.result?.status;
      return {
        isAdmin: st === "administrator" || st === "creator",
        canManageTopics: j.result?.can_manage_topics === true,
      };
    } catch {
      return { isAdmin: false, canManageTopics: false };
    }
  }

  /** 探测当前 chat 是否论坛型（决定能否用 topic 隔离）。 */
  async isForum(): Promise<boolean> {
    try {
      const resp = await this.fetchImpl(
        `${this.base()}/getChat?chat_id=${encodeURIComponent(this.chatId)}`,
        { signal: AbortSignal.timeout(8000) },
      );
      const j: any = await resp.json();
      return j.ok && j.result?.is_forum === true;
    } catch {
      return false;
    }
  }

  async del(_ref: string): Promise<void> {
    // Bot API 不支持删除已发送文件；只能 deleteMessage（需 message_id，未保存）
    // 设计上：同步数据靠 rev 覆盖 + 定期清理频道，不做单条删除
  }
}

/** R2 后端（可选，作为 Telegram 的兜底）。 */
export class R2Backend implements BlobBackend {
  readonly name = "r2";
  constructor(private readonly bucket: R2Bucket) {}

  async put(data: Uint8Array, name: string): Promise<StoredBlob> {
    const key = `blob/${Date.now()}-${name}`;
    await this.bucket.put(key, data);
    return { ref: key, size: data.length };
  }
  async resolveUrl(ref: string): Promise<string> {
    // R2 需要签名 URL；这里返回内部路径，由 Worker 直接读
    return `r2://${ref}`;
  }
  async del(ref: string): Promise<void> {
    await this.bucket.delete(ref);
  }
  async get(ref: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(ref);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }
}

/** 测试/无外部依赖时使用；模块级单例，便于测试直接读取。 */
export const mockBackend = new MockBackend();

export function pickBackend(env: Env): BlobBackend {
  if (env.STORAGE_BACKEND === "mock") return mockBackend;
  if (env.__TG_FETCH || (env.TG_BOT_TOKEN && env.TG_CHAT_ID)) {
    return new TelegramBackend(
      env.TG_BOT_TOKEN || "test-token",
      env.TG_CHAT_ID || "test-chat",
      env.KV,
      env.TG_PROXY || "",
      env.__TG_FETCH || fetch,
    );
  }
  throw new Error("没有可用的存储后端：请配置 TG_BOT_TOKEN + TG_CHAT_ID");
}

/** 分片：把 buffer 切成 chunkSize 的块。 */
export function chunkBuffer(data: Uint8Array, chunkSize: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let off = 0; off < data.length; off += chunkSize) {
    out.push(data.subarray(off, Math.min(off + chunkSize, data.length)));
  }
  return out.length ? out : [new Uint8Array(0)];
}

export { b64Decode, b64Encode };
