/**
 * BFA HUB — PRODUCTION SERVER ENTRYPOINT (EXPRESS + VITE / STATIC)
 * Mode: STAGING & PRODUCTION READY · CLOUD RUN COMPATIBLE · FIRESTORE BACKEND STORE WIRING
 */

import express from 'express';
import { createServer as createViteServer } from 'vite';
import admin from 'firebase-admin';
import { createBackendRouter } from './src/server/backendRouter';
import { createRateLimiterForRuntime } from './src/server/rateLimitStore';
import {
  FirestoreBackendStore,
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  EMULATOR_PROJECT_ID,
  LOCKED_PRODUCTION_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DATABASE_ID,
} from './src/server/firestoreBackendStore';
import { initFirebaseAdmin } from './src/server/firebaseAdminInit';
import {
  PRODUCTION_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
  PRODUCTION_OIDC_ISSUER,
  PRODUCTION_OIDC_AUDIENCE,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
  assertValidDestinationWifTarget,
} from './src/server/vercelWifService';
import { runWithOidcRequestHeaders, redactWifSecrets } from './src/server/keylessWifSigner';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const serveStaticBuild = process.env.NODE_ENV === 'production';
  const isExplicitEmulator =
    process.argv.includes('--emulator') ||
    process.env.VITE_DEV_TARGET === 'emulator' ||
    process.env.VITE_USE_EMULATOR === 'true';
  const hasEmulatorHostEnv = Boolean(
    process.env.FIRESTORE_EMULATOR_HOST ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST
  );

  const allowProductionTarget = process.env.BFA_ALLOW_PRODUCTION_TARGET === 'true';
  const configuredProject = allowProductionTarget
    ? (process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || '').trim()
    : (
        process.env.FIREBASE_PROJECT_ID ||
        process.env.GCLOUD_PROJECT ||
        process.env.VITE_FIREBASE_PROJECT_ID ||
        ''
      ).trim();

  let validatedProdEnv:
    | {
        databaseId: string;
        wifProviderResourceName: string;
        serviceAccountEmail: string;
        expectedSubject: string;
        oidcIssuer: string;
        oidcAudience: string;
      }
    | null = null;

  if (allowProductionTarget) {
    if (process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined) {
      const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
      if (vercelEnv !== 'production') {
        throw new Error(
          `[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true pada Vercel mewajibkan VERCEL_ENV="production" (diterima: "${vercelEnv || '<kosong>'}").`
        );
      }
    }
    if (isExplicitEmulator || hasEmulatorHostEnv || process.env.VITE_FIREBASE_ENV === 'emulator') {
      throw new Error(
        '[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true tidak boleh digabungkan dengan mode/env emulator (VITE_USE_EMULATOR / VITE_DEV_TARGET / VITE_FIREBASE_ENV=emulator / FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST).'
      );
    }
    if (configuredProject !== PRODUCTION_PROJECT_ID) {
      throw new Error(
        `[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true mewajibkan FIREBASE_PROJECT_ID="${PRODUCTION_PROJECT_ID}" (diterima: "${configuredProject || '<kosong>'}"). Fallback ke Legacy ditolak.`
      );
    }
    const wifProviderResourceName = (process.env.GCP_WORKLOAD_IDENTITY_PROVIDER || '').trim();
    if (!wifProviderResourceName) {
      throw new Error(
        `[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true mewajibkan GCP_WORKLOAD_IDENTITY_PROVIDER ("${PRODUCTION_WIF_PROVIDER_RESOURCE_NAME}"). Fallback applicationDefault() ditolak.`
      );
    }
    const serviceAccountEmail = (
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
      process.env.FIREBASE_SERVICE_ACCOUNT_ID ||
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ||
      ''
    ).trim();
    if (!serviceAccountEmail) {
      throw new Error(
        `[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true mewajibkan FIREBASE_SERVICE_ACCOUNT_EMAIL ("${PRODUCTION_SERVICE_ACCOUNT_EMAIL}").`
      );
    }
    const databaseId = (process.env.FIRESTORE_DATABASE_ID || '').trim();
    if (!databaseId) {
      throw new Error(
        `[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true mewajibkan FIRESTORE_DATABASE_ID ("${PRODUCTION_DATABASE_ID}").`
      );
    }
    const oidcIssuer = (process.env.VERCEL_OIDC_ISSUER || '').trim();
    if (oidcIssuer !== PRODUCTION_OIDC_ISSUER) {
      throw new Error(
        `[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true mewajibkan VERCEL_OIDC_ISSUER eksplisit "${PRODUCTION_OIDC_ISSUER}" (diterima: "${oidcIssuer || '<kosong>'}").`
      );
    }
    const oidcAudience = (process.env.VERCEL_OIDC_AUDIENCE || '').trim();
    if (oidcAudience !== PRODUCTION_OIDC_AUDIENCE) {
      throw new Error(
        `[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true mewajibkan VERCEL_OIDC_AUDIENCE eksplisit "${PRODUCTION_OIDC_AUDIENCE}" (diterima: "${oidcAudience || '<kosong>'}").`
      );
    }
    const expectedSubject = (process.env.VERCEL_OIDC_EXPECTED_SUB || '').trim();
    if (!expectedSubject) {
      throw new Error(
        `[BFA HUB Server] FATAL: BFA_ALLOW_PRODUCTION_TARGET=true mewajibkan VERCEL_OIDC_EXPECTED_SUB ("${PRODUCTION_OIDC_EXPECTED_SUBJECT}").`
      );
    }

    assertValidDestinationWifTarget({
      projectId: PRODUCTION_PROJECT_ID,
      databaseId,
      serviceAccountEmail,
      wifProviderResourceName,
      expectedSubject,
    });

    validatedProdEnv = {
      databaseId,
      wifProviderResourceName,
      serviceAccountEmail,
      expectedSubject,
      oidcIssuer,
      oidcAudience,
    };
  } else if (configuredProject === LOCKED_PRODUCTION_PROJECT_ID) {
    throw new Error(
      `[BFA HUB Server] FATAL: Proyek Produksi "${LOCKED_PRODUCTION_PROJECT_ID}" dikunci (PRODUCTION LOCK) dan dilarang digunakan.`
    );
  }

  // Local server may use the emulator explicitly; cloud Production requires the full WIF opt-in.
  // Legacy is intentionally not a default runtime target while source-project recovery is pending.
  const targetProject = allowProductionTarget
    ? PRODUCTION_PROJECT_ID
    : isExplicitEmulator
      ? EMULATOR_PROJECT_ID
      : 'UNVERIFIED';
  const envMode = allowProductionTarget
    ? 'production'
    : isExplicitEmulator
      ? 'emulator'
      : 'unconfigured';


  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    runWithOidcRequestHeaders(req.headers, () => next());
  });

  let store: FirestoreBackendStore | undefined;
  let storeInitError: string | null = null;
  try {
    if (allowProductionTarget && validatedProdEnv) {
      initFirebaseAdmin({
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionWifTarget: true,
        requireKeylessWif: true,
        serviceAccountId: validatedProdEnv.serviceAccountEmail,
        wifProviderResourceName: validatedProdEnv.wifProviderResourceName,
        oidcIssuer: validatedProdEnv.oidcIssuer,
        oidcAudience: validatedProdEnv.oidcAudience,
        expectedSubject: validatedProdEnv.expectedSubject,
      });
      store = new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
        allowProductionWifTarget: true,
        databaseId: validatedProdEnv.databaseId,
        serviceAccountId: validatedProdEnv.serviceAccountEmail,
        wifProviderResourceName: validatedProdEnv.wifProviderResourceName,
        oidcIssuer: validatedProdEnv.oidcIssuer,
        oidcAudience: validatedProdEnv.oidcAudience,
        expectedSubject: validatedProdEnv.expectedSubject,
      });
    } else if (isExplicitEmulator) {
      initFirebaseAdmin({ projectId: EMULATOR_PROJECT_ID });
      store = new FirestoreBackendStore(EMULATOR_PROJECT_ID);
    } else {
      throw new Error(
        '[TARGET GUARD] Server backend dinonaktifkan secara fail-closed: gunakan emulator lokal eksplisit atau konfigurasi lengkap WIF Production. Tidak ada fallback ke Firebase Legacy.'
      );
    }
    console.log(`[BFA HUB Server] Berhasil menginisialisasi FirestoreBackendStore untuk ${targetProject} (DB: ${store.databaseId}).`);
  } catch (err: any) {
    storeInitError = redactWifSecrets(err?.message || 'Gagal menghubungkan ke Firestore Repository');
    console.warn(`[BFA HUB Server] FirestoreBackendStore degraded (${targetProject}):`, storeInitError);
  }

  if (store) {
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
  } else {
    app.get('/api/health', (_req, res) => {
      return res.status(503).json({
        status: 'DEGRADED',
        service: 'bfa-hub-trusted-backend',
        environment: envMode,
        projectId: targetProject || 'UNVERIFIED',
        databaseId: allowProductionTarget
          ? (validatedProdEnv?.databaseId || 'UNVERIFIED')
          : isExplicitEmulator
            ? '(default)'
            : LEGACY_DATABASE_ID,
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
          message: `Layanan backend Firestore belum siap pada ${targetProject}: ${storeInitError}`,
        },
      });
    });
  }

  const port = Number(process.env.PORT) || 3000;

  const distPath = path.resolve(__dirname, 'dist');
  const indexHtmlPath = path.resolve(distPath, 'index.html');

  if (serveStaticBuild) {
    // Static Build Mode (Fail-Fast): Require pre-built dist/index.html; do NOT run vite build at runtime
    if (!fs.existsSync(indexHtmlPath)) {
      throw new Error(
        `[BFA HUB Server] FATAL (FAIL-FAST): Production build artifact "${indexHtmlPath}" tidak ditemukan. Jalankan "npm run build" sebelum memulai server.`
      );
    }
    app.use(express.static(distPath));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) {
        return next();
      }
      res.sendFile(indexHtmlPath);
    });
  } else {
    // Development / Preview Mode: Use Vite dev server middleware without requiring dist/index.html
    console.log('[BFA HUB Server] Development/Preview Mode: Menginisialisasi Vite dev server middleware...');
    try {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } catch (viteErr: any) {
      console.error('[BFA HUB Server] Gagal menginisialisasi Vite dev middleware:', viteErr?.message);
    }
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`[BFA HUB Server] Running on http://0.0.0.0:${port} (Production mode: ${serveStaticBuild})`);
  });
}

startServer().catch(err => {
  console.error('Failed to start BFA HUB server:', err);
  process.exit(1);
});
