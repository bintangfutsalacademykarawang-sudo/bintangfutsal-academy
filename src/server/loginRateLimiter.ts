import crypto from 'node:crypto';
import { normalizePhoneNumber } from '../utils/phoneUtils.js';
import { normalizeStudentIdInput } from './trustedBackendService.js';

/**
 * BFA HUB — Privacy-Preserving Sliding-Window Rate Limiter
 * (Phase 3B.6.6 ADV-H-01, Phase 3B.7.0 AUDIT-3B69-M-01, Phase 3B.7.1 VERIFY-B-M-01 & Phase 3B.7.2 VERIFY-B-L-01..03)
 *
 * - Keys are ALWAYS SHA-256 hashes (never stores or logs raw WhatsApp phone numbers, actor IDs, or Student IDs).
 * - Enforces independent buckets in SEPARATE bounded maps with explicit hard capacity caps:
 *   1. `identityBuckets` (maxTrackedKeys): per hashed (phone|actorId + canonicalStudentId) identity (IP-INDEPENDENT).
 *   2. `groupBuckets` (maxGroupKeys): per hashed phone or actorId group (prevents cross-sibling/invalid-ID flooding).
 *   3. `ipBuckets` (maxTrackedKeys): per trusted sourceIp (supports pre-auth IP limiting via `checkAndConsumeIpOnly`).
 *   4. `lockedIdentityUntil` (maxLockedKeys): active identity lockouts (NEVER evicted while active).
 *   5. `lockedGroupUntil` (maxLockedKeys): active group lockouts (NEVER evicted while active).
 *   6. `tentativeLockAttemptId` (maxTentativeKeys): in-flight N-th attempt IDs (NEVER evicted while in-flight/active).
 * - Fail-closed capacity protection (VERIFY-B-L-01):
 *   - Eviction only removes expired entries first, then non-locked/non-in-flight entries.
 *   - If a map reaches its hard cap and NO safe non-locked entry can be evicted, returns fail-closed `CAPACITY_LIMIT`
 *     without evicting any active lockout or letting the request bypass the limiter.
 * - Lockout safety (AUDIT-3B69-M-01 & VERIFY-B-L-02):
 *   - `recordSuccess()` NEVER clears an active lockout (`lockedIdentityUntil > now`) unless the caller
 *     presents the exact unconfirmed `attemptId` of the in-flight N-th attempt that set a tentative lock.
 *   - `confirmFailure()` requires a matching numeric `attemptId` and immediately cements that tentative lock.
 * - Architectural note (ARCH-OPEN-01): In-memory per serverless instance (NOT a global cross-instance store).
 */

export interface RateLimitConfig {
  windowMs: number;
  maxIdentityAttempts: number;
  maxIpAttempts: number;
  maxTrackedKeys?: number;
  maxGroupKeys?: number;
  maxLockedKeys?: number;
  maxTentativeKeys?: number;
  sweepIntervalMs?: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
  reason?: 'IDENTITY_LIMIT' | 'IP_LIMIT' | 'CAPACITY_LIMIT';
  attemptId?: number;
}

export interface RateLimitSubjectParams {
  sourceIp: string;
  phone?: string;
  actorId?: string;
  studentId?: string;
  now?: number;
  /** Internal flag for 2-phase pre-auth IP + post-auth identity flow (avoids double-counting IP hits). */
  skipIpCheck?: boolean;
}

export const DEFAULT_PARENT_LOGIN_RATE_LIMIT: Required<RateLimitConfig> = {
  windowMs: 15 * 60 * 1000, // 15 minutes
  maxIdentityAttempts: 10,
  maxIpAttempts: 30,
  maxTrackedKeys: 5000,
  maxGroupKeys: 5000,
  maxLockedKeys: 5000,
  maxTentativeKeys: 5000,
  sweepIntervalMs: 60 * 1000, // 60 seconds periodic sweep
};

export const DEFAULT_PARENT_PASSWORD_RATE_LIMIT: Required<RateLimitConfig> = {
  windowMs: 15 * 60 * 1000, // 15 minutes
  maxIdentityAttempts: 5,
  maxIpAttempts: 20,
  maxTrackedKeys: 5000,
  maxGroupKeys: 5000,
  maxLockedKeys: 5000,
  maxTentativeKeys: 5000,
  sweepIntervalMs: 60 * 1000,
};

export const DEFAULT_PARENT_SWITCH_RATE_LIMIT: Required<RateLimitConfig> = {
  windowMs: 15 * 60 * 1000, // 15 minutes
  maxIdentityAttempts: 15,
  maxIpAttempts: 45,
  maxTrackedKeys: 5000,
  maxGroupKeys: 5000,
  maxLockedKeys: 5000,
  maxTentativeKeys: 5000,
  sweepIntervalMs: 60 * 1000,
};

export function hashPhoneForIndex(rawPhone: string): string {
  const normalized = normalizePhoneNumber(rawPhone || '');
  if (!normalized) return '';
  return crypto.createHash('sha256').update(`bfa_phone_idx_v1:${normalized}`).digest('hex');
}

function hashRateLimitKey(raw: string): string {
  return crypto.createHash('sha256').update(`bfa_rl_v1:${raw}`).digest('hex').slice(0, 32);
}

function sanitizePositiveBound(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function getOldestTimestamp(hits: number[]): number {
  let oldest = hits[0];
  for (let i = 1; i < hits.length; i++) {
    if (hits[i] < oldest) oldest = hits[i];
  }
  return oldest;
}

export class SlidingWindowLoginRateLimiter {
  private identityBuckets: Map<string, number[]> = new Map();
  private groupBuckets: Map<string, number[]> = new Map();
  private ipBuckets: Map<string, number[]> = new Map();
  private lockedIdentityUntil: Map<string, number> = new Map();
  private lockedGroupUntil: Map<string, number> = new Map();
  private tentativeLockAttemptId: Map<string, number> = new Map();
  private attemptSeq = 0;
  private lastSweepAt = 0;

  /** Alias legacy getter used by existing tests to inspect all tracked keys for privacy */
  public get buckets(): Map<string, number[]> {
    const combined = new Map<string, number[]>();
    for (const [k, v] of this.identityBuckets.entries()) combined.set(k, v);
    for (const [k, v] of this.groupBuckets.entries()) combined.set(k, v);
    for (const [k, v] of this.ipBuckets.entries()) combined.set(k, v);
    return combined;
  }

  private readonly config: Required<RateLimitConfig>;

  constructor(config?: Partial<RateLimitConfig>) {
    const maxTrackedKeys = sanitizePositiveBound(config?.maxTrackedKeys, DEFAULT_PARENT_LOGIN_RATE_LIMIT.maxTrackedKeys);
    const maxGroupKeys = sanitizePositiveBound(config?.maxGroupKeys, maxTrackedKeys);
    const maxLockedKeys = sanitizePositiveBound(config?.maxLockedKeys, maxTrackedKeys);
    const maxTentativeKeys = sanitizePositiveBound(config?.maxTentativeKeys, maxLockedKeys);

    this.config = {
      windowMs: sanitizePositiveBound(config?.windowMs, DEFAULT_PARENT_LOGIN_RATE_LIMIT.windowMs),
      maxIdentityAttempts: sanitizePositiveBound(
        config?.maxIdentityAttempts,
        DEFAULT_PARENT_LOGIN_RATE_LIMIT.maxIdentityAttempts
      ),
      maxIpAttempts: sanitizePositiveBound(config?.maxIpAttempts, DEFAULT_PARENT_LOGIN_RATE_LIMIT.maxIpAttempts),
      maxTrackedKeys,
      maxGroupKeys,
      maxLockedKeys,
      maxTentativeKeys,
      sweepIntervalMs: sanitizePositiveBound(config?.sweepIntervalMs, DEFAULT_PARENT_LOGIN_RATE_LIMIT.sweepIntervalMs),
    };
  }

  private resolveIpKey(sourceIp?: string): string {
    const cleanIp = (sourceIp || 'unknown').trim().toLowerCase() || 'unknown';
    return hashRateLimitKey(`ip:${cleanIp}`);
  }

  private resolveKeys(params: { sourceIp?: string; phone?: string; actorId?: string; studentId?: string }) {
    const ipKey = this.resolveIpKey(params.sourceIp);
    const phoneHash = hashPhoneForIndex(params.phone || '');
    const cleanActor = (params.actorId || '').trim();
    const actorHash = cleanActor ? hashRateLimitKey(`actor:${cleanActor}`) : '';
    // VERIFY-B-M-01: Gunakan fungsi normalisasi kanonis backend yang identik agar semua varian
    // format Student ID yang dipetakan ke siswa sama (mis. "BFA-016", "016", "16", "0016", "BFA 16", "BFA_16")
    // selalu membentuk identityKey SHA-256 yang sama persis.
    const normStudentId = normalizeStudentIdInput(typeof params.studentId === 'string' ? params.studentId : '');

    // Never store raw WhatsApp numbers, raw actor IDs, or raw Student IDs; always derive fixed-length SHA-256 keys.
    const principalPart = phoneHash
      ? `phone:${phoneHash}`
      : actorHash
        ? `actor:${actorHash}`
        : 'nophone';
    const identityKey = hashRateLimitKey(`id:${principalPart}:${normStudentId || 'noid'}`);
    const groupKey = phoneHash
      ? hashRateLimitKey(`phone:${phoneHash}`)
      : actorHash
        ? hashRateLimitKey(`actor_group:${actorHash}`)
        : '';
    const groupLimitMultiplier = phoneHash ? 2 : 3;
    return { ipKey, phoneHash, actorHash, normStudentId, identityKey, groupKey, groupLimitMultiplier };
  }

  private pruneExpiredLocks(now: number): void {
    for (const [k, untilTs] of this.lockedIdentityUntil.entries()) {
      if (untilTs <= now) {
        this.lockedIdentityUntil.delete(k);
        this.tentativeLockAttemptId.delete(k);
      }
    }
    for (const [k, untilTs] of this.lockedGroupUntil.entries()) {
      if (untilTs <= now) {
        this.lockedGroupUntil.delete(k);
      }
    }
    // Clean only orphaned tentative entries whose corresponding lock already expired or was cleared
    for (const k of this.tentativeLockAttemptId.keys()) {
      const lockedUntil = this.lockedIdentityUntil.get(k);
      if (!lockedUntil || lockedUntil <= now) {
        this.tentativeLockAttemptId.delete(k);
      }
    }
  }

  private pruneMapExpiredEntries(map: Map<string, number[]>, now: number): void {
    const cutoff = now - this.config.windowMs;
    for (const [k, list] of map.entries()) {
      const active = list.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        map.delete(k);
      } else if (active.length !== list.length) {
        map.set(k, active);
      }
    }
  }

  private maybePeriodicSweep(now: number): void {
    if (this.lastSweepAt > 0 && now - this.lastSweepAt < this.config.sweepIntervalMs) {
      return;
    }
    this.lastSweepAt = now;
    this.pruneMapExpiredEntries(this.identityBuckets, now);
    this.pruneMapExpiredEntries(this.groupBuckets, now);
    this.pruneMapExpiredEntries(this.ipBuckets, now);
    this.pruneExpiredLocks(now);
  }

  private pruneBucket(map: Map<string, number[]>, key: string, now: number): number[] {
    const cutoff = now - this.config.windowMs;
    const existing = map.get(key) || [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      map.delete(key);
    } else {
      map.set(key, active);
    }
    return active;
  }

  private isIdentityKeyProtected(key: string, list: number[], now: number): boolean {
    const lockedUntil = this.lockedIdentityUntil.get(key);
    return (
      (lockedUntil !== undefined && lockedUntil > now) ||
      this.tentativeLockAttemptId.has(key) ||
      list.length >= this.config.maxIdentityAttempts
    );
  }

  private isGroupKeyProtected(key: string, now: number): boolean {
    const lockedUntil = this.lockedGroupUntil.get(key);
    return lockedUntil !== undefined && lockedUntil > now;
  }

  private isIpKeyProtected(list: number[]): boolean {
    return list.length >= this.config.maxIpAttempts;
  }

  /**
   * VERIFY-B-L-01: Non-destructive capacity enforcement for sliding-window bucket maps.
   * - If `key` already exists or map has free space, succeeds immediately.
   * - Prunes expired entries first.
   * - Evicts ONLY non-protected (non-locked, non-in-flight) entries, preferring single-hit exploratory buckets.
   * - NEVER evicts an active lockout or in-flight tentative bucket; returns `false` (fail-closed) if full.
   */
  private ensureBucketCapacity(
    map: Map<string, number[]>,
    key: string,
    maxKeys: number,
    now: number,
    isProtected: (k: string, list: number[]) => boolean
  ): boolean {
    if (map.has(key) || map.size < maxKeys) {
      return true;
    }
    this.pruneExpiredLocks(now);
    this.pruneMapExpiredEntries(map, now);
    if (map.size < maxKeys) {
      return true;
    }

    // Pass 1: Evict least-active (single-hit exploratory) non-protected bucket
    for (const [k, list] of map.entries()) {
      if (list.length <= 1 && !isProtected(k, list)) {
        map.delete(k);
        return true;
      }
    }
    // Pass 2: Evict oldest non-protected bucket
    for (const [k, list] of map.entries()) {
      if (!isProtected(k, list)) {
        map.delete(k);
        return true;
      }
    }

    // Fail-closed: all entries are actively locked or in-flight; refuse to evict active lockouts
    return false;
  }

  /**
   * VERIFY-B-L-01: Hard bound check for lockout timestamp maps (`lockedIdentityUntil`, `lockedGroupUntil`).
   * Cleans expired locks first; NEVER evicts an active lockout (fail-closed when full).
   */
  private ensureLockMapCapacity(
    lockMap: Map<string, number>,
    key: string,
    maxKeys: number,
    now: number
  ): boolean {
    if (lockMap.has(key) || lockMap.size < maxKeys) {
      return true;
    }
    this.pruneExpiredLocks(now);
    return lockMap.size < maxKeys;
  }

  /**
   * VERIFY-B-L-01: Hard bound check for `tentativeLockAttemptId`.
   * Cleans expired/orphaned entries first; NEVER evicts an active in-flight tentative lock (fail-closed when full).
   */
  private ensureTentativeCapacity(key: string, now: number): boolean {
    if (this.tentativeLockAttemptId.has(key) || this.tentativeLockAttemptId.size < this.config.maxTentativeKeys) {
      return true;
    }
    this.pruneExpiredLocks(now);
    return this.tentativeLockAttemptId.size < this.config.maxTentativeKeys;
  }

  private buildCapacityBlockedResult(): RateLimitCheckResult {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.min(60, Math.ceil(this.config.windowMs / 1000))),
      reason: 'CAPACITY_LIMIT',
    };
  }

  /**
   * Read-only inspection helper to verify whether a specific hashed identity is currently locked.
   */
  isIdentityLocked(params: {
    phone?: string;
    actorId?: string;
    studentId?: string;
    now?: number;
  }): { locked: boolean; retryAfterSeconds: number } {
    const now = params.now ?? Date.now();
    const { identityKey } = this.resolveKeys(params);
    const lockedUntil = this.lockedIdentityUntil.get(identityKey);
    if (lockedUntil && lockedUntil > now) {
      return {
        locked: true,
        retryAfterSeconds: Math.ceil(Math.max(1000, lockedUntil - now) / 1000),
      };
    }
    return { locked: false, retryAfterSeconds: 0 };
  }

  /**
   * VERIFY-B-L-03: Pre-authentication IP-only rate limit evaluation and consumption.
   * Runs BEFORE token verification so forged Bearer token floods are blocked by trusted IP
   * without ever touching `identityBuckets`, `groupBuckets`, or invoking `verifyIdToken`.
   */
  checkAndConsumeIpOnly(params: { sourceIp: string; now?: number }): RateLimitCheckResult {
    const now = params.now ?? Date.now();
    this.maybePeriodicSweep(now);

    const ipKey = this.resolveIpKey(params.sourceIp);
    const ipHits = this.pruneBucket(this.ipBuckets, ipKey, now);
    if (ipHits.length >= this.config.maxIpAttempts) {
      const retryMs = Math.max(1000, getOldestTimestamp(ipHits) + this.config.windowMs - now);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryMs / 1000),
        reason: 'IP_LIMIT',
      };
    }

    const hasIpSlot = this.ensureBucketCapacity(
      this.ipBuckets,
      ipKey,
      this.config.maxTrackedKeys,
      now,
      (_k, list) => this.isIpKeyProtected(list)
    );
    if (!hasIpSlot) {
      return this.buildCapacityBlockedResult();
    }

    ipHits.push(now);
    this.ipBuckets.set(ipKey, ipHits);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Read-only rate limit evaluation without mutating hit counts.
   */
  checkOnly(params: RateLimitSubjectParams): RateLimitCheckResult {
    const now = params.now ?? Date.now();
    this.maybePeriodicSweep(now);

    const { ipKey, identityKey, groupKey, groupLimitMultiplier } = this.resolveKeys(params);

    const lockedUntil = this.lockedIdentityUntil.get(identityKey);
    if (lockedUntil && lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(Math.max(1000, lockedUntil - now) / 1000),
        reason: 'IDENTITY_LIMIT',
      };
    } else if (lockedUntil) {
      this.lockedIdentityUntil.delete(identityKey);
      this.tentativeLockAttemptId.delete(identityKey);
    }

    const idHits = this.pruneBucket(this.identityBuckets, identityKey, now);
    if (idHits.length >= this.config.maxIdentityAttempts) {
      const until = getOldestTimestamp(idHits) + this.config.windowMs;
      if (this.ensureLockMapCapacity(this.lockedIdentityUntil, identityKey, this.config.maxLockedKeys, now)) {
        this.lockedIdentityUntil.set(identityKey, until);
      }
      this.tentativeLockAttemptId.delete(identityKey);
      const retryMs = Math.max(1000, until - now);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryMs / 1000),
        reason: 'IDENTITY_LIMIT',
      };
    }

    if (groupKey) {
      const groupLockedUntil = this.lockedGroupUntil.get(groupKey);
      if (groupLockedUntil && groupLockedUntil > now) {
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(Math.max(1000, groupLockedUntil - now) / 1000),
          reason: 'IDENTITY_LIMIT',
        };
      } else if (groupLockedUntil) {
        this.lockedGroupUntil.delete(groupKey);
      }

      const groupHits = this.pruneBucket(this.groupBuckets, groupKey, now);
      const groupLimit = this.config.maxIdentityAttempts * groupLimitMultiplier;
      if (groupHits.length >= groupLimit) {
        const until = getOldestTimestamp(groupHits) + this.config.windowMs;
        if (this.ensureLockMapCapacity(this.lockedGroupUntil, groupKey, this.config.maxLockedKeys, now)) {
          this.lockedGroupUntil.set(groupKey, until);
        }
        const retryMs = Math.max(1000, until - now);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(retryMs / 1000),
          reason: 'IDENTITY_LIMIT',
        };
      }
    }

    if (!params.skipIpCheck) {
      const ipHits = this.pruneBucket(this.ipBuckets, ipKey, now);
      if (ipHits.length >= this.config.maxIpAttempts) {
        const retryMs = Math.max(1000, getOldestTimestamp(ipHits) + this.config.windowMs - now);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(retryMs / 1000),
          reason: 'IP_LIMIT',
        };
      }
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Evaluates rate limit and records an attempt atomically (synchronous in Node event loop) when allowed.
   * Returns a monotonic `attemptId`, or fail-closed `CAPACITY_LIMIT` if any bounded map is full of active lockouts.
   * - If the attempt subsequently FAILS auth/execution, call `confirmFailure({ ..., attemptId })`.
   * - If the attempt subsequently SUCCEEDS auth (for login), call `recordSuccess({ ..., attemptId })`.
   */
  checkAndConsume(params: RateLimitSubjectParams): RateLimitCheckResult {
    const now = params.now ?? Date.now();
    this.maybePeriodicSweep(now);

    const check = this.checkOnly({ ...params, now });
    if (!check.allowed) {
      return check;
    }

    const { ipKey, identityKey, groupKey, groupLimitMultiplier } = this.resolveKeys(params);
    const idHits = this.pruneBucket(this.identityBuckets, identityKey, now);
    const groupHits = groupKey ? this.pruneBucket(this.groupBuckets, groupKey, now) : [];
    const ipHits = params.skipIpCheck ? [] : this.pruneBucket(this.ipBuckets, ipKey, now);

    const groupLimit = this.config.maxIdentityAttempts * groupLimitMultiplier;
    const willLockIdentity = idHits.length + 1 >= this.config.maxIdentityAttempts;
    const willLockGroup = Boolean(groupKey) && groupHits.length + 1 >= groupLimit;

    // Pre-check lock & tentative map capacities first (these never evict active entries)
    if (willLockIdentity) {
      if (
        !this.ensureLockMapCapacity(this.lockedIdentityUntil, identityKey, this.config.maxLockedKeys, now) ||
        !this.ensureTentativeCapacity(identityKey, now)
      ) {
        return this.buildCapacityBlockedResult();
      }
    }
    if (willLockGroup && groupKey) {
      if (!this.ensureLockMapCapacity(this.lockedGroupUntil, groupKey, this.config.maxLockedKeys, now)) {
        return this.buildCapacityBlockedResult();
      }
    }

    // Pre-check bucket capacities (never evicts active lockouts or in-flight tentative keys)
    if (
      !this.ensureBucketCapacity(
        this.identityBuckets,
        identityKey,
        this.config.maxTrackedKeys,
        now,
        (k, list) => this.isIdentityKeyProtected(k, list, now)
      )
    ) {
      return this.buildCapacityBlockedResult();
    }
    if (
      groupKey &&
      !this.ensureBucketCapacity(
        this.groupBuckets,
        groupKey,
        this.config.maxGroupKeys,
        now,
        (k) => this.isGroupKeyProtected(k, now)
      )
    ) {
      return this.buildCapacityBlockedResult();
    }
    if (
      !params.skipIpCheck &&
      !this.ensureBucketCapacity(
        this.ipBuckets,
        ipKey,
        this.config.maxTrackedKeys,
        now,
        (_k, list) => this.isIpKeyProtected(list)
      )
    ) {
      return this.buildCapacityBlockedResult();
    }

    // All bounded capacity checks succeeded -> commit atomically
    const attemptId = ++this.attemptSeq;

    idHits.push(now);
    this.identityBuckets.set(identityKey, idHits);
    if (willLockIdentity) {
      // Lock immediately so concurrent (N+1)-th requests are blocked with 429 while N-th attempt runs async scrypt.
      this.lockedIdentityUntil.set(identityKey, getOldestTimestamp(idHits) + this.config.windowMs);
      this.tentativeLockAttemptId.set(identityKey, attemptId);
    }

    if (groupKey) {
      groupHits.push(now);
      this.groupBuckets.set(groupKey, groupHits);
      if (willLockGroup) {
        this.lockedGroupUntil.set(groupKey, getOldestTimestamp(groupHits) + this.config.windowMs);
      }
    }

    if (!params.skipIpCheck) {
      ipHits.push(now);
      this.ipBuckets.set(ipKey, ipHits);
    }

    return { allowed: true, retryAfterSeconds: 0, attemptId };
  }

  /**
   * AUDIT-3B69-M-01 & VERIFY-B-L-02: Confirms that a previously consumed attempt failed,
   * permanently cementing its tentative lock until `lockedIdentityUntil` expires.
   * Requires an exact matching numeric `attemptId` so another request's in-flight attempt
   * can NEVER be mistakenly confirmed.
   */
  confirmFailure(params: {
    phone?: string;
    actorId?: string;
    studentId?: string;
    attemptId?: number;
  }): boolean {
    if (typeof params.attemptId !== 'number') {
      return false;
    }
    const { identityKey } = this.resolveKeys(params);
    const tentativeId = this.tentativeLockAttemptId.get(identityKey);
    if (tentativeId !== undefined && params.attemptId === tentativeId) {
      this.tentativeLockAttemptId.delete(identityKey);
      return true;
    }
    return false;
  }

  /**
   * Explicitly records a failed authentication attempt and immediately cements its own tentative lock (if any).
   */
  recordFailure(params: RateLimitSubjectParams): RateLimitCheckResult {
    const res = this.checkAndConsume(params);
    if (res.allowed && typeof res.attemptId === 'number') {
      this.confirmFailure({
        phone: params.phone,
        actorId: params.actorId,
        studentId: params.studentId,
        attemptId: res.attemptId,
      });
    }
    return res;
  }

  /**
   * AUDIT-3B69-M-01 & NEW-ADV-L-01: Called ONLY when Parent authentication succeeds.
   * - Checks `lockedIdentityUntil` against actual `now` BEFORE clearing anything.
   * - If an active lockout exists (`lockedUntil > now`), REFUSES to clear (`returns false`) UNLESS
   *   `params.attemptId` matches the exact unconfirmed `tentativeLockAttemptId` of the N-th attempt
   *   that was allowed by `checkAndConsume()` and just succeeded authentication.
   * - NEVER unlocks an account that was already locked out or whose N-th attempt was confirmed failed.
   * - NEVER clears another identity/sibling's lockout or `ipBuckets`.
   * - Refunds only the single hit from `groupKey` consumed by this successful attempt.
   */
  recordSuccess(params: {
    sourceIp?: string;
    phone?: string;
    actorId?: string;
    studentId?: string;
    attemptId?: number;
    now?: number;
  }): boolean {
    const now = params.now ?? Date.now();
    const { identityKey, groupKey, groupLimitMultiplier } = this.resolveKeys(params);

    const lockedUntil = this.lockedIdentityUntil.get(identityKey);
    let clearedOwnTentativeLock = false;
    if (lockedUntil && lockedUntil > now) {
      const tentativeId = this.tentativeLockAttemptId.get(identityKey);
      const isOwnUnconfirmedTentativeLock =
        typeof params.attemptId === 'number' &&
        tentativeId !== undefined &&
        params.attemptId === tentativeId;

      if (!isOwnUnconfirmedTentativeLock) {
        // Active lockout cannot be cleared by recordSuccess()
        return false;
      }
      clearedOwnTentativeLock = true;
    } else if (lockedUntil) {
      // Lockout already expired naturally
      this.lockedIdentityUntil.delete(identityKey);
      this.tentativeLockAttemptId.delete(identityKey);
    }

    // Clear ONLY this specific identity's failure accumulator (never ipBuckets or sibling/other identities)
    this.identityBuckets.delete(identityKey);
    this.lockedIdentityUntil.delete(identityKey);
    this.tentativeLockAttemptId.delete(identityKey);

    // Refund only the single hit from groupKey that was consumed by this successful login attempt
    if (groupKey) {
      const groupHits = this.pruneBucket(this.groupBuckets, groupKey, now);
      const groupLimit = this.config.maxIdentityAttempts * groupLimitMultiplier;
      if (groupHits.length > 0 && (groupHits.length < groupLimit || clearedOwnTentativeLock)) {
        groupHits.pop();
        if (groupHits.length === 0) {
          this.groupBuckets.delete(groupKey);
        } else {
          this.groupBuckets.set(groupKey, groupHits);
        }
        if (clearedOwnTentativeLock && groupHits.length < groupLimit) {
          this.lockedGroupUntil.delete(groupKey);
        }
      }
    }

    return true;
  }

  /** Total tracked identity + group buckets (preserves backward compatibility with existing callers/tests) */
  getIdentityBucketSize(): number {
    return this.identityBuckets.size + this.groupBuckets.size;
  }

  getOnlyIdentityBucketSize(): number {
    return this.identityBuckets.size;
  }

  getGroupBucketSize(): number {
    return this.groupBuckets.size;
  }

  getIpBucketSize(): number {
    return this.ipBuckets.size;
  }

  getLockedIdentitySize(): number {
    return this.lockedIdentityUntil.size;
  }

  getLockedGroupSize(): number {
    return this.lockedGroupUntil.size;
  }

  getTentativeLockSize(): number {
    return this.tentativeLockAttemptId.size;
  }

  reset(): void {
    this.identityBuckets.clear();
    this.groupBuckets.clear();
    this.ipBuckets.clear();
    this.lockedIdentityUntil.clear();
    this.lockedGroupUntil.clear();
    this.tentativeLockAttemptId.clear();
    this.attemptSeq = 0;
    this.lastSweepAt = 0;
  }
}



