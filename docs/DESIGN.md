# KAI 自建后端 · 设计文档 v1.0

> 目标：零成本（Cloudflare 免费额度 + Telegram 免费存储 + 用户自己的 GitHub 额度），
> 平台不持有任何用户 GitHub 凭据，云同步正文不落平台存储。

---

## 1. 设计约束（硬约束，写进代码）

| 编号 | 约束 | 原因 |
|---|---|---|
| C1 | **平台永不持有用户 GitHub token** | 责任边界；代码里不存在该字段 |
| C2 | **平台永不调用 api.github.com** | 同上；Cloudflare 侧零 GitHub 出网 |
| C3 | **同步正文不落平台存储** | 只用 Telegram；D1 仅存 manifest |
| C4 | **云同步 / 云端环境 = 会员专属** | 客户端 `cloud_sync` min_plan=pro 已固化 |
| C5 | **客户端只认一个 host** | `KaiEndpointGuard` 限制，所有 `/api/kai/*` 同源 |
| C6 | **免费额度优先**：Workers 10 万请求/天、D1 5GB、KV 1GB | 天花板 ≈2000 DAU |

---

## 2. 架构

```
┌─────────────────────────────────────────────────────────────┐
│ APP (Android)                                                │
│  ├─ 账号/会员/同步  →  KAI_SERVER_BASE（唯一 host）           │
│  ├─ GitHub 直连    →  api.github.com（用户自己的 token）      │
│  │    ├─ dispatch / 轮询 / 拿 302                            │
│  │    └─ 302 URL 交给平台反代（平台不碰 token）               │
│  └─ 产物下载       →  平台 /dl（HMAC 票据 + 流式透传）        │
└─────────────────────────────────────────────────────────────┘
                              │
┌─────────────────────────────▼───────────────────────────────┐
│ Cloudflare Worker（单入口，零存储正文，零 GitHub 出网）        │
│  ├─ /api/kai/auth/*      账号注册/登录/续期/协议              │
│  ├─ /api/kai/me          心跳 + 内容版本 + 封禁              │
│  ├─ /api/kai/ent/*       权益快照 / 会员 / 兑换              │
│  ├─ /api/kai/sync/*      云同步（manifest + Ed25519 V2 签名） │
│  ├─ /api/kai/cloud/ticket 产物反代票据（HMAC）                │
│  ├─ /api/kai/cloud/upload 项目 zip 瞬态中转（预签名 PUT/GET） │
│  └─ /dl                  流式透传 objects.githubusercontent   │
│                                                              │
│  D1: users / memberships / sync_manifests / uploads / usage   │
│  KV: file_path 缓存 / 限流计数                                │
│  Telegram Bot API: 同步正文分片（8MB/片）                     │
└─────────────────────────────────────────────────────────────┘
                              │
                    GitHub Actions（用户自己的 repo + token）
                      拉 zip → 构建 → upload-artifact
```

---

## 3. 数据模型（D1）

```sql
-- 账号
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  pw_hash       TEXT NOT NULL,          -- PBKDF2-SHA256, 120k
  pw_salt       TEXT NOT NULL,
  agreement_version TEXT NOT NULL DEFAULT '',
  banned        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

-- 会员（独立表，便于审计/续费历史）
CREATE TABLE memberships (
  user_id       TEXT PRIMARY KEY REFERENCES users(id),
  plan          TEXT NOT NULL DEFAULT 'free',   -- free | pro
  expires_at    INTEGER NOT NULL DEFAULT 0,     -- epoch ms, 0=永久/无
  updated_at    INTEGER NOT NULL
);

-- 会话（token）
CREATE TABLE sessions (
  token         TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  revoked       INTEGER NOT NULL DEFAULT 0
);

-- 云同步：只存 manifest，正文在 Telegram
CREATE TABLE sync_manifests (
  user_id       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  key           TEXT NOT NULL,
  rev           INTEGER NOT NULL,
  deleted       INTEGER NOT NULL DEFAULT 0,
  total_size    INTEGER NOT NULL DEFAULT 0,
  chunk_size    INTEGER NOT NULL DEFAULT 0,
  chunk_count   INTEGER NOT NULL DEFAULT 0,
  sha256        TEXT NOT NULL DEFAULT '',
  chunks_json   TEXT NOT NULL DEFAULT '[]',   -- [{i,file_id,size,sha256}]
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, key)
);
CREATE INDEX idx_sync_updated ON sync_manifests(user_id, kind, updated_at);

-- 项目 zip 瞬态中转（TTL 15 分钟）
CREATE TABLE uploads (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  size          INTEGER NOT NULL DEFAULT 0,
  received      INTEGER NOT NULL DEFAULT 0,
  storage       TEXT NOT NULL DEFAULT 'telegram',  -- telegram | r2
  storage_ref   TEXT NOT NULL DEFAULT '',          -- manifest key / file_id
  status        TEXT NOT NULL DEFAULT 'uploading', -- uploading|ready|consumed|expired
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);

-- 用量（APP 上报的聚合数字，平台不校验、不调 GitHub）
CREATE TABLE usage_reports (
  user_id       TEXT NOT NULL,
  month         TEXT NOT NULL,            -- '2026-12'
  runs_total    INTEGER NOT NULL DEFAULT 0,
  runs_ok       INTEGER NOT NULL DEFAULT 0,
  runs_failed   INTEGER NOT NULL DEFAULT 0,
  minutes_total INTEGER NOT NULL DEFAULT 0,
  last_run_at   INTEGER NOT NULL DEFAULT 0,
  last_run_id   TEXT NOT NULL DEFAULT '',
  last_run_state TEXT NOT NULL DEFAULT '',
  reported_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, month)
);

-- 幂等/限流（简单计数，KV 不够时用）
CREATE TABLE rate_limits (
  bucket        TEXT PRIMARY KEY,         -- 'sync:<uid>' / 'reg:<ip>'
  count         INTEGER NOT NULL DEFAULT 0,
  window_start  INTEGER NOT NULL
);
```

---

## 4. 接口契约

### 4.1 账号

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| POST | `/api/collections/users/auth-with-password` | `{identity,password,agreement_version?}` | `{token,record:{id,email}}` |
| POST | `/api/collections/users/auth-refresh` | `{}` + Bearer | `{token,record}` |
| POST | `/api/kai/auth/register` | `{email,password,agreement_version}` | `{ok,id}` |
| POST | `/api/kai/auth/agree` | `{version}` | `{ok}` |
| POST | `/api/kai/auth/password` | `{old_password,new_password}` | `{ok}` |
| POST | `/api/kai/auth/logout-all` | `{}` | `{ok}` |
| GET | `/api/kai/me` | Bearer | `{user:{id,email,banned,agreement_version},announcements:[],content:{...}}` |

错误码：`unauthorized` / `invalid_credentials` / `banned` / `validation_values_mismatch` / `agreement_required`

### 4.2 权益

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/kai/ent/snapshot` | `{plan,plan_expires,ttl_sec,features:{cloud_sync:{ok,reason,quota_left,quota_limit},cloud_build:{...},pro_pack:{...}}}` |
| GET | `/api/kai/ent/membership` | `{plan,member,expires,days_left,duration_label}` |
| POST | `/api/kai/ent/check` | `{features:[...]}` → `{ok,features:{name:{ok,reason}}}` |
| POST | `/api/kai/ent/token` | `{token,exp,plan,member}` |
| POST | `/api/kai/ent/redeem` | `{code}` → `{ok,plan,days}` |
| POST | `/api/kai/ent/event` | `{ok:true}` |

`reason` 取值：`ok` / `plan_required` / `quota_exceeded` / `disabled` / `expired`

### 4.3 云同步

**拉取** `GET /api/kai/sync/pull?kind=<kind>&since=<iso>&cursor=<n>`

```json
{
  "server_time": "2026-12-05T02:00:00Z",
  "protocol_version": 2,
  "items": [
    {
      "key": "conv_123/block_1",
      "rev": 3,
      "deleted": false,
      "content": null,
      "external": {
        "chunks": 2,
        "total_size": 12582912,
        "sha256": "abc...",
        "url_template": "/dl/sync?m=<manifestId>&i={i}"
      }
    }
  ],
  "next_cursor": null
}
```

- `content` 与 `external` 二选一：小于 64KB 内联，否则外置
- **响应必须带** `X-KAI-Sync-Sig2` + `X-KAI-Sync-Sig-V: 2`（Ed25519 签 HMAC 摘要）

**推送** `POST /api/kai/sync/push`

```json
{"kind":"notes","items":[{"key":"a.md","rev":0,"content":{...}}]}
```
→ `{results:[{key,rev}],server_time}` 或 409 `{conflicts:[...],conflict_count,conflicts_truncated,applied}`

**删除** `POST /api/kai/sync/delete` `{kind,keys:[]}` → `{ok:true}`

**分块上传（正文外置时）** `POST /api/kai/sync/blob`
`{kind,key,rev,chunk_size,total_size,sha256,chunks:[{i,data_b64}]}` → `{manifest_id,chunks}`

### 4.4 云端环境（平台只做两件事）

**① 产物反代票据** `GET /api/kai/cloud/ticket?u=<signed_url>`

```json
{"url":"/dl/artifact?u=<enc>&exp=1733456789000&sig=<hmac>"}
```
- `u` 必须是 `https://objects.githubusercontent.com/...`
- `exp` = now + 10min
- `sig` = HMAC-SHA256(`u|exp`, PROXY_KEY)

**② 项目 zip 中转** `POST /api/kai/cloud/upload` → `{id,put_url,get_url,expires_in}`

- `put_url`：`/dl/upload/<id>?token=<hmac>`，客户端 PUT 二进制
- `get_url`：`/dl/upload/<id>?token=<hmac>&get=1`，GitHub workflow 拉取
- 15 分钟 TTL，`consumed` 后立即删

**③ 流式透传** `GET /dl/artifact?...` / `GET /dl/sync?m=<id>&i=<n>`

- 只允许白名单域名（`objects.githubusercontent.com`）
- 支持 `Range`，`Accept-Ranges: bytes`
- 不缓冲（`Response(upstream.body)`）
- `Cache-Control: private, max-age=300`（sync 分片可 `public, immutable`，因为 URL 带 rev）

### 4.5 用量上报（APP → 平台，单向）

`PUT /api/kai/usage` `{month,runs_total,runs_ok,runs_failed,minutes_total,last_run_at,last_run_id,last_run_state}`
`GET /api/kai/usage?month=2026-12` → 同上

平台**只存不算**，不做任何 GitHub 调用。

---

## 5. 加密与签名

| 用途 | 算法 | 密钥位置 |
|---|---|---|
| 密码 | PBKDF2-SHA256 120k, 32B | 随机 salt 存 D1 |
| 会话 token | 32B 随机 | D1（可撤销） |
| 同步响应签名 | Ed25519(HMAC-SHA256(body, V2_KEY)) | 私钥 Worker Secret，公钥注入客户端 |
| 反代票据 | HMAC-SHA256(url\|exp) | Worker Secret `PROXY_KEY` |
| 上传票据 | HMAC-SHA256(id\|mode\|exp) | 同上 |

`V2_KEY` 与客户端 `SyncSignature.V2_HMAC_KEY` 必须一致。

---

## 6. 免费额度与降级

| 触发 | 行为 |
|---|---|
| Workers 请求 > 8万/天 | 关闭自动同步（`/ent/snapshot` 返回 `quota_exceeded`），保留手动 |
| 单用户同步 > 50MB | 拒绝 push，返回 `quota_exceeded` |
| 单用户 push > 10 次/10 分钟 | 429 + `retry_after` |
| Telegram 429 | 退避（读 `retry_after`），KV 缓存 file_path 1h |
| Telegram 不可用 | `storage=r2` 回退（若配置了 R2） |

---

## 7. 测试策略

| 层 | 工具 | 覆盖 |
|---|---|---|
| 单元 | vitest | HMAC/Ed25519 签名、manifest 分片、票据校验、限流 |
| 集成 | vitest + miniflare（`@cloudflare/vitest-pool-workers`） | 全部路由，D1 真跑，Telegram 用 mock fetch |
| 契约 | 手写 fixture | 与客户端 `KaiAccountClient` 解析字段逐一对齐 |
| 端到端 | wrangler dev + curl 脚本 | 部署后跑真 Telegram（本地被墙，只能线上验） |

---

## 8. 交付物

```
kai-backend/
├─ wrangler.toml
├─ package.json
├─ schema.sql
├─ src/
│  ├─ index.ts         路由
│  ├─ auth.ts          账号/会话
│  ├─ ent.ts           权益
│  ├─ sync.ts          云同步
│  ├─ cloud.ts         票据 + 上传中转
│  ├─ proxy.ts         流式透传
│  ├─ storage/
│  │  ├─ index.ts      后端抽象（telegram | r2 | mock）
│  │  └─ telegram.ts   getFile 缓存 + 分片
│  ├─ crypto.ts        HMAC / Ed25519 / PBKDF2
│  ├─ db.ts            D1 helpers
│  └─ types.ts
├─ test/
│  ├─ crypto.test.ts
│  ├─ auth.test.ts
│  ├─ ent.test.ts
│  ├─ sync.test.ts
│  ├─ cloud.test.ts
│  └─ proxy.test.ts
├─ scripts/
│  ├─ smoke.sh         部署后冒烟
│  └─ e2e-sync.mjs     与客户端签名逻辑对拍
└─ docs/
   ├─ DESIGN.md        本文
   └─ API.md           接口速查
```
