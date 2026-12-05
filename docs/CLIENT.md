# 客户端改动

本仓库是**后端**。客户端基于 [kai-android](https://github.com/kaiy-cb/kai-android)，
需要改的地方在这里说明，可直接复用的文件放在 `client-patch/`。

---

## 一、必改：外置分片同步

后端把超过 64KB 的对象外置到 Telegram，`syncPull` 返回：

```json
{
  "key": "conv_123/block_1",
  "rev": 3,
  "deleted": false,
  "content": null,
  "external": {
    "chunks": 2,
    "total_size": 12582912,
    "sha256": "abc...",
    "url_template": "/dl/sync?m=<uid|kind|key>&i={i}"
  }
}
```

### 1. `SyncItem` 加字段

```kotlin
data class ExternalRef(
    val chunks: Int,
    val totalSize: Long,
    val sha256: String,
    val urlTemplate: String,
)

data class SyncItem(
    val key: String,
    val rev: Int,
    val deleted: Boolean,
    val contentJson: String,
    val external: ExternalRef? = null,   // 非 null 表示正文外置
)
```

### 2. `syncPull` 解析并拉取

```kotlin
val extObj = o["external"] as? JsonObject
val external = extObj?.let {
    ExternalRef(
        chunks = (it["chunks"] as? JsonPrimitive)?.content?.toIntOrNull() ?: 0,
        totalSize = (it["total_size"] as? JsonPrimitive)?.content?.toLongOrNull() ?: 0L,
        sha256 = (it["sha256"] as? JsonPrimitive)?.content.orEmpty(),
        urlTemplate = (it["url_template"] as? JsonPrimitive)?.content.orEmpty(),
    )
}
var contentJson = if (external == null) decodeSyncContent(o["content"]) else ""
if (external != null && !deleted) {
    contentJson = fetchExternal(external).getOrElse { throw it }
}
```

### 3. 新增 `fetchExternal`

```kotlin
suspend fun fetchExternal(ref: ExternalRef): Result<String> = withContext(Dispatchers.IO) {
    try {
        val out = ByteArrayOutputStream(ref.totalSize.coerceAtLeast(1024L).toInt())
        for (i in 0 until ref.chunks) {
            val path = ref.urlTemplate.replace("{i}", i.toString())
            val url = if (path.startsWith("http")) path else activeBase + path
            syncHttp.newCall(Request.Builder().url(url).get().build()).execute().use { resp ->
                if (!resp.isSuccessful) throw IOException("分片 $i 下载失败 HTTP ${resp.code}")
                resp.body?.byteStream()?.use { it.copyTo(out) }
            }
        }
        val bytes = out.toByteArray()
        if (ref.sha256.isNotBlank()) {
            val hex = MessageDigest.getInstance("SHA-256").digest(bytes)
                .joinToString("") { "%02x".format(it) }
            if (!hex.equals(ref.sha256, ignoreCase = true)) {
                throw IOException("同步数据校验失败（sha256 不一致），已丢弃该条")
            }
        }
        Result.success(String(bytes, Charsets.UTF_8))
    } catch (t: Throwable) {
        Result.failure(IOException(friendly(t), t))
    }
}
```

### 4. 推送大对象走 `/sync/blob`

`CloudSync` 的推送循环前加分流：

```kotlin
val inlineLimit = 60 * 1024
val (bigItems, smallItems) = pending.partition {
    it.contentJson.toByteArray(Charsets.UTF_8).size > inlineLimit
}
for (b in bigItems) {
    val r = account.syncBlob(token, kind, b.key, b.rev, b.contentJson)
    if (r.isFailure) throw r.exceptionOrNull() ?: RuntimeException("blob upload failed")
    tracked[b.key] = CloudSyncRules.Tracked(
        r.getOrThrow(), CloudSyncRules.canonicalHash(kind, b.contentJson),
    )
    up++
}
pending.clear()
pending.addAll(smallItems)
// 原来的推送循环保持不变（含 409 冲突处理）
```

`syncBlob` 核心：

```kotlin
val bytes = contentJson.toByteArray(Charsets.UTF_8)
val body = buildJsonObject {
    put("kind", kind); put("key", key); put("rev", rev)
    put("total_size", bytes.size)
    put("sha256", sha256Hex(bytes))
    put("data_b64", Base64.encodeToString(bytes, Base64.NO_WRAP))
}.toString()
postAuthedSync("/api/kai/sync/blob", body, token)
```

---

## 二、云端环境：改成 GitHub Actions 直连

旧版走 `/api/kai/cloud/jobs`（平台算力）。新版**平台只做文件中转与产物反代**，
dispatch / 轮询 / 拿 302 全部由 APP 直连 `api.github.com`。

### 需要的文件

`client-patch/github/` 下四个文件复制到
`app/src/main/java/com/mobileagent/tools/cloud/github/`：

| 文件 | 作用 |
|---|---|
| `GitHubBinding.kt` | PAT 本地加密存储（AndroidKeyStore AES-256-GCM） |
| `GitHubClient.kt` | GitHub REST 直连（dispatch / 轮询 / artifact / 仓库管理） |
| `RepoProvisioner.kt` | 临时仓库自动创建 / 删除 / 孤儿清理 |
| `GitHubBuildRunner.kt` | 五步编排（上传 → dispatch → 轮询 → 票据 → 分片下载） |

### 接入点

`CloudBuildTool` 入口加分支：

```kotlin
val gh = githubRunner.state()
if (!gh.bound) {
    return ToolResult.error(
        "云端环境需要先绑定 GitHub：我的 → 云端环境 → 构建通道 → 填 GitHub Token",
    )
}
return runViaGitHub(projectDir, install, token, onOutput)
```

### 设置页

`CloudEnvironmentSettingsScreen` 里加一行：

```kotlin
GitHubBindingSection(runner = ghRunner, binding = ghBinding)
```

UI 只要一个 PAT 输入框，其余全自动：

1. 建私有仓库 `kai-build-xxxxxxxx`
2. 打 topic `kai-managed` + description 标记
3. 提交内置 workflow
4. 构建完自动删库
5. 崩溃遗留的孤儿下次连接时清理

### 安全：删库三重校验

```kotlin
fun isManagedRepo(owner: String, repo: String, expectedId: Long): Boolean {
    if (!Regex("^kai-build-[a-z0-9]{8}$").matches(repo)) return false      // ① 名字模式
    val info = getRepo(owner, repo) ?: return false
    val marked = info.topics.contains("kai-managed") ||
                 info.description.contains(MARK)
    if (!marked) return false                                             // ② 标记
    if (expectedId > 0 && info.id != expectedId) return false              // ③ 仓库 id
    return true
}
```

任一不满足 → **只解绑、不删**。用户自己的仓库永远不会被碰。

### 需要的内置资源

`app/src/main/assets/kai-job.yml` ← 从 `templates/kai-job.yml` 复制。

**不要**用 Kotlin 字符串内嵌（`${{ }}` 会和 Kotlin 模板语法冲突），放 assets 读：

```kotlin
fun workflowYml(context: Context): String = runCatching {
    context.assets.open("kai-job.yml").bufferedReader().use { it.readText() }
}.getOrElse { "" }
```

---

## 三、可选：重复工具调用拦截

`client-patch/RepeatGuard.kt` → `app/src/main/java/com/mobileagent/agent/`

来自真实审计数据（716 条命令）：getenforce 调 49 次、adb 状态 40 次、
同一个 APK 下载 34 次、截图拆成 screencap+rm+base64 各 26 次。

```kotlin
// AgentLoop 串行分支，RouteGate 之前
val repeatMsg = RepeatGuard.check(call.name, call.arguments)
val r = if (repeatMsg != null) {
    ToolResult.error(repeatMsg)
} else if (gateMsg != null) { ... }
```

策略：

| 次数 | 行为 |
|---|---|
| 第 1 次 | 放行 |
| 第 2 次 | 放行，结果后追加提醒 |
| 第 3 次起 | **拒绝执行** |

- 窗口 120 秒，指纹 = 工具名 + 规范化参数 SHA-256
- **有副作用的工具永不拦截**（写文件/点击/发短信/安装）
- 参数带 `"force": true` 可强制重复
- 缓存上限 400 条，超了按最旧淘汰

---

## 四、不用改的部分

| 模块 | 原因 |
|---|---|
| `KaiEndpointGuard` | GitHub 路径不在 `/api/kai/` 拦截范围 |
| `KaiServerConfig` | 注入 `KAI_SERVER_BASE` 即可 |
| `EntitlementRepository` | 字段已对齐 |
| `CloudSync` 会员判定 | `cloud_sync` min_plan=pro 已匹配 |
| `SyncSignature` | V2 协议已对齐 |
| `ToolRegistry` 会员门禁 | `/cloud/config` 的 `allowed` 已对齐 |

---

## 五、联调顺序

1. 后端部署 → `/health` 通
2. 注入 `KAI_SERVER_BASE` + `KAI_SYNC_PUBKEY` → 注册/登录
3. 开通会员 → `ent/snapshot` 的 `cloud_sync.ok=true`
4. 打开同步开关（默认全关）→ 小对象 push/pull
5. 配 Telegram → 大对象走分片
6. 绑 GitHub → 云端构建

---

## 六、构建命令

```bash
./gradlew assembleDebug \
  -PkaiServerBase=https://你的域名.com \
  -PkaiSyncPubKey=<genkey.py 输出的公钥>
```

> 中文类名在 `LANG` 为空的环境下会导致单测编译报 "Permission denied"，
> 加 `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8` 即可（见 [TROUBLESHOOTING.md](TROUBLESHOOTING.md) 第 6 条）。
