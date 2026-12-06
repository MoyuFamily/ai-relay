import { execFileSync } from 'node:child_process';

function resolveDeployCommit() {
  const environmentCommit =
    process.env.NEXT_PUBLIC_DEPLOY_COMMIT ||
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.WORKERS_CI_COMMIT_SHA ||
    process.env.CF_PAGES_COMMIT_SHA ||
    process.env.GITHUB_SHA ||
    process.env.COMMIT_SHA;

  if (environmentCommit) {
    return environmentCommit.trim();
  }

  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function resolveDeployTime() {
  if (process.env.NEXT_PUBLIC_DEPLOY_TIME) {
    return process.env.NEXT_PUBLIC_DEPLOY_TIME.trim();
  }
  const isCiDeploy =
    process.env.CI === 'true' ||
    process.env.VERCEL === '1' ||
    Boolean(process.env.VERCEL_ENV) ||
    process.env.WORKERS_CI === '1' ||
    process.env.CF_PAGES === '1';
  if (isCiDeploy) {
    return new Date().toISOString();
  }
  // Locally, use the latest git commit timestamp so `.next/cache` is not busted on every build.
  try {
    return execFileSync('git', ['log', '-1', '--format=%cI'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || new Date().toISOString();
  } catch {
    return new Date().toISOString();
  }
}

const skipNextChecks = process.env.SKIP_NEXT_CHECKS === '1';

/** @type {import('next').NextConfig} */
const nextConfig = {
  ...(process.env.NEXT_STANDALONE === '1' ? { output: 'standalone' } : {}),
  experimental: {
    optimizePackageImports: ['recharts'],
  },
  ...(skipNextChecks
    ? {
        eslint: { ignoreDuringBuilds: true },
        typescript: { ignoreBuildErrors: true },
      }
    : {}),
  env: {
    NEXT_PUBLIC_DEPLOY_TIME: resolveDeployTime(),
    NEXT_PUBLIC_DEPLOY_COMMIT: resolveDeployCommit(),
  },
};

export default nextConfig;
