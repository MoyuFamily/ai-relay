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
   - **npm CLI (`@moyutech/airelay`)**：[npm-publish.yml](../.github/workflows/npm-publish.yml) 在推送 `v*` Tag 或手动触发 `workflow_dispatch` 时，自动调用 `pnpm run publish:cli -- --provenance`（构建零依赖产物 → 临时目录解压冒烟测试 → 发布 npm），同时支持 **npm OIDC Trusted Publishing（零 Token）** 与 **`NPM_TOKEN` Secret**。

## `@moyutech/airelay` npm 自动发布配置

### 方式 1：本地一条命令发布（首次占坑推荐）

```bash
# 方式 A：使用本地 npm 登录态
npm login
pnpm run publish:cli

# 方式 B：非交互式传入 Granular Access Token（使用临时 .npmrc，用完自动销毁）
NPM_TOKEN=npm_xxxx pnpm run publish:cli

# 仅本地预演（打包 + 冒烟测试 + npm publish --dry-run）
pnpm run publish:cli -- --dry-run
```

### 方式 2：GitHub Actions 全自动发布（后续每次打 `v*` Tag 自动发版）

二选一配置即可：
1. **OIDC Trusted Publishing（推荐，免维护 Token）**：首次发布 `@moyutech/airelay` 后，在 npmjs.com 的 `@moyutech/airelay` → **Settings → Trusted Publisher → GitHub Actions** 绑定仓库 `MoyuFamily/ai-relay` 与工作流 `npm-publish.yml`，后续打 Tag 即可无密码自动发布。
2. **Granular Access Token**：在 npmjs.com 生成带 `Bypass 2FA` + `Packages: Read and write` 权限的 Token，添加到 GitHub 仓库 **Settings → Secrets and variables → Actions → `NPM_TOKEN`**。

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
