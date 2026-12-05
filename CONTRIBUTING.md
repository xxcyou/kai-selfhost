# 贡献指南

## 开发

```bash
cd backend
npm install --legacy-peer-deps
npm test
npm run typecheck
```

## 提交前

```bash
# 1. 测试全绿
npm test

# 2. 类型检查
npm run typecheck

# 3. 不要提交机密
git diff --cached | grep -iE "ghp_|github_pat_|PRIVATE KEY|wrangler.toml$"
```

## 代码约定

- **硬约束不能破**：平台不碰用户 GitHub token、不调 api.github.com、不存同步正文
- 新增接口要在 `docs/API.md` 里写契约，字段名与客户端解析对齐
- 新增测试要覆盖失败路径（不只是 happy path）
- 注释写"为什么"，不写"是什么"

## 报告问题

带上：
- `/health` 输出
- 复现步骤
- Workers 日志（`npx wrangler tail`）
- 先查 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)
