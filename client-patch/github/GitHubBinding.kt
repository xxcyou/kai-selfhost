package com.mobileagent.tools.cloud.github

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.mobileagent.security.KeystoreStore
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import javax.inject.Inject
import javax.inject.Singleton

/**
 * GitHub 凭据的**本地**存储（平台不参与）。
 *
 * 设计约束（与后端 docs/DESIGN.md C1/C2 对齐）：
 *  - PAT 只存在本机 AndroidKeyStore（AES-256-GCM，不可导出），**从不上传**；
 *  - 后端没有任何接收 token 的接口，代码里也不存在该字段；
 *  - 解绑即删除密文。
 *
 * 存储位置：DataStore（明文仓库名等非敏感信息）+ Keystore（PAT 密文）。
 */
/** DataStore 扩展必须定义在顶层。 */
private val Context.kaiGitHubStore by preferencesDataStore(name = "kai_github")

@Singleton
class GitHubBinding @Inject constructor(
    @ApplicationContext private val context: Context,
    private val keystore: KeystoreStore,
) {

    private companion object {
        val K_OWNER = stringPreferencesKey("owner")
        val K_REPO = stringPreferencesKey("repo")
        val K_WORKFLOW = stringPreferencesKey("workflow")
        val K_REF = stringPreferencesKey("ref")
        val K_PAT_CT = stringPreferencesKey("pat_ct")
        val K_LOGIN = stringPreferencesKey("login")
        val K_REPO_ID = stringPreferencesKey("repo_id")
        const val AAD = "kai.github.pat.v1"
    }

    data class State(
        val bound: Boolean,
        val owner: String = "",
        val repo: String = "",
        val workflow: String = "kai-job.yml",
        val ref: String = "main",
        val login: String = "",
    )

    suspend fun state(): State {
        val p = context.kaiGitHubStore.data.first()
        val owner = p[K_OWNER].orEmpty()
        val repo = p[K_REPO].orEmpty()
        return State(
            bound = owner.isNotBlank() && repo.isNotBlank() && p[K_PAT_CT].orEmpty().isNotBlank(),
            owner = owner,
            repo = repo,
            workflow = p[K_WORKFLOW] ?: "kai-job.yml",
            ref = p[K_REF] ?: "main",
            login = p[K_LOGIN].orEmpty(),
        )
    }

    /** 读 PAT 明文（仅内存，用完即弃）。未绑定/解密失败返回 null。 */
    suspend fun token(): String? {
        val ct = context.kaiGitHubStore.data.first()[K_PAT_CT].orEmpty()
        if (ct.isBlank()) return null
        return keystore.decrypt(ct, AAD)
    }

    /** 绑定：写 owner/repo/workflow + 加密存 PAT。 */
    suspend fun bind(
        owner: String,
        repo: String,
        pat: String,
        workflow: String = "kai-job.yml",
        ref: String = "main",
        login: String = "",
    ) {
        val ct = keystore.encrypt(pat.trim(), AAD)
        context.kaiGitHubStore.edit {
            it[K_OWNER] = owner.trim()
            it[K_REPO] = repo.trim()
            it[K_WORKFLOW] = workflow.trim().ifBlank { "kai-job.yml" }
            it[K_REF] = ref.trim().ifBlank { "main" }
            it[K_PAT_CT] = ct
            it[K_LOGIN] = login.trim()
        }
    }

    /** 记住仓库 id（删除时做第三重校验，防同名冒名）。 */
    suspend fun rememberRepoId(id: Long) {
        context.kaiGitHubStore.edit { it[K_REPO_ID] = id.toString() }
    }

    suspend fun repoId(): Long {
        val v = context.kaiGitHubStore.data.first()[K_REPO_ID].orEmpty()
        return v.toLongOrNull() ?: 0L
    }

    /** 解绑：删除密文与配置。 */
    suspend fun unbind() {
        context.kaiGitHubStore.edit {
            it.remove(K_OWNER); it.remove(K_REPO); it.remove(K_WORKFLOW)
            it.remove(K_REF); it.remove(K_PAT_CT); it.remove(K_LOGIN); it.remove(K_REPO_ID)
        }
    }
}
