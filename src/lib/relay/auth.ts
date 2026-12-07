// ============================================================
// AI API Relay — Auth Validation (Edge / CF Workers / Node)
// ============================================================

const SHARED_TEXT_ENCODER = new TextEncoder();
const SHARED_TEXT_DECODER = new TextDecoder();

/**
 * Constant-time string comparison compatible with Edge, Cloudflare Workers,
 * and Node.js without requiring `node:crypto`.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = SHARED_TEXT_ENCODER.encode(a);
  const bBytes = SHARED_TEXT_ENCODER.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

export function constantTimeIncludes(candidates: string[], token: string): boolean {
  let matched = false;
  for (const candidate of candidates) {
    if (constantTimeEqual(candidate, token)) {
      matched = true;
    }
  }
  return matched;
}

function base64urlEncode(str: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf8').toString('base64url');
  }
  const bytes = SHARED_TEXT_ENCODER.encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64urlDecode(str: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'base64url').toString('utf8');
  }
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return SHARED_TEXT_DECODER.decode(bytes);
}

import { getBootstrappedApiKey, getEffectiveRelayApiKeys, getEnvRelayApiKeys } from '../admin/bootstrap-auth';

/**
 * Get the signing secret for generating/validating temporary keys.
 * Falls back to the bootstrapped storage key when env vars are unset.
 * Returns null if no secret is configured — never falls back to a hardcoded
 * public constant, preventing forged temporary tokens on misconfigured instances.
 */
async function getSigningSecret(): Promise<string | null> {
  const secret = process.env.RELAY_SIGNING_SECRET?.trim();
  if (secret) return secret;

  // Fallback to first admin key
  const adminKeys = (process.env.RELAY_ADMIN_KEY || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (adminKeys.length > 0) return adminKeys[0];

  // Fallback to first api key
  const apiKeys = (process.env.RELAY_API_KEY || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (apiKeys.length > 0) return apiKeys[0];

  // Fallback to one-time bootstrapped key stored in KV/D1/Disk/Postgres
  const bootstrapped = await getBootstrappedApiKey();
  if (bootstrapped) return bootstrapped;

  return null;
}

const hmacKeyCache: Map<string, Promise<CryptoKey>> = ((globalThis as any).__aiRelayHmacKeyCache ??= new Map());

function getHmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret);
  if (!cached) {
    if (hmacKeyCache.size >= 8) {
      hmacKeyCache.clear();
    }
    const secretData = SHARED_TEXT_ENCODER.encode(secret);
    cached = crypto.subtle
      .importKey('raw', secretData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      .catch((err) => {
        if (hmacKeyCache.get(secret) === cached) {
          hmacKeyCache.delete(secret);
        }
        throw err;
      });
    hmacKeyCache.set(secret, cached);
  }
  return cached;
}

/**
 * Sign payload using HMAC-SHA256. Works in Edge, Cloudflare Workers, and Node.js.
 */
async function signPayload(payloadStr: string, secret: string): Promise<string> {
  const payloadData = SHARED_TEXT_ENCODER.encode(payloadStr);
  const key = await getHmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, payloadData);

  const bytes = new Uint8Array(signature);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Generate a cryptographically signed temporary request key.
 */
export async function generateTempKey(durationSeconds: number): Promise<{ key: string; expiresAt: string }> {
  const secret = await getSigningSecret();
  if (!secret) {
    throw new Error(
      'Signing secret is not configured. Set RELAY_SIGNING_SECRET, RELAY_ADMIN_KEY, or RELAY_API_KEY.'
    );
  }
  const exp = Date.now() + durationSeconds * 1000;
  const payload = {
    exp,
    created: Date.now(),
  };
  const payloadStr = JSON.stringify(payload);
  const payloadBase64 = base64urlEncode(payloadStr);
  const signature = await signPayload(payloadBase64, secret);
  const key = `sk-relay-temp-${payloadBase64}.${signature}`;
  return {
    key,
    expiresAt: new Date(exp).toISOString(),
  };
}

/**
 * Validate a temporary request key.
 */
export async function validateTempKey(token: string): Promise<boolean> {
  try {
    const secret = await getSigningSecret();
    if (!secret) return false;

    const prefix = 'sk-relay-temp-';
    if (!token.startsWith(prefix)) return false;

    const parts = token.slice(prefix.length).split('.');
    if (parts.length !== 2) return false;

    const [payloadBase64, signature] = parts;
    if (!payloadBase64 || !signature) return false;

    const expectedSignature = await signPayload(payloadBase64, secret);
    if (!constantTimeEqual(signature, expectedSignature)) {
      return false;
    }

    const payloadStr = base64urlDecode(payloadBase64);
    const payload = JSON.parse(payloadStr);

    if (typeof payload.exp !== 'number') return false;
    if (Date.now() > payload.exp) {
      return false; // Expired
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Validate the relay API key from Authorization, x-api-key, x-goog-api-key,
 * or Gemini `?key=` query parameter.
 * Returns true if valid, false otherwise.
 */
export async function validateAuth(request: Request): Promise<boolean> {
  const authHeader = request.headers.get('authorization');
  const anthropicKeyHeader = request.headers.get('x-api-key');
  const googKeyHeader = request.headers.get('x-goog-api-key');
  let queryKey = '';
  if (!authHeader && !anthropicKeyHeader && !googKeyHeader) {
    try {
      queryKey = new URL(request.url).searchParams.get('key')?.trim() || '';
    } catch {
      queryKey = '';
    }
  }
  const token =
    authHeader?.replace(/^Bearer\s+/i, '').trim() ||
    anthropicKeyHeader?.trim() ||
    googKeyHeader?.trim() ||
    queryKey ||
    '';
  if (!token) return false;

  if (token.startsWith('sk-relay-temp-')) {
    return await validateTempKey(token);
  }

  // Fast path: check env RELAY_API_KEY without blocking on runtime-settings storage I/O.
  const envKeys = getEnvRelayApiKeys();
  if (envKeys.length > 0 && constantTimeIncludes(envKeys, token)) {
    return true;
  }

  const validKeys = await getEffectiveRelayApiKeys();
  if (validKeys.length === 0) return false;
  return constantTimeIncludes(validKeys, token);
}

/**
 * Get all configured relay API keys.
 */
export function getRelayApiKeys(): string[] {
  return (process.env.RELAY_API_KEY || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
}

/**
 * Validate auth and return error response if invalid.
 * Returns null if auth is valid.
 */
export async function requireAuth(request: Request): Promise<Response | null> {
  if (!(await validateAuth(request))) {
    return new Response(
      JSON.stringify({
        error: {
          message: 'Invalid API key. Provide a valid key in the Authorization header.',
          type: 'authentication_error',
          code: 401,
        },
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }
  return null;
}
