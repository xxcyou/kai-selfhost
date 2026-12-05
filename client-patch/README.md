# 客户端改动

两种用法，任选一种。

---

## 方式一：打补丁（推荐）

基于 [kai-android](https://github.com/kaiy-cb/kai-android) 的 commit `3c71e94`。

```bash
git clone https://github.com/kaiy-cb/kai-android.git
cd kai-android
git checkout 3c71e94

# 打补丁（先干跑看会不会冲突）
git apply --check /path/to/kai-android.patch
git apply /path/to/kai-android.patch

# 验证
LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 ./gradlew :app:compileDebugKotlin
```

如果 `--check` 报冲突（上游已更新），用方式二手工改。

---

## 方式二：直接复制文件

| 文件 | 目标路径 |
|---|---|
| `RepeatGuard.kt` | `app/src/main/java/com/mobileagent/agent/` |
| `RepeatGuardTest.kt` | `app/src/test/java/com/mobileagent/agent/` |
| `github/GitHubBinding.kt` | `app/src/main/java/com/mobileagent/tools/cloud/github/` |
| `github/GitHubClient.kt` | 同上 |
| `github/RepoProvisioner.kt` | 同上 |
| `github/GitHubBuildRunner.kt` | 同上 |

新增文件复制完，还要改 5 个已有文件（见 [../docs/CLIENT.md](../docs/CLIENT.md)）：

| 文件 | 改什么 |
|---|---|
| `KaiAccountClient.kt` | `SyncItem` 加 `external`；`syncPull` 拉外置正文；新增 `fetchExternal` / `syncBlob` |
| `CloudSync.kt` | 推送前分流 >60KB 的条目到 `syncBlob` |
| `CloudBuildTool.kt` | 入口改走 `GitHubBuildRunner`；未绑定时明确报错 |
| `CloudEnvTool.kt` | 渲染时拼上本地 GitHub 绑定状态 |
| `ToolRegistry.kt` | 注入 `GitHubBinding` / `GitHubBuildRunner` |
| `AgentLoop.kt` | 工具调用前加 `RepeatGuard.check` |
| `SettingsMorePages.kt` | 云端环境页加 `GitHubBindingSection` |

`kai-job.yml` 要放到 `app/src/main/assets/`（不能内嵌 Kotlin 字符串，
`${{ }}` 会和 Kotlin 模板语法冲突）。

---

## 补丁包含什么

```
 15 个文件 · +2195 / -13 行

新增：
  agent/RepeatGuard.kt              重复工具调用拦截
  agent/RepeatGuardTest.kt          10 个单测
  tools/cloud/github/GitHubBinding.kt      PAT 本地加密存储
  tools/cloud/github/GitHubClient.kt       GitHub REST 直连
  tools/cloud/github/RepoProvisioner.kt    临时仓库自建自删
  tools/cloud/github/GitHubBuildRunner.kt  五步编排
  ui/settings/GitHubBindingSection.kt      绑定 UI + 状态面板
  assets/kai-job.yml                       内置 workflow

修改：
  KaiAccountClient.kt    外置分片同步（external + fetchExternal + syncBlob）
  CloudSync.kt           大对象分流到 /sync/blob
  CloudBuildTool.kt      云端构建改走 GitHub Actions
  CloudEnvTool.kt        能力清单注入本地通道状态
  ToolRegistry.kt        依赖注入
  AgentLoop.kt           重复调用拦截
  SettingsMorePages.kt   设置页挂载
```

---

## 构建

```bash
./gradlew assembleDebug \
  -PkaiServerBase=https://你的域名.com \
  -PkaiSyncPubKey=<scripts/genkey.py 输出的公钥>
```

> `LANG` 为空时中文测试方法名会导致单测编译报 `Permission denied`，
> 加 `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8` 即可。
