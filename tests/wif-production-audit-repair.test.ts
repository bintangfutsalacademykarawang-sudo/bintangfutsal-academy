/**
 * BFA HUB — PHASE 3B.4: FORENSIC WIF VERCEL -> GOOGLE CLOUD PRODUCTION AUDIT & REPAIR SUITE
 *
 * Mencakup 15 skenario wajib:
 *  1. Issuer valid (https://oidc.vercel.com/bfa6)
 *  2. Issuer invalid ditolak
 *  3. Audience valid (https://vercel.com/bfa6)
 *  4. Audience invalid ditolak
 *  5. Subject sesuai Production diterima (simulasi lokal terisolasi)
 *  6. Subject dari Preview / Development ditolak
 *  7. Subject tidak dikenal ditolak
 *  8. Token kosong ditolak
 *  9. Token malformed / kedaluwarsa ditolak
 * 10. Kegagalan STS WIF ditangani aman tanpa kebocoran token
 * 11. Kegagalan Service Account impersonation ditangani aman tanpa kebocoran token
 * 12. Tidak ada fallback ke private key statis
 * 13. Tidak ada fallback ke ADC sandbox AI Studio
 * 14. Project ID legacy (future-wonder-jwh4c) ditolak sebagai destination
 * 15. Database ID source (e02f4d35) dan destination (e02d4f35) tidak tertukar
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import admin from 'firebase-admin';
import express from 'express';
import request from 'supertest';
import {
  base64UrlEncode,
  validateVercelOidcToken,
  getRuntimeVercelOidcToken,
  OidcValidationError,
  exchangeOidcForGoogleStsToken,
  impersonateServiceAccount,
  generateFirebaseCustomTokenKeyless,
  runWithOidcRequestHeaders,
  resolveEffectiveOidcValidationPolicy,
  PRODUCTION_WIF_CONSTANTS,
} from '../src/server/keylessWifSigner';
import {
  VercelWifTokenService,
  assertValidDestinationWifTarget,
  assertValidSourceLegacyTarget,
  assertNoSandboxAdcOrStaticPrivateKey,
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DATABASE_ID,
  PRODUCTION_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
  PRODUCTION_OIDC_ISSUER,
  PRODUCTION_OIDC_AUDIENCE,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
} from '../src/server/vercelWifService';
import { initFirebaseAdmin, getWifGoogleAuthForProject } from '../src/server/firebaseAdminInit';
import {
  FirestoreBackendStore,
  assertDatabaseTargetPairNotSwapped,
  assertProductionLockGuard,
} from '../src/server/firestoreBackendStore';
import {
  TrustedBackendService,
  InMemoryBackendStore,
  assertStagingBackendIsolation,
} from '../src/server/trustedBackendService';
import { createBackendRouter } from '../src/server/backendRouter';

function createSignedStyleJwt(payloadOverrides: Record<string, unknown> = {}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: 'vercel-test-kid-1' };
  const payload = {
    iss: PRODUCTION_OIDC_ISSUER,
    aud: PRODUCTION_OIDC_AUDIENCE,
    sub: 'owner:bfa6:project:bintangfutsal2026:environment:production',
    environment: 'production',
    iat: nowSec,
    exp: nowSec + 300,
    ...payloadOverrides,
  };
  return `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}.${base64UrlEncode('mock-rs256-signature-bytes')}`;
}

async function runPhase3B4WifAuditTests() {
  console.log('======================================================================');
  console.log('BFA HUB — PHASE 3B.4: WIF PRODUCTION FORENSIC AUDIT & REPAIR SUITE');
  console.log('======================================================================\n');

  let passed = 0;
  const originalEnv = { ...process.env };

  async function testCase(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      console.log(`✓ PASS: ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`✗ FAIL: ${name} -> ${err?.message || err}`);
      throw err;
    } finally {
      await restoreEnvAndApps();
    }
  }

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
    const prodPolicy = {
      expectedIssuer: PRODUCTION_OIDC_ISSUER,
      expectedAudience: PRODUCTION_OIDC_AUDIENCE,
      expectedSubject: 'owner:bfa6:project:bintangfutsal2026:environment:production',
      requiredEnvironment: 'production' as const,
      rejectPreviewAndDev: true,
    };

    // 1. Issuer valid
    await testCase('1. Issuer valid (https://oidc.vercel.com/bfa6) diterima', () => {
      const token = createSignedStyleJwt({ iss: 'https://oidc.vercel.com/bfa6' });
      const claims = validateVercelOidcToken(token, prodPolicy);
      assert.equal(claims.iss, 'https://oidc.vercel.com/bfa6');
    });

    // 2. Issuer invalid
    await testCase('2. Issuer invalid ditolak fail-closed (OIDC_INVALID_ISSUER)', () => {
      const badIssuer1 = createSignedStyleJwt({ iss: 'https://oidc.vercel.com/other-team' });
      assert.throws(
        () => validateVercelOidcToken(badIssuer1, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_INVALID_ISSUER'
      );

      const badIssuer2 = createSignedStyleJwt({ iss: 'https://evil-idp.example.com' });
      assert.throws(
        () => validateVercelOidcToken(badIssuer2, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_INVALID_ISSUER'
      );
    });

    // 3. Audience valid
    await testCase('3. Audience valid (https://vercel.com/bfa6) diterima (string & array)', () => {
      const tokenStr = createSignedStyleJwt({ aud: 'https://vercel.com/bfa6' });
      assert.equal(validateVercelOidcToken(tokenStr, prodPolicy).aud, 'https://vercel.com/bfa6');

      const tokenArr = createSignedStyleJwt({ aud: ['https://vercel.com/bfa6'] });
      assert.deepEqual(validateVercelOidcToken(tokenArr, prodPolicy).aud, ['https://vercel.com/bfa6']);
    });

    // 4. Audience invalid
    await testCase('4. Audience invalid atau kosong ditolak fail-closed (OIDC_INVALID_AUDIENCE)', () => {
      const wrongAud = createSignedStyleJwt({ aud: 'https://vercel.com/wrong-team' });
      assert.throws(
        () => validateVercelOidcToken(wrongAud, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_INVALID_AUDIENCE'
      );

      const missingAud = createSignedStyleJwt({ aud: undefined });
      assert.throws(
        () => validateVercelOidcToken(missingAud, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_INVALID_AUDIENCE'
      );
    });

    // 5. Subject matching Production
    await testCase('5. Subject sesuai Production diterima pada pipeline WIF lengkap (mocked STS/IAM)', async () => {
      const validProdToken = createSignedStyleJwt();
      const prodService = new VercelWifTokenService({
        wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        oidcIssuer: PRODUCTION_OIDC_ISSUER,
        oidcAudience: PRODUCTION_OIDC_AUDIENCE,
        expectedSubject: 'owner:bfa6:project:bintangfutsal2026:environment:production',
        serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionTarget: true,
        fetchFn: async (input) => {
          const url = input.toString();
          if (url.includes('sts.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'sts_prod_ok', expires_in: 3600 }), { status: 200 });
          }
          if (url.includes(':generateAccessToken')) {
            return new Response(JSON.stringify({ accessToken: 'sa_prod_ok' }), { status: 200 });
          }
          if (url.includes(':signBlob')) {
            return new Response(JSON.stringify({ signedBlob: Buffer.from('sig-ok').toString('base64') }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      const customToken = await prodService.issueFirebaseCustomToken({
        uid: 'parent_prod_uid_1',
        claims: { role: 'parent', studentId: 'BFA-001' },
        oidcToken: validProdToken,
      });
      assert.equal(customToken.split('.').length, 3);
      assert.equal(PRODUCTION_WIF_CONSTANTS.subjectVerifiedInRepo, false);
    });

    // 6. Subject Preview / Development rejected
    await testCase('6. Subject dari environment Preview dan Development ditolak (OIDC_ENVIRONMENT_REJECTED)', () => {
      const previewToken = createSignedStyleJwt({
        sub: 'owner:bfa6:project:bintangfutsal2026:environment:preview',
        environment: 'preview',
      });
      assert.throws(
        () => validateVercelOidcToken(previewToken, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_ENVIRONMENT_REJECTED'
      );

      const devToken = createSignedStyleJwt({
        sub: 'owner:bfa6:project:bintangfutsal2026:environment:development',
        environment: 'development',
      });
      assert.throws(
        () => validateVercelOidcToken(devToken, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_ENVIRONMENT_REJECTED'
      );
    });

    // 7. Unknown subject rejected
    await testCase('7. Subject tidak dikenal ditolak fail-closed (OIDC_UNKNOWN_SUBJECT)', () => {
      const unknownSubToken = createSignedStyleJwt({
        sub: 'owner:other-owner:project:other-proj:environment:production',
        environment: 'production',
      });
      assert.throws(
        () => validateVercelOidcToken(unknownSubToken, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );

      const emptySubToken = createSignedStyleJwt({
        sub: '',
        environment: 'production',
      });
      assert.throws(
        () => validateVercelOidcToken(emptySubToken, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );
    });

    // 8. Empty token rejected
    await testCase('8. Token kosong / whitespace ditolak (OIDC_TOKEN_EMPTY)', async () => {
      assert.throws(
        () => validateVercelOidcToken('', prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_TOKEN_EMPTY'
      );
      assert.throws(
        () => validateVercelOidcToken('   \n  ', prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_TOKEN_EMPTY'
      );
      await assert.rejects(
        () =>
          exchangeOidcForGoogleStsToken({
            oidcToken: '   ',
            wifAudience: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          }),
        /kosong/
      );
    });

    // 9. Malformed / expired token rejected
    await testCase('9. Token malformed dan token kedaluwarsa ditolak (OIDC_TOKEN_MALFORMED / OIDC_TOKEN_EXPIRED)', () => {
      assert.throws(
        () => validateVercelOidcToken('not-a-jwt', prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_TOKEN_MALFORMED'
      );
      assert.throws(
        () => validateVercelOidcToken('part1.part2', prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_TOKEN_MALFORMED'
      );
      assert.throws(
        () => validateVercelOidcToken('!!!.@@@.###', prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_TOKEN_MALFORMED'
      );

      const expiredToken = createSignedStyleJwt({ exp: Math.floor(Date.now() / 1000) - 600 });
      assert.throws(
        () => validateVercelOidcToken(expiredToken, prodPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_TOKEN_EXPIRED'
      );
    });

    // 10. WIF STS exchange failure handled safely without token leakage
    await testCase('10. Kegagalan Google STS Token Exchange ditangani aman tanpa membocorkan token OIDC/JWT', async () => {
      const secretOidcToken = createSignedStyleJwt();
      let caughtMessage = '';
      try {
        await exchangeOidcForGoogleStsToken({
          oidcToken: secretOidcToken,
          wifAudience: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          allowProductionTarget: true,
          oidcValidationPolicy: prodPolicy,
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                error: 'invalid_grant',
                error_description: `Rejected subject_token ${secretOidcToken} with Bearer ya29.a0FakeLeakToken12345`,
              }),
              { status: 400 }
            ),
        });
      } catch (err: any) {
        caughtMessage = err?.message || '';
      }
      assert.ok(caughtMessage.includes('Google STS Token Exchange gagal (400)'));
      assert.ok(!caughtMessage.includes(secretOidcToken));
      assert.ok(!caughtMessage.includes('ya29.a0FakeLeakToken12345'));
      assert.ok(!caughtMessage.includes(secretOidcToken.split('.')[2]));
    });

    // 11. Service Account impersonation failure handled safely without token leakage
    await testCase('11. Kegagalan Service Account impersonation ditangani aman tanpa membocorkan STS token', async () => {
      const secretStsToken = 'ya29.a0SuperSecretStsTokenShouldNeverLeak98765';
      let caughtMessage = '';
      try {
        await impersonateServiceAccount({
          stsAccessToken: secretStsToken,
          serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
          allowProductionTarget: true,
          fetchFn: async () =>
            new Response(
              `<html>403 Denied for Authorization: Bearer ${secretStsToken}</html>`,
              { status: 403 }
            ),
        });
      } catch (err: any) {
        caughtMessage = err?.message || '';
      }
      assert.ok(caughtMessage.includes('Service Account impersonation gagal (403)'));
      assert.ok(!caughtMessage.includes(secretStsToken));
      assert.ok(!caughtMessage.includes('ya29.'));
    });

    // 12. No static private key fallback
    await testCase('12. Tidak ada fallback ke private key statis (env, JSON, atau file kredensial)', async () => {
      await restoreEnvAndApps();

      const fakePemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
      const fakePemFooter = ['-----END', 'PRIVATE KEY-----'].join(' ');
      process.env.FIREBASE_PRIVATE_KEY = `${fakePemHeader}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCfake\n${fakePemFooter}`;
      assert.throws(() => assertNoSandboxAdcOrStaticPrivateKey(), /FIREBASE_PRIVATE_KEY/);
      assert.throws(() => initFirebaseAdmin({ projectId: LEGACY_PROJECT_ID }), /FIREBASE_PRIVATE_KEY/);
      delete process.env.FIREBASE_PRIVATE_KEY;

      process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON = JSON.stringify({
        type: 'service_account',
        project_id: PRODUCTION_PROJECT_ID,
        private_key: `${fakePemHeader}\nfake\n${fakePemFooter}`,
        client_email: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
      });
      assert.throws(() => assertNoSandboxAdcOrStaticPrivateKey(), /Private key JSON/);
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;

      const tmpKeyPath = path.join(os.tmpdir(), `bfa-static-key-test-${Date.now()}.json`);
      fs.writeFileSync(
        tmpKeyPath,
        JSON.stringify({
          type: 'service_account',
          private_key: `${fakePemHeader}\nfake\n${fakePemFooter}`,
          client_email: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        })
      );
      try {
        process.env.GOOGLE_APPLICATION_CREDENTIALS = tmpKeyPath;
        assert.throws(() => assertNoSandboxAdcOrStaticPrivateKey(), /private_key statis/);
      } finally {
        delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
        fs.rmSync(tmpKeyPath, { force: true });
      }
    });

    // 13. No sandbox ADC fallback
    await testCase('13. Tidak ada fallback ke ADC sandbox AI Studio (ais-sandbox@...) maupun fallback ADC saat WIF gagal', async () => {
      await restoreEnvAndApps();

      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL = 'ais-sandbox@ais-asia-east1-0142c086f3e843d.iam.gserviceaccount.com';
      assert.throws(() => assertNoSandboxAdcOrStaticPrivateKey(), /ais-sandbox/);
      delete process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL;

      process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON = JSON.stringify({
        client_email: 'ais-sandbox@ais-asia-east1-0142c086f3e843d.iam.gserviceaccount.com',
      });
      assert.throws(() => assertNoSandboxAdcOrStaticPrivateKey(), /ais-sandbox/);
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;

      // Uji TrustedBackendService: saat WIF gagal, tidak boleh fallback ke admin.auth().createCustomToken atau synthetic token
      const store = new InMemoryBackendStore();
      await store.saveStudent({
        id: 'BFA-016',
        name: 'Fadhil',
        nickname: 'Fadhil',
        birthPlace: 'Karawang',
        birthDate: '2015-03-10',
        gender: 'L',
        parentName: 'Pak Ahmad',
        phone: '081200000160',
        classGroupId: 'U11',
        status: 'Aktif',
        joinedDate: '2025-01-01',
        position: 'Pivot',
        jerseyNumber: 16,
        avatar: '',
        documents: {},
        registrationStatus: 'DISETUJUI',
      });

      const backendSvc = new TrustedBackendService(store, 'legacy');
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'test';
      const res = await backendSvc.authenticateParentAndIssueToken({
        phone: '081200000160',
        studentId: 'BFA-016',
        oidcToken: createSignedStyleJwt({ iss: 'https://evil-issuer.invalid' }),
        wifConfig: {
          wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
          oidcValidationPolicy: prodPolicy,
        },
      });
      process.env.NODE_ENV = prevNodeEnv;

      assert.equal(res.success, false);
      assert.equal(res.status, 'AUTH_TOKEN_FAILED');
      assert.equal(res.token, undefined);
    });

    // 14. Legacy project ID rejected as destination
    await testCase('14. Project ID legacy (future-wonder-jwh4c) ditolak keras sebagai destination Production', async () => {
      await restoreEnvAndApps();

      assert.throws(
        () =>
          assertValidDestinationWifTarget({
            projectId: LEGACY_PROJECT_ID,
            databaseId: PRODUCTION_DATABASE_ID,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          }),
        /future-wonder-jwh4c.*DITOLAK/
      );

      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: LEGACY_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /future-wonder-jwh4c.*DITOLAK/
      );

      assert.throws(
        () =>
          new FirestoreBackendStore(LEGACY_PROJECT_ID, {
            allowProductionWifTarget: true,
          }),
        /future-wonder-jwh4c.*DITOLAK/
      );
    });

    // 15. Source DB ID and Destination DB ID not swapped
    await testCase('15. Database ID source (e02f4d35) dan destination (e02d4f35) tidak dapat tertukar', () => {
      assert.notEqual(LEGACY_DATABASE_ID, PRODUCTION_DATABASE_ID);
      assert.equal(LEGACY_DATABASE_ID, 'ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283');
      assert.equal(PRODUCTION_DATABASE_ID, 'ai-studio-bfahubbintangfut-e02d4f35-ecd3-486e-9ee5-9fa5b9a78283');
      assert.ok(LEGACY_DATABASE_ID.includes('e02f4d35'));
      assert.ok(PRODUCTION_DATABASE_ID.includes('e02d4f35'));
      // Tolak format Production Database ID malformed yang kehilangan segmen -9ee5-
      assert.throws(
        () =>
          assertValidDestinationWifTarget({
            projectId: PRODUCTION_PROJECT_ID,
            databaseId: 'ai-studio-bfahubbintangfut-e02d4f35-ecd3-486e-9fa5b9a78283',
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          }),
        /tidak valid/
      );

      // Pasangan valid lolos
      assertDatabaseTargetPairNotSwapped({
        sourceProjectId: LEGACY_PROJECT_ID,
        sourceDatabaseId: LEGACY_DATABASE_ID,
        destinationProjectId: PRODUCTION_PROJECT_ID,
        destinationDatabaseId: PRODUCTION_DATABASE_ID,
        destinationServiceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        destinationWifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
      });

      // Tukar Source DB ke Destination -> Ditolak
      assert.throws(
        () =>
          assertValidDestinationWifTarget({
            projectId: PRODUCTION_PROJECT_ID,
            databaseId: LEGACY_DATABASE_ID,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          }),
        /tertukar/
      );

      // Tukar Destination DB ke Source -> Ditolak
      assert.throws(
        () =>
          assertValidSourceLegacyTarget({
            projectId: LEGACY_PROJECT_ID,
            databaseId: PRODUCTION_DATABASE_ID,
          }),
        /tertukar/
      );

      // Default database "(default)" juga ditolak
      assert.throws(
        () =>
          assertValidDestinationWifTarget({
            projectId: PRODUCTION_PROJECT_ID,
            databaseId: '(default)',
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          }),
        /Destination Database ID/
      );
    });

    // ==================================================================
    // 6A. AUDIENCE EXCHANGE & UNTRUSTED HEADER GUARD (TEMUAN #1)
    // ==================================================================

    await testCase('16. getRuntimeVercelOidcToken meneruskan audience ke @vercel/oidc SDK resmi', async () => {
      await restoreEnvAndApps();
      delete process.env.VERCEL_OIDC_TOKEN;
      process.env.VERCEL = '1';

      const capturedAudienceCalls: Array<string | undefined> = [];
      const expectedToken = createSignedStyleJwt({ aud: PRODUCTION_OIDC_AUDIENCE });

      const resolved = await getRuntimeVercelOidcToken({
        oidcAudience: PRODUCTION_OIDC_AUDIENCE,
        sdkGetVercelOidcToken: async (opts) => {
          capturedAudienceCalls.push(opts?.audience);
          return expectedToken;
        },
      });

      assert.equal(resolved, expectedToken);
      assert.deepEqual(capturedAudienceCalls, [PRODUCTION_OIDC_AUDIENCE]);
    });

    await testCase('17. Token dengan aud berbeda ditukar via exchangeVercelOidcToken sebelum dikirim ke Google STS', async () => {
      await restoreEnvAndApps();
      const rawDefaultToken = createSignedStyleJwt({ aud: 'https://vercel.com/default-team-audience' });
      const exchangedProdToken = createSignedStyleJwt({ aud: PRODUCTION_OIDC_AUDIENCE });
      process.env.VERCEL_OIDC_TOKEN = rawDefaultToken;

      let exchangeCalls = 0;
      let exchangedFrom = '';
      let exchangedAudience = '';
      const stsSubjectTokens: string[] = [];

      const service = new VercelWifTokenService({
        wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        oidcIssuer: PRODUCTION_OIDC_ISSUER,
        oidcAudience: PRODUCTION_OIDC_AUDIENCE,
        expectedSubject: 'owner:bfa6:project:bintangfutsal2026:environment:production',
        serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionTarget: true,
        sdkExchangeVercelOidcToken: async (opts) => {
          exchangeCalls++;
          exchangedFrom = opts.token;
          exchangedAudience = opts.audience || '';
          return exchangedProdToken;
        },
        fetchFn: async (input, init) => {
          const url = input.toString();
          if (url.includes('sts.googleapis.com')) {
            const params = new URLSearchParams(String(init?.body || ''));
            stsSubjectTokens.push(params.get('subject_token') || '');
            return new Response(JSON.stringify({ access_token: 'sts_exchanged_ok', expires_in: 3600 }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      const stsToken = await service.getGoogleStsAccessToken();
      assert.equal(stsToken, 'sts_exchanged_ok');
      assert.equal(exchangeCalls, 1);
      assert.equal(exchangedFrom, rawDefaultToken);
      assert.equal(exchangedAudience, PRODUCTION_OIDC_AUDIENCE);
      assert.deepEqual(stsSubjectTokens, [exchangedProdToken]);
    });

    await testCase('18. Kegagalan audience exchange fail-closed dan tidak pernah mengirim token aud tidak cocok ke STS', async () => {
      await restoreEnvAndApps();
      const wrongAudToken = createSignedStyleJwt({ aud: 'https://vercel.com/other-audience' });
      process.env.VERCEL_OIDC_TOKEN = wrongAudToken;

      let stsCalled = false;
      await assert.rejects(
        () =>
          getRuntimeVercelOidcToken({
            oidcAudience: PRODUCTION_OIDC_AUDIENCE,
            sdkExchangeVercelOidcToken: async () => {
              throw new Error('OIDC endpoint unavailable');
            },
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_AUDIENCE_EXCHANGE_FAILED'
      );

      const service = new VercelWifTokenService({
        wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        oidcIssuer: PRODUCTION_OIDC_ISSUER,
        oidcAudience: PRODUCTION_OIDC_AUDIENCE,
        expectedSubject: 'owner:bfa6:project:bintangfutsal2026:environment:production',
        serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionTarget: true,
        sdkExchangeVercelOidcToken: async () => {
          throw new Error('exchange denied');
        },
        fetchFn: async () => {
          stsCalled = true;
          return new Response(JSON.stringify({ access_token: 'should_never_happen' }), { status: 200 });
        },
      });

      await assert.rejects(() => service.getGoogleStsAccessToken(), /menukar Vercel OIDC token/i);
      assert.equal(stsCalled, false);
    });

    await testCase('19. Header HTTP x-vercel-oidc-token dari luar Vercel ditolak & login-parent tidak membaca raw req.headers OIDC', async () => {
      await restoreEnvAndApps();
      delete process.env.VERCEL;
      delete process.env.VERCEL_OIDC_TOKEN;

      const spoofedToken = createSignedStyleJwt();

      // A. Direct reqHeaders outside Vercel rejected fail-closed
      await assert.rejects(
        () => getRuntimeVercelOidcToken({ reqHeaders: { 'x-vercel-oidc-token': spoofedToken } }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNTRUSTED_HEADER'
      );

      // B. AsyncLocalStorage header outside Vercel rejected fail-closed
      await assert.rejects(
        () =>
          runWithOidcRequestHeaders({ 'x-vercel-oidc-token': spoofedToken }, () =>
            getRuntimeVercelOidcToken()
          ),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNTRUSTED_HEADER'
      );

      // C. POST /api/auth/login-parent does NOT forward raw req.headers['x-vercel-oidc-token'] as params.oidcToken
      const store = new InMemoryBackendStore();
      await store.saveStudent({
        id: 'BFA-016',
        name: 'Fadhil',
        nickname: 'Fadhil',
        birthPlace: 'Karawang',
        birthDate: '2015-03-10',
        gender: 'L',
        parentName: 'Pak Ahmad',
        phone: '081200000160',
        classGroupId: 'U11',
        status: 'Aktif',
        joinedDate: '2025-01-01',
        position: 'Pivot',
        jerseyNumber: 16,
        avatar: '',
        documents: {},
        registrationStatus: 'DISETUJUI',
      });

      let receivedOidcTokenArg: string | undefined = 'SENTINEL_UNSET';
      class SpyBackendService extends TrustedBackendService {
        public override async authenticateParentAndIssueToken(params: any) {
          receivedOidcTokenArg = params.oidcToken;
          return {
            success: true as const,
            status: 'AUTHENTICATED' as const,
            token: 'mock.jwt.token',
            user: {
              role: 'parent' as const,
              name: 'Pak Ahmad',
              phone: '081200000160',
              studentId: 'BFA-016',
              studentName: 'Fadhil',
              classGroupId: 'U11',
              claims: { role: 'parent' as const, studentId: 'BFA-016', studentIds: ['BFA-016'] },
            },
          };
        }
      }

      const spySvc = new SpyBackendService(store, 'legacy');
      const router = createBackendRouter({ store, service: spySvc, env: 'legacy' });
      const app = express();
      app.use(express.json());
      app.use('/api', router);

      const res = await request(app)
        .post('/api/auth/login-parent')
        .set('x-vercel-oidc-token', spoofedToken)
        .send({ phone: '081200000160', studentId: 'BFA-016' });

      assert.equal(res.status, 200);
      assert.equal(receivedOidcTokenArg, undefined);
    });

    // ==================================================================
    // 6B. WIF CACHE ISOLATION, NO 'ambient' KEY & EXPIRY CAP (TEMUAN #2)
    // ==================================================================

    await testCase('20-24. Cache SA & STS hanya hit untuk token/policy/provider/SA/project sama, tolak expired & preview, tanpa key ambient & TTL bounded exp', async () => {
      await restoreEnvAndApps();
      process.env.VERCEL = '1';
      process.env.VERCEL_ENV = 'production';

      let stsExchangeCalls = 0;
      let saImpersonateCalls = 0;
      let currentActiveOidcToken = '';

      const makeService = (overridePolicy?: any) =>
        new VercelWifTokenService({
          wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          oidcIssuer: PRODUCTION_OIDC_ISSUER,
          oidcAudience: PRODUCTION_OIDC_AUDIENCE,
          expectedSubject: 'owner:bfa6:project:bintangfutsal2026:environment:production',
          oidcValidationPolicy: overridePolicy,
          serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
          projectId: PRODUCTION_PROJECT_ID,
          allowProductionTarget: true,
          sdkGetVercelOidcToken: async () => currentActiveOidcToken,
          fetchFn: async (input) => {
            const url = input.toString();
            if (url.includes('sts.googleapis.com')) {
              stsExchangeCalls++;
              return new Response(
                JSON.stringify({ access_token: `sts_tok_${stsExchangeCalls}`, expires_in: 3600 }),
                { status: 200 }
              );
            }
            if (url.includes(':generateAccessToken')) {
              saImpersonateCalls++;
              return new Response(
                JSON.stringify({
                  accessToken: `sa_tok_${saImpersonateCalls}`,
                  expireTime: new Date(Date.now() + 3600 * 1000).toISOString(),
                }),
                { status: 200 }
              );
            }
            return new Response('not found', { status: 404 });
          },
        });

      const prodSvc = makeService();
      const nowSec = Math.floor(Date.now() / 1000);
      const tokenIdentityA = createSignedStyleJwt({ jti: 'jti-a', exp: nowSec + 120 });
      const tokenIdentityB = createSignedStyleJwt({ jti: 'jti-b', exp: nowSec + 120 });
      const expiredToken = createSignedStyleJwt({ jti: 'jti-exp', exp: nowSec - 600 });
      const previewToken = createSignedStyleJwt({
        sub: 'owner:bfa6:project:bintangfutsal2026:environment:preview',
        environment: 'preview',
      });

      // 20. Same OIDC + policy + provider + SA + project -> cache hit
      currentActiveOidcToken = tokenIdentityA;
      const sa1 = await prodSvc.getImpersonatedServiceAccountToken();
      const sa2 = await prodSvc.getImpersonatedServiceAccountToken();
      assert.equal(sa1, 'sa_tok_1');
      assert.equal(sa2, 'sa_tok_1');
      assert.equal(stsExchangeCalls, 1);
      assert.equal(saImpersonateCalls, 1);

      // 24a. Inspect internal cache keys: NO 'ambient' key and NO raw OIDC token in key
      const saCacheKeys = Array.from(((prodSvc as any).saTokenCache as Map<string, any>).keys());
      const stsCacheKeys = Array.from(((prodSvc as any).stsTokenCache as Map<string, any>).keys());
      assert.ok(saCacheKeys.length === 1 && stsCacheKeys.length === 1);
      assert.ok(!saCacheKeys[0].includes('ambient'));
      assert.ok(!stsCacheKeys[0].includes('ambient'));
      assert.ok(!saCacheKeys[0].includes(tokenIdentityA));

      // 24b. TTL cache dibatasi <= exp OIDC token (120s) jauh di bawah 55 menit (3300s)
      const saEntry = ((prodSvc as any).saTokenCache as Map<string, { expiresAt: number }>).get(saCacheKeys[0])!;
      assert.ok(saEntry.expiresAt <= (nowSec + 120) * 1000);

      // 21. Token OIDC berbeda -> cache miss (identitas berbeda tidak boleh kena cache hit)
      currentActiveOidcToken = tokenIdentityB;
      const saB = await prodSvc.getImpersonatedServiceAccountToken();
      assert.equal(saB, 'sa_tok_2');
      assert.equal(stsExchangeCalls, 2);
      assert.equal(saImpersonateCalls, 2);

      // 22. Token OIDC expired -> ditolak sebelum membaca cache meskipun cache terisi
      currentActiveOidcToken = expiredToken;
      await assert.rejects(
        () => prodSvc.getImpersonatedServiceAccountToken(),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_TOKEN_EXPIRED'
      );
      await assert.rejects(
        () => prodSvc.getGoogleStsAccessToken(),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_TOKEN_EXPIRED'
      );
      assert.equal(stsExchangeCalls, 2);
      assert.equal(saImpersonateCalls, 2);

      // 23. Preview OIDC token -> ditolak dan tidak boleh mendapat cache hit dari token Production
      currentActiveOidcToken = previewToken;
      await assert.rejects(
        () => prodSvc.getImpersonatedServiceAccountToken(),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_ENVIRONMENT_REJECTED'
      );
      assert.equal(saImpersonateCalls, 2);

      // Missing active OIDC token -> ditolak walau cache sebelumnya penuh
      currentActiveOidcToken = '';
      await assert.rejects(() => prodSvc.getImpersonatedServiceAccountToken(), /OIDC/i);
      assert.equal(saImpersonateCalls, 2);
    });

    // ==================================================================
    // 6C. PRODUCTION POLICY ENFORCEMENT & NO LEGACY FALLBACK (TEMUAN #3)
    // ==================================================================

    await testCase('25-26. VERCEL_ENV=production memaksa rejectPreviewAndDev & requiredEnvironment=production serta menolak preview/dev di semua jalur', async () => {
      await restoreEnvAndApps();
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL = '1';
      process.env.VERCEL_OIDC_ISSUER = PRODUCTION_OIDC_ISSUER;
      process.env.VERCEL_OIDC_AUDIENCE = PRODUCTION_OIDC_AUDIENCE;
      process.env.VERCEL_OIDC_EXPECTED_SUB = PRODUCTION_OIDC_EXPECTED_SUBJECT;

      // VercelWifTokenService tanpa policy eksplisit di VERCEL_ENV=production (issuer/audience/subject wajib eksplisit)
      const wifProdEnv = new VercelWifTokenService({
        wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionTarget: true,
      });
      const enforcedPolicy = wifProdEnv.getEffectiveOidcValidationPolicy();
      assert.equal(enforcedPolicy?.rejectPreviewAndDev, true);
      assert.equal(enforcedPolicy?.requiredEnvironment, 'production');

      const previewJwt = createSignedStyleJwt({
        sub: 'owner:bfa6:project:bintangfutsal2026:environment:preview',
        environment: 'preview',
      });
      const devJwt = createSignedStyleJwt({
        sub: 'owner:bfa6:project:bintangfutsal2026:environment:development',
        environment: 'development',
      });

      await assert.rejects(
        () =>
          generateFirebaseCustomTokenKeyless({
            uid: 'parent_preview_reject',
            claims: { role: 'parent' },
            oidcToken: previewJwt,
            config: {
              wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
              serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
              projectId: PRODUCTION_PROJECT_ID,
              allowProductionTarget: true,
            },
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_ENVIRONMENT_REJECTED'
      );

      await assert.rejects(
        () =>
          wifProdEnv.issueFirebaseCustomToken({
            uid: 'parent_dev_reject',
            claims: { role: 'parent' },
            oidcToken: devJwt,
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_ENVIRONMENT_REJECTED'
      );
    });

    await testCase('27-28. TrustedBackendService fail-closed bila GCP_WORKLOAD_IDENTITY_PROVIDER malformed dan tidak fallback ke future-wonder-jwh4c saat WIF Production aktif', async () => {
      await restoreEnvAndApps();
      const store = new InMemoryBackendStore();
      await store.saveStudent({
        id: 'BFA-016',
        name: 'Fadhil',
        nickname: 'Fadhil',
        birthPlace: 'Karawang',
        birthDate: '2015-03-10',
        gender: 'L',
        parentName: 'Pak Ahmad',
        phone: '081200000160',
        classGroupId: 'U11',
        status: 'Aktif',
        joinedDate: '2025-01-01',
        position: 'Pivot',
        jerseyNumber: 16,
        avatar: '',
        documents: {},
        registrationStatus: 'DISETUJUI',
      });

      const legacySvc = new TrustedBackendService(store, 'legacy');

      // 27. Malformed GCP_WORKLOAD_IDENTITY_PROVIDER must fail-closed, NEVER fall through to synthetic token even in NODE_ENV=test
      process.env.NODE_ENV = 'test';
      process.env.GCP_WORKLOAD_IDENTITY_PROVIDER = 'https://vercel.com/bfa6';
      const malformedRes = await legacySvc.authenticateParentAndIssueToken({
        phone: '081200000160',
        studentId: 'BFA-016',
      });
      assert.equal(malformedRes.success, false);
      assert.equal(malformedRes.status, 'AUTH_TOKEN_FAILED');
      assert.equal(malformedRes.token, undefined);

      // 28a. Production WIF active with empty FIREBASE_PROJECT_ID must fail-closed (no fallback to future-wonder-jwh4c)
      process.env.GCP_WORKLOAD_IDENTITY_PROVIDER = PRODUCTION_WIF_PROVIDER_RESOURCE_NAME;
      process.env.VERCEL_ENV = 'production';
      delete process.env.FIREBASE_PROJECT_ID;
      delete process.env.GCLOUD_PROJECT;
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL = PRODUCTION_SERVICE_ACCOUNT_EMAIL;

      const missingProjRes = await legacySvc.authenticateParentAndIssueToken({
        phone: '081200000160',
        studentId: 'BFA-016',
        oidcToken: createSignedStyleJwt(),
      });
      assert.equal(missingProjRes.success, false);
      assert.equal(missingProjRes.status, 'AUTH_TOKEN_FAILED');

      // 28b. Production WIF active with empty FIREBASE_SERVICE_ACCOUNT_EMAIL must fail-closed (no fallback to legacy SA)
      process.env.FIREBASE_PROJECT_ID = PRODUCTION_PROJECT_ID;
      delete process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL;
      delete process.env.FIREBASE_SERVICE_ACCOUNT_ID;
      delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;

      const missingSaRes = await legacySvc.authenticateParentAndIssueToken({
        phone: '081200000160',
        studentId: 'BFA-016',
        oidcToken: createSignedStyleJwt(),
      });
      assert.equal(missingSaRes.success, false);
      assert.equal(missingSaRes.status, 'AUTH_TOKEN_FAILED');
    });

    // ==================================================================
    // 6D. FIREBASE ADMIN EARLY-RETURN GUARD CONSISTENCY (TEMUAN #4)
    // ==================================================================

    await testCase('29-30. initFirebaseAdmin tetap menolak static private key, sandbox ADC, mismatch serviceAccountId, & non-WIF existingApp meski admin.apps.length > 0', async () => {
      await restoreEnvAndApps();

      const mockNonWifCred = {
        getAccessToken: async () => ({ access_token: 'mock_non_wif_tok', expires_in: 3600 }),
      };

      const firstApp = initFirebaseAdmin({
        projectId: LEGACY_PROJECT_ID,
        serviceAccountId: 'bfa-backend@future-wonder-jwh4c.iam.gserviceaccount.com',
        credential: mockNonWifCred,
      });
      assert.equal(admin.apps.length, 1);
      assert.equal(firstApp.options.projectId, LEGACY_PROJECT_ID);

      // 29a. With existingApp active, FIREBASE_PRIVATE_KEY must STILL throw
      process.env.FIREBASE_PRIVATE_KEY = `${['-----BEGIN', 'PRIVATE KEY-----'].join(' ')}\nfake\n${['-----END', 'PRIVATE KEY-----'].join(' ')}`;
      assert.throws(() => initFirebaseAdmin({ projectId: LEGACY_PROJECT_ID }), /FIREBASE_PRIVATE_KEY/);
      delete process.env.FIREBASE_PRIVATE_KEY;

      // 29b. With existingApp active, ais-sandbox env must STILL throw
      process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON = JSON.stringify({
        client_email: 'ais-sandbox@ais-test.iam.gserviceaccount.com',
      });
      assert.throws(() => initFirebaseAdmin({ projectId: LEGACY_PROJECT_ID }), /ais-sandbox/);
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;

      // 30a. With existingApp active, mismatched serviceAccountId must throw
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: LEGACY_PROJECT_ID,
            serviceAccountId: 'other-sa@future-wonder-jwh4c.iam.gserviceaccount.com',
          }),
        /Konflik isolasi Service Account/
      );

      // 30b. With existingApp initialized using non-WIF credential, requireKeylessWif: true must throw
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: LEGACY_PROJECT_ID,
            serviceAccountId: 'bfa-backend@future-wonder-jwh4c.iam.gserviceaccount.com',
            requireKeylessWif: true,
          }),
        /Keyless WIF/
      );
    });

    // ==================================================================
    // 6E. REGRESSION: CUSTOM TOKEN FLOW & PRODUCTION LOCK / REG LOCK
    // ==================================================================

    await testCase('31-32. Regresi Parent custom token WIF, Production Lock default, & student registration lock tetap utuh', async () => {
      await restoreEnvAndApps();

      const validProdToken = createSignedStyleJwt({
        sub: 'owner:bfa6:project:bintangfutsal2026:environment:production',
        environment: 'production',
      });
      const customToken = await generateFirebaseCustomTokenKeyless({
        uid: 'parent_regression_uid_1',
        claims: { role: 'parent', studentId: 'BFA-016', studentIds: ['BFA-016'] },
        oidcToken: validProdToken,
        config: {
          wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          oidcIssuer: PRODUCTION_OIDC_ISSUER,
          oidcAudience: PRODUCTION_OIDC_AUDIENCE,
          expectedSubject: 'owner:bfa6:project:bintangfutsal2026:environment:production',
          serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
          projectId: PRODUCTION_PROJECT_ID,
          allowProductionTarget: true,
        },
        fetchFn: async (input) => {
          const url = input.toString();
          if (url.includes('sts.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'ya29.sts_reg_secret', expires_in: 3600 }), { status: 200 });
          }
          if (url.includes(':generateAccessToken')) {
            return new Response(JSON.stringify({ accessToken: 'ya29.sa_reg_secret' }), { status: 200 });
          }
          if (url.includes(':signBlob')) {
            return new Response(JSON.stringify({ signedBlob: Buffer.from('reg-rs256-sig').toString('base64') }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      const parts = customToken.split('.');
      assert.equal(parts.length, 3);
      const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      assert.equal(header.alg, 'RS256');
      assert.equal(payload.iss, PRODUCTION_SERVICE_ACCOUNT_EMAIL);
      assert.equal(payload.sub, PRODUCTION_SERVICE_ACCOUNT_EMAIL);
      assert.equal(
        payload.aud,
        'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit'
      );
      assert.equal(payload.uid, 'parent_regression_uid_1');
      assert.deepEqual(payload.claims, { role: 'parent', studentId: 'BFA-016', studentIds: ['BFA-016'] });

      // Production Lock default & student registration lock
      assert.throws(() => initFirebaseAdmin({ projectId: PRODUCTION_PROJECT_ID }), /PRODUCTION LOCK/);
      const store = new InMemoryBackendStore();
      const lockedSvc = new TrustedBackendService(store, 'legacy');
      assert.equal(lockedSvc.isRegistrationEnabled(), false);
      await assert.rejects(
        () =>
          lockedSvc.registerStudentAndIncrementCounter({
            name: 'Siswa Terkunci',
            birthPlace: 'Karawang',
            birthDate: '2016-01-01',
            gender: 'L',
            parentName: 'Ortu',
            phone: '081200001111',
            classGroupId: 'U10',
            jerseyNumber: 9,
          }),
        (err: any) => err?.code === 'REGISTRATION_DISABLED'
      );
    });

    // ==================================================================
    // 6F. PRODUCTION BLOCKER HARDENING (BLOCKER 1, 2, 3)
    // ==================================================================

    await testCase('33. [Blocker 1] Production opt-in routing aman, default tetap terkunci, zero fallback Production <-> Legacy, Registration Lock utuh, dan tidak deadlock di VERCEL_ENV=production', async () => {
      await restoreEnvAndApps();

      // Default Production Lock tetap menolak tanpa opt-in eksplisit
      assert.throws(() => assertStagingBackendIsolation('production'), /DITOLAK/);
      assert.throws(() => assertStagingBackendIsolation('bfa-hub-production-2026'), /DITOLAK/);
      assert.throws(() => assertProductionLockGuard(PRODUCTION_PROJECT_ID), /PRODUCTION LOCK/);

      // Opt-in eksplisit mengizinkan target Production secara terisolasi
      assert.doesNotThrow(() =>
        assertStagingBackendIsolation('production', { allowProductionTarget: true })
      );
      assert.doesNotThrow(() =>
        assertProductionLockGuard(PRODUCTION_PROJECT_ID, { allowProductionWifTarget: true })
      );

      // Zero fallback: mode opt-in Production menolak target Legacy
      assert.throws(
        () => assertProductionLockGuard(LEGACY_PROJECT_ID, { allowProductionWifTarget: true }),
        /future-wonder-jwh4c.*DITOLAK/
      );

      // TrustedBackendService Production membutuhkan allowProductionTarget: true, menolak store non-Production, & menjaga Registration Lock tetap aktif
      const mismatchedStore = new InMemoryBackendStore();
      assert.throws(() => new TrustedBackendService(mismatchedStore, 'production'), /DITOLAK/);
      assert.throws(
        () => new TrustedBackendService(mismatchedStore, 'production', { allowProductionTarget: true }),
        /Service Production menolak store/
      );

      class ProductionTargetInMemoryStore extends InMemoryBackendStore {
        public override readonly projectId = PRODUCTION_PROJECT_ID;
        public override readonly databaseId = PRODUCTION_DATABASE_ID;
      }
      const prodStore = new ProductionTargetInMemoryStore();
      const prodSvc = new TrustedBackendService(prodStore, 'production', {
        allowProductionTarget: true,
      });
      assert.equal(prodSvc.isRegistrationEnabled(), false);

      // createBackendRouter Production membutuhkan allowProductionTarget: true dan /health melaporkan target Production tanpa fallback Legacy
      assert.throws(() => createBackendRouter({ store: prodStore, env: 'production' }), /DITOLAK/);
      const prodRouter = createBackendRouter({
        store: prodStore,
        service: prodSvc,
        env: 'production',
        allowProductionTarget: true,
      });
      const prodApp = express();
      prodApp.use(express.json());
      prodApp.use('/api', prodRouter);
      const healthRes = await request(prodApp).get('/api/health');
      // F-04 / F1-R4: Production /health menolak InMemoryBackendStore sebagai pengganti FirestoreBackendStore (503 DEGRADED + UNVERIFIED, tanpa fallback Legacy)
      assert.equal(healthRes.status, 503);
      assert.equal(healthRes.body.status, 'DEGRADED');
      assert.equal(healthRes.body.projectId, 'UNVERIFIED');
      assert.equal(healthRes.body.databaseId, 'UNVERIFIED');
      assert.equal(healthRes.body.environment, 'production');
      assert.equal(healthRes.body.iamSignBlobStatus, 'NOT_PROVEN');

      // Tidak deadlock di VERCEL_ENV=production: service Production menerima WIF Production valid
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL = '1';
      process.env.GCP_WORKLOAD_IDENTITY_PROVIDER = PRODUCTION_WIF_PROVIDER_RESOURCE_NAME;
      process.env.FIREBASE_PROJECT_ID = PRODUCTION_PROJECT_ID;
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL = PRODUCTION_SERVICE_ACCOUNT_EMAIL;
      process.env.VERCEL_OIDC_ISSUER = PRODUCTION_OIDC_ISSUER;
      process.env.VERCEL_OIDC_AUDIENCE = PRODUCTION_OIDC_AUDIENCE;
      process.env.VERCEL_OIDC_EXPECTED_SUB = PRODUCTION_OIDC_EXPECTED_SUBJECT;
      await prodStore.saveStudent({
        id: 'BFA-001',
        name: 'Azzam',
        nickname: 'Azzam',
        birthPlace: 'Karawang',
        birthDate: '2016-05-01',
        gender: 'L',
        parentName: 'Pak Budi',
        phone: '081234567890',
        classGroupId: 'U10',
        status: 'Aktif',
        joinedDate: '2026-01-01',
        position: 'Anchor',
        jerseyNumber: 7,
        avatar: '',
        documents: {},
        registrationStatus: 'DISETUJUI',
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = input.toString();
        if (url.includes('sts.googleapis.com')) {
          return new Response(JSON.stringify({ access_token: 'sts_prod_optin', expires_in: 3600 }), { status: 200 });
        }
        if (url.includes(':generateAccessToken')) {
          return new Response(JSON.stringify({ accessToken: 'sa_prod_optin' }), { status: 200 });
        }
        if (url.includes(':signBlob')) {
          return new Response(JSON.stringify({ signedBlob: Buffer.from('sig-prod-optin').toString('base64') }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      try {
        const prodAuth = await prodSvc.authenticateParentAndIssueToken({
          phone: '081234567890',
          studentId: 'BFA-001',
          oidcToken: createSignedStyleJwt(),
        });
        assert.equal(prodAuth.success, true);
        assert.equal(prodAuth.status, 'AUTHENTICATED');
        assert.ok(prodAuth.token && prodAuth.token.split('.').length === 3);

        // Service Legacy tetap tidak boleh memakai Production WIF / Production target
        const legacyStore = new InMemoryBackendStore();
        await legacyStore.saveStudent({
          id: 'BFA-001',
          name: 'Azzam',
          nickname: 'Azzam',
          birthPlace: 'Karawang',
          birthDate: '2016-05-01',
          gender: 'L',
          parentName: 'Pak Budi',
          phone: '081234567890',
          classGroupId: 'U10',
          status: 'Aktif',
          joinedDate: '2026-01-01',
          position: 'Anchor',
          jerseyNumber: 7,
          avatar: '',
          documents: {},
          registrationStatus: 'DISETUJUI',
        });
        const legacySvc = new TrustedBackendService(legacyStore, 'legacy');
        const legacyWithProdWif = await legacySvc.authenticateParentAndIssueToken({
          phone: '081234567890',
          studentId: 'BFA-001',
          oidcToken: createSignedStyleJwt(),
        });
        assert.equal(legacyWithProdWif.success, false);
        assert.equal(legacyWithProdWif.status, 'AUTH_TOKEN_FAILED');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    await testCase('34. [Blocker 2] OIDC expectedSubject fail-closed: wajib cocok bintangfutsal2026, menolak kosong dan project lain di Production', async () => {
      await restoreEnvAndApps();

      assert.equal(
        PRODUCTION_OIDC_EXPECTED_SUBJECT,
        'owner:bfa6:project:bintangfutsal2026:environment:production'
      );
      assert.equal(PRODUCTION_WIF_CONSTANTS.expectedSubject, PRODUCTION_OIDC_EXPECTED_SUBJECT);

      // assertValidDestinationWifTarget menolak expectedSubject kosong & project lain
      assert.doesNotThrow(() =>
        assertValidDestinationWifTarget({
          projectId: PRODUCTION_PROJECT_ID,
          databaseId: PRODUCTION_DATABASE_ID,
          serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
          wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
          expectedSubject: PRODUCTION_OIDC_EXPECTED_SUBJECT,
        })
      );
      assert.throws(
        () =>
          assertValidDestinationWifTarget({
            projectId: PRODUCTION_PROJECT_ID,
            databaseId: PRODUCTION_DATABASE_ID,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            expectedSubject: '',
          }),
        /expectedSubject/i
      );
      assert.throws(
        () =>
          assertValidDestinationWifTarget({
            projectId: PRODUCTION_PROJECT_ID,
            databaseId: PRODUCTION_DATABASE_ID,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            expectedSubject: 'owner:bfa6:project:other-project:environment:production',
          }),
        /expectedSubject/i
      );

      // VercelWifTokenService menolak expectedSubject kosong atau mismatch pada target Production
      process.env.VERCEL_OIDC_ISSUER = PRODUCTION_OIDC_ISSUER;
      process.env.VERCEL_OIDC_AUDIENCE = PRODUCTION_OIDC_AUDIENCE;
      assert.throws(
        () =>
          new VercelWifTokenService({
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionTarget: true,
            expectedSubject: '',
          }),
        /expectedSubject/i
      );
      assert.throws(
        () =>
          new VercelWifTokenService({
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionTarget: true,
            expectedSubject: 'owner:bfa6:project:other-project:environment:production',
          }),
        /expectedSubject/i
      );

      // Tanpa VERCEL_OIDC_EXPECTED_SUB di env maupun expectedSubject eksplisit -> HARUS fail-closed (ZERO silent fallback ke konstanta)
      delete process.env.VERCEL_OIDC_EXPECTED_SUB;
      assert.throws(
        () =>
          resolveEffectiveOidcValidationPolicy({
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionTarget: true,
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );

      assert.throws(
        () =>
          new VercelWifTokenService({
            wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
            serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionTarget: true,
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );

      await assert.rejects(
        () =>
          generateFirebaseCustomTokenKeyless({
            uid: 'parent_missing_sub',
            claims: { role: 'parent' },
            oidcToken: createSignedStyleJwt(),
            config: {
              wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
              serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
              projectId: PRODUCTION_PROJECT_ID,
              allowProductionTarget: true,
            },
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );

      // Dengan VERCEL_OIDC_EXPECTED_SUB eksplisit cocok bintangfutsal2026, subject project lain tetap ditolak
      process.env.VERCEL_OIDC_EXPECTED_SUB = PRODUCTION_OIDC_EXPECTED_SUBJECT;
      const prodServiceExplicitSub = new VercelWifTokenService({
        wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        projectId: PRODUCTION_PROJECT_ID,
        allowProductionTarget: true,
      });
      const enforcedPolicy = prodServiceExplicitSub.getEffectiveOidcValidationPolicy();
      assert.equal(enforcedPolicy?.expectedSubject, PRODUCTION_OIDC_EXPECTED_SUBJECT);
      assert.equal(enforcedPolicy?.requireExpectedSubject, true);

      const otherProjectToken = createSignedStyleJwt({
        sub: 'owner:bfa6:project:other-project:environment:production',
        environment: 'production',
      });
      await assert.rejects(
        () =>
          prodServiceExplicitSub.issueFirebaseCustomToken({
            uid: 'parent_other_proj',
            claims: { role: 'parent' },
            oidcToken: otherProjectToken,
          }),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );

      // VERCEL_OIDC_EXPECTED_SUB tidak disetel, kosong, atau salah pada env -> initFirebaseAdmin Production fail-closed
      process.env.GCP_WORKLOAD_IDENTITY_PROVIDER = PRODUCTION_WIF_PROVIDER_RESOURCE_NAME;
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL = PRODUCTION_SERVICE_ACCOUNT_EMAIL;
      delete process.env.VERCEL_OIDC_EXPECTED_SUB;
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /expectedSubject/i
      );

      process.env.VERCEL_OIDC_EXPECTED_SUB = 'owner:bfa6:project:wrong-slug:environment:production';
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /expectedSubject/i
      );
    });

    await testCase('35. [Blocker 3] Synthetic token bfa_parent_token_* ditolak keras pada VERCEL=1, VERCEL_ENV=production, NODE_ENV=production, dan router Production meski env emulator aktif', async () => {
      await restoreEnvAndApps();

      const store = new InMemoryBackendStore();
      await store.saveStudent({
        id: 'BFA-016',
        name: 'Fadhil',
        nickname: 'Fadhil',
        birthPlace: 'Karawang',
        birthDate: '2015-03-10',
        gender: 'L',
        parentName: 'Pak Ahmad',
        phone: '081200000160',
        classGroupId: 'U11',
        status: 'Aktif',
        joinedDate: '2025-01-01',
        position: 'Pivot',
        jerseyNumber: 16,
        avatar: '',
        documents: {},
        registrationStatus: 'DISETUJUI',
      });

      const makeLegacyApp = () => {
        const app = express();
        app.use(express.json());
        app.use('/api', createBackendRouter({ store, env: 'legacy' }));
        return app;
      };

      // A. VERCEL=1 + emulator env misconfigured -> HARUS DITOLAK pada autentikasi token (401 INVALID_TOKEN)
      process.env.NODE_ENV = 'test';
      process.env.VERCEL = '1';
      process.env.VITE_USE_EMULATOR = 'true';
      process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
      const vercelRes = await request(makeLegacyApp())
        .get('/api/coach/students')
        .set('Authorization', 'Bearer bfa_parent_token_BFA-016');
      assert.equal(vercelRes.status, 401);
      assert.equal(vercelRes.body?.error?.code, 'INVALID_TOKEN');

      // B. VERCEL_ENV=production + emulator env misconfigured -> HARUS DITOLAK (401 INVALID_TOKEN)
      delete process.env.VERCEL;
      process.env.VERCEL_ENV = 'production';
      const vercelProdEnvRes = await request(makeLegacyApp())
        .get('/api/coach/students')
        .set('Authorization', 'Bearer bfa_parent_token_BFA-016');
      assert.equal(vercelProdEnvRes.status, 401);
      assert.equal(vercelProdEnvRes.body?.error?.code, 'INVALID_TOKEN');

      // C. NODE_ENV=production + emulator env misconfigured -> HARUS DITOLAK (401 INVALID_TOKEN)
      delete process.env.VERCEL_ENV;
      process.env.NODE_ENV = 'production';
      const nodeProdRes = await request(makeLegacyApp())
        .get('/api/coach/students')
        .set('Authorization', 'Bearer bfa_parent_token_BFA-016');
      assert.equal(nodeProdRes.status, 401);
      assert.equal(nodeProdRes.body?.error?.code, 'INVALID_TOKEN');

      // D. Router Production opt-in bahkan dengan NODE_ENV=test + emulator env -> HARUS DITOLAK (401 INVALID_TOKEN)
      process.env.NODE_ENV = 'test';
      class ProdRouterStore extends InMemoryBackendStore {
        public override readonly projectId = PRODUCTION_PROJECT_ID;
        public override readonly databaseId = PRODUCTION_DATABASE_ID;
      }
      const prodRouterStore = new ProdRouterStore();
      await prodRouterStore.saveStudent({
        id: 'BFA-016',
        name: 'Fadhil',
        nickname: 'Fadhil',
        birthPlace: 'Karawang',
        birthDate: '2015-03-10',
        gender: 'L',
        parentName: 'Pak Ahmad',
        phone: '081200000160',
        classGroupId: 'U11',
        status: 'Aktif',
        joinedDate: '2025-01-01',
        position: 'Pivot',
        jerseyNumber: 16,
        avatar: '',
        documents: {},
        registrationStatus: 'DISETUJUI',
      });
      const prodApp = express();
      prodApp.use(express.json());
      prodApp.use(
        '/api',
        createBackendRouter({ store: prodRouterStore, env: 'production', allowProductionTarget: true })
      );
      const prodRouterRes = await request(prodApp)
        .get('/api/coach/students')
        .set('Authorization', 'Bearer bfa_parent_token_BFA-016');
      assert.equal(prodRouterRes.status, 401);
      assert.equal(prodRouterRes.body?.error?.code, 'INVALID_TOKEN');

      // E. Hanya diterima pada local test non-Vercel, non-Production (regresi unit test lokal -> lolos auth, masuk RBAC 403)
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      delete process.env.VITE_USE_EMULATOR;
      delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
      process.env.NODE_ENV = 'test';
      const localTestRbacRes = await request(makeLegacyApp())
        .get('/api/coach/students')
        .set('Authorization', 'Bearer bfa_parent_token_BFA-016');
      assert.equal(localTestRbacRes.status, 403);
      assert.equal(localTestRbacRes.body?.error?.code, 'PERMISSION_DENIED');
    });

    // ==================================================================
    // 6G. TAHAP D — CLOSE POST-PATCH SECURITY GAPS (EMULATOR BYPASS,
    //     MANDATORY WIF / NO ADC FALLBACK, VERCEL ENTRYPOINT GUARD,
    //     EXPLICIT expectedSubject, LEGACY VERCEL REGRESSION)
    // ==================================================================

    await testCase('36. [Tahap D] initFirebaseAdmin & getWifGoogleAuthForProject menolak seluruh env emulator sebelum cabang emulator dan mewajibkan Keyless WIF tanpa fallback applicationDefault()', async () => {
      await restoreEnvAndApps();

      const setValidProdWifEnv = () => {
        delete process.env.VERCEL;
        delete process.env.VERCEL_ENV;
        delete process.env.VERCEL_OIDC_TOKEN;
        delete process.env.VITE_USE_EMULATOR;
        delete process.env.VITE_DEV_TARGET;
        delete process.env.FIRESTORE_EMULATOR_HOST;
        delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
        process.env.GCP_WORKLOAD_IDENTITY_PROVIDER = PRODUCTION_WIF_PROVIDER_RESOURCE_NAME;
        process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL = PRODUCTION_SERVICE_ACCOUNT_EMAIL;
        process.env.VERCEL_OIDC_ISSUER = PRODUCTION_OIDC_ISSUER;
        process.env.VERCEL_OIDC_AUDIENCE = PRODUCTION_OIDC_AUDIENCE;
        process.env.VERCEL_OIDC_EXPECTED_SUB = PRODUCTION_OIDC_EXPECTED_SUBJECT;
      };

      // A. Emulator bypass rejection BEFORE emulator branch (VITE_USE_EMULATOR, FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST)
      for (const [envKey, envVal] of [
        ['VITE_USE_EMULATOR', 'true'],
        ['FIRESTORE_EMULATOR_HOST', '127.0.0.1:8085'],
        ['FIREBASE_AUTH_EMULATOR_HOST', '127.0.0.1:9099'],
      ] as const) {
        await restoreEnvAndApps();
        setValidProdWifEnv();
        process.env[envKey] = envVal;

        assert.throws(
          () =>
            initFirebaseAdmin({
              projectId: PRODUCTION_PROJECT_ID,
              allowProductionWifTarget: true,
            }),
          /emulator.*(ditolak|dilarang)/i,
          `initFirebaseAdmin Production harus menolak ${envKey}=${envVal}`
        );
        assert.equal(admin.apps.length, 0, `Tidak boleh masuk cabang emulator saat ${envKey} aktif`);

        assert.throws(
          () =>
            getWifGoogleAuthForProject(PRODUCTION_PROJECT_ID, PRODUCTION_SERVICE_ACCOUNT_EMAIL, {
              allowProductionWifTarget: true,
            }),
          /emulator.*(ditolak|dilarang)/i,
          `getWifGoogleAuthForProject Production harus menolak ${envKey}=${envVal}`
        );
      }

      // B. Missing GCP_WORKLOAD_IDENTITY_PROVIDER ditolak bahkan di luar Vercel (ZERO fallback ke applicationDefault())
      await restoreEnvAndApps();
      setValidProdWifEnv();
      delete process.env.GCP_WORKLOAD_IDENTITY_PROVIDER;
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /WIF Provider|Destination Target Guard/i
      );
      assert.equal(admin.apps.length, 0);
      assert.throws(
        () =>
          getWifGoogleAuthForProject(PRODUCTION_PROJECT_ID, PRODUCTION_SERVICE_ACCOUNT_EMAIL, {
            allowProductionWifTarget: true,
          }),
        /WIF Provider|Destination Target Guard/i
      );

      // C. Missing FIREBASE_SERVICE_ACCOUNT_EMAIL ditolak (ZERO silent fallback ke konstanta SA)
      await restoreEnvAndApps();
      setValidProdWifEnv();
      delete process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL;
      delete process.env.FIREBASE_SERVICE_ACCOUNT_ID;
      delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /Service Account|Destination Target Guard/i
      );
      assert.equal(admin.apps.length, 0);

      // D. Missing VERCEL_OIDC_EXPECTED_SUB ditolak (ZERO silent fallback ke konstanta subject)
      await restoreEnvAndApps();
      setValidProdWifEnv();
      delete process.env.VERCEL_OIDC_EXPECTED_SUB;
      assert.throws(
        () =>
          initFirebaseAdmin({
            projectId: PRODUCTION_PROJECT_ID,
            allowProductionWifTarget: true,
          }),
        /expectedSubject/i
      );
      assert.equal(admin.apps.length, 0);
      assert.throws(
        () =>
          getWifGoogleAuthForProject(PRODUCTION_PROJECT_ID, PRODUCTION_SERVICE_ACCOUNT_EMAIL, {
            allowProductionWifTarget: true,
          }),
        /expectedSubject/i
      );
    });

    await testCase('37. [Tahap D] api/_bfa-handler-entry.ts validateProductionRoutingPrerequisites menolak VERCEL_ENV != production, env emulator tertinggal, & env identitas Production kosong/mismatch', async () => {
      await restoreEnvAndApps();
      delete process.env.BFA_ALLOW_PRODUCTION_TARGET;
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL;
      delete process.env.VITE_USE_EMULATOR;
      delete process.env.FIRESTORE_EMULATOR_HOST;
      delete process.env.FIREBASE_AUTH_EMULATOR_HOST;

      const { validateProductionRoutingPrerequisites } = await import('../api/_bfa-handler-entry.js');
      await restoreEnvAndApps();

      const validProdEnv: NodeJS.ProcessEnv = {
        VERCEL_ENV: 'production',
        FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
        FIRESTORE_DATABASE_ID: PRODUCTION_DATABASE_ID,
        GCP_WORKLOAD_IDENTITY_PROVIDER: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        FIREBASE_SERVICE_ACCOUNT_EMAIL: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        VERCEL_OIDC_ISSUER: PRODUCTION_OIDC_ISSUER,
        VERCEL_OIDC_AUDIENCE: PRODUCTION_OIDC_AUDIENCE,
        VERCEL_OIDC_EXPECTED_SUB: PRODUCTION_OIDC_EXPECTED_SUBJECT,
      };

      // Valid lengkap -> lolos
      const validated = validateProductionRoutingPrerequisites(validProdEnv);
      assert.equal(validated.projectId, PRODUCTION_PROJECT_ID);
      assert.equal(validated.databaseId, PRODUCTION_DATABASE_ID);
      assert.equal(validated.serviceAccountEmail, PRODUCTION_SERVICE_ACCOUNT_EMAIL);
      assert.equal(validated.wifProviderResourceName, PRODUCTION_WIF_PROVIDER_RESOURCE_NAME);
      assert.equal(validated.oidcIssuer, PRODUCTION_OIDC_ISSUER);
      assert.equal(validated.oidcAudience, PRODUCTION_OIDC_AUDIENCE);
      assert.equal(validated.expectedSubject, PRODUCTION_OIDC_EXPECTED_SUBJECT);

      // VERCEL_ENV bukan 'production' -> ditolak
      for (const badVercelEnv of ['preview', 'development', '', undefined]) {
        assert.throws(
          () =>
            validateProductionRoutingPrerequisites({
              ...validProdEnv,
              VERCEL_ENV: badVercelEnv,
            }),
          /VERCEL_ENV="production"/
        );
      }

      // Env emulator tertinggal -> ditolak
      for (const emuPatch of [
        { VITE_USE_EMULATOR: 'true' },
        { VITE_DEV_TARGET: 'emulator' },
        { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8085' },
        { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' },
      ]) {
        assert.throws(
          () =>
            validateProductionRoutingPrerequisites({
              ...validProdEnv,
              ...emuPatch,
            }),
          /emulator tertinggal/i
        );
      }

      // Hilangkan satu per satu env identitas wajib -> semua harus ditolak (ZERO default konstanta)
      const requiredKeys: Array<keyof typeof validProdEnv> = [
        'FIREBASE_PROJECT_ID',
        'FIRESTORE_DATABASE_ID',
        'GCP_WORKLOAD_IDENTITY_PROVIDER',
        'FIREBASE_SERVICE_ACCOUNT_EMAIL',
        'VERCEL_OIDC_ISSUER',
        'VERCEL_OIDC_AUDIENCE',
        'VERCEL_OIDC_EXPECTED_SUB',
      ];
      for (const missingKey of requiredKeys) {
        const partial = { ...validProdEnv };
        delete partial[missingKey];
        assert.throws(
          () => validateProductionRoutingPrerequisites(partial),
          /PRODUCTION GUARD/,
          `Harus menolak jika ${String(missingKey)} hilang`
        );
      }

      // Swap Legacy project / Legacy database -> ditolak
      assert.throws(
        () =>
          validateProductionRoutingPrerequisites({
            ...validProdEnv,
            FIREBASE_PROJECT_ID: LEGACY_PROJECT_ID,
          }),
        /PRODUCTION GUARD/
      );
      assert.throws(
        () =>
          validateProductionRoutingPrerequisites({
            ...validProdEnv,
            FIRESTORE_DATABASE_ID: LEGACY_DATABASE_ID,
          }),
        /tertukar/i
      );
    });

    await testCase('38. [Tahap D] Regresi Legacy di Vercel (VERCEL=1 + VERCEL_ENV=production): tidak dipaksa subject bintangfutsal2026, tetap tolak preview/dev & tetap terisolasi dari Production', async () => {
      await restoreEnvAndApps();
      process.env.VERCEL = '1';
      process.env.VERCEL_ENV = 'production';
      delete process.env.VERCEL_OIDC_EXPECTED_SUB;

      const legacyPolicy = resolveEffectiveOidcValidationPolicy({
        projectId: LEGACY_PROJECT_ID,
        serviceAccountEmail: 'bfa-backend@future-wonder-jwh4c.iam.gserviceaccount.com',
        wifProviderResourceName:
          '//iam.googleapis.com/projects/111111111111/locations/global/workloadIdentityPools/legacy-pool/providers/legacy-prov',
        allowProductionTarget: false,
      });

      assert.ok(legacyPolicy);
      assert.equal(legacyPolicy.expectedSubject, undefined);
      assert.equal(legacyPolicy.rejectPreviewAndDev, true);
      assert.equal(legacyPolicy.requiredEnvironment, 'production');

      // Token production Legacy dengan project slug non-bintangfutsal2026 diterima
      const legacyProdToken = createSignedStyleJwt({
        sub: 'owner:bfa6:project:bfa-legacy-vercel-slug:environment:production',
        environment: 'production',
      });
      const legacyClaims = validateVercelOidcToken(legacyProdToken, legacyPolicy);
      assert.equal(legacyClaims.sub, 'owner:bfa6:project:bfa-legacy-vercel-slug:environment:production');

      // Token preview / dev pada Legacy VERCEL_ENV=production tetap ditolak
      const legacyPreviewToken = createSignedStyleJwt({
        sub: 'owner:bfa6:project:bfa-legacy-vercel-slug:environment:preview',
        environment: 'preview',
      });
      assert.throws(
        () => validateVercelOidcToken(legacyPreviewToken, legacyPolicy),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_ENVIRONMENT_REJECTED'
      );

      // Legacy yang menyetel expectedSubject sendiri tetap dihormati
      const legacyPinnedPolicy = resolveEffectiveOidcValidationPolicy({
        projectId: LEGACY_PROJECT_ID,
        serviceAccountEmail: 'bfa-backend@future-wonder-jwh4c.iam.gserviceaccount.com',
        wifProviderResourceName:
          '//iam.googleapis.com/projects/111111111111/locations/global/workloadIdentityPools/legacy-pool/providers/legacy-prov',
        expectedSubject: 'owner:bfa6:project:bfa-legacy-vercel-slug:environment:production',
        allowProductionTarget: false,
      });
      assert.equal(
        legacyPinnedPolicy?.expectedSubject,
        'owner:bfa6:project:bfa-legacy-vercel-slug:environment:production'
      );
      assert.equal(
        validateVercelOidcToken(legacyProdToken, legacyPinnedPolicy!).sub,
        'owner:bfa6:project:bfa-legacy-vercel-slug:environment:production'
      );

      // Production tetap menolak subject Legacy tersebut dan tetap wajib issuer/audience/expectedSubject eksplisit
      process.env.VERCEL_OIDC_ISSUER = PRODUCTION_OIDC_ISSUER;
      process.env.VERCEL_OIDC_AUDIENCE = PRODUCTION_OIDC_AUDIENCE;
      process.env.VERCEL_OIDC_EXPECTED_SUB = PRODUCTION_OIDC_EXPECTED_SUBJECT;
      const prodPolicyEnforced = resolveEffectiveOidcValidationPolicy({
        projectId: PRODUCTION_PROJECT_ID,
        serviceAccountEmail: PRODUCTION_SERVICE_ACCOUNT_EMAIL,
        wifProviderResourceName: PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
        allowProductionTarget: true,
      });
      assert.equal(prodPolicyEnforced?.expectedSubject, PRODUCTION_OIDC_EXPECTED_SUBJECT);
      assert.throws(
        () => validateVercelOidcToken(legacyProdToken, prodPolicyEnforced!),
        (err: any) => err instanceof OidcValidationError && err.code === 'OIDC_UNKNOWN_SUBJECT'
      );
    });

    console.log(`\n🎉 PHASE 3B.4 / 3B.4.3 / TAHAP D WIF PRODUCTION AUDIT & REMEDIATION SUITE SELESAI: ${passed} LULUS.`);
  } finally {
    await restoreEnvAndApps();
  }
}

runPhase3B4WifAuditTests().catch((err) => {
  console.error('Fatal Phase 3B.4 WIF Audit Test Error:', err);
  process.exit(1);
});
