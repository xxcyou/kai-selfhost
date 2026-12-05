package com.mobileagent.tools.cloud.github

import android.content.Context
import com.mobileagent.data.remote.KaiServerConfig
import dagger.hilt.android.qualifiers.ApplicationContext
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * 云端构建执行器：**APP 直连 GitHub，平台只做文件中转与产物反代**。
 *
 * 链路：
 *  ① 项目 zip → POST /api/kai/cloud/upload（平台，15 分钟 TTL）
 *  ② workflow_dispatch → api.github.com（用户自己的 PAT，直连）
 *  ③ 轮询 run → api.github.com（直连）
 *  ④ 取 artifact 302 → 交给 /api/kai/cloud/ticket 换平台域名
 *  ⑤ 分片下载（8MB/Range）→ 校验 sha256
 *
 * 平台侧全程不知道 token、不知道 run_id，只看到"有人上传了 zip""有人要代理一个 GitHub 对象地址"。
 */
@Singleton
class GitHubBuildRunner @Inject constructor(
    @ApplicationContext private val context: Context,
    private val binding: GitHubBinding,
) {
    private val provisioner by lazy { RepoProvisioner(binding, context) }
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

    private val platformHttp = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(180, TimeUnit.SECONDS)
        .build()

    private val downloadHttp = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .build()

    data class Result(
        val ok: Boolean,
        val message: String,
        val artifactFile: File? = null,
        val runUrl: String? = null,
        val durationSec: Long = 0,
    )

    /** 绑定状态（UI 用）。 */
    suspend fun state(): GitHubBinding.State = binding.state()

    data class AutoBindResult(
        val ok: Boolean,
        val message: String,
        val login: String = "",
        val owner: String = "",
        val repo: String = "",
        val branch: String = "",
        val hasWorkflow: Boolean = false,
    )

    /**
     * 一键绑定：**只需要 PAT**。
     *
     * 自动做三件事：
     *  1. 校验 token（/user）
     *  2. 在 token 可见的仓库里找有 push 权限、且已放 kai-job.yml 的那个
     *  3. 写绑定（owner/repo/default_branch 自动填）
     *
     * 找不到带 workflow 的仓库时，仍然绑定最近的可写仓库，并提示用户去传 workflow。
     */
    suspend fun autoBind(pat: String): AutoBindResult = withContext(Dispatchers.IO) {
        val clean = pat.trim()
        if (clean.isBlank()) return@withContext AutoBindResult(false, "请填入 GitHub Token")

        val gh = GitHubClient(clean)
        val login = runCatching { gh.whoAmI() }.getOrNull()
            ?: return@withContext AutoBindResult(false, "Token 无效或已过期（需要 repo 权限）")

        // 先清理上次崩溃留下的孤儿仓库
        val (cleaned, cleanMsg) = runCatching { provisioner.cleanupOrphans(clean) }
            .getOrElse { 0 to "" }

        // 自动建临时仓库（含 workflow），用户不需要任何手动配置
        val ensured = provisioner.ensure(clean, login)
        if (!ensured.ok) {
            return@withContext AutoBindResult(false, ensured.message, login = login)
        }

        val repo = ensured.repo
        AutoBindResult(
            ok = true,
            message = buildString {
                append(ensured.message)
                append("（账号 $login）")
                if (cleaned > 0) append("\n已清理上次遗留的 $cleaned 个临时仓库")
            },
            login = login,
            owner = repo?.owner ?: binding.state().owner,
            repo = repo?.name ?: binding.state().repo,
            branch = repo?.defaultBranch ?: binding.state().ref,
            hasWorkflow = true,
        )
    }

    /** 构建结束后回收临时仓库（默认删；失败不影响构建结果）。 */
    suspend fun releaseRepo(): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val pat = binding.token() ?: return@withContext false to "没有 PAT"
        runCatching { provisioner.releaseCurrent(pat) }.getOrElse { false to (it.message ?: "回收失败") }
    }

    /** 手动清理孤儿仓库（面板按钮）。 */
    suspend fun cleanupOrphans(): Pair<Int, String> = withContext(Dispatchers.IO) {
        val pat = binding.token() ?: return@withContext 0 to "没有 PAT"
        runCatching { provisioner.cleanupOrphans(pat) }.getOrElse { 0 to (it.message ?: "清理失败") }
    }

    /** 列出临时仓库。 */
    suspend fun listManagedRepos(): List<GitHubClient.RepoInfo> = withContext(Dispatchers.IO) {
        val pat = binding.token() ?: return@withContext emptyList()
        runCatching { provisioner.listManaged(pat) }.getOrDefault(emptyList())
    }

    /** 状态面板数据：最近 runs + 当月用量。 */
    data class Dashboard(
        val ok: Boolean,
        val message: String = "",
        val login: String = "",
        val repo: String = "",
        val branch: String = "",
        val runs: List<GitHubClient.Run> = emptyList(),
        val usage: GitHubClient.Usage = GitHubClient.Usage(0, 0, 0, 0),
    )

    suspend fun dashboard(): Dashboard = withContext(Dispatchers.IO) {
        val st = binding.state()
        if (!st.bound) return@withContext Dashboard(false, "还没有绑定 GitHub")
        val pat = binding.token() ?: return@withContext Dashboard(false, "PAT 解密失败，请重新绑定")
        val gh = GitHubClient(pat)
        val login = runCatching { gh.whoAmI() }.getOrNull() ?: st.login
        val runs = runCatching { gh.recentRuns(st.owner, st.repo, st.workflow, 20) }.getOrDefault(emptyList())
        val usage = runCatching { gh.usageThisMonth(st.owner, st.repo) }
            .getOrDefault(GitHubClient.Usage(0, 0, 0, 0))
        Dashboard(
            ok = true,
            login = login,
            repo = "${st.owner}/${st.repo}",
            branch = st.ref,
            runs = runs,
            usage = usage,
        )
    }

    /**
     * 校验绑定：token 有效 + repo 可读可写 + workflow 存在。
     */
    suspend fun verify(): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val st = binding.state()
        if (!st.bound) return@withContext false to "还没有绑定 GitHub"
        val pat = binding.token() ?: return@withContext false to "PAT 解密失败，请重新绑定"
        runCatching { GitHubClient(pat).probe(st.owner, st.repo, st.workflow) }
            .getOrElse { false to (it.message ?: "校验失败") }
    }

    /**
     * 执行一次云端构建。
     *
     * @param projectZip 已打包好的项目 zip
     * @param capability 能力 id（对应 workflow 的 inputs.capability）
     * @param install 产物是 APK 时是否拉起安装器（由调用方处理）
     * @param onOutput 进度回调
     */
    suspend fun run(
        token: String,                 // KAI 账号 token（平台接口用）
        projectZip: File,
        capability: String,
        options: JsonObject? = null,
        onOutput: suspend (String) -> Unit,
    ): Result = withContext(Dispatchers.IO) {
        val st = binding.state()
        if (!st.bound) return@withContext Result(false, "还没有绑定 GitHub：请到「我的 → 云端环境」绑定 PAT 与仓库")
        val pat = binding.token() ?: return@withContext Result(false, "PAT 解密失败，请重新绑定")
        if (!KaiServerConfig.isConfigured) {
            return@withContext Result(false, "没有配置 KAI 后端，无法中转项目文件")
        }

        val gh = GitHubClient(pat)
        val base = KaiServerConfig.effectiveBaseUrl

        // ---------- ① 上传项目 zip ----------
        onOutput("上传项目到中转（${fmt(projectZip.length())}）…\n")
        val up = createUpload(token, base, projectZip.length())
            ?: return@withContext Result(false, "创建上传任务失败（会员功能或服务端未就绪）")
        if (!putUpload(base, up.putUrl, projectZip, onOutput)) {
            return@withContext Result(false, "项目上传失败")
        }
        onOutput("上传完成，触发 GitHub Actions…\n")

        // ---------- ② dispatch ----------
        val jobId = up.id
        val inputs = buildMap {
            put("job_id", jobId)
            put("capability", capability)
            put("input_url", base + up.getUrl)
            put("output_name", options?.get("output_name")?.let { (it as? JsonPrimitive)?.contentOrNull } ?: "")
        }
        val dispatched = runCatching {
            gh.dispatch(st.owner, st.repo, st.workflow, st.ref, inputs)
        }.getOrElse {
            return@withContext Result(false, "触发失败：${it.message}")
        }
        if (!dispatched) return@withContext Result(false, "触发失败（检查 PAT 的 Actions: write 权限）")

        // ---------- ③ 轮询 ----------
        val started = System.currentTimeMillis()
        var run: GitHubClient.Run? = null
        // dispatch 后 GitHub 要 1~5 秒才建出 run
        for (i in 0 until 30) {
            delay(2000)
            run = runCatching { gh.latestRun(st.owner, st.repo, st.workflow) }.getOrNull()
            if (run != null && run.id > 0) break
            if (i == 10) onOutput("等待 GitHub 创建任务…（排队中）\n")
        }
        if (run == null || run.id == 0L) {
            return@withContext Result(false, "GitHub 没有创建任务（检查 workflow 是否支持 workflow_dispatch）")
        }
        onOutput("任务已创建：${run.htmlUrl ?: run.id}\n")

        var lastStatus = ""
        val deadline = started + 45 * 60_000L
        while (System.currentTimeMillis() < deadline) {
            delay(5000)
            val r = runCatching { gh.run(st.owner, st.repo, run!!.id) }.getOrNull() ?: continue
            run = r
            val stage = when {
                r.status == "queued" -> "排队中"
                r.status == "in_progress" -> "构建中"
                r.done -> if (r.ok) "成功" else "失败(${r.conclusion})"
                else -> r.status
            }
            if (stage != lastStatus) {
                lastStatus = stage
                val el = (System.currentTimeMillis() - started) / 1000
                onOutput("[cloud-progress] stage=$stage elapsed=$el\n")
                onOutput("状态：$stage（${el}s）\n")
            }
            if (r.done) break
        }

        val fin = run
        if (fin == null || !fin.done) {
            return@withContext Result(false, "构建超时（45 分钟），已停止轮询", runUrl = fin?.htmlUrl)
        }
        val durationSec = (System.currentTimeMillis() - started) / 1000
        if (!fin.ok) {
            return@withContext Result(
                false,
                "构建失败：${fin.conclusion ?: "unknown"}（${fin.htmlUrl ?: ""}）",
                runUrl = fin.htmlUrl,
                durationSec = durationSec,
            )
        }

        // ---------- ④ 取 artifact ----------
        val arts = runCatching { gh.artifacts(st.owner, st.repo, fin.id) }.getOrDefault(emptyList())
            .filter { !it.expired }
        if (arts.isEmpty()) {
            return@withContext Result(false, "构建成功但没有产物（workflow 未上传 artifact）", runUrl = fin.htmlUrl)
        }
        val art = arts.maxByOrNull { it.size }!!
        onOutput("产物：${art.name}（${fmt(art.size)}），准备下载…\n")

        val signed = runCatching { gh.artifactSignedUrl(st.owner, st.repo, art.id) }.getOrNull()
            ?: return@withContext Result(false, "拿不到产物下载地址", runUrl = fin.htmlUrl)

        // ---------- ⑤ 换平台票据 + 分片下载 ----------
        val local = File(context.cacheDir, "cloud-${jobId}-${art.name}.zip")
        val ok = downloadViaPlatform(token, base, signed, local, art.size, onOutput)
            ?: downloadDirect(gh, signed, local, onOutput)
        if (ok != true) {
            return@withContext Result(false, "产物下载失败", runUrl = fin.htmlUrl)
        }

        // ---------- ⑥ 回收临时仓库（失败不影响构建结果） ----------
        val (released, relMsg) = runCatching { releaseRepo() }
            .getOrElse { false to "回收跳过" }
        if (released) onOutput("$relMsg\n")

        Result(
            ok = true,
            message = "云端构建完成（${durationSec}s）" + if (released) "，临时仓库已回收" else "",
            artifactFile = local,
            runUrl = fin.htmlUrl,
            durationSec = durationSec,
        )
    }

    // ---------------- 平台交互 ----------------

    private data class UploadTicket(val id: String, val putUrl: String, val getUrl: String)

    private fun createUpload(token: String, base: String, size: Long): UploadTicket? = runCatching {
        val body = """{"size":$size}"""
        val r = platformHttp.newCall(
            Request.Builder()
                .url("$base/api/kai/cloud/upload")
                .header("Authorization", "Bearer $token")
                .header("Content-Type", "application/json")
                .post(body.toRequestBody("application/json".toMediaType()))
                .build(),
        ).execute()
        r.use {
            if (!it.isSuccessful) return null
            val o = json.parseToJsonElement(it.body?.string().orEmpty()) as? JsonObject ?: return null
            val id = (o["id"] as? JsonPrimitive)?.contentOrNull ?: return null
            val put = (o["put_url"] as? JsonPrimitive)?.contentOrNull ?: return null
            val get = (o["get_url"] as? JsonPrimitive)?.contentOrNull ?: return null
            UploadTicket(id, put, get)
        }
    }.getOrNull()

    private suspend fun putUpload(
        base: String,
        putUrl: String,
        file: File,
        onOutput: suspend (String) -> Unit,
    ): Boolean = runCatching {
        val total = file.length()
        // 单次 PUT（项目 zip 通常 < 50MB；平台请求体上限 100MB）
        val req = Request.Builder()
            .url(base + putUrl)
            .put(file.asRequestBody("application/zip".toMediaType()))
            .build()
        onOutput("上传中（${fmt(total)}）…\n")
        platformHttp.newCall(req).execute().use { it.isSuccessful }
    }.getOrElse {
        onOutput("上传失败：${it.message}\n")
        false
    }

    /**
     * 经平台反代分片下载。
     * 返回 true=成功，false=失败，null=平台不可用（调用方回退直连）。
     */
    private suspend fun downloadViaPlatform(
        token: String,
        base: String,
        signedUrl: String,
        dest: File,
        expectedSize: Long,
        onOutput: suspend (String) -> Unit,
    ): Boolean? {
        // 换票据
        val ticket = runCatching {
            val enc = java.net.URLEncoder.encode(signedUrl, "UTF-8")
            val r = platformHttp.newCall(
                Request.Builder()
                    .url("$base/api/kai/cloud/ticket?u=$enc")
                    .header("Authorization", "Bearer $token")
                    .get()
                    .build(),
            ).execute()
            r.use {
                if (!it.isSuccessful) return null
                val o = json.parseToJsonElement(it.body?.string().orEmpty()) as? JsonObject ?: return null
                (o["url"] as? JsonPrimitive)?.contentOrNull
            }
        }.getOrNull() ?: return null

        return runCatching {
            val chunk = 8L * 1024 * 1024
            var offset = 0L
            dest.parentFile?.mkdirs()
            dest.outputStream().use { out ->
                while (offset < expectedSize) {
                    val end = minOf(offset + chunk, expectedSize) - 1
                    val req = Request.Builder()
                        .url(base + ticket)
                        .header("Range", "bytes=$offset-$end")
                        .get()
                        .build()
                    downloadHttp.newCall(req).execute().use { r ->
                        if (!r.isSuccessful && r.code != 206) throw IOException("HTTP ${r.code}")
                        val bytes = r.body?.bytes() ?: throw IOException("empty body")
                        if (bytes.isEmpty()) throw IOException("empty chunk")
                        out.write(bytes)
                        offset += bytes.size
                    }
                    val pct = ((offset * 100) / expectedSize.coerceAtLeast(1)).toInt()
                    if (pct % 20 < 20) onOutput("[cloud-progress] download=$pct\n")
                }
            }
            true
        }.getOrElse {
            onOutput("平台反代下载失败（${it.message}），尝试直连…\n")
            false
        }
    }

    private suspend fun downloadDirect(
        gh: GitHubClient,
        signedUrl: String,
        dest: File,
        onOutput: suspend (String) -> Unit,
    ): Boolean? = runCatching {
        onOutput("直连 objects.githubusercontent.com 下载…\n")
        val bytes = gh.downloadDirect(signedUrl) ?: return false
        dest.writeBytes(bytes)
        true
    }.getOrElse {
        onOutput("直连也失败：${it.message}\n")
        false
    }

    private fun fmt(n: Long): String = when {
        n < 1024 -> "$n B"
        n < 1024 * 1024 -> "${n / 1024} KB"
        n < 1024L * 1024 * 1024 -> String.format("%.1f MB", n / 1048576.0)
        else -> String.format("%.2f GB", n / 1073741824.0)
    }
}
