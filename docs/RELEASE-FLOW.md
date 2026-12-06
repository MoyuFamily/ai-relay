# 发布流程 / Release Flow

AI Relay 采用**单主干 (`main`) 直接发布**流程，不再维护 `pre-release` 中间分支或发布门禁，维护者与 Fork 用户完全共用同一套约定。

```text
feature/* (或小改动直接提交) ──▶ main ──▶ CI 验证 & 自动部署 (Vercel / Cloudflare / GHCR)
```

## 日常开发与发布

1. **常规开发**：开短生命周期分支（如 `feat/xxx`、`fix/xxx`），向 `main` 提 PR（或维护者小改动自测后直接推送 `main`）。
2. **CI 验证**：[ci.yml](../.github/workflows/ci.yml) 在每次 PR / push 到 `main` 时通过单 Job 依次执行 `lint → type-check → test → build`。
3. **自动部署**：合并或推送到 `main` 后，各平台自动发布：
   - **Vercel**：自动从 `main` 构建上线。
   - **Cloudflare Workers**：通过一键部署关联 GitHub 仓库后，由 Cloudflare Workers Builds 自动执行 `pnpm run build`（自动识别 `WORKERS_CI=1` 走 OpenNext 构建）与 `npx wrangler deploy` 上线；旧版 Cloudflare Pages 用户继续兼容 [deploy-cf.yml](../.github/workflows/deploy-cf.yml)。
   - **Docker (GHCR)**：[docker-publish.yml](../.github/workflows/docker-publish.yml) 自动构建并推送 `latest` 多架构镜像。
   - **npm CLI (`airelay`)**：[npm-publish.yml](../.github/workflows/npm-publish.yml) 在推送 `v*` Tag 或手动触发 `workflow_dispatch` 时，自动执行 `pnpm run pack:cli`、校验零依赖压缩包并发布至 npm（需在仓库 Secrets 中配置 `NPM_TOKEN`）。

## 首次手动发布 `airelay` 到 npm

如需立即占位并发布独立 CLI 包（无需等打 Tag）：

```bash
# 1. 登录 npm 账号（如尚未登录）
npm login

# 2. 构建零依赖独立发布目录 dist-npm/
pnpm run pack:cli

# 3. 检查打包内容并公开发布
npm publish dist-npm --access public
```

发布完成后，用户即可通过 `npx airelay init` 或 `npm install -g airelay` 零 clone 直接使用。后续在 GitHub 仓库 **Settings → Secrets and variables → Actions** 中添加 `NPM_TOKEN`（Granular Access Token，具备 `airelay` 包写权限），每次推送 `v*` Tag 即会自动同步发版。

## 版本号发布（可选）

需要对外标记一个正式版本时：

```bash
# 1. 更新 package.json 中的 version 与 CHANGELOG.md，提交到 main
git add package.json CHANGELOG.md
git commit -m "chore(release): v2.16.0"
git push origin main

# 2. 打 tag 推送（自动触发 GHCR 语义化版本镜像 tag，如 :2.16.0 / :2.16）
git tag v2.16.0
git push origin v2.16.0
```

> **从旧 `pre-release` 流程迁移提醒：**
> 如果之前在 Vercel Dashboard、Cloudflare Pages Dashboard 或 GitHub Actions Variables 中将生产分支切到了 `pre-release`，切回 `main`（并删除旧的 `CLOUDFLARE_DEPLOY_BRANCH` / `CLOUDFLARE_PAGES_PRODUCTION_BRANCH` 变量）即可。
