/**
 * KAI 自建后端 · 路由入口。
 *
 * 设计约束：
 *  C1 平台不持有用户 GitHub token —— 代码里没有该字段
 *  C2 平台不调用 api.github.com —— 本文件不含该出网
 *  C5 客户端只认一个 host —— 所有路由同源
 */

import type { Env } from "./types";
import { fail, json } from "./http";
import {
  handleActivity,
  handleAgree,
  handleChangePassword,
  handleDeviceRegister,
  handleLogin,
  handleLogoutAll,
  handleMe,
  handleRefresh,
  handleRegister,
} from "./auth";
import {
  handleCheck,
  handleEntEvent,
  handleEntToken,
  handleMembership,
  handleRedeem,
  handleSnapshot,
} from "./ent";
import {
  handleBlob,
  handleBlocks,
  handleConversations,
  handleDelete,
  handlePull,
  handlePush,
} from "./sync";
import {
  handleCloudConfig,
  handleTicket,
  handleUploadCreate,
  handleUploadGet,
  handleUploadPut,
  handleUsageGet,
  handleUsagePut,
} from "./cloud";
import { handleArtifact, handleHealth, handleSyncChunk, handleTelegramProxy } from "./proxy";
import { routeAdmin } from "./admin/index";
import {
  handlePromptPack, handleSkillsManifest, handleMcpPresets,
  handleAssets, handleGuidePack,
} from "./content";

export default {
  /** Cron Trigger 入口（wrangler.toml 的 [triggers] 调用）。 */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const { runCron } = await import("./admin/cron");
    ctx.waitUntil(runCron(env).then(() => {}).catch(() => {}));
  },

  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();

    try {
      // ---------- 健康检查 ----------
      if (path === "/health") return handleHealth(env);

      // ---------- 账号 ----------
      if (path === "/api/collections/users/auth-with-password" && method === "POST")
        return handleLogin(env, req);
      if (path === "/api/collections/users/auth-refresh" && method === "POST")
        return handleRefresh(env, req);
      if (path === "/api/kai/auth/register" && method === "POST") return handleRegister(env, req);
      if (path === "/api/kai/auth/agree" && method === "POST") return handleAgree(env, req);
      if (path === "/api/kai/auth/password" && method === "POST")
        return handleChangePassword(env, req);
      if (path === "/api/kai/auth/logout-all" && method === "POST") return handleLogoutAll(env, req);
      if (path === "/api/kai/me" && method === "GET") return handleMe(env, req);
      if (path === "/api/kai/activity" && method === "POST") return handleActivity(env, req);
      if (path === "/api/kai/devices/register" && method === "POST")
        return handleDeviceRegister(env, req);

      // ---------- 权益 ----------
      if (path === "/api/kai/ent/snapshot" && method === "GET") return handleSnapshot(env, req);
      if (path === "/api/kai/ent/membership" && method === "GET") return handleMembership(env, req);
      if (path === "/api/kai/ent/check" && method === "POST") return handleCheck(env, req);
      if (path === "/api/kai/ent/token" && method === "POST") return handleEntToken(env, req);
      if (path === "/api/kai/ent/redeem" && method === "POST") return handleRedeem(env, req);
      if (path === "/api/kai/ent/event" && method === "POST") return handleEntEvent(env, req);

      // ---------- 云同步 ----------
      if (path === "/api/kai/sync/pull" && method === "GET") return handlePull(env, req);
      if (path === "/api/kai/sync/push" && method === "POST") return handlePush(env, req);
      if (path === "/api/kai/sync/delete" && method === "POST") return handleDelete(env, req);
      if (path === "/api/kai/sync/blob" && method === "POST") return handleBlob(env, req);
      if (path === "/api/kai/sync/blocks" && (method === "GET" || method === "POST"))
        return handleBlocks(env, req);
      if (path === "/api/kai/sync/conversations" && method === "POST")
        return handleConversations(env, req);

      // ---------- 云端环境 ----------
      if (path === "/api/kai/cloud/config" && method === "GET") return handleCloudConfig(env, req);
      if (path === "/api/kai/cloud/ticket" && method === "GET") return handleTicket(env, req);
      if (path === "/api/kai/cloud/upload" && method === "POST") return handleUploadCreate(env, req);
      if (path.startsWith("/api/kai/cloud/jobs")) {
        // 客户端旧路径：本后端不接管任务（任务在 APP 侧直连 GitHub）
        return fail("feature_required", "云端任务由 APP 直连 GitHub 执行；平台只提供 ticket/upload", 501);
      }

      // ---------- 用量 ----------
      if (path === "/api/kai/usage" && method === "GET") return handleUsageGet(env, req);
      if (path === "/api/kai/usage" && method === "PUT") return handleUsagePut(env, req);

      // 客户端错误上报
      if (path === "/api/kai/errors" && method === "POST") {
        const { handleReportError } = await import("./admin/errors");
        return handleReportError(env, req);
      }

      // ---------- 运营 ----------
      // 管理后台页面（静态资源）
      if ((path === "/admin" || path === "/admin/") && env.ASSETS) {
        const r = await env.ASSETS.fetch(new Request(new URL("/admin.html", url), req));
        const h = new Headers(r.headers);
        h.set("Cache-Control", "no-store, must-revalidate");
        return new Response(r.body, { status: r.status, headers: h });
      }

      // ---------- 管理后台 ----------
      if (path === "/api/admin" || path === "/api/admin/") {
        if (env.ASSETS) {
          const r = await env.ASSETS.fetch(new Request(new URL("/admin.html", url), req));
          const h = new Headers(r.headers);
          // 后台页面随发版变化，禁用缓存避免用户看到旧版
          h.set("Cache-Control", "no-store, must-revalidate");
          return new Response(r.body, { status: r.status, headers: h });
        }
      }
      {
        const r = await routeAdmin(env, req);
        if (r) return r;
      }

      if (path === "/api/kai/storage/probe" && method === "GET") {
        const { probeIsolation } = await import("./slots");
        return json(await probeIsolation(env));
      }
      if (path === "/api/kai/config/public_flags")
        return json({ turnstile: false, register: true, update_check: false });
      if (path === "/api/kai/config/community") return json({ qq: "", tg: "", url: "" });
      if (path === "/api/kai/update")
        return json({ has_update: false, latest: { versionCode: 1, versionName: "1.0.0" } });
      if (path.startsWith("/api/kai/legal/")) {
        const key = decodeURIComponent(path.slice("/api/kai/legal/".length));
        const texts: Record<string, string> = {
          user_agreement: "用户协议（自建部署示例）\n\n本服务为自建部署。",
          privacy_policy: "隐私政策（自建部署示例）\n\n服务端仅保存账号与同步元数据。",
        };
        const t = texts[key];
        if (!t) return fail("not_found", "没有该文档", 404);
        return json({ key, version: env.AGREEMENT_VERSION, content: t });
      }
      if (path === "/api/kai/content/prompt_pack") return handlePromptPack(env, req);
      if (path === "/api/kai/content/skills/manifest") return handleSkillsManifest(env, req);
      if (path === "/api/kai/content/mcp_presets") return handleMcpPresets(env, req);
      if (path.startsWith("/api/kai/content/assets/")) return handleAssets(env, req);
      if (path === "/api/kai/content/guide_pack") return handleGuidePack(env, req);

      // ---------- 流式透传 ----------
      // 内置 Telegram 反代（可选；TG_PROXY 指向自己的 /tg 时生效）
      if (path === "/tg" || path.startsWith("/tg/")) return handleTelegramProxy(env, req);

      if (path === "/dl/artifact" && method === "GET") return handleArtifact(env, req);
      if (path === "/dl/sync" && method === "GET") return handleSyncChunk(env, req);
      if (path.startsWith("/dl/upload/")) {
        const id = path.slice("/dl/upload/".length);
        if (method === "PUT") return handleUploadPut(env, req, id);
        if (method === "GET") {
          const isGet = url.searchParams.get("get") === "1";
          if (!isGet) return fail("validation_values_mismatch", "缺少 get=1", 400);
          return handleUploadGet(env, req, id);
        }
      }

      return fail("not_found", `未实现: ${method} ${path}`, 404);
    } catch (e: any) {
      const msg = e?.message || String(e);
      // 不把内部堆栈暴露给客户端
      return json({ code: "internal", message: "服务器内部错误" }, 500, {
        "X-KAI-Err": msg.slice(0, 120),
      });
    }
  },
};
