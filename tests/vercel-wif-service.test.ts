/**
 * BFA HUB — UNIT TEST FOR VERCEL WIF TOKEN SERVICE (LEGACY TARGET: future-wonder-jwh4c)
 * Mode: SECURITY VERIFICATION · FAIL-CLOSED · IN-MEMORY TOKEN CACHING · REQUEST-SCOPED OIDC
 */

import {
  VercelWifTokenService,
  LEGACY_PROJECT_ID,
  LEGACY_SERVICE_ACCOUNT_EMAIL,
  LOCKED_PRODUCTION_PROJECT_ID,
} from '../src/server/vercelWifService';
import { FirestoreBackendStore } from '../src/server/firestoreBackendStore';
import { base64UrlEncode, runWithOidcRequestHeaders } from '../src/server/keylessWifSigner';
import admin from 'firebase-admin';

async function runVercelWifServiceTests() {
  console.log('======================================================================');
  console.log('BFA HUB — SUITE PENGUJIAN VERCEL WIF TOKEN SERVICE (FUTURE-WONDER-JWH4C)');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, desc: string, detail?: string) {
    if (condition) {
      console.log(`✓ PASS: ${desc}`);
      passed++;
    } else {
      console.error(`✗ FAIL: ${desc} ${detail ? `(${detail})` : ''}`);
      failed++;
    }
  }

  const testProviderName =
    '//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/test-pool/providers/test-provider';

  // 1. Instansiasi dan Pemisahan WIF Provider vs VERCEL_OIDC_AUDIENCE
  const emptyService = new VercelWifTokenService({
    wifProviderResourceName: '',
    oidcAudience: 'https://vercel.com/team/project',
    serviceAccountEmail: '',
  });
  assert(emptyService.isWifConfigured() === false, '1.1 isWifConfigured mengembalikan false bila WIF provider kosong (tidak memakai OIDC audience sebagai provider)');

  const badFormatService = new VercelWifTokenService({
    wifProviderResourceName: 'https://vercel.com/team/project',
    serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
  });
  assert(badFormatService.isWifConfigured() === false, '1.2 Menolak format https://vercel.com/... sebagai WIF provider resource name');

  const configuredService = new VercelWifTokenService({
    wifProviderResourceName: testProviderName,
    oidcAudience: 'https://vercel.com/team/project',
    serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
  });
  assert(configuredService.isWifConfigured() === true, '1.3 isWifConfigured mengembalikan true bila format //iam.googleapis.com/... valid');
  assert(
    configuredService.getConfiguredOidcAudience() === 'https://vercel.com/team/project',
    '1.4 VERCEL_OIDC_AUDIENCE disimpan terpisah dari GCP_WORKLOAD_IDENTITY_PROVIDER'
  );

  // 2. Pengujian Mock STS Token Exchange & Caching
  let mockFetchCallCount = 0;
  const seenSubjectTokens: string[] = [];
  const mockSuccessFetch: typeof fetch = async (input, init) => {
    mockFetchCallCount++;
    const url = input.toString();

    if (url.includes('sts.googleapis.com')) {
      const bodyStr = String(init?.body || '');
      try {
        const parsed = JSON.parse(bodyStr);
        if (parsed.subjectToken) seenSubjectTokens.push(parsed.subjectToken);
      } catch {}
      return new Response(
        JSON.stringify({
          access_token: 'mock_sts_access_token_123',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes(':generateAccessToken')) {
      return new Response(
        JSON.stringify({
          accessToken: 'mock_sa_access_token_456',
          expireTime: new Date(Date.now() + 3600000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes(':signBlob')) {
      return new Response(
        JSON.stringify({
          keyId: 'test-key',
          signedBlob: Buffer.from('mock_signature').toString('base64'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response('Not found', { status: 404 });
  };

  const testService = new VercelWifTokenService({
    wifProviderResourceName: testProviderName,
    serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
    projectId: LEGACY_PROJECT_ID,
    fetchFn: mockSuccessFetch,
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const mockJwt = `${base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64UrlEncode(
    JSON.stringify({
      iss: 'https://oidc.vercel.com/bfa6',
      aud: 'https://vercel.com/bfa6',
      sub: 'owner:bfa6:project:bfa-hub:environment:preview',
      environment: 'preview',
      iat: nowSec,
      exp: nowSec + 300,
    })
  )}.${base64UrlEncode('mock-sig')}`;

  process.env.VERCEL_OIDC_TOKEN = mockJwt;

  const stsToken1 = await testService.getGoogleStsAccessToken();
  assert(stsToken1 === 'mock_sts_access_token_123', '2.1 getGoogleStsAccessToken mengembalikan STS token');

  const countBefore = mockFetchCallCount;
  const stsToken2 = await testService.getGoogleStsAccessToken();
  assert(stsToken2 === 'mock_sts_access_token_123', '2.2 Membaca STS token dari cache in-memory');
  assert(mockFetchCallCount === countBefore, '2.3 In-memory token cache tidak melakukan HTTP request ulang');

  // 3. Impersonasi Service Account
  const saToken = await testService.getImpersonatedServiceAccountToken();
  assert(saToken === 'mock_sa_access_token_456', '3.1 getImpersonatedServiceAccountToken mengembalikan SA token');

  // 4. Penerbitan Custom Token Firebase untuk future-wonder-jwh4c
  const customJwt = await testService.issueFirebaseCustomToken({
    uid: 'parent_uid_123',
    claims: { role: 'parent', studentId: 'BFA-039' },
  });
  assert(Boolean(customJwt) && customJwt.split('.').length === 3, '4.1 Menerbitkan Custom Token JWT 3 bagian secara keyless');

  // 5. Request-Scoped OIDC Header Context Isolation (simulasi runtime Vercel resmi)
  delete process.env.VERCEL_OIDC_TOKEN;
  const prevVercelFlag = process.env.VERCEL;
  process.env.VERCEL = '1';
  const [tokA, tokB] = await Promise.all([
    runWithOidcRequestHeaders({ 'x-vercel-oidc-token': 'req-oidc-alpha' }, () => testService.getVercelOidcToken()),
    runWithOidcRequestHeaders({ 'x-vercel-oidc-token': 'req-oidc-beta' }, () => testService.getVercelOidcToken()),
  ]);
  if (prevVercelFlag === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = prevVercelFlag;
  assert(tokA === 'req-oidc-alpha' && tokB === 'req-oidc-beta', '5.1 AsyncLocalStorage meneruskan x-vercel-oidc-token secara request-scoped tanpa cross-bleed');

  // 6. Production Lock & ExternalAccountClient Compatibility
  let prodLocked = false;
  try {
    testService.createWifGoogleAuth({
      wifProviderResourceName: testProviderName,
      serviceAccountEmail: `bfa-backend@${LOCKED_PRODUCTION_PROJECT_ID}.iam.gserviceaccount.com`,
      projectId: LOCKED_PRODUCTION_PROJECT_ID,
    });
  } catch {
    prodLocked = true;
  }
  assert(prodLocked === true, '6.1 createWifGoogleAuth memblokir project & SA bfa-hub-production-2026');

  const wifGoogleAuth = testService.createWifGoogleAuth({
    wifProviderResourceName: testProviderName,
    serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
    projectId: LEGACY_PROJECT_ID,
  });
  const wifClient = await wifGoogleAuth.getClient();
  assert(
    Boolean(wifClient) && wifClient.constructor?.name === 'IdentityPoolClient',
    '6.2 createWifGoogleAuth membangun ExternalAccountClient (IdentityPoolClient) resmi untuk future-wonder-jwh4c'
  );

  delete process.env.VERCEL;
  delete process.env.VERCEL_OIDC_TOKEN;
  assert(
    testService.isVercelOidcEnvironmentAvailable() === false,
    '6.3 Runtime non-Vercel tidak mengasumsikan adanya token Vercel OIDC'
  );

  while (admin.apps.length > 0) {
    await admin.apps[0]!.delete().catch(() => {});
  }
  const legacyStore = new FirestoreBackendStore(LEGACY_PROJECT_ID);
  assert(
    legacyStore.projectId === LEGACY_PROJECT_ID && admin.apps.length === 1,
    '6.4 FirestoreBackendStore(future-wonder-jwh4c) menginisialisasi tepat 1 Admin App yang kompatibel dengan Firestore 7+'
  );

  delete process.env.VERCEL_OIDC_TOKEN;

  console.log(`\nHASIL AKHIR VERCEL WIF SERVICE TEST: ${passed} Lulus, ${failed} Gagal`);
  if (failed > 0) {
    process.exit(1);
  }
}

runVercelWifServiceTests().catch((err) => {
  console.error('Fatal Vercel WIF Service Test Error:', err);
  process.exit(1);
});
