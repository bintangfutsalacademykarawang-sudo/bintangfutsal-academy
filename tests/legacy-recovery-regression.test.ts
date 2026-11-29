/**
 * BFA HUB — LEGACY FIREBASE RECOVERY REGRESSION TEST SUITE
 * Target: future-wonder-jwh4c | Named DB: ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283
 * Production Lock: bfa-hub-production-2026 (strictly blocked)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  resolveFirebaseEnvironment,
  LEGACY_FIREBASE_PROJECT_ID,
  LEGACY_FIRESTORE_DATABASE_ID,
  LOCKED_PRODUCTION_PROJECT_ID,
  INITIAL_CONFIRMED_SEQUENCE as CLIENT_BASELINE_SEQUENCE,
  isClientStudentRegistrationEnabled,
  peekNextStudentId,
  saveNewStudentWithAtomicCounter,
} from '../src/firebase/index';
import { isBfaAdminUser, isBfaCoachUser } from '../src/firebase/authAdapter';
import { initFirebaseAdmin } from '../src/server/firebaseAdminInit';
import { LEGACY_PROJECT_ID, LEGACY_DATABASE_ID } from '../src/server/firestoreBackendStore';
import {
  VercelWifTokenService,
  LEGACY_SERVICE_ACCOUNT_EMAIL,
} from '../src/server/vercelWifService';
import { runWithOidcRequestHeaders, getRuntimeVercelOidcToken } from '../src/server/keylessWifSigner';
import {
  TrustedBackendService,
  InMemoryBackendStore,
  normalizeStudentIdInput,
  assertStagingBackendIsolation,
  getTodayWibDate,
  INITIAL_CONFIRMED_SEQUENCE as SERVER_BASELINE_SEQUENCE,
} from '../src/server/trustedBackendService';
import { createBackendRouter } from '../src/server/backendRouter';
import { matchesStudentSearch } from '../src/utils/studentSearch';

async function runLegacyRecoveryRegressionTests() {
  console.log('=== MENJALANKAN LEGACY FIREBASE RECOVERY REGRESSION SUITE ===\n');
  let passed = 0;

  const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      console.log(`✅ [PASS] ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`❌ [FAIL] ${name}:`, err?.message || err);
      process.exitCode = 1;
      throw err;
    }
  };

  // 1. Target project & exact named database ID (no typo versions, no static legacy JSON, no silent prod->legacy fallback)
  await test('1. Target Frontend & Backend konsisten pada Database ID tanpa typo & tanpa import statis config Legacy', () => {
    const exactDbId = 'ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283';
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'firebase-applet-config.json')), false);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'firebase-applet-config.example.json')), true);
    assert.equal(LEGACY_FIREBASE_PROJECT_ID, 'future-wonder-jwh4c');
    assert.equal(LEGACY_FIRESTORE_DATABASE_ID, exactDbId);
    assert.equal(LEGACY_PROJECT_ID, 'future-wonder-jwh4c');
    assert.equal(LEGACY_DATABASE_ID, exactDbId);
    assert.equal(LEGACY_SERVICE_ACCOUNT_EMAIL, 'bfa-backend@future-wonder-jwh4c.iam.gserviceaccount.com');
    assert.ok(!exactDbId.includes('e02d4f35'));
    assert.ok(!exactDbId.includes('9fa5b9a78283'));

    // MODE=production tanpa env eksplisit wajib FAIL-CLOSED (tidak boleh silent fallback ke Legacy)
    assert.throws(
      () => resolveFirebaseEnvironment({ PROD: true, MODE: 'production' }),
      /FAIL-CLOSED/
    );

    // Explicit legacy env injection tetap terverifikasi dengan Database ID persis
    const legacyResolved = resolveFirebaseEnvironment({
      MODE: 'production',
      PROD: true,
      VITE_FIREBASE_ENV: 'legacy',
      VITE_FIREBASE_PROJECT_ID: 'future-wonder-jwh4c',
      VITE_FIREBASE_DATABASE_ID: exactDbId,
      VITE_FIREBASE_API_KEY: 'synthetic-test-web-api-key-not-secret',
      VITE_FIREBASE_APP_ID: '1:999999999999:web:syntheticlegacytest01',
      VITE_FIREBASE_AUTH_DOMAIN: 'future-wonder-jwh4c.firebaseapp.com',
    });
    assert.equal(legacyResolved.target, 'legacy');
    assert.equal(legacyResolved.config.projectId, 'future-wonder-jwh4c');
    assert.equal(legacyResolved.config.firestoreDatabaseId, exactDbId);
  });

  // 2. Zero default forcing to bfa-hub-staging
  await test('2. Tidak ada pemaksaan default ke bfa-hub-staging di Frontend maupun Backend', () => {
    assert.throws(
      () => resolveFirebaseEnvironment({ DEV: true, MODE: 'development', VITE_USE_STAGING: 'true' }),
      /FAIL-CLOSED/
    );
    assert.throws(
      () => initFirebaseAdmin({ projectId: 'bfa-hub-staging' }),
      /ditolak/
    );
  });

  // 3. Production Lock enforcement
  await test('3. Fail-closed Production Lock memblokir bfa-hub-production-2026 di semua layer', () => {
    assert.equal(LOCKED_PRODUCTION_PROJECT_ID, 'bfa-hub-production-2026');
    assert.throws(
      () => resolveFirebaseEnvironment({ PROD: true, VITE_FIREBASE_PROJECT_ID: 'bfa-hub-production-2026' }),
      /PRODUCTION LOCK/
    );
    assert.throws(
      () => initFirebaseAdmin({ projectId: 'bfa-hub-production-2026' }),
      /PRODUCTION LOCK/
    );
    assert.throws(
      () => assertStagingBackendIsolation('production'),
      /bfa-hub-production-2026/
    );
    assert.throws(
      () => createBackendRouter({ env: 'production' }),
      /bfa-hub-production-2026/
    );
    const wif = new VercelWifTokenService();
    assert.throws(
      () =>
        wif.createWifGoogleAuth({
          wifProviderResourceName: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/pr',
          serviceAccountEmail: 'bfa-backend@bfa-hub-production-2026.iam.gserviceaccount.com',
          projectId: 'bfa-hub-production-2026',
        }),
      /dikunci|PRODUCTION/i
    );
  });

  // 4. WIF fail-closed & audience separation
  await test('4. WIF menolak VERCEL_OIDC_AUDIENCE sebagai provider resource name dan tidak mengarang pool/provider', async () => {
    const wif = new VercelWifTokenService({
      wifProviderResourceName: 'https://vercel.com/bintang-futsal-academy',
      oidcAudience: 'https://vercel.com/bintang-futsal-academy',
      serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
      projectId: LEGACY_PROJECT_ID,
    });
    assert.equal(wif.getConfiguredOidcAudience(), 'https://vercel.com/bintang-futsal-academy');
    assert.equal(wif.isWifConfigured(), false);
    assert.throws(
      () =>
        wif.createWifGoogleAuth({
          wifProviderResourceName: 'https://vercel.com/bintang-futsal-academy',
          serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
          projectId: LEGACY_PROJECT_ID,
        }),
      /\/\/iam\.googleapis\.com\//
    );
    await assert.rejects(
      () => wif.getGoogleStsAccessToken({ oidcToken: 'oidc-dummy' }),
      /\/\/iam\.googleapis\.com\//
    );

    const wifEmpty = new VercelWifTokenService({
      wifProviderResourceName: '',
      serviceAccountEmail: LEGACY_SERVICE_ACCOUNT_EMAIL,
      projectId: LEGACY_PROJECT_ID,
    });
    assert.equal(wifEmpty.isWifConfigured(), false);
    await assert.rejects(
      () => wifEmpty.getGoogleStsAccessToken({ oidcToken: 'oidc-dummy' }),
      /GCP_WORKLOAD_IDENTITY_PROVIDER/
    );
  });

  // 5. Concurrent request-scoped OIDC header isolation
  await test('5. Penerusan x-vercel-oidc-token terisolasi per-request tanpa cross-request bleed', async () => {
    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      const results = await Promise.all([
        new Promise<string | null>((resolve) => {
          runWithOidcRequestHeaders({ 'x-vercel-oidc-token': 'oidc-req-alpha' }, async () => {
            await new Promise((r) => setTimeout(r, 25));
            resolve(await getRuntimeVercelOidcToken());
          });
        }),
        new Promise<string | null>((resolve) => {
          runWithOidcRequestHeaders({ 'x-vercel-oidc-token': 'oidc-req-beta' }, async () => {
            await new Promise((r) => setTimeout(r, 5));
            resolve(await getRuntimeVercelOidcToken());
          });
        }),
      ]);

      assert.deepEqual(results, ['oidc-req-alpha', 'oidc-req-beta']);
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }
  });

  // 6. Synthetic parent token strictly rejected outside NODE_ENV=test & emulator
  await test('6. Token sintetis bfa_parent_token_* ditolak di runtime non-test dan Vercel runtime', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVercel = process.env.VERCEL;
    const prevEmulator = process.env.VITE_USE_EMULATOR;
    const prevAuthEmu = process.env.FIREBASE_AUTH_EMULATOR_HOST;

    try {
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
      const service = new TrustedBackendService(store, 'legacy');
      const router = createBackendRouter({ store, service, env: 'legacy' });
      const app = express();
      app.use(express.json());
      app.use('/api', router);

      // Simulate Vercel staging/preview runtime (NODE_ENV=development, VERCEL=1)
      process.env.NODE_ENV = 'development';
      process.env.VERCEL = '1';
      delete process.env.VITE_USE_EMULATOR;
      delete process.env.FIREBASE_AUTH_EMULATOR_HOST;

      const tokenRes = await service.authenticateParentAndIssueToken({
        phone: '081200000160',
        studentId: 'BFA-016',
      });
      assert.equal(tokenRes.success, false);
      assert.equal(tokenRes.status, 'AUTH_TOKEN_FAILED');

      const attRes = await request(app)
        .post('/api/attendance/record')
        .set('Authorization', 'Bearer bfa_parent_token_BFA-016_12345')
        .send({ studentId: 'BFA-016', date: '2026-10-10', status: 'HADIR' });
      assert.equal(attRes.status, 401);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
      if (prevEmulator === undefined) delete process.env.VITE_USE_EMULATOR;
      else process.env.VITE_USE_EMULATOR = prevEmulator;
      if (prevAuthEmu === undefined) delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
      else process.env.FIREBASE_AUTH_EMULATOR_HOST = prevAuthEmu;
    }
  });

  // 7. passwordHash enforcement (salted scrypt, case-sensitive) & non-leakage
  await test('7. Kata sandi siswa disimpan sebagai hash salted scrypt, divalidasi case-sensitive, dan tidak pernah bocor', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent({
      id: 'BFA-025',
      name: 'Rafi Pratama',
      nickname: 'Rafi',
      birthPlace: 'Karawang',
      birthDate: '2015-05-05',
      gender: 'L',
      parentName: 'Ibu Sari',
      phone: '081311112222',
      classGroupId: 'U11',
      status: 'Aktif',
      joinedDate: '2025-01-01',
      position: 'Anchor',
      jerseyNumber: 25,
      avatar: '',
      documents: {},
      registrationStatus: 'DISETUJUI',
    });
    const service = new TrustedBackendService(store, 'legacy');
    await service.setStudentCustomPasswordByAdmin('BFA-025', 'RahasiaBFA2026', 'Admin BFA');

    const storedSec = await store.getStudentSecurity('BFA-025');
    assert.ok(storedSec?.passwordHash?.startsWith('scrypt$'));
    assert.equal(storedSec?.customPassword, undefined);

    const missingPass = await service.authenticateParentAndIssueToken({
      phone: '081311112222',
      studentId: 'BFA-025',
      customTokenSigner: async () => 'signed-ok',
    });
    assert.equal(missingPass.success, false);
    assert.equal(missingPass.status, 'INVALID_CREDENTIALS');
    assert.equal(missingPass.requiresPassword, undefined);
    assert.ok(!JSON.stringify(missingPass).includes('RahasiaBFA2026'));

    const wrongPass = await service.authenticateParentAndIssueToken({
      phone: '081311112222',
      studentId: 'BFA-025',
      password: 'salah',
      customTokenSigner: async () => 'signed-ok',
    });
    assert.equal(wrongPass.success, false);
    assert.equal(wrongPass.status, 'INVALID_CREDENTIALS');
    assert.equal(wrongPass.requiresPassword, undefined);
    assert.ok(!JSON.stringify(wrongPass).includes('RahasiaBFA2026'));

    // H-05: Case-sensitive — huruf kecil semua wajib ditolak
    const wrongCasePass = await service.authenticateParentAndIssueToken({
      phone: '081311112222',
      studentId: 'BFA-025',
      password: 'rahasiabfa2026',
      customTokenSigner: async () => 'signed-ok',
    });
    assert.equal(wrongCasePass.success, false);
    assert.equal(wrongCasePass.status, 'INVALID_CREDENTIALS');
    assert.equal(wrongCasePass.requiresPassword, undefined);

    const rightPass = await service.authenticateParentAndIssueToken({
      phone: '081311112222',
      studentId: 'BFA-025',
      password: 'RahasiaBFA2026',
      customTokenSigner: async () => 'signed-ok',
    });
    assert.equal(rightPass.success, true);
    assert.equal(rightPass.token, 'signed-ok');
    assert.ok(!JSON.stringify(rightPass).includes('RahasiaBFA2026'));
  });

  // 8. Student ID normalization & sibling resolution + validSiblings scoping
  await test('8. Normalisasi NIS (BFA016 / 016 / 16 -> BFA-016) & pembatasan sibling terverifikasi', async () => {
    assert.equal(normalizeStudentIdInput('BFA016'), 'BFA-016');
    assert.equal(normalizeStudentIdInput('016'), 'BFA-016');
    assert.equal(normalizeStudentIdInput('16'), 'BFA-016');
    assert.equal(normalizeStudentIdInput('bfa 005'), 'BFA-005');

    const store = new InMemoryBackendStore();
    await store.saveStudent({
      id: 'BFA-016',
      name: 'Anak Satu',
      nickname: 'Satu',
      birthPlace: 'Karawang',
      birthDate: '2015-01-01',
      gender: 'L',
      parentName: 'Wali',
      phone: '081200001111',
      classGroupId: 'U11',
      status: 'Aktif',
      joinedDate: '2025-01-01',
      position: 'Pivot',
      jerseyNumber: 1,
      avatar: '',
      documents: {},
      registrationStatus: 'DISETUJUI',
    });
    await store.saveStudent({
      id: 'BFA-084',
      name: 'Anak Pending',
      nickname: 'Pending',
      birthPlace: 'Karawang',
      birthDate: '2017-01-01',
      gender: 'L',
      parentName: 'Wali',
      phone: '081200001111',
      classGroupId: 'U9',
      status: 'Non-Aktif',
      joinedDate: '2026-01-01',
      position: 'Pivot',
      jerseyNumber: 2,
      avatar: '',
      documents: {},
      registrationStatus: 'MENUNGGU_VERIFIKASI',
    });

    const service = new TrustedBackendService(store, 'legacy');
    const loginRes = await service.authenticateParentAndIssueToken({
      phone: '+62 812-0000-1111',
      studentId: '16',
      customTokenSigner: async () => 'signed-parent-token',
    });
    assert.equal(loginRes.success, true);
    assert.equal(loginRes.user?.studentId, 'BFA-016');
    assert.deepEqual(loginRes.user?.claims.studentIds, ['BFA-016']);
    assert.deepEqual(
      loginRes.siblings?.map((s) => s.id),
      ['BFA-016']
    );
  });

  // 9. POST /api/auth/login-admin returns 410 DEPRECATED_ENDPOINT
  await test('9. Endpoint legacy POST /api/auth/login-admin mengembalikan 410 DEPRECATED_ENDPOINT', async () => {
    const store = new InMemoryBackendStore();
    const router = createBackendRouter({ store, env: 'legacy' });
    const app = express();
    app.use(express.json());
    app.use('/api', router);

    const res = await request(app).post('/api/auth/login-admin').send({ email: 'admin@bfa.id', password: 'x' });
    assert.equal(res.status, 410);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error?.code, 'DEPRECATED_ENDPOINT');
  });

  // 10. Coach role claims & Router RBAC
  await test('10. Peran Coach dikenali tanpa Admin claims dan diizinkan presensi tapi ditolak rute keuangan', async () => {
    assert.equal(isBfaCoachUser({ role: 'coach' }), true);
    assert.equal(isBfaCoachUser({ coach: true }), true);
    assert.equal(isBfaAdminUser({ role: 'coach', coach: true }), false);
    assert.equal(isBfaCoachUser({ role: 'admin', coach: true }), false);

    const store = new InMemoryBackendStore();
    await store.saveStudent({
      id: 'BFA-001',
      name: 'Siswa Satu',
      nickname: 'Satu',
      birthPlace: 'Karawang',
      birthDate: '2015-01-01',
      gender: 'L',
      parentName: 'Wali',
      phone: '081111111111',
      classGroupId: 'U11',
      status: 'Aktif',
      joinedDate: '2025-01-01',
      position: 'Pivot',
      jerseyNumber: 7,
      avatar: '',
      documents: {},
      registrationStatus: 'DISETUJUI',
    });

    const todayWib = getTodayWibDate();
    await store.saveCoach({
      id: 'COA-001',
      userId: 'coach-1',
      email: 'coach@bfa.id',
      name: 'Coach Satu',
      phone: '-',
      specialization: 'Teknik Dasar',
      classGroups: ['U11'],
      joinedDate: '2025-01-01',
      status: 'Aktif',
    } as any);

    const router = createBackendRouter({
      store,
      env: 'legacy',
      tokenVerifier: async (token) => {
        if (token === 'valid-coach-jwt') {
          return { uid: 'coach-1', claims: { role: 'coach', coach: true }, email: 'coach@bfa.id' };
        }
        return { uid: 'parent-1', claims: { role: 'parent', studentId: 'BFA-001' } };
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api', router);

    const coachAttend = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer valid-coach-jwt')
      .send({ studentId: 'BFA-001', date: todayWib, status: 'HADIR' });
    assert.equal(coachAttend.status, 200);
    assert.equal(coachAttend.body.success, true);

    const parentAttend = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer valid-parent-jwt')
      .send({ studentId: 'BFA-001', date: todayWib, status: 'HADIR' });
    assert.equal(parentAttend.status, 403);

    const coachPay = await request(app)
      .post('/api/invoices/pay')
      .set('Authorization', 'Bearer valid-coach-jwt')
      .send({ invoiceId: 'INV-1', amount: 15000, method: 'Tunai', staff: 'Coach' });
    assert.equal(coachPay.status, 403);

    const coachApprove = await request(app)
      .post('/api/payment-verifications/approve')
      .set('Authorization', 'Bearer valid-coach-jwt')
      .send({ requestId: 'REQ-1', verifiedBy: 'Coach' });
    assert.equal(coachApprove.status, 403);
  });

  // 11. Null-safe search + WhatsApp phone search
  await test('11. Pencarian siswa aman untuk field kosong/legacy dan mendukung pencarian nomor WhatsApp', () => {
    const legacyStudent = {
      id: 'BFA-050',
      name: 'Arkananta',
      phone: '081200000160',
    };
    assert.equal(matchesStudentSearch(legacyStudent, 'arkan'), true);
    assert.equal(matchesStudentSearch(legacyStudent, '050'), true);
    assert.equal(matchesStudentSearch(legacyStudent, '0812-0000'), true);
    assert.equal(matchesStudentSearch(legacyStudent, '00000160'), true);
    assert.equal(matchesStudentSearch({}, 'budi'), false);
    assert.equal(matchesStudentSearch({}, ''), true);
  });

  // 12. Baseline NIS sequence 83 -> BFA-084+ (saat explicitly enabled in-memory)
  await test('12. Baseline penomoran NIS dipertahankan di 83 sehingga registrasi baru mulai dari BFA-084 saat diizinkan', async () => {
    assert.equal(CLIENT_BASELINE_SEQUENCE, 83);
    assert.equal(SERVER_BASELINE_SEQUENCE, 83);

    const store = new InMemoryBackendStore();
    const service = new TrustedBackendService(store, 'legacy', { allowRegistrationForTest: true });
    const created = await service.registerStudentAndIncrementCounter({
      name: 'Calon Atlet Baru',
      birthPlace: 'Karawang',
      birthDate: '2016-06-15',
      gender: 'L',
      parentName: 'Bpk. Rudi',
      phone: '081299988877',
      classGroupId: 'U10',
      jerseyNumber: 9,
    });
    assert.equal(created.generatedId, 'BFA-084');
  });

  // 13. Static verification of firestore.rules
  await test('13. firestore.rules mendukung klaim array studentIds pada isOwner dan mempertahankan default-deny', () => {
    const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
    const rulesContent = fs.readFileSync(rulesPath, 'utf8');
    assert.ok(rulesContent.includes("'studentIds' in request.auth.token"));
    assert.ok(rulesContent.includes('studentId in request.auth.token.studentIds'));
    assert.ok(rulesContent.includes('allow read, write: if false;'));
  });

  // 14. Fail-closed student registration lock default & zero writes
  await test('14. Pendaftaran siswa baru terkunci secara default (REGISTRATION_DISABLED 503) tanpa mutasi store', async () => {
    const prevFlag = process.env.BFA_ENABLE_STUDENT_REGISTRATION;
    const prevViteFlag = process.env.VITE_ENABLE_STUDENT_REGISTRATION;
    delete process.env.BFA_ENABLE_STUDENT_REGISTRATION;
    delete process.env.VITE_ENABLE_STUDENT_REGISTRATION;

    try {
      assert.equal(isClientStudentRegistrationEnabled(), false);
      assert.equal(await peekNextStudentId(), null);

      await assert.rejects(
        () =>
          saveNewStudentWithAtomicCounter({
            name: 'Calon Ditolak',
            birthPlace: 'Karawang',
            birthDate: '2015-05-05',
            gender: 'L',
            parentName: 'Wali',
            phone: '081234567890',
            classGroupId: 'U11',
            jerseyNumber: 8,
            documents: {},
            avatar: '',
          }),
        (err: any) => err?.code === 'REGISTRATION_DISABLED' && err?.statusCode === 503
      );

      let saveStudentCalls = 0;
      let setCounterCalls = 0;
      let atomicRegCalls = 0;
      const baseStore = new InMemoryBackendStore();
      const spyStore: any = {
        projectId: 'demo-bfa-hub',
        databaseId: '(default)',
        getStudentCounter: () => baseStore.getStudentCounter(),
        setStudentCounter: async (n: number) => {
          setCounterCalls++;
          return baseStore.setStudentCounter(n);
        },
        getStudent: (id: string) => baseStore.getStudent(id),
        saveStudent: async (s: any) => {
          saveStudentCalls++;
          return baseStore.saveStudent(s);
        },
        listStudents: () => baseStore.listStudents(),
        getInvoice: (id: string) => baseStore.getInvoice(id),
        saveInvoice: (i: any) => baseStore.saveInvoice(i),
        listInvoicesByStudent: (id: string) => baseStore.listInvoicesByStudent(id),
        getAttendance: (id: string) => baseStore.getAttendance(id),
        saveAttendance: (a: any) => baseStore.saveAttendance(a),
        saveInvoicePayment: (p: any) => baseStore.saveInvoicePayment(p),
        saveCashMutation: (m: any) => baseStore.saveCashMutation(m),
        getPaymentVerification: (id: string) => baseStore.getPaymentVerification(id),
        savePaymentVerification: (r: any) => baseStore.savePaymentVerification(r),
        registerStudentAtomic: async (p: any, role: any) => {
          atomicRegCalls++;
          return baseStore.registerStudentAtomic(p, role);
        },
      };

      const lockedService = new TrustedBackendService(spyStore, 'legacy');
      assert.equal(lockedService.isRegistrationEnabled(), false);

      await assert.rejects(
        () =>
          lockedService.registerStudentAndIncrementCounter({
            name: 'Calon Ditolak Server',
            birthPlace: 'Karawang',
            birthDate: '2015-05-05',
            gender: 'L',
            parentName: 'Wali',
            phone: '081234567890',
            classGroupId: 'U11',
            jerseyNumber: 8,
          }),
        (err: any) => err?.code === 'REGISTRATION_DISABLED' && err?.statusCode === 503
      );

      const router = createBackendRouter({ store: spyStore, service: lockedService, env: 'legacy' });
      const app = express();
      app.use(express.json());
      app.use('/api', router);

      const postReg = await request(app).post('/api/students/register').send({
        name: 'Bypass Attempt',
        birthDate: '2015-01-01',
        phone: '081234567890',
      });
      assert.equal(postReg.status, 503);
      assert.equal(postReg.body.success, false);
      assert.equal(postReg.body.error?.code, 'REGISTRATION_DISABLED');

      const getNextId = await request(app).get('/api/students/next-id');
      assert.equal(getNextId.status, 503);
      assert.equal(getNextId.body.success, false);
      assert.equal(getNextId.body.status, 'REGISTRATION_DISABLED');
      assert.equal(getNextId.body.nextId, null);
      assert.notEqual(getNextId.body.nextId, 'BFA-084');

      assert.equal(saveStudentCalls, 0);
      assert.equal(setCounterCalls, 0);
      assert.equal(atomicRegCalls, 0);
      assert.equal((await baseStore.listStudents()).length, 0);
      assert.equal(await baseStore.getStudentCounter(), 83);
    } finally {
      if (prevFlag !== undefined) process.env.BFA_ENABLE_STUDENT_REGISTRATION = prevFlag;
      if (prevViteFlag !== undefined) process.env.VITE_ENABLE_STUDENT_REGISTRATION = prevViteFlag;
    }
  });

  // 15. Cloud target refuses allowRegistrationForTest bypass & next-id returns COUNTER_UNVERIFIED when DB fails
  await test('15. Cloud target menolak bypass allowRegistrationForTest dan /next-id mengembalikan COUNTER_UNVERIFIED (503) jika Firestore gagal dibaca', async () => {
    const cloudLikeStore = new InMemoryBackendStore();
    (cloudLikeStore as any).projectId = 'future-wonder-jwh4c';
    const cloudService = new TrustedBackendService(cloudLikeStore, 'legacy', { allowRegistrationForTest: true });
    assert.equal(cloudService.isRegistrationEnabled(), false);

    await assert.rejects(
      () =>
        cloudService.registerStudentAndIncrementCounter({
          name: 'Cloud Bypass',
          birthPlace: 'Karawang',
          birthDate: '2015-01-01',
          gender: 'L',
          parentName: 'Wali',
          phone: '081234567890',
          classGroupId: 'U11',
          jerseyNumber: 1,
        }),
      (err: any) => err?.code === 'REGISTRATION_DISABLED'
    );

    const failingStore = new InMemoryBackendStore();
    failingStore.getStudentCounter = async () => {
      throw new Error('PERMISSION_DENIED');
    };
    const enabledOnFailRouter = createBackendRouter({
      store: failingStore,
      env: 'legacy',
      allowRegistrationForTest: true,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', enabledOnFailRouter);

    const resNextId = await request(app).get('/api/students/next-id');
    assert.equal(resNextId.status, 503);
    assert.equal(resNextId.body.success, false);
    assert.equal(resNextId.body.status, 'COUNTER_UNVERIFIED');
    assert.equal(resNextId.body.nextId, null);
    assert.equal(resNextId.body.error?.code, 'COUNTER_UNVERIFIED');
  });

  // 16. Existing parent login, reading students & attendance work normally while registration is locked
  await test('16. Login Orang Tua, pembacaan siswa lama, dan absensi tetap berfungsi normal saat registrasi dikunci', async () => {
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

    const todayWib = getTodayWibDate();
    await store.saveCoach({
      id: 'COA-001',
      userId: 'coach-1',
      email: 'coach@bfa.id',
      name: 'Coach Satu',
      phone: '-',
      specialization: 'Teknik Dasar',
      classGroups: ['U11'],
      joinedDate: '2025-01-01',
      status: 'Aktif',
    } as any);

    const lockedService = new TrustedBackendService(store, 'legacy');
    assert.equal(lockedService.isRegistrationEnabled(), false);

    const router = createBackendRouter({
      store,
      service: lockedService,
      env: 'legacy',
      tokenVerifier: async () => ({
        uid: 'coach-1',
        claims: { role: 'coach', coach: true },
        email: 'coach@bfa.id',
      }),
    });
    const app = express();
    app.use(express.json());
    app.use('/api', router);

    const parentLoginRes = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: '16' });
    assert.equal(parentLoginRes.status, 200);
    assert.equal(parentLoginRes.body.success, true);
    assert.equal(parentLoginRes.body.user?.studentId, 'BFA-016');

    const attRes = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-jwt')
      .send({ studentId: 'BFA-016', date: todayWib, status: 'HADIR' });
    assert.equal(attRes.status, 200);
    assert.equal(attRes.body.success, true);
    assert.equal(attRes.body.invoice?.amount, 15000);
  });

  console.log(`\n🎉 LEGACY RECOVERY & REGISTRATION LOCK REGRESSION SUITE SELESAI: ${passed}/16 LULUS.`);
}

runLegacyRecoveryRegressionTests().catch((err) => {
  console.error('Regression test failed:', err);
  process.exit(1);
});
