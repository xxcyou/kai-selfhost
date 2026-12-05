/**
 * 每用户存储位置解析（Telegram 话题隔离）。
 *
 * 背景：Bot API **没有** createChat/createChannel —— 机器人无法建群/建频道。
 * 但论坛型超级群（supergroup + is_forum）里，有 can_manage_topics 权限的 bot
 * 可以 createForumTopic，从而实现"每用户一个话题"的自动隔离。
 *
 * 一次性配置（不是每用户）：
 *   1. 建一个超级群 → 开启 Topics
 *   2. 拉 bot 进群 → 设为管理员 → **勾选 Manage Topics**
 *   3. TG_CHAT_ID = 该群 id（-100...）
 *
 * 自愈：thread_id=0 且上次失败时，下次请求会重试（最多 MAX_RETRY 次），
 * 所以"事后补权限"不需要手动清表。
 */

import type { Env, UserStorageRow } from "./types";

/** 失败后最多重试几次（每次请求都会重试，直到达到上限）。 */
const MAX_RETRY = 5;

export interface StorageSlot {
  chatId: string;
  threadId: number;
  /** 是否使用了话题隔离 */
  isolated: boolean;
  /** 失败原因（诊断用） */
  note: string;
}

async function readSlot(env: Env, userId: string): Promise<UserStorageRow | null> {
  return env.DB.prepare(`SELECT * FROM user_storage WHERE user_id = ?`)
    .bind(userId)
    .first<UserStorageRow>();
}

/** note 里记录的失败次数，形如 `topic-create-failed#3` */
function failCount(note: string): number {
  const m = /#(\d+)$/.exec(note || "");
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * 取（或首次创建）用户的存储位置。幂等，失败可自愈。
 */
export async function resolveSlot(env: Env, userId: string): Promise<StorageSlot> {
  const baseChat = env.TG_CHAT_ID || "";
  if (!baseChat) {
    return { chatId: "", threadId: 0, isolated: false, note: "no-chat" };
  }
  // 先读缓存：已有可用 topic 时，任何后端都直接复用
  const cached = await readSlot(env, userId);
  if (cached && cached.thread_id > 0) {
    return {
      chatId: cached.chat_id || baseChat,
      threadId: cached.thread_id,
      isolated: true,
      note: cached.note,
    };
  }

  // 已有失败记录且达到重试上限 → 不再重试，直接用单 chat
  if (cached && failCount(cached.note) >= MAX_RETRY) {
    return { chatId: baseChat, threadId: 0, isolated: false, note: cached.note };
  }

  // 测试/无 Telegram 后端：跳过探测（否则会真去连 api.telegram.org）
  if (env.STORAGE_BACKEND === "mock" || !env.TG_BOT_TOKEN) {
    return { chatId: baseChat, threadId: 0, isolated: false, note: "backend-mock" };
  }


  let threadId = 0;
  let note = "";
  try {
    const { TelegramBackend } = await import("./storage");
    const be = new TelegramBackend(
      env.TG_BOT_TOKEN || "",
      baseChat,
      env.KV,
      env.TG_PROXY || "",
    );

    const forum = await be.isForum();
    if (!forum) {
      note = "not-a-forum";
    } else {
      const rights = await be.botRights();
      if (!rights.canManageTopics) {
        note = rights.isAdmin ? "no-manage-topics-right" : "not-admin";
      } else {
        threadId = await be.createTopic(`u-${userId.slice(0, 24)}`);
        note = threadId > 0 ? "forum-topic" : "topic-create-failed";
      }
    }
  } catch (e: any) {
    note = `error:${String(e?.message || e).slice(0, 50)}`;
  }

  if (threadId === 0) {
    const prev = cached ? failCount(cached.note) : 0;
    note = `${note}#${prev + 1}`;
  }

  await env.DB.prepare(
    `INSERT INTO user_storage (user_id, chat_id, thread_id, created_at, note)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       chat_id = excluded.chat_id, thread_id = excluded.thread_id, note = excluded.note`,
  )
    .bind(userId, baseChat, threadId, Date.now(), note)
    .run();

  return { chatId: baseChat, threadId, isolated: threadId > 0, note };
}

/** 诊断：返回真实能力（forum + bot 权限 + 能否建话题）。 */
export async function probeIsolation(env: Env): Promise<{
  chatId: string;
  isForum: boolean;
  isAdmin: boolean;
  canManageTopics: boolean;
  canCreateTopic: boolean;
  note: string;
}> {
  const chatId = env.TG_CHAT_ID || "";
  if (!chatId) {
    return {
      chatId: "",
      isForum: false,
      isAdmin: false,
      canManageTopics: false,
      canCreateTopic: false,
      note: "TG_CHAT_ID 未配置",
    };
  }
  // 测试环境不探测（避免真连 Telegram 卡 5s）
  if (env.STORAGE_BACKEND === "mock") {
    return {
      chatId,
      isForum: false,
      isAdmin: false,
      canManageTopics: false,
      canCreateTopic: false,
      note: "测试环境（STORAGE_BACKEND=mock），跳过真实探测",
    };
  }
  try {
    const { TelegramBackend } = await import("./storage");
    const be = new TelegramBackend(env.TG_BOT_TOKEN || "", chatId, env.KV, env.TG_PROXY || "");
    const forum = await be.isForum();
    const rights = await be.botRights();
    const can = forum && rights.canManageTopics;

    let note: string;
    if (!forum) note = "非论坛型：所有用户共用一个 chat（D1 层仍按 user_id 隔离）";
    else if (!rights.isAdmin) note = "bot 不是管理员：请设为管理员";
    else if (!rights.canManageTopics) note = "缺少「管理话题」权限：群设置 → 管理员 → 勾选 Manage Topics";
    else note = "论坛型群 + 有权限：可为每个用户自动建话题";

    return {
      chatId,
      isForum: forum,
      isAdmin: rights.isAdmin,
      canManageTopics: rights.canManageTopics,
      canCreateTopic: can,
      note,
    };
  } catch (e: any) {
    return {
      chatId,
      isForum: false,
      isAdmin: false,
      canManageTopics: false,
      canCreateTopic: false,
      note: `探测失败：${String(e?.message || e).slice(0, 80)}`,
    };
  }
}
