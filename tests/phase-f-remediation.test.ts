/**
 * BFA HUB — PHASE F REMEDIATION VERIFICATION SUITE (F-01 s.d. F-06)
 * Mode: OFFLINE DETERMINISTIC SECURITY VERIFICATION · ZERO LIVE CLOUD CALLS
 *
 * Memverifikasi penutupan seluruh temuan audit independen Tahap F:
 * - F-01: FirestoreBackendStore (zero constant fallback, explicit Production prerequisites)
 * - F-02: TrustedBackendService (store.projectId wajib, zero non-WIF/customTokenSigner/synthetic bypass)
 * - F-03: firebaseAdminInit (tolak customConfig.credential, VERCEL_ENV guard, VITE_DEV_TARGET=emulator)
 * - F-04: /api/health truthful readiness (reject InMemory on Prod, Admin init, Firestore, Rate Limiter, iamSignBlob NOT_PROVEN)
 * - F-05: Lazy VercelWifTokenService initialization (zero import-time crash)
 * - F-06: Signer & WIF policy consistency (explicit issuer/audience/subject, Production Lock pada generateFirebaseCustomTokenKeyless)
 */

import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import admin from 'firebase-admin';

import {
  FirestoreBackendStore,
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DATABASE_ID,
  STUDENT_COUNTER_FLOOR_SEQUENCE,
} from '../src/server/firestoreBackendStore';
import {
  TrustedBackendService,
  InMemoryBackendStore,
  BackendDataStore,
} from '../src/server/trustedBackendService';
import {
  initFirebaseAdmin,
  getWifGoogleAuthForProject,
} from '../src/server/firebaseAdminInit';
import {
  generateFirebaseCustomTokenKeyless,
  resolveEffectiveOidcValidationPolicy,
  OidcValidationError,
} from '../src/server/keylessWifSigner';
import {
  VercelWifTokenService,
  vercelWifService,
  getVercelWifService,
  resetLazyVercelWifServiceForTest,
  PRODUCTION_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
  PRODUCTION_OIDC_ISSUER,
  PRODUCTION_OIDC_AUDIENCE,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
  LEGACY_SERVICE_ACCOUNT_EMAIL,
} from '../src/server/vercelWifService';
import { createBackendRouter } from '../src/server/backendRouter';
import {
  FailClosedUnconfiguredRateLimiter,
  DistributedLoginRateLimiter,
  InMemoryRateLimitStore,
  createRateLimiterForRuntime,
} from '../src/server/rateLimitStore';

function b64url(obj: Record<string, any>): string {
  return Buffer.from(JSON.stringify(obj), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeMockOidcJwt(overrides: Record<string, any> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: 'kid-phase-f' };
  const payload = {
    iss: PRODUCTION_OIDC_ISSUER,
    aud: PRODUCTION_OIDC_AUDIENCE,
    sub: PRODUCTION_OIDC_EXPECTED_SUBJECT,
    environment: 'production',
    iat: now - 5,
    exp: now + 300,
    ...overrides,
  };
  return `${b64url(header)}.${b64url(payload)}.mock_sig_phase_f`;
}

function createSampleStudent(id = 'BFA-001') {
  return {
    id,
    name: 'Azzam',
    nickname: 'Azzam',
    birthPlace: 'Karawang',
    birthDate: '2016-05-01',
    gender: 'L' as const,
    parentName: 'Pak Budi',
    phone: '081234567890',
    classGroupId: 'U10',
    status: 'Aktif' as const,
    joinedDate: '2026-01-01',
    position: 'Anchor' as const,
    jerseyNumber: 7,
    avatar: '',
    documents: {},
    registrationStatus: 'DISETUJUI' as const,
  };
}

async function runPhaseFRemediationTests() {
  const originalEnv = { ...process.env };
  let passed = 0;

  async function restoreCleanState() {
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
    for (const key of [
      'VERCEL',
      'VERCEL_ENV',
      'VERCEL_OIDC_TOKEN',
      'VERCEL_OIDC_ISSUER',
      'VERCEL_OIDC_AUDIENCE',
      'VERCEL_OIDC_EXPECTED_SUB',
      'BFA_ALLOW_PRODUCTION_TARGET',
      'BFA_ENABLE_STUDENT_REGISTRATION',
      'FIREBASE_PROJECT_ID',
      'GCLOUD_PROJECT',
      'FIRESTORE_DATABASE_ID',
      'GCP_WORKLOAD_IDENTITY_PROVIDER',
      'FIREBASE_SERVICE_ACCOUNT_EMAIL',
      'FIREBASE_SERVICE_ACCOUNT_ID',
      'GOOGLE_SERVICE_ACCOUNT_EMAIL',
      'VITE_USE_EMULATOR',
      'VITE_DEV_TARGET',
      'VITE_FIREBASE_ENV',
      'FIRESTORE_EMULATOR_HOST',
      'FIREBASE_AUTH_EMULATOR_HOST',
      'UPSTASH_REDIS_REST_URL',
      'UPSTASH_REDIS_REST_TOKEN',
      'BFA_RATE_LIMIT_HMAC_SECRET',
      'BFA_RATE_LIMIT_BACKEND',
    ]) {
      delete process.env[key];
    }
    process.env.NODE_ENV = 'test';
    resetLazyVercelWifServiceForTest();
    while (admin.apps.length > 0) {
      await admin.apps[0]!.delete().catch(() => {});
    }
  }

  function setCompleteProdEnv() {
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.BFA_ALLOW_PRODUCTION_TARGET = 'true';
    process.env.FIREBASE_PROJECT_ID = PRODUCTION_PROJECT_ID;
    process.env.FIRESTORE_DATABASE_ID = PRODUCTION_DATABASE_ID;
    process.env.GCP_WORKLOAD_IDENTITY_PROVIDER = PRODUCTION_WIF_PROVIDER_RESOURCE_NAME;
    process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL = PRODUCTION_SERVICE_ACCOUNT_EMAIL;
    process.env.VERCEL_OIDC_ISSUER = PRODUCTION_OIDC_ISSUER;
    process.env.VERCEL_OIDC_AUDIENCE = PRODUCTION_OIDC_AUDIENCE;
    process.env.VERCEL_OIDC_EXPECTED_SUB = PRODUCTION_OIDC_EXPECTED_SUBJECT;
  }

  async function testCase(name: string, fn: () => Promise<void> | void) {
    try {
      await restoreCleanState();
      await fn();
      console.log(`✓ PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`✗ FAIL: ${name}`);
      throw err;
    }
  }

  console.log('======================================================================');
  console.log('BFA HUB — PHASE F REMEDIATION SUITE (F-01 s.d. F-06)');
  console.log('======================================================================\n');

  try {
    // ------------------------------------------------------------------
    // F-01: FirestoreBackendStore direct instantiation & zero constant fallback
    // ------------------------------------------------------------------
    await testCase('F-01.1 FirestoreBackendStore Production env lengkap lolos inisialisasi dan menjaga Registration Lock & counter floor 83', () => {
      setCompleteProdEnv();
      const store = new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
        allowProductionWifTarget: true,
      });
      assert.equal(store.projectId, PRODUCTION_PROJECT_ID);
      assert.equal(store.databaseId, PRODUCTION_DATABASE_ID);
      assert.equal(admin.apps.length, 1);
      assert.equal(admin.apps[0]!.options.projectId, PRODUCTION_PROJECT_ID);
      assert.equal(STUDENT_COUNTER_FLOOR_SEQUENCE, 83);
    });

    await testCase('F-01.2 FirestoreBackendStore Production menolak DB ID kosong, SA kosong, WIF kosong, Subject kosong, Issuer/Audience kosong, dan DB Legacy', async () => {
      const missingCases: Array<{ envKey: string; label: string }> = [
        { envKey: 'FIRESTORE_DATABASE_ID', label: 'Database ID kosong' },
        { envKey: 'FIREBASE_SERVICE_ACCOUNT_EMAIL', label: 'Service Account kosong' },
        { envKey: 'GCP_WORKLOAD_IDENTITY_PROVIDER', label: 'WIF provider kosong' },
        { envKey: 'VERCEL_OIDC_EXPECTED_SUB', label: 'Expected subject kosong' },
        { envKey: 'VERCEL_OIDC_ISSUER', label: 'OIDC issuer kosong' },
        { envKey: 'VERCEL_OIDC_AUDIENCE', label: 'OIDC audience kosong' },
      ];

      for (const c of missingCases) {
        await restoreCleanState();
        setCompleteProdEnv();
        delete process.env[c.envKey];

        assert.throws(
          () =>
            new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
              allowProductionWifTarget: true,
            }),
          /FATAL/,
          `Harus menolak saat ${c.label}`
        );
        assert.equal(admin.apps.length, 0, `Tidak boleh menginisialisasi Admin saat ${c.label}`);
      }

      // Database Legacy digunakan pada Production -> ditolak sebelum initFirebaseAdmin
      await restoreCleanState();
      setCompleteProdEnv();
      process.env.FIRESTORE_DATABASE_ID = LEGACY_DATABASE_ID;
      assert.throws(
        () =>
          new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
            allowProductionWifTarget: true,
          }),
        /tertukar|Destination Target Guard/i
      );
      assert.equal(admin.apps.length, 0);

      // Direct instantiation tanpa prerequisites sama sekali -> ditolak
      await restoreCleanState();
      assert.throws(
        () =>
          new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
            allowProductionWifTarget: true,
          }),
        /FATAL/
      );
      assert.equal(admin.apps.length, 0);
    });

    // ------------------------------------------------------------------
    // F-02: TrustedBackendService direct instantiation & mintParentCustomToken
    // ------------------------------------------------------------------
    await testCase('F-02.1 TrustedBackendService Production menolak store dengan projectId undefined atau mismatched', () => {
      const noProjectStore = new InMemoryBackendStore();
      (noProjectStore as any).projectId = undefined;
      assert.throws(
        () => new TrustedBackendService(noProjectStore, 'production', { allowProductionTarget: true }),
        /Service Production menolak store/
      );
      assert.throws(
        () => new TrustedBackendService(noProjectStore, PRODUCTION_PROJECT_ID, { allowProductionTarget: true }),
        /Service Production menolak store/
      );
    });

    await testCase('F-02.2 TrustedBackendService Production menolak tanpa WIF provider, tanpa expected subject, customTokenSigner alternatif, dan kegagalan WIF (zero fallback non-WIF/synthetic) pada login & switch', async () => {
      class ProdInMemoryStore extends InMemoryBackendStore {
        public override readonly projectId = PRODUCTION_PROJECT_ID;
        public override readonly databaseId = PRODUCTION_DATABASE_ID;
      }

      const prodStore = new ProdInMemoryStore();
      await prodStore.saveStudent(createSampleStudent('BFA-001'));
      await prodStore.saveStudent(createSampleStudent('BFA-002'));

      // Gunakan env = PRODUCTION_PROJECT_ID pada NODE_ENV=test di luar Vercel (celah lama F-02!)
      const prodSvc = new TrustedBackendService(prodStore, PRODUCTION_PROJECT_ID, {
        allowProductionTarget: true,
      });
      assert.equal(prodSvc.isRegistrationEnabled(), false);

      // 1. Tanpa WIF provider -> ditolak (tidak fallback ke admin.auth().createCustomToken atau bfa_parent_token_*)
      const noWifLogin = await prodSvc.authenticateParentAndIssueToken({
        phone: '081234567890',
        studentId: 'BFA-001',
      });
      assert.equal(noWifLogin.success, false);
      assert.equal(noWifLogin.status, 'AUTH_TOKEN_FAILED');
      assert.equal(noWifLogin.token, undefined);
      assert.equal(admin.apps.length, 0);

      const noWifSwitch = await prodSvc.switchParentStudentAndIssueToken({
        currentUid: 'parent_uid_1',
        currentClaims: { role: 'parent', studentId: 'BFA-001', studentIds: ['BFA-001', 'BFA-002'] },
        targetStudentId: 'BFA-002',
      });
      assert.equal(noWifSwitch.success, false);
      assert.equal(noWifSwitch.status, 'AUTH_TOKEN_FAILED');
      assert.equal(noWifSwitch.token, undefined);

      // 2. customTokenSigner alternatif ditolak pada Production (baik login maupun switch)
      let signerInvoked = false;
      const customSignerLogin = await prodSvc.authenticateParentAndIssueToken({
        phone: '081234567890',
        studentId: 'BFA-001',
        customTokenSigner: async () => {
          signerInvoked = true;
          return 'bypass.jwt.token';
        },
      });
      assert.equal(customSignerLogin.success, false);
      assert.equal(customSignerLogin.status, 'AUTH_TOKEN_FAILED');
      assert.equal(signerInvoked, false);

      const customSignerSwitch = await prodSvc.switchParentStudentAndIssueToken({
        currentUid: 'parent_uid_1',
        currentClaims: { role: 'parent', studentId: 'BFA-001', studentIds: ['BFA-001', 'BFA-002'] },
        targetStudentId: 'BFA-002',
        customTokenSigner: async () => {
          signerInvoked = true;
          return 'bypass.jwt.token';
        },
      });
      assert.equal(customSignerSwitch.success, false);
      assert.equal(customSignerSwitch.status, 'AUTH_TOKEN_FAILED');
      assert.equal(signerInvoked, false);

      // 3. Tanpa expected subject -> ditolak fail-closed (tidak fallback ke konstanta)
      setCompleteProdEnv();
      delete process.env.VERCEL_OIDC_EXPECTED_SUB;
      const missingSubLogin = await prodSvc.authenticateParentAndIssueToken({
        phone: '081234567890',
        studentId: 'BFA-001',
        oidcToken: makeMockOidcJwt(),
      });
      assert.equal(missingSubLogin.success, false);
      assert.equal(missingSubLogin.status, 'AUTH_TOKEN_FAILED');

      // 4. Kegagalan WIF (STS HTTP 500) -> tidak fallback ke Admin SDK non-WIF atau synthetic token
      setCompleteProdEnv();
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response('sts down', { status: 500 })) as typeof fetch;
      try {
        const wifFailRes = await prodSvc.authenticateParentAndIssueToken({
          phone: '081234567890',
          studentId: 'BFA-001',
          oidcToken: makeMockOidcJwt(),
        });
        assert.equal(wifFailRes.success, false);
        assert.equal(wifFailRes.status, 'AUTH_TOKEN_FAILED');
        assert.equal(wifFailRes.token, undefined);
      } finally {
        globalThis.fetch = origFetch;
      }

      // 5. Legacy & isolated test synthetic token tetap kompatibel pada non-Production non-Vercel
      await restoreCleanState();
      const legacyStore = new InMemoryBackendStore();
      await legacyStore.saveStudent(createSampleStudent('BFA-001'));
      const legacySvc = new TrustedBackendService(legacyStore, 'legacy');
      const legacyTestLogin = await legacySvc.authenticateParentAndIssueToken({
        phone: '081234567890',
        studentId: 'BFA-001',
      });
      assert.equal(legacyTestLogin.success, true);
      assert.ok(legacyTestLogin.token?.startsWith('bfa_parent_token_'));
    });

    // ------------------------------------------------------------------
    // F-03: firebaseAdminInit custom credential, VERCEL_ENV, VITE_DEV_TARGET
    // ------------------------------------------------------------------
    await testCase('F-03.1 initFirebaseAdmin Production menolak customConfig.credential, VERCEL_ENV=preview/development, dan VITE_DEV_TARGET=emulator sebelum initializeApp', async () => {
      setCompleteProdEnv();

      // Custom credential non-WIF -> ditolak
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
            credential: { getAccessToken: async () => ({ access_token: 'fake', expires_in: 3600 }) },
          }),
        /customConfig\.credential non-WIF ditolak/i
      );
      assert.equal(admin.apps.length, 0);

      // VERCEL_ENV=preview / development / '' -> ditolak
      for (const badEnv of ['preview', 'development', '']) {
        await restoreCleanState();
        setCompleteProdEnv();
        process.env.VERCEL_ENV = badEnv;
        assert.throws(
          () =>
            initFirebaseAdmin({
              projectId: PRODUCTION_PROJECT_ID,
              allowProductionWifTarget: true,
            }),
          /VERCEL_ENV="production"/
        );
        assert.equal(admin.apps.length, 0);
        assert.throws(
          () =>
            getWifGoogleAuthForProject(PRODUCTION_PROJECT_ID, PRODUCTION_SERVICE_ACCOUNT_EMAIL, {
              allowProductionWifTarget: true,
            }),
          /VERCEL_ENV="production"/
        );
      }

      // VITE_DEV_TARGET=emulator -> ditolak sebelum cabang emulator
      await restoreCleanState();
      setCompleteProdEnv();
      process.env.VITE_DEV_TARGET = 'emulator';
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /emulator.*(dilarang|ditolak)/i
      );
      assert.equal(admin.apps.length, 0);

      // Production + Keyless WIF valid -> diterima & isKeylessWif aktif
      await restoreCleanState();
      setCompleteProdEnv();
      const prodApp = initFirebaseAdmin({
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionWifTarget: true,
      });
      assert.equal(prodApp.options.projectId, PRODUCTION_PROJECT_ID);
      assert.ok((prodApp.options.credential as any)?.googleAuth);
    });

    // ------------------------------------------------------------------
    // F-05: Lazy WIF Service Initialization
    // ------------------------------------------------------------------
    await testCase('F-05.1 Import/reset vercelWifService tidak crash saat env Production kosong/salah; validasi tetap berjalan saat digunakan', async () => {
      process.env.FIREBASE_PROJECT_ID = PRODUCTION_PROJECT_ID;
      process.env.VERCEL_OIDC_EXPECTED_SUB = 'owner:bfa6:project:wrong-slug:environment:production';

      // Reset lazy singleton dan re-import dinamis modul: TIDAK boleh crash saat import
      resetLazyVercelWifServiceForTest();
      const mod = await import('../src/server/vercelWifService');
      assert.ok(mod.vercelWifService);
      assert.equal(typeof mod.getVercelWifService, 'function');

      // Saat service benar-benar digunakan dengan prerequisites invalid -> ditolak
      assert.throws(
        () => mod.getVercelWifService(),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );
      assert.throws(
        () => mod.vercelWifService.isWifConfigured(),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );

      // Setelah prerequisites valid (Legacy maupun Production) -> service dapat dibuat
      await restoreCleanState();
      process.env.FIREBASE_PROJECT_ID = LEGACY_PROJECT_ID;
      const legacySingleton = getVercelWifService();
      assert.ok(legacySingleton instanceof VercelWifTokenService);
      assert.equal(vercelWifService.isVercelOidcEnvironmentAvailable(), false);
    });

    // ------------------------------------------------------------------
    // F-06: Signer & WIF Policy Consistency
    // ------------------------------------------------------------------
    await testCase('F-06.1 generateFirebaseCustomTokenKeyless & resolveEffectiveOidcValidationPolicy menolak Production tanpa opt-in, tanpa issuer, tanpa audience, tanpa subject, subject salah, & preview/dev', async () => {
      const validJwt = makeMockOidcJwt();

      // 1. Production signer tanpa opt-in -> ditolak oleh PRODUCTION LOCK
      setCompleteProdEnv();
      await assert.rejects(
        () =>
          generateFirebaseCustomTokenKeyless({
            uid: 'parent_no_optin',
            claims: { role: 'parent' },
            oidcToken: validJwt,
            config: {
              wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
              serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
              projectId: PRODUCTION_PROJECT_ID,
              oidcIssuer: PRODUCTION_OIDC_ISSUER,
              oidcAudience: PRODUCTION_OIDC_AUDIENCE,
              expectedSubject: PRODUCTION_OIDC_EXPECTED_SUBJECT,
              // allowProductionTarget omitted
            },
          }),
        /PRODUCTION LOCK/
      );

      // 2. Production signer tanpa issuer -> ditolak
      await restoreCleanState();
      await assert.rejects(
        () =>
          generateFirebaseCustomTokenKeyless({
            uid: 'parent_no_iss',
            claims: { role: 'parent' },
            oidcToken: validJwt,
            config: {
              wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
              serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
              projectId: PRODUCTION_PROJECT_ID,
              oidcAudience: PRODUCTION_OIDC_AUDIENCE,
              expectedSubject: PRODUCTION_OIDC_EXPECTED_SUBJECT,
              allowProductionTarget: true,
            },
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_INVALID_ISSUER'
      );

      // 3. Production signer tanpa audience -> ditolak
      await restoreCleanState();
      await assert.rejects(
        () =>
          generateFirebaseCustomTokenKeyless({
            uid: 'parent_no_aud',
            claims: { role: 'parent' },
            oidcToken: validJwt,
            config: {
              wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
              serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
              projectId: PRODUCTION_PROJECT_ID,
              oidcIssuer: PRODUCTION_OIDC_ISSUER,
              expectedSubject: PRODUCTION_OIDC_EXPECTED_SUBJECT,
              allowProductionTarget: true,
            },
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_INVALID_AUDIENCE'
      );

      // 4. Production signer tanpa expectedSubject -> ditolak
      await restoreCleanState();
      await assert.rejects(
        () =>
          generateFirebaseCustomTokenKeyless({
            uid: 'parent_no_sub',
            claims: { role: 'parent' },
            oidcToken: validJwt,
            config: {
              wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
              serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
              projectId: PRODUCTION_PROJECT_ID,
              oidcIssuer: PRODUCTION_OIDC_ISSUER,
              oidcAudience: PRODUCTION_OIDC_AUDIENCE,
              allowProductionTarget: true,
            },
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );

      // 5. VercelWifTokenService tanpa expectedSubject tidak boleh menyintesis konstanta
      assert.throws(
        () =>
          new VercelWifTokenService({
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            projectId: PRODUCTION_PROJECT_ID,
            oidcIssuer: PRODUCTION_OIDC_ISSUER,
            oidcAudience: PRODUCTION_OIDC_AUDIENCE,
            allowProductionTarget: true,
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );

      // 6. Legacy deployment valid tetap kompatibel tanpa dipaksa subject/issuer/audience Production
      await restoreCleanState();
      process.env.VERCEL = '1';
      process.env.VERCEL_ENV = 'production';
      const legacyPolicy = resolveEffectiveOidcValidationPolicy({
        projectId: LEGACY_PROJECT_ID,
        serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
        wifProviderResourceName:
          '//iam.googleapis.com/projects/111111111111/locations/global/workloadIdentityPools/legacy/providers/legacy',
        allowProductionTarget: false,
      });
      assert.ok(legacyPolicy);
      assert.equal(legacyPolicy.expectedSubject, undefined);
      assert.equal(legacyPolicy.expectedIssuer, undefined);
      assert.equal(legacyPolicy.expectedAudience, undefined);
      assert.equal(legacyPolicy.rejectPreviewAndDev, true);
    });

    // ------------------------------------------------------------------
    // F-04: /api/health truthful readiness
    // ------------------------------------------------------------------
    await testCase('F-04.1 /api/health Production menolak InMemory, Admin belum init, Firestore gagal, & FailClosed rate limiter; 200 READY hanya saat seluruh dependency wajib siap + iamSignBlob NOT_PROVEN', async () => {
      // 1. Store InMemory pada Production -> 503 DEGRADED
      class ProdInMemoryStore extends InMemoryBackendStore {
        public override readonly projectId = PRODUCTION_PROJECT_ID;
        public override readonly databaseId = PRODUCTION_DATABASE_ID;
      }
      const inMemRouter = createBackendRouter({
        store: new ProdInMemoryStore(),
        env: 'production',
        allowProductionTarget: true,
      });
      const inMemApp = express();
      inMemApp.use('/api', inMemRouter);
      const inMemRes = await request(inMemApp).get('/api/health');
      assert.equal(inMemRes.status, 503);
      assert.equal(inMemRes.body.status, 'DEGRADED');
      assert.equal(inMemRes.body.checks?.store, 'DEGRADED');
      assert.equal(inMemRes.body.iamSignBlobStatus, 'NOT_PROVEN');

      // Buat fake non-InMemory Production store (tidak inherit InMemoryBackendStore)
      const makeProdFirestoreLikeStore = (shouldFailCounter = false): BackendDataStore => {
        const mem = new InMemoryBackendStore();
        return new Proxy(
          {
            projectId: PRODUCTION_PROJECT_ID,
            databaseId: PRODUCTION_DATABASE_ID,
            getStudentCounter: async () => {
              if (shouldFailCounter) throw new Error('FIRESTORE_UNREACHABLE');
              return 83;
            },
          } as Record<string, any>,
          {
            get(target, prop) {
              if (prop in target) return target[prop as string];
              const v = (mem as any)[prop];
              return typeof v === 'function' ? v.bind(mem) : v;
            },
          }
        ) as unknown as BackendDataStore;
      };

      // 2. Proxy/mock store palsu pada Production ditolak oleh F1-R4 (503 DEGRADED, checks.store DEGRADED)
      //    dan saat Firebase Admin belum initialized, firebaseAdmin juga UNAVAILABLE
      const noAdminApp = express();
      noAdminApp.use(
        '/api',
        createBackendRouter({
          store: makeProdFirestoreLikeStore(false),
          env: 'production',
          allowProductionTarget: true,
        })
      );
      const noAdminRes = await request(noAdminApp).get('/api/health');
      assert.equal(noAdminRes.status, 503);
      assert.equal(noAdminRes.body.status, 'DEGRADED');
      assert.equal(noAdminRes.body.checks?.store, 'DEGRADED');
      assert.equal(noAdminRes.body.firebaseAdminInitialized, false);
      assert.equal(noAdminRes.body.checks?.firebaseAdmin, 'UNAVAILABLE');

      // Inisialisasi Firebase Admin Production & instance FirestoreBackendStore asli (tanpa live cloud call)
      setCompleteProdEnv();
      initFirebaseAdmin({
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionWifTarget: true,
      });
      const makeAuthenticProdStore = (shouldFailCounter = false): FirestoreBackendStore => {
        const realStore = new FirestoreBackendStore(PRODUCTION_PROJECT_ID, {
          allowProductionWifTarget: true,
        });
        (realStore as any).getStudentCounter = async () => {
          if (shouldFailCounter) throw new Error('FIRESTORE_UNREACHABLE');
          return 83;
        };
        return realStore;
      };

      // 3. Firestore tidak dapat diakses -> 503 DEGRADED
      const failFsApp = express();
      failFsApp.use(
        '/api',
        createBackendRouter({
          store: makeAuthenticProdStore(true),
          env: 'production',
          allowProductionTarget: true,
          loginRateLimiter: new DistributedLoginRateLimiter({
            scope: 'parent_login',
            store: new InMemoryRateLimitStore(),
          }),
        })
      );
      const failFsRes = await request(failFsApp).get('/api/health');
      assert.equal(failFsRes.status, 503);
      assert.equal(failFsRes.body.status, 'DEGRADED');
      assert.equal(failFsRes.body.checks?.store, 'READY');
      assert.equal(failFsRes.body.firestoreAccessible, false);
      assert.equal(failFsRes.body.checks?.firestore, 'DEGRADED');

      // 4. Rate limiter FailClosedUnconfigured (Upstash/HMAC belum dikonfigurasi pada Vercel) -> 503 DEGRADED tanpa bocor rahasia
      const unconfiguredLimiter = createRateLimiterForRuntime({
        scope: 'parent_login',
        env: { VERCEL: '1', VERCEL_ENV: 'production' },
      });
      assert.ok(unconfiguredLimiter instanceof FailClosedUnconfiguredRateLimiter);
      const badRlApp = express();
      badRlApp.use(
        '/api',
        createBackendRouter({
          store: makeAuthenticProdStore(false),
          env: 'production',
          allowProductionTarget: true,
          loginRateLimiter: unconfiguredLimiter,
          parentPasswordRateLimiter: unconfiguredLimiter,
          parentSwitchRateLimiter: unconfiguredLimiter,
        })
      );
      const badRlRes = await request(badRlApp).get('/api/health');
      assert.equal(badRlRes.status, 503);
      assert.equal(badRlRes.body.status, 'DEGRADED');
      assert.equal(badRlRes.body.rateLimiterReady, false);
      assert.equal(badRlRes.body.rateLimiterStatus, 'UNAVAILABLE');
      assert.equal(badRlRes.body.checks?.rateLimiter, 'UNAVAILABLE');
      assert.ok(badRlRes.body.checks?.rateLimiterDiagnosticCodes?.includes('VERCEL_REDIS_CREDENTIALS_MISSING_OR_INVALID'));

      // 5. Semua dependency wajib siap (store FirestoreBackendStore asli + verified WIF Admin + Upstash Redis mock PONG + HMAC >= 32 bytes) -> 200 READY + iamSignBlob NOT_PROVEN
      const mockPongFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ result: 'PONG' }), { status: 200 });
      const prodRlEnv = {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        UPSTASH_REDIS_REST_URL: 'https://mock-prod-redis.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: 'mock_super_secret_token_should_not_leak',
        BFA_RATE_LIMIT_HMAC_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
      };
      const readyLoginLimiter = createRateLimiterForRuntime({
        scope: 'parent_login',
        env: prodRlEnv,
        fetchImpl: mockPongFetch,
      });
      const readyPwdLimiter = createRateLimiterForRuntime({
        scope: 'parent_password',
        env: prodRlEnv,
        fetchImpl: mockPongFetch,
      });
      const readySwitchLimiter = createRateLimiterForRuntime({
        scope: 'parent_switch',
        env: prodRlEnv,
        fetchImpl: mockPongFetch,
      });

      const readyApp = express();
      readyApp.use(
        '/api',
        createBackendRouter({
          store: makeAuthenticProdStore(false),
          env: 'production',
          allowProductionTarget: true,
          rateLimitEnv: prodRlEnv,
          loginRateLimiter: readyLoginLimiter,
          parentPasswordRateLimiter: readyPwdLimiter,
          parentSwitchRateLimiter: readySwitchLimiter,
        })
      );
      const readyRes = await request(readyApp).get('/api/health');
      assert.equal(readyRes.status, 200);
      assert.equal(readyRes.body.status, 'READY');
      assert.equal(readyRes.body.checks?.store, 'READY');
      assert.equal(readyRes.body.firebaseAdminInitialized, true);
      assert.equal(readyRes.body.firestoreAccessible, true);
      assert.equal(readyRes.body.rateLimiterReady, true);
      assert.equal(readyRes.body.rateLimiterStatus, 'READY');
      assert.equal(readyRes.body.iamSignBlobStatus, 'NOT_PROVEN');
      assert.equal(readyRes.body.checks?.iamSignBlob, 'NOT_PROVEN');
      // Pastikan zero kebocoran secret/URL/token pada body health
      const serialized = JSON.stringify(readyRes.body);
      assert.equal(serialized.includes('mock_super_secret_token'), false);
      assert.equal(serialized.includes('0123456789abcdef'), false);
      assert.equal(serialized.includes('mock-prod-redis.upstash.io'), false);
    });

    console.log(`\n🎉 PHASE F REMEDIATION SUITE SELESAI: ${passed} LULUS.`);
  } finally {
    await restoreCleanState();
  }
}

runPhaseFRemediationTests().catch((err) => {
  console.error('Fatal Phase F Remediation Test Error:', err);
  process.exit(1);
});
