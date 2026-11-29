/**
 * BFA HUB — VERCEL SERVERLESS CATCH-ALL ROUTING FUNCTION
 * Target: Legacy (default terkunci) atau Production (eksplisit opt-in BFA_ALLOW_PRODUCTION_TARGET=true)
 */

import express from 'express';
import admin from 'firebase-admin';
import { createBackendRouter } from '../src/server/backendRouter';
import { createRateLimiterForRuntime } from '../src/server/rateLimitStore';
import {
  FirestoreBackendStore,
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  LOCKED_PRODUCTION_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DATABASE_ID,
} from '../src/server/firestoreBackendStore';
import {
  LEGACY_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
  PRODUCTION_OIDC_ISSUER,
  PRODUCTION_OIDC_AUDIENCE,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
  assertValidDestinationWifTarget,
} from '../src/server/vercelWifService';
import { initFirebaseAdmin } from '../src/server/firebaseAdminInit';
import { runWithOidcRequestHeaders, redactWifSecrets } from '../src/server/keylessWifSigner';

export interface ValidatedProductionRoutingConfig {
  projectId: string;
  databaseId: string;
  serviceAccountEmail: string;
  wifProviderResourceName: string;
  oidcIssuer: string;
  oidcAudience: string;
  expectedSubject: string;
}

/**
 * Validasi fail-closed seluruh prasyarat Production opt-in sebelum Firebase Admin / Firestore diinisialisasi.
 * Tidak menggunakan default konstanta untuk menggantikan environment variable wajib yang hilang.
 */
export function validateProductionRoutingPrerequisites(
  env: NodeJS.ProcessEnv = process.env
): ValidatedProductionRoutingConfig {
  const vercelEnv = (env.VERCEL_ENV || '').trim().toLowerCase();
  if (vercelEnv !== 'production') {
    throw new Error(
      `[PRODUCTION GUARD] BFA_ALLOW_PRODUCTION_TARGET=true ditolak: wajib VERCEL_ENV="production" (diterima: "${vercelEnv || '<kosong>'}").`
    );
  }

  const hasLeftoverEmulatorEnv = Boolean(
    env.VITE_USE_EMULATOR === 'true' ||
    env.VITE_DEV_TARGET === 'emulator' ||
    env.VITE_FIREBASE_ENV === 'emulator' ||
    env.FIRESTORE_EMULATOR_HOST ||
    env.FIREBASE_AUTH_EMULATOR_HOST
  );
  if (hasLeftoverEmulatorEnv) {
    throw new Error(
      '[PRODUCTION GUARD] Environment emulator tertinggal (VITE_USE_EMULATOR / VITE_DEV_TARGET / VITE_FIREBASE_ENV / FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST) ditolak keras pada mode Production.'
    );
  }

  const projectId = (env.FIREBASE_PROJECT_ID || env.GCLOUD_PROJECT || '').trim();
  if (projectId !== PRODUCTION_PROJECT_ID) {
    throw new Error(
      `[PRODUCTION GUARD] BFA_ALLOW_PRODUCTION_TARGET=true mewajibkan FIREBASE_PROJECT_ID="${PRODUCTION_PROJECT_ID}" (diterima: "${projectId || '<kosong>'}"). Fallback ke Legacy ditolak.`
    );
  }

  const databaseId = (env.FIRESTORE_DATABASE_ID || '').trim();
  if (!databaseId) {
    throw new Error(
      `[PRODUCTION GUARD] FIRESTORE_DATABASE_ID wajib disetel secara eksplisit ("${PRODUCTION_DATABASE_ID}"). Default konstanta ditolak.`
    );
  }

  const wifProviderResourceName = (env.GCP_WORKLOAD_IDENTITY_PROVIDER || '').trim();
  if (!wifProviderResourceName) {
    throw new Error(
      `[PRODUCTION GUARD] GCP_WORKLOAD_IDENTITY_PROVIDER wajib disetel secara eksplisit ("${PRODUCTION_WIF_PROVIDER_RESOURCE_NAME}").`
    );
  }

  const serviceAccountEmail = (
    env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
    env.FIREBASE_SERVICE_ACCOUNT_ID ||
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL ||
    ''
  ).trim();
  if (!serviceAccountEmail) {
    throw new Error(
      `[PRODUCTION GUARD] FIREBASE_SERVICE_ACCOUNT_EMAIL wajib disetel secara eksplisit ("${PRODUCTION_SERVICE_ACCOUNT_EMAIL}"). Default konstanta ditolak.`
    );
  }

  const oidcIssuer = (env.VERCEL_OIDC_ISSUER || '').trim();
  if (oidcIssuer !== PRODUCTION_OIDC_ISSUER) {
    throw new Error(
      `[PRODUCTION GUARD] VERCEL_OIDC_ISSUER wajib disetel eksplisit ke "${PRODUCTION_OIDC_ISSUER}" (diterima: "${oidcIssuer || '<kosong>'}").`
    );
  }

  const oidcAudience = (env.VERCEL_OIDC_AUDIENCE || '').trim();
  if (oidcAudience !== PRODUCTION_OIDC_AUDIENCE) {
    throw new Error(
      `[PRODUCTION GUARD] VERCEL_OIDC_AUDIENCE wajib disetel eksplisit ke "${PRODUCTION_OIDC_AUDIENCE}" (diterima: "${oidcAudience || '<kosong>'}").`
    );
  }

  const expectedSubject = (env.VERCEL_OIDC_EXPECTED_SUB || '').trim();
  if (!expectedSubject) {
    throw new Error(
      `[PRODUCTION GUARD] VERCEL_OIDC_EXPECTED_SUB wajib disetel secara eksplisit ("${PRODUCTION_OIDC_EXPECTED_SUBJECT}"). Default konstanta ditolak.`
    );
  }

  assertValidDestinationWifTarget({
    projectId,
    databaseId,
    serviceAccountEmail,
    wifProviderResourceName,
    expectedSubject,
  });

  return {
    projectId,
    databaseId,
    serviceAccountEmail,
    wifProviderResourceName,
    oidcIssuer,
    oidcAudience,
    expectedSubject,
  };
}

const vercelEnv = process.env.VERCEL_ENV; // 'production' | 'preview' | 'development'
const allowProductionTarget = process.env.BFA_ALLOW_PRODUCTION_TARGET === 'true';
const rawConfiguredProject = (process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || '').trim();

// Zero fallback: mode Production opt-in TIDAK boleh jatuh ke Legacy; mode default tetap Legacy-locked
const targetProject = allowProductionTarget
  ? rawConfiguredProject
  : rawConfiguredProject || LEGACY_PROJECT_ID;
const envMode = allowProductionTarget
  ? 'production'
  : vercelEnv === 'preview'
    ? 'preview'
    : 'legacy';

let adminInitError: string | null = null;
let validatedProdConfig: ValidatedProductionRoutingConfig | null = null;
if (allowProductionTarget) {
  try {
    validatedProdConfig = validateProductionRoutingPrerequisites(process.env);
    initFirebaseAdmin({
      projectId: validatedProdConfig.projectId,
      allowProductionWifTarget: true,
      requireKeylessWif: true,
      serviceAccountId: validatedProdConfig.serviceAccountEmail,
      wifProviderResourceName: validatedProdConfig.wifProviderResourceName,
      oidcIssuer: validatedProdConfig.oidcIssuer,
      oidcAudience: validatedProdConfig.oidcAudience,
      expectedSubject: validatedProdConfig.expectedSubject,
    });
  } catch (adminErr: any) {
    adminInitError = redactWifSecrets(adminErr?.message || 'Gagal menginisialisasi Firebase Admin Production');
    console.warn('[Vercel Catch-All] Firebase Admin Production init notice:', adminInitError);
  }
} else if (targetProject === LOCKED_PRODUCTION_PROJECT_ID) {
  adminInitError = `[PRODUCTION LOCK] Proyek "${LOCKED_PRODUCTION_PROJECT_ID}" dikunci dan dilarang diakses sebelum cutover terverifikasi.`;
} else if (targetProject !== LEGACY_PROJECT_ID) {
  adminInitError = `[TARGET GUARD] Project ID "${targetProject}" ditolak; hanya "${LEGACY_PROJECT_ID}" yang diizinkan pada konfigurasi aktif.`;
} else {
  try {
    initFirebaseAdmin({
      projectId: targetProject,
      serviceAccountId:
        process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
        process.env.FIREBASE_SERVICE_ACCOUNT_ID ||
        process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ||
        LEGACY_SERVICE_ACCOUNT_EMAIL,
    });
  } catch (adminErr: any) {
    adminInitError = redactWifSecrets(adminErr?.message || 'Gagal menginisialisasi Firebase Admin');
    console.warn('[Vercel Catch-All] Firebase Admin init notice:', adminInitError);
  }
}

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  runWithOidcRequestHeaders(req.headers, () => next());
});

let store: FirestoreBackendStore | undefined;
let storeInitError: string | null = adminInitError;
if (!storeInitError) {
  try {
    store =
      allowProductionTarget && validatedProdConfig
        ? new FirestoreBackendStore(validatedProdConfig.projectId, {
            allowProductionWifTarget: true,
            databaseId: validatedProdConfig.databaseId,
            serviceAccountId: validatedProdConfig.serviceAccountEmail,
            wifProviderResourceName: validatedProdConfig.wifProviderResourceName,
            oidcIssuer: validatedProdConfig.oidcIssuer,
            oidcAudience: validatedProdConfig.oidcAudience,
            expectedSubject: validatedProdConfig.expectedSubject,
          })
        : new FirestoreBackendStore(targetProject);
    console.log(`[Vercel Catch-All] Successfully initialized FirestoreBackendStore for ${targetProject} (DB: ${store.databaseId}).`);
  } catch (err: any) {
    storeInitError = redactWifSecrets(err?.message || 'Gagal menginisialisasi FirestoreBackendStore');
    console.error(`[Vercel Catch-All] FATAL: Failed to initialize FirestoreBackendStore for ${targetProject}:`, storeInitError);
  }
}

if (!store) {
  // Safe Fail-Closed: Return structured JSON diagnostic errors when backend store is unconfigured
  app.use('/api/health', (_req, res) => {
    return res.status(503).json({
      status: 'DEGRADED',
      service: 'bfa-hub-trusted-backend',
      environment: envMode,
      projectId: targetProject || 'UNVERIFIED',
      databaseId:
        validatedProdConfig?.databaseId ||
        (targetProject === LEGACY_PROJECT_ID ? LEGACY_DATABASE_ID : 'UNVERIFIED'),
      firebaseAdminInitialized: admin.apps.length > 0,
      firestoreAccessible: false,
      rateLimiterReady: false,
      rateLimiterStatus: 'UNAVAILABLE',
      iamSignBlobStatus: 'NOT_PROVEN',
      checks: {
        store: 'UNAVAILABLE',
        firebaseAdmin: admin.apps.length > 0 ? 'READY' : 'UNAVAILABLE',
        firestore: 'UNAVAILABLE',
        rateLimiter: 'UNAVAILABLE',
        iamSignBlob: 'NOT_PROVEN',
      },
      error: storeInitError,
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api', (_req, res) => {
    return res.status(500).json({
      success: false,
      error: {
        code: 'BACKEND_UNCONFIGURED',
        message: `Layanan backend Firestore belum terkonfigurasi pada ${targetProject}: ${storeInitError}`,
      },
    });
  });

  app.use('/', (_req, res) => {
    return res.status(500).json({
      success: false,
      error: {
        code: 'BACKEND_UNCONFIGURED',
        message: `Layanan backend Firestore belum terkonfigurasi pada ${targetProject}: ${storeInitError}`,
      },
    });
  });
} else {
  const loginRateLimiter = createRateLimiterForRuntime({ scope: 'parent_login' });
  const parentPasswordRateLimiter = createRateLimiterForRuntime({ scope: 'parent_password' });
  const parentSwitchRateLimiter = createRateLimiterForRuntime({ scope: 'parent_switch' });
  const apiRouter = createBackendRouter({
    store,
    env: envMode,
    allowProductionTarget,
    loginRateLimiter,
    parentPasswordRateLimiter,
    parentSwitchRateLimiter,
  });
  app.use('/api', apiRouter);
  app.use('/', apiRouter);
}

// Express Catch-All 404 & Error Handler for Vercel Serverless Function
app.use((_req, res) => {
  return res.status(404).json({
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: 'Endpoint API Vercel tidak ditemukan.',
    },
  });
});

app.use((err: any, _req: any, res: any, _next: any) => {
  const statusCode = err?.statusCode || 500;
  return res.status(statusCode).json({
    success: false,
    error: {
      code: err?.code || 'INTERNAL_ERROR',
      message: redactWifSecrets(err?.message || 'Terjadi kesalahan internal pada Vercel Serverless Function.'),
    },
  });
});

export default app;

