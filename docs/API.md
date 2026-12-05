# 接口速查

Base：`https://<你的域名>`（客户端 `KAI_SERVER_BASE`，必须 https + 443）

鉴权：`Authorization: Bearer <token>`（登录后获得）

---

## 账号

```
POST /api/collections/users/auth-with-password
  {identity,password,agreement_version?} → {token,record:{id,email}}
  错误：invalid_credentials(400) / banned(403)

POST /api/collections/users/auth-refresh   (Bearer) → {token,record}
  旧 token 立即失效

POST /api/kai/auth/register
  {email,password,agreement_version} → {ok,id}
  错误：validation_values_mismatch / agreement_required

POST /api/kai/auth/agree      {version} → {ok,version}
POST /api/kai/auth/password   {old_password,new_password} → {ok}
POST /api/kai/auth/logout-all → {ok}
GET  /api/kai/me              → {user,announcements,content}
POST /api/kai/activity        {launch} → {ok}
POST /api/kai/devices/register → {ok,device_id,bound}
```

## 权益

```
GET  /api/kai/ent/snapshot    → {plan,plan_expires,ttl_sec,features}
GET  /api/kai/ent/membership  → {plan,member,expires,days_left,duration_label}
POST /api/kai/ent/check       {features:[...]} → {ok,features:{n:{ok,reason}}}
POST /api/kai/ent/token       → {token,exp,plan,member}
POST /api/kai/ent/redeem      {code} → {ok,plan,days}
POST /api/kai/ent/event       → {ok}
```

`features` 键：`cloud_sync` / `cloud_build` / `pro_pack`
`reason`：`ok` / `plan_required` / `quota_exceeded` / `disabled` / `expired`

## 云同步（会员）

所有响应带 `X-KAI-Sync-Sig2` + `X-KAI-Sync-Sig-V: 2`

```
GET  /api/kai/sync/pull?kind=&since=&cursor=
  → {server_time,protocol_version:2,items:[...],next_cursor}
  item 三态：
    小对象  {key,rev,deleted:false,content:{...}}
    大对象  {key,rev,deleted:false,content:null,external:{chunks,total_size,sha256,url_template}}
    已删除  {key,rev,deleted:true,content:null}

POST /api/kai/sync/push   {kind,items:[{key,rev,content}]}
  → 200 {results:[{key,rev}],server_time}
  → 409 {conflicts:[{key,rev,content}],conflict_count,conflicts_truncated,applied}

POST /api/kai/sync/delete {kind,keys:[]} → {ok}
POST /api/kai/sync/blob   {kind,key,rev,total_size,sha256,data_b64} → {ok,rev,chunks,sha256}
```

`url_template` 用法：把 `{i}` 替换为分片序号 0..chunks-1，逐个 GET。
分片 URL 带 rev，可长缓存（`immutable`）。

## 云端环境（会员，平台只做中转）

```
GET  /api/kai/cloud/config   → {allowed,plan,chunk_kb,max_zip_mb,capabilities:[...]}
GET  /api/kai/cloud/ticket?u=<signed_url>
  → {url:"/dl/artifact?...",expires_in:600}
  u 必须是 https://objects.githubusercontent.com/...（其他一律 400）

POST /api/kai/cloud/upload   {size} → {id,put_url,get_url,expires_in,max_size}
  PUT put_url  二进制 → {ok,size}      （客户端上传项目 zip）
  GET get_url  → 流              （GitHub workflow 拉取）
  TTL 15 分钟，get 一次后置 consumed

GET  /api/kai/usage?month=YYYY-MM → 用量（APP 上报）
PUT  /api/kai/usage               {month,runs_total,...} → {ok}
```

## 流式透传

```
GET /dl/artifact?u=&exp=&sig=   产物反代（10 分钟票据，支持 Range）
GET /dl/sync?m=<uid|kind|key>&i=<n>  同步分片（公开可读，URL 不可猜）
```

## 健康检查

```
GET /health → {ok,ts,features:{telegram,syncSigning,proxyTicket}}
```

---

## 错误码 → 客户端文案

| code | HTTP | 客户端处理 |
|---|---|---|
| `unauthorized` | 401 | 尝试 refresh，失败回登录页 |
| `invalid_credentials` | 400 | "账号或密码不正确" |
| `banned` | 403 | 弹封禁提示 |
| `agreement_required` | 400 | 弹协议同意 |
| `plan_required` | 403 | "需要升级会员" |
| `quota_exceeded` | 403/503 | "空间已满" / "对象过大" |
| `feature_required` | 403 | "会员功能" |
| `busy` | 429 | 读 `retry_after` 退避 |
