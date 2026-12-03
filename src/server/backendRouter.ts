/**
 * BFA HUB — BACKEND API ROUTER (STAGING / EXPRESS)
 * Mode: STAGING-FIRST · STRICT RBAC · STRUCTURED AUDIT LOGGING
 *
 * Router ini menyediakan titik masuk REST API terstandarisasi untuk operasi sensitif
 * yang sebelumnya dilakukan langsung dari browser client.
 */

import { Router, Request, Response } from 'express';
import { getAuth } from 'firebase-admin/auth';
import admin from 'firebase-admin';
import { getApp } from 'firebase-admin/app';
import { 
  TrustedBackendService, 
  InMemoryBackendStore, 
  BackendDataStore,
  assertStagingBackendIsolation,
  normalizeStudentIdInput,
  REGISTRATION_DISABLED_CODE,
  REGISTRATION_DISABLED_MESSAGE,
  UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
} from './trustedBackendService.js';
import {
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DATABASE_ID,
  isVerifiedFirestoreBackendStore,
} from './firestoreBackendStore.js';
import { hasVerifiedProductionWifAdminApp } from './firebaseAdminInit.js';
import crypto from 'node:crypto';
import { runWithOidcRequestHeaders, PRODUCTION_WIF_CONSTANTS, getRuntimeVercelOidcToken, validateVercelOidcToken, exchangeOidcForGoogleStsTokenDetailed, impersonateServiceAccountDetailed, signCustomTokenWithIam, redactWifSecrets } from './keylessWifSigner.js';
import { initFirebaseAdmin } from './firebaseAdminInit.js';
import {
  SlidingWindowLoginRateLimiter,
  RateLimitCheckResult,
} from './loginRateLimiter.js';
import {
  createRateLimiterForRuntime,
  validateHmacSecret,
  type AsyncLoginRateLimiter,
  type AsyncRateLimitCheckResult,
} from './rateLimitStore.js';

export type RateLimitAttemptId = string | number;
export type RouterRateLimiter = AsyncLoginRateLimiter | SlidingWindowLoginRateLimiter;
type UnifiedRateLimitCheckResult = RateLimitCheckResult | AsyncRateLimitCheckResult;

export interface RouterOptions {
  service?: TrustedBackendService;
  store?: BackendDataStore;
  env?: string;
  allowProductionTarget?: boolean;
  allowRegistrationForTest?: boolean;
  tokenVerifier?: (token: string) => Promise<{ uid: string; claims: Record<string, any>; email?: string }>;
  loginRateLimiter?: RouterRateLimiter;
  parentPasswordRateLimiter?: RouterRateLimiter;
  parentSwitchRateLimiter?: RouterRateLimiter;
  rateLimitEnv?: Record<string, string | undefined>;
}

export function createBackendRouter(options: RouterOptions = {}): Router {
  const env = options.env || 'legacy';
  assertStagingBackendIsolation(env, { allowProductionTarget: options.allowProductionTarget });

  const store = options.store || new InMemoryBackendStore();
  const service =
    options.service ||
    new TrustedBackendService(store, env, {
      allowRegistrationForTest: options.allowRegistrationForTest,
      allowProductionTarget: options.allowProductionTarget,
    });
  const loginRateLimiter: RouterRateLimiter =
    options.loginRateLimiter ||
    createRateLimiterForRuntime({ scope: 'parent_login', env: options.rateLimitEnv });
  const parentPasswordRateLimiter: RouterRateLimiter =
    options.parentPasswordRateLimiter ||
    createRateLimiterForRuntime({ scope: 'parent_password', env: options.rateLimitEnv });
  const parentSwitchRateLimiter: RouterRateLimiter =
    options.parentSwitchRateLimiter ||
    createRateLimiterForRuntime({ scope: 'parent_switch', env: options.rateLimitEnv });

  const router = Router();

  // Isolasi request-scoped OIDC headers untuk seluruh route backend
  router.use((req: Request, _res: Response, next) => {
    runWithOidcRequestHeaders(req.headers, () => next());
  });

  // Firebase Admin SDK Token Verification Helpers (Strict verifyIdToken)
  const extractBearerToken = (req: Request): string | null => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.substring(7).trim();
    }
    return null;
  };

  const verifyTokenAndGetClaims = async (req: Request): Promise<{ uid: string; claims: Record<string, any>; email?: string }> => {
    const token = extractBearerToken(req);
    if (!token) {
      const err: any = new Error('Token otentikasi wajib disertakan (Bearer token)');
      err.statusCode = 401;
      err.code = 'UNAUTHENTICATED';
      throw err;
    }

    // Fallback synthetic token Parent HANYA untuk unit test lokal atau emulator lokal eksplisit.
    // Ditolak MUTLAK bila VERCEL=1, VERCEL_ENV=production, NODE_ENV=production, atau env target Production.
    const isProductionOrVercelRuntime =
      process.env.VERCEL === '1' ||
      process.env.VERCEL_ENV === 'production' ||
      process.env.NODE_ENV === 'production' ||
      env === 'production' ||
      env === 'bfa-hub-production-2026';
    const isExplicitLocalEmulator =
      !isProductionOrVercelRuntime &&
      (process.env.VITE_USE_EMULATOR === 'true' || Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST));
    const isLocalUnitTest = !isProductionOrVercelRuntime && process.env.NODE_ENV === 'test';
    if (token.startsWith('bfa_parent_token_')) {
      if (isLocalUnitTest || isExplicitLocalEmulator) {
        return {
          uid: 'test-parent-uid',
          claims: { role: 'parent' },
          email: 'parent@bfahub.internal',
        };
      }
      const err: any = new Error('Token sintetis ditolak pada runtime ini.');
      err.statusCode = 401;
      err.code = 'INVALID_TOKEN';
      throw err;
    }

    if (options.tokenVerifier) {
      return await options.tokenVerifier(token);
    }

    try {
      const appInstance = getApp();
      const authAdmin = getAuth(appInstance);
      const decoded = await authAdmin.verifyIdToken(token, true); // checkRevoked = true

      try {
        const userRecord = await authAdmin.getUser(decoded.uid);
        if (userRecord.disabled) {
          const err: any = new Error('Akun telah dinonaktifkan atau dicabut aksesnya.');
          err.statusCode = 403;
          err.code = 'ACCOUNT_DISABLED';
          throw err;
        }
      } catch (userErr: any) {
        if (userErr.statusCode === 403) throw userErr;
      }

      return {
        uid: decoded.uid,
        claims: decoded,
        email: decoded.email,
      };
    } catch (err: any) {
      const statusCode = err.statusCode || 401;
      const error: any = new Error(`Token otentikasi tidak valid atau kedaluwarsa: ${err.message}`);
      error.statusCode = statusCode;
      error.code = err.code || 'INVALID_TOKEN';
      throw error;
    }
  };

  const verifyAdminAuth = async (req: Request): Promise<{ uid: string; claims: Record<string, any>; email?: string }> => {
    const authInfo = await verifyTokenAndGetClaims(req);
    const isAdmin = authInfo.claims.admin === true || authInfo.claims.role === 'admin';
    if (!isAdmin) {
      const err: any = new Error('Akses ditolak: Hanya peran Admin yang berhak melakukan operasi ini (403)');
      err.statusCode = 403;
      err.code = 'PERMISSION_DENIED';
      throw err;
    }
    return authInfo;
  };

  /**
   * ADV-M-03: Identitas staf/admin pada audit trail keuangan & keamanan WAJIB berasal
   * dari klaim Firebase ID Token yang telah diverifikasi server, bukan dari req.body.
   */
  const resolveVerifiedAdminLabel = (authInfo: { uid: string; email?: string; claims?: Record<string, any> }): string => {
    const emailClaim =
      (typeof authInfo.email === 'string' && authInfo.email.trim()) ||
      (typeof authInfo.claims?.email === 'string' && authInfo.claims.email.trim());
    return emailClaim || authInfo.uid || 'Admin BFA';
  };

  const verifyStaffAuth = async (req: Request): Promise<{ uid: string; claims: Record<string, any>; email?: string; role: 'admin' | 'coach' }> => {
    const authInfo = await verifyTokenAndGetClaims(req);
    const isAdmin = authInfo.claims.admin === true || authInfo.claims.role === 'admin';
    const isCoach = authInfo.claims.coach === true || authInfo.claims.role === 'coach';
    if (!isAdmin && !isCoach) {
      const err: any = new Error('Akses ditolak: Hanya peran Admin atau Pelatih yang berhak mengakses endpoint staf (403)');
      err.statusCode = 403;
      err.code = 'PERMISSION_DENIED';
      throw err;
    }
    return {
      ...authInfo,
      role: isAdmin ? 'admin' : 'coach',
    };
  };

  const activeProjectId = (store as any)?.projectId || LEGACY_PROJECT_ID;

  const formatBackendError = (err: any, fallbackStatusCode = 500): { statusCode: number; code: string; message: string } => {
    const rawMsg = String(err?.message || err || '');
    if (err?.code === REGISTRATION_DISABLED_CODE || err?.code === 'COUNTER_UNVERIFIED') {
      return {
        statusCode: 503,
        code: err.code,
        message: rawMsg || REGISTRATION_DISABLED_MESSAGE,
      };
    }

    if (err?.statusCode === 401 || err?.statusCode === 403) {
      return {
        statusCode: err.statusCode,
        code: err?.code || (err.statusCode === 401 ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED'),
        message: rawMsg || 'Akses ditolak.',
      };
    }

    const isPermissionDenied =
      err?.code === 7 ||
      (err?.code === 'PERMISSION_DENIED' && !err?.statusCode) ||
      rawMsg.includes('7 PERMISSION_DENIED') ||
      rawMsg.includes('Missing or insufficient permissions');
    const isCredentialUnavailable =
      rawMsg.includes('Could not load the default credentials') ||
      rawMsg.includes('Could not refresh access token');

    if (isPermissionDenied || isCredentialUnavailable) {
      return {
        statusCode: 500,
        code: 'FIRESTORE_PERMISSION_DENIED',
        message:
          `Backend Firestore (${activeProjectId}) ditolak di runtime saat ini karena belum ada kredensial WIF/OIDC atau izin IAM pada service account runtime.`,
      };
    }

    if (err?.message && err.message.startsWith('VALIDATION_ERROR')) {
      return {
        statusCode: 400,
        code: 'VALIDATION_FAILED',
        message: err.message,
      };
    }

    if (err?.message && err.message.startsWith('OVERPAYMENT_NOT_ALLOWED')) {
      return {
        statusCode: 409,
        code: 'OVERPAYMENT_NOT_ALLOWED',
        message: err.message,
      };
    }

    if (err?.message && err.message.startsWith('INVALID_STATE')) {
      return {
        statusCode: 409,
        code: err?.code || 'INVALID_STATE',
        message: err.message,
      };
    }

    if (err?.message && err.message.startsWith('NOT_FOUND')) {
      return {
        statusCode: 404,
        code: err?.code || 'NOT_FOUND',
        message: err.message,
      };
    }

    return {
      statusCode: err?.statusCode || fallbackStatusCode,
      code: err?.code || 'INTERNAL_ERROR',
      message: rawMsg || 'Terjadi kesalahan internal pada server.',
    };
  };

  /**
   * Health Check (Truthful Readiness — Remediasi F-04)
   * Read-only: tidak pernah menulis dokumen atau membocorkan secret/URL/token.
   */
  router.get('/health', async (_req: Request, res: Response) => {
    const isProductionMode =
      env === 'production' ||
      env === PRODUCTION_PROJECT_ID ||
      Boolean(options.allowProductionTarget);
    const isVercelDeployment =
      process.env.VERCEL === '1' ||
      (process.env.VERCEL_ENV || '').trim().toLowerCase() === 'production' ||
      (process.env.VERCEL_ENV || '').trim().toLowerCase() === 'preview';

    const hasStore = Boolean(store);
    const isAuthenticFirestoreStore = isVerifiedFirestoreBackendStore(store);
    const storeProjectId = (store as any)?.projectId;
    const storeDatabaseId = (store as any)?.databaseId;

    const reportedProjectId =
      isProductionMode && !isAuthenticFirestoreStore
        ? 'UNVERIFIED'
        : storeProjectId || (isProductionMode ? 'UNVERIFIED' : LEGACY_PROJECT_ID);
    const reportedDatabaseId =
      isProductionMode && !isAuthenticFirestoreStore
        ? 'UNVERIFIED'
        : storeDatabaseId ||
          (isProductionMode
            ? 'UNVERIFIED'
            : reportedProjectId === LEGACY_PROJECT_ID
              ? LEGACY_DATABASE_ID
              : '(default)');

    const storeMatchesProd =
      hasStore &&
      isAuthenticFirestoreStore &&
      storeProjectId === PRODUCTION_PROJECT_ID &&
      storeDatabaseId === PRODUCTION_DATABASE_ID;
    const storeStatus: 'READY' | 'DEGRADED' | 'UNAVAILABLE' = !hasStore
      ? 'UNAVAILABLE'
      : isProductionMode && !storeMatchesProd
        ? 'DEGRADED'
        : 'READY';

    const activeAdminApp = admin.apps.length > 0 ? admin.apps[0] : null;
    const firebaseAdminInitialized = Boolean(
      activeAdminApp &&
      (!isProductionMode || hasVerifiedProductionWifAdminApp(activeAdminApp))
    );
    const firebaseAdminStatus: 'READY' | 'UNAVAILABLE' = firebaseAdminInitialized
      ? 'READY'
      : 'UNAVAILABLE';

    let firestoreAccessible = false;
    try {
      if (hasStore && typeof store.getStudentCounter === 'function' && (!isProductionMode || storeMatchesProd)) {
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 3000));
        await Promise.race([store.getStudentCounter(), timeoutPromise]);
        firestoreAccessible = true;
      }
    } catch (_err) {
      firestoreAccessible = false;
    }
    const firestoreStatus: 'READY' | 'DEGRADED' | 'UNAVAILABLE' = !hasStore
      ? 'UNAVAILABLE'
      : firestoreAccessible
        ? 'READY'
        : 'DEGRADED';

    // Evaluasi kesiapan seluruh rate limiter secara read-only tanpa membocorkan credential/URL/secret
    const rateLimiterDiagnosticCodes: string[] = [];
    const evaluateSingleLimiter = async (
      limiter: RouterRateLimiter | undefined
    ): Promise<'READY' | 'DEGRADED' | 'UNAVAILABLE'> => {
      if (!limiter) {
        rateLimiterDiagnosticCodes.push('RATE_LIMITER_MISSING');
        return 'UNAVAILABLE';
      }
      const backendName = (limiter as any).backendName;
      if (backendName === 'fail-closed-unconfigured') {
        const safeCode =
          typeof (limiter as any).diagnosticCode === 'string' && (limiter as any).diagnosticCode.trim()
            ? (limiter as any).diagnosticCode.trim()
            : 'DISTRIBUTED_RATE_LIMITER_UNCONFIGURED';
        rateLimiterDiagnosticCodes.push(safeCode);
        return 'UNAVAILABLE';
      }
      if (isProductionMode && backendName !== 'upstash-redis') {
        rateLimiterDiagnosticCodes.push('PRODUCTION_REDIS_BACKEND_REQUIRED');
        return 'UNAVAILABLE';
      }
      if (isProductionMode && typeof (limiter as any).ping !== 'function') {
        rateLimiterDiagnosticCodes.push('RATE_LIMITER_PING_UNSUPPORTED');
        return 'UNAVAILABLE';
      }
      if (typeof (limiter as any).ping === 'function') {
        try {
          const pingTimeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000));
          const pong = await Promise.race([
            Promise.resolve((limiter as any).ping()).then((v) => Boolean(v)),
            pingTimeout,
          ]);
          if (!pong) {
            rateLimiterDiagnosticCodes.push('RATE_LIMITER_PING_FAILED');
            return 'DEGRADED';
          }
        } catch {
          rateLimiterDiagnosticCodes.push('RATE_LIMITER_PING_ERROR');
          return 'DEGRADED';
        }
      }
      return 'READY';
    };

    const limiterStates = await Promise.all([
      evaluateSingleLimiter(loginRateLimiter),
      evaluateSingleLimiter(parentPasswordRateLimiter),
      evaluateSingleLimiter(parentSwitchRateLimiter),
    ]);

    if (isProductionMode) {
      const effectiveRateLimitEnv = options.rateLimitEnv ?? process.env;
      const hmacCheck = validateHmacSecret(effectiveRateLimitEnv.BFA_RATE_LIMIT_HMAC_SECRET);
      if (!hmacCheck.valid) {
        rateLimiterDiagnosticCodes.push('HMAC_SECRET_MISSING_OR_WEAK');
        limiterStates.push('UNAVAILABLE');
      }
    }

    const rateLimiterStatus: 'READY' | 'DEGRADED' | 'UNAVAILABLE' = limiterStates.includes('UNAVAILABLE')
      ? 'UNAVAILABLE'
      : limiterStates.includes('DEGRADED')
        ? 'DEGRADED'
        : 'READY';
    const rateLimiterReady = rateLimiterStatus === 'READY';
    const uniqueRateLimitCodes = Array.from(new Set(rateLimiterDiagnosticCodes));

    // IAM signBlob tidak dieksekusi oleh read-only health check lokal; tidak boleh diklaim sehat
    const iamSignBlobStatus = 'NOT_PROVEN' as const;

    const mandatoryReady = isProductionMode
      ? storeStatus === 'READY' &&
        firebaseAdminInitialized &&
        firestoreAccessible &&
        rateLimiterReady
      : firestoreAccessible && (!isVercelDeployment || rateLimiterReady);

    const statusCode = mandatoryReady ? 200 : 503;
    const overallStatus: 'READY' | 'DEGRADED' | 'UNAVAILABLE' = mandatoryReady
      ? 'READY'
      : 'DEGRADED';

    res.status(statusCode).json({
      status: overallStatus,
      service: 'bfa-hub-trusted-backend',
      environment: env,
      projectId: reportedProjectId,
      databaseId: reportedDatabaseId,
      firebaseAdminInitialized,
      firestoreAccessible,
      rateLimiterReady,
      rateLimiterStatus,
      iamSignBlobStatus,
      checks: {
        store: storeStatus,
        firebaseAdmin: firebaseAdminStatus,
        firestore: firestoreStatus,
        rateLimiter: rateLimiterStatus,
        iamSignBlob: iamSignBlobStatus,
        ...(uniqueRateLimitCodes.length > 0 ? { rateLimiterDiagnosticCodes: uniqueRateLimitCodes } : {}),
      },
      timestamp: new Date().toISOString(),
    });
  });

  /**
   * POST /api/auth/login-admin (DEPRECATED / FAIL-CLOSED)
   */
  router.post('/auth/login-admin', async (_req: Request, res: Response) => {
    return res.status(410).json({
      success: false,
      error: {
        code: 'DEPRECATED_ENDPOINT',
        message: 'Endpoint /api/auth/login-admin telah dinonaktifkan (410 Gone). Admin dan Pelatih wajib login via Firebase Auth Client SDK dan verifikasi ID Token.',
      },
    });
  });

  /**
   * ADV-H-01: Jangan pernah mempercayai X-Forwarded-For mentah yang dapat dipalsukan client.
   * - Pada runtime Vercel (VERCEL === '1'), gunakan header x-vercel-forwarded-for / x-real-ip
   *   yang di-overwrite oleh edge proxy Vercel (mengambil IP paling kanan yang tervalidasi).
   * - Di luar Vercel, abaikan X-Forwarded-For sepenuhnya dan gunakan alamat socket koneksi.
   */
  const sanitizeCandidateIp = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) return null;
    if (!/^[a-fA-F0-9:.,%\-_]+$/.test(trimmed)) return null;
    return trimmed;
  };

  const resolveClientIp = (req: Request): string => {
    if (process.env.VERCEL === '1') {
      const vercelFwd = req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'];
      const rawHeader = Array.isArray(vercelFwd) ? vercelFwd[vercelFwd.length - 1] : vercelFwd;
      if (typeof rawHeader === 'string' && rawHeader.trim().length > 0) {
        const parts = rawHeader
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean);
        const rightmost = parts.length > 0 ? sanitizeCandidateIp(parts[parts.length - 1]) : null;
        if (rightmost) return rightmost;
      }
    }
    const socketIp = sanitizeCandidateIp(req.socket?.remoteAddress) || sanitizeCandidateIp(req.ip);
    return socketIp || 'unknown';
  };

  const hasValidAttemptId = (attemptId: unknown): attemptId is RateLimitAttemptId =>
    (typeof attemptId === 'string' && attemptId.length > 0) ||
    (typeof attemptId === 'number' && Number.isFinite(attemptId));

  const callConfirmFailure = async (
    limiter: RouterRateLimiter,
    params: { phone?: string; actorId?: string; studentId?: string; attemptId?: RateLimitAttemptId }
  ): Promise<void> => {
    if (typeof limiter?.confirmFailure !== 'function') return;
    try {
      await (limiter.confirmFailure as (p: typeof params) => boolean | Promise<boolean>)(params);
    } catch {
      // Non-fatal post-rejection/post-error bookkeeping
    }
  };

  const callRecordSuccess = async (
    limiter: RouterRateLimiter,
    params: { sourceIp?: string; phone?: string; actorId?: string; studentId?: string; attemptId?: RateLimitAttemptId }
  ): Promise<void> => {
    if (typeof limiter?.recordSuccess !== 'function') return;
    try {
      await (limiter.recordSuccess as (p: typeof params) => boolean | Promise<boolean>)(params);
    } catch {
      // Non-fatal post-auth bookkeeping
    }
  };

  /**
   * AUDIT-3B69-M-01 (TASK B4), VERIFY-B-L-01 & ARCH-OPEN-01 (STAGE E2.2):
   * Fail-closed rate limit evaluation untuk limiter sinkron maupun terdistribusi asinkron.
   * - IDENTITY_LIMIT / IP_LIMIT -> HTTP 429 RATE_LIMITED + Retry-After valid.
   * - CAPACITY_LIMIT / STORE_UNAVAILABLE / status invalid / exception -> HTTP 503 RATE_LIMITER_UNAVAILABLE.
   */
  const handleRateLimitOutcome = (
    rateCheck: UnifiedRateLimitCheckResult,
    res: Response,
    rateLimitedMessage: string
  ): { allowed: true; attemptId?: RateLimitAttemptId } | { allowed: false } => {
    if (!rateCheck || typeof rateCheck.allowed !== 'boolean') {
      res.setHeader('Retry-After', '60');
      res.status(503).json({
        success: false,
        error: {
          code: 'RATE_LIMITER_UNAVAILABLE',
          message: 'Layanan pembatasan keamanan mengembalikan status tidak valid. Permintaan ditolak demi keamanan.',
        },
      });
      return { allowed: false };
    }

    if (!rateCheck.allowed) {
      const retryAfter =
        typeof rateCheck.retryAfterSeconds === 'number' &&
        Number.isFinite(rateCheck.retryAfterSeconds) &&
        rateCheck.retryAfterSeconds > 0
          ? Math.ceil(rateCheck.retryAfterSeconds)
          : 60;
      res.setHeader('Retry-After', String(retryAfter));

      if (rateCheck.reason === 'CAPACITY_LIMIT') {
        res.status(503).json({
          success: false,
          error: {
            code: 'RATE_LIMITER_UNAVAILABLE',
            message: 'Layanan pembatasan keamanan sedang penuh. Permintaan ditolak demi keamanan, silakan coba lagi beberapa saat lagi.',
          },
        });
        return { allowed: false };
      }

      if (
        rateCheck.reason === 'STORE_UNAVAILABLE' ||
        (rateCheck.reason !== 'IDENTITY_LIMIT' && rateCheck.reason !== 'IP_LIMIT')
      ) {
        res.status(503).json({
          success: false,
          error: {
            code: 'RATE_LIMITER_UNAVAILABLE',
            message: 'Layanan pembatasan keamanan sedang tidak tersedia. Permintaan ditolak demi keamanan, silakan coba lagi beberapa saat lagi.',
          },
        });
        return { allowed: false };
      }

      res.status(429).json({
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: rateLimitedMessage,
        },
      });
      return { allowed: false };
    }

    return { allowed: true, attemptId: rateCheck.attemptId };
  };

  /**
   * VERIFY-B-L-03 & STAGE E2.2: Pre-authentication IP-only rate limit (dijalankan SEBELUM verifyTokenAndGetClaims).
   * Memblokir flood Bearer token palsu berbasis trusted client IP tanpa menyentuh identity bucket.
   */
  const evaluatePreAuthIpRateLimitFailClosed = async (
    limiter: RouterRateLimiter,
    sourceIp: string,
    res: Response,
    rateLimitedMessage: string
  ): Promise<{ allowed: true } | { allowed: false }> => {
    if (!limiter || typeof limiter.checkAndConsumeIpOnly !== 'function') {
      res.setHeader('Retry-After', '60');
      res.status(503).json({
        success: false,
        error: {
          code: 'RATE_LIMITER_UNAVAILABLE',
          message: 'Layanan pembatasan keamanan pra-autentikasi tidak tersedia. Silakan coba lagi beberapa saat lagi.',
        },
      });
      return { allowed: false };
    }
    let rateCheck: UnifiedRateLimitCheckResult;
    try {
      rateCheck = await limiter.checkAndConsumeIpOnly({ sourceIp });
    } catch {
      res.setHeader('Retry-After', '60');
      res.status(503).json({
        success: false,
        error: {
          code: 'RATE_LIMITER_UNAVAILABLE',
          message: 'Layanan pembatasan keamanan sedang tidak tersedia. Silakan coba lagi beberapa saat lagi.',
        },
      });
      return { allowed: false };
    }
    const outcome = handleRateLimitOutcome(rateCheck, res, rateLimitedMessage);
    return outcome.allowed ? { allowed: true } : { allowed: false };
  };

  const evaluateRateLimitFailClosed = async (
    limiter: RouterRateLimiter,
    params: { sourceIp: string; phone?: string; actorId?: string; studentId?: string; skipIpCheck?: boolean },
    res: Response,
    rateLimitedMessage: string
  ): Promise<{ allowed: true; attemptId?: RateLimitAttemptId } | { allowed: false }> => {
    if (!limiter || typeof limiter.checkAndConsume !== 'function') {
      res.setHeader('Retry-After', '60');
      res.status(503).json({
        success: false,
        error: {
          code: 'RATE_LIMITER_UNAVAILABLE',
          message: 'Layanan pembatasan keamanan sedang tidak tersedia. Silakan coba lagi beberapa saat lagi.',
        },
      });
      return { allowed: false };
    }
    let rateCheck: UnifiedRateLimitCheckResult;
    try {
      rateCheck = await limiter.checkAndConsume(params);
    } catch {
      res.setHeader('Retry-After', '60');
      res.status(503).json({
        success: false,
        error: {
          code: 'RATE_LIMITER_UNAVAILABLE',
          message: 'Layanan pembatasan keamanan sedang tidak tersedia. Silakan coba lagi beberapa saat lagi.',
        },
      });
      return { allowed: false };
    }

    return handleRateLimitOutcome(rateCheck, res, rateLimitedMessage);
  };

  const sanitizeAuthRouteErrorResponse = (
    formatted: { statusCode: number; code: string; message: string },
    genericServerMessage: string
  ) => {
    if (formatted.statusCode >= 500 && formatted.code !== 'FIRESTORE_PERMISSION_DENIED') {
      return {
        statusCode: formatted.statusCode,
        code: formatted.code || 'INTERNAL_ERROR',
        message: genericServerMessage,
      };
    }
    return formatted;
  };

  /**
   * POST /api/auth/login-parent (NEW-M-02, NEW-M-03, AUDIT-3B69-M-01, ARCH-OPEN-01 STAGE E2.2)
   * - Rate-limited fail-closed per IP dan per hash(phone)+studentId (tanpa menyimpan/mencatat nomor WhatsApp mentah).
   * - Wajib menyertakan phone + studentId (NIS).
   * - Tidak pernah mengembalikan daftar siblings sebelum autentikasi berhasil.
   * - Respons kegagalan seragam (401 INVALID_CREDENTIALS) untuk mencegah enumerasi akun/sandi/status.
   */
  router.post('/auth/login-parent', async (req: Request, res: Response) => {
    let consumedAttempt: { phone: string; studentId: string; attemptId?: RateLimitAttemptId } | null = null;
    try {
      const phone = typeof req.body?.phone === 'string' ? req.body.phone : '';
      const studentId = typeof req.body?.studentId === 'string' ? req.body.studentId : '';
      const canonicalStudentId = normalizeStudentIdInput(studentId);
      const password = typeof req.body?.password === 'string' ? req.body.password : undefined;
      const sourceIp = resolveClientIp(req);

      const rateGuard = await evaluateRateLimitFailClosed(
        loginRateLimiter,
        { sourceIp, phone, studentId: canonicalStudentId },
        res,
        'Terlalu banyak percobaan masuk. Silakan coba lagi beberapa saat lagi.'
      );
      if (!rateGuard.allowed) {
        return;
      }
      consumedAttempt = {
        phone,
        studentId: canonicalStudentId,
        attemptId: rateGuard.attemptId,
      };

      if (!phone.trim() || !studentId.trim()) {
        await callConfirmFailure(loginRateLimiter, consumedAttempt);
        consumedAttempt = null;
        return res.status(401).json({
          success: false,
          error: {
            code: 'INVALID_CREDENTIALS',
            message: UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
          },
        });
      }

      const result = await service.authenticateParentAndIssueToken({
        phone,
        studentId,
        password,
      });

      if (!result.success) {
        await callConfirmFailure(loginRateLimiter, consumedAttempt);
        consumedAttempt = null;
        if (result.status === 'AUTH_TOKEN_FAILED') {
          return res.status(500).json({
            success: false,
            error: {
              code: 'AUTH_TOKEN_FAILED',
              message: result.message || 'Layanan autentikasi server gagal menerbitkan token.',
            },
          });
        }
        return res.status(401).json({
          success: false,
          error: {
            code: 'INVALID_CREDENTIALS',
            message: UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
          },
        });
      }

      // NEW-ADV-L-01, AUDIT-3B69-M-01, VERIFY-B-M-01 & STAGE E2.2:
      // Selesaikan hanya attemptId request ini agar lockout aktif / hit gagal lebih baru tidak pernah terhapus.
      const successAttempt = consumedAttempt;
      consumedAttempt = null;
      await callRecordSuccess(loginRateLimiter, {
        sourceIp,
        phone: successAttempt.phone,
        studentId: successAttempt.studentId,
        attemptId: successAttempt.attemptId,
      });

      return res.json({
        success: true,
        token: result.token,
        user: result.user,
        siblings: result.siblings,
      });
    } catch (err: any) {
      // VERIFY-B-L-02: Konfirmasi kegagalan agar tentativeLockAttemptId tidak menggantung saat exception
      if (consumedAttempt && hasValidAttemptId(consumedAttempt.attemptId)) {
        await callConfirmFailure(loginRateLimiter, consumedAttempt);
        consumedAttempt = null;
      }
      const formatted = sanitizeAuthRouteErrorResponse(
        formatBackendError(err),
        'Terjadi kesalahan internal pada layanan autentikasi. Silakan coba lagi beberapa saat lagi.'
      );
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/parent/switch-student (NEW-M-02, AUDIT-3B69-M-01 TASK B3, VERIFY-B-M-01, VERIFY-B-L-02/L-03 & STAGE E2.2)
   * Perpindahan profil saudara kandung khusus Parent yang sudah terautentikasi (Bearer ID Token).
   * Fase 1 (Pra-Auth): IP-based rate limit fail-closed sebelum verifyTokenAndGetClaims.
   * Fase 2 (Pasca-Auth): Identity-based rate limit fail-closed berbasis hash (actorId + canonicalTargetStudentId).
   */
  router.post('/parent/switch-student', async (req: Request, res: Response) => {
    let consumedAttempt: { actorId: string; studentId: string; attemptId?: RateLimitAttemptId } | null = null;
    try {
      const sourceIp = resolveClientIp(req);
      const switchRateLimitedMsg =
        'Terlalu banyak permintaan perpindahan akun siswa. Silakan coba lagi beberapa saat lagi.';

      // VERIFY-B-L-03: Fase 1 — IP-based pre-auth rate limit SEBELUM verifyTokenAndGetClaims
      const preAuthGuard = await evaluatePreAuthIpRateLimitFailClosed(
        parentSwitchRateLimiter,
        sourceIp,
        res,
        switchRateLimitedMsg
      );
      if (!preAuthGuard.allowed) {
        return;
      }

      const authInfo = await verifyTokenAndGetClaims(req);
      const targetStudentId = typeof req.body?.studentId === 'string' ? req.body.studentId.trim() : '';
      const canonicalTargetStudentId = normalizeStudentIdInput(targetStudentId);

      // Fase 2 — Identity-based rate limit pasca token terverifikasi (tanpa menghitung ganda IP)
      const rateGuard = await evaluateRateLimitFailClosed(
        parentSwitchRateLimiter,
        {
          sourceIp,
          actorId: authInfo.uid,
          studentId: canonicalTargetStudentId,
          skipIpCheck: true,
        },
        res,
        switchRateLimitedMsg
      );
      if (!rateGuard.allowed) {
        return;
      }
      consumedAttempt = {
        actorId: authInfo.uid,
        studentId: canonicalTargetStudentId,
        attemptId: rateGuard.attemptId,
      };

      const result = await service.switchParentStudentAndIssueToken({
        currentUid: authInfo.uid,
        currentClaims: authInfo.claims,
        targetStudentId,
      });
      if (!result.success) {
        await callConfirmFailure(parentSwitchRateLimiter, consumedAttempt);
        consumedAttempt = null;
        return res.status(500).json({
          success: false,
          error: {
            code: result.status || 'AUTH_TOKEN_FAILED',
            message: result.message || 'Gagal menerbitkan token perpindahan anak.',
          },
        });
      }
      return res.json({
        success: true,
        token: result.token,
        user: result.user,
        siblings: result.siblings,
      });
    } catch (err: any) {
      // VERIFY-B-L-02: Konfirmasi kegagalan agar tentativeLockAttemptId tidak menggantung saat exception
      if (consumedAttempt && hasValidAttemptId(consumedAttempt.attemptId)) {
        await callConfirmFailure(parentSwitchRateLimiter, consumedAttempt);
        consumedAttempt = null;
      }
      const formatted = sanitizeAuthRouteErrorResponse(
        formatBackendError(err),
        'Terjadi kesalahan internal saat memproses perpindahan akun siswa. Silakan coba lagi beberapa saat lagi.'
      );
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    } finally {
      // Endpoint switch-student tidak menggunakan recordSuccess(); pastikan tentative lock selesai dibersihkan
      if (consumedAttempt && hasValidAttemptId(consumedAttempt.attemptId)) {
        await callConfirmFailure(parentSwitchRateLimiter, consumedAttempt);
        consumedAttempt = null;
      }
    }
  });

  /**
   * GET /api/students/next-id
   * Fail-closed: mengembalikan 503 REGISTRATION_DISABLED saat pendaftaran dikunci,
   * dan mengembalikan 503 COUNTER_UNVERIFIED jika counter live Firestore gagal diverifikasi.
   */
  router.get('/students/next-id', async (_req: Request, res: Response) => {
    if (!service.isRegistrationEnabled()) {
      return res.status(503).json({
        success: false,
        registrationEnabled: false,
        status: REGISTRATION_DISABLED_CODE,
        nextSequence: null,
        nextId: null,
        source: 'locked',
        error: {
          code: REGISTRATION_DISABLED_CODE,
          message: REGISTRATION_DISABLED_MESSAGE,
        },
      });
    }

    try {
      if (!store || typeof store.getStudentCounter !== 'function' || typeof store.listStudents !== 'function') {
        return res.status(503).json({
          success: false,
          registrationEnabled: true,
          status: 'COUNTER_UNVERIFIED',
          nextSequence: null,
          nextId: null,
          source: 'unverified',
          error: {
            code: 'COUNTER_UNVERIFIED',
            message: 'Store Firestore tidak menyediakan pembacaan counter dan daftar siswa.',
          },
        });
      }

      const [counterVal, students] = await Promise.all([
        store.getStudentCounter(),
        store.listStudents(),
      ]);

      let maxSeq = 83;
      if (typeof counterVal === 'number' && counterVal > maxSeq) {
        maxSeq = counterVal;
      }
      for (const s of students) {
        const match = String(s?.id || '').match(/^BFA-(\d+)$/i);
        if (match) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSeq) {
            maxSeq = num;
          }
        }
      }

      const nextSequence = maxSeq + 1;
      const nextId = `BFA-${String(nextSequence).padStart(3, '0')}`;
      return res.json({
        success: true,
        registrationEnabled: true,
        status: 'VERIFIED',
        nextSequence,
        nextId,
        source: 'firestore',
      });
    } catch (err: any) {
      return res.status(503).json({
        success: false,
        registrationEnabled: true,
        status: 'COUNTER_UNVERIFIED',
        nextSequence: null,
        nextId: null,
        source: 'unverified',
        error: {
          code: 'COUNTER_UNVERIFIED',
          message: `Counter siswa live gagal diverifikasi dari Firestore (${err?.message || 'Koneksi terputus'}).`,
        },
      });
    }
  });

  /**
   * POST /api/students/register
   * Menerima pendaftaran siswa dan mengalokasikan NIS berurutan via atomic counter.
   * Fail-closed: mengembalikan HTTP 503 REGISTRATION_DISABLED saat pendaftaran dikunci.
   * Keamanan:
   * - Pemanggil publik (tanpa Authorization header) SELALU mendapat peran 'public' (MENUNGGU_VERIFIKASI)
   *   dan ditolak (401) jika mencoba meminta mode admin.
   * - Jika Authorization header disertakan, token WAJIB terverifikasi dan harus memiliki klaim Admin.
   */
  router.post('/students/register', async (req: Request, res: Response) => {
    try {
      if (!service.isRegistrationEnabled()) {
        return res.status(503).json({
          success: false,
          error: {
            code: REGISTRATION_DISABLED_CODE,
            message: REGISTRATION_DISABLED_MESSAGE,
          },
        });
      }

      const requestsAdminPrivilege =
        req.body?.registeredByRole === 'admin' ||
        req.body?.registrationMode === 'admin' ||
        req.body?.registrationStatus === 'DISETUJUI';

      let registeredByRole: 'admin' | 'public' = 'public';
      const hasAuthHeader = Boolean(req.headers.authorization && req.headers.authorization.trim().length > 0);

      if (hasAuthHeader || requestsAdminPrivilege) {
        const authInfo = await verifyAdminAuth(req);
        if (authInfo.claims.admin === true || authInfo.claims.role === 'admin') {
          registeredByRole = 'admin';
        }
      }

      const result = await service.registerStudentAndIncrementCounter(req.body, registeredByRole);

      return res.status(201).json({
        success: true,
        generatedId: result.generatedId,
        student: result.student,
      });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: {
          code: formatted.code,
          message: formatted.message,
        },
      });
    }
  });

  /**
   * POST /api/admin/students/register
   * Pendaftaran siswa resmi oleh Admin terautentikasi (status langsung DISETUJUI).
   * Memeriksa BFA_ENABLE_STUDENT_REGISTRATION (503 REGISTRATION_DISABLED) dan klaim Admin Firebase ID Token (401/403).
   */
  router.post('/admin/students/register', async (req: Request, res: Response) => {
    try {
      if (!service.isRegistrationEnabled()) {
        return res.status(503).json({
          success: false,
          error: {
            code: REGISTRATION_DISABLED_CODE,
            message: REGISTRATION_DISABLED_MESSAGE,
          },
        });
      }

      await verifyAdminAuth(req);

      const result = await service.registerStudentAndIncrementCounter(req.body, 'admin');

      return res.status(201).json({
        success: true,
        generatedId: result.generatedId,
        student: result.student,
      });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: {
          code: formatted.code,
          message: formatted.message,
        },
      });
    }
  });

  /**
   * GET /api/coach/students
   * Proyeksi operasional aman daftar siswa bagi Pelatih/Staf (H-01: ZERO PII).
   */
  router.get('/coach/students', async (req: Request, res: Response) => {
    try {
      await verifyStaffAuth(req);
      const students = await service.listStudentsForCoachSafe();
      return res.json({ success: true, students });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * GET /api/coach/coaches
   * Proyeksi operasional aman daftar pelatih bagi Pelatih/Staf (H-01: tanpa phone/licenseNumber).
   */
  router.get('/coach/coaches', async (req: Request, res: Response) => {
    try {
      await verifyStaffAuth(req);
      const coaches = await service.listCoachesForStaffSafe();
      return res.json({ success: true, coaches });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * PUT /api/admin/students/:studentId
   * Pembaruan profil siswa oleh Admin dengan pemisahan PII ketat ke /private/pii (H-01, NEW-M-01, ADV-H-03).
   */
  router.put('/admin/students/:studentId', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const student = await service.updateStudentByAdmin(req.params.studentId, req.body || {}, adminLabel);
      return res.json({ success: true, student });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/admin/students/:studentId/approve (ADV-M-05 & ADV-M-03)
   * Persetujuan pendaftaran siswa oleh Admin dengan identitas verifiedBy dari ID Token.
   */
  router.post('/admin/students/:studentId/approve', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const student = await service.approveStudentRegistrationByAdmin(req.params.studentId, adminLabel);
      return res.json({ success: true, student });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/admin/students/:studentId/reject (ADV-M-05 & ADV-M-03)
   * Penolakan pendaftaran siswa oleh Admin dengan identitas verifiedBy dari ID Token.
   */
  router.post('/admin/students/:studentId/reject', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const student = await service.rejectStudentRegistrationByAdmin(
        req.params.studentId,
        req.body?.reason,
        adminLabel
      );
      return res.json({ success: true, student });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/admin/reports/:studentId (ADV-M-05 & ADV-M-03)
   * Penyimpanan E-Rapor siswa oleh Admin melalui Trusted Backend.
   */
  router.post('/admin/reports/:studentId', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const report = await service.saveStudentReportByAdmin(req.params.studentId, req.body || {}, adminLabel);
      return res.json({ success: true, report });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * DELETE /api/admin/students/:studentId (NEW-M-05)
   * Penghapusan siswa non-aktif/arsip oleh Admin beserta pembersihan /private/pii & /private/security,
   * sambil mempertahankan seluruh ledger historis. Siswa Aktif ditolak 409.
   */
  router.delete('/admin/students/:studentId', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const result = await service.deleteStudentByAdmin(req.params.studentId);
      return res.json(result);
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/admin/schedules/save (NEW-H-01)
   * Pembuatan / pembaruan jadwal latihan secara eksklusif oleh Admin (Coach diblokir 403).
   */
  router.post('/admin/schedules/save', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const schedule = await service.saveTrainingScheduleByAdmin(req.body || {}, adminLabel);
      return res.json({ success: true, schedule });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * DELETE /api/admin/schedules/:scheduleId (NEW-H-01)
   * Penghapusan jadwal latihan secara eksklusif oleh Admin (Coach diblokir 403).
   */
  router.delete('/admin/schedules/:scheduleId', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const result = await service.deleteTrainingScheduleByAdmin(req.params.scheduleId);
      return res.json(result);
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * GET /api/admin/coaches
   * Membaca daftar pelatih lengkap (termasuk /private/contact) khusus Admin (H-01).
   */
  router.get('/admin/coaches', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const coaches = await service.listCoachesForAdmin();
      return res.json({ success: true, coaches });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/admin/coaches/save
   * Penyimpanan data pelatih oleh Admin dengan pemisahan phone/licenseNumber ke /coaches/{id}/private/contact (H-01).
   */
  router.post('/admin/coaches/save', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const coach = await service.saveCoachByAdmin(req.body || {});
      return res.json({ success: true, coach });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/admin/coaches/:coachId/status
   * Pembaruan status aktif/non-aktif pelatih oleh Admin (H-01).
   */
  router.post('/admin/coaches/:coachId/status', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const coach = await service.toggleCoachStatusByAdmin(req.params.coachId, req.body?.status);
      return res.json({ success: true, coach });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/attendance/record
   * Pencatatan presensi berwenang Coach/Admin + invoice latihan atomik Rp 15.000 (NEW-H-01 & NEW-H-02).
   */
  router.post('/attendance/record', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyStaffAuth(req);

      // NEW-H-02: Defense-in-depth — Coach tidak pernah boleh menyuntikkan attendanceId arbitrer
      const safeBody =
        authInfo.role === 'coach' && req.body && typeof req.body === 'object'
          ? { ...req.body, attendanceId: undefined }
          : req.body;

      const result = await service.recordAttendanceWithFeeTransaction(safeBody, {
        uid: authInfo.uid,
        role: authInfo.role,
        email: authInfo.email,
        claims: authInfo.claims,
      });

      return res.status(200).json({
        success: true,
        attendance: result.attendance,
        feeGenerated: result.feeGenerated,
        invoice: result.invoice,
        ...(result.cancelledInvoiceId ? { cancelledInvoiceId: result.cancelledInvoiceId } : {}),
      });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: {
          code: formatted.code,
          message: formatted.message,
        },
      });
    }
  });

  /**
   * DELETE /api/attendance/:attendanceId
   * Penghapusan catatan presensi (ADMIN ONLY — Coach diblokir 403).
   */
  router.delete('/attendance/:attendanceId', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const result = await service.deleteAttendanceByAdmin(req.params.attendanceId);
      return res.json(result);
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/invoices/save
   * Pembuatan / pembaruan tagihan (ADMIN ONLY).
   */
  router.post('/invoices/save', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const invoice = await service.saveInvoiceByAdmin(req.body);
      return res.json({ success: true, invoice });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/invoices/batch
   * Penerbitan tagihan SPP bulanan massal / recovery (ADMIN ONLY).
   */
  router.post('/invoices/batch', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const invoicesPayload = Array.isArray(req.body) ? req.body : req.body?.invoices;
      const result = await service.batchCreateInvoicesByAdmin(invoicesPayload);
      return res.json({ success: true, ...result });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * DELETE /api/invoices/:invoiceId
   * Penghapusan tagihan belum bayar (ADMIN ONLY).
   */
  router.delete('/invoices/:invoiceId', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const result = await service.deleteInvoiceByAdmin(req.params.invoiceId);
      return res.json(result);
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/invoices/pay
   * Pembayaran invoice atomik, update status LUNAS/SEBAGIAN, dan pencatatan kas mutasi (ADMIN ONLY).
   * ADV-M-03: staffName/staff wajib berasal dari identitas token terverifikasi.
   */
  router.post('/invoices/pay', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);

      const result = await service.processInvoicePaymentAtomic({
        ...(req.body || {}),
        staffName: adminLabel,
        staff: adminLabel,
      });

      return res.json({
        success: true,
        invoice: result.invoice,
        payment: result.payment,
        mutation: result.mutation,
      });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: {
          code: formatted.code,
          message: formatted.message,
        },
      });
    }
  });

  /**
   * POST /api/invoices/cancel-payment
   * Pembatalan pembayaran atomik + rollback mutasi kas + pembaruan PVR DIBATALKAN_ADMIN (ADMIN ONLY).
   * ADV-M-03: staffName/cancelledBy wajib berasal dari identitas token terverifikasi.
   */
  router.post('/invoices/cancel-payment', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const result = await service.cancelInvoicePaymentAtomic({
        ...(req.body || {}),
        staffName: adminLabel,
      });
      return res.json(result);
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/payment-verifications/create
   * Parent membuat permintaan verifikasi pembayaran. Seluruh validasi kepemilikan,
   * invoice, nominal, dan status dilakukan server-side sebelum Admin SDK menulis.
   */
  router.post('/payment-verifications/create', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyTokenAndGetClaims(req);
      const claims = authInfo.claims || {};
      const isParent = claims.parent === true || claims.role === 'parent';
      if (!isParent) {
        return res.status(403).json({
          success: false,
          error: { code: 'PERMISSION_DENIED', message: 'Hanya akun Orang Tua yang dapat mengajukan verifikasi pembayaran.' },
        });
      }

      const body = req.body || {};
      const requestId = typeof body.id === 'string' ? body.id.trim() : '';
      const studentId = typeof body.studentId === 'string' ? body.studentId.trim() : '';
      const rawInvoiceIds = Array.isArray(body.invoiceIds) ? body.invoiceIds : [];
      const invoiceIds = rawInvoiceIds.filter((id: unknown) => typeof id === 'string').map((id: string) => id.trim());
      const amount = Number(body.amount);
      const paymentMethod = typeof body.paymentMethod === 'string' ? body.paymentMethod.trim() : '';
      const allowedPaymentMethods = new Set(['Tunai', 'Transfer Bank', 'QRIS']);

      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
          !studentId || studentId.length > 128 ||
          !invoiceIds.length || invoiceIds.length > 50 ||
          invoiceIds.some((id: string) => !/^[A-Za-z0-9_-]{1,128}$/.test(id)) ||
          new Set(invoiceIds).size !== invoiceIds.length ||
          !Number.isSafeInteger(amount) || amount <= 0 ||
          !allowedPaymentMethods.has(paymentMethod)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_FAILED', message: 'ID permintaan, siswa, daftar tagihan unik, nominal rupiah bulat, dan metode pembayaran wajib valid.' },
        });
      }

      const allowedStudentIds = Array.isArray(claims.studentIds)
        ? claims.studentIds.filter((id: unknown) => typeof id === 'string')
        : (typeof claims.studentId === 'string' ? [claims.studentId] : []);
      if (!allowedStudentIds.includes(studentId)) {
        return res.status(403).json({
          success: false,
          error: { code: 'PERMISSION_DENIED', message: 'Akun Parent tidak memiliki akses ke siswa yang dipilih.' },
        });
      }

      const student = await service['store'].getStudent(studentId);
      if (!student) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Data siswa tidak ditemukan.' },
        });
      }
      const invoices = await service['store'].listInvoicesByStudent(studentId);
      const selectedInvoices = invoices.filter((invoice) => invoiceIds.includes(invoice.id));
      if (selectedInvoices.length !== invoiceIds.length) {
        return res.status(403).json({
          success: false,
          error: { code: 'INVOICE_OWNERSHIP_INVALID', message: 'Satu atau lebih tagihan tidak ditemukan atau bukan milik siswa ini.' },
        });
      }
      const outstanding = selectedInvoices.reduce((sum, invoice) => {
        const total = Number(invoice.amount) || 0;
        const paid = invoice.paidAmount !== undefined
          ? Number(invoice.paidAmount) || 0
          : invoice.status === 'LUNAS' ? total : 0;
        return sum + Math.max(0, total - paid);
      }, 0);
      if (outstanding <= 0 || amount > outstanding) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_PAYMENT_AMOUNT', message: 'Nominal pembayaran melebihi sisa tagihan atau tagihan sudah lunas.' },
        });
      }

      const proofUrl = typeof body.proofUrl === 'string' ? body.proofUrl.trim() : '';
      const isHttpsProof = (() => {
        try {
          const parsed = new URL(proofUrl);
          return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '';
        } catch { return false; }
      })();
      const isBoundedImageDataUrl = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(proofUrl) &&
        proofUrl.length <= 1500000;
      if (proofUrl && proofUrl.length > 1500000 || (proofUrl && !isHttpsProof && !isBoundedImageDataUrl)) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_PROOF_URL', message: 'Bukti pembayaran harus berupa URL HTTPS atau gambar base64 yang valid dan berukuran terbatas.' },
        });
      }

      const now = new Date().toISOString();
      const safeRequest: any = {
        id: requestId,
        referenceNumber: typeof body.referenceNumber === 'string' ? body.referenceNumber.trim().slice(0, 100) : requestId,
        studentId,
        studentName: student.name,
        classGroupId: student.classGroupId || '',
        amount,
        paymentMethod,
        invoiceIds,
        // Detail tagihan selalu dibentuk dari data server, bukan payload browser.
        invoiceDetails: selectedInvoices.map((invoice: any) => ({
          id: invoice.id,
          type: invoice.type || '',
          description: invoice.description || invoice.note || '',
          amount: Number(invoice.amount) || 0,
          paidAmount: Number(invoice.paidAmount) || 0,
          remainingAmount: Math.max(0, (Number(invoice.amount) || 0) - (Number(invoice.paidAmount) || 0)),
          status: invoice.status || '',
        })),
        status: 'MENUNGGU_VERIFIKASI',
        submittedAt: now,
        notes: typeof body.notes === 'string' ? body.notes.trim().slice(0, 1000) : '',
        proofUrl,
        createdAt: now,
        updatedAt: now,
      };

      const createIfAbsent = service['store'].createPaymentVerificationIfAbsent;
      if (typeof createIfAbsent !== 'function') {
        return res.status(503).json({
          success: false,
          error: { code: 'ATOMIC_CREATE_UNAVAILABLE', message: 'Penyimpanan permintaan pembayaran atomik belum tersedia; permintaan ditolak.' },
        });
      }
      const created = await createIfAbsent.call(service['store'], safeRequest);
      if (!created) {
        const existing = await service['store'].getPaymentVerification(requestId);
        const samePayload = Boolean(existing &&
          existing.studentId === studentId &&
          existing.amount === amount &&
          Array.isArray(existing.invoiceIds) &&
          existing.invoiceIds.length === invoiceIds.length &&
          invoiceIds.every((id: string) => existing.invoiceIds.includes(id)));
        if (samePayload) return res.json({ success: true, request: existing, alreadyExists: true });
        return res.status(409).json({
          success: false,
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'ID permintaan sudah digunakan untuk data pembayaran yang berbeda.' },
        });
      }
      return res.status(201).json({ success: true, request: safeRequest });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/payment-verifications/approve
   * Persetujuan verifikasi transfer oleh Admin (ADMIN ONLY).
   * ADV-M-03: verifiedBy wajib berasal dari identitas token terverifikasi.
   */
  router.post('/payment-verifications/approve', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);

      const result = await service.approvePaymentVerificationAtomic({
        ...(req.body || {}),
        verifiedBy: adminLabel,
      });

      return res.json({
        success: true,
        request: result.request,
        processedInvoices: result.processedInvoices,
        createdPayments: result.createdPayments,
      });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: {
          code: formatted.code,
          message: formatted.message,
        },
      });
    }
  });

  /**
   * POST /api/payment-verifications/reject
   * Penolakan verifikasi transfer oleh Admin (ADMIN ONLY).
   * ADV-M-03: staffName/verifiedBy wajib berasal dari identitas token terverifikasi.
   */
  router.post('/payment-verifications/reject', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const updatedRequest = await service.rejectPaymentVerification({
        ...(req.body || {}),
        staffName: adminLabel,
      });
      return res.json({ success: true, request: updatedRequest });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/cash-mutations
   * Pencatatan mutasi kas manual oleh Admin (ADMIN ONLY).
   * ADV-M-03: staff wajib berasal dari identitas token terverifikasi.
   */
  router.post('/cash-mutations', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const mutation = await service.saveCashMutationByAdmin({
        ...(req.body || {}),
        staff: adminLabel,
      });
      return res.json({ success: true, mutation });
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * DELETE /api/cash-mutations/:mutationId
   * Penghapusan mutasi kas manual oleh Admin (ADMIN ONLY; mutasi INVOICE_PAYMENT ditolak 409).
   */
  router.delete('/cash-mutations/:mutationId', async (req: Request, res: Response) => {
    try {
      await verifyAdminAuth(req);
      const result = await service.deleteCashMutationByAdmin(req.params.mutationId);
      return res.json(result);
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/students/:studentId/password
   * Pengaturan / aktivasi sandi siswa ke /students/{id}/private/security (ADMIN ONLY).
   * ADV-M-03: updatedBy wajib berasal dari identitas token terverifikasi.
   */
  router.post('/students/:studentId/password', async (req: Request, res: Response) => {
    try {
      const authInfo = await verifyAdminAuth(req);
      const adminLabel = resolveVerifiedAdminLabel(authInfo);
      const result = await service.setStudentCustomPasswordByAdmin(
        req.params.studentId,
        req.body?.password,
        adminLabel
      );
      return res.json(result);
    } catch (err: any) {
      const formatted = formatBackendError(err);
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    }
  });

  /**
   * POST /api/parent/students/:studentId/password (AUDIT-3B69-M-01 TASK B2 & VERIFY-B-L-02/L-03)
   * Pembaruan sandi portal oleh Orang Tua pemilik siswa (verifikasi sandi saat ini di server).
   * Fase 1 (Pra-Auth): IP-based rate limit fail-closed sebelum verifyTokenAndGetClaims.
   * Fase 2 (Pasca-Auth): Identity-based rate limit fail-closed berbasis hash (actorId + canonicalTargetId).
   */
  router.post('/parent/students/:studentId/password', async (req: Request, res: Response) => {
    let consumedAttempt: { actorId: string; studentId: string; attemptId?: RateLimitAttemptId } | null = null;
    try {
      const sourceIp = resolveClientIp(req);
      const pwRateLimitedMsg =
        'Terlalu banyak percobaan penggantian kata sandi. Silakan coba lagi beberapa saat lagi.';

      // VERIFY-B-L-03: Fase 1 — IP-based pre-auth rate limit SEBELUM verifyTokenAndGetClaims
      const preAuthGuard = await evaluatePreAuthIpRateLimitFailClosed(
        parentPasswordRateLimiter,
        sourceIp,
        res,
        pwRateLimitedMsg
      );
      if (!preAuthGuard.allowed) {
        return;
      }

      const authInfo = await verifyTokenAndGetClaims(req);
      const targetId = (req.params.studentId || '').trim();
      const canonicalTargetId = normalizeStudentIdInput(targetId);

      // Fase 2 — Identity-based rate limit pasca token terverifikasi (tanpa menghitung ganda IP)
      const rateGuard = await evaluateRateLimitFailClosed(
        parentPasswordRateLimiter,
        {
          sourceIp,
          actorId: authInfo.uid,
          studentId: canonicalTargetId,
          skipIpCheck: true,
        },
        res,
        pwRateLimitedMsg
      );
      if (!rateGuard.allowed) {
        return;
      }
      consumedAttempt = {
        actorId: authInfo.uid,
        studentId: canonicalTargetId,
        attemptId: rateGuard.attemptId,
      };

      const claims = authInfo.claims || {};
      const isParent = claims.role === 'parent' || claims.parent === true;
      const isOwner =
        claims.studentId === targetId ||
        (Array.isArray(claims.studentIds) && claims.studentIds.includes(targetId));

      if (!isParent || !isOwner) {
        await callConfirmFailure(parentPasswordRateLimiter, consumedAttempt);
        consumedAttempt = null;
        return res.status(403).json({
          success: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: 'Akses ditolak: Hanya orang tua pemilik akun siswa terkait yang dapat mengubah sandi melalui endpoint ini.',
          },
        });
      }

      const result = await service.changeStudentPasswordByParent(
        targetId,
        req.body?.currentPassword || '',
        req.body?.newPassword || ''
      );
      return res.json(result);
    } catch (err: any) {
      // VERIFY-B-L-02: Konfirmasi kegagalan (mis. sandi saat ini salah 401 atau error internal) agar tentative tidak menggantung
      if (consumedAttempt && hasValidAttemptId(consumedAttempt.attemptId)) {
        await callConfirmFailure(parentPasswordRateLimiter, consumedAttempt);
        consumedAttempt = null;
      }
      const formatted = sanitizeAuthRouteErrorResponse(
        formatBackendError(err),
        'Terjadi kesalahan internal saat memperbarui kata sandi. Silakan coba lagi beberapa saat lagi.'
      );
      return res.status(formatted.statusCode).json({
        success: false,
        error: { code: formatted.code, message: formatted.message },
      });
    } finally {
      // Endpoint password change tidak menggunakan recordSuccess(); pastikan tentative lock selesai dibersihkan
      if (consumedAttempt && hasValidAttemptId(consumedAttempt.attemptId)) {
        await callConfirmFailure(parentPasswordRateLimiter, consumedAttempt);
        consumedAttempt = null;
      }
    }
  });

  /**
   * POST /api/wif/diagnostic-preflight
   * Secure read-only WIF diagnostic preflight endpoint.
   */
  router.post('/wif/diagnostic-preflight', async (req: Request, res: Response) => {
    try {
      if (process.env.VERCEL !== '1' || process.env.VERCEL_ENV !== 'production') {
        return res.status(403).json({
          success: false,
          error: { code: 'PRODUCTION_RUNTIME_REQUIRED', message: 'Diagnostic preflight hanya diizinkan pada Vercel Production runtime.' }
        });
      }

      const diagSecret = process.env.BFA_DIAGNOSTIC_SECRET;
      if (!diagSecret || typeof diagSecret !== 'string' || diagSecret.trim().length === 0) {
        return res.status(503).json({
          success: false,
          error: { code: 'DIAGNOSTIC_SECRET_UNCONFIGURED', message: 'BFA_DIAGNOSTIC_SECRET belum dikonfigurasi (fail-closed).' }
        });
      }

      const authHeader = req.headers['x-bfa-diagnostic-auth'];
      if (!authHeader || typeof authHeader !== 'string') {
        return res.status(401).json({
          success: false,
          error: { code: 'UNAUTHORIZED', message: 'Header otentikasi diagnostik tidak disertakan.' }
        });
      }

      const providedBuf = Buffer.from(authHeader.trim(), 'utf8');
      const expectedBuf = Buffer.from(diagSecret.trim(), 'utf8');
      if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Secret otentikasi diagnostik tidak valid.' }
        });
      }

      const sourceIp = req.ip || req.socket.remoteAddress || 'unknown';
      const rateGuard = await evaluateRateLimitFailClosed(
        loginRateLimiter,
        { sourceIp, skipIpCheck: true },
        res,
        'Terlalu banyak permintaan preflight. Silakan coba lagi nanti.'
      );
      if (!rateGuard.allowed) {
        return;
      }

      const oidcToken = await getRuntimeVercelOidcToken({
        reqHeaders: req.headers,
        oidcAudience: PRODUCTION_WIF_CONSTANTS.oidcAudience,
      });
      if (!oidcToken) {
        throw new Error('Gagal memperoleh Vercel OIDC token.');
      }
      const oidcPayload = validateVercelOidcToken(oidcToken, {
        expectedIssuer: PRODUCTION_WIF_CONSTANTS.oidcIssuer,
        expectedAudience: PRODUCTION_WIF_CONSTANTS.oidcAudience,
        expectedSubject: PRODUCTION_WIF_CONSTANTS.expectedSubject,
        requiredEnvironment: 'production',
        rejectPreviewAndDev: true,
      });

      const stsAccessToken = await exchangeOidcForGoogleStsTokenDetailed({
        oidcToken,
        wifAudience: PRODUCTION_WIF_CONSTANTS.wifProviderResourceName,
        allowProductionTarget: true,
        projectId: PRODUCTION_WIF_CONSTANTS.projectId,
        serviceAccountEmail: PRODUCTION_WIF_CONSTANTS.serviceAccountEmail,
      });

      const saAccessTokenResult = await impersonateServiceAccountDetailed({
        stsAccessToken: stsAccessToken.accessToken,
        serviceAccountEmail: PRODUCTION_WIF_CONSTANTS.serviceAccountEmail,
        allowProductionTarget: true,
        projectId: PRODUCTION_WIF_CONSTANTS.projectId,
        wifProviderResourceName: PRODUCTION_WIF_CONSTANTS.wifProviderResourceName,
      });

      const probeUnsignedToken = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.e30';
      const signedProbe = await signCustomTokenWithIam({
        saAccessToken: saAccessTokenResult.accessToken,
        serviceAccountEmail: PRODUCTION_WIF_CONSTANTS.serviceAccountEmail,
        unsignedToken: probeUnsignedToken,
        allowProductionTarget: true,
        projectId: PRODUCTION_WIF_CONSTANTS.projectId,
        wifProviderResourceName: PRODUCTION_WIF_CONSTANTS.wifProviderResourceName,
      });
      const signBlobSuccess = Boolean(signedProbe && signedProbe.length > 0);

      const adminAppInstance = initFirebaseAdmin({
        projectId: PRODUCTION_WIF_CONSTANTS.projectId,
        serviceAccountId: PRODUCTION_WIF_CONSTANTS.serviceAccountEmail,
        requireKeylessWif: true,
        allowProductionWifTarget: true,
        wifProviderResourceName: PRODUCTION_WIF_CONSTANTS.wifProviderResourceName,
      });
      const adminInitSuccess = Boolean(adminAppInstance && getApp(PRODUCTION_PROJECT_ID));

      return res.json({
        success: true,
        stages: {
          oidc: Boolean(oidcPayload?.sub),
          sts: Boolean(stsAccessToken?.accessToken),
          impersonation: Boolean(saAccessTokenResult?.accessToken),
          signBlob: signBlobSuccess,
          firebaseAdmin: adminInitSuccess,
        },
        projectId: PRODUCTION_WIF_CONSTANTS.projectId,
        environment: 'production',
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      const sanitizedMsg = redactWifSecrets(err?.message || err);
      return res.status(500).json({
        success: false,
        error: {
          code: err?.code || 'WIF_DIAGNOSTIC_FAILED',
          message: sanitizedMsg.slice(0, 200),
        },
      });
    }
  });

  /**
   * Express Catch-All 404 Handler for undefined API endpoints
   */
  router.use((_req: Request, res: Response) => {
    return res.status(404).json({
      success: false,
      error: {
        code: 'NOT_FOUND',
        message: 'Endpoint API tidak ditemukan.',
      },
    });
  });

  /**
   * Express Error Middleware for uncaught router errors
   */
  router.use((err: any, _req: Request, res: Response, _next: any) => {
    const statusCode = err?.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      error: {
        code: err?.code || 'INTERNAL_ERROR',
        message: err?.message || 'Terjadi kesalahan internal pada server.',
      },
    });
  });

  return router;
}
