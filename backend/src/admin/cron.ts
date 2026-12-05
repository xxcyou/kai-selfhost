/**
 * 定时任务（Cron Trigger 调用）。
 *
 * 每次运行：清理过期数据 → 记录每日快照。
 * 设计：幂等、可重入、失败不抛（只记日志），避免一次失败影响后续。
 */

import type { Env } from "../types";

export interface CronResult {
  ok: boolean;
  tasks: Record<string, number>;
  ts: string;
}

export async function runCron(env: Env): Promise<CronResult> {
  const now = Date.now();
  const tasks: Record<string, number> = {};

  const run = async (name: string, sql: string, ...binds: any[]) => {
    try {
      const r = await env.DB.prepare(sql).bind(...binds).run();
      tasks[name] = (r.meta as any)?.changes ?? 0;
    } catch {
      tasks[name] = -1;
    }
  };

  // 1) 过期上传（1 小时）
  await run("purge_uploads", `DELETE FROM uploads WHERE created_at < ?`, now - 3600_000);
  // 2) 过期管理会话
  await run("purge_admin_sessions", `DELETE FROM admin_sessions WHERE expires_at < ?`, now);
  // 3) 限流窗口（1 天）
  await run("purge_rate_limits", `DELETE FROM rate_limits WHERE window_start < ?`, now - 86400_000);
  // 4) 审计日志保留 90 天
  await run("purge_audit", `DELETE FROM audit_logs WHERE ts < ?`, now - 90 * 86400_000);
  // 5) 登录历史保留 90 天
  await run("purge_login_history", `DELETE FROM login_history WHERE ts < ?`, now - 90 * 86400_000);
  // 6) 错误上报保留 30 天
  await run("purge_errors", `DELETE FROM error_reports WHERE ts < ?`, now - 30 * 86400_000);
  // 7) 孤儿同步数据
  await run(
    "purge_orphans",
    `DELETE FROM sync_manifests WHERE user_id NOT IN (SELECT id FROM users)`,
  );
  // 8) 过期兑换码（码本身过期且未使用）
  await run(
    "purge_codes",
    `DELETE FROM redeem_codes WHERE expires_at > 0 AND expires_at < ? AND used_count = 0`,
    now,
  );

  // 9) 每日快照
  try {
    const day = new Date().toISOString().slice(0, 10);
    const u = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<any>();
    const p = await env.DB.prepare(`SELECT COUNT(*) AS n FROM memberships WHERE plan='pro'`).first<any>();
    const s = await env.DB.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total_size),0) AS b FROM sync_manifests WHERE deleted=0`,
    ).first<any>();
    await env.DB.prepare(
      `INSERT INTO daily_stats (day, users_new, users_total, pro_total, sync_items, sync_bytes, runs, updated_at)
       VALUES (?,?,?,?,?,?,0,?)
       ON CONFLICT(day) DO UPDATE SET users_total=excluded.users_total, pro_total=excluded.pro_total,
         sync_items=excluded.sync_items, sync_bytes=excluded.sync_bytes, updated_at=excluded.updated_at`,
    )
      .bind(day, 0, Number(u?.n ?? 0), Number(p?.n ?? 0), Number(s?.n ?? 0), Number(s?.b ?? 0), now)
      .run();
    tasks.snapshot = 1;
  } catch {
    tasks.snapshot = -1;
  }

  // 记录本次运行
  try {
    await env.DB.prepare(
      `INSERT INTO audit_logs (ts, actor, action, target_type, target_id, detail, ip)
       VALUES (?,?,?,?,?,?,?)`,
    )
      .bind(now, "cron", "cron.run", "cron", "", JSON.stringify(tasks).slice(0, 300), "")
      .run();
  } catch {
    /* ignore */
  }

  return { ok: true, tasks, ts: new Date().toISOString() };
}
