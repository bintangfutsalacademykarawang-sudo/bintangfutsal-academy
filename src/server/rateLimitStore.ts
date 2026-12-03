import crypto from 'node:crypto';
import {
  DEFAULT_PARENT_LOGIN_RATE_LIMIT,
  DEFAULT_PARENT_PASSWORD_RATE_LIMIT,
  DEFAULT_PARENT_SWITCH_RATE_LIMIT,
  hashPhoneForIndex,
  type RateLimitConfig,
  type RateLimitSubjectParams,
} from './loginRateLimiter.js';
import { normalizeStudentIdInput } from './trustedBackendService.js';

/**
 * BFA HUB — PHASE 3B.7.4 TASK E / STAGE E2.1-R2 (ARCH-OPEN-01)
 * Distributed Rate Limit Store Foundation (Local-Only Security Remediation)
 *
 * SECURITY & ARCHITECTURAL INVARIANTS:
 * 1. Mandatory Strong HMAC in Distributed Mode (E-01):
 *    - On deployment runtimes (`VERCEL=1`, `VERCEL_ENV=production|preview`) or explicit
 *      `BFA_RATE_LIMIT_BACKEND=redis`, `BFA_RATE_LIMIT_HMAC_SECRET` (>= 32 UTF-8 bytes) is
 *      MANDATORY. Missing, whitespace-only, or weak secrets fail closed; NEVER silently fall
 *      back to unkeyed SHA-256 for external Redis storage.
 *    - OPERATIONAL PREREQUISITE: `BFA_RATE_LIMIT_HMAC_SECRET` MUST be identical across all
 *      deployed serverless instances. This module cannot automatically detect secret mismatches
 *      across stateless instances without an external coordination channel.
 * 2. Zero-PII Keys & Payloads:
 *    - Raw WhatsApp phone numbers, Student IDs, actor UIDs, client IPs, passwords, tokens,
 *      and HMAC secrets are NEVER stored in Redis keys, Redis values, logs, diagnostics, or errors.
 * 3. Redis Cluster Hash-Slot Affinity:
 *    - All keys referenced inside any Lua script share the identical `{bfa_parent_auth}` hash tag.
 * 4. Authoritative Server Clock & Explicit Integer Formatting (A-01):
 *    - Redis Lua scripts use `redis.call('TIME')` and `string.format('%.0f', value)` for all
 *      timestamp/score/cutoff string conversions (Lua 5.1 safe).
 * 5. Attempt Ownership, Idempotent `recordSuccess()`, & Stale-Attempt Preservation (B-01 & A-02):
 *    - Pending hits are stored as `<nowMs>:p:<attemptId>` (128-bit CSPRNG).
 *    - `confirmFailure()` transitions `:p:<attemptId>` -> `:f:<attemptId>` and deletes matching
 *      tentative identity/group locks; confirmed-failed attempts can NEVER be resolved by `recordSuccess()`.
 *    - `recordSuccess()` verifies that `:p:<attemptId>` still exists in `idKey`, preserves any
 *      newer hits (`score > attemptTs`) and concurrent same-ms hits, is strictly idempotent on
 *      replay, and properly refunds/clears a sibling's own tentative group lock on `groupLimit`
 *      without deleting other siblings' hits or unlocking another attempt's lockout.
 * 6. Single Deadline Timeout Budget & Strict Transport Security (C-01, C-02, G-01..G-04):
 *    - `EVALSHA` and max-1 `^NOSCRIPT\b` fallback `EVAL` share ONE absolute deadline.
 *    - `fetch` enforces `redirect: 'error'` and rejects non-HTTPS, credentials, queries, fragments,
 *      non-root paths, localhost, loopback, link-local, metadata (`169.254.169.254`), and IP literals.
 * 7. Non-Destructive Preflight Capacity Checks & Lease Parity (D-01, D-02):
 *    - `InMemoryRateLimitStore.confirmFailure()` checks `expiresAt > now` (matching Redis `PX`).
 *    - `InMemoryRateLimitStore.consumeSubject()` plans evictions before mutating any map so
 *      `CAPACITY_LIMIT` never causes partial eviction of unrelated live buckets.
 *
 * UNVERIFIED PROVIDER PREREQUISITES (NOT VERIFIED AGAINST REAL REDIS / UPSTASH):
 * - All 5 Lua scripts have NOT been parsed or executed against a real Redis/Lua 5.1 engine yet.
 * - Upstash Redis tier support for multi-key Lua `EVALSHA`/`EVAL` and `TIME` + write replication.
 * - Upstash Redis `maxmemory-policy` (`noeviction` vs managed eviction) under memory pressure.
 * - Actual cross-region latency, quotas, SLA, and credential rotation procedures.
 */

export type RateLimitScope = 'parent_login' | 'parent_password' | 'parent_switch';

export type RateLimitBackendName =
  | 'upstash-redis'
  | 'in-memory'
  | 'fail-closed-unconfigured';

export type DistributedRateLimitReason =
  | 'IDENTITY_LIMIT'
  | 'IP_LIMIT'
  | 'CAPACITY_LIMIT'
  | 'STORE_UNAVAILABLE';

export interface AsyncRateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
  reason?: DistributedRateLimitReason;
  attemptId?: string;
}

export interface DistributedRateLimitConfig {
  windowMs: number;
  maxIdentityAttempts: number;
  maxIpAttempts: number;
  tentativeLeaseMs: number;
  operationTimeoutMs: number;
  maxTrackedKeys: number;
  maxGroupKeys: number;
  maxLockedKeys: number;
  maxTentativeKeys: number;
  sweepIntervalMs: number;
}

export interface ResolvedRateLimitKeys {
  scope: RateLimitScope;
  ipKey: string;
  identityKey: string;
  groupKey: string;
  groupLimit: number;
}

export interface RedisKeyBundle {
  ipKey: string;
  identityKey: string;
  lockIdentityKey: string;
  tentativeIdentityKey: string;
  groupKey: string;
  lockGroupKey: string;
  tentativeGroupKey: string;
}

export interface RateLimitStore {
  readonly backendName: RateLimitBackendName;

  consumeIpOnly(params: {
    scope: RateLimitScope;
    ipKey: string;
    attemptId: string;
    config: DistributedRateLimitConfig;
    nowOverrideMs?: number;
  }): Promise<AsyncRateLimitCheckResult>;

  consumeSubject(params: {
    keys: ResolvedRateLimitKeys;
    attemptId: string;
    skipIpCheck: boolean;
    config: DistributedRateLimitConfig;
    nowOverrideMs?: number;
  }): Promise<AsyncRateLimitCheckResult>;

  confirmFailure(params: {
    scope: RateLimitScope;
    identityKey: string;
    groupKey?: string;
    attemptId: string;
    operationTimeoutMs?: number;
    nowOverrideMs?: number;
  }): Promise<boolean>;

  recordSuccess(params: {
    keys: ResolvedRateLimitKeys;
    attemptId: string;
    config: DistributedRateLimitConfig;
    nowOverrideMs?: number;
  }): Promise<boolean>;

  checkOnly(params: {
    keys: ResolvedRateLimitKeys;
    skipIpCheck: boolean;
    config: DistributedRateLimitConfig;
    nowOverrideMs?: number;
  }): Promise<AsyncRateLimitCheckResult>;

  ping?(): Promise<boolean>;
}

export interface AsyncLoginRateLimiter {
  readonly scope: RateLimitScope;
  readonly backendName: RateLimitBackendName;

  checkAndConsumeIpOnly(params: {
    sourceIp: string;
    now?: number;
  }): Promise<AsyncRateLimitCheckResult>;

  checkAndConsume(params: RateLimitSubjectParams): Promise<AsyncRateLimitCheckResult>;

  confirmFailure(params: {
    phone?: string;
    actorId?: string;
    studentId?: string;
    attemptId?: string;
    now?: number;
  }): Promise<boolean>;

  recordSuccess(params: {
    sourceIp?: string;
    phone?: string;
    actorId?: string;
    studentId?: string;
    attemptId?: string;
    now?: number;
  }): Promise<boolean>;

  checkOnly(params: RateLimitSubjectParams): Promise<AsyncRateLimitCheckResult>;

  ping(): Promise<boolean>;
}

export const REDIS_RATE_LIMIT_HASH_TAG = '{bfa_parent_auth}';
export const DEFAULT_OPERATION_TIMEOUT_MS = 2000;
export const MIN_OPERATION_TIMEOUT_MS = 300;
export const MAX_OPERATION_TIMEOUT_MS = 5000;
export const DEFAULT_TENTATIVE_LEASE_MS = 30_000;
export const MIN_TENTATIVE_LEASE_MS = 1_000;
export const MAX_TENTATIVE_LEASE_MS = 120_000;
export const MIN_HMAC_SECRET_BYTES = 32;
export const MAX_IN_MEMORY_BOUND_CEILING = 100_000;

const VALID_SCOPES: ReadonlySet<RateLimitScope> = new Set([
  'parent_login',
  'parent_password',
  'parent_switch',
]);

const VALID_BACKEND_CONFIG_VALUES: ReadonlySet<string> = new Set(['', 'redis', 'memory']);

const SCOPE_DEFAULT_CONFIGS: Record<RateLimitScope, Required<RateLimitConfig>> = {
  parent_login: DEFAULT_PARENT_LOGIN_RATE_LIMIT,
  parent_password: DEFAULT_PARENT_PASSWORD_RATE_LIMIT,
  parent_switch: DEFAULT_PARENT_SWITCH_RATE_LIMIT,
};

function sanitizePositiveInt(
  value: number | undefined,
  fallback: number,
  maxCeiling?: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const floored = Math.max(1, Math.floor(value));
  return typeof maxCeiling === 'number' ? Math.min(maxCeiling, floored) : floored;
}

export function clampOperationTimeoutMs(raw?: number | string): number {
  let parsed: number | undefined;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    parsed = Number(raw.trim());
  }
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
    return DEFAULT_OPERATION_TIMEOUT_MS;
  }
  return Math.min(
    MAX_OPERATION_TIMEOUT_MS,
    Math.max(MIN_OPERATION_TIMEOUT_MS, Math.floor(parsed))
  );
}

/**
 * Validates and clamps `BFA_RATE_LIMIT_TENTATIVE_LEASE_MS` (F-03).
 * - Undefined or empty string -> valid, uses default `min(DEFAULT_TENTATIVE_LEASE_MS, windowMs)`.
 * - Rejects NaN, Infinity, -Infinity, zero, negative numbers, and non-numeric strings.
 * - Valid values are clamped to `[min(MIN_TENTATIVE_LEASE_MS, windowMs), min(MAX_TENTATIVE_LEASE_MS, windowMs)]`.
 */
export function parseTentativeLeaseMs(
  raw: number | string | undefined,
  windowMs: number
): { valid: true; leaseMs: number } | { valid: false } {
  const safeWindow = sanitizePositiveInt(windowMs, DEFAULT_PARENT_LOGIN_RATE_LIMIT.windowMs);
  const effectiveMin = Math.min(MIN_TENTATIVE_LEASE_MS, safeWindow);
  const effectiveMax = Math.min(MAX_TENTATIVE_LEASE_MS, safeWindow);

  if (raw === undefined) {
    return { valid: true, leaseMs: Math.min(DEFAULT_TENTATIVE_LEASE_MS, effectiveMax) };
  }

  let parsed: number;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { valid: true, leaseMs: Math.min(DEFAULT_TENTATIVE_LEASE_MS, effectiveMax) };
    }
    if (!/^[0-9]+(?:\.[0-9]+)?$/.test(trimmed)) {
      return { valid: false };
    }
    parsed = Number(trimmed);
  } else {
    return { valid: false };
  }

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { valid: false };
  }

  const floored = Math.floor(parsed);
  if (floored <= 0) {
    return { valid: false };
  }

  return {
    valid: true,
    leaseMs: Math.min(effectiveMax, Math.max(effectiveMin, floored)),
  };
}

/**
 * Validates `BFA_RATE_LIMIT_HMAC_SECRET` (E-01).
 * - Rejects empty, whitespace-only, or secrets shorter than 32 UTF-8 bytes.
 * - Never includes the secret value in return metadata.
 */
export function validateHmacSecret(
  rawSecret: string | undefined
): { valid: true; secret: string } | { valid: false; reason: 'MISSING' | 'TOO_SHORT' } {
  if (typeof rawSecret !== 'string') {
    return { valid: false, reason: 'MISSING' };
  }
  const trimmed = rawSecret.trim();
  if (trimmed.length === 0) {
    return { valid: false, reason: 'MISSING' };
  }
  if (Buffer.byteLength(trimmed, 'utf8') < MIN_HMAC_SECRET_BYTES) {
    return { valid: false, reason: 'TOO_SHORT' };
  }
  return { valid: true, secret: trimmed };
}

export function normalizeDistributedRateLimitConfig(
  scope: RateLimitScope,
  overrides?: Partial<DistributedRateLimitConfig>
): DistributedRateLimitConfig {
  const base = SCOPE_DEFAULT_CONFIGS[scope] || DEFAULT_PARENT_LOGIN_RATE_LIMIT;
  const windowMs = sanitizePositiveInt(overrides?.windowMs, base.windowMs);
  const maxIdentityAttempts = sanitizePositiveInt(
    overrides?.maxIdentityAttempts,
    base.maxIdentityAttempts
  );
  const maxIpAttempts = sanitizePositiveInt(overrides?.maxIpAttempts, base.maxIpAttempts);
  const maxTrackedKeys = sanitizePositiveInt(
    overrides?.maxTrackedKeys,
    base.maxTrackedKeys,
    MAX_IN_MEMORY_BOUND_CEILING
  );
  const maxGroupKeys = sanitizePositiveInt(
    overrides?.maxGroupKeys,
    maxTrackedKeys,
    MAX_IN_MEMORY_BOUND_CEILING
  );
  const maxLockedKeys = sanitizePositiveInt(
    overrides?.maxLockedKeys,
    maxTrackedKeys,
    MAX_IN_MEMORY_BOUND_CEILING
  );
  const maxTentativeKeys = sanitizePositiveInt(
    overrides?.maxTentativeKeys,
    maxLockedKeys,
    MAX_IN_MEMORY_BOUND_CEILING
  );
  const leaseParsed = parseTentativeLeaseMs(overrides?.tentativeLeaseMs, windowMs);
  const tentativeLeaseMs = leaseParsed.valid
    ? leaseParsed.leaseMs
    : Math.min(DEFAULT_TENTATIVE_LEASE_MS, windowMs);

  return {
    windowMs,
    maxIdentityAttempts,
    maxIpAttempts,
    tentativeLeaseMs,
    operationTimeoutMs: clampOperationTimeoutMs(overrides?.operationTimeoutMs),
    maxTrackedKeys,
    maxGroupKeys,
    maxLockedKeys,
    maxTentativeKeys,
    sweepIntervalMs: sanitizePositiveInt(overrides?.sweepIntervalMs, base.sweepIntervalMs),
  };
}

/**
 * Generates a cryptographically secure 128-bit opaque attempt identifier (32 lowercase hex chars).
 * Globally unique across serverless instances and unguessable by external clients.
 */
export function generateAttemptId(): string {
  return crypto.randomBytes(16).toString('hex');
}

function hashRateLimitComponent(
  raw: string,
  hmacSecret?: string,
  requireHmac = false
): string {
  const payload = `bfa_rl_v1:${raw}`;
  if (requireHmac) {
    const validated = validateHmacSecret(hmacSecret);
    if (!validated.valid) {
      throw new Error('DISTRIBUTED_HMAC_SECRET_REQUIRED');
    }
    return crypto
      .createHmac('sha256', validated.secret)
      .update(payload)
      .digest('hex')
      .slice(0, 32);
  }
  if (typeof hmacSecret === 'string' && hmacSecret.length > 0) {
    const validated = validateHmacSecret(hmacSecret);
    if (!validated.valid) {
      throw new Error('DISTRIBUTED_HMAC_SECRET_WEAK');
    }
    return crypto
      .createHmac('sha256', validated.secret)
      .update(payload)
      .digest('hex')
      .slice(0, 32);
  }
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

export function resolveHashedIpKey(
  sourceIp?: string,
  hmacSecret?: string,
  requireHmac = false
): string {
  const cleanIp = (sourceIp || 'unknown').trim().toLowerCase() || 'unknown';
  return hashRateLimitComponent(`ip:${cleanIp}`, hmacSecret, requireHmac);
}

/**
 * Resolves zero-PII hashed keys using the canonical normalization rules audited in
 * Task B (`AUDIT-3B69-M-01`) and Task C (`VERIFY-B-M-01`):
 * - `hashPhoneForIndex()` normalizes Indonesian phone format; when `hmacSecret` is used
 *   (MANDATORY in distributed/Redis mode), the normalized phone digest is wrapped in
 *   HMAC-SHA256 before forming both `identityKey` and `groupKey`.
 * - `normalizeStudentIdInput()` from `trustedBackendService.ts` (single source of truth).
 */
export function resolveRateLimitKeys(
  scope: RateLimitScope,
  params: { sourceIp?: string; phone?: string; actorId?: string; studentId?: string },
  maxIdentityAttempts: number,
  hmacSecret?: string,
  requireHmac = false
): ResolvedRateLimitKeys {
  if (!VALID_SCOPES.has(scope)) {
    throw new Error('INVALID_RATE_LIMIT_SCOPE');
  }
  const ipKey = resolveHashedIpKey(params.sourceIp, hmacSecret, requireHmac);
  const rawPhoneIndexHash = hashPhoneForIndex(params.phone || '');
  const phonePrincipalHash = rawPhoneIndexHash
    ? hashRateLimitComponent(`phone_mac:${rawPhoneIndexHash}`, hmacSecret, requireHmac)
    : '';
  const cleanActor = (params.actorId || '').trim();
  const actorHash = cleanActor
    ? hashRateLimitComponent(`actor:${cleanActor}`, hmacSecret, requireHmac)
    : '';
  const normStudentId = normalizeStudentIdInput(
    typeof params.studentId === 'string' ? params.studentId : ''
  );

  const principalPart = phonePrincipalHash
    ? `phone:${phonePrincipalHash}`
    : actorHash
      ? `actor:${actorHash}`
      : 'nophone';
  const identityKey = hashRateLimitComponent(
    `id:${principalPart}:${normStudentId || 'noid'}`,
    hmacSecret,
    requireHmac
  );
  const groupKey = phonePrincipalHash
    ? hashRateLimitComponent(`phone:${phonePrincipalHash}`, hmacSecret, requireHmac)
    : actorHash
      ? hashRateLimitComponent(`actor_group:${actorHash}`, hmacSecret, requireHmac)
      : '';
  const groupLimitMultiplier = phonePrincipalHash ? 2 : 3;

  return {
    scope,
    ipKey,
    identityKey,
    groupKey,
    groupLimit: Math.max(1, maxIdentityAttempts) * groupLimitMultiplier,
  };
}

/**
 * Extracts the Redis Cluster hash tag substring (`{...}`) from a key, or returns null.
 * Per Redis Cluster specification, only the first `{...}` pair with non-empty content inside
 * determines the hash slot.
 */
export function extractRedisHashTag(key: string): string | null {
  const start = key.indexOf('{');
  if (start === -1) return null;
  const end = key.indexOf('}', start + 1);
  if (end === -1 || end === start + 1) return null;
  return key.slice(start, end + 1);
}

/**
 * Builds Redis keys guaranteed to share the identical `{bfa_parent_auth}` Redis Cluster hash slot.
 */
export function buildRedisRateLimitKeys(
  scope: RateLimitScope,
  keys: Pick<ResolvedRateLimitKeys, 'ipKey' | 'identityKey' | 'groupKey'>
): RedisKeyBundle {
  const prefix = `bfa:rl:v2:${REDIS_RATE_LIMIT_HASH_TAG}:${scope}`;
  const groupSuffix = keys.groupKey || 'nogrp';
  return {
    ipKey: `${prefix}:ip:${keys.ipKey}`,
    identityKey: `${prefix}:id:${keys.identityKey}`,
    lockIdentityKey: `${prefix}:lock_id:${keys.identityKey}`,
    tentativeIdentityKey: `${prefix}:tent_id:${keys.identityKey}`,
    groupKey: `${prefix}:grp:${groupSuffix}`,
    lockGroupKey: `${prefix}:lock_grp:${groupSuffix}`,
    tentativeGroupKey: `${prefix}:tent_grp:${groupSuffix}`,
  };
}

export function assertSameRedisHashSlot(keys: readonly string[]): void {
  if (keys.length === 0) return;
  const expectedTag = extractRedisHashTag(keys[0]);
  if (!expectedTag) {
    throw new Error('REDIS_HASH_TAG_MISSING');
  }
  for (let i = 1; i < keys.length; i++) {
    if (extractRedisHashTag(keys[i]) !== expectedTag) {
      throw new Error('REDIS_HASH_SLOT_MISMATCH');
    }
  }
}

function defaultFailClosedRetrySeconds(windowMs: number): number {
  return Math.max(1, Math.min(60, Math.ceil(windowMs / 1000)));
}

function sha1Hex(script: string): string {
  return crypto.createHash('sha1').update(script, 'utf8').digest('hex');
}

/**
 * ============================================================================
 * ATOMIC REDIS LUA SCRIPTS (EVALSHA / EVAL)
 * ============================================================================
 * NOTE: Scripts have NOT yet been executed against a real Redis/Lua 5.1 engine.
 * All scripts:
 * - Derive authoritative server time `nowMs` from `redis.call('TIME')`.
 * - Format all timestamps/cutoffs/untilTs via `string.format('%.0f', value)` (A-01).
 * - Require all `KEYS` to carry `{bfa_parent_auth}` (identical Redis Cluster hash slot).
 * - Store ZSET members with status tag: `<nowMs>:p:<attemptId>` (pending) and
 *   `<origTs>:f:<attemptId>` (confirmed failed) to enforce attempt ownership & idempotency (B-01).
 * - Apply explicit `PEXPIRE` / `PX` TTLs on every mutated key.
 * - Never receive, store, or return raw PII.
 */

/**
 * SCRIPT 1: `consumeIpOnly` (Pre-Auth IP Phase)
 * - KEYS: [1]=ipZSetKey
 * - ARGV: [1]=windowMs, [2]=maxIpAttempts, [3]=attemptId
 * - OUTPUT: {allowed (0|1), retryAfterSeconds (int >= 0), code ('OK' | 'IP_LIMIT')}
 * - TTL: ipZSetKey -> PEXPIRE (windowMs + 5000)
 */
export const CONSUME_IP_ONLY_LUA = `
local ipKey = KEYS[1]
local windowMs = tonumber(ARGV[1])
local maxIp = tonumber(ARGV[2])
local attemptId = ARGV[3]

local t = redis.call('TIME')
local nowMs = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)
local cutoffStr = string.format('%.0f', nowMs - windowMs)
local nowStr = string.format('%.0f', nowMs)

redis.call('ZREMRANGEBYSCORE', ipKey, '-inf', cutoffStr)
local ipCount = redis.call('ZCARD', ipKey)
if ipCount >= maxIp then
  local oldest = redis.call('ZRANGE', ipKey, 0, 0, 'WITHSCORES')
  local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
  local retryMs = math.max(1000, (oldestTs + windowMs) - nowMs)
  return {0, math.ceil(retryMs / 1000), 'IP_LIMIT'}
end

local member = nowStr .. ':p:' .. attemptId
redis.call('ZADD', ipKey, nowStr, member)
redis.call('PEXPIRE', ipKey, windowMs + 5000)
return {1, 0, 'OK'}
`.trim();

/**
 * SCRIPT 2: `consumeSubject` (Atomic Identity + Group + Optional IP + Lockouts + Tentative Leases)
 * - KEYS:
 *   [1]=idZSetKey, [2]=lockIdKey, [3]=tentativeIdKey,
 *   [4]=groupZSetKey, [5]=lockGroupKey, [6]=tentativeGroupKey, [7]=ipZSetKey
 * - ARGV:
 *   [1]=windowMs, [2]=maxIdAttempts, [3]=groupLimit, [4]=maxIpAttempts,
 *   [5]=hasGroup (0|1), [6]=skipIpCheck (0|1), [7]=attemptId, [8]=tentativeLeaseMs
 * - OUTPUT: {allowed (0|1), retryAfterSeconds (int >= 0), code ('OK' | 'IDENTITY_LIMIT' | 'IP_LIMIT')}
 * - TTL:
 *   - idZSetKey / groupZSetKey / ipZSetKey -> PEXPIRE (windowMs + 5000)
 *   - lockIdKey / lockGroupKey -> PX max(1000, lockUntil - nowMs)
 *   - tentativeIdKey / tentativeGroupKey -> PX min(tentativeLeaseMs, lockTtlMs)
 * - INVARIANTS:
 *   - All-or-nothing evaluation before committing any hit.
 *   - On N-th identity attempt, sets lockIdKey + bounded tentativeIdKey.
 *   - On groupLimit-th group attempt, sets lockGroupKey + bounded tentativeGroupKey (A-02)
 *     so a sibling's valid login on the boundary can safely refund & unlock ONLY its own
 *     tentative group lock, while failure/timeout auto-cements lockGroupKey.
 *   - When `skipIpCheck == 1`, `ipZSetKey` is untouched.
 */
export const CONSUME_SUBJECT_LUA = `
local idKey = KEYS[1]
local lockIdKey = KEYS[2]
local tentIdKey = KEYS[3]
local grpKey = KEYS[4]
local lockGrpKey = KEYS[5]
local tentGrpKey = KEYS[6]
local ipKey = KEYS[7]

local windowMs = tonumber(ARGV[1])
local maxId = tonumber(ARGV[2])
local groupLimit = tonumber(ARGV[3])
local maxIp = tonumber(ARGV[4])
local hasGroup = tonumber(ARGV[5]) == 1
local skipIpCheck = tonumber(ARGV[6]) == 1
local attemptId = ARGV[7]
local tentativeLeaseMs = tonumber(ARGV[8])

local t = redis.call('TIME')
local nowMs = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)
local cutoffStr = string.format('%.0f', nowMs - windowMs)
local nowStr = string.format('%.0f', nowMs)

local lockedIdUntil = tonumber(redis.call('GET', lockIdKey))
if lockedIdUntil and lockedIdUntil > nowMs then
  local retryMs = math.max(1000, lockedIdUntil - nowMs)
  return {0, math.ceil(retryMs / 1000), 'IDENTITY_LIMIT'}
elseif lockedIdUntil then
  redis.call('DEL', lockIdKey, tentIdKey)
end

redis.call('ZREMRANGEBYSCORE', idKey, '-inf', cutoffStr)
local idCount = redis.call('ZCARD', idKey)
if idCount >= maxId then
  local oldest = redis.call('ZRANGE', idKey, 0, 0, 'WITHSCORES')
  local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
  local untilTs = oldestTs + windowMs
  local lockTtl = math.max(1000, untilTs - nowMs)
  redis.call('SET', lockIdKey, string.format('%.0f', untilTs), 'PX', lockTtl)
  redis.call('DEL', tentIdKey)
  return {0, math.ceil(lockTtl / 1000), 'IDENTITY_LIMIT'}
end

local grpCount = 0
if hasGroup then
  local lockedGrpUntil = tonumber(redis.call('GET', lockGrpKey))
  if lockedGrpUntil and lockedGrpUntil > nowMs then
    local retryMs = math.max(1000, lockedGrpUntil - nowMs)
    return {0, math.ceil(retryMs / 1000), 'IDENTITY_LIMIT'}
  elseif lockedGrpUntil then
    redis.call('DEL', lockGrpKey, tentGrpKey)
  end

  redis.call('ZREMRANGEBYSCORE', grpKey, '-inf', cutoffStr)
  grpCount = redis.call('ZCARD', grpKey)
  if grpCount >= groupLimit then
    local oldest = redis.call('ZRANGE', grpKey, 0, 0, 'WITHSCORES')
    local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
    local untilTs = oldestTs + windowMs
    local lockTtl = math.max(1000, untilTs - nowMs)
    redis.call('SET', lockGrpKey, string.format('%.0f', untilTs), 'PX', lockTtl)
    redis.call('DEL', tentGrpKey)
    return {0, math.ceil(lockTtl / 1000), 'IDENTITY_LIMIT'}
  end
end

if not skipIpCheck then
  redis.call('ZREMRANGEBYSCORE', ipKey, '-inf', cutoffStr)
  local ipCount = redis.call('ZCARD', ipKey)
  if ipCount >= maxIp then
    local oldest = redis.call('ZRANGE', ipKey, 0, 0, 'WITHSCORES')
    local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
    local retryMs = math.max(1000, (oldestTs + windowMs) - nowMs)
    return {0, math.ceil(retryMs / 1000), 'IP_LIMIT'}
  end
end

local member = nowStr .. ':p:' .. attemptId
redis.call('ZADD', idKey, nowStr, member)
redis.call('PEXPIRE', idKey, windowMs + 5000)

if (idCount + 1) >= maxId then
  local oldest = redis.call('ZRANGE', idKey, 0, 0, 'WITHSCORES')
  local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
  local untilTs = oldestTs + windowMs
  local lockTtl = math.max(1000, untilTs - nowMs)
  local leaseTtl = math.max(1, math.min(tentativeLeaseMs, lockTtl))
  redis.call('SET', lockIdKey, string.format('%.0f', untilTs), 'PX', lockTtl)
  redis.call('SET', tentIdKey, attemptId, 'PX', leaseTtl)
end

if hasGroup then
  redis.call('ZADD', grpKey, nowStr, member)
  redis.call('PEXPIRE', grpKey, windowMs + 5000)
  if (grpCount + 1) >= groupLimit then
    local oldest = redis.call('ZRANGE', grpKey, 0, 0, 'WITHSCORES')
    local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
    local untilTs = oldestTs + windowMs
    local lockTtl = math.max(1000, untilTs - nowMs)
    local leaseTtl = math.max(1, math.min(tentativeLeaseMs, lockTtl))
    redis.call('SET', lockGrpKey, string.format('%.0f', untilTs), 'PX', lockTtl)
    redis.call('SET', tentGrpKey, attemptId, 'PX', leaseTtl)
  end
end

if not skipIpCheck then
  redis.call('ZADD', ipKey, nowStr, member)
  redis.call('PEXPIRE', ipKey, windowMs + 5000)
end

return {1, 0, 'OK'}
`.trim();

/**
 * SCRIPT 3: `confirmFailure` (B-01 & D-01)
 * - KEYS: [1]=idZSetKey, [2]=lockIdKey, [3]=tentativeIdKey, [4]=groupZSetKey, [5]=tentativeGroupKey
 * - ARGV: [1]=attemptId, [2]=hasGroup (0|1)
 * - OUTPUT: 1 if an active tentative lock was cemented OR a pending unlocked attempt was marked failed; 0 otherwise.
 * - INVARIANTS:
 *   - Uses `redis.call('TIME')` to verify whether `lockIdKey` is active.
 *   - If `tentativeIdKey == attemptId`: deletes `tentativeIdKey` (cements lockIdKey) and marks
 *     `:p:<attemptId>` -> `:f:<attemptId>` in `idZSetKey` & `groupZSetKey`.
 *   - If `lockIdKey` is active (`> nowMs`) and `tentativeIdKey` is missing/expired or belongs to
 *     another attempt: returns `0` (exact parity with expired lease & non-interference with another attempt).
 *   - If `lockIdKey` is NOT active and `:p:<attemptId>` exists in `idZSetKey`: transitions
 *     `:p:<attemptId>` -> `:f:<attemptId>` so `recordSuccess(attemptId)` can NEVER later resolve
 *     a confirmed-failed attempt as success!
 *   - Idempotent on repeated calls: second call returns `0`.
 */
export const CONFIRM_FAILURE_LUA = `
local idKey = KEYS[1]
local lockIdKey = KEYS[2]
local tentIdKey = KEYS[3]
local grpKey = KEYS[4]
local tentGrpKey = KEYS[5]

local attemptId = ARGV[1]
local hasGroup = tonumber(ARGV[2]) == 1

local t = redis.call('TIME')
local nowMs = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)

local pendingSuffix = ':p:' .. attemptId
local suffixLen = string.len(pendingSuffix)

local function markFailedInZSet(zkey)
  local members = redis.call('ZRANGE', zkey, 0, -1, 'WITHSCORES')
  for i = #members - 1, 1, -2 do
    local m = members[i]
    local sc = tonumber(members[i + 1])
    if string.len(m) >= suffixLen and string.sub(m, -suffixLen) == pendingSuffix then
      local scStr = string.format('%.0f', sc)
      local failedMember = scStr .. ':f:' .. attemptId
      -- ZADD before ZREM guarantees single-member ZSET never becomes empty and retains its PEXPIRE TTL
      redis.call('ZADD', zkey, scStr, failedMember)
      redis.call('ZREM', zkey, m)
      return true
    end
  end
  return false
end

local cemented = false
local lockedIdUntil = tonumber(redis.call('GET', lockIdKey))
local isIdLocked = lockedIdUntil and lockedIdUntil > nowMs

if isIdLocked then
  local currentTent = redis.call('GET', tentIdKey)
  if currentTent and currentTent == attemptId then
    redis.call('DEL', tentIdKey)
    cemented = true
  end
end

if hasGroup then
  local currentGrpTent = redis.call('GET', tentGrpKey)
  if currentGrpTent and currentGrpTent == attemptId then
    redis.call('DEL', tentGrpKey)
    cemented = true
  end
end

if isIdLocked and not cemented then
  return 0
end

local markedId = markFailedInZSet(idKey)
if hasGroup then
  markFailedInZSet(grpKey)
end

if cemented or markedId then
  return 1
end
return 0
`.trim();

/**
 * SCRIPT 4: `recordSuccess` (B-01 & A-02)
 * - KEYS: [1]=idZSetKey, [2]=lockIdKey, [3]=tentativeIdKey, [4]=groupZSetKey, [5]=lockGroupKey, [6]=tentativeGroupKey
 * - ARGV: [1]=windowMs, [2]=maxIdAttempts, [3]=groupLimit, [4]=hasGroup (0|1), [5]=attemptId
 * - OUTPUT: 1 if this pending attempt was verified and resolved, 0 otherwise.
 * - INVARIANTS:
 *   1. Verifies `:p:<attemptId>` STILL exists in `idZSetKey`; if missing/expired/replayed/confirmed-failed,
 *      returns `0` immediately with ZERO state mutations (strict idempotency).
 *   2. If `lockIdKey` is active (`> nowMs`), refuses (`0`) unless `tentativeIdKey == attemptId`.
 *   3. NEVER wipes newer hits (`score > attemptTs`) or concurrent same-ms hits (`score == attemptTs`,
 *      different attemptId): removes ONLY strictly older hits (`score < attemptTs`) plus this exact
 *      `:p:<attemptId>` member.
 *   4. NEVER touches `ipZSetKey` or any sibling's identity bucket/lockout.
 *   5. Group handling (A-02):
 *      - If `lockGroupKey` is active (`> nowMs`), only unlocks & refunds if `tentativeGroupKey == attemptId`
 *        (or `clearedOwnTentative` when `tentativeGroupKey` matches); NEVER unlocks a group lockout
 *        owned/cemented by another attempt.
 *      - Refunds ONLY the single member `:p:<attemptId>` in `groupZSetKey`, preserving all siblings' hits.
 */
export const RECORD_SUCCESS_LUA = `
local idKey = KEYS[1]
local lockIdKey = KEYS[2]
local tentIdKey = KEYS[3]
local grpKey = KEYS[4]
local lockGrpKey = KEYS[5]
local tentGrpKey = KEYS[6]

local windowMs = tonumber(ARGV[1])
local maxId = tonumber(ARGV[2])
local groupLimit = tonumber(ARGV[3])
local hasGroup = tonumber(ARGV[4]) == 1
local attemptId = ARGV[5]

local t = redis.call('TIME')
local nowMs = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)
local cutoffStr = string.format('%.0f', nowMs - windowMs)

redis.call('ZREMRANGEBYSCORE', idKey, '-inf', cutoffStr)

local pendingSuffix = ':p:' .. attemptId
local suffixLen = string.len(pendingSuffix)

-- 1. Verify pending attempt still exists in idKey (idempotent + rejects confirmed-failed ':f:' attempts)
local idMembers = redis.call('ZRANGE', idKey, 0, -1, 'WITHSCORES')
local ownMember = nil
local attemptTs = nil
for i = #idMembers - 1, 1, -2 do
  local m = idMembers[i]
  if string.len(m) >= suffixLen and string.sub(m, -suffixLen) == pendingSuffix then
    ownMember = m
    attemptTs = tonumber(idMembers[i + 1])
    break
  end
end

if not ownMember or not attemptTs then
  return 0
end

-- 2. Verify active identity lockout ownership
local lockedIdUntil = tonumber(redis.call('GET', lockIdKey))
local clearedOwnIdTentative = false
if lockedIdUntil and lockedIdUntil > nowMs then
  local currentTent = redis.call('GET', tentIdKey)
  if not currentTent or currentTent ~= attemptId then
    return 0
  end
  clearedOwnIdTentative = true
end

-- 3. Remove ONLY strictly older hits (< attemptTs) and this exact pending member, preserving newer/same-ms hits!
local strictlyBeforeStr = '(' .. string.format('%.0f', attemptTs)
redis.call('ZREMRANGEBYSCORE', idKey, '-inf', strictlyBeforeStr)
redis.call('ZREM', idKey, ownMember)

local remainingId = redis.call('ZCARD', idKey)
if remainingId == 0 then
  redis.call('DEL', idKey)
end

if clearedOwnIdTentative then
  redis.call('DEL', tentIdKey)
  if remainingId < maxId then
    redis.call('DEL', lockIdKey)
  end
elseif lockedIdUntil and lockedIdUntil <= nowMs then
  redis.call('DEL', lockIdKey, tentIdKey)
end

-- 4. Group bucket refund & sibling group lockout safety (A-02)
if hasGroup then
  redis.call('ZREMRANGEBYSCORE', grpKey, '-inf', cutoffStr)
  local lockedGrpUntil = tonumber(redis.call('GET', lockGrpKey))
  local isGrpLocked = lockedGrpUntil and lockedGrpUntil > nowMs
  local clearedOwnGrpTentative = false

  if isGrpLocked then
    local currentGrpTent = redis.call('GET', tentGrpKey)
    if currentGrpTent and currentGrpTent == attemptId then
      clearedOwnGrpTentative = true
    end
  elseif lockedGrpUntil then
    redis.call('DEL', lockGrpKey, tentGrpKey)
  end

  if (not isGrpLocked) or clearedOwnGrpTentative then
    local grpMembers = redis.call('ZRANGE', grpKey, 0, -1)
    for i = #grpMembers, 1, -1 do
      local gm = grpMembers[i]
      if string.len(gm) >= suffixLen and string.sub(gm, -suffixLen) == pendingSuffix then
        redis.call('ZREM', grpKey, gm)
        break
      end
    end
    local remainingGrp = redis.call('ZCARD', grpKey)
    if remainingGrp == 0 then
      redis.call('DEL', grpKey)
    end
    if clearedOwnGrpTentative then
      redis.call('DEL', tentGrpKey)
      if remainingGrp < groupLimit then
        redis.call('DEL', lockGrpKey)
      end
    end
  end
end

return 1
`.trim();

/**
 * SCRIPT 5: `checkOnly` (Pure Read-Only Evaluation)
 * - KEYS: [1]=idZSetKey, [2]=lockIdKey, [3]=groupZSetKey, [4]=lockGroupKey, [5]=ipZSetKey
 * - ARGV: [1]=windowMs, [2]=maxIdAttempts, [3]=groupLimit, [4]=maxIpAttempts,
 *         [5]=hasGroup (0|1), [6]=skipIpCheck (0|1)
 * - OUTPUT: {allowed (0|1), retryAfterSeconds (int >= 0), code ('OK' | 'IDENTITY_LIMIT' | 'IP_LIMIT')}
 */
export const CHECK_ONLY_LUA = `
local idKey = KEYS[1]
local lockIdKey = KEYS[2]
local grpKey = KEYS[3]
local lockGrpKey = KEYS[4]
local ipKey = KEYS[5]

local windowMs = tonumber(ARGV[1])
local maxId = tonumber(ARGV[2])
local groupLimit = tonumber(ARGV[3])
local maxIp = tonumber(ARGV[4])
local hasGroup = tonumber(ARGV[5]) == 1
local skipIpCheck = tonumber(ARGV[6]) == 1

local t = redis.call('TIME')
local nowMs = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)
local minActiveScore = '(' .. string.format('%.0f', nowMs - windowMs)

local lockedIdUntil = tonumber(redis.call('GET', lockIdKey))
if lockedIdUntil and lockedIdUntil > nowMs then
  local retryMs = math.max(1000, lockedIdUntil - nowMs)
  return {0, math.ceil(retryMs / 1000), 'IDENTITY_LIMIT'}
end

local idCount = redis.call('ZCOUNT', idKey, minActiveScore, '+inf')
if idCount >= maxId then
  local oldest = redis.call('ZRANGEBYSCORE', idKey, minActiveScore, '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
  local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
  local retryMs = math.max(1000, (oldestTs + windowMs) - nowMs)
  return {0, math.ceil(retryMs / 1000), 'IDENTITY_LIMIT'}
end

if hasGroup then
  local lockedGrpUntil = tonumber(redis.call('GET', lockGrpKey))
  if lockedGrpUntil and lockedGrpUntil > nowMs then
    local retryMs = math.max(1000, lockedGrpUntil - nowMs)
    return {0, math.ceil(retryMs / 1000), 'IDENTITY_LIMIT'}
  end
  local grpCount = redis.call('ZCOUNT', grpKey, minActiveScore, '+inf')
  if grpCount >= groupLimit then
    local oldest = redis.call('ZRANGEBYSCORE', grpKey, minActiveScore, '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
    local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
    local retryMs = math.max(1000, (oldestTs + windowMs) - nowMs)
    return {0, math.ceil(retryMs / 1000), 'IDENTITY_LIMIT'}
  end
end

if not skipIpCheck then
  local ipCount = redis.call('ZCOUNT', ipKey, minActiveScore, '+inf')
  if ipCount >= maxIp then
    local oldest = redis.call('ZRANGEBYSCORE', ipKey, minActiveScore, '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
    local oldestTs = oldest[2] and tonumber(oldest[2]) or nowMs
    local retryMs = math.max(1000, (oldestTs + windowMs) - nowMs)
    return {0, math.ceil(retryMs / 1000), 'IP_LIMIT'}
  end
end

return {1, 0, 'OK'}
`.trim();

export const RATE_LIMIT_LUA_SCRIPTS = {
  consumeIpOnly: CONSUME_IP_ONLY_LUA,
  consumeSubject: CONSUME_SUBJECT_LUA,
  confirmFailure: CONFIRM_FAILURE_LUA,
  recordSuccess: RECORD_SUCCESS_LUA,
  checkOnly: CHECK_ONLY_LUA,
} as const;

export const RATE_LIMIT_LUA_SHAS = {
  consumeIpOnly: sha1Hex(CONSUME_IP_ONLY_LUA),
  consumeSubject: sha1Hex(CONSUME_SUBJECT_LUA),
  confirmFailure: sha1Hex(CONFIRM_FAILURE_LUA),
  recordSuccess: sha1Hex(RECORD_SUCCESS_LUA),
  checkOnly: sha1Hex(CHECK_ONLY_LUA),
} as const;

/**
 * ============================================================================
 * IN-MEMORY DETERMINISTIC STORE (TEST & EXPLICIT LOCAL-ONLY COMPATIBILITY)
 * ============================================================================
 */

interface TimestampedHit {
  ts: number;
  attemptId: string;
  state: 'pending' | 'failed';
}

interface TentativeLeaseRecord {
  attemptId: string;
  expiresAt: number;
}

function getOldestHitTs(hits: TimestampedHit[]): number {
  let oldest = hits[0].ts;
  for (let i = 1; i < hits.length; i++) {
    if (hits[i].ts < oldest) oldest = hits[i].ts;
  }
  return oldest;
}

export class InMemoryRateLimitStore implements RateLimitStore {
  public readonly backendName = 'in-memory' as const;

  private readonly identityBuckets = new Map<string, TimestampedHit[]>();
  private readonly groupBuckets = new Map<string, TimestampedHit[]>();
  private readonly ipBuckets = new Map<string, TimestampedHit[]>();
  private readonly lockedIdentityUntil = new Map<string, number>();
  private readonly lockedGroupUntil = new Map<string, number>();
  private readonly tentativeIdentityLocks = new Map<string, TentativeLeaseRecord>();
  private readonly tentativeGroupLocks = new Map<string, TentativeLeaseRecord>();
  private lastSweepAt = 0;

  private scopedKey(scope: RateLimitScope, hashedKey: string): string {
    return `${scope}:${hashedKey}`;
  }

  private pruneExpiredLocks(now: number): void {
    for (const [k, untilTs] of this.lockedIdentityUntil.entries()) {
      if (untilTs <= now) {
        this.lockedIdentityUntil.delete(k);
        this.tentativeIdentityLocks.delete(k);
      }
    }
    for (const [k, untilTs] of this.lockedGroupUntil.entries()) {
      if (untilTs <= now) {
        this.lockedGroupUntil.delete(k);
        this.tentativeGroupLocks.delete(k);
      }
    }
    for (const [k, record] of this.tentativeIdentityLocks.entries()) {
      const lockedUntil = this.lockedIdentityUntil.get(k);
      if (record.expiresAt <= now || !lockedUntil || lockedUntil <= now) {
        // Expiring a tentative lease NEVER deletes an active `lockedIdentityUntil` (auto-cement).
        this.tentativeIdentityLocks.delete(k);
      }
    }
    for (const [k, record] of this.tentativeGroupLocks.entries()) {
      const lockedUntil = this.lockedGroupUntil.get(k);
      if (record.expiresAt <= now || !lockedUntil || lockedUntil <= now) {
        // Expiring a tentative group lease NEVER deletes an active `lockedGroupUntil`.
        this.tentativeGroupLocks.delete(k);
      }
    }
  }

  private pruneMapExpiredEntries(
    map: Map<string, TimestampedHit[]>,
    windowMs: number,
    now: number
  ): void {
    const cutoff = now - windowMs;
    for (const [k, list] of map.entries()) {
      const active = list.filter((entry) => entry.ts > cutoff);
      if (active.length === 0) {
        map.delete(k);
      } else if (active.length !== list.length) {
        map.set(k, active);
      }
    }
  }

  private maybePeriodicSweep(config: DistributedRateLimitConfig, now: number): void {
    if (this.lastSweepAt > 0 && now - this.lastSweepAt < config.sweepIntervalMs) {
      return;
    }
    this.lastSweepAt = now;
    this.pruneMapExpiredEntries(this.identityBuckets, config.windowMs, now);
    this.pruneMapExpiredEntries(this.groupBuckets, config.windowMs, now);
    this.pruneMapExpiredEntries(this.ipBuckets, config.windowMs, now);
    this.pruneExpiredLocks(now);
  }

  private pruneBucket(
    map: Map<string, TimestampedHit[]>,
    key: string,
    windowMs: number,
    now: number
  ): TimestampedHit[] {
    const cutoff = now - windowMs;
    const existing = map.get(key) || [];
    const active = existing.filter((entry) => entry.ts > cutoff);
    if (active.length === 0) {
      map.delete(key);
    } else {
      map.set(key, active);
    }
    return active;
  }

  private isIdentityProtected(
    key: string,
    list: TimestampedHit[],
    maxIdentityAttempts: number,
    now: number
  ): boolean {
    const lockedUntil = this.lockedIdentityUntil.get(key);
    const tentative = this.tentativeIdentityLocks.get(key);
    return (
      (lockedUntil !== undefined && lockedUntil > now) ||
      (tentative !== undefined && tentative.expiresAt > now) ||
      list.length >= maxIdentityAttempts
    );
  }

  private isGroupProtected(key: string, now: number): boolean {
    const lockedUntil = this.lockedGroupUntil.get(key);
    const tentative = this.tentativeGroupLocks.get(key);
    return (
      (lockedUntil !== undefined && lockedUntil > now) ||
      (tentative !== undefined && tentative.expiresAt > now)
    );
  }

  /**
   * D-02: Non-destructive preflight capacity planner.
   * Only prunes genuinely expired entries; NEVER deletes any live unprotected bucket during preflight.
   * Returns the planned victim key (if eviction is needed), which is only deleted once ALL
   * required bucket/lock/tentative preflight checks pass!
   */
  private planBucketCapacity(
    map: Map<string, TimestampedHit[]>,
    key: string,
    maxKeys: number,
    windowMs: number,
    now: number,
    isProtected: (k: string, list: TimestampedHit[]) => boolean
  ): { ok: true; evictKey?: string } | { ok: false } {
    if (map.has(key) || map.size < maxKeys) {
      return { ok: true };
    }
    this.pruneExpiredLocks(now);
    this.pruneMapExpiredEntries(map, windowMs, now);
    if (map.size < maxKeys) {
      return { ok: true };
    }

    for (const [k, list] of map.entries()) {
      if (list.length <= 1 && !isProtected(k, list)) {
        return { ok: true, evictKey: k };
      }
    }
    for (const [k, list] of map.entries()) {
      if (!isProtected(k, list)) {
        return { ok: true, evictKey: k };
      }
    }
    return { ok: false };
  }

  private checkLockCapacity(
    lockMap: Map<string, number>,
    key: string,
    maxKeys: number,
    now: number
  ): boolean {
    if (lockMap.has(key) || lockMap.size < maxKeys) return true;
    this.pruneExpiredLocks(now);
    return lockMap.size < maxKeys;
  }

  private checkTentativeCapacity(
    tentMap: Map<string, TentativeLeaseRecord>,
    key: string,
    maxKeys: number,
    now: number
  ): boolean {
    if (tentMap.has(key) || tentMap.size < maxKeys) return true;
    this.pruneExpiredLocks(now);
    return tentMap.size < maxKeys;
  }

  private capacityBlocked(windowMs: number): AsyncRateLimitCheckResult {
    return {
      allowed: false,
      retryAfterSeconds: defaultFailClosedRetrySeconds(windowMs),
      reason: 'CAPACITY_LIMIT',
    };
  }

  async consumeIpOnly(params: {
    scope: RateLimitScope;
    ipKey: string;
    attemptId: string;
    config: DistributedRateLimitConfig;
    nowOverrideMs?: number;
  }): Promise<AsyncRateLimitCheckResult> {
    const now = params.nowOverrideMs ?? Date.now();
    this.maybePeriodicSweep(params.config, now);

    const kIp = this.scopedKey(params.scope, params.ipKey);
    const hits = this.pruneBucket(this.ipBuckets, kIp, params.config.windowMs, now);
    if (hits.length >= params.config.maxIpAttempts) {
      const retryMs = Math.max(1000, getOldestHitTs(hits) + params.config.windowMs - now);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryMs / 1000),
        reason: 'IP_LIMIT',
      };
    }

    const ipPlan = this.planBucketCapacity(
      this.ipBuckets,
      kIp,
      params.config.maxTrackedKeys,
      params.config.windowMs,
      now,
      (_k, list) => list.length >= params.config.maxIpAttempts
    );
    if (!ipPlan.ok) {
      return this.capacityBlocked(params.config.windowMs);
    }
    if (ipPlan.evictKey) {
      this.ipBuckets.delete(ipPlan.evictKey);
    }

    hits.push({ ts: now, attemptId: params.attemptId, state: 'pending' });
    this.ipBuckets.set(kIp, hits);
    return { allowed: true, retryAfterSeconds: 0, attemptId: params.attemptId };
  }

  async checkOnly(params: {
    keys: ResolvedRateLimitKeys;
    skipIpCheck: boolean;
    config: DistributedRateLimitConfig;
    nowOverrideMs?: number;
  }): Promise<AsyncRateLimitCheckResult> {
    const now = params.nowOverrideMs ?? Date.now();
    const { scope, ipKey, identityKey, groupKey, groupLimit } = params.keys;
    const cutoff = now - params.config.windowMs;

    const kId = this.scopedKey(scope, identityKey);
    const lockedIdUntil = this.lockedIdentityUntil.get(kId);
    if (lockedIdUntil !== undefined && lockedIdUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(Math.max(1000, lockedIdUntil - now) / 1000),
        reason: 'IDENTITY_LIMIT',
      };
    }

    const activeId = (this.identityBuckets.get(kId) || []).filter((h) => h.ts > cutoff);
    if (activeId.length >= params.config.maxIdentityAttempts) {
      const retryMs = Math.max(1000, getOldestHitTs(activeId) + params.config.windowMs - now);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryMs / 1000),
        reason: 'IDENTITY_LIMIT',
      };
    }

    if (groupKey) {
      const kGrp = this.scopedKey(scope, groupKey);
      const lockedGrpUntil = this.lockedGroupUntil.get(kGrp);
      if (lockedGrpUntil !== undefined && lockedGrpUntil > now) {
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(Math.max(1000, lockedGrpUntil - now) / 1000),
          reason: 'IDENTITY_LIMIT',
        };
      }
      const activeGrp = (this.groupBuckets.get(kGrp) || []).filter((h) => h.ts > cutoff);
      if (activeGrp.length >= groupLimit) {
        const retryMs = Math.max(1000, getOldestHitTs(activeGrp) + params.config.windowMs - now);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(retryMs / 1000),
          reason: 'IDENTITY_LIMIT',
        };
      }
    }

    if (!params.skipIpCheck) {
      const kIp = this.scopedKey(scope, ipKey);
      const activeIp = (this.ipBuckets.get(kIp) || []).filter((h) => h.ts > cutoff);
      if (activeIp.length >= params.config.maxIpAttempts) {
        const retryMs = Math.max(1000, getOldestHitTs(activeIp) + params.config.windowMs - now);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(retryMs / 1000),
          reason: 'IP_LIMIT',
        };
      }
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  async consumeSubject(params: {
    keys: ResolvedRateLimitKeys;
    attemptId: string;
    skipIpCheck: boolean;
    config: DistributedRateLimitConfig;
    nowOverrideMs?: number;
  }): Promise<AsyncRateLimitCheckResult> {
    const now = params.nowOverrideMs ?? Date.now();
    this.maybePeriodicSweep(params.config, now);
    this.pruneExpiredLocks(now);

    const { scope, ipKey, identityKey, groupKey, groupLimit } = params.keys;
    const kId = this.scopedKey(scope, identityKey);
    const kGrp = groupKey ? this.scopedKey(scope, groupKey) : '';
    const kIp = this.scopedKey(scope, ipKey);

    // 1. Check active lockouts & buckets
    const lockedIdUntil = this.lockedIdentityUntil.get(kId);
    if (lockedIdUntil !== undefined && lockedIdUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(Math.max(1000, lockedIdUntil - now) / 1000),
        reason: 'IDENTITY_LIMIT',
      };
    }

    const idHits = this.pruneBucket(this.identityBuckets, kId, params.config.windowMs, now);
    if (idHits.length >= params.config.maxIdentityAttempts) {
      const until = getOldestHitTs(idHits) + params.config.windowMs;
      if (this.checkLockCapacity(this.lockedIdentityUntil, kId, params.config.maxLockedKeys, now)) {
        this.lockedIdentityUntil.set(kId, until);
      }
      this.tentativeIdentityLocks.delete(kId);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(Math.max(1000, until - now) / 1000),
        reason: 'IDENTITY_LIMIT',
      };
    }

    let groupHits: TimestampedHit[] = [];
    if (kGrp) {
      const lockedGrpUntil = this.lockedGroupUntil.get(kGrp);
      if (lockedGrpUntil !== undefined && lockedGrpUntil > now) {
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(Math.max(1000, lockedGrpUntil - now) / 1000),
          reason: 'IDENTITY_LIMIT',
        };
      }
      groupHits = this.pruneBucket(this.groupBuckets, kGrp, params.config.windowMs, now);
      if (groupHits.length >= groupLimit) {
        const until = getOldestHitTs(groupHits) + params.config.windowMs;
        if (this.checkLockCapacity(this.lockedGroupUntil, kGrp, params.config.maxLockedKeys, now)) {
          this.lockedGroupUntil.set(kGrp, until);
        }
        this.tentativeGroupLocks.delete(kGrp);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(Math.max(1000, until - now) / 1000),
          reason: 'IDENTITY_LIMIT',
        };
      }
    }

    let ipHits: TimestampedHit[] = [];
    if (!params.skipIpCheck) {
      ipHits = this.pruneBucket(this.ipBuckets, kIp, params.config.windowMs, now);
      if (ipHits.length >= params.config.maxIpAttempts) {
        const retryMs = Math.max(1000, getOldestHitTs(ipHits) + params.config.windowMs - now);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(retryMs / 1000),
          reason: 'IP_LIMIT',
        };
      }
    }

    // 2. Non-destructive preflight capacity checks (D-02): plan ALL evictions before deleting anything
    const willLockIdentity = idHits.length + 1 >= params.config.maxIdentityAttempts;
    const willLockGroup = Boolean(kGrp) && groupHits.length + 1 >= groupLimit;

    if (willLockIdentity) {
      if (
        !this.checkLockCapacity(this.lockedIdentityUntil, kId, params.config.maxLockedKeys, now) ||
        !this.checkTentativeCapacity(
          this.tentativeIdentityLocks,
          kId,
          params.config.maxTentativeKeys,
          now
        )
      ) {
        return this.capacityBlocked(params.config.windowMs);
      }
    }
    if (willLockGroup && kGrp) {
      if (
        !this.checkLockCapacity(this.lockedGroupUntil, kGrp, params.config.maxLockedKeys, now) ||
        !this.checkTentativeCapacity(
          this.tentativeGroupLocks,
          kGrp,
          params.config.maxTentativeKeys,
          now
        )
      ) {
        return this.capacityBlocked(params.config.windowMs);
      }
    }

    const idPlan = this.planBucketCapacity(
      this.identityBuckets,
      kId,
      params.config.maxTrackedKeys,
      params.config.windowMs,
      now,
      (k, list) => this.isIdentityProtected(k, list, params.config.maxIdentityAttempts, now)
    );
    if (!idPlan.ok) {
      return this.capacityBlocked(params.config.windowMs);
    }

    let grpPlan: { ok: true; evictKey?: string } | { ok: false } = { ok: true };
    if (kGrp) {
      grpPlan = this.planBucketCapacity(
        this.groupBuckets,
        kGrp,
        params.config.maxGroupKeys,
        params.config.windowMs,
        now,
        (k) => this.isGroupProtected(k, now)
      );
      if (!grpPlan.ok) {
        return this.capacityBlocked(params.config.windowMs);
      }
    }

    let ipPlan: { ok: true; evictKey?: string } | { ok: false } = { ok: true };
    if (!params.skipIpCheck) {
      ipPlan = this.planBucketCapacity(
        this.ipBuckets,
        kIp,
        params.config.maxTrackedKeys,
        params.config.windowMs,
        now,
        (_k, list) => list.length >= params.config.maxIpAttempts
      );
      if (!ipPlan.ok) {
        return this.capacityBlocked(params.config.windowMs);
      }
    }

    // 3. All preflight checks succeeded -> execute planned evictions & commit atomically
    if (idPlan.evictKey) this.identityBuckets.delete(idPlan.evictKey);
    if (grpPlan.evictKey) this.groupBuckets.delete(grpPlan.evictKey);
    if (ipPlan.evictKey) this.ipBuckets.delete(ipPlan.evictKey);

    const hit: TimestampedHit = { ts: now, attemptId: params.attemptId, state: 'pending' };
    idHits.push(hit);
    this.identityBuckets.set(kId, idHits);
    if (willLockIdentity) {
      const lockUntil = getOldestHitTs(idHits) + params.config.windowMs;
      const lockTtl = Math.max(1000, lockUntil - now);
      const leaseTtl = Math.max(1, Math.min(params.config.tentativeLeaseMs, lockTtl));
      this.lockedIdentityUntil.set(kId, lockUntil);
      this.tentativeIdentityLocks.set(kId, {
        attemptId: params.attemptId,
        expiresAt: now + leaseTtl,
      });
    }

    if (kGrp) {
      groupHits.push({ ts: now, attemptId: params.attemptId, state: 'pending' });
      this.groupBuckets.set(kGrp, groupHits);
      if (willLockGroup) {
        const lockUntil = getOldestHitTs(groupHits) + params.config.windowMs;
        const lockTtl = Math.max(1000, lockUntil - now);
        const leaseTtl = Math.max(1, Math.min(params.config.tentativeLeaseMs, lockTtl));
        this.lockedGroupUntil.set(kGrp, lockUntil);
        this.tentativeGroupLocks.set(kGrp, {
          attemptId: params.attemptId,
          expiresAt: now + leaseTtl,
        });
      }
    }

    if (!params.skipIpCheck) {
      ipHits.push({ ts: now, attemptId: params.attemptId, state: 'pending' });
      this.ipBuckets.set(kIp, ipHits);
    }

    return { allowed: true, retryAfterSeconds: 0, attemptId: params.attemptId };
  }

  /**
   * D-01 & B-01: Parity with `CONFIRM_FAILURE_LUA`.
   * - Checks `expiresAt > now` on tentative locks (expired lease returns false, matching Redis PX).
   * - Transitions pending `:p:` hit to `:f:` (failed) so confirmed-failed attempts can never be
   *   resolved by `recordSuccess()`.
   */
  async confirmFailure(params: {
    scope: RateLimitScope;
    identityKey: string;
    groupKey?: string;
    attemptId: string;
    operationTimeoutMs?: number;
    nowOverrideMs?: number;
  }): Promise<boolean> {
    if (!params.attemptId) return false;
    const now = params.nowOverrideMs ?? Date.now();
    this.pruneExpiredLocks(now);

    const kId = this.scopedKey(params.scope, params.identityKey);
    const kGrp = params.groupKey ? this.scopedKey(params.scope, params.groupKey) : '';

    const lockedIdUntil = this.lockedIdentityUntil.get(kId);
    const isIdLocked = lockedIdUntil !== undefined && lockedIdUntil > now;

    let cemented = false;
    if (isIdLocked) {
      const currentTent = this.tentativeIdentityLocks.get(kId);
      if (
        currentTent !== undefined &&
        currentTent.expiresAt > now &&
        currentTent.attemptId === params.attemptId
      ) {
        this.tentativeIdentityLocks.delete(kId);
        cemented = true;
      }
    }

    if (kGrp) {
      const currentGrpTent = this.tentativeGroupLocks.get(kGrp);
      if (
        currentGrpTent !== undefined &&
        currentGrpTent.expiresAt > now &&
        currentGrpTent.attemptId === params.attemptId
      ) {
        this.tentativeGroupLocks.delete(kGrp);
        cemented = true;
      }
    }

    if (isIdLocked && !cemented) {
      return false;
    }

    const markFailedInList = (map: Map<string, TimestampedHit[]>, mapKey: string): boolean => {
      const list = map.get(mapKey);
      if (!list) return false;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].attemptId === params.attemptId && list[i].state === 'pending') {
          list[i].state = 'failed';
          return true;
        }
      }
      return false;
    };

    const markedId = markFailedInList(this.identityBuckets, kId);
    if (kGrp) {
      markFailedInList(this.groupBuckets, kGrp);
    }

    return cemented || markedId;
  }

  /**
   * B-01 & A-02: Parity with `RECORD_SUCCESS_LUA`.
   * - Verifies pending `attemptId` exists in `identityBuckets`; otherwise returns `false` (idempotent).
   * - Preserves newer hits (`ts > attemptTs`) and concurrent same-ms hits (`ts === attemptTs`, other attemptId).
   * - Never unlocks an active lockout owned by another attempt.
   * - Refunds only this attempt's group hit & unlocks `lockedGroupUntil` only if this attempt owns the tentative group lock.
   */
  async recordSuccess(params: {
    keys: ResolvedRateLimitKeys;
    attemptId: string;
    config: DistributedRateLimitConfig;
    nowOverrideMs?: number;
  }): Promise<boolean> {
    if (!params.attemptId) return false;
    const now = params.nowOverrideMs ?? Date.now();
    this.pruneExpiredLocks(now);

    const { scope, identityKey, groupKey, groupLimit } = params.keys;
    const kId = this.scopedKey(scope, identityKey);

    const idHits = this.pruneBucket(this.identityBuckets, kId, params.config.windowMs, now);
    let ownIndex = -1;
    for (let i = idHits.length - 1; i >= 0; i--) {
      if (idHits[i].attemptId === params.attemptId && idHits[i].state === 'pending') {
        ownIndex = i;
        break;
      }
    }
    if (ownIndex === -1) {
      return false;
    }
    const attemptTs = idHits[ownIndex].ts;

    const lockedUntil = this.lockedIdentityUntil.get(kId);
    let clearedOwnIdTentative = false;
    if (lockedUntil !== undefined && lockedUntil > now) {
      const currentTent = this.tentativeIdentityLocks.get(kId);
      const isOwnActiveTentative =
        currentTent !== undefined &&
        currentTent.expiresAt > now &&
        currentTent.attemptId === params.attemptId;
      if (!isOwnActiveTentative) {
        return false;
      }
      clearedOwnIdTentative = true;
    }

    // Keep hits strictly newer than `attemptTs` OR same-ms hits belonging to OTHER attempts
    const remainingIdHits = idHits.filter(
      (entry, idx) =>
        idx !== ownIndex && (entry.ts > attemptTs || entry.ts === attemptTs)
    );
    if (remainingIdHits.length === 0) {
      this.identityBuckets.delete(kId);
    } else {
      this.identityBuckets.set(kId, remainingIdHits);
    }

    if (clearedOwnIdTentative) {
      this.tentativeIdentityLocks.delete(kId);
      if (remainingIdHits.length < params.config.maxIdentityAttempts) {
        this.lockedIdentityUntil.delete(kId);
      }
    } else if (lockedUntil !== undefined && lockedUntil <= now) {
      this.lockedIdentityUntil.delete(kId);
      this.tentativeIdentityLocks.delete(kId);
    }

    if (groupKey) {
      const kGrp = this.scopedKey(scope, groupKey);
      const groupHits = this.pruneBucket(this.groupBuckets, kGrp, params.config.windowMs, now);
      const lockedGrpUntil = this.lockedGroupUntil.get(kGrp);
      const isGrpLocked = lockedGrpUntil !== undefined && lockedGrpUntil > now;
      let clearedOwnGrpTentative = false;

      if (isGrpLocked) {
        const currentGrpTent = this.tentativeGroupLocks.get(kGrp);
        if (
          currentGrpTent !== undefined &&
          currentGrpTent.expiresAt > now &&
          currentGrpTent.attemptId === params.attemptId
        ) {
          clearedOwnGrpTentative = true;
        }
      } else if (lockedGrpUntil !== undefined) {
        this.lockedGroupUntil.delete(kGrp);
        this.tentativeGroupLocks.delete(kGrp);
      }

      if (!isGrpLocked || clearedOwnGrpTentative) {
        for (let i = groupHits.length - 1; i >= 0; i--) {
          if (groupHits[i].attemptId === params.attemptId && groupHits[i].state === 'pending') {
            groupHits.splice(i, 1);
            break;
          }
        }
        if (groupHits.length === 0) {
          this.groupBuckets.delete(kGrp);
        } else {
          this.groupBuckets.set(kGrp, groupHits);
        }
        if (clearedOwnGrpTentative) {
          this.tentativeGroupLocks.delete(kGrp);
          if (groupHits.length < groupLimit) {
            this.lockedGroupUntil.delete(kGrp);
          }
        }
      }
    }

    return true;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  /** Inspection helpers strictly for unit/audit tests (keys contain only scope + hashed keys). */
  getTrackedKeySnapshot(): {
    identityKeys: string[];
    groupKeys: string[];
    ipKeys: string[];
    lockedIdentityKeys: string[];
    lockedGroupKeys: string[];
    tentativeIdentityKeys: string[];
    tentativeGroupKeys: string[];
  } {
    return {
      identityKeys: Array.from(this.identityBuckets.keys()),
      groupKeys: Array.from(this.groupBuckets.keys()),
      ipKeys: Array.from(this.ipBuckets.keys()),
      lockedIdentityKeys: Array.from(this.lockedIdentityUntil.keys()),
      lockedGroupKeys: Array.from(this.lockedGroupUntil.keys()),
      tentativeIdentityKeys: Array.from(this.tentativeIdentityLocks.keys()),
      tentativeGroupKeys: Array.from(this.tentativeGroupLocks.keys()),
    };
  }

  reset(): void {
    this.identityBuckets.clear();
    this.groupBuckets.clear();
    this.ipBuckets.clear();
    this.lockedIdentityUntil.clear();
    this.lockedGroupUntil.clear();
    this.tentativeIdentityLocks.clear();
    this.tentativeGroupLocks.clear();
    this.lastSweepAt = 0;
  }
}

/**
 * ============================================================================
 * UPSTASH REDIS HTTPS REST ADAPTER (NODE.JS BUILT-IN FETCH)
 * ============================================================================
 */

export interface UpstashRedisStoreOptions {
  restUrl: string;
  restToken: string;
  operationTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type UpstashCommandErrorCategory =
  | 'NOSCRIPT'
  | 'CAPACITY_LIMIT'
  | 'STORE_UNAVAILABLE';

function isDisallowedUpstashHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!lower) return true;

  // Reject raw IPv6 literals (URL parser keeps brackets `[::1]`) or colon-containing hosts
  if (lower.startsWith('[') || lower.includes(':')) {
    return true;
  }

  // Reject raw IPv4 literals (loopback 127.x, metadata 169.254.169.254, private RFC1918, etc.)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) {
    return true;
  }

  // Reject integer/hex/octal single-label IP representations and single-label hosts without dot
  if (!lower.includes('.')) {
    return true;
  }

  // Reject localhost, local, internal, and cloud metadata domains
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata'
  ) {
    return true;
  }

  // Strict RFC-compliant DNS hostname characters
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(lower)) {
    return true;
  }

  return false;
}

/**
 * G-02: Strict Upstash REST URL validation.
 * - Requires HTTPS protocol.
 * - Rejects embedded username/password.
 * - Rejects query strings (`?`) and fragments (`#`).
 * - Requires root path (`/` or empty) matching Upstash REST JSON endpoint format.
 * - Rejects localhost, loopback, link-local, cloud metadata (`169.254.169.254`), and raw IP literals.
 */
export function validateUpstashRestUrl(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port) return null;
    if (parsed.search || parsed.hash) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    if (isDisallowedUpstashHostname(parsed.hostname)) return null;
    return `${parsed.origin}`;
  } catch {
    return null;
  }
}

/**
 * G-03: Strict Redis error classification.
 * ONLY errors beginning with token `NOSCRIPT` trigger max-1 `EVAL` fallback.
 */
export function classifyRedisErrorMessage(errorMessage: string): UpstashCommandErrorCategory {
  const trimmed = errorMessage.trim();
  if (/^NOSCRIPT\b/i.test(trimmed)) {
    return 'NOSCRIPT';
  }
  if (/\bOOM\b|maxmemory|out of memory|capacity/i.test(trimmed)) {
    return 'CAPACITY_LIMIT';
  }
  return 'STORE_UNAVAILABLE';
}

type UpstashExecOutcome =
  | { ok: true; result: unknown }
  | { ok: false; category: UpstashCommandErrorCategory };

export class UpstashRedisRateLimitStore implements RateLimitStore {
  public readonly backendName = 'upstash-redis' as const;

  private readonly restUrl: string;
  private readonly restToken: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: UpstashRedisStoreOptions) {
    const validatedUrl = validateUpstashRestUrl(options.restUrl);
    if (!validatedUrl) {
      throw new Error('UPSTASH_INVALID_HTTPS_URL');
    }
    const token = typeof options.restToken === 'string' ? options.restToken.trim() : '';
    if (!token) {
      throw new Error('UPSTASH_MISSING_REST_TOKEN');
    }
    const resolvedFetch = options.fetchImpl ?? globalThis.fetch;
    if (typeof resolvedFetch !== 'function') {
      throw new Error('FETCH_API_UNAVAILABLE');
    }

    this.restUrl = validatedUrl;
    this.restToken = token;
    this.defaultTimeoutMs = clampOperationTimeoutMs(options.operationTimeoutMs);
    this.fetchImpl = resolvedFetch;
  }

  /**
   * Executes a single Upstash REST command within `remainingTimeoutMs`.
   * - G-01: Enforces `redirect: 'error'` so redirects are never followed.
   * - C-01: Uses exact `remainingTimeoutMs` (caller clamps top-level budget once).
   * - NEVER retries network errors, timeouts, HTTP errors, or OOM.
   * - NEVER leaks `restToken` or upstream error details.
   */
  private async executeCommand(
    command: Array<string | number>,
    remainingTimeoutMs: number
  ): Promise<UpstashExecOutcome> {
    if (!Number.isFinite(remainingTimeoutMs) || remainingTimeoutMs <= 0) {
      return { ok: false, category: 'STORE_UNAVAILABLE' };
    }

    const effectiveTimeout = Math.max(1, Math.floor(remainingTimeoutMs));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);

    try {
      const response = await this.fetchImpl(this.restUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.restToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(command),
        signal: controller.signal,
        redirect: 'error',
      });

      if (!response || response.status !== 200) {
        return { ok: false, category: 'STORE_UNAVAILABLE' };
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return { ok: false, category: 'STORE_UNAVAILABLE' };
      }

      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, category: 'STORE_UNAVAILABLE' };
      }

      const record = payload as Record<string, unknown>;
      if (record.error !== undefined && record.error !== null) {
        if (typeof record.error === 'string' && record.error.length > 0) {
          return { ok: false, category: classifyRedisErrorMessage(record.error) };
        }
        return { ok: false, category: 'STORE_UNAVAILABLE' };
      }

      if (!Object.prototype.hasOwnProperty.call(record, 'result')) {
        return { ok: false, category: 'STORE_UNAVAILABLE' };
      }

      return { ok: true, result: record.result };
    } catch {
      return { ok: false, category: 'STORE_UNAVAILABLE' };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * C-01 & G-04: Runs an atomic Lua script via `EVALSHA` with AT MOST ONE fallback to `EVAL`
   * strictly on `^NOSCRIPT\b`, sharing ONE absolute deadline budget across both calls.
   */
  private async runLuaScript(
    scriptName: keyof typeof RATE_LIMIT_LUA_SCRIPTS,
    keys: string[],
    args: Array<string | number>,
    timeoutMs: number
  ): Promise<UpstashExecOutcome> {
    assertSameRedisHashSlot(keys);

    const totalBudgetMs = clampOperationTimeoutMs(timeoutMs);
    const deadlineMs = Date.now() + totalBudgetMs;

    const sha = RATE_LIMIT_LUA_SHAS[scriptName];
    const evalShaOutcome = await this.executeCommand(
      ['EVALSHA', sha, keys.length, ...keys, ...args],
      deadlineMs - Date.now()
    );

    if (evalShaOutcome.ok || evalShaOutcome.category !== 'NOSCRIPT') {
      return evalShaOutcome;
    }

    // Check shared deadline before sending fallback EVAL; never exceed total budget
    const remainingForFallback = deadlineMs - Date.now();
    if (remainingForFallback <= 0) {
      return { ok: false, category: 'STORE_UNAVAILABLE' };
    }

    const script = RATE_LIMIT_LUA_SCRIPTS[scriptName];
    const evalOutcome = await this.executeCommand(
      ['EVAL', script, keys.length, ...keys, ...args],
      remainingForFallback
    );
    if (!evalOutcome.ok && evalOutcome.category === 'NOSCRIPT') {
      return { ok: false, category: 'STORE_UNAVAILABLE' };
    }
    return evalOutcome;
  }

  private parseCheckTuple(
    raw: unknown,
    windowMs: number,
    attemptId?: string
  ): AsyncRateLimitCheckResult {
    const fallbackRetry = defaultFailClosedRetrySeconds(windowMs);
    if (!Array.isArray(raw) || raw.length !== 3) {
      return { allowed: false, retryAfterSeconds: fallbackRetry, reason: 'STORE_UNAVAILABLE' };
    }

    const allowedFlag = raw[0];
    const retryVal = raw[1];
    const reasonCode = raw[2];

    if (allowedFlag !== 0 && allowedFlag !== 1) {
      return { allowed: false, retryAfterSeconds: fallbackRetry, reason: 'STORE_UNAVAILABLE' };
    }
    if (
      typeof retryVal !== 'number' ||
      !Number.isFinite(retryVal) ||
      retryVal < 0 ||
      !Number.isInteger(retryVal)
    ) {
      return { allowed: false, retryAfterSeconds: fallbackRetry, reason: 'STORE_UNAVAILABLE' };
    }

    if (allowedFlag === 1) {
      if (reasonCode !== 'OK') {
        return { allowed: false, retryAfterSeconds: fallbackRetry, reason: 'STORE_UNAVAILABLE' };
      }
      return {
        allowed: true,
        retryAfterSeconds: 0,
        ...(attemptId ? { attemptId } : {}),
      };
    }

    if (reasonCode !== 'IDENTITY_LIMIT' && reasonCode !== 'IP_LIMIT') {
      return { allowed: false, retryAfterSeconds: fallbackRetry, reason: 'STORE_UNAVAILABLE' };
    }

    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, retryVal),
      reason: reasonCode,
    };
  }

  private mapFailureResult(
    category: UpstashCommandErrorCategory,
    windowMs: number
  ): AsyncRateLimitCheckResult {
    return {
      allowed: false,
      retryAfterSeconds: defaultFailClosedRetrySeconds(windowMs),
      reason: category === 'CAPACITY_LIMIT' ? 'CAPACITY_LIMIT' : 'STORE_UNAVAILABLE',
    };
  }

  async consumeIpOnly(params: {
    scope: RateLimitScope;
    ipKey: string;
    attemptId: string;
    config: DistributedRateLimitConfig;
  }): Promise<AsyncRateLimitCheckResult> {
    const bundle = buildRedisRateLimitKeys(params.scope, {
      ipKey: params.ipKey,
      identityKey: 'unused',
      groupKey: '',
    });
    const timeoutMs = params.config.operationTimeoutMs ?? this.defaultTimeoutMs;
    const outcome = await this.runLuaScript(
      'consumeIpOnly',
      [bundle.ipKey],
      [params.config.windowMs, params.config.maxIpAttempts, params.attemptId],
      timeoutMs
    );
    if (!outcome.ok) {
      return this.mapFailureResult(outcome.category, params.config.windowMs);
    }
    return this.parseCheckTuple(outcome.result, params.config.windowMs, params.attemptId);
  }

  async consumeSubject(params: {
    keys: ResolvedRateLimitKeys;
    attemptId: string;
    skipIpCheck: boolean;
    config: DistributedRateLimitConfig;
  }): Promise<AsyncRateLimitCheckResult> {
    const bundle = buildRedisRateLimitKeys(params.keys.scope, params.keys);
    const timeoutMs = params.config.operationTimeoutMs ?? this.defaultTimeoutMs;
    const outcome = await this.runLuaScript(
      'consumeSubject',
      [
        bundle.identityKey,
        bundle.lockIdentityKey,
        bundle.tentativeIdentityKey,
        bundle.groupKey,
        bundle.lockGroupKey,
        bundle.tentativeGroupKey,
        bundle.ipKey,
      ],
      [
        params.config.windowMs,
        params.config.maxIdentityAttempts,
        params.keys.groupLimit,
        params.config.maxIpAttempts,
        params.keys.groupKey ? 1 : 0,
        params.skipIpCheck ? 1 : 0,
        params.attemptId,
        params.config.tentativeLeaseMs,
      ],
      timeoutMs
    );
    if (!outcome.ok) {
      return this.mapFailureResult(outcome.category, params.config.windowMs);
    }
    return this.parseCheckTuple(outcome.result, params.config.windowMs, params.attemptId);
  }

  async confirmFailure(params: {
    scope: RateLimitScope;
    identityKey: string;
    groupKey?: string;
    attemptId: string;
    operationTimeoutMs?: number;
  }): Promise<boolean> {
    if (!params.attemptId) return false;
    const bundle = buildRedisRateLimitKeys(params.scope, {
      ipKey: 'unused',
      identityKey: params.identityKey,
      groupKey: params.groupKey || '',
    });
    const timeoutMs = params.operationTimeoutMs ?? this.defaultTimeoutMs;
    const outcome = await this.runLuaScript(
      'confirmFailure',
      [
        bundle.identityKey,
        bundle.lockIdentityKey,
        bundle.tentativeIdentityKey,
        bundle.groupKey,
        bundle.tentativeGroupKey,
      ],
      [params.attemptId, params.groupKey ? 1 : 0],
      timeoutMs
    );
    return outcome.ok && outcome.result === 1;
  }

  async recordSuccess(params: {
    keys: ResolvedRateLimitKeys;
    attemptId: string;
    config: DistributedRateLimitConfig;
  }): Promise<boolean> {
    if (!params.attemptId) return false;
    const bundle = buildRedisRateLimitKeys(params.keys.scope, params.keys);
    const timeoutMs = params.config.operationTimeoutMs ?? this.defaultTimeoutMs;
    const outcome = await this.runLuaScript(
      'recordSuccess',
      [
        bundle.identityKey,
        bundle.lockIdentityKey,
        bundle.tentativeIdentityKey,
        bundle.groupKey,
        bundle.lockGroupKey,
        bundle.tentativeGroupKey,
      ],
      [
        params.config.windowMs,
        params.config.maxIdentityAttempts,
        params.keys.groupLimit,
        params.keys.groupKey ? 1 : 0,
        params.attemptId,
      ],
      timeoutMs
    );
    return outcome.ok && outcome.result === 1;
  }

  async checkOnly(params: {
    keys: ResolvedRateLimitKeys;
    skipIpCheck: boolean;
    config: DistributedRateLimitConfig;
  }): Promise<AsyncRateLimitCheckResult> {
    const bundle = buildRedisRateLimitKeys(params.keys.scope, params.keys);
    const timeoutMs = params.config.operationTimeoutMs ?? this.defaultTimeoutMs;
    const outcome = await this.runLuaScript(
      'checkOnly',
      [
        bundle.identityKey,
        bundle.lockIdentityKey,
        bundle.groupKey,
        bundle.lockGroupKey,
        bundle.ipKey,
      ],
      [
        params.config.windowMs,
        params.config.maxIdentityAttempts,
        params.keys.groupLimit,
        params.config.maxIpAttempts,
        params.keys.groupKey ? 1 : 0,
        params.skipIpCheck ? 1 : 0,
      ],
      timeoutMs
    );
    if (!outcome.ok) {
      return this.mapFailureResult(outcome.category, params.config.windowMs);
    }
    return this.parseCheckTuple(outcome.result, params.config.windowMs);
  }

  async ping(): Promise<boolean> {
    const outcome = await this.executeCommand(['PING'], this.defaultTimeoutMs);
    return outcome.ok && outcome.result === 'PONG';
  }
}

/**
 * ============================================================================
 * FAIL-CLOSED UNCONFIGURED RATE LIMITER
 * ============================================================================
 * Never stores secrets in diagnostics, never falls back to Map, never allows requests.
 */
export class FailClosedUnconfiguredRateLimiter implements AsyncLoginRateLimiter {
  public readonly scope: RateLimitScope;
  public readonly backendName = 'fail-closed-unconfigured' as const;
  public readonly diagnosticCode: string;
  private readonly retryAfterSeconds: number;

  constructor(
    scope: RateLimitScope,
    diagnosticCode = 'DISTRIBUTED_RATE_LIMITER_UNCONFIGURED',
    windowMs?: number
  ) {
    this.scope = scope;
    this.diagnosticCode = diagnosticCode;
    const baseWindow = windowMs ?? (SCOPE_DEFAULT_CONFIGS[scope]?.windowMs || 15 * 60 * 1000);
    this.retryAfterSeconds = defaultFailClosedRetrySeconds(baseWindow);
  }

  private blocked(): AsyncRateLimitCheckResult {
    return {
      allowed: false,
      retryAfterSeconds: this.retryAfterSeconds,
      reason: 'STORE_UNAVAILABLE',
    };
  }

  async checkAndConsumeIpOnly(_params?: {
    sourceIp: string;
    now?: number;
  }): Promise<AsyncRateLimitCheckResult> {
    return this.blocked();
  }

  async checkAndConsume(_params?: RateLimitSubjectParams): Promise<AsyncRateLimitCheckResult> {
    return this.blocked();
  }

  async confirmFailure(_params?: {
    phone?: string;
    actorId?: string;
    studentId?: string;
    attemptId?: string;
    now?: number;
  }): Promise<boolean> {
    return false;
  }

  async recordSuccess(_params?: {
    sourceIp?: string;
    phone?: string;
    actorId?: string;
    studentId?: string;
    attemptId?: string;
    now?: number;
  }): Promise<boolean> {
    return false;
  }

  async checkOnly(_params?: RateLimitSubjectParams): Promise<AsyncRateLimitCheckResult> {
    return this.blocked();
  }

  async ping(): Promise<boolean> {
    return false;
  }
}

/**
 * ============================================================================
 * HIGH-LEVEL DISTRIBUTED LOGIN RATE LIMITER WRAPPER
 * ============================================================================
 */
export class DistributedLoginRateLimiter implements AsyncLoginRateLimiter {
  public readonly scope: RateLimitScope;
  public readonly config: DistributedRateLimitConfig;
  private readonly store: RateLimitStore;
  private readonly hmacSecret?: string;
  private readonly requireHmac: boolean;

  constructor(params: {
    scope: RateLimitScope;
    store: RateLimitStore;
    config?: Partial<DistributedRateLimitConfig>;
    hmacSecret?: string;
  }) {
    this.scope = params.scope;
    this.store = params.store;
    this.config = normalizeDistributedRateLimitConfig(params.scope, params.config);
    this.requireHmac = params.store.backendName === 'upstash-redis';

    if (this.requireHmac) {
      const validated = validateHmacSecret(params.hmacSecret);
      if (!validated.valid) {
        throw new Error('DISTRIBUTED_HMAC_SECRET_REQUIRED');
      }
      this.hmacSecret = validated.secret;
    } else if (params.hmacSecret !== undefined) {
      const validated = validateHmacSecret(params.hmacSecret);
      if (!validated.valid) {
        throw new Error('DISTRIBUTED_HMAC_SECRET_WEAK');
      }
      this.hmacSecret = validated.secret;
    }
  }

  public get backendName(): RateLimitBackendName {
    return this.store.backendName;
  }

  private unavailable(): AsyncRateLimitCheckResult {
    return {
      allowed: false,
      retryAfterSeconds: defaultFailClosedRetrySeconds(this.config.windowMs),
      reason: 'STORE_UNAVAILABLE',
    };
  }

  async checkAndConsumeIpOnly(params: {
    sourceIp: string;
    now?: number;
  }): Promise<AsyncRateLimitCheckResult> {
    try {
      const ipKey = resolveHashedIpKey(params.sourceIp, this.hmacSecret, this.requireHmac);
      const attemptId = generateAttemptId();
      return await this.store.consumeIpOnly({
        scope: this.scope,
        ipKey,
        attemptId,
        config: this.config,
        nowOverrideMs: params.now,
      });
    } catch {
      return this.unavailable();
    }
  }

  async checkAndConsume(params: RateLimitSubjectParams): Promise<AsyncRateLimitCheckResult> {
    try {
      const keys = resolveRateLimitKeys(
        this.scope,
        params,
        this.config.maxIdentityAttempts,
        this.hmacSecret,
        this.requireHmac
      );
      const attemptId = generateAttemptId();
      return await this.store.consumeSubject({
        keys,
        attemptId,
        skipIpCheck: Boolean(params.skipIpCheck),
        config: this.config,
        nowOverrideMs: params.now,
      });
    } catch {
      return this.unavailable();
    }
  }

  async confirmFailure(params: {
    phone?: string;
    actorId?: string;
    studentId?: string;
    attemptId?: string;
    now?: number;
  }): Promise<boolean> {
    if (typeof params.attemptId !== 'string' || params.attemptId.length === 0) {
      return false;
    }
    try {
      const keys = resolveRateLimitKeys(
        this.scope,
        params,
        this.config.maxIdentityAttempts,
        this.hmacSecret,
        this.requireHmac
      );
      return await this.store.confirmFailure({
        scope: this.scope,
        identityKey: keys.identityKey,
        groupKey: keys.groupKey,
        attemptId: params.attemptId,
        operationTimeoutMs: this.config.operationTimeoutMs,
        nowOverrideMs: params.now,
      });
    } catch {
      return false;
    }
  }

  async recordSuccess(params: {
    sourceIp?: string;
    phone?: string;
    actorId?: string;
    studentId?: string;
    attemptId?: string;
    now?: number;
  }): Promise<boolean> {
    if (typeof params.attemptId !== 'string' || params.attemptId.length === 0) {
      return false;
    }
    try {
      const keys = resolveRateLimitKeys(
        this.scope,
        params,
        this.config.maxIdentityAttempts,
        this.hmacSecret,
        this.requireHmac
      );
      return await this.store.recordSuccess({
        keys,
        attemptId: params.attemptId,
        config: this.config,
        nowOverrideMs: params.now,
      });
    } catch {
      return false;
    }
  }

  async checkOnly(params: RateLimitSubjectParams): Promise<AsyncRateLimitCheckResult> {
    try {
      const keys = resolveRateLimitKeys(
        this.scope,
        params,
        this.config.maxIdentityAttempts,
        this.hmacSecret,
        this.requireHmac
      );
      return await this.store.checkOnly({
        keys,
        skipIpCheck: Boolean(params.skipIpCheck),
        config: this.config,
        nowOverrideMs: params.now,
      });
    } catch {
      return this.unavailable();
    }
  }

  async ping(): Promise<boolean> {
    try {
      if (typeof this.store.ping === 'function') {
        return await this.store.ping();
      }
      return false;
    } catch {
      return false;
    }
  }
}

/**
 * ============================================================================
 * RUNTIME FACTORY (STRICT FAIL-CLOSED POLICY — E-01, F-01, F-02, F-03)
 * ============================================================================
 * Rules:
 * 0. `BFA_RATE_LIMIT_BACKEND` MUST be `""`, `"redis"`, or `"memory"`; any unknown value
 *    fails closed with `INVALID_RATE_LIMIT_BACKEND_CONFIG` (F-01).
 * 0b. `BFA_RATE_LIMIT_TENTATIVE_LEASE_MS` (if set) MUST be a valid positive finite number;
 *    invalid values fail closed with `INVALID_TENTATIVE_LEASE_CONFIG` (F-03).
 * 1. Deployment runtime (`VERCEL=1` OR `VERCEL_ENV=production|preview`, F-02):
 *    - `BFA_RATE_LIMIT_BACKEND=memory` -> REJECTED FAIL-CLOSED (`MEMORY_BACKEND_FORBIDDEN_ON_VERCEL`).
 *    - Valid HTTPS `UPSTASH_REDIS_REST_URL`, non-empty `UPSTASH_REDIS_REST_TOKEN`, AND valid
 *      `BFA_RATE_LIMIT_HMAC_SECRET` (>= 32 UTF-8 bytes, E-01) are ALL MANDATORY.
 *    - Missing/invalid credentials or HMAC secret -> `FailClosedUnconfiguredRateLimiter` (ZERO fallback to Map).
 * 2. `BFA_RATE_LIMIT_BACKEND=redis` (anywhere):
 *    - Valid HTTPS Upstash credentials + `BFA_RATE_LIMIT_HMAC_SECRET` (>= 32 UTF-8 bytes) MANDATORY.
 *    - Missing/invalid -> `FailClosedUnconfiguredRateLimiter`.
 * 3. `NODE_ENV=test` (non-deployment, non-explicit-redis):
 *    - Deterministic `InMemoryRateLimitStore`. (If `BFA_RATE_LIMIT_HMAC_SECRET` is explicitly set
 *      in env, it must still be valid >= 32 bytes; otherwise fail-closed.)
 * 4. Local non-serverless (non-test):
 *    - `InMemoryRateLimitStore` ONLY when explicitly allowed (`BFA_RATE_LIMIT_BACKEND=memory`
 *      + `BFA_ALLOW_LOCAL_MEMORY_RATE_LIMIT=true` or `allowExplicitLocalMemory: true`).
 *    - Otherwise uses Redis ONLY if both Upstash credentials and valid HMAC secret exist, else fail-closed.
 */
export interface RuntimeRateLimiterFactoryOptions {
  scope: RateLimitScope;
  config?: Partial<DistributedRateLimitConfig>;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  sharedMemoryStore?: InMemoryRateLimitStore;
  allowExplicitLocalMemory?: boolean;
}

export function createRateLimiterForRuntime(
  options: RuntimeRateLimiterFactoryOptions
): AsyncLoginRateLimiter {
  const env = options.env ?? process.env;
  const scope = options.scope;

  const baseWindowMs = sanitizePositiveInt(
    options.config?.windowMs,
    (SCOPE_DEFAULT_CONFIGS[scope] || DEFAULT_PARENT_LOGIN_RATE_LIMIT).windowMs
  );

  // F-01: Strict backend config validation
  const requestedBackend = (env.BFA_RATE_LIMIT_BACKEND || '').trim().toLowerCase();
  if (!VALID_BACKEND_CONFIG_VALUES.has(requestedBackend)) {
    return new FailClosedUnconfiguredRateLimiter(
      scope,
      'INVALID_RATE_LIMIT_BACKEND_CONFIG',
      baseWindowMs
    );
  }

  // F-03: Strict tentative lease parsing from env / config
  const rawLeaseInput =
    options.config?.tentativeLeaseMs !== undefined
      ? options.config.tentativeLeaseMs
      : env.BFA_RATE_LIMIT_TENTATIVE_LEASE_MS;
  const parsedLease = parseTentativeLeaseMs(rawLeaseInput, baseWindowMs);
  if (!parsedLease.valid) {
    return new FailClosedUnconfiguredRateLimiter(
      scope,
      'INVALID_TENTATIVE_LEASE_CONFIG',
      baseWindowMs
    );
  }

  const timeoutMs = clampOperationTimeoutMs(
    options.config?.operationTimeoutMs ?? env.BFA_RATE_LIMIT_TIMEOUT_MS
  );
  const resolvedConfig = normalizeDistributedRateLimitConfig(scope, {
    ...options.config,
    operationTimeoutMs: timeoutMs,
    tentativeLeaseMs: parsedLease.leaseMs,
  });

  // F-02: Detect all Vercel deployment environments
  const vercelEnv = (env.VERCEL_ENV || '').trim().toLowerCase();
  const isDeploymentRuntime =
    (env.VERCEL || '').trim() === '1' ||
    vercelEnv === 'production' ||
    vercelEnv === 'preview';
  const nodeEnv = (env.NODE_ENV || '').trim().toLowerCase();
  const allowLocalMemoryEnv =
    (env.BFA_ALLOW_LOCAL_MEMORY_RATE_LIMIT || '').trim().toLowerCase() === 'true';

  const validatedUrl = validateUpstashRestUrl(env.UPSTASH_REDIS_REST_URL);
  const restToken = (env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  const hasValidUpstashCreds = Boolean(validatedUrl && restToken);

  // E-01: Validate HMAC secret
  const hmacProvidedInEnv = env.BFA_RATE_LIMIT_HMAC_SECRET !== undefined;
  const hmacValidation = validateHmacSecret(env.BFA_RATE_LIMIT_HMAC_SECRET);

  const buildRedisLimiter = (): AsyncLoginRateLimiter => {
    if (!hasValidUpstashCreds) {
      return new FailClosedUnconfiguredRateLimiter(
        scope,
        isDeploymentRuntime
          ? 'VERCEL_REDIS_CREDENTIALS_MISSING_OR_INVALID'
          : 'REDIS_CREDENTIALS_MISSING_OR_INVALID',
        resolvedConfig.windowMs
      );
    }
    if (!hmacValidation.valid) {
      return new FailClosedUnconfiguredRateLimiter(
        scope,
        'HMAC_SECRET_MISSING_OR_WEAK',
        resolvedConfig.windowMs
      );
    }
    try {
      const redisStore = new UpstashRedisRateLimitStore({
        restUrl: validatedUrl as string,
        restToken,
        operationTimeoutMs: resolvedConfig.operationTimeoutMs,
        fetchImpl: options.fetchImpl,
      });
      return new DistributedLoginRateLimiter({
        scope,
        store: redisStore,
        config: resolvedConfig,
        hmacSecret: hmacValidation.secret,
      });
    } catch {
      return new FailClosedUnconfiguredRateLimiter(
        scope,
        'UPSTASH_STORE_INIT_FAILED',
        resolvedConfig.windowMs
      );
    }
  };

  const buildLocalMemoryLimiter = (): AsyncLoginRateLimiter => {
    if (hmacProvidedInEnv && !hmacValidation.valid) {
      return new FailClosedUnconfiguredRateLimiter(
        scope,
        'HMAC_SECRET_MISSING_OR_WEAK',
        resolvedConfig.windowMs
      );
    }
    const memStore = options.sharedMemoryStore ?? new InMemoryRateLimitStore();
    return new DistributedLoginRateLimiter({
      scope,
      store: memStore,
      config: resolvedConfig,
      ...(hmacValidation.valid ? { hmacSecret: hmacValidation.secret } : {}),
    });
  };

  // Rule 1: Vercel deployment runtime (VERCEL=1 or VERCEL_ENV=production|preview) — Redis + HMAC mandatory
  if (isDeploymentRuntime) {
    if (requestedBackend === 'memory') {
      return new FailClosedUnconfiguredRateLimiter(
        scope,
        'MEMORY_BACKEND_FORBIDDEN_ON_VERCEL',
        resolvedConfig.windowMs
      );
    }
    return buildRedisLimiter();
  }

  // Rule 2: Explicit Redis backend anywhere — credentials + HMAC secret mandatory
  if (requestedBackend === 'redis') {
    return buildRedisLimiter();
  }

  // Rule 3: Deterministic test runtime (non-deployment, non-explicit-redis)
  if (nodeEnv === 'test') {
    return buildLocalMemoryLimiter();
  }

  // Rule 4: Non-serverless local runtime — InMemory ONLY when explicitly allowed
  if (
    requestedBackend === 'memory' &&
    (allowLocalMemoryEnv || options.allowExplicitLocalMemory === true)
  ) {
    return buildLocalMemoryLimiter();
  }

  // If valid Redis credentials exist in local non-test runtime and memory was not requested, require full Redis + HMAC
  if (requestedBackend !== 'memory' && hasValidUpstashCreds) {
    return buildRedisLimiter();
  }

  // Default fail-closed: never silently fall back to unapproved in-memory Map
  return new FailClosedUnconfiguredRateLimiter(
    scope,
    'LOCAL_MEMORY_BACKEND_NOT_EXPLICITLY_ALLOWED',
    resolvedConfig.windowMs
  );
}
