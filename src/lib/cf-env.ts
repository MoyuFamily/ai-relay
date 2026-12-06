// ============================================================
// AI API Relay — CF Bindings Helper
// ============================================================
// Provides access to Cloudflare KV and D1 bindings when running
// on Cloudflare Pages. Returns null outside CF environment.
//
// Uses getCloudflareContext() from @opennextjs/cloudflare so that
// bindings are always request-scoped — no module-level state, no
// race conditions between concurrent requests.
//
// require() is used intentionally (not import) to keep this module
// invisible to TypeScript's global type resolution — a static import
// of @opennextjs/cloudflare would pull in @cloudflare/workers-types
// globally and override DOM types like Response.json() → unknown.

export interface CFEnv {
  KV: import('@cloudflare/workers-types').KVNamespace;
  DB: import('@cloudflare/workers-types').D1Database;
}

const CLOUDFLARE_CONTEXT_SYMBOL = Symbol.for('__cloudflare-context__');

type OpenNextModule = {
  getCloudflareContext: (options?: { async?: boolean }) => any;
};

type NextServerModule = {
  after?: (fn: () => void | Promise<void>) => void;
};

interface CachedRuntimeLoaders {
  openNextLoaded: boolean;
  openNextModule: OpenNextModule | null;
  nextServerLoaded: boolean;
  nextServerAfter: ((fn: () => void | Promise<void>) => void) | null;
}

const runtimeLoaders: CachedRuntimeLoaders = ((globalThis as any).__aiRelayCfRuntimeLoaders ??= {
  openNextLoaded: false,
  openNextModule: null,
  nextServerLoaded: false,
  nextServerAfter: null,
});

function getOpenNextModule(): OpenNextModule | null {
  if (!runtimeLoaders.openNextLoaded) {
    runtimeLoaders.openNextLoaded = true;
    try {
      runtimeLoaders.openNextModule = require('@opennextjs/cloudflare') as OpenNextModule;
    } catch {
      runtimeLoaders.openNextModule = null;
    }
  }
  return runtimeLoaders.openNextModule;
}

function getNextServerAfter(): ((fn: () => void | Promise<void>) => void) | null {
  if (!runtimeLoaders.nextServerLoaded) {
    runtimeLoaders.nextServerLoaded = true;
    try {
      const nextServer = require('next/server') as NextServerModule;
      runtimeLoaders.nextServerAfter =
        typeof nextServer?.after === 'function' ? nextServer.after : null;
    } catch {
      runtimeLoaders.nextServerAfter = null;
    }
  }
  return runtimeLoaders.nextServerAfter;
}

function getCloudflareContextFromGlobal(): any {
  return (globalThis as any)[CLOUDFLARE_CONTEXT_SYMBOL];
}

function isCloudflareWorkersRuntime(): boolean {
  if (process.env.CF_PAGES === '1') return true;
  if (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') {
    return true;
  }
  return false;
}

function shouldSkipCloudflareContext(): boolean {
  return (
    process.env.NEXT_PHASE === 'phase-production-build' ||
    process.env.VERCEL === '1' ||
    !!process.env.VERCEL_ENV ||
    !!process.env.VERCEL_URL
  );
}

export function getCFEnvSync(): CFEnv | null {
  if (shouldSkipCloudflareContext()) {
    return null;
  }

  // Fast path: @opennextjs/cloudflare stores the request-scoped context directly on
  // globalThis[Symbol.for('__cloudflare-context__')]. Checking it first avoids
  // repeated require() disk probes and Error stack allocations on Docker/VPS/CLI/tests.
  const context = getCloudflareContextFromGlobal();
  if (context && context.env) {
    const env = context.env as Partial<CFEnv>;
    // Only treat context as Cloudflare if real CF bindings exist or we are in workerd/CF_PAGES.
    if (env.KV || env.DB || isCloudflareWorkersRuntime()) {
      return context.env as unknown as CFEnv;
    }
  }
  return null;
}

export async function getCFEnv(): Promise<CFEnv | null> {
  const syncEnv = getCFEnvSync();
  if (syncEnv) return syncEnv;

  if (shouldSkipCloudflareContext()) {
    return null;
  }

  // Avoid invoking @opennextjs/cloudflare's Wrangler dev fallback in standard Node.js
  // servers (Docker / VPS `next start`), which writes an empty `{ env: {} }` onto
  // globalThis.__cloudflare-context__ and breaks File/Postgres storage detection.
  if (process.env.NEXT_RUNTIME === 'nodejs' && !isCloudflareWorkersRuntime()) {
    return null;
  }

  // Outside workerd/CF_PAGES/Next dev, skip async wrangler lookup when no context symbol exists.
  if (!isCloudflareWorkersRuntime() && process.env.NODE_ENV !== 'development') {
    return null;
  }

  const openNext = getOpenNextModule();
  if (!openNext) return null;

  try {
    const context = await openNext.getCloudflareContext({ async: true });
    if (context && context.env) {
      const env = context.env as Partial<CFEnv>;
      if (env.KV || env.DB || isCloudflareWorkersRuntime()) {
        return context.env as unknown as CFEnv;
      }
    }
  } catch {}
  return null;
}

export function isCloudflareSync(): boolean {
  return getCFEnvSync() !== null;
}

export async function isCloudflare(): Promise<boolean> {
  return (await getCFEnv()) !== null;
}

/**
 * Run best-effort background work without blocking the response.
 *
 * - On Cloudflare Workers/Pages: hands the promise to `ctx.waitUntil()` so the
 *   worker stays alive for D1/KV writes after the response stream closes.
 * - On Vercel (Fluid Compute) / Next.js 15: registers the promise with
 *   `after()` from `next/server` (which maps to Vercel `waitUntil`) when inside
 *   a Next.js request scope, preventing serverless freeze from dropping writes.
 * - Outside a request scope (e.g. unit tests, CLI server, or post-return stream
 *   callbacks): degrades gracefully to plain fire-and-forget.
 * Errors are always swallowed — this is never load-bearing.
 */
export function runAfterResponse(work: () => Promise<void>): void {
  let promise: Promise<void>;
  try {
    promise = work();
  } catch {
    // Synchronous throw in the work factory — nothing to wait on.
    return;
  }
  const settled = promise.catch(() => {});

  if (!shouldSkipCloudflareContext()) {
    const context = getCloudflareContextFromGlobal();
    if (context && typeof context.ctx?.waitUntil === 'function') {
      context.ctx.waitUntil(settled);
      return;
    }
  }

  // Next.js 15 `after()` — hooks Vercel `waitUntil` automatically when called
  // synchronously inside a route handler request scope. Skip outside Next.js runtimes
  // (CLI / unit tests) so we avoid throwing a request-scope error on every call.
  if (process.env.VERCEL || process.env.VERCEL_ENV || process.env.NEXT_RUNTIME) {
    const afterFn = getNextServerAfter();
    if (afterFn) {
      try {
        afterFn(() => settled);
      } catch {
        // Outside a Next.js request scope (post-return stream, background timers) —
        // the fire-and-forget `settled` promise above still runs.
      }
    }
  }
}

export interface AfterStreamHook {
  /** Schedule post-stream work and release the deferred waitUntil promise when done. */
  schedule(work: () => Promise<void>): void;
  /** Release the deferred waitUntil promise without extra work (e.g. on cancel/error). */
  complete(): void;
}

/**
 * Create a deferred post-stream hook synchronously inside a Next.js route handler
 * BEFORE returning a streaming `Response`.
 *
 * Next.js 15 `after()` must be called synchronously during the request lifecycle
 * (not later inside `ReadableStream.pull()`). Calling this helper inside `POST()`
 * registers a deferred promise with `after()` upfront, so Vercel `waitUntil` keeps
 * the Fluid Compute instance alive until post-stream usage/log writes settle —
 * allowing `controller.close()` to flush to the client immediately.
 */
export function createAfterStreamHook(): AfterStreamHook {
  let resolveDeferred: (() => void) | null = null;
  let settled = false;

  const finish = () => {
    if (settled) return;
    settled = true;
    resolveDeferred?.();
    resolveDeferred = null;
  };

  // Register a deferred waitUntil upfront synchronously inside the route handler
  // on both Vercel (Fluid Compute `after()`) and Cloudflare Workers (`ctx.waitUntil`)
  // so post-stream usage/log writes stay alive even after `controller.close()`
  // without relying on AsyncLocalStorage propagation inside `ReadableStream.pull()`.
  const needsDeferredWaitUntil =
    Boolean(process.env.VERCEL || process.env.VERCEL_ENV) ||
    (!shouldSkipCloudflareContext() && typeof getCloudflareContextFromGlobal()?.ctx?.waitUntil === 'function');

  if (needsDeferredWaitUntil) {
    const deferred = new Promise<void>((resolve) => {
      resolveDeferred = resolve;
    });
    runAfterResponse(() => deferred);
  }

  return {
    schedule(work: () => Promise<void>): void {
      Promise.resolve()
        .then(work)
        .catch(() => {})
        .finally(finish);
    },
    complete(): void {
      finish();
    },
  };
}
