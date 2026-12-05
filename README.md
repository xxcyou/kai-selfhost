# KAI 自建后端

[![test](https://github.com/xxcyou/kai-selfhost/actions/workflows/test.yml/badge.svg)](https://github.com/xxcyou/kai-selfhost/actions/workflows/test.yml)
[![secret-scan](https://github.com/xxcyou/kai-selfhost/actions/workflows/secret-scan.yml/badge.svg)](https://github.com/xxcyou/kai-selfhost/actions/workflows/secret-scan.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)

给 [KAI Android](https://github.com/kaiy-cb/kai-android) 客户端用的**零成本自建后端**：
账号、会员、云同步、云端构建编排、管理后台。

全部跑在 **Cloudflare Workers 免费额度**上，同步正文存 **Telegram 免费云盘**，
云端构建用 **用户自己的 GitHub Actions**。

> 平台不持有任何用户 GitHub 凭据，也不存同步正文——这是硬约束，写在代码里。

---

## 它能做什么

| 能力 | 说明 | 成本 |
|---|---|---|
| **账号** | 邮箱注册/登录/改密/封禁，PBKDF2 + pepper | $0 |
| **会员** | free / pro 两档，云同步与云端环境是 pro 专属 | $0 |
| **兑换码** | 批量生成、批次管理、防并发重复兑换 | $0 |
| **云同步** | 元数据存 D1，正文存 Telegram（分片 + 话题隔离），Ed25519 响应签名 | $0 |
| **云端构建** | APP 直连用户自己的 GitHub Actions，平台只做文件中转与产物反代 | $0 |
| **管理后台** | 8 个模块的可视化面板 + 多管理员 + 审计日志 + 定时任务 | $0 |

---

## 快速开始

```bash
# 1. 装依赖（需要 Node 22）
npm install

# 2. 创建 Cloudflare 资源
npx wrangler d1 create kai           # 记下 database_id
npx wrangler kv namespace create KV  # 记下 id
cp wrangler.toml.example wrangler.toml
# 把两个 ID 填进 wrangler.toml

# 3. 建表
npx wrangler d1 execute kai --file=schema.sql --remote
npx wrangler d1 execute kai --file=schema_v2.sql --remote
npx wrangler d1 execute kai --file=schema_v3.sql --remote

# 4. 生成签名密钥并写机密
python3 scripts/genkey.py            # 打印私钥和公钥
npx wrangler secret put SYNC_PRIV_KEY_B64   # 贴私钥
npx wrangler secret put PROXY_KEY           # 随机 32 字符
npx wrangler secret put PW_PEPPER           # 随机 32 字符
npx wrangler secret put ADMIN_TOKEN         # 随机 32 字符（后台登录用）
npx wrangler secret put TG_BOT_TOKEN        # Telegram bot token
npx wrangler secret put TG_CHAT_ID          # 存储用群 id

# 5. 部署
npx wrangler deploy

# 6. 冒烟
BASE=https://kai-backend.<你的子域>.workers.dev ./scripts/smoke.sh
```

详细步骤见 **[docs/DEPLOY.md](docs/DEPLOY.md)**。

---

## 文档

| 文档 | 内容 |
|---|---|
| [docs/DEPLOY.md](docs/DEPLOY.md) | 从零部署：资源创建、密钥、建表、绑域名、开通会员 |
| [docs/TELEGRAM.md](docs/TELEGRAM.md) | Telegram bot 创建、论坛群话题隔离、20MB 限制、反代配置 |
| [docs/API.md](docs/API.md) | 全部接口契约（与客户端字段逐一对齐） |
| [docs/DESIGN.md](docs/DESIGN.md) | 架构、6 条硬约束、数据模型、加密方案、降级策略 |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | 真实踩过的坑（PBKDF2 CPU 超限、编码、DNS rebinding…） |
| [docs/CLIENT.md](docs/CLIENT.md) | 客户端需要改的地方（含 GitHub 直连与重复调用拦截） |
| [templates/kai-job.yml](templates/kai-job.yml) | GitHub Actions 工作流模板 |
| [client-patch/](client-patch/) | 客户端改动（补丁 + 独立文件 + 说明） |
| [CHANGELOG.md](CHANGELOG.md) | 更新日志 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献指南 |

---

## 架构

```
APP (Android)
 ├─ 账号 / 会员 / 同步 ──→ 你的 Worker（唯一地址）
 └─ 云端构建
     ├─ dispatch / 轮询 / 拿 artifact 302 ──→ api.github.com（用户自己的 PAT，直连）
     └─ 产物下载 ──→ 你的 Worker /dl/artifact（HMAC 票据 + 流式透传）

Worker (Cloudflare)
 ├─ /api/kai/*      账号、会员、同步、云端编排
 ├─ /api/admin/*    管理 API
 ├─ /admin          管理面板
 ├─ /dl/*           流式透传（产物 / 同步分片）
 ├─ /tg/*           内置 Telegram 反代（可选）
 ├─ D1             账号、会员、同步元数据、兑换码、审计
 ├─ KV             Telegram file_path 缓存
 └─ Telegram       同步正文分片（每用户一个话题）
```

---

## 硬约束（写进代码，不是承诺）

| 编号 | 约束 | 体现 |
|---|---|---|
| C1 | 平台不持有用户 GitHub token | 代码里没有该字段，也没有接收接口 |
| C2 | 平台不调用 api.github.com | Worker 侧零 GitHub 出网 |
| C3 | 同步正文不落平台存储 | 超过 64KB 走 Telegram，D1 只存 manifest |
| C4 | 云同步 / 云端环境 = 会员专属 | 服务端硬校验，改客户端也拿不到 |
| C5 | 客户端只认一个 host | `KaiEndpointGuard` 限制，所有接口同源 |
| C6 | 免费额度优先 | Workers 10 万请求/天、D1 5GB、KV 1GB |

---

## 成本与容量

| 资源 | 免费额度 | 约支撑 |
|---|---|---|
| Workers 请求 | 10 万/天 | **≈2000 DAU** |
| D1 存储 | 5GB | 元数据 ≈5 万用户 |
| KV | 1GB | file_path 缓存 |
| Telegram | 无限（单文件 20MB） | 同步正文 |
| GitHub Actions | public repo 无限 / private 2000 分钟 | 构建 |

**平台固定成本 $0。** 算力成本转嫁给用户自己的 GitHub 账号。

---

## 测试

```bash
npm test        # 152 个用例
npm run typecheck
```

覆盖：加密原语、Ed25519 签名对拍、账号流程、会员门禁、同步推送/拉取/冲突/配额、
云端票据与 SSRF 防护、Telegram 存储层、话题隔离、管理后台（鉴权/用户/兑换码/设置/审计/角色）。

---

## 许可

AGPL-3.0（与 KAI Android 客户端一致）。
