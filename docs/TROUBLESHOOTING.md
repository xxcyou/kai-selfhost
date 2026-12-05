# 踩坑记录

都是真实遇到过的，按"症状 → 原因 → 解决"写。

---

## 1. 注册/登录返回 500，Workers 日志显示 exceededCpu

**症状**：`POST /api/kai/auth/register` 返回 Cloudflare 1101/1102 错误页，日志 `Exceeded CPU Time Limits`。

**原因**：免费版 Workers **CPU 上限 10ms/请求**。PBKDF2-SHA256 120,000 次要 **67ms**，直接把 Worker 杀掉。

实测（Workers 运行时）：

| 迭代次数 | 耗时 |
|---|---|
| 1,000 | 1 ms |
| 5,000 | 3 ms |
| 10,000 | 6 ms |
| 20,000 | 11 ms |
| 50,000 | 27 ms |
| 120,000 | **67 ms** |

**解决**：默认迭代降到 **6000**（≈3.5ms），用 **服务端 pepper** 补偿强度：

```typescript
// hash = PBKDF2(HMAC(password, pepper), salt, 6000)
const secret = pepper ? await hmacSha256Hex(password, pepper) : password;
```

pepper 存在 Worker Secret，不在 D1 里——库泄露但 pepper 不泄露时，攻击者仍无法离线爆破。

付费版（CPU 30s）可以调高：

```bash
printf '%s' '100000' | npx wrangler secret put PBKDF2_ITER
```

---

## 2. 同步响应验签失败，客户端报"非官方云"

**症状**：客户端 `syncPull` 抛 `NonOfficialCloudException`。

**原因**：`SYNC_PRIV_KEY_B64` 没配，或者客户端的 `-PkaiSyncPubKey` 与 Worker 私钥不是一对。

**解决**：

```bash
# 1. 确认 Worker 侧配了私钥
curl https://你的域名/health   # syncSigning 应为 true

# 2. 用私钥推导公钥，与客户端注入的对比
python3 -c "
import base64
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization
k=Ed25519PrivateKey.from_private_bytes(base64.b64decode('<私钥>'))
print(base64.b64encode(k.public_key().public_bytes(
    encoding=serialization.Encoding.Raw,
    format=serialization.PublicFormat.Raw)).decode())
"
```

两边必须完全一致。签名协议是 **V2**：`Ed25519(HMAC-SHA256(body, V2_KEY) 的 hex)`。

---

## 3. 发消息给 AI 报"网络错误"

**症状**：APP 里发消息失败，提示网络错误或"内容未就绪"。

**原因**：`/api/kai/content/prompt_pack` 返回了**空的 `base_rules`**。

客户端的门禁逻辑：

```kotlin
// PromptGateState.ready
cloudRulesUsable -> true          // 云端正文可用才放行
else -> !serverConfigured         // 配了后端但正文为空 → false（拦住）
```

配了后端（`serverConfigured=true`）但 `base_rules=""` → 门禁 false → 发送被拦。

**解决**：后端必须下发非空的 `base_rules`（≤80000 字符），且 `/me` 的
`prompt_pack_version` 要 > 客户端缓存版本（否则客户端不会去拉）。

```bash
curl https://你的域名/api/kai/content/prompt_pack -H "Authorization: Bearer <token>"
# 检查 base_rules 长度 > 200，version >= 1
```

---

## 4. 点"同步"没反应，云端没数据

**症状**：APP 显示同步成功或无事发生，但 D1 里没有数据。

**原因**：客户端四个同步开关**默认全是 `false`**（隐私红线，代码注释写明"用户明确要求不打开就不上传"）。

**解决**：APP → 我的 → 数据与同步 → 打开「对话历史」等开关，再点「立即同步」。

---

## 5. 同步成功但 `user_storage` 里没有话题记录

**症状**：`sync_manifests` 有数据，但 `user_storage` 表是空的。

**原因**：这是**设计如此**。只有超过 `INLINE_MAX_BYTES`（默认 64KB）的对象才会触发
`resolveSlot()` 去建话题。小对象（123 字节的 MCP 配置）直接存 D1 的 `inline_json`。

**解决**：不需要解决。想验证话题路径，推一个 >64KB 的对象：

```bash
# 见 scripts/smoke-blob.sh
```

---

## 6. 单测编译报 "Permission denied"（中文类名）

**症状**：

```
e: error while writing .../StopPolicyTest$真实协程在边界退出时抛出的是取消异常$1.class (Permission denied)
```

**原因**：`LANG` 为空 → JVM 用 `ANSI_X3.4-1968`（ASCII）编码 → 中文类名被转成 `?` → 路径非法。

```bash
java -XshowSettings:properties -version 2>&1 | grep jnu
# sun.jnu.encoding = ANSI_X3.4-1968   ← 问题在这
```

**解决**：

```bash
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
```

`touch` 能创建同名文件但 Java 写不进去，就是这个症状——**不是文件系统权限问题**。

---

## 7. `*.workers.dev` 国内不可达

**症状**：手机/国内网络访问 `https://xxx.workers.dev` 超时（实测 25 秒）。

**原因**：`workers.dev` 域名在国内被阻断。

**解决**：绑自定义域名（见 [DEPLOY.md](DEPLOY.md) 第 8 步）。

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/domains" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"zone_id\":\"$ZONE\",\"hostname\":\"kai.你的域名.com\",\"service\":\"kai-backend\",\"environment\":\"production\"}"
```

注意用 **PUT**，用 POST 会返回 `10405 Method not allowed`。

---

## 8. Telegram 建话题报 "not enough rights"

**症状**：`createForumTopic` 返回 `400 Bad Request: not enough rights to create a topic`。

**原因**：bot 是管理员，但没勾「管理话题」。

```bash
# 查实际权限
curl "https://api.telegram.org/bot<token>/getChatMember?chat_id=<群id>&user_id=<botid>"
# "can_manage_topics": false   ← 问题在这
```

**解决**：群设置 → 管理员 → bot → 勾选 **Manage Topics**。

代码有自愈：`thread_id=0` 且失败次数 < 5 时，下次请求会重试。勾完权限不用清表。

---

## 9. `this.fetchImpl(...)` 抛 "Illegal invocation"

**症状**：

```
TypeError: Illegal invocation: function called with incorrect `this` reference
```

**原因**：Workers 里把全局 `fetch` 当对象方法调用（`this.fetchImpl(...)`），`this` 绑到了实例上。

**解决**：

```typescript
constructor(..., fetchImpl: typeof fetch = fetch) {
  this.fetchImpl = fetchImpl.bind(globalThis);   // 必须 bind
}
```

已有回归测试覆盖（`test/telegram.test.ts` 里用普通函数模拟原生 fetch 的 this 敏感性）。

---

## 10. MCP 服务报 "blocked by DNS rebinding protection"

**症状**：用 IP 访问本地 MCP 服务返回 `403 Forbidden: blocked by DNS rebinding protection`。

**原因**：服务端校验 `Host` 头，只允许 localhost/127.0.0.1。

**解决**：

```bash
curl http://192.168.1.10:8787/mcp -H "Host: localhost:8787" ...
```

调试脚本用这个绕过（仅本地开发，不要在生产环境这么干）。

---

## 11. 大对象同步返回 503

**症状**：`/api/kai/sync/push` 返回 `503 quota_exceeded`，消息"对象过大且未配置外部存储"。

**原因**：对象超过 `INLINE_MAX_BYTES`，但没配 Telegram。

**解决**：配 `TG_BOT_TOKEN` + `TG_CHAT_ID`，或者把对象压到 64KB 以内。

---

## 12. 兑换码兑换后会员没生效

**症状**：`/api/kai/ent/redeem` 返回成功，但 `/ent/snapshot` 还是 free。

**原因**：客户端有权益快照缓存（TTL 300 秒），需要等下一次心跳。

**解决**：等 5 分钟，或杀掉 APP 重开。

服务端确认：

```bash
npx wrangler d1 execute kai --remote \
  --command "SELECT * FROM memberships WHERE user_id='<uid>'"
```

---

## 13. 定时任务没跑

**症状**：`audit_logs` 里没有 `cron.run` 记录。

**原因**：`wrangler.toml` 里没配 `[triggers]`，或者部署时没生效。

**解决**：

```bash
npx wrangler deploy
# 输出里应该有 "schedule: 0 3 * * *"
```

手动验证：后台「系统 → 执行全部定时任务」，或

```bash
curl -X POST https://你的域名/api/admin/cron/run \
  -H "Authorization: Bearer <ADMIN_TOKEN>" -H "Content-Type: application/json" -d '{}'
```

---

## 14. 管理后台移动端显示错乱

**症状**：手机上打开 `/admin` 只有"概览"，导航没了；或表格撑破屏幕。

**原因**：早期 CSS 在 `max-width:820px` 时 `display:none` 了侧边栏。

**解决**：已修复（窄屏改顶部横向导航 + 表格转卡片）。如果还看到旧版，强刷：

```
Cache-Control: no-store 已加到 /admin 路由
```

---

## 15. 找不到 `wrangler.toml`

**原因**：仓库里只有 `wrangler.toml.example`（避免泄露真实资源 ID）。

**解决**：

```bash
cp wrangler.toml.example wrangler.toml
# 填入自己的 D1 / KV ID
```
