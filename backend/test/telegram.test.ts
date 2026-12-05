import { describe, it, expect, vi } from "vitest";
import { TelegramBackend, chunkBuffer } from "../src/storage";

/**
 * 用假 fetch 模拟 Telegram Bot API，验证存储层：
 *  - sendDocument multipart 上传
 *  - getFile → file_path
 *  - file_path KV 缓存（避免撞 getFile 速率限制）
 *  - 20MB 上限行为
 */
function fakeTelegram(opts: { failUpload?: boolean } = {}) {
  const calls: { url: string; method: string }[] = [];
  let fileSeq = 0;
  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push({ url, method: init?.method || "GET" });

    if (url.includes("/sendDocument")) {
      if (opts.failUpload) {
        return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" }), {
          status: 400,
        });
      }
      fileSeq++;
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            document: {
              file_id: `FILE_ID_${fileSeq}`,
              file_size: 1234,
              file_unique_id: `U${fileSeq}`,
            },
          },
        }),
        { status: 200 },
      );
    }

    if (url.includes("/getFile")) {
      const id = new URL(url).searchParams.get("file_id");
      return new Response(
        JSON.stringify({
          ok: true,
          result: { file_id: id, file_path: `documents/${id}.bin`, file_size: 1234 },
        }),
        { status: 200 },
      );
    }

    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  return { fetchImpl, calls };
}

function fakeKV() {
  const map = new Map<string, string>();
  return {
    async get(k: string) {
      return map.get(k) ?? null;
    },
    async put(k: string, v: string) {
      map.set(k, v);
    },
    _map: map,
  } as unknown as KVNamespace & { _map: Map<string, string> };
}

describe("Telegram 存储后端", () => {
  it("上传返回 file_id，下载 URL 由 getFile 现场换", async () => {
    const { fetchImpl, calls } = fakeTelegram();
    const kv = fakeKV();
    const be = new TelegramBackend("TOKEN", "CHAT", kv, "", fetchImpl);

    const stored = await be.put(new Uint8Array([1, 2, 3]), "a.bin");
    expect(stored.ref).toBe("FILE_ID_1");
    expect(calls[0].url).toContain("/sendDocument");
    expect(calls[0].url).toContain("api.telegram.org/botTOKEN/sendDocument");

    const url = await be.resolveUrl(stored.ref);
    expect(url).toContain("/file/botTOKEN/documents/FILE_ID_1.bin");
    expect(calls.filter((c) => c.url.includes("/getFile"))).toHaveLength(1);
  });

  it("file_path 命中 KV 缓存，不重复调 getFile", async () => {
    const { fetchImpl, calls } = fakeTelegram();
    const kv = fakeKV();
    const be = new TelegramBackend("TOKEN", "CHAT", kv, "", fetchImpl);

    const a = await be.resolveUrl("FIXED_ID");
    const b = await be.resolveUrl("FIXED_ID");
    expect(a).toBe(b);
    // 只调了一次 getFile
    expect(calls.filter((c) => c.url.includes("/getFile"))).toHaveLength(1);
    expect(kv._map.size).toBe(1);
  });

  it("配置反代前缀时所有请求走反代", async () => {
    const { fetchImpl, calls } = fakeTelegram();
    const be = new TelegramBackend(
      "TOKEN",
      "CHAT",
      fakeKV(),
      "https://tg.example.com/tg",
      fetchImpl,
    );
    await be.put(new Uint8Array([9]), "x.bin");
    await be.resolveUrl("ID1");
    for (const c of calls) {
      expect(c.url.startsWith("https://tg.example.com/tg/https://api.telegram.org/")).toBe(true);
    }
  });

  it("上传失败抛错（不静默）", async () => {
    const { fetchImpl } = fakeTelegram({ failUpload: true });
    const be = new TelegramBackend("TOKEN", "CHAT", fakeKV(), "", fetchImpl);
    await expect(be.put(new Uint8Array([1]), "x.bin")).rejects.toThrow(/telegram sendDocument/);
  });

  it("分片：8MB 切块，最后一块可小于块长", () => {
    const data = new Uint8Array(20 * 1024 * 1024); // 20MB
    const parts = chunkBuffer(data, 8 * 1024 * 1024);
    expect(parts).toHaveLength(3);
    expect(parts[0].length).toBe(8 * 1024 * 1024);
    expect(parts[1].length).toBe(8 * 1024 * 1024);
    expect(parts[2].length).toBe(4 * 1024 * 1024);
    // 拼回等长
    const total = parts.reduce((n, p) => n + p.length, 0);
    expect(total).toBe(data.length);
  });

  it("空 buffer 也返回一个分片（避免零分片）", () => {
    expect(chunkBuffer(new Uint8Array(0), 1024)).toHaveLength(1);
  });

  it("回归：fetch 不能以实例为 this 调用（Illegal invocation）", async () => {
    // Workers 里 fetch 若被当作方法调用（this=实例）会抛 Illegal invocation。
    // 用普通函数（非箭头）模拟原生 fetch 的 this 敏感性。
    const seenThis: unknown[] = [];
    const strictFetch = function (this: unknown, input: any) {
      seenThis.push(this);
      const url = String(input);
      if (url.includes("/sendDocument")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, result: { document: { file_id: "F1", file_size: 3 } } }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    } as unknown as typeof fetch;

    const be = new TelegramBackend("T", "C", fakeKV(), "", strictFetch);
    await be.put(new Uint8Array([1, 2, 3]), "x.bin");

    // 必须绑定到 globalThis，而不是后端实例
    expect(seenThis).toHaveLength(1);
    expect(seenThis[0]).toBe(globalThis);
  });

  it("分片大小小于 Telegram 20MB 硬限", () => {
    // 设计约束：CHUNK_BYTES 默认 8MB，留足余量（multipart 有额外开销）
    const parts = chunkBuffer(new Uint8Array(9 * 1024 * 1024), 8 * 1024 * 1024);
    for (const p of parts) expect(p.length).toBeLessThan(20 * 1024 * 1024);
  });
});

describe("话题隔离（createForumTopic）", () => {
  function forumFetch(opts: { isForum: boolean; canCreate: boolean }) {
    const calls: string[] = [];
    const f = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/getChat")) {
        return new Response(
          JSON.stringify({ ok: true, result: { id: -1001, type: "supergroup", is_forum: opts.isForum } }),
        );
      }
      if (url.includes("/createForumTopic")) {
        return new Response(
          JSON.stringify(
            opts.canCreate
              ? { ok: true, result: { message_thread_id: 42, name: "x" } }
              : { ok: false, error_code: 400, description: "Bad Request: not enough rights" },
          ),
        );
      }
      if (url.includes("/sendDocument")) {
        return new Response(
          JSON.stringify({ ok: true, result: { document: { file_id: "F1", file_size: 3 } } }),
        );
      }
      return new Response("{}");
    }) as unknown as typeof fetch;
    return { f, calls };
  }

  function kv() {
    const m = new Map<string, string>();
    return {
      async get(k: string) {
        return m.get(k) ?? null;
      },
      async put(k: string, v: string) {
        m.set(k, v);
      },
    } as unknown as KVNamespace;
  }

  it("论坛型群：能建话题并返回 thread_id", async () => {
    const { f } = forumFetch({ isForum: true, canCreate: true });
    const be = new TelegramBackend("T", "-1001", kv(), "", f);
    expect(await be.isForum()).toBe(true);
    expect(await be.createTopic("u-abc")).toBe(42);
  });

  it("非论坛型：isForum=false，createTopic 返回 0（调用方回退）", async () => {
    const { f } = forumFetch({ isForum: false, canCreate: false });
    const be = new TelegramBackend("T", "123", kv(), "", f);
    expect(await be.isForum()).toBe(false);
    expect(await be.createTopic("u-abc")).toBe(0);
  });

  it("有论坛但无权限：createTopic 返回 0（不抛错）", async () => {
    const { f } = forumFetch({ isForum: true, canCreate: false });
    const be = new TelegramBackend("T", "-1001", kv(), "", f);
    expect(await be.createTopic("u-abc")).toBe(0);
  });

  it("上传带 threadId 时附带 message_thread_id", async () => {
    let captured: any = null;
    const f = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes("/sendDocument")) {
        captured = init?.body;
        return new Response(
          JSON.stringify({ ok: true, result: { document: { file_id: "F1", file_size: 3 } } }),
        );
      }
      return new Response("{}");
    }) as unknown as typeof fetch;

    const be = new TelegramBackend("T", "-1001", kv(), "", f);
    await be.put(new Uint8Array([1, 2, 3]), "x.bin", 42);
    expect(captured).toBeInstanceOf(FormData);
    expect((captured as FormData).get("message_thread_id")).toBe("42");
    expect((captured as FormData).get("chat_id")).toBe("-1001");
  });

  it("threadId=0 时不带 message_thread_id（回退路径）", async () => {
    let captured: any = null;
    const f = (async (input: any, init?: any) => {
      if (String(input).includes("/sendDocument")) {
        captured = init?.body;
        return new Response(
          JSON.stringify({ ok: true, result: { document: { file_id: "F1", file_size: 3 } } }),
        );
      }
      return new Response("{}");
    }) as unknown as typeof fetch;

    const be = new TelegramBackend("T", "123", kv(), "", f);
    await be.put(new Uint8Array([1]), "x.bin", 0);
    expect((captured as FormData).get("message_thread_id")).toBeNull();
  });
});
