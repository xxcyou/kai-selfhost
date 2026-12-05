package com.mobileagent.tools.cloud.github

import java.security.SecureRandom
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * 临时构建仓库的**创建 / 复用 / 回收**。
 *
 * 设计原则（安全第一）：
 *  - 仓库名固定特征：`kai-build-<8位随机>`，APP 只认这个模式；
 *  - 建库时打 topic `kai-managed` + description 标记，删除前**三重校验**；
 *  - **绝不删除**不满足全部校验的仓库（用户自己的仓库一律不动）；
 *  - 崩溃自愈：每次启动/打开面板时扫一遍 `kai-build-*`，不是当前绑定的就清掉；
 *  - 构建成功后按配置立即删除（默认删）。
 */
class RepoProvisioner(
    private val binding: GitHubBinding,
    private val context: android.content.Context,
) {

    companion object {
        /** workflow 内容从 assets/kai-job.yml 读取（避免 Kotlin 字符串模板与 GitHub 表达式冲突）。 */
        fun workflowYml(context: android.content.Context): String = runCatching {
            context.assets.open("kai-job.yml").bufferedReader().use { it.readText() }
        }.getOrElse { "" }

        private const val ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

        fun randomSuffix(): String {
            val r = SecureRandom()
            return (1..8).map { ALPHABET[r.nextInt(ALPHABET.length)] }.joinToString("")
        }
    }

    data class EnsureResult(
        val ok: Boolean,
        val message: String,
        val repo: GitHubClient.RepoInfo? = null,
        val created: Boolean = false,
    )

    /**
     * 确保有一个可用的临时仓库。
     *
     * 顺序：
     *  1. 已绑定且仓库仍存在且校验通过 → 直接复用
     *  2. 否则新建 `kai-build-xxxx`，打标记、传 workflow
     */
    suspend fun ensure(pat: String, login: String): EnsureResult = withContext(Dispatchers.IO) {
        val gh = GitHubClient(pat)

        // ① 复用已绑定的
        val st = binding.state()
        if (st.bound && st.owner == login) {
            val existing = runCatching { gh.getRepo(st.owner, st.repo) }.getOrNull()
            if (existing != null && gh.isManagedRepo(st.owner, st.repo)) {
                // workflow 可能被清掉，补一次（幂等）
                runCatching {
                    gh.putFile(
                        st.owner, st.repo, ".github/workflows/kai-job.yml",
                        workflowYml(context), "chore: refresh kai workflow", existing.defaultBranch,
                    )
                }
                return@withContext EnsureResult(true, "复用临时仓库 ${existing.fullName}", existing, created = false)
            }
            // 绑定失效（被删/被改名）→ 清掉绑定
            binding.unbind()
        }

        // ② 新建
        val name = GitHubClient.MANAGED_PREFIX + randomSuffix()
        val created = runCatching { gh.createRepo(name, private = true) }.getOrNull()
            ?: return@withContext EnsureResult(false, "创建临时仓库失败（检查 Token 是否有 repo 创建权限）")

        // 打标记（失败不阻断，但删库校验会退回 description 判断）
        runCatching { gh.setTopics(created.owner, created.name, listOf(GitHubClient.MANAGED_TOPIC)) }

        // 传 workflow
        val wfOk = runCatching {
            gh.putFile(
                created.owner, created.name, ".github/workflows/kai-job.yml",
                workflowYml(context), "chore: add kai build workflow", created.branch,
            )
        }.getOrDefault(false)

        binding.bind(
            owner = created.owner,
            repo = created.name,
            pat = pat,
            workflow = "kai-job.yml",
            ref = created.branch,
            login = login,
        )
        // 记下仓库 id，删除时做第三重校验
        binding.rememberRepoId(created.id)

        val info = runCatching { gh.getRepo(created.owner, created.name) }.getOrNull()
        return@withContext EnsureResult(
            ok = true,
            message = if (wfOk) "已创建临时仓库 ${created.fullName}"
            else "已创建 ${created.fullName}，但 workflow 提交失败（可能没有 Contents 写权限）",
            repo = info,
            created = true,
        )
    }

    /**
     * 删除当前绑定的临时仓库（构建完成后调用）。
     *
     * 安全：先跑 isManagedRepo 三重校验，不通过**拒绝删除**并返回原因。
     */
    suspend fun releaseCurrent(pat: String, force: Boolean = false): Pair<Boolean, String> =
        withContext(Dispatchers.IO) {
            val st = binding.state()
            if (!st.bound) return@withContext true to "没有绑定的仓库"
            val gh = GitHubClient(pat)

            // 三重校验
            val id = binding.repoId()
            if (!gh.isManagedRepo(st.owner, st.repo, id)) {
                // 不是我们的仓库 → 只解绑，不删
                binding.unbind()
                return@withContext true to "该仓库不是 KAI 创建的，已跳过删除（仅解除绑定）"
            }

            val ok = runCatching { gh.deleteRepo(st.owner, st.repo) }.getOrDefault(false)
            if (ok || force) binding.unbind()
            return@withContext ok to if (ok) "已删除临时仓库 ${st.owner}/${st.repo}" else "删除失败（权限不足？）"
        }

    /**
     * 孤儿清理：把账号下所有 `kai-build-*` 且带标记、但**不是当前绑定**的仓库删掉。
     *
     * 典型场景：上次构建完 APP 被系统杀掉，没走到 release，仓库留在账号里。
     */
    suspend fun cleanupOrphans(pat: String): Pair<Int, String> = withContext(Dispatchers.IO) {
        val gh = GitHubClient(pat)
        val st = binding.state()
        val all = runCatching { gh.listManagedRepos() }.getOrDefault(emptyList())
        if (all.isEmpty()) return@withContext 0 to "没有孤儿仓库"

        var deleted = 0
        var skipped = 0
        for (rp in all) {
            if (st.bound && rp.owner == st.owner && rp.name == st.repo) continue // 当前在用
            // 逐个再校验一次（listRepos 的 topics 可能没带）
            if (!gh.isManagedRepo(rp.owner, rp.name, rp.id)) {
                skipped++
                continue
            }
            if (runCatching { gh.deleteRepo(rp.owner, rp.name) }.getOrDefault(false)) deleted++
        }
        val msg = buildString {
            append("清理完成：删除 $deleted 个")
            if (skipped > 0) append("，跳过 $skipped 个（校验不通过，可能是你自己的仓库）")
        }
        return@withContext deleted to msg
    }

    /** 列出账号下的临时仓库（面板展示 / 手动清理）。 */
    suspend fun listManaged(pat: String): List<GitHubClient.RepoInfo> = withContext(Dispatchers.IO) {
        runCatching { GitHubClient(pat).listManagedRepos() }.getOrDefault(emptyList())
    }
}
