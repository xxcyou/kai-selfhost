# Telegram 存储配置

同步正文存在 Telegram 云盘里——免费、无限容量、单文件 20MB。
本项目的做法是**分片 + 每用户一个话题**，把 20MB 限制和隔离问题都解决掉。

---

## 1. 创建 bot

1. Telegram 里搜 **@BotFather**
2. `/newbot` → 起名 → 拿到 token，形如 `123456789:AAH...`
3. 记下 token，这就是 `TG_BOT_TOKEN`

```bash
printf '%s' '<token>' | npx wrangler secret put TG_BOT_TOKEN
```

验证 token：

```bash
curl "https://api.telegram.org/bot<token>/getMe"
# {"ok":true,"result":{"id":123456789,"is_bot":true,...}}
```

---

## 2. 创建存储群（论坛型）

**为什么用论坛群**：Bot API **没有** `createChat` / `createChannel`——
机器人**无法**创建群或频道（实测返回 404）。但论坛型超级群里，
有 `can_manage_topics` 权限的 bot 可以 `createForumTopic`，
从而实现"每用户一个话题"的自动隔离。

### 步骤

1. 新建一个**超级群**（Supergroup，不是普通群）
2. 群设置 → **Topics（话题）** → 开启
3. 把 bot 拉进群
4. 群设置 → 管理员 → 添加 bot → **勾选「管理话题 / Manage Topics」**
5. 获取群 id：

```bash
# 给群里发一条消息，然后
curl "https://api.telegram.org/bot<token>/getUpdates" | grep -o '"chat":{"id":-[0-9]*'
```

群 id 形如 `-1001234567890`，这就是 `TG_CHAT_ID`。

```bash
printf '%s' '-1001234567890' | npx wrangler secret put TG_CHAT_ID
```

### 验证配置

部署后访问：

```bash
curl https://你的域名/api/kai/storage/probe
```

期望：

```json
{
  "isForum": true,
  "isAdmin": true,
  "canManageTopics": true,
  "canCreateTopic": true,
  "note": "论坛型群 + 有权限：可为每个用户自动建话题"
}
```

若 `canManageTopics: false`，说明第 4 步没勾「管理话题」。
若 `isForum: false`，说明群没开 Topics。

---

## 3. 数据怎么存

```
用户同步一个 70KB 的会话分块
  ↓
Worker 判断 > INLINE_MAX_BYTES(64KB)
  ↓
resolveSlot(userId) → 首次自动 createForumTopic("u-xxxx")
  ↓
sendDocument 上传到该话题（message_thread_id）
  ↓
D1 只记 manifest：{key, rev, size, sha256, chunks:[{file_id,size,sha256}]}
```

- **小对象（≤64KB）**：直接存 D1 的 `inline_json` 字段，不碰 Telegram
- **大对象（>64KB）**：分片 8MB 一片上传 Telegram，D1 只记 `file_id`

群里看起来是这样：

```
你的群（论坛型）
├─ 📁 u-d3728bc6ae9e8131   ← 用户 A 的所有同步数据
├─ 📁 u-922ba3bfb82746f1   ← 用户 B 的所有同步数据
└─ General
```

---

## 4. 20MB 限制怎么处理

Telegram bot API 上传/下载都是 **20MB 硬限**。

本项目的处理：

| 环节 | 做法 |
|---|---|
| 分片大小 | 默认 8MB（`CHUNK_BYTES`），留足 multipart 开销余量 |
| 单个用户大备份 | 65MB 的备份 = 9 片，每片独立文件 |
| 下载 | 客户端按 manifest 的 `url_template` 逐片拉取，拼回原样 |
| 校验 | 每片 + 整体都有 sha256 |

**不要**把分片调到 16MB——Telegram 对 multipart 有额外开销，实测偶尔超限。

---

## 5. 反代（一般不需要）

**默认直连。** 实测 Cloudflare 边缘节点访问 `api.telegram.org` 正常，
上传 70KB 耗时 3.7 秒。

如果你确实遇到边缘连不上（罕见），Worker 内置了 `/tg/*` 反代路由：

```toml
# wrangler.toml
TG_PROXY = "https://你的域名.com/tg"
```

之后请求变成：

```
https://你的域名.com/tg/https://api.telegram.org/bot<token>/sendDocument
```

Worker 剥掉 `/tg` 前缀后透传，**只允许 `api.telegram.org`**（防 SSRF）。

### 为什么不用第三方反代服务

| 问题 | 说明 |
|---|---|
| **token 泄露** | 第三方能看到路径里的 bot token，等于把存储桶钥匙交出去 |
| **单点** | 对方服务挂了/限流了，你的同步跟着瘫 |
| **合规** | 用户数据经过未知第三方 |

用自己的 Worker 域名，只有一个地址，数据不出你的控制范围。

---

## 6. file_path 缓存

Telegram 的 `getFile` 返回的 `file_path` 约 **1 小时过期**，
且 `getFile` 有全局速率限制（无官方文档，实测约 20-30 次/秒）。

处理：`file_path` 缓存到 KV，TTL 50 分钟。

```typescript
const cached = await kv.get(`tgpath:${fileId}`);
if (cached) return cached;
// ... getFile ...
await kv.put(cacheKey, url, { expirationTtl: 3000 });  // 50 分钟
```

这样同一个分片第二次拉取不会再调 `getFile`。

---

## 7. 容量上限

| 项 | 上限 | 说明 |
|---|---|---|
| 每群话题数 | **1,000,000** | [Telegram Limits](https://limits.tginfo.me/en) |
| 话题标题长度 | 128 字符 | |
| 群内可见消息 | 1,000,000 条 | **这才是真瓶颈** |
| 单文件 | 20 MB（bot API） | |

**消息数估算**：1 个用户 65MB 备份 ≈ 9 个分片 = 9 条消息。
100 万条 ÷ 9 ≈ **11 万用户的全量备份**。

超出后最老的消息会被清掉，对应的 `file_id` 失效（manifest 里的引用变死链）。

---

## 8. 不用 Telegram 也能跑

不配 `TG_BOT_TOKEN` / `TG_CHAT_ID` 时：

- `/health` 返回 `telegram: false`
- **小对象（≤64KB）同步正常**（存 D1）
- 大对象返回 `503` 并提示"对象过大且未配置外部存储"

适合只想同步 MCP 配置、技能、笔记这类小文件的场景。

---

## 9. 隐私说明

- Telegram 云盘**不是端到端加密**，服务端能看到文件内容
- 所有用户的数据在你自己的群里（不是第三方）
- 如果介意，可以：
  - 调小 `INLINE_MAX_BYTES` 让更多数据留 D1（但 D1 只有 5GB）
  - 或在客户端加一层加密（本项目未实现）

部署时请在隐私政策里写明"同步数据存储在 Telegram"。
