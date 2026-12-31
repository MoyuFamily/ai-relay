// ============================================================
// AI API Relay — Rate Limiting & 429 Protection
// ============================================================
//
// Three-layer defense against upstream rate limits:
//
// 1. Token Bucket — proactive rate limiting per provider
//    Prevents triggering 429s in the first place.
//
// 2. Circuit Breaker — stops requests after consecutive failures
//    Avoids hammering a rate-limited provider.
//
// 3. Exponential Backoff — reactive delay after 429 responses
//    With jitter to avoid thundering herd.
//
// All three are keyed by provider name. State is in-memory
// (resets on cold start), which is fine for a single-process relay.

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Exponential backoff parameters */
const BACKOFF_BASE_MS = 1_000;        // 1s initial delay
const BACKOFF_MAX_MS = 60_000;        // 60s max delay
const BACKOFF_MULTIPLIER = 2;         // double each retry
const JITTER_FACTOR = 0.3;            // ±30% random jitter

/** Circuit breaker parameters */
export const CIRCUIT_BREAKER_THRESHOLD = 5;  // consecutive 429/5xx failures to trip
export const CIRCUIT_BREAKER_RESET_MS = 120_000;  // 2min cooldown before half-open
export const CIRCUIT_BREAKER_PROBE_TIMEOUT_MS = 30_000;  // max lease for a single half-open probe

/** Token bucket parameters */
const TOKEN_BUCKET_CAPACITY = 60;     // max burst size
const TOKEN_BUCKET_REFILL_RATE = 1;   // tokens per second (= 60/min)

// ---------------------------------------------------------------------------
// Exponential Backoff
// ---------------------------------------------------------------------------

/**
 * Calculate backoff delay with jitter.
 * Returns milliseconds to wait before next retry.
 */
export function getBackoffDelay(attempt: number): number {
  const exponential = Math.min(
    BACKOFF_BASE_MS * Math.pow(BACKOFF_MULTIPLIER, attempt),
    BACKOFF_MAX_MS
  );
  // Add jitter: ±JITTER_FACTOR of the exponential delay
  const jitter = exponential * JITTER_FACTOR * (Math.random() * 2 - 1);
  return Math.max(0, Math.floor(exponential + jitter));
}

/**
 * Sleep for the backoff delay. Returns actual delay in ms.
 */
export async function backoffSleep(attempt: number): Promise<number> {
  const delay = getBackoffDelay(attempt);
  await new Promise(resolve => setTimeout(resolve, delay));
  return delay;
}

// ---------------------------------------------------------------------------
// Circuit Breaker (per-provider)
// ---------------------------------------------------------------------------

type CircuitState = 'closed' | 'open' | 'half-open';

interface CircuitBreakerState {
  state: CircuitState;
  consecutiveFailures: number;
  lastFailureAt: number;
  openedAt: number;
  probeInFlight: boolean;
  probeStartedAt: number;
  probeGeneration: number;
  probeToken?: number;
  lastFailureStatus?: number;
  lastFailureReason?: string;
}

export interface CircuitAllowResult {
  allowed: boolean;
  probeToken?: number;
}

export interface CircuitFailureResult {
  state: CircuitState;
  openedNow: boolean;
  consecutiveFailures: number;
  threshold: number;
  cooldownMs: number;
  lastFailureStatus?: number;
  ignoredStaleProbe?: boolean;
}

interface SharedRateLimiterState {
  circuits: Map<string, CircuitBreakerState>;
  buckets: Map<string, TokenBucket>;
}

interface TokenBucket {
  tokens: number;
  lastRefillAt: number;
}

const sharedRateLimiterState: SharedRateLimiterState = ((globalThis as any).__aiRelayRateLimiterState ??= {
  circuits: new Map<string, CircuitBreakerState>(),
  buckets: new Map<string, TokenBucket>(),
});

const circuits = sharedRateLimiterState.circuits;

function getCircuit(provider: string): CircuitBreakerState {
  let circuit = circuits.get(provider);
  if (!circuit) {
    circuit = {
      state: 'closed',
      consecutiveFailures: 0,
      lastFailureAt: 0,
      openedAt: 0,
      probeInFlight: false,
      probeStartedAt: 0,
      probeGeneration: 0,
    };
    circuits.set(provider, circuit);
  }
  return circuit;
}

function issueProbeLease(circuit: CircuitBreakerState, now: number): number {
  circuit.probeGeneration += 1;
  circuit.probeInFlight = true;
  circuit.probeStartedAt = now;
  circuit.probeToken = circuit.probeGeneration;
  return circuit.probeToken;
}

function clearProbeLease(circuit: CircuitBreakerState): void {
  circuit.probeInFlight = false;
  circuit.probeStartedAt = 0;
  circuit.probeToken = undefined;
}

function isStaleOrUnauthorizedProbe(circuit: CircuitBreakerState, probeToken?: number): boolean {
  if (probeToken !== undefined) {
    return (
      circuit.state !== 'half-open' ||
      !circuit.probeInFlight ||
      circuit.probeToken !== probeToken
    );
  }
  // Untokened callers cannot settle an active half-open probe owned by a lease token.
  return circuit.state === 'half-open' && circuit.probeInFlight && circuit.probeToken !== undefined;
}

/**
 * Check if the circuit allows a request through and issue a unique monotonic
 * lease token whenever a `half-open` probe slot is acquired or reclaimed.
 */
export function circuitAllows(
  provider: string,
  probeTimeoutMs: number = CIRCUIT_BREAKER_PROBE_TIMEOUT_MS
): CircuitAllowResult {
  const circuit = getCircuit(provider);
  const now = Date.now();

  if (circuit.state === 'closed') return { allowed: true };

  if (circuit.state === 'open') {
    if (now - circuit.openedAt >= CIRCUIT_BREAKER_RESET_MS) {
      circuit.state = 'half-open';
      const probeToken = issueProbeLease(circuit, now);
      return { allowed: true, probeToken };
    }
    return { allowed: false };
  }

  if (circuit.probeInFlight) {
    if (now - circuit.probeStartedAt >= probeTimeoutMs) {
      const probeToken = issueProbeLease(circuit, now);
      return { allowed: true, probeToken };
    }
    return { allowed: false };
  }

  const probeToken = issueProbeLease(circuit, now);
  return { allowed: true, probeToken };
}

/**
 * Release an active half-open probe lease only when `probeToken` matches the
 * currently active lease token (prevents stale timed-out probes from releasing
 * a newer probe's lease).
 */
export function releaseHalfOpenProbe(provider: string, probeToken?: number): boolean {
  if (probeToken === undefined) return false;
  const circuit = circuits.get(provider);
  if (
    !circuit ||
    circuit.state !== 'half-open' ||
    !circuit.probeInFlight ||
    circuit.probeToken !== probeToken
  ) {
    return false;
  }
  clearProbeLease(circuit);
  return true;
}

/**
 * Record a successful response. Resets the circuit to closed unless the caller
 * presents a stale half-open probe token or tries to settle an active probe
 * owned by another caller.
 */
export function circuitRecordSuccess(provider: string, probeToken?: number): boolean {
  const circuit = getCircuit(provider);
  if (isStaleOrUnauthorizedProbe(circuit, probeToken)) {
    return false;
  }
  circuit.state = 'closed';
  circuit.consecutiveFailures = 0;
  clearProbeLease(circuit);
  circuit.lastFailureStatus = undefined;
  circuit.lastFailureReason = undefined;
  return true;
}

/**
 * Record an upstream failure (429 rate-limit, 5xx server error, or 504 timeout).
 * Validates `probeToken` so an expired half-open probe arriving late cannot
 * clobber a replacement probe's active lease or re-open a newly recovered circuit.
 */
export function circuitRecordFailure(
  provider: string,
  statusCode?: number,
  reason?: string,
  probeToken?: number
): CircuitFailureResult {
  const circuit = getCircuit(provider);
  if (isStaleOrUnauthorizedProbe(circuit, probeToken)) {
    return {
      state: circuit.state,
      openedNow: false,
      consecutiveFailures: circuit.consecutiveFailures,
      threshold: CIRCUIT_BREAKER_THRESHOLD,
      cooldownMs: CIRCUIT_BREAKER_RESET_MS,
      lastFailureStatus: circuit.lastFailureStatus,
      ignoredStaleProbe: true,
    };
  }

  const prevState = circuit.state;
  const now = Date.now();
  circuit.consecutiveFailures += 1;
  circuit.lastFailureAt = now;
  clearProbeLease(circuit);
  if (statusCode !== undefined) {
    circuit.lastFailureStatus = statusCode;
  }
  if (reason !== undefined) {
    circuit.lastFailureReason = reason;
  }

  let openedNow = false;
  if (prevState === 'half-open' || circuit.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
    circuit.state = 'open';
    circuit.openedAt = now;
    openedNow = prevState !== 'open';
  }

  return {
    state: circuit.state,
    openedNow,
    consecutiveFailures: circuit.consecutiveFailures,
    threshold: CIRCUIT_BREAKER_THRESHOLD,
    cooldownMs: CIRCUIT_BREAKER_RESET_MS,
    lastFailureStatus: circuit.lastFailureStatus,
  };
}

/**
 * Record a 429 failure. May trip the circuit to open.
 */
export function circuitRecord429(provider: string, probeToken?: number): CircuitFailureResult {
  return circuitRecordFailure(provider, 429, 'HTTP 429', probeToken);
}

/**
 * Record a 5xx / timeout failure. May trip the circuit to open.
 */
export function circuitRecord5xx(
  provider: string,
  statusCode = 500,
  reason?: string,
  probeToken?: number
): CircuitFailureResult {
  return circuitRecordFailure(provider, statusCode, reason ?? `HTTP ${statusCode}`, probeToken);
}

/**
 * Get circuit breaker status for diagnostics.
 */
export function getCircuitStatus(
  provider: string,
  probeTimeoutMs: number = CIRCUIT_BREAKER_PROBE_TIMEOUT_MS
): {
  state: CircuitState;
  consecutiveFailures: number;
  cooldownRemainingMs: number;
  probeInFlight?: boolean;
  lastFailureStatus?: number;
} {
  const circuit = getCircuit(provider);
  const now = Date.now();
  const cooldownRemainingMs =
    circuit.state === 'open'
      ? Math.max(0, CIRCUIT_BREAKER_RESET_MS - (now - circuit.openedAt))
      : circuit.state === 'half-open' && circuit.probeInFlight
        ? Math.max(0, probeTimeoutMs - (now - circuit.probeStartedAt))
        : 0;
  return {
    state: circuit.state,
    consecutiveFailures: circuit.consecutiveFailures,
    cooldownRemainingMs,
    ...(circuit.state === 'half-open' ? { probeInFlight: circuit.probeInFlight } : {}),
    ...(circuit.lastFailureStatus !== undefined ? { lastFailureStatus: circuit.lastFailureStatus } : {}),
  };
}

// ---------------------------------------------------------------------------
// Token Bucket (per-provider)
// ---------------------------------------------------------------------------

const buckets = sharedRateLimiterState.buckets;

function getBucket(provider: string): TokenBucket {
  let bucket = buckets.get(provider);
  if (!bucket) {
    bucket = {
      tokens: TOKEN_BUCKET_CAPACITY,
      lastRefillAt: Date.now(),
    };
    buckets.set(provider, bucket);
  }
  return bucket;
}

/**
 * Try to consume a token. Returns true if allowed, false if rate limited.
 */
export function tokenBucketConsume(provider: string): boolean {
  const bucket = getBucket(provider);
  const now = Date.now();

  // Refill tokens based on elapsed time
  const elapsed = (now - bucket.lastRefillAt) / 1000;
  bucket.tokens = Math.min(
    TOKEN_BUCKET_CAPACITY,
    bucket.tokens + elapsed * TOKEN_BUCKET_REFILL_RATE
  );
  bucket.lastRefillAt = now;

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return true;
  }
  return false;
}

/**
 * Get token bucket status for diagnostics.
 */
export function getTokenBucketStatus(provider: string): {
  tokens: number;
  capacity: number;
} {
  const bucket = getBucket(provider);
  // Refill before reporting
  const now = Date.now();
  const elapsed = (now - bucket.lastRefillAt) / 1000;
  const currentTokens = Math.min(
    TOKEN_BUCKET_CAPACITY,
    bucket.tokens + elapsed * TOKEN_BUCKET_REFILL_RATE
  );
  return {
    tokens: Math.floor(currentTokens),
    capacity: TOKEN_BUCKET_CAPACITY,
  };
}

// ---------------------------------------------------------------------------
// Unified Rate Limiter — combines all three layers
// ---------------------------------------------------------------------------

export interface RateLimitDecision {
  allowed: boolean;
  circuitOpen?: boolean;
  halfOpenBusy?: boolean;
  acquiredHalfOpenProbe?: boolean;
  halfOpenProbeToken?: number;
  lastFailureStatus?: number;
  reason?: string;
  retryAfterMs?: number;
}

/**
 * Check if a request to the given provider should proceed.
 * Combines token bucket + circuit breaker checks.
 *
 * Call this BEFORE making the upstream request.
 */
export function checkRateLimit(
  provider: string,
  options?: { probeTimeoutMs?: number }
): RateLimitDecision {
  const probeTimeoutMs = options?.probeTimeoutMs ?? CIRCUIT_BREAKER_PROBE_TIMEOUT_MS;

  // Layer 1: Circuit breaker
  const allowResult = circuitAllows(provider, probeTimeoutMs);
  if (!allowResult.allowed) {
    const status = getCircuitStatus(provider, probeTimeoutMs);
    const lastLabel = status.lastFailureStatus ? `, last HTTP ${status.lastFailureStatus}` : '';
    if (status.state === 'half-open') {
      return {
        allowed: false,
        circuitOpen: true,
        halfOpenBusy: true,
        lastFailureStatus: status.lastFailureStatus,
        reason: `circuit breaker half-open probe already in flight for ${provider} (retry in ${Math.max(1, Math.ceil(status.cooldownRemainingMs / 1000))}s)`,
        retryAfterMs: Math.max(1_000, status.cooldownRemainingMs),
      };
    }
    return {
      allowed: false,
      circuitOpen: true,
      lastFailureStatus: status.lastFailureStatus,
      reason: `circuit breaker open for ${provider} (${status.consecutiveFailures} consecutive failures${lastLabel}, cooldown ${Math.ceil(status.cooldownRemainingMs / 1000)}s remaining)`,
      retryAfterMs: status.cooldownRemainingMs,
    };
  }

  const probeToken = allowResult.probeToken;
  const acquiredHalfOpenProbe = probeToken !== undefined;

  // Layer 2: Token bucket
  if (!tokenBucketConsume(provider)) {
    if (acquiredHalfOpenProbe) {
      releaseHalfOpenProbe(provider, probeToken);
    }
    return {
      allowed: false,
      reason: `rate limit exceeded for ${provider} (token bucket empty)`,
      retryAfterMs: 1000, // Retry in 1s when a token refills
    };
  }

  return {
    allowed: true,
    ...(acquiredHalfOpenProbe
      ? { acquiredHalfOpenProbe: true, halfOpenProbeToken: probeToken }
      : {}),
  };
}

/**
 * Record a 429 response from the upstream provider.
 * Updates circuit breaker state.
 */
export function record429(provider: string, probeToken?: number): CircuitFailureResult {
  return circuitRecord429(provider, probeToken);
}

/**
 * Record a 5xx or timeout failure from the upstream provider.
 * Updates circuit breaker state.
 */
export function record5xx(
  provider: string,
  statusCode = 500,
  reason?: string,
  probeToken?: number
): CircuitFailureResult {
  return circuitRecord5xx(provider, statusCode, reason, probeToken);
}

/**
 * Record a successful response from the upstream provider.
 * Resets circuit breaker.
 */
export function recordSuccess(provider: string, probeToken?: number): boolean {
  return circuitRecordSuccess(provider, probeToken);
}

export function __resetRateLimiterForTests(): void {
  circuits.clear();
  buckets.clear();
}

/**
 * Get full rate limiter diagnostics for all providers.
 */
export function getRateLimiterStats(): Record<string, {
  circuit: ReturnType<typeof getCircuitStatus>;
  tokenBucket: ReturnType<typeof getTokenBucketStatus>;
}> {
  const providers = new Set([
    ...circuits.keys(),
    ...buckets.keys(),
  ]);
  const stats: Record<string, any> = {};
  for (const p of providers) {
    stats[p] = {
      circuit: getCircuitStatus(p),
      tokenBucket: getTokenBucketStatus(p),
    };
  }
  return stats;
}
