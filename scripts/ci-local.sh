#!/usr/bin/env bash
# AI Relay — 本地 CI 自检脚本
# 用法: bash scripts/ci-local.sh [--install]
# 并行跑 lint + type-check + test，通过后再跑跳过重复检查的 build

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export NEXT_TELEMETRY_DISABLED=1

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

pass() { echo -e "${GREEN}✓ $1${NC}"; }
fail() { echo -e "${RED}✗ $1${NC}"; exit 1; }
step() { echo -e "\n${YELLOW}▶ $1${NC}"; }

if command -v pnpm >/dev/null 2>&1; then
  PKG_MGR="pnpm"
else
  PKG_MGR="npm"
fi

# ── Step 1: Install (skip if node_modules is already up-to-date) ──
FORCE_INSTALL=0
for arg in "$@"; do
  if [ "$arg" = "--install" ]; then FORCE_INSTALL=1; fi
done

if [ "$FORCE_INSTALL" -eq 1 ] || [ ! -d node_modules ] || [ pnpm-lock.yaml -nt node_modules/.modules.yaml ]; then
  step "Installing dependencies (${PKG_MGR})..."
  if [ "$PKG_MGR" = "pnpm" ]; then
    pnpm install --frozen-lockfile 2>/dev/null || pnpm install
  else
    npm ci 2>/dev/null || npm install
  fi
  pass "Dependencies installed"
else
  pass "Dependencies up-to-date (pass --install to force)"
fi

# ── Step 2: Parallel Lint + Type-Check + Test ──
step "Running lint, type-check, and tests in parallel..."
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

"$PKG_MGR" run lint >"$TMP_DIR/lint.log" 2>&1 &
PID_LINT=$!
("$PKG_MGR" exec next typegen && "$PKG_MGR" run type-check) >"$TMP_DIR/typecheck.log" 2>&1 &
PID_TSC=$!
"$PKG_MGR" run test >"$TMP_DIR/test.log" 2>&1 &
PID_TEST=$!

FAILED=0
if wait "$PID_LINT"; then
  pass "Lint passed"
else
  echo -e "${RED}✗ Lint failed:${NC}"
  cat "$TMP_DIR/lint.log"
  FAILED=1
fi

if wait "$PID_TSC"; then
  pass "Type check passed"
else
  echo -e "${RED}✗ Type check failed:${NC}"
  cat "$TMP_DIR/typecheck.log"
  FAILED=1
fi

if wait "$PID_TEST"; then
  pass "Tests passed"
else
  echo -e "${RED}✗ Tests failed:${NC}"
  cat "$TMP_DIR/test.log"
  FAILED=1
fi

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi

# ── Step 3: Build (skip duplicate lint & tsc checks already verified above) ──
step "Running build..."
SKIP_NEXT_CHECKS=1 DATABASE_URL="${DATABASE_URL:-postgresql://localhost:5432/dummy}" "$PKG_MGR" run build
pass "Build passed"

echo ""
echo -e "${GREEN}══════════════════════════════════════${NC}"
echo -e "${GREEN}  All CI stages passed! ✓${NC}"
echo -e "${GREEN}══════════════════════════════════════${NC}"
