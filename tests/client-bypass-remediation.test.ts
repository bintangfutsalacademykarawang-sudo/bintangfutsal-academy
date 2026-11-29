/**
 * BFA HUB — CLIENT SDK BYPASS REMEDIATION REGRESSION SUITE
 * Memverifikasi seluruh proteksi kode lokal pasca-remediasi Client SDK Bypass:
 * - firestore.rules memblokir semua direct Client SDK create (/students) dan write (/system)
 * - saveStudentToFirestore() bersifat update-only (memakai updateDoc, tanpa setDoc fallback)
 * - saveNewStudentWithAtomicCounter() tidak menulis Firestore via Client SDK
 * - Backend /api/students/register & /api/admin/students/register menegakkan registration lock, COUNTER_UNVERIFIED 503, dan RBAC
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import {
  saveStudentToFirestore,
  saveNewStudentWithAtomicCounter,
  peekNextStudentId,
} from '../src/firebase';
import {
  TrustedBackendService,
  InMemoryBackendStore,
} from '../src/server/trustedBackendService';
import { createBackendRouter } from '../src/server/backendRouter';
import { FirestoreBackendStore } from '../src/server/firestoreBackendStore';

async function runRemediationTests() {
  let passed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed++;
    console.log(`✅ [PASS] ${name}`);
  }

  console.log('=== MENJALANKAN CLIENT SDK BYPASS REMEDIATION REGRESSION SUITE ===\n');

  await test('1. firestore.rules memblokir total direct Client SDK create (/students), mutasi PII/password, dan write (/system)', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const studentsMatch = rules.match(/match \/students\/\{studentId\}\s*\{([\s\S]*?)\n\s*\}/);
    assert.ok(studentsMatch, 'Blok match /students/{studentId} harus ditemukan');
    const normStudentsBlock = studentsMatch[1].replace(/\s+/g, ' ');
    assert.ok(normStudentsBlock.includes('allow create: if false;'), 'students wajib allow create: if false');
    assert.ok(normStudentsBlock.includes('allow delete: if false;'), 'students wajib allow delete: if false (backend-only)');
    assert.ok(
      normStudentsBlock.includes("!request.resource.data.diff(resource.data).affectedKeys().hasAny([ 'customPassword', 'hasCustomPassword', 'phone', 'birthPlace', 'birthDate', 'documents' ])") ||
        normStudentsBlock.includes("!request.resource.data.diff(resource.data).affectedKeys().hasAny(['customPassword', 'hasCustomPassword', 'phone', 'birthPlace', 'birthDate', 'documents'])"),
      'students update wajib memblokir mutasi PII, customPassword, dan hasCustomPassword melalui Client SDK'
    );
    assert.ok(!normStudentsBlock.includes("request.resource.data.registrationStatus == 'MENUNGGU_VERIFIKASI'"));

    const systemMatch = rules.match(/match \/system\/\{docId\}\s*\{([\s\S]*?)\n\s*\}/);
    assert.ok(systemMatch, 'Blok match /system/{docId} harus ditemukan');
    assert.ok(systemMatch[1].includes('allow read: if isValidId(docId) && isAdmin();'));
    assert.ok(systemMatch[1].includes('allow write: if false;'));
    assert.ok(!systemMatch[1].includes('allow read, write:'));

    // Pastikan tidak ada wildcard permissive
    assert.ok(!/allow\s+(read|write|create|update|delete)[^;]*if\s+true\s*;/.test(rules));
    assert.ok(rules.includes('allow read, write: if false;'));
  });

  await test('2. saveStudentToFirestore merutekan pembaruan lewat Trusted Backend (tanpa setDoc/updateDoc Client SDK) dan menolak ID tidak valid', async () => {
    const firebaseIdxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/firebase/index.ts'), 'utf8');
    const fnMatch = firebaseIdxSrc.match(/export async function saveStudentToFirestore[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'saveStudentToFirestore harus ada');
    assert.ok(
      fnMatch[0].includes('callTrustedBackendJson') && fnMatch[0].includes('/admin/students/'),
      'saveStudentToFirestore wajib memakai endpoint Trusted Backend /admin/students/:id'
    );
    assert.ok(!fnMatch[0].includes('setDoc('), 'saveStudentToFirestore DILARANG memakai setDoc');
    assert.ok(!fnMatch[0].includes('updateDoc('), 'saveStudentToFirestore DILARANG menulis PII langsung lewat updateDoc');

    await assert.rejects(
      () => saveStudentToFirestore({ id: '' } as any),
      /tidak valid/i
    );
  });

  await test('3. saveNewStudentWithAtomicCounter tidak berisi transaksi/penulisan Client SDK Firestore dan terkunci 503', async () => {
    const firebaseIdxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/firebase/index.ts'), 'utf8');
    const fnMatch = firebaseIdxSrc.match(/export async function saveNewStudentWithAtomicCounter[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'saveNewStudentWithAtomicCounter harus ada');
    assert.ok(!fnMatch[0].includes('runTransaction('), 'Tidak boleh ada runTransaction Client SDK di saveNewStudentWithAtomicCounter');
    assert.ok(!fnMatch[0].includes('transaction.set('), 'Tidak boleh ada transaction.set di saveNewStudentWithAtomicCounter');

    const prevBfa = process.env.BFA_ENABLE_STUDENT_REGISTRATION;
    const prevVite = process.env.VITE_ENABLE_STUDENT_REGISTRATION;
    delete process.env.BFA_ENABLE_STUDENT_REGISTRATION;
    delete process.env.VITE_ENABLE_STUDENT_REGISTRATION;

    try {
      await assert.rejects(
        () =>
          saveNewStudentWithAtomicCounter({
            name: 'Test Locked',
            birthPlace: 'Karawang',
            birthDate: '2015-01-01',
            gender: 'L',
            parentName: 'Wali',
            phone: '081234567890',
            classGroupId: 'U11',
            jerseyNumber: 7,
            documents: {},
            avatar: '',
          }),
        (err: any) => err?.code === 'REGISTRATION_DISABLED' && err?.statusCode === 503
      );

      // Even if VITE_ENABLE_STUDENT_REGISTRATION is forced true in Node without fetch, refuses Client SDK write
      process.env.VITE_ENABLE_STUDENT_REGISTRATION = 'true';
      const origFetch = globalThis.fetch;
      (globalThis as any).fetch = undefined;
      try {
        assert.equal(await peekNextStudentId(), null);
        await assert.rejects(
          () =>
            saveNewStudentWithAtomicCounter({
              name: 'Client Bypass Attempt',
              birthPlace: 'Karawang',
              birthDate: '2015-01-01',
              gender: 'L',
              parentName: 'Wali',
              phone: '081234567890',
              classGroupId: 'U11',
              jerseyNumber: 7,
              documents: {},
              avatar: '',
            }),
          (err: any) => err?.code === 'CLIENT_SDK_WRITE_BLOCKED'
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      if (prevBfa !== undefined) process.env.BFA_ENABLE_STUDENT_REGISTRATION = prevBfa;
      else delete process.env.BFA_ENABLE_STUDENT_REGISTRATION;
      if (prevVite !== undefined) process.env.VITE_ENABLE_STUDENT_REGISTRATION = prevVite;
      else delete process.env.VITE_ENABLE_STUDENT_REGISTRATION;
    }
  });

  await test('4. App.tsx tidak lagi memanggil saveNewStudentWithAtomicCounter dan menonaktifkan registrasi siswa di rute Coach', () => {
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.ok(!appSrc.includes('saveNewStudentWithAtomicCounter'), 'App.tsx tidak boleh mengimpor/memanggil saveNewStudentWithAtomicCounter');
    assert.ok(appSrc.includes('backendApi.registerStudentByAdmin'), 'App.tsx wajib memakai backendApi.registerStudentByAdmin untuk Admin');
  });

  await test('5. Endpoint /api/students/register & /api/admin/students/register terkunci default HTTP 503 REGISTRATION_DISABLED', async () => {
    const store = new InMemoryBackendStore();
    const lockedService = new TrustedBackendService(store, 'legacy');
    const router = createBackendRouter({
      store,
      service: lockedService,
      env: 'legacy',
      tokenVerifier: async () => ({
        uid: 'admin-1',
        claims: { role: 'admin', admin: true },
        email: 'admin@example.invalid',
      }),
    });
    const app = express();
    app.use(express.json());
    app.use('/api', router);

    const resPublic = await request(app).post('/api/students/register').send({
      name: 'Calon',
      birthDate: '2015-05-05',
      phone: '081234567890',
    });
    assert.equal(resPublic.status, 503);
    assert.equal(resPublic.body.error?.code, 'REGISTRATION_DISABLED');

    const resAdmin = await request(app)
      .post('/api/admin/students/register')
      .set('Authorization', 'Bearer admin-jwt')
      .send({
        name: 'Calon Admin',
        birthDate: '2015-05-05',
        phone: '081234567890',
      });
    assert.equal(resAdmin.status, 503);
    assert.equal(resAdmin.body.error?.code, 'REGISTRATION_DISABLED');
  });

  await test('6. RBAC endpoint pendaftaran menolak eskalasi hak Admin oleh publik, Coach, Parent, maupun token palsu', async () => {
    const store = new InMemoryBackendStore();
    const unlockedService = new TrustedBackendService(store, 'legacy', { allowRegistrationForTest: true });
    const router = createBackendRouter({
      store,
      service: unlockedService,
      env: 'legacy',
      tokenVerifier: async (token) => {
        if (token === 'admin-jwt') return { uid: 'admin-1', claims: { role: 'admin', admin: true } };
        if (token === 'coach-jwt') return { uid: 'coach-1', claims: { role: 'coach', coach: true } };
        if (token === 'parent-jwt') return { uid: 'parent-1', claims: { role: 'parent', studentId: 'BFA-016' } };
        const err: any = new Error('Invalid token');
        err.statusCode = 401;
        err.code = 'INVALID_TOKEN';
        throw err;
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api', router);

    const basePayload = {
      name: 'Calon Atlet',
      birthPlace: 'Karawang',
      birthDate: '2015-05-05',
      gender: 'L',
      parentName: 'Wali',
      phone: '081234567890',
      classGroupId: 'U11',
      jerseyNumber: 9,
    };

    // Unauthenticated admin endpoint -> 401
    const noTokenAdmin = await request(app).post('/api/admin/students/register').send(basePayload);
    assert.equal(noTokenAdmin.status, 401);

    // Coach on admin endpoint -> 403
    const coachAdmin = await request(app)
      .post('/api/admin/students/register')
      .set('Authorization', 'Bearer coach-jwt')
      .send(basePayload);
    assert.equal(coachAdmin.status, 403);

    // Parent on admin endpoint -> 403
    const parentAdmin = await request(app)
      .post('/api/admin/students/register')
      .set('Authorization', 'Bearer parent-jwt')
      .send(basePayload);
    assert.equal(parentAdmin.status, 403);

    // Forged Bearer token on /students/register -> MUST NOT fall back to public (401)
    const forgedTokenReg = await request(app)
      .post('/api/students/register')
      .set('Authorization', 'Bearer forged-token')
      .send(basePayload);
    assert.equal(forgedTokenReg.status, 401);

    // Coach token on /students/register -> 403 (Coach is read-only)
    const coachReg = await request(app)
      .post('/api/students/register')
      .set('Authorization', 'Bearer coach-jwt')
      .send(basePayload);
    assert.equal(coachReg.status, 403);

    // Public trying to spoof DISETUJUI or admin mode without token -> 401
    const spoofAdminMode = await request(app)
      .post('/api/students/register')
      .send({ ...basePayload, registrationMode: 'admin' });
    assert.equal(spoofAdminMode.status, 401);

    const spoofApproved = await request(app)
      .post('/api/students/register')
      .send({ ...basePayload, registrationStatus: 'DISETUJUI' });
    assert.equal(spoofApproved.status, 401);

    // Valid public self-registration -> 201 MENUNGGU_VERIFIKASI (BFA-084)
    const validPublic = await request(app).post('/api/students/register').send(basePayload);
    assert.equal(validPublic.status, 201);
    assert.equal(validPublic.body.generatedId, 'BFA-084');
    assert.equal(validPublic.body.student?.registrationStatus, 'MENUNGGU_VERIFIKASI');

    // Valid admin registration -> 201 DISETUJUI (BFA-085)
    const validAdmin = await request(app)
      .post('/api/admin/students/register')
      .set('Authorization', 'Bearer admin-jwt')
      .send(basePayload);
    assert.equal(validAdmin.status, 201);
    assert.equal(validAdmin.body.generatedId, 'BFA-085');
    assert.equal(validAdmin.body.student?.registrationStatus, 'DISETUJUI');
  });

  await test('7. Kegagalan verifikasi counter pada POST /register mengembalikan HTTP 503 COUNTER_UNVERIFIED', async () => {
    const brokenStore = new InMemoryBackendStore();
    brokenStore.registerStudentAtomic = undefined as any;
    brokenStore.getNextStudentCounterAtomic = undefined as any;
    brokenStore.getStudentCounter = async () => {
      throw new Error('Firestore connection lost');
    };
    const router = createBackendRouter({
      store: brokenStore,
      env: 'legacy',
      allowRegistrationForTest: true,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', router);

    const res = await request(app).post('/api/students/register').send({
      name: 'Counter Fail Test',
      birthDate: '2015-05-05',
      phone: '081234567890',
    });
    assert.equal(res.status, 503);
    assert.equal(res.body.error?.code, 'COUNTER_UNVERIFIED');

    // Verify FirestoreBackendStore.registerStudentAtomic also tags transaction read errors as COUNTER_UNVERIFIED (503)
    const prevFlag = process.env.BFA_ENABLE_STUDENT_REGISTRATION;
    process.env.BFA_ENABLE_STUDENT_REGISTRATION = 'true';
    try {
      const failingFirestoreStore = Object.assign(Object.create(FirestoreBackendStore.prototype), {
        db: {
          collection: () => ({
            doc: () => ({}),
          }),
          runTransaction: async (fn: any) =>
            fn({
              get: async () => {
                throw new Error('7 PERMISSION_DENIED: Firestore counter unreachable');
              },
              set: () => {},
            }),
        },
      });
      await assert.rejects(
        () =>
          FirestoreBackendStore.prototype.registerStudentAtomic.call(
            failingFirestoreStore,
            { name: 'Test', birthDate: '2015-05-05', phone: '081234567890' },
            'public'
          ),
        (err: any) => err?.code === 'COUNTER_UNVERIFIED' && err?.statusCode === 503
      );
    } finally {
      if (prevFlag !== undefined) process.env.BFA_ENABLE_STUDENT_REGISTRATION = prevFlag;
      else delete process.env.BFA_ENABLE_STUDENT_REGISTRATION;
    }
  });

  await test('8. FirestoreBackendStore.saveStudent mempertahankan edit siswa lama dan memblokir create ID baru saat terkunci', async () => {
    const prevFlag = process.env.BFA_ENABLE_STUDENT_REGISTRATION;
    delete process.env.BFA_ENABLE_STUDENT_REGISTRATION;
    try {
      const fakeDb: any = {
        collection: (collName: string) => ({
          doc: (docId: string) => ({
            get: async () => ({ exists: collName === 'students' && docId === 'BFA-016' }),
            set: async () => {},
          }),
        }),
      };

      const protoSave = FirestoreBackendStore.prototype.saveStudent;
      const fakeStore = Object.assign(Object.create(FirestoreBackendStore.prototype), {
        db: fakeDb,
      });

      // Existing student edit succeeds
      await protoSave.call(fakeStore, { id: 'BFA-016', name: 'Fadhil' } as any);

      // Unregistered new student create is blocked with REGISTRATION_DISABLED (503)
      await assert.rejects(
        () => protoSave.call(fakeStore, { id: 'BFA-999', name: 'Siswa Fiktif' } as any),
        (err: any) => err?.code === 'REGISTRATION_DISABLED' && err?.statusCode === 503
      );
    } finally {
      if (prevFlag !== undefined) process.env.BFA_ENABLE_STUDENT_REGISTRATION = prevFlag;
    }
  });

  console.log(`\n🎉 CLIENT SDK BYPASS REMEDIATION SUITE SELESAI: ${passed}/8 LULUS.`);
}

runRemediationTests().catch((err) => {
  console.error('Remediation regression test failed:', err);
  process.exit(1);
});
