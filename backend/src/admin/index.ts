/**
 * 管理后台路由聚合。
 */

import type { Env } from "../types";
import { fail, json } from "../http";
import { handleAdminLogin, handleAdminLogout, requireAdmin, requireWriter, audit } from "./core";
import { handleOverview, handleTrend, handleAudit, handleErrors } from "./stats";
import { handleReportError, handleErrorsList, handleErrorsDelete } from "./errors";
import {
  handleAdminsList, handleAdminsCreate, handleAdminPassword,
  handleAdminDisable, handleAdminDelete, handleAdminUserLogin,
} from "./admins";
import { runCron } from "./cron";
import {
  handleUserBan,
  handleUserDetail,
  handleUserExport,
  handleUserKick,
  handleUserMembership,
  handleUserNote,
  handleUserResetTopic,
  handleUserSessions,
  handleUserSync,
  handleUserSyncDelete,
  handleUsers,
} from "./users";
import {
  handleBatchDelete,
  handleCodeDelete,
  handleCodeDisable,
  handleCodesExport,
  handleCodesGenerate,
  handleCodesList,
} from "./codes";
import {
  handleAdminSessionKill,
  handleAdminSessions,
  handleAnnouncements,
  handleMaintenance,
  handleOrphans,
  handleOrphansPurge,
  handleSettingsGet,
  handleSettingsPut,
  handleSystem,
} from "./system";

/**
 * 入口：所有 /api/admin/* 路由。
 * @returns Response 或 null（未匹配）
 */
export async function routeAdmin(env: Env, req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method.toUpperCase();

  // 登录/登出
  if (path === "/api/admin/login" && method === "POST") return handleAdminLogin(env, req);
  if (path === "/api/admin/logout" && method === "POST") return handleAdminLogout(env, req);

  // 多管理员登录
  if (path === "/api/admin/admins/login" && method === "POST") return handleAdminUserLogin(env, req);

  // 概览 / 趋势 / 审计 / 错误
  if (path === "/api/admin/overview" && method === "GET") return handleOverview(env, req);
  if (path === "/api/admin/stats/trend" && method === "GET") return handleTrend(env, req);
  if (path === "/api/admin/audit" && method === "GET") return handleAudit(env, req);
  if (path === "/api/admin/errors" && method === "GET") return handleErrorsList(env, req);
  if (path === "/api/admin/errors" && method === "DELETE") return handleErrorsDelete(env, req);

  // 系统
  if (path === "/api/admin/system" && method === "GET") return handleSystem(env, req);
  if (path === "/api/admin/settings" && method === "GET") return handleSettingsGet(env, req);
  if (path === "/api/admin/settings" && method === "PUT") return handleSettingsPut(env, req);
  if (path === "/api/admin/maintenance" && method === "POST") return handleMaintenance(env, req);
  if (path === "/api/admin/storage/orphans" && method === "GET") return handleOrphans(env, req);
  if (path === "/api/admin/storage/orphans" && method === "DELETE") return handleOrphansPurge(env, req);

  // 多管理员
  if (path === "/api/admin/admins" && method === "GET") return handleAdminsList(env, req);
  if (path === "/api/admin/admins" && method === "POST") return handleAdminsCreate(env, req);
  {
    const m = /^\/api\/admin\/admins\/([^/]+)(?:\/(password|disable))?$/.exec(path);
    if (m) {
      const aid = decodeURIComponent(m[1]);
      const sub = m[2] || "";
      if (!sub && method === "DELETE") return handleAdminDelete(env, req, aid);
      if (sub === "password" && method === "POST") return handleAdminPassword(env, req, aid);
      if (sub === "disable" && method === "POST") return handleAdminDisable(env, req, aid);
    }
  }

  // 手动触发定时任务
  if (path === "/api/admin/cron/run" && method === "POST") {
    const ctx = await requireWriter(env, req);
    if (ctx instanceof Response) return ctx;
    const r = await runCron(env);
    await audit(env, ctx, "cron.manual", "cron", "", JSON.stringify(r.tasks).slice(0, 200));
    return json(r);
  }

  // 云端提示词编辑
  if (path === "/api/admin/content/prompt_pack" && method === "PUT") {
    const { handleAdminPromptPut } = await import("../content");
    return handleAdminPromptPut(env, req);
  }

  // 公告
  if (path === "/api/admin/announcements") return handleAnnouncements(env, req);

  // 管理员会话
  if (path === "/api/admin/admin-sessions" && method === "GET") return handleAdminSessions(env, req);
  if (path === "/api/admin/admin-sessions" && method === "DELETE")
    return handleAdminSessionKill(env, req);

  // 兑换码
  if (path === "/api/admin/codes" && method === "GET") return handleCodesList(env, req);
  if (path === "/api/admin/codes" && method === "DELETE") return handleBatchDelete(env, req);
  if (path === "/api/admin/codes/generate" && method === "POST") return handleCodesGenerate(env, req);
  if (path === "/api/admin/codes/export" && method === "GET") return handleCodesExport(env, req);
  {
    const m = /^\/api\/admin\/codes\/([^/]+)\/(disable)$/.exec(path);
    if (m && method === "POST") return handleCodeDisable(env, req, decodeURIComponent(m[1]));
    const d = /^\/api\/admin\/codes\/([^/]+)$/.exec(path);
    if (d && method === "DELETE") return handleCodeDelete(env, req, decodeURIComponent(d[1]));
  }

  // 用户
  if (path === "/api/admin/users" && method === "GET") return handleUsers(env, req);
  {
    const m = /^\/api\/admin\/users\/([^/]+)(?:\/(sync|membership|ban|kick|note|reset-topic|export|sessions))?$/.exec(
      path,
    );
    if (m) {
      const uid = decodeURIComponent(m[1]);
      const sub = m[2] || "";
      if (!sub && method === "GET") return handleUserDetail(env, req, uid);
      if (sub === "sync" && method === "GET") return handleUserSync(env, req, uid);
      if (sub === "sync" && method === "DELETE") return handleUserSyncDelete(env, req, uid);
      if (sub === "membership" && method === "POST") return handleUserMembership(env, req, uid);
      if (sub === "ban" && method === "POST") return handleUserBan(env, req, uid);
      if (sub === "kick" && method === "POST") return handleUserKick(env, req, uid);
      if (sub === "note" && method === "POST") return handleUserNote(env, req, uid);
      if (sub === "reset-topic" && method === "POST") return handleUserResetTopic(env, req, uid);
      if (sub === "export" && method === "GET") return handleUserExport(env, req, uid);
      if (sub === "sessions" && method === "GET") return handleUserSessions(env, req, uid);
    }
  }

  if (path.startsWith("/api/admin/")) return fail("not_found", `未实现: ${method} ${path}`, 404);
  return null;
}
