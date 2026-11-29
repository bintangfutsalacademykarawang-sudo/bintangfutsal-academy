/**
 * BFA HUB — PHASE F.2 REMEDIATION VERIFICATION SUITE (F1-R1 s.d. F1-R7)
 * Mode: OFFLINE DETERMINISTIC SECURITY VERIFICATION · ZERO LIVE CLOUD CALLS
 *
 * Memverifikasi penutupan seluruh 7 temuan residual dari audit independen Tahap F.1:
 * - F1-R1: Penolakan VITE_FIREBASE_ENV=emulator pada FirestoreBackendStore & server.ts (Production)
 * - F1-R2: Provenance Keyless WIF pada firebaseAdminInit (tolak external/applicationDefault singleton tanpa auto-delete)
 * - F1-R3: Penolakan VITE_FIREBASE_ENV=emulator pada getWifGoogleAuthForProject & initFirebaseAdmin
 * - F1-R4: /api/health Production wajib FirestoreBackendStore terverifikasi + Admin WIF terverifikasi (tolak mock/Proxy/Object.create)
 * - F1-R5: /api/health Production non-Vercel wajib Upstash Redis + ping() + HMAC >= 32 bytes
 * - F1-R6: vercelWifService lazy Proxy mempertahankan instanceof, prototype, stabilitas referensi method, & binding this
 * - F1-R7: Production Lock & anti-mixing Legacy/Production pada STS, impersonation, signBlob, & VercelWifTokenService
 * - Regresi: Registration Lock, STUDENT_COUNTER_FLOOR_SEQUENCE = 83, Legacy & Emulator lokal tetap utuh
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import express from 'express';
import request from 'supertest';
import admin from 'firebase-admin';
import { applicationDefault } from 'firebase-admin/app';

import {
  FirestoreBackendStore,
  isVerifiedFirestoreBackendStore,
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  EMULATOR_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DATABASE_ID,
  STUDENT_COUNTER_FLOOR_SEQUENCE,
} from '../src/server/firestoreBackendStore';
import {
  InMemoryBackendStore,
  type BackendDataStore,
} from '../src/server/trustedBackendService';
import {
  initFirebaseAdmin,
  getWifGoogleAuthForProject,
  hasVerifiedProductionWifAdminApp,
} from '../src/server/firebaseAdminInit';
import {
  exchangeOidcForGoogleStsToken,
  exchangeOidcForGoogleStsTokenDetailed,
  impersonateServiceAccount,
  impersonateServiceAccountDetailed,
  signCustomTokenWithIam,
} from '../src/server/keylessWifSigner';
import {
  VercelWifTokenService,
  vercelWifService,
  resetLazyVercelWifServiceForTest,
  PRODUCTION_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
  PRODUCTION_OIDC_ISSUER,
  PRODUCTION_OIDC_AUDIENCE,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
  LEGACY_SERVICE_ACCOUNT_EMAIL,
} from '../src/server/vercelWifService';
import { createBackendRouter } from '../src/server/backendRouter';
import { SlidingWindowLoginRateLimiter } from '../src/server/loginRateLimiter';
import {
  DistributedLoginRateLimiter,
  InMemoryRateLimitStore,
  createRateLimiterForRuntime,
} from '../src/server/rateLimitStore';

const LEGACY_WIF_PROVIDER_TEST =
  '//iam.googleapis.com/projects/111111111111/locations/global/workloadIdentityPools/legacy-pool/providers/legacy-vercel';

const MANAGED_ENV_KEYS = [
  'BFA_ALLOW_PRODUCTION_TARGET',
  'BFA_ENABLE_STUDENT_REGISTRATION',
  'FIREBASE_PROJECT_ID',
  'GCLOUD_PROJECT',
  'VITE_FIREBASE_PROJECT_ID',
  'FIRESTORE_DATABASE_ID',
  'FIREBASE_SERVICE_ACCOUNT_EMAIL',
  'FIREBASE_SERVICE_ACCOUNT_ID',
  'GOOGLE_SERVICE_ACCOUNT_EMAIL',
  'GCP_WORKLOAD_IDENTITY_PROVIDER',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_OIDC_ISSUER',
  'VERCEL_OIDC_AUDIENCE',
  'VERCEL_OIDC_EXPECTED_SUB',
  'VERCEL_OIDC_TOKEN',
  'VITE_USE_EMULATOR',
  'VITE_DEV_TARGET',
  'VITE_FIREBASE_ENV',
  'FIRESTORE_EMULATOR_HOST',
  'FIREBASE_AUTH_EMULATOR_HOST',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
  'FIREBASE_PRIVATE_KEY',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'BFA_RATE_LIMIT_HMAC_SECRET',
  'BFA_RATE_LIMIT_BACKEND',
];

const ORIGINAL_ENV: Record<string, string | undefined> = {};
for (const k of MANAGED_ENV_KEYS) {
  ORIGINAL_ENV[k] = process.env[k];
}

async function deleteAllAdminApps(): Promise<void> {
  await Promise.all(admin.apps.map((app) => (app ? app.delete().catch(() => {}) : Promise.resolve())));
}

async function restoreCleanState(): Promise<void> {
  for (const k of MANAGED_ENV_KEYS) {
    if (ORIGINAL_ENV[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = ORIGINAL_ENV[k];
    }
  }
  resetLazyVercelWifServiceForTest();
  await deleteAllAdminApps();
}

function setCompleteProdEnv(): void {
  process.env.FIREBASE_PROJECT_ID = PRODUCTION_PROJECT_ID;
  process.env.FIRESTORE_DATABASE_ID = PRODUCTION_DATABASE_ID;
  process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL = PRODUCTION_SERVICE_ACCOUNT_EMAIL;
  process.env.GCP_WORKLOAD_IDENTITY_PROVIDER = PRODUCTION_WIF_PROVIDER_RESOURCE_NAME;
  process.env.VERCEL_OIDC_ISSUER = PRODUCTION_OIDC_ISSUER;
  process.env.VERCEL_OIDC_AUDIENCE = PRODUCTION_OIDC_AUDIENCE;
  process.env.VERCEL_OIDC_EXPECTED_SUB = PRODUCTION_OIDC_EXPECTED_SUBJECT;
}

function makeFakeJwt(payloadOverrides: Record<string, unknown> = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: PRODUCTION_OIDC_ISSUER,
      aud: PRODUCTION_OIDC_AUDIENCE,
      sub: PRODUCTION_OIDC_EXPECTED_SUBJECT,
      iat: now - 30,
      exp: now + 300,
      environment: 'production',
      ...payloadOverrides,
    })
  ).toString('base64url');
  return `${header}.${payload}.fakesignaturesegment0123456789`;
}

async function runPhaseF2RemediationTests(): Promise<void> {
  let passed = 0;

  async function testCase(name: string, fn: () => Promise<void> | void): Promise<void> {
    await restoreCleanState();
    try {
      await fn();
      passed++;
      console.log(`✅ [PASS] ${name}`);
    } catch (err) {
      console.error(`❌ [FAIL] ${name}`);
      throw err;
    }
  }

  try {
    // ------------------------------------------------------------------
    // F1-R1: VITE_FIREBASE_ENV=emulator pada FirestoreBackendStore & server.ts
    // ------------------------------------------------------------------
    await testCase('F1-R1.1 FirestoreBackendStore menolak VITE_FIREBASE_ENV=emulator pada Production sebelum inisialisasi Admin', async () => {
      setCompleteProdEnv();
      process.env.VITE_FIREBASE_ENV = 'emulator';

      assert.throws(
        () =>
          new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
            allowProductionWifTarget: true,
          }),
        /VITE_FIREBASE_ENV=emulator|Environment emulator/i
      );
      assert.equal(admin.apps.length, 0);
    });

    await testCase('F1-R1.2 server.ts menolak BFA_ALLOW_PRODUCTION_TARGET=true saat VITE_FIREBASE_ENV=emulator aktif', async () => {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'test',
        BFA_ALLOW_PRODUCTION_TARGET: 'true',
        FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
        FIRESTORE_DATABASE_ID: PRODUCTION_DATABASE_ID,
        FIREBASE_SERVICE_ACCOUNT_EMAIL: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        GCP_WORKLOAD_IDENTITY_PROVIDER: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        VERCEL_OIDC_ISSUER: PRODUCTION_OIDC_ISSUER,
        VERCEL_OIDC_AUDIENCE: PRODUCTION_OIDC_AUDIENCE,
        VERCEL_OIDC_EXPECTED_SUB: PRODUCTION_OIDC_EXPECTED_SUBJECT,
        VITE_FIREBASE_ENV: 'emulator',
      };
      delete childEnv.VITE_USE_EMULATOR;
      delete childEnv.VITE_DEV_TARGET;
      delete childEnv.FIRESTORE_EMULATOR_HOST;
      delete childEnv.FIREBASE_AUTH_EMULATOR_HOST;

      const res = spawnSync('npx', ['tsx', 'server.ts'], {
        cwd: process.cwd(),
        env: childEnv,
        encoding: 'utf8',
        timeout: 15000,
      });

      assert.notEqual(res.status, 0, 'server.ts wajib keluar dengan status non-zero saat VITE_FIREBASE_ENV=emulator pada Production');
      const combinedOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
      assert.match(combinedOutput, /VITE_FIREBASE_ENV=emulator/);
    });

    // ------------------------------------------------------------------
    // F1-R2: Provenance Keyless WIF pada firebaseAdminInit.ts
    // ------------------------------------------------------------------
    await testCase('F1-R2.1 Pre-initialized external applicationDefault() singleton ditolak fail-closed tanpa auto-delete', async () => {
      setCompleteProdEnv();
      const adcCred = applicationDefault();
      // Pastikan fixture benar-benar mereplikasi property googleAuth bawaan applicationDefault()
      assert.equal(Object.prototype.hasOwnProperty.call(adcCred, 'googleAuth'), true);

      const externalApp = admin.initializeApp({
        projectId: PRODUCTION_PROJECT_ID,
        credential: adcCred,
      });
      assert.equal(hasVerifiedProductionWifAdminApp(externalApp), false);

      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /provenance Keyless WIF|singleton eksternal|applicationDefault/i
      );

      // Tidak boleh auto-delete atau mengganti singleton eksternal
      assert.equal(admin.apps.length, 1);
      assert.strictEqual(admin.apps[0], externalApp);
      assert.equal(hasVerifiedProductionWifAdminApp(admin.apps[0]), false);
    });

    await testCase('F1-R2.2 Singleton eksternal tanpa provenance & isolasi metadata antar instance Admin App', async () => {
      setCompleteProdEnv();

      // 1. Inisialisasi valid melalui jalur resmi Keyless WIF
      const verifiedApp = initFirebaseAdmin({
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionWifTarget: true,
      });
      assert.equal(hasVerifiedProductionWifAdminApp(verifiedApp), true);

      // 2. Pemanggilan berulang dengan konfigurasi cocok mengembalikan instance terverifikasi yang sama
      const repeatedApp = initFirebaseAdmin({
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionWifTarget: true,
      });
      assert.strictEqual(repeatedApp, verifiedApp);

      // 3. Pemanggilan berulang dengan konfigurasi OIDC/WIF yang tidak cocok ditolak fail-closed
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
            expectedSubject: 'owner:other:project:other:environment:production',
          }),
        /tidak cocok|subject|WIF/i
      );

      // 4. Hapus verifiedApp lalu buat instance eksternal baru dengan projectId Production yang sama
      await verifiedApp.delete();
      const fakeExternalApp = admin.initializeApp({
        projectId: PRODUCTION_PROJECT_ID,
        credential: {
          getAccessToken: async () => ({ access_token: 'fake', expires_in: 3600 }),
        } as any,
      });
      assert.equal(hasVerifiedProductionWifAdminApp(fakeExternalApp), false);

      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /provenance Keyless WIF|singleton eksternal/i
      );
      assert.equal(admin.apps.length, 1);
      assert.strictEqual(admin.apps[0], fakeExternalApp);
    });

    await testCase('F1-R2.3 Singleton Legacy yang sudah ada tidak di-auto-delete saat diminta Production opt-in', async () => {
      const legacyApp = initFirebaseAdmin({ projectId: LEGACY_PROJECT_ID });
      setCompleteProdEnv();

      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /Konflik isolasi project!.*future-wonder-jwh4c.*bfa-hub-production-2026/i
      );
      assert.equal(admin.apps.length, 1);
      assert.strictEqual(admin.apps[0], legacyApp);
    });

    // ------------------------------------------------------------------
    // F1-R3: VITE_FIREBASE_ENV=emulator pada getWifGoogleAuthForProject & initFirebaseAdmin
    // ------------------------------------------------------------------
    await testCase('F1-R3.1 getWifGoogleAuthForProject & initFirebaseAdmin menolak VITE_FIREBASE_ENV=emulator pada Production sebelum initializeApp', async () => {
      setCompleteProdEnv();
      process.env.VITE_FIREBASE_ENV = 'emulator';

      assert.throws(
        () =>
          getWifGoogleAuthForProject(PRODUCTION_PROJECT_ID, PRODUCTION_SERVICE_ACCOUNT_EMAIL, {
            allowProductionWifTarget: true,
            requireKeylessWif: true,
          }),
        /VITE_FIREBASE_ENV=emulator|emulator/i
      );

      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /VITE_FIREBASE_ENV=emulator|emulator/i
      );
      assert.equal(admin.apps.length, 0);
    });

    // ------------------------------------------------------------------
    // F1-R4: /api/health Production store provenance & Admin provenance
    // ------------------------------------------------------------------
    await testCase('F1-R4.1 /api/health Production menolak InMemory, plain mock, Object.create(FirestoreBackendStore.prototype), Proxy(InMemory), & Proxy(FirestoreBackendStore)', async () => {
      setCompleteProdEnv();
      const verifiedProdStore = new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
        allowProductionWifTarget: true,
      });
      let writeAttempts = 0;
      (verifiedProdStore as any).getStudentCounter = async () => 83;
      (verifiedProdStore as any).setStudentCounter = async () => {
        writeAttempts++;
      };

      const mockPongFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ result: 'PONG' }), { status: 200 });
      const validProdRlEnv = {
        UPSTASH_REDIS_REST_URL: 'https://mock-nonvercel-prod.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: 'secret_upstash_token_must_never_leak_f2',
        BFA_RATE_LIMIT_HMAC_SECRET: 'strong_hmac_secret_at_least_32_bytes_long_for_prod_f2',
      };
      const mkReadyLimiter = (scope: 'parent_login' | 'parent_password' | 'parent_switch') =>
        createRateLimiterForRuntime({
          scope,
          env: { ...validProdRlEnv, BFA_RATE_LIMIT_BACKEND: 'redis' },
          fetchImpl: mockPongFetch,
        });

      // 1. Subclass InMemoryBackendStore dengan projectId/databaseId Production palsu
      class SpoofedInMemory extends InMemoryBackendStore {
        public override readonly projectId = PRODUCTION_PROJECT_ID;
        public override readonly databaseId = PRODUCTION_DATABASE_ID;
      }

      // 2. Plain mock object
      const plainMock = {
        projectId: PRODUCTION_PROJECT_ID,
        databaseId: PRODUCTION_DATABASE_ID,
        getStudentCounter: async () => 83,
      } as unknown as BackendDataStore;

      // 3. Object.create(FirestoreBackendStore.prototype) — lolos instanceof, wajib gagal WeakSet provenance
      const protoSpoof = Object.create(FirestoreBackendStore.prototype);
      protoSpoof.projectId = PRODUCTION_PROJECT_ID;
      protoSpoof.databaseId = PRODUCTION_DATABASE_ID;
      protoSpoof.getStudentCounter = async () => 83;
      assert.equal(protoSpoof instanceof FirestoreBackendStore, true);
      assert.equal(isVerifiedFirestoreBackendStore(protoSpoof), false);

      // 4. Proxy membungkus InMemoryBackendStore
      const mem = new InMemoryBackendStore();
      const proxyInMemory = new Proxy(
        {
          projectId: PRODUCTION_PROJECT_ID,
          databaseId: PRODUCTION_DATABASE_ID,
          getStudentCounter: async () => 83,
        } as Record<string, any>,
        {
          get(target, prop) {
            return prop in target ? target[prop as string] : (mem as any)[prop];
          },
        }
      ) as unknown as BackendDataStore;

      // 5. Proxy membungkus FirestoreBackendStore asli — lolos instanceof, wajib gagal WeakSet identity
      const proxyRealStore = new Proxy(verifiedProdStore, {}) as unknown as BackendDataStore;
      assert.equal(proxyRealStore instanceof FirestoreBackendStore, true);
      assert.equal(isVerifiedFirestoreBackendStore(proxyRealStore), false);

      const spoofedStores: Array<[string, BackendDataStore]> = [
        ['InMemoryBackendStore subclass', new SpoofedInMemory()],
        ['plain mock object', plainMock],
        ['Object.create(FirestoreBackendStore.prototype)', protoSpoof],
        ['Proxy(InMemoryBackendStore)', proxyInMemory],
        ['Proxy(FirestoreBackendStore)', proxyRealStore],
      ];

      for (const [label, candidateStore] of spoofedStores) {
        const app = express();
        app.use(
          '/api',
          createBackendRouter({
            store: candidateStore,
            env: 'production',
            allowProductionTarget: true,
            rateLimitEnv: validProdRlEnv,
            loginRateLimiter: mkReadyLimiter('parent_login'),
            parentPasswordRateLimiter: mkReadyLimiter('parent_password'),
            parentSwitchRateLimiter: mkReadyLimiter('parent_switch'),
          })
        );
        const res = await request(app).get('/api/health');
        assert.equal(res.status, 503, `Store palsu (${label}) wajib ditolak 503`);
        assert.equal(res.body.status, 'DEGRADED', `Status untuk ${label} wajib DEGRADED`);
        assert.equal(res.body.checks?.store, 'DEGRADED', `checks.store untuk ${label} wajib DEGRADED`);
        assert.equal(res.body.projectId, 'UNVERIFIED', `projectId untuk ${label} wajib UNVERIFIED`);
        assert.equal(res.body.databaseId, 'UNVERIFIED', `databaseId untuk ${label} wajib UNVERIFIED`);
      }

      // 6. Store asli terverifikasi -> 200 READY, zero writes
      assert.equal(isVerifiedFirestoreBackendStore(verifiedProdStore), true);
      const validApp = express();
      validApp.use(
        '/api',
        createBackendRouter({
          store: verifiedProdStore,
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: validProdRlEnv,
          loginRateLimiter: mkReadyLimiter('parent_login'),
          parentPasswordRateLimiter: mkReadyLimiter('parent_password'),
          parentSwitchRateLimiter: mkReadyLimiter('parent_switch'),
        })
      );
      const okRes = await request(validApp).get('/api/health');
      assert.equal(okRes.status, 200);
      assert.equal(okRes.body.status, 'READY');
      assert.equal(okRes.body.checks?.store, 'READY');
      assert.equal(okRes.body.checks?.firebaseAdmin, 'READY');
      assert.equal(okRes.body.checks?.firestore, 'READY');
      assert.equal(okRes.body.checks?.rateLimiter, 'READY');
      assert.equal(okRes.body.iamSignBlobStatus, 'NOT_PROVEN');
      assert.equal(writeAttempts, 0);

      // 7. Jika Admin App diganti dengan singleton eksternal (non-WIF) -> /health wajib 503 DEGRADED
      await deleteAllAdminApps();
      admin.initializeApp({ projectId: PRODUCTION_PROJECT_ID, credential: applicationDefault() });
      const badAdminRes = await request(validApp).get('/api/health');
      assert.equal(badAdminRes.status, 503);
      assert.equal(badAdminRes.body.firebaseAdminInitialized, false);
      assert.equal(badAdminRes.body.checks?.firebaseAdmin, 'UNAVAILABLE');
    });

    // ------------------------------------------------------------------
    // F1-R5: /api/health Production non-Vercel wajib Upstash Redis + ping() + HMAC
    // ------------------------------------------------------------------
    await testCase('F1-R5.1 /api/health Production non-Vercel menolak default in-memory, SlidingWindow, missing ping, ping fail/error, & missing/weak HMAC', async () => {
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      delete process.env.BFA_RATE_LIMIT_HMAC_SECRET;
      setCompleteProdEnv();

      const realProdStore = new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
        allowProductionWifTarget: true,
      });
      (realProdStore as any).getStudentCounter = async () => 83;

      const strongHmac = '0123456789abcdef0123456789abcdef0123456789abcdef';
      const weakHmac = 'too_short_secret_123';
      const mockPongFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ result: 'PONG' }), { status: 200 });
      const mockFailFetch: typeof fetch = async () =>
        new Response('ERROR', { status: 500 });
      const mockThrowFetch: typeof fetch = async () => {
        throw new Error('ECONNREFUSED');
      };

      const makeUpstashLimiter = (
        scope: 'parent_login' | 'parent_password' | 'parent_switch',
        fetchImpl: typeof fetch
      ) =>
        createRateLimiterForRuntime({
          scope,
          env: {
            BFA_RATE_LIMIT_BACKEND: 'redis',
            UPSTASH_REDIS_REST_URL: 'https://mock-nonvercel-f1r5.upstash.io',
            UPSTASH_REDIS_REST_TOKEN: 'secret_token_f1r5_do_not_leak',
            BFA_RATE_LIMIT_HMAC_SECRET: strongHmac,
          },
          fetchImpl,
        });

      // a. Default non-Vercel tanpa Redis & tanpa HMAC -> 503 DEGRADED
      const defaultApp = express();
      defaultApp.use(
        '/api',
        createBackendRouter({
          store: realProdStore,
          env: 'production',
          allowProductionTarget: true,
        })
      );
      const defaultRes = await request(defaultApp).get('/api/health');
      assert.equal(defaultRes.status, 503);
      assert.equal(defaultRes.body.rateLimiterStatus, 'UNAVAILABLE');
      assert.ok(defaultRes.body.checks?.rateLimiterDiagnosticCodes?.includes('PRODUCTION_REDIS_BACKEND_REQUIRED'));
      assert.ok(defaultRes.body.checks?.rateLimiterDiagnosticCodes?.includes('HMAC_SECRET_MISSING_OR_WEAK'));

      // b. InMemoryRateLimitStore + HMAC valid -> 503 DEGRADED
      const inMemRl = new DistributedLoginRateLimiter({
        scope: 'parent_login',
        store: new InMemoryRateLimitStore(),
      });
      const inMemApp = express();
      inMemApp.use(
        '/api',
        createBackendRouter({
          store: realProdStore,
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: { BFA_RATE_LIMIT_HMAC_SECRET: strongHmac },
          loginRateLimiter: inMemRl,
          parentPasswordRateLimiter: inMemRl,
          parentSwitchRateLimiter: inMemRl,
        })
      );
      const inMemRes = await request(inMemApp).get('/api/health');
      assert.equal(inMemRes.status, 503);
      assert.equal(inMemRes.body.rateLimiterStatus, 'UNAVAILABLE');
      assert.ok(inMemRes.body.checks?.rateLimiterDiagnosticCodes?.includes('PRODUCTION_REDIS_BACKEND_REQUIRED'));

      // c. SlidingWindowLoginRateLimiter + HMAC valid -> 503 DEGRADED
      const slidingRl = new SlidingWindowLoginRateLimiter();
      const slidingApp = express();
      slidingApp.use(
        '/api',
        createBackendRouter({
          store: realProdStore,
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: { BFA_RATE_LIMIT_HMAC_SECRET: strongHmac },
          loginRateLimiter: slidingRl,
          parentPasswordRateLimiter: slidingRl,
          parentSwitchRateLimiter: slidingRl,
        })
      );
      const slidingRes = await request(slidingApp).get('/api/health');
      assert.equal(slidingRes.status, 503);
      assert.equal(slidingRes.body.rateLimiterStatus, 'UNAVAILABLE');
      assert.ok(slidingRes.body.checks?.rateLimiterDiagnosticCodes?.includes('PRODUCTION_REDIS_BACKEND_REQUIRED'));

      // d. Limiter mengaku backendName='upstash-redis' namun tanpa fungsi ping() -> 503 DEGRADED
      const noPingLimiter = {
        backendName: 'upstash-redis',
        checkAndRecordAttempt: async () => ({ allowed: true, retryAfterSeconds: 0 }),
        recordSuccess: async () => {},
        confirmFailure: async () => {},
      } as any;
      const noPingApp = express();
      noPingApp.use(
        '/api',
        createBackendRouter({
          store: realProdStore,
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: { BFA_RATE_LIMIT_HMAC_SECRET: strongHmac },
          loginRateLimiter: noPingLimiter,
          parentPasswordRateLimiter: noPingLimiter,
          parentSwitchRateLimiter: noPingLimiter,
        })
      );
      const noPingRes = await request(noPingApp).get('/api/health');
      assert.equal(noPingRes.status, 503);
      assert.equal(noPingRes.body.rateLimiterStatus, 'UNAVAILABLE');
      assert.ok(noPingRes.body.checks?.rateLimiterDiagnosticCodes?.includes('RATE_LIMITER_PING_UNSUPPORTED'));

      // e. Upstash Redis ping() HTTP 500 -> 503 DEGRADED
      const failPingApp = express();
      failPingApp.use(
        '/api',
        createBackendRouter({
          store: realProdStore,
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: { BFA_RATE_LIMIT_HMAC_SECRET: strongHmac },
          loginRateLimiter: makeUpstashLimiter('parent_login', mockFailFetch),
          parentPasswordRateLimiter: makeUpstashLimiter('parent_password', mockFailFetch),
          parentSwitchRateLimiter: makeUpstashLimiter('parent_switch', mockFailFetch),
        })
      );
      const failPingRes = await request(failPingApp).get('/api/health');
      assert.equal(failPingRes.status, 503);
      assert.equal(failPingRes.body.rateLimiterStatus, 'DEGRADED');
      assert.ok(failPingRes.body.checks?.rateLimiterDiagnosticCodes?.includes('RATE_LIMITER_PING_FAILED'));

      // f. Upstash Redis ping() throw error -> 503 DEGRADED
      const throwPingApp = express();
      throwPingApp.use(
        '/api',
        createBackendRouter({
          store: realProdStore,
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: { BFA_RATE_LIMIT_HMAC_SECRET: strongHmac },
          loginRateLimiter: makeUpstashLimiter('parent_login', mockThrowFetch),
          parentPasswordRateLimiter: makeUpstashLimiter('parent_password', mockThrowFetch),
          parentSwitchRateLimiter: makeUpstashLimiter('parent_switch', mockThrowFetch),
        })
      );
      const throwPingRes = await request(throwPingApp).get('/api/health');
      assert.equal(throwPingRes.status, 503);
      assert.equal(throwPingRes.body.rateLimiterStatus, 'DEGRADED');

      // g. Upstash Redis PONG tetapi HMAC secret lemah (< 32 bytes) -> 503 DEGRADED tanpa bocor rahasia
      const weakHmacApp = express();
      weakHmacApp.use(
        '/api',
        createBackendRouter({
          store: realProdStore,
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: { BFA_RATE_LIMIT_HMAC_SECRET: weakHmac },
          loginRateLimiter: makeUpstashLimiter('parent_login', mockPongFetch),
          parentPasswordRateLimiter: makeUpstashLimiter('parent_password', mockPongFetch),
          parentSwitchRateLimiter: makeUpstashLimiter('parent_switch', mockPongFetch),
        })
      );
      const weakHmacRes = await request(weakHmacApp).get('/api/health');
      assert.equal(weakHmacRes.status, 503);
      assert.equal(weakHmacRes.body.rateLimiterStatus, 'UNAVAILABLE');
      assert.ok(weakHmacRes.body.checks?.rateLimiterDiagnosticCodes?.includes('HMAC_SECRET_MISSING_OR_WEAK'));
      assert.equal(JSON.stringify(weakHmacRes.body).includes(weakHmac), false);

      // h. Non-Vercel Production lengkap (Upstash PONG + HMAC >= 32 bytes) -> 200 READY + zero secret leak
      const readyNonVercelApp = express();
      readyNonVercelApp.use(
        '/api',
        createBackendRouter({
          store: realProdStore,
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: { BFA_RATE_LIMIT_HMAC_SECRET: strongHmac },
          loginRateLimiter: makeUpstashLimiter('parent_login', mockPongFetch),
          parentPasswordRateLimiter: makeUpstashLimiter('parent_password', mockPongFetch),
          parentSwitchRateLimiter: makeUpstashLimiter('parent_switch', mockPongFetch),
        })
      );
      const readyRes = await request(readyNonVercelApp).get('/api/health');
      assert.equal(readyRes.status, 200);
      assert.equal(readyRes.body.status, 'READY');
      assert.equal(readyRes.body.rateLimiterReady, true);
      assert.equal(readyRes.body.iamSignBlobStatus, 'NOT_PROVEN');
      const bodyStr = JSON.stringify(readyRes.body);
      assert.equal(bodyStr.includes(strongHmac), false);
      assert.equal(bodyStr.includes('secret_token_f1r5_do_not_leak'), false);
      assert.equal(bodyStr.includes('mock-nonvercel-f1r5.upstash.io'), false);
    });

    // ------------------------------------------------------------------
    // F1-R6: vercelWifService lazy Proxy instanceof, prototype, & method identity
    // ------------------------------------------------------------------
    await testCase('F1-R6.1 vercelWifService mendukung instanceof, Object.getPrototypeOf, stabilitas referensi method, binding this, & lazy construction', async () => {
      resetLazyVercelWifServiceForTest();
      // Pasang env Production tidak lengkap yang akan melempar error jika diinstansiasi secara eager
      process.env.BFA_ALLOW_PRODUCTION_TARGET = 'true';
      process.env.FIREBASE_PROJECT_ID = PRODUCTION_PROJECT_ID;
      delete process.env.GCP_WORKLOAD_IDENTITY_PROVIDER;

      // Cek instanceof & prototype TIDAK boleh memicu konstruksi eager
      assert.equal(vercelWifService instanceof VercelWifTokenService, true);
      assert.equal(Object.getPrototypeOf(vercelWifService), VercelWifTokenService.prototype);

      // Pulihkan ke env Legacy bersih + nilai audience/provider uji agar instansiasi lazy membaca state `this` nyata
      delete process.env.BFA_ALLOW_PRODUCTION_TARGET;
      delete process.env.FIREBASE_PROJECT_ID;
      process.env.VERCEL_OIDC_AUDIENCE = 'https://vercel.com/legacy-proxy-test';
      process.env.GCP_WORKLOAD_IDENTITY_PROVIDER =
        '//iam.googleapis.com/projects/111111111111/locations/global/workloadIdentityPools/legacy/providers/vercel';
      resetLazyVercelWifServiceForTest();

      const fn1 = vercelWifService.isWifConfigured;
      const fn2 = vercelWifService.isWifConfigured;
      assert.strictEqual(fn1, fn2, 'Referensi method pada vercelWifService Proxy wajib stabil');

      // Destructured method call tetap mempertahankan binding `this`
      const { isWifConfigured, getConfiguredOidcAudience, isVercelOidcEnvironmentAvailable } = vercelWifService;
      assert.equal(isWifConfigured(), true);
      assert.equal(getConfiguredOidcAudience(), 'https://vercel.com/legacy-proxy-test');
      assert.equal(isVercelOidcEnvironmentAvailable(), false);

      delete process.env.VERCEL_OIDC_AUDIENCE;
      delete process.env.GCP_WORKLOAD_IDENTITY_PROVIDER;

      // Setelah reset, referensi method baru berasal dari instance baru tanpa mengotori konfigurasi
      resetLazyVercelWifServiceForTest();
      const fnAfterReset = vercelWifService.isWifConfigured;
      assert.notStrictEqual(fn1, fnAfterReset);
      assert.equal(vercelWifService instanceof VercelWifTokenService, true);
    });

    // ------------------------------------------------------------------
    // F1-R7: Production Lock & anti-mixing pada STS, impersonation, signBlob, & VercelWifTokenService
    // ------------------------------------------------------------------
    await testCase('F1-R7.1 Helper STS / impersonation / signBlob menolak identitas Production tanpa allowProductionTarget=true & menolak campuran Legacy/Production', async () => {
      const fakeJwt = makeFakeJwt();
      let fetchCalled = 0;
      const neverCalledFetch: typeof fetch = async () => {
        fetchCalled++;
        return new Response(JSON.stringify({ access_token: 'should_not_run' }), { status: 200 });
      };

      // 1. STS tanpa allowProductionTarget=true -> ditolak
      await assert.rejects(
        () =>
          exchangeOidcForGoogleStsToken({
            oidcToken: fakeJwt,
            wifAudience: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            fetchFn: neverCalledFetch,
          }),
        /PRODUCTION LOCK|allowProductionTarget/i
      );
      await assert.rejects(
        () =>
          exchangeOidcForGoogleStsTokenDetailed({
            oidcToken: fakeJwt,
            wifAudience: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            fetchFn: neverCalledFetch,
          }),
        /PRODUCTION LOCK|allowProductionTarget/i
      );

      // 2. Impersonation tanpa allowProductionTarget=true -> ditolak
      await assert.rejects(
        () =>
          impersonateServiceAccount({
            stsAccessToken: 'ya29.fake-sts',
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            fetchFn: neverCalledFetch,
          }),
        /PRODUCTION LOCK|allowProductionTarget/i
      );
      await assert.rejects(
        () =>
          impersonateServiceAccountDetailed({
            stsAccessToken: 'ya29.fake-sts',
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            fetchFn: neverCalledFetch,
          }),
        /PRODUCTION LOCK|allowProductionTarget/i
      );

      // 3. signCustomTokenWithIam tanpa allowProductionTarget=true -> ditolak
      await assert.rejects(
        () =>
          signCustomTokenWithIam({
            saAccessToken: 'ya29.fake-sa',
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            unsignedToken: 'eyJhbGciOiJSUzI1NiJ9.eyJ1aWQiOiJwYXJlbnQtdWlkLTEifQ',
            fetchFn: neverCalledFetch,
          }),
        /PRODUCTION LOCK|allowProductionTarget/i
      );

      // 4. Campuran Legacy/Production wajib ditolak pada semua helper
      await assert.rejects(
        () =>
          exchangeOidcForGoogleStsToken({
            oidcToken: fakeJwt,
            wifAudience: LEGACY_WIF_PROVIDER_TEST,
            allowProductionTarget: true,
            oidcIssuer: PRODUCTION_OIDC_ISSUER,
            oidcAudience: PRODUCTION_OIDC_AUDIENCE,
            expectedSubject: PRODUCTION_OIDC_EXPECTED_SUBJECT,
            fetchFn: neverCalledFetch,
          }),
        /campuran|Production|WIF/i
      );
      await assert.rejects(
        () =>
          exchangeOidcForGoogleStsToken({
            oidcToken: fakeJwt,
            wifAudience: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
            allowProductionTarget: true,
            oidcIssuer: PRODUCTION_OIDC_ISSUER,
            oidcAudience: PRODUCTION_OIDC_AUDIENCE,
            expectedSubject: PRODUCTION_OIDC_EXPECTED_SUBJECT,
            fetchFn: neverCalledFetch,
          }),
        /campuran|Production|Service Account/i
      );
      await assert.rejects(
        () =>
          impersonateServiceAccount({
            stsAccessToken: 'ya29.fake-sts',
            serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
            allowProductionTarget: true,
            fetchFn: neverCalledFetch,
          }),
        /campuran|Production|Service Account/i
      );
      await assert.rejects(
        () =>
          impersonateServiceAccount({
            stsAccessToken: 'ya29.fake-sts',
            serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            fetchFn: neverCalledFetch,
          }),
        /PRODUCTION LOCK|campuran/i
      );
      await assert.rejects(
        () =>
          signCustomTokenWithIam({
            saAccessToken: 'ya29.fake-sa',
            serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
            allowProductionTarget: true,
            fetchFn: neverCalledFetch,
            unsignedToken: 'eyJhbGciOiJSUzI1NiJ9.eyJ1aWQiOiJwYXJlbnQtdWlkLTEifQ',
          }),
        /campuran|Production|Service Account/i
      );

      assert.equal(fetchCalled, 0, 'Fetch STS/IAM tidak boleh dipanggil saat guard Production Lock/anti-mixing menolak');
    });

    await testCase('F1-R7.2 VercelWifTokenService menolak eskalasi/campuran Legacy-Production & mempertahankan jalur Legacy valid', async () => {
      const fakeJwt = makeFakeJwt();
      const legacyService = new VercelWifTokenService({
        projectId: LEGACY_PROJECT_ID,
        serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
        wifProviderResourceName: LEGACY_WIF_PROVIDER_TEST,
        allowProductionTarget: false,
      });

      // Instance Legacy tidak boleh memakai Production WIF provider / Production SA / allowProductionTarget override
      await assert.rejects(
        () =>
          legacyService.getGoogleStsAccessToken({
            oidcToken: fakeJwt,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          }),
        /Proyek, Service Account, atau WIF Provider Produksi.*PRODUCTION LOCK/i
      );
      assert.throws(
        () =>
          legacyService.createWifGoogleAuth({
            projectId: LEGACY_PROJECT_ID,
            serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          }),
        /Proyek, Service Account, atau WIF Provider Produksi.*PRODUCTION LOCK/i
      );
      assert.throws(
        () =>
          legacyService.createWifGoogleAuth({
            projectId: PRODUCTION_PROJECT_ID,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            allowProductionTarget: true,
          }),
        /Instance non-Production tidak boleh dinaikkan ke mode Production.*PRODUCTION LOCK/i
      );
      await assert.rejects(
        () =>
          legacyService.getImpersonatedServiceAccountToken({
            oidcToken: fakeJwt,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          }),
        /Proyek, Service Account, atau WIF Provider Produksi.*PRODUCTION LOCK/i
      );

      // Instance Production tidak boleh dicampur dengan Legacy SA atau Legacy WIF provider
      const prodService = new VercelWifTokenService({
        projectId: PRODUCTION_PROJECT_ID,
        serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        oidcIssuer: PRODUCTION_OIDC_ISSUER,
        oidcAudience: PRODUCTION_OIDC_AUDIENCE,
        expectedSubject: PRODUCTION_OIDC_EXPECTED_SUBJECT,
        allowProductionTarget: true,
      });
      await assert.rejects(
        () =>
          prodService.getGoogleStsAccessToken({
            oidcToken: fakeJwt,
            wifProviderResourceName: LEGACY_WIF_PROVIDER_TEST,
          }),
        /Destination Target Guard.*WIF Provider Resource Name.*tidak cocok dengan provider Production/i
      );
      await assert.rejects(
        () =>
          prodService.getImpersonatedServiceAccountToken({
            oidcToken: fakeJwt,
            serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
          }),
        /Destination Target Guard.*Service Account Destination.*tidak cocok/i
      );

      // Jalur Legacy valid tetap bekerja mulus
      const legacyAuth = legacyService.createWifGoogleAuth({
        projectId: LEGACY_PROJECT_ID,
        serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
        wifProviderResourceName: LEGACY_WIF_PROVIDER_TEST,
      });
      assert.ok(legacyAuth);
      const stsOk = await exchangeOidcForGoogleStsToken({
        oidcToken: makeFakeJwt({
          iss: 'https://oidc.vercel.com/legacy',
          aud: 'https://vercel.com/legacy',
          sub: 'owner:legacy:project:bfa:environment:production',
        }),
        wifAudience: LEGACY_WIF_PROVIDER_TEST,
        fetchFn: async () =>
          new Response(JSON.stringify({ access_token: 'ya29.legacy-sts-ok', expires_in: 3600 }), {
            status: 200,
          }),
      });
      assert.equal(stsOk, 'ya29.legacy-sts-ok');
    });

    // ------------------------------------------------------------------
    // Regresi Section E: Registration Lock, Floor 83, Legacy & Emulator lokal
    // ------------------------------------------------------------------
    await testCase('REG-01 Registration Lock aktif, STUDENT_COUNTER_FLOOR_SEQUENCE=83, Legacy /health & local emulator tetap bekerja', async () => {
      assert.equal(STUDENT_COUNTER_FLOOR_SEQUENCE, 83);

      // Legacy /health tetap 200 READY di lokal tanpa memerlukan Production Redis/HMAC
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      const legacyApp = express();
      legacyApp.use('/api', createBackendRouter({ env: 'legacy' }));
      const healthRes = await request(legacyApp).get('/api/health');
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.body.status, 'READY');

      // Registration Lock tetap menolak 503 REGISTRATION_DISABLED
      const regRes = await request(legacyApp).post('/api/students/register').send({
        name: 'Calon Siswa Test',
        whatsapp: '081234567890',
        birthDate: '2014-05-10',
      });
      assert.equal(regRes.status, 503);
      assert.equal(regRes.body?.error?.code, 'REGISTRATION_DISABLED');

      // Mode Emulator lokal (VITE_FIREBASE_ENV=emulator + FIRESTORE_EMULATOR_HOST) tetap berfungsi
      process.env.VITE_FIREBASE_ENV = 'emulator';
      process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
      const emuApp = initFirebaseAdmin({ projectId: EMULATOR_PROJECT_ID });
      assert.equal(emuApp.options?.projectId, EMULATOR_PROJECT_ID);
      const emuStore = new FirestoreBackendStore(EMULATOR_PROJECT_ID);
      assert.equal(emuStore.projectId, EMULATOR_PROJECT_ID);
      assert.equal(isVerifiedFirestoreBackendStore(emuStore), true);
    });

    console.log(`\n🎉 PHASE F.2 REMEDIATION SUITE SELESAI: ${passed} LULUS.`);
  } finally {
    await restoreCleanState();
  }
}

runPhaseF2RemediationTests().catch((err) => {
  console.error('Fatal Phase F.2 Remediation Test Error:', err);
  process.exit(1);
});
