/**
 * BFA HUB — UNIT & INTEGRATION TEST: LEGACY WIF KEYLESS & PRODUCTION LOCK
 * Mode: SECURITY AUDIT · ZERO-PRODUCTION-DATA · FAIL-CLOSED
 */

import { initFirebaseAdmin } from '../src/server/firebaseAdminInit';
import {
  VercelWifTokenService,
  LEGACY_PROJECT_ID,
  LEGACY_SERVICE_ACCOUNT_EMAIL,
  LOCKED_PRODUCTION_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
  PRODUCTION_OIDC_ISSUER,
  PRODUCTION_OIDC_AUDIENCE,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
} from '../src/server/vercelWifService';
import { 
  LEGACY_DATABASE_ID,
  assertProductionLockGuard 
} from '../src/server/firestoreBackendStore';
import { createBackendRouter } from '../src/server/backendRouter';
import { InMemoryBackendStore } from '../src/server/trustedBackendService';
import admin from 'firebase-admin';

const LEGACY_WIF_PROVIDER_TEST =
  '//iam.googleapis.com/projects/111111111111/locations/global/workloadIdentityPools/legacy-pool/providers/legacy-vercel';

async function runWifLegacyKeylessTestSuite() {
  console.log('======================================================================');
  console.log('BFA HUB — SUITE AUDIT WIF KEYLESS & PRODUCTION LOCK (FUTURE-WONDER-JWH4C)');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`✓ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`✗ FAIL: ${testName}${detail ? ` -> ${detail}` : ''}`);
      failed++;
    }
  }

  const originalEnv = { ...process.env };
  const restoreEnvAndApps = async () => {
    while (admin.apps.length > 0) {
      await admin.apps[0]!.delete().catch(() => {});
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
  };

  try {
  // 1. VERIFIKASI KONSTANTA TARGET LEGACY RECOVERY
  console.log('--- 1. Verifikasi Konstanta Target Legacy Recovery ---');
  assert(
    LEGACY_PROJECT_ID === 'future-wonder-jwh4c',
    '1.1 LEGACY_PROJECT_ID terkonfigurasi ke "future-wonder-jwh4c"'
  );
  assert(
    LEGACY_DATABASE_ID === 'ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283',
    '1.2 LEGACY_DATABASE_ID terkonfigurasi ke named database "ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283"'
  );
  assert(
    LEGACY_SERVICE_ACCOUNT_EMAIL === 'bfa-backend@future-wonder-jwh4c.iam.gserviceaccount.com',
    '1.3 LEGACY_SERVICE_ACCOUNT_EMAIL mengarah ke bfa-backend@future-wonder-jwh4c.iam.gserviceaccount.com'
  );

  // 2. STRICT KEYLESS FAIL-CLOSED & PRODUCTION LOCK
  console.log('\n--- 2. Strict Keyless Fail-Closed & Production Lock ---');

  while (admin.apps.length > 0) {
    await admin.apps[0]!.delete().catch(() => {});
  }

  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
  delete process.env.VITE_USE_EMULATOR;

  // 2.1 Private key statis dilarang keras
  const fakeRsaHeader = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
  const fakeRsaFooter = ['-----END', 'RSA PRIVATE KEY-----'].join(' ');
  const fakePkHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const fakePkFooter = ['-----END', 'PRIVATE KEY-----'].join(' ');
  process.env.FIREBASE_PRIVATE_KEY = `${fakeRsaHeader}\nMIIEogIBAAKCAQEA0...fake\n${fakeRsaFooter}`;
  let privateKeyBlocked = false;
  try {
    initFirebaseAdmin({ projectId: LEGACY_PROJECT_ID });
  } catch (err: any) {
    if (err.message.includes('FIREBASE_PRIVATE_KEY dilarang keras')) {
      privateKeyBlocked = true;
    }
  }
  assert(privateKeyBlocked, '2.1 FIREBASE_PRIVATE_KEY diblokir keras (wajib keyless)');
  delete process.env.FIREBASE_PRIVATE_KEY;

  // 2.2 Private key JSON dilarang keras
  process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON = JSON.stringify({
    type: 'service_account',
    project_id: LEGACY_PROJECT_ID,
    private_key: `${fakePkHeader}\nfake\n${fakePkFooter}`,
    client_email: LEGACY_SERVICE_ACCOUNT_EMAIL,
  });
  let jsonKeyBlocked = false;
  try {
    initFirebaseAdmin({ projectId: LEGACY_PROJECT_ID });
  } catch (err: any) {
    if (err.message.includes('Private key JSON dilarang keras')) {
      jsonKeyBlocked = true;
    }
  }
  assert(jsonKeyBlocked, '2.2 Private key JSON diblokir keras (wajib keyless)');
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;

  // 2.3 Target bfa-hub-staging juga ditolak (tidak lagi menjadi target aplikasi)
  let stagingTargetRejected = false;
  try {
    initFirebaseAdmin({ projectId: 'bfa-hub-staging' });
  } catch {
    stagingTargetRejected = true;
  }
  assert(stagingTargetRejected, '2.3 Target bfa-hub-staging ditolak oleh initFirebaseAdmin');

  // 3. PRODUCTION LOCK GUARD (bfa-hub-production-2026)
  console.log('\n--- 3. Pengujian Production Lock (Anti-Sentuh bfa-hub-production-2026) ---');

  let prodAdminBlocked = false;
  try {
    initFirebaseAdmin({
      projectId: LOCKED_PRODUCTION_PROJECT_ID,
      serviceAccountId: `bfa-backend@${LOCKED_PRODUCTION_PROJECT_ID}.iam.gserviceaccount.com`,
    });
  } catch (err: any) {
    if (err.message.includes('PRODUCTION LOCK')) {
      prodAdminBlocked = true;
    }
  }
  assert(prodAdminBlocked, '3.1 initFirebaseAdmin memblokir akses ke bfa-hub-production-2026 secara mutlak');

  const lockedWifService = new VercelWifTokenService({
    serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
    projectId: LOCKED_PRODUCTION_PROJECT_ID,
    wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
  });
  let prodImpersonateBlocked = false;
  try {
    await lockedWifService.getImpersonatedServiceAccountToken();
  } catch (err: any) {
    if (
      err.message.includes('dikunci dan dilarang diakses') &&
      err.message.includes('PRODUCTION LOCK')
    ) {
      prodImpersonateBlocked = true;
    }
  }
  assert(prodImpersonateBlocked, '3.2 VercelWifService memblokir impersonasi SA bfa-hub-production-2026');

  let prodCreateAuthBlocked = false;
  try {
    lockedWifService.createWifGoogleAuth({
      projectId: LOCKED_PRODUCTION_PROJECT_ID,
      serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
      wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
    });
  } catch (err: any) {
    if (
      err.message.includes('dikunci dan dilarang diakses') &&
      err.message.includes('PRODUCTION LOCK')
    ) {
      prodCreateAuthBlocked = true;
    }
  }
  assert(prodCreateAuthBlocked, '3.2b createWifGoogleAuth menolak target Production tanpa opt-in');

  let prodStoreBlocked = false;
  try {
    assertProductionLockGuard(LOCKED_PRODUCTION_PROJECT_ID);
  } catch (err: any) {
    if (err.message.includes('PRODUCTION LOCK')) {
      prodStoreBlocked = true;
    }
  }
  assert(prodStoreBlocked, '3.3 assertProductionLockGuard memblokir database bfa-hub-production-2026');

  const legacyWifService = new VercelWifTokenService({
    projectId: LEGACY_PROJECT_ID,
    serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
    wifProviderResourceName: LEGACY_WIF_PROVIDER_TEST,
    allowProductionTarget: false,
  });

  let legacyEscalationBlocked = false;
  try {
    legacyWifService.createWifGoogleAuth({
      projectId: PRODUCTION_PROJECT_ID,
      serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
      wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
      allowProductionTarget: true,
    });
  } catch (err: any) {
    if (
      err.message.includes('Instance non-Production tidak boleh dinaikkan ke mode Production') &&
      err.message.includes('PRODUCTION LOCK')
    ) {
      legacyEscalationBlocked = true;
    }
  }
  assert(legacyEscalationBlocked, '3.4 Legacy instance tidak dapat dinaikkan menjadi Production via allowProductionTarget');

  let legacyMixedProviderBlocked = false;
  try {
    legacyWifService.createWifGoogleAuth({
      projectId: LEGACY_PROJECT_ID,
      serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
      wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
    });
  } catch (err: any) {
    if (
      err.message.includes('dikunci dan dilarang diakses') &&
      err.message.includes('PRODUCTION LOCK')
    ) {
      legacyMixedProviderBlocked = true;
    }
  }
  assert(legacyMixedProviderBlocked, '3.5a Campuran Legacy instance dengan Production WIF provider ditolak');

  const prodOptInService = new VercelWifTokenService({
    projectId: PRODUCTION_PROJECT_ID,
    serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
    wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
    oidcIssuer: PRODUCTION_OIDC_ISSUER,
    oidcAudience: PRODUCTION_OIDC_AUDIENCE,
    expectedSubject: PRODUCTION_OIDC_EXPECTED_SUBJECT,
    allowProductionTarget: true,
  });
  let prodMixedLegacyBlocked = false;
  try {
    await prodOptInService.getGoogleStsAccessToken({
      oidcToken: 'eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJodHRwczovL29pZGMudmVyY2VsLmNvbS9iZmE2In0.sig',
      wifProviderResourceName: LEGACY_WIF_PROVIDER_TEST,
    });
  } catch (err: any) {
    if (
      err.message.includes('Destination Target Guard') &&
      err.message.includes('WIF Provider Resource Name')
    ) {
      prodMixedLegacyBlocked = true;
    }
  }
  assert(prodMixedLegacyBlocked, '3.5b Campuran Production opt-in instance dengan Legacy WIF provider ditolak');

  const legacyAuthOk = legacyWifService.createWifGoogleAuth({
    projectId: LEGACY_PROJECT_ID,
    serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
    wifProviderResourceName: LEGACY_WIF_PROVIDER_TEST,
  });
  assert(
    legacyWifService.isWifConfigured() === true && Boolean(legacyAuthOk),
    '3.6 Jalur Legacy WIF dengan format //iam.googleapis.com/... yang valid tetap bekerja'
  );

  // 4. INTEGRASI KREDENSIAL WIF KEYLESS DENGAN DYNAMIC TOKEN PROVIDER
  console.log('\n--- 4. Integrasi Kredensial Dynamic Token Provider pada future-wonder-jwh4c ---');

  let tokenCallCount = 0;
  const mockDynamicCredential = {
    getAccessToken: async () => {
      tokenCallCount++;
      return {
        access_token: 'mock_federated_wif_access_token_xyz',
        expires_in: 3600,
      };
    },
  };

  const app = initFirebaseAdmin({
    projectId: LEGACY_PROJECT_ID,
    serviceAccountId: LEGACY_SERVICE_ACCOUNT_EMAIL,
    credential: mockDynamicCredential,
  });

  assert(app.options.projectId === LEGACY_PROJECT_ID, '4.1 App projectId terkonfigurasi ke future-wonder-jwh4c');
  assert(app.options.serviceAccountId === LEGACY_SERVICE_ACCOUNT_EMAIL, '4.2 Service account terkonfigurasi ke bfa-backend@future-wonder-jwh4c');

  const tokenResult = await (app.options.credential as any).getAccessToken();
  assert(tokenResult.access_token === 'mock_federated_wif_access_token_xyz', '4.3 Dynamic token provider mengembalikan access token WIF');
  assert(tokenCallCount === 1, '4.4 getAccessToken dipanggil tepat 1 kali');

  // 5. HEALTH CHECK ENDPOINT DENGAN ACTUAL PROJECT & DATABASE ID
  console.log('\n--- 5. Health Check Endpoint Actual Target Reporting ---');

  class TargetAuditMockStore extends InMemoryBackendStore {
    public override readonly projectId = LEGACY_PROJECT_ID;
    public override readonly databaseId = LEGACY_DATABASE_ID;
  }

  const auditStore = new TargetAuditMockStore();
  const router = createBackendRouter({ store: auditStore, env: 'legacy' });

  let healthStatus = 0;
  let healthBody: any = null;

  const req: any = { method: 'GET', url: '/health', headers: {} };
  const res: any = {
    status: (code: number) => {
      healthStatus = code;
      return res;
    },
    json: (body: any) => {
      healthBody = body;
      return res;
    },
  };

  const healthLayer = (router as any).stack.find((l: any) => l.route?.path === '/health');
  if (healthLayer) {
    await healthLayer.route.stack[0].handle(req, res, () => {});
  }

  assert(healthStatus === 200, '5.1 HTTP /api/health mengembalikan status 200');
  assert(healthBody?.status === 'READY', '5.2 Status response adalah READY');
  assert(healthBody?.projectId === LEGACY_PROJECT_ID, '5.3 Project ID dilaporkan future-wonder-jwh4c');
  assert(
    healthBody?.databaseId === LEGACY_DATABASE_ID,
    '5.4 Database ID dilaporkan ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283'
  );
  assert(healthBody?.firestoreAccessible === true, '5.5 firestoreAccessible adalah true');

  } finally {
    await restoreEnvAndApps();
  }

  console.log(`\nHASIL AKHIR SUITE WIF KEYLESS & PRODUCTION LOCK: ${passed} Lulus, ${failed} Gagal`);
  if (failed > 0) {
    process.exit(1);
  }
}

runWifLegacyKeylessTestSuite().catch((err) => {
  console.error('Fatal Suite Error:', err);
  process.exit(1);
});
