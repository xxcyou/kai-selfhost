#!/usr/bin/env bash
# 部署后冒烟：健康 → 注册 → 登录 → me → 权益 → 同步门禁 → 票据
# 用法：BASE=https://你的域名 ./scripts/smoke.sh
set -euo pipefail
BASE="${BASE:?请设置 BASE，例如 BASE=https://kai.example.com}"
E="smoke$(date +%s)@example.com"
PW="TestPass123!"

j() { python3 -c "import json,sys;d=json.load(sys.stdin);print(d$1)"; }

echo "== health =="
curl -sS "$BASE/health"; echo

echo "== register =="
curl -sS -X POST "$BASE/api/kai/auth/register" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$E\",\"password\":\"$PW\",\"agreement_version\":\"2026-11-01\"}"; echo

echo "== login =="
TOKEN=$(curl -sS -X POST "$BASE/api/collections/users/auth-with-password" \
  -H 'Content-Type: application/json' \
  -d "{\"identity\":\"$E\",\"password\":\"$PW\"}" | j "['token']")
echo "token: ${TOKEN:0:12}... (${#TOKEN} chars)"

echo "== me =="
curl -sS "$BASE/api/kai/me" -H "Authorization: Bearer $TOKEN" | head -c 300; echo

echo "== ent/snapshot (free) =="
curl -sS "$BASE/api/kai/ent/snapshot" -H "Authorization: Bearer $TOKEN"; echo

echo "== sync (free → 期望 403) =="
curl -sS -o /dev/null -w "HTTP %{http_code}\n" -X POST "$BASE/api/kai/sync/push" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"kind":"notes","items":[{"key":"a","rev":0,"content":{"v":1}}]}'

echo "== content/prompt_pack（base_rules 不能为空）=="
curl -sS "$BASE/api/kai/content/prompt_pack" -H "Authorization: Bearer $TOKEN" \
  | python3 -c "import json,sys;d=json.load(sys.stdin);print('version',d['version'],'len',len(d['base_rules']))"

echo "== ticket 白名单（免费用户应 403 plan_required）=="
curl -sS -o /dev/null -w "HTTP %{http_code}\n" \
  "$BASE/api/kai/cloud/ticket?u=https%3A%2F%2Fobjects.githubusercontent.com%2Fx" \
  -H "Authorization: Bearer $TOKEN"

echo "== 完成 =="
