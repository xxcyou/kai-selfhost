# 客户端改动文件

直接复制到 kai-android 对应目录。详细说明见 [../docs/CLIENT.md](../docs/CLIENT.md)。

| 文件 | 目标路径 |
|---|---|
| `RepeatGuard.kt` | `app/src/main/java/com/mobileagent/agent/` |
| `RepeatGuardTest.kt` | `app/src/test/java/com/mobileagent/agent/` |
| `github/GitHubBinding.kt` | `app/src/main/java/com/mobileagent/tools/cloud/github/` |
| `github/GitHubClient.kt` | 同上 |
| `github/RepoProvisioner.kt` | 同上 |
| `github/GitHubBuildRunner.kt` | 同上 |

还需要：
- `app/src/main/assets/kai-job.yml` ← 从 `../templates/kai-job.yml` 复制
- `app/src/main/java/com/mobileagent/ui/settings/GitHubBindingSection.kt`（UI，见 docs/CLIENT.md 第二节）
