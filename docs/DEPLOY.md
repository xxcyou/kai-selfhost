# 部署手册

从零到可用，约 15 分钟。

---

## 0. 前置

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **22.x** | 24 与 vitest-pool-workers 不兼容 |
| Cloudflare 账号 | 免费版即可 | |
| Telegram bot | 一个 token + 一个群 | 见 [TELEGRAM.md](TELEGRAM.md) |
| 域名（可选） | 接入 Cloudflare | `*.workers.dev` 国内不可达，见第 8 步 |

```bash
git clone <本仓库>
cd backend
npm install
```

---

## 1. 登录 Cloudflare

```bash
npx wrangler login
# 或在 CI 里用
export CLOUDFLARE_API_TOKEN=<你的 API Token>
```

Token 权限需要：`Workers Scripts:Edit`、`D1:Edit`、`KV Storage:Edit`、`Account Settings:Read`。

---

## 2. 创建 D1 与 KV

```bash
npx wrangler d1 create kai
# → database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"

npx wrangler kv namespace create KV
# → id = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

```bash
cp wrangler.toml.example wrangler.toml
```

把上面两个 ID 填进 `wrangler.toml`：

```toml
[[d1_databases]]
binding = "DB"
database_name = "kai"
database_id = "你的 database_id"

[[kv_namespaces]]
binding = "KV"
id = "你的 KV id"
```

---

## 3. 建表

三份 schema 依次执行（幂等，可重复跑）：

```bash
npx wrangler d1 execute kai --file=schema.sql    --remote
npx wrangler d1 execute kai --file=schema_v2.sql --remote
npx wrangler d1 execute kai --file=schema_v3.sql --remote
```

> `schema_v3.sql` 里有一条 `ALTER TABLE admin_sessions ADD COLUMN role ...`。
> 重复执行会报 "duplicate column"，**忽略即可**（表结构已经是目标状态）。

确认：

```bash
npx wrangler d1 execute kai --remote --command "SELECT name FROM sqlite_master WHERE type='table'"
```

应该看到 11 张表：`users` `memberships` `sessions` `sync_manifests` `uploads`
`usage_reports` `rate_limits` `announcements` `user_storage` `admin_sessions`
`audit_logs` `redeem_codes` `settings` `login_history` `user_notes` `daily_stats` `error_reports` `admin_users`。

---

## 4. 生成 Ed25519 签名密钥

同步响应要签名，客户端用公钥验签（不配对会被判为"非官方云"拒收）。

```bash
python3 ../scripts/genkey.py
```

输出：

```
SYNC_PRIV_KEY_B64 = MC4CAQAwBQYDK2VwBCIEI...
SYNC_PUBKEY_B64   = <你的公钥>
```

- **私钥** → Worker Secret（下一步）
- **公钥** → 构建客户端时注入 `-PkaiSyncPubKey=<公钥>`

> 依赖 `cryptography`：`pip install cryptography`

---

## 5. 写入机密

```bash
# 私钥（上一步的输出）
printf '%s' '<SYNC_PRIV_KEY_B64>' | npx wrangler secret put SYNC_PRIV_KEY_B64

# 反代票据密钥（随机 32 字符）
printf '%s' "$(openssl rand -hex 16)" | npx wrangler secret put PROXY_KEY

# 密码 pepper（随机 32 字符）—— 库泄露时没有它无法离线爆破
printf '%s' "$(openssl rand -hex 16)" | npx wrangler secret put PW_PEPPER

# 管理后台主令牌
printf '%s' "$(openssl rand -hex 16)" | npx wrangler secret put ADMIN_TOKEN

# Telegram（见 TELEGRAM.md）
printf '%s' '<bot token>'  | npx wrangler secret put TG_BOT_TOKEN
printf '%s' '<chat id>'    | npx wrangler secret put TG_CHAT_ID
```

**记下 `ADMIN_TOKEN`**，管理后台登录要用。

### PBKDF2 迭代次数（重要）

免费版 Workers 的 **CPU 上限是 10ms/请求**。PBKDF2 120k 次要 67ms，会直接把 Worker 杀掉（500）。

默认已降到 6000 次（≈3.5ms）+ pepper 补偿强度。付费版（CPU 30s）可以调高：

```bash
printf '%s' '100000' | npx wrangler secret put PBKDF2_ITER
```

---

## 6. 部署

```bash
npx wrangler deploy
```

输出：

```
Deployed kai-backend triggers (1.2 sec)
  https://kai-backend.<你的子域>.workers.dev
  schedule: 0 3 * * *
```

---

## 7. 冒烟测试

```bash
BASE=https://kai-backend.<你的子域>.workers.dev ./scripts/smoke.sh
```

期望输出：

```
== health ==
{"ok":true,"features":{"telegram":true,"syncSigning":true,"proxyTicket":true}}
== register ==
{"ok":true,"id":"u_..."}
== login ==
token: xxxxxxxx...
== ent/snapshot (free) ==
{"plan":"free","features":{"cloud_sync":{"ok":false,"reason":"plan_required"},...}}
== sync (free → 期望 403) ==
HTTP 403
```

---

## 8. 绑自定义域名（**国内必需**）

`*.workers.dev` 在中国大陆**不可达**（实测超时 25 秒）。必须绑自己的域名。

### 方式 A：命令行

```bash
export CF_API_TOKEN=<你的 token>
export CF_ACCOUNT_ID=<账户 ID>
export CF_ZONE_ID=<域名 zone ID>

curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/workers/domains" \
  -H "Authorization: Bearer $CF_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"zone_id\":\"$CF_ZONE_ID\",\"hostname\":\"kai.你的域名.com\",\"service\":\"kai-backend\",\"environment\":\"production\"}"
```

> 注意是 **PUT** 不是 POST（POST 会返回 10405 Method not allowed）。

### 方式 B：控制台

Workers → 你的 Worker → Settings → Domains & Routes → Add Custom Domain

### 验证

```bash
curl https://kai.你的域名.com/health
# {"ok":true,...}
```

客户端 `KaiEndpointGuard` 只放行 **https + 443**，自定义域名必须走标准端口。

---

## 9. 开通会员

云同步和云端环境是会员功能。免费账号调用会返回 `403 plan_required`。

### 方式 A：直接改库

```bash
npx wrangler d1 execute kai --remote \
  --command "UPDATE memberships SET plan='pro', expires_at=0 WHERE user_id='<用户 id>'"
```

`expires_at = 0` 表示不限期。

### 方式 B：兑换码

管理后台 → 兑换码 → 生成 → 客户端「我的 → 会员」里输入。

格式 `KAI-XXXX-XXXX-XXXX`（已去掉易混字符 0/O/1/I）。

---

## 10. 客户端注入

```bash
cd kai-android
./gradlew assembleDebug \
  -PkaiServerBase=https://kai.你的域名.com \
  -PkaiSyncPubKey=<第 4 步的公钥>
```

验证注入：

```bash
grep KAI_SERVER_BASE app/build/generated/source/buildConfig/debug/com/mobileagent/BuildConfig.java
```

---

## 11. 管理后台

```
https://kai.你的域名.com/admin
```

登录用 `ADMIN_TOKEN`。8 个模块：概览、用户、兑换码、公告、审计、错误、管理员、系统。

首次建议做三件事：

1. **系统 → 记录今日快照**（建立基线）
2. **管理员 → 新增**（给自己建一个子账号，别一直用 root 令牌）
3. **系统 → 检查「话题隔离」**（应显示"已启用"）

---

## 12. 定时任务

`wrangler.toml` 里已配：

```toml
[triggers]
crons = ["0 3 * * *"]
```

每天 UTC 03:00 自动跑：

- 清理过期上传（1 小时）
- 清理过期管理会话
- 清理限流窗口（1 天）
- 清理 90 天前审计日志
- 清理 90 天前登录历史
- 清理 30 天前错误上报
- 清理孤儿同步数据
- 清理过期未使用兑换码
- 记录当日指标快照

手动触发：后台「系统 → 执行全部定时任务」。

---

## 13. 备份

D1 导出：

```bash
npx wrangler d1 export kai --remote --output backup-$(date +%F).sql
```

Telegram 里的同步正文不需要备份（`file_id` 存在 D1 的 manifest 里，D1 备份就够了）。

---

## 下一步

- [TELEGRAM.md](TELEGRAM.md) —— bot 创建与论坛群配置
- [API.md](API.md) —— 接口契约
- [TROUBLESHOOTING.md](TROUBLESHOOTING.md) —— 出问题先看这里
- [CLIENT.md](CLIENT.md) —— 客户端改动
