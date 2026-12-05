package com.mobileagent.tools.cloud.github

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * GitHub REST 直连（用户自己的 PAT，平台不参与）。
 *
 * 只实现云端环境需要的 4 个动作：
 *  1. 校验 token / 探测 repo 与权限
 *  2. workflow_dispatch 触发构建
 *  3. 轮询 run 状态
 *  4. 取 artifact 的 302 签名地址（交给平台反代下载，避免 objects.githubusercontent.com 国内不通）
 *
 * 注意：**这个类不经过 KAI 后端**。客户端 KaiEndpointGuard 只拦 /api/kai/ 与配置的 host，
 * api.github.com 不在拦截范围，可以直接出网。
 */
class GitHubClient(
    private val pat: String,
    baseUrl: String = "https://api.github.com",
) {
    private val root = baseUrl.trimEnd('/')
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

    private val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .writeTimeout(45, TimeUnit.SECONDS)
        // 302 由我们自己处理（要拿 Location 交给平台反代）
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    data class Resp(val code: Int, val body: String, val location: String?) {
        fun obj(): JsonObject? = runCatching {
            Json.parseToJsonElement(body) as? JsonObject
        }.getOrNull()
        val ok get() = code in 200..299
    }

    private fun req(
        method: String,
        path: String,
        body: String? = null,
        accept: String = "application/vnd.github+json",
    ): Resp {
        val b = Request.Builder()
            .url(if (path.startsWith("http")) path else root + path)
            .header("Authorization", "Bearer $pat")
            .header("Accept", accept)
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "KAI-Android")
        when (method) {
            "GET" -> b.get()
            "POST" -> b.post((body ?: "{}").toRequestBody("application/json".toMediaType()))
            "PUT" -> b.put((body ?: "{}").toRequestBody("application/json".toMediaType()))
            else -> b.method(method, (body ?: "").toRequestBody("application/json".toMediaType()))
        }
        http.newCall(b.build()).execute().use { r ->
            return Resp(r.code, r.body?.string().orEmpty(), r.header("Location"))
        }
    }

    /** 当前 token 对应的登录名；无效/过期返回 null。 */
    fun whoAmI(): String? {
        val r = req("GET", "/user")
        if (!r.ok) return null
        return (r.obj()?.get("login") as? JsonPrimitive)?.contentOrNull
    }

    data class RepoInfo(
        val fullName: String,
        val owner: String,
        val name: String,
        val defaultBranch: String,
        val canPush: Boolean,
        val private: Boolean,
        val updatedAt: String?,
        val description: String = "",
        val topics: List<String> = emptyList(),
        val id: Long = 0L,
    )

    /** 列出 token 可见的仓库（按最近推送排序）。 */
    fun listRepos(perPage: Int = 100): List<RepoInfo> {
        val r = req(
            "GET",
            "/user/repos?sort=pushed&direction=desc&per_page=$perPage&affiliation=owner,collaborator,organization_member",
        )
        if (!r.ok) return emptyList()
        val arr = r.body.let { runCatching { Json.parseToJsonElement(it) as? JsonArray }.getOrNull() }
            ?: return emptyList()
        return arr.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            val full = (o["full_name"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            val ownerObj = o["owner"] as? JsonObject
            RepoInfo(
                fullName = full,
                owner = (ownerObj?.get("login") as? JsonPrimitive)?.contentOrNull
                    ?: full.substringBefore('/'),
                name = (o["name"] as? JsonPrimitive)?.contentOrNull ?: full.substringAfter('/'),
                defaultBranch = (o["default_branch"] as? JsonPrimitive)?.contentOrNull ?: "main",
                canPush = (o["permissions"]?.let { it as? JsonObject }?.get("push") as? JsonPrimitive)
                    ?.contentOrNull == "true",
                private = (o["private"] as? JsonPrimitive)?.contentOrNull == "true",
                updatedAt = (o["pushed_at"] as? JsonPrimitive)?.contentOrNull,
                description = (o["description"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                topics = (o["topics"] as? JsonArray)?.mapNotNull {
                    (it as? JsonPrimitive)?.contentOrNull
                }.orEmpty(),
                id = (o["id"] as? JsonPrimitive)?.longOrNull ?: 0L,
            )
        }
    }

    /** 判断某个 workflow 文件是否存在于该分支。 */
    fun workflowExists(owner: String, repo: String, workflow: String, ref: String = "main"): Boolean {
        val r = req("GET", "/repos/$owner/$repo/actions/workflows/$workflow")
        if (r.ok) return true
        // 有些场景要按 ref 查文件
        val f = req("GET", "/repos/$owner/$repo/contents/.github/workflows/$workflow?ref=$ref")
        return f.ok
    }

    /**
     * 自动发现可用仓库：token 可见 + 有 push 权限 + 存在 kai-job.yml。
     * 找不到时返回空列表（调用方提示用户上传 workflow）。
     */
    fun discoverRepo(workflow: String = "kai-job.yml"): RepoInfo? {
        val repos = listRepos(50).filter { it.canPush }
        // 优先找已经有 workflow 的
        for (rp in repos) {
            if (workflowExists(rp.owner, rp.name, workflow, rp.defaultBranch)) return rp
        }
        // 其次返回最近更新的可写仓库（让用户知道要传 workflow）
        return repos.firstOrNull()
    }

    /** 最近 N 次 workflow run（状态面板用）。 */
    fun recentRuns(owner: String, repo: String, workflow: String, limit: Int = 20): List<Run> {
        val r = req(
            "GET",
            "/repos/$owner/$repo/actions/workflows/$workflow/runs?per_page=$limit",
        )
        if (!r.ok) return emptyList()
        val arr = (r.obj()?.get("workflow_runs") as? JsonArray) ?: return emptyList()
        return arr.mapNotNull { (it as? JsonObject)?.let(::toRun) }
    }

    /** Actions 用量（当月）：按 run 时长累加，GitHub 无官方额度 API。 */
    fun usageThisMonth(owner: String, repo: String): Usage {
        val since = java.time.YearMonth.now().atDay(1).toString()
        val r = req(
            "GET",
            "/repos/$owner/$repo/actions/runs?created=>=$since&per_page=100",
        )
        if (!r.ok) return Usage(0, 0, 0, 0)
        val arr = (r.obj()?.get("workflow_runs") as? JsonArray) ?: return Usage(0, 0, 0, 0)
        var total = 0L
        var ok = 0
        var fail = 0
        var mins = 0L
        for (el in arr) {
            val o = el as? JsonObject ?: continue
            val run = toRun(o)
            if (!run.done) continue
            total++
            if (run.ok) ok++ else fail++
            val sec = parseDurationSec(run.startedAt, run.updatedAt)
            mins += (sec / 60).coerceAtLeast(1)
        }
        return Usage(runs = total.toInt(), ok = ok, failed = fail, minutes = mins)
    }

    data class Usage(val runs: Int, val ok: Int, val failed: Int, val minutes: Long)

    private fun parseDurationSec(start: String?, end: String?): Long {
        if (start.isNullOrBlank() || end.isNullOrBlank()) return 0
        return runCatching {
            val a = java.time.Instant.parse(start)
            val b = java.time.Instant.parse(end)
            java.time.Duration.between(a, b).seconds.coerceAtLeast(0)
        }.getOrDefault(0)
    }

    /**
     * 校验绑定是否可用：token 有效 + repo 可读 + Actions 可写（dispatch 权限）。
     * 返回 (ok, 说明)。
     */
    fun probe(owner: String, repo: String, workflow: String): Pair<Boolean, String> {
        val me = whoAmI() ?: return false to "Token 无效或已过期（401）"

        val repoResp = req("GET", "/repos/$owner/$repo")
        if (repoResp.code == 404) return false to "仓库不存在或无权限：$owner/$repo"
        if (!repoResp.ok) return false to "读取仓库失败 HTTP ${repoResp.code}"
        val rj = repoResp.obj()
        val canPush = (rj?.get("permissions")?.let { it as? JsonObject }
            ?.get("push") as? JsonPrimitive)?.contentOrNull == "true"
        if (!canPush) return false to "Token 对该仓库没有写权限（需要 Actions: write）"

        // workflow 文件是否存在（不存在时 dispatch 会 404）
        val wf = req("GET", "/repos/$owner/$repo/actions/workflows/$workflow")
        if (wf.code == 404) {
            return false to "找不到 workflow：$workflow（需先把它提交到仓库）"
        }
        if (!wf.ok) return false to "读取 workflow 失败 HTTP ${wf.code}"

        return true to "已连接：$owner/$repo · 登录 $me"
    }

    /** 触发 workflow。成功返回 true（GitHub 不返回 run_id，要另查）。 */
    fun dispatch(owner: String, repo: String, workflow: String, ref: String, inputs: Map<String, String>): Boolean {
        val body = buildJsonObject {
            put("ref", ref)
            put("inputs", buildJsonObject { inputs.forEach { (k, v) -> put(k, v) } })
        }.toString()
        val r = req("POST", "/repos/$owner/$repo/actions/workflows/$workflow/dispatches", body)
        // 204 = 成功
        return r.code == 204 || r.ok
    }

    data class Run(
        val id: Long,
        val status: String,       // queued | in_progress | completed
        val conclusion: String?,  // success | failure | cancelled | null
        val startedAt: String?,
        val updatedAt: String?,
        val htmlUrl: String?,
        val name: String?,
    ) {
        val done get() = status == "completed"
        val ok get() = conclusion == "success"
    }

    /** 查最近一次 workflow_dispatch 触发的 run（dispatch 后立刻查，取最新的）。 */
    fun latestRun(owner: String, repo: String, workflow: String): Run? {
        val r = req(
            "GET",
            "/repos/$owner/$repo/actions/workflows/$workflow/runs?event=workflow_dispatch&per_page=5",
        )
        if (!r.ok) return null
        val arr = (r.obj()?.get("workflow_runs") as? JsonArray) ?: return null
        val first = arr.firstOrNull() as? JsonObject ?: return null
        return toRun(first)
    }

    fun run(owner: String, repo: String, runId: Long): Run? {
        val r = req("GET", "/repos/$owner/$repo/actions/runs/$runId")
        if (!r.ok) return null
        return (r.obj())?.let { toRun(it) }
    }

    private fun toRun(o: JsonObject): Run = Run(
        id = (o["id"] as? JsonPrimitive)?.longOrNull ?: 0L,
        status = (o["status"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
        conclusion = (o["conclusion"] as? JsonPrimitive)?.contentOrNull,
        startedAt = (o["run_started_at"] as? JsonPrimitive)?.contentOrNull,
        updatedAt = (o["updated_at"] as? JsonPrimitive)?.contentOrNull,
        htmlUrl = (o["html_url"] as? JsonPrimitive)?.contentOrNull,
        name = (o["name"] as? JsonPrimitive)?.contentOrNull,
    )

    data class Artifact(val id: Long, val name: String, val size: Long, val expired: Boolean)

    fun artifacts(owner: String, repo: String, runId: Long): List<Artifact> {
        val r = req("GET", "/repos/$owner/$repo/actions/runs/$runId/artifacts")
        if (!r.ok) return emptyList()
        val arr = (r.obj()?.get("artifacts") as? JsonArray) ?: return emptyList()
        return arr.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            Artifact(
                id = (o["id"] as? JsonPrimitive)?.longOrNull ?: 0L,
                name = (o["name"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                size = (o["size_in_bytes"] as? JsonPrimitive)?.longOrNull ?: 0L,
                expired = (o["expired"] as? JsonPrimitive)?.contentOrNull == "true",
            )
        }
    }

    /**
     * 取 artifact 的 302 签名地址（不跟随跳转）。
     *
     * 返回的 URL 指向 objects.githubusercontent.com（国内基本不通），
     * 所以要交给平台 /api/kai/cloud/ticket 换成平台域名再下载。
     */
    fun artifactSignedUrl(owner: String, repo: String, artifactId: Long): String? {
        val r = req(
            "GET",
            "/repos/$owner/$repo/actions/artifacts/$artifactId/zip",
            accept = "application/vnd.github+json",
        )
        // 302 的 Location 就是带签名的直链；个别情况下 200 表示直接给内容（此时无 Location）
        return r.location?.takeIf { it.isNotBlank() }
    }

    // ---------------- 临时仓库管理（KAI 自建自删） ----------------

    /** 仓库名前缀：APP 只认这个特征名，避免误删用户自己的仓库。 */
    companion object {
        const val MANAGED_PREFIX = "kai-build-"
        const val MANAGED_TOPIC = "kai-managed"
        const val MANAGED_MARK = "KAI 自动创建的临时构建仓库"
        val MANAGED_NAME = Regex("^kai-build-[a-z0-9]{8}$")
    }

    data class CreatedRepo(val owner: String, val name: String, val fullName: String, val branch: String, val id: Long)

    /** 建私有仓库（auto_init 让默认分支立刻存在，才能提交 workflow）。 */
    fun createRepo(name: String, private: Boolean = true): CreatedRepo? {
        val body = buildJsonObject {
            put("name", name)
            put("private", private)
            put("auto_init", true)
            put("description", MANAGED_MARK)
            put("has_issues", false)
            put("has_projects", false)
            put("has_wiki", false)
        }.toString()
        val r = req("POST", "/user/repos", body)
        if (!r.ok) return null
        val o = r.obj() ?: return null
        val ownerObj = o["owner"] as? JsonObject
        val owner = (ownerObj?.get("login") as? JsonPrimitive)?.contentOrNull ?: return null
        val nm = (o["name"] as? JsonPrimitive)?.contentOrNull ?: return null
        return CreatedRepo(
            owner = owner,
            name = nm,
            fullName = "$owner/$nm",
            branch = (o["default_branch"] as? JsonPrimitive)?.contentOrNull ?: "main",
            id = (o["id"] as? JsonPrimitive)?.longOrNull ?: 0L,
        )
    }

    /** 打标记 topic（删除前的第二重校验）。 */
    fun setTopics(owner: String, repo: String, topics: List<String>): Boolean {
        val body = buildJsonObject {
            put("names", JsonArray(topics.map { JsonPrimitive(it) }))
        }.toString()
        val r = req("PUT", "/repos/$owner/$repo/topics", body)
        return r.ok
    }

    /** 提交文件（Contents API）。文件已存在时带上 sha 覆盖。 */
    fun putFile(
        owner: String,
        repo: String,
        path: String,
        content: String,
        message: String,
        branch: String,
    ): Boolean {
        val b64 = java.util.Base64.getEncoder().encodeToString(content.toByteArray(Charsets.UTF_8))
        // 先查是否已存在，取 sha
        val existing = req("GET", "/repos/$owner/$repo/contents/$path?ref=$branch")
        val sha = if (existing.ok) {
            (existing.obj()?.get("sha") as? JsonPrimitive)?.contentOrNull
        } else null
        val body = buildJsonObject {
            put("message", message)
            put("content", b64)
            put("branch", branch)
            if (sha != null) put("sha", sha)
        }.toString()
        val r = req("PUT", "/repos/$owner/$repo/contents/$path", body)
        return r.ok
    }

    /** 取仓库详情（校验用）。 */
    fun getRepo(owner: String, repo: String): RepoInfo? {
        val r = req("GET", "/repos/$owner/$repo")
        if (!r.ok) return null
        val o = r.obj() ?: return null
        val ownerObj = o["owner"] as? JsonObject
        return RepoInfo(
            fullName = (o["full_name"] as? JsonPrimitive)?.contentOrNull ?: "$owner/$repo",
            owner = (ownerObj?.get("login") as? JsonPrimitive)?.contentOrNull ?: owner,
            name = (o["name"] as? JsonPrimitive)?.contentOrNull ?: repo,
            defaultBranch = (o["default_branch"] as? JsonPrimitive)?.contentOrNull ?: "main",
            canPush = true,
            private = (o["private"] as? JsonPrimitive)?.contentOrNull == "true",
            updatedAt = (o["pushed_at"] as? JsonPrimitive)?.contentOrNull,
            description = (o["description"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
            topics = (o["topics"] as? JsonArray)?.mapNotNull {
                (it as? JsonPrimitive)?.contentOrNull
            }.orEmpty(),
            id = (o["id"] as? JsonPrimitive)?.longOrNull ?: 0L,
        )
    }

    /**
     * 是否 KAI 自己创建的临时仓库。
     *
     * **三重校验，任一不满足就判否（宁可不删）**：
     *  1. 名字严格匹配 `kai-build-[a-z0-9]{8}`
     *  2. topic 含 `kai-managed`（或 description 含标记）
     *  3. 调用方传入的 id 与远端一致（防同名冒名）
     */
    fun isManagedRepo(owner: String, repo: String, expectedId: Long = 0L): Boolean {
        if (!MANAGED_NAME.matches(repo)) return false
        val info = getRepo(owner, repo) ?: return false
        val marked = info.topics.contains(MANAGED_TOPIC) ||
            info.description.contains(MANAGED_MARK) ||
            info.description.contains("KAI managed", ignoreCase = true)
        if (!marked) return false
        if (expectedId > 0 && info.id > 0 && info.id != expectedId) return false
        return true
    }

    /** 删除仓库（调用方必须先跑 isManagedRepo）。 */
    fun deleteRepo(owner: String, repo: String): Boolean {
        val r = req("DELETE", "/repos/$owner/$repo")
        // 204 = 成功；404 = 已不存在（视为成功）
        return r.code == 204 || r.code == 404 || r.ok
    }

    /** 列出当前账号下所有 KAI 临时仓库（孤儿清理用）。 */
    fun listManagedRepos(): List<RepoInfo> =
        listRepos(100).filter { MANAGED_NAME.matches(it.name) }

    /** 下载 artifact 原始字节（不走平台；仅当平台反代不可用时兜底）。 */
    fun downloadDirect(signedUrl: String): ByteArray? = runCatching {
        val b = Request.Builder().url(signedUrl).get().build()
        http.newBuilder().followRedirects(true).build().newCall(b).execute().use { r ->
            if (!r.isSuccessful) null else r.body?.bytes()
        }
    }.getOrNull()
}
