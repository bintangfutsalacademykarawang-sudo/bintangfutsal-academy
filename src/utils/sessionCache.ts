import { AuthUser } from '../types';

/**
 * BFA HUB — Role & Identity Scoped Client Cache & Fail-Closed Session Cleanup (Phase 3B.6.2 H-03 & H-04)
 *
 * Security invariants:
 * - Domain caches are NEVER stored under shared unscoped keys (bfa_students, bfa_invoices, etc.)
 * - Every domain cache key is strictly scoped to role + verified user identity
 * - Coach role NEVER caches invoices, cash mutations, or student PII
 * - Parent role NEVER caches cash mutations or unrelated student records
 * - Logout and Firebase Auth null transitions ALWAYS purge all legacy unscoped and scoped caches
 * - localStorage is NEVER trusted to establish an authenticated session without Firebase Auth
 */

export type CacheDomain =
  | 'students'
  | 'invoices'
  | 'cash_mutations'
  | 'attendances'
  | 'student_reports'
  | 'training_schedules'
  | 'route';

export const SCOPED_CACHE_PREFIX = 'bfa_cache_v2:';

export const LEGACY_UNSCOPED_CACHE_KEYS = [
  'bfa_students',
  'bfa_students_cached_at',
  'bfa_students_cloud_synced',
  'bfa_invoices',
  'bfa_cash_mutations',
  'bfa_attendances',
  'bfa_student_reports',
  'bfa_training_schedules',
  'bfa_auth_user',
  'bfa_parent_session',
  'bfa_active_role',
  'bfa_current_route',
] as const;

const ROLE_ALLOWED_DOMAINS: Record<AuthUser['role'], Set<CacheDomain>> = {
  admin: new Set<CacheDomain>([
    'students',
    'invoices',
    'cash_mutations',
    'attendances',
    'student_reports',
    'training_schedules',
    'route',
  ]),
  coach: new Set<CacheDomain>([
    'students',
    'attendances',
    'student_reports',
    'training_schedules',
    'route',
  ]),
  parent: new Set<CacheDomain>([
    'students',
    'invoices',
    'attendances',
    'student_reports',
    'training_schedules',
    'route',
  ]),
};

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key?: (index: number) => string | null;
  length?: number;
  clear?: () => void;
}

export function deriveUserCacheScopeId(user: AuthUser | null | undefined): string | null {
  if (!user || !user.role) return null;
  const rawIdentity =
    user.role === 'parent'
      ? (user.studentId || user.emailOrPhone || '').trim()
      : (user.emailOrPhone || user.name || '').trim();
  if (!rawIdentity) return null;
  // Deterministic safe key segment without raw punctuation
  const safe = rawIdentity.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  return `${user.role}:${safe}`;
}

export function getScopedCacheKey(user: AuthUser | null | undefined, domain: CacheDomain): string | null {
  if (!user || !user.role) return null;
  const allowed = ROLE_ALLOWED_DOMAINS[user.role];
  if (!allowed || !allowed.has(domain)) {
    return null;
  }
  const scopeId = deriveUserCacheScopeId(user);
  if (!scopeId) return null;
  return `${SCOPED_CACHE_PREFIX}${scopeId}:${domain}`;
}

export function writeScopedCache<T>(
  user: AuthUser | null | undefined,
  domain: CacheDomain,
  value: T,
  storage?: StorageLike | null
): boolean {
  const targetStorage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!targetStorage) return false;
  const key = getScopedCacheKey(user, domain);
  if (!key) return false;
  try {
    targetStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function readScopedCache<T>(
  user: AuthUser | null | undefined,
  domain: CacheDomain,
  storage?: StorageLike | null
): T | null {
  const targetStorage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!targetStorage) return null;
  const key = getScopedCacheKey(user, domain);
  if (!key) return null;
  try {
    const raw = targetStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Purges ALL legacy unscoped keys and ALL role-scoped domain caches from localStorage
 * and sessionStorage. Must be invoked on logout, account switch, and unauthenticated state.
 */
export function clearAllBfaClientCaches(
  localStore?: StorageLike | null,
  sessionStore?: StorageLike | null
): void {
  const ls = localStore ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  const ss = sessionStore ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null);

  if (ls) {
    try {
      for (const legacyKey of LEGACY_UNSCOPED_CACHE_KEYS) {
        ls.removeItem(legacyKey);
      }
      if (typeof ls.length === 'number' && typeof ls.key === 'function') {
        const keysToRemove: string[] = [];
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k && (k.startsWith(SCOPED_CACHE_PREFIX) || k.startsWith('bfa_'))) {
            keysToRemove.push(k);
          }
        }
        for (const k of keysToRemove) {
          ls.removeItem(k);
        }
      }
    } catch {
      // Ignore storage errors in restricted browser contexts
    }
  }

  if (ss) {
    try {
      if (typeof ss.clear === 'function') {
        ss.clear();
      } else {
        for (const legacyKey of LEGACY_UNSCOPED_CACHE_KEYS) {
          ss.removeItem(legacyKey);
        }
      }
    } catch {
      // Ignore sessionStorage errors
    }
  }
}
