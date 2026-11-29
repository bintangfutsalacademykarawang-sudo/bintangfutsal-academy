/**
 * BFA HUB — PHASE 3B.6 SECURITY REMEDIATION TEST SUITE
 * Menguji seluruh perbaikan keamanan dan integritas finansial pasca-audit Phase 3B.6:
 * 1. Positive & Negative RBAC pada seluruh endpoint finansial, PVR, attendance, dan sandi siswa.
 * 2. Kompatibilitas kontrak respons PVR approval (`request` key).
 * 3. Atomik absensi + invoice latihan tanpa duplikasi pemanggilan `saveInvoiceToFirestore`.
 * 4. Isolasi PII untuk Coach & penghapusan plaintext password `localStorage`.
 * 5. Paritas struktural firestore.rules & firestore.staging.rules serta penutupan bypass client.
 */

import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  InMemoryBackendStore,
  TrustedBackendService,
  getTodayWibDate,
} from '../src/server/trustedBackendService';
import { verifyPasswordHash } from '../src/server/passwordHash';
import { createBackendRouter } from '../src/server/backendRouter';
import {
  sanitizeCoachForClient,
  sanitizeStudentForClient,
  sanitizeStudentsForRole,
} from '../src/utils/piiSanitizer';
import { Student, Invoice, PaymentVerificationRequest } from '../src/types';
import { Coach } from '../src/types/coach';

async function runPhase3b6SecuritySuite() {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`  ✓ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${testName}${detail ? ` (${detail})` : ''}`);
      failed++;
    }
  }

  console.log('======================================================================');
  console.log('BFA HUB — PHASE 3B.6 SECURITY REMEDIATION VERIFICATION SUITE');
  console.log('======================================================================\n');

  // Setup Express app + InMemoryBackendStore + Role Token Verifier
  const store = new InMemoryBackendStore();
  const service = new TrustedBackendService(store, 'legacy', {
    allowRegistrationForTest: false,
  });

  const sampleStudent: Student = {
    id: 'BFA-016',
    name: 'Fadhil Pratama',
    nickname: 'Fadhil',
    birthPlace: 'Karawang',
    birthDate: '2015-03-10',
    gender: 'L',
    parentName: 'Bpk. Hendra',
    phone: '081200000160',
    classGroupId: 'U11',
    jerseyNumber: 10,
    position: 'Anchor',
    joinedDate: '2025-01-01',
    status: 'Aktif',
    registrationStatus: 'DISETUJUI',
    avatar: 'https://example.com/fadhil.jpg',
    hasCustomPassword: false,
    documents: {
      kk: 'data:image/jpeg;base64,SECRET_KK',
      akte: 'data:image/jpeg;base64,SECRET_AKTE',
    },
  };
  await store.saveStudent(sampleStudent);

  const sampleInvoice: Invoice = {
    id: 'INV-SPP-202611-016',
    studentId: 'BFA-016',
    studentName: 'Fadhil Pratama',
    classGroupId: 'U11',
    type: 'Bulanan',
    period: 'November 2026',
    amount: 200000,
    paidAmount: 0,
    remainingAmount: 200000,
    status: 'BELUM BAYAR',
    dueDate: '2026-11-10',
    createdAt: '01/11/2026',
  };
  await store.saveInvoice(sampleInvoice);

  const samplePvr: PaymentVerificationRequest = {
    id: 'PVR-202611-001',
    referenceNumber: 'TRF-202611-999',
    studentId: 'BFA-016',
    studentName: 'Fadhil Pratama',
    classGroupId: 'U11',
    parentPhone: '081200000160',
    parentName: 'Bpk. Hendra',
    amount: 200000,
    paymentMethod: 'Transfer Bank BCA',
    invoiceIds: ['INV-SPP-202611-016'],
    status: 'MENUNGGU_VERIFIKASI',
    submittedAt: '2026-11-18T10:00:00.000Z',
  };
  await store.savePaymentVerification(samplePvr);
  await store.saveCoach({
    id: 'COA-001',
    userId: 'coach-uid',
    email: 'coach@bfa.my.id',
    name: 'Coach Budi',
    phone: '-',
    specialization: 'Teknik Dasar',
    classGroups: ['U11'],
    joinedDate: '2024-01-01',
    status: 'Aktif',
  } as any);

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createBackendRouter({
      store,
      service,
      env: 'legacy',
      tokenVerifier: async (token: string) => {
        if (token === 'token-admin') {
          return { uid: 'admin-uid', claims: { role: 'admin', admin: true }, email: 'admin@example.invalid' };
        }
        if (token === 'token-coach') {
          return { uid: 'coach-uid', claims: { role: 'coach', coach: true }, email: 'coach@bfa.my.id' };
        }
        if (token === 'token-parent-016') {
          return {
            uid: 'parent-uid-016',
            claims: { role: 'parent', studentId: 'BFA-016', studentIds: ['BFA-016'] },
          };
        }
        if (token === 'token-parent-017') {
          return {
            uid: 'parent-uid-017',
            claims: { role: 'parent', studentId: 'BFA-017', studentIds: ['BFA-017'] },
          };
        }
        const err: any = new Error('Token tidak valid');
        err.statusCode = 401;
        err.code = 'INVALID_TOKEN';
        throw err;
      },
    })
  );

  // -------------------------------------------------------------------------
  // GRUP 1: RBAC ENDPOINT FINANSIAL, PVR, & PRESENSI (POSITIVE + NEGATIVE)
  // -------------------------------------------------------------------------
  console.log('[Grup 1] RBAC & Atomisitas Endpoint Backend:');

  // 1.1 Unauthenticated financial write -> 401
  const unauthSaveInv = await request(app)
    .post('/api/invoices/save')
    .send({ id: 'INV-UNAUTH', studentId: 'BFA-016', amount: 15000 });
  assert(unauthSaveInv.status === 401, '1.1 [NEGATIVE] POST /api/invoices/save tanpa token -> 401');

  // 1.2 Coach calling Admin-only financial endpoints -> 403
  const coachSaveInv = await request(app)
    .post('/api/invoices/save')
    .set('Authorization', 'Bearer token-coach')
    .send({ id: 'INV-COACH', studentId: 'BFA-016', amount: 15000 });
  assert(coachSaveInv.status === 403, '1.2 [NEGATIVE] Coach memanggil POST /api/invoices/save -> 403');

  const coachApprovePvr = await request(app)
    .post('/api/payment-verifications/approve')
    .set('Authorization', 'Bearer token-coach')
    .send({ requestId: 'PVR-202611-001' });
  assert(coachApprovePvr.status === 403, '1.3 [NEGATIVE] Coach memanggil POST /api/payment-verifications/approve -> 403');

  const parentApprovePvr = await request(app)
    .post('/api/payment-verifications/approve')
    .set('Authorization', 'Bearer token-parent-016')
    .send({ requestId: 'PVR-202611-001' });
  assert(parentApprovePvr.status === 403, '1.4 [NEGATIVE] Parent memanggil POST /api/payment-verifications/approve -> 403');

  const coachDeleteAtt = await request(app)
    .delete('/api/attendance/ATT-BFA-016-20261118')
    .set('Authorization', 'Bearer token-coach');
  assert(coachDeleteAtt.status === 403, '1.5 [NEGATIVE] Coach memanggil DELETE /api/attendance/:id -> 403');

  const coachCashMut = await request(app)
    .post('/api/cash-mutations')
    .set('Authorization', 'Bearer token-coach')
    .send({ id: 'MUT-COACH', date: '2026-11-18', type: 'Pemasukan', category: 'Tes', amount: 50000, note: 'x', method: 'Cash', staff: 'Coach' });
  assert(coachCashMut.status === 403, '1.6 [NEGATIVE] Coach memanggil POST /api/cash-mutations -> 403');

  // 1.3 Coach recording attendance HADIR (today WIB + assigned KU U11) atomically creates INV-LAT-... without calling /invoices/save
  const todayWib = getTodayWibDate();
  const compactToday = todayWib.replace(/-/g, '');
  const coachRecordAtt = await request(app)
    .post('/api/attendance/record')
    .set('Authorization', 'Bearer token-coach')
    .send({
      id: `ATT-BFA-016-${compactToday}`,
      studentId: 'BFA-016',
      studentName: 'Fadhil Pratama',
      classGroupId: 'U11',
      date: todayWib,
      checkInTime: '16:05:00',
      status: 'HADIR',
      method: 'MANUAL',
    });
  assert(
    coachRecordAtt.status === 200 &&
      coachRecordAtt.body?.success === true &&
      coachRecordAtt.body?.feeGenerated === true &&
      coachRecordAtt.body?.invoice?.id === `INV-LAT-BFA-016-${compactToday}` &&
      coachRecordAtt.body?.invoice?.amount === 15000,
    `1.7 [POSITIVE] Coach mencatat presensi HADIR via /api/attendance/record menerbitkan invoice atomik Rp15.000 (INV-LAT-BFA-016-${compactToday})`
  );

  // 1.4 Parent cannot call /api/attendance/record -> 403
  const parentRecordAtt = await request(app)
    .post('/api/attendance/record')
    .set('Authorization', 'Bearer token-parent-016')
    .send({ studentId: 'BFA-016', date: '2026-11-19', status: 'HADIR' });
  assert(parentRecordAtt.status === 403, '1.8 [NEGATIVE] Parent memanggil POST /api/attendance/record -> 403');

  // 1.5 Admin approves PVR -> returns { success: true, request: { status: 'DISETUJUI', ... } }
  const adminApprovePvr = await request(app)
    .post('/api/payment-verifications/approve')
    .set('Authorization', 'Bearer token-admin')
    .send({ requestId: 'PVR-202611-001', verifiedBy: 'Admin Edy', notes: 'Mutasi BCA cocok' });
  assert(
    adminApprovePvr.status === 200 &&
      adminApprovePvr.body?.success === true &&
      adminApprovePvr.body?.request?.id === 'PVR-202611-001' &&
      adminApprovePvr.body?.request?.status === 'DISETUJUI' &&
      Array.isArray(adminApprovePvr.body?.processedInvoices) &&
      adminApprovePvr.body.processedInvoices[0]?.status === 'LUNAS',
    '1.9 [POSITIVE] Admin menyetujui PVR -> mengembalikan key `request` berstatus DISETUJUI & invoice LUNAS'
  );

  // -------------------------------------------------------------------------
  // GRUP 2: ISOLASI SANDI SISWA & PORTAL ORANG TUA
  // -------------------------------------------------------------------------
  console.log('\n[Grup 2] Keamanan Sandi Siswa & Portal Orang Tua:');

  // 2.1 Coach/Parent cannot set student password via Admin endpoint
  const coachSetPwd = await request(app)
    .post('/api/students/BFA-016/password')
    .set('Authorization', 'Bearer token-coach')
    .send({ password: 'secret123' });
  assert(coachSetPwd.status === 403, '2.1 [NEGATIVE] Coach ditolak mengatur sandi siswa via endpoint Admin -> 403');

  const parentSetPwdAdmin = await request(app)
    .post('/api/students/BFA-016/password')
    .set('Authorization', 'Bearer token-parent-016')
    .send({ password: 'secret123' });
  assert(parentSetPwdAdmin.status === 403, '2.2 [NEGATIVE] Parent ditolak memakai endpoint sandi Admin -> 403');

  // 2.2 Admin sets custom password -> stored as salted scrypt hash in isolated security subdoc, NOT plaintext
  const adminSetPwd = await request(app)
    .post('/api/students/BFA-016/password')
    .set('Authorization', 'Bearer token-admin')
    .send({ password: 'bintang2026', staffName: 'Admin Edy' });
  const updatedStudentDoc = await store.getStudent('BFA-016');
  const secDoc = await store.getStudentSecurity('BFA-016');
  assert(
    adminSetPwd.status === 200 &&
      updatedStudentDoc?.hasCustomPassword === true &&
      !updatedStudentDoc?.customPassword &&
      !secDoc?.customPassword &&
      Boolean(secDoc?.passwordHash?.startsWith('scrypt$')) &&
      verifyPasswordHash('bintang2026', secDoc?.passwordHash || ''),
    '2.3 [POSITIVE] Admin mengatur sandi siswa -> tersimpan sebagai salted scrypt hash di /private/security, tanpa plaintext'
  );

  // 2.3 Cross-student parent cannot change BFA-016 password -> 403
  const wrongOwnerChangePwd = await request(app)
    .post('/api/parent/students/BFA-016/password')
    .set('Authorization', 'Bearer token-parent-017')
    .send({ currentPassword: 'bintang2026', newPassword: 'hacked999' });
  assert(wrongOwnerChangePwd.status === 403, '2.4 [NEGATIVE] Parent siswa lain (BFA-017) ditolak mengganti sandi BFA-016 -> 403');

  // 2.4 Owner parent with wrong currentPassword -> 401 INVALID_CREDENTIALS
  const wrongCurrentPwd = await request(app)
    .post('/api/parent/students/BFA-016/password')
    .set('Authorization', 'Bearer token-parent-016')
    .send({ currentPassword: 'salah_password', newPassword: 'baru2026' });
  assert(wrongCurrentPwd.status === 401, '2.5 [NEGATIVE] Parent memasukkan sandi saat ini salah ditolak 401');

  // 2.5 Owner parent with valid currentPassword -> 200 (updated scrypt hash)
  const validParentChangePwd = await request(app)
    .post('/api/parent/students/BFA-016/password')
    .set('Authorization', 'Bearer token-parent-016')
    .send({ currentPassword: 'bintang2026', newPassword: 'baru2026' });
  const secDocAfter = await store.getStudentSecurity('BFA-016');
  assert(
    validParentChangePwd.status === 200 &&
      !secDocAfter?.customPassword &&
      Boolean(secDocAfter?.passwordHash?.startsWith('scrypt$')) &&
      verifyPasswordHash('baru2026', secDocAfter?.passwordHash || '') &&
      !verifyPasswordHash('bintang2026', secDocAfter?.passwordHash || ''),
    '2.6 [POSITIVE] Parent pemilik dengan sandi saat ini valid berhasil mengganti sandi ke hash scrypt baru via backend'
  );

  // -------------------------------------------------------------------------
  // GRUP 3: SANITASI PII COACH & AUDIT KODE CLIENT
  // -------------------------------------------------------------------------
  console.log('\n[Grup 3] Sanitasi PII & Penghapusan Bypass/Plaintext Storage:');

  const sanitizedCoachStudents = sanitizeStudentsForRole([sampleStudent], 'coach');
  const cs = sanitizedCoachStudents[0];
  assert(
    cs.phone === '-' &&
      cs.birthPlace === '-' &&
      cs.birthDate === '' &&
      Object.keys(cs.documents || {}).length === 0 &&
      cs.customPassword === undefined &&
      cs.hasCustomPassword === false,
    '3.1 [SECURITY] sanitizeStudentsForRole("coach") menyembunyikan phone, TTL, dokumen KK/Akte, dan password'
  );

  const adminProjection = sanitizeStudentForClient(sampleStudent, 'admin');
  assert(
    adminProjection.phone === '081200000160' && adminProjection.customPassword !== 'bintang2026',
    '3.2 [POSITIVE] sanitizeStudentForClient("admin") mempertahankan data operasional tanpa membocorkan plaintext sandi'
  );

  const sampleCoach: Coach = {
    id: 'COA-001',
    name: 'Coach Budi',
    phone: '081200001111',
    licenseNumber: 'AFC-C-001',
    specialization: 'Teknik Dasar',
    classGroups: ['U11'],
    joinedDate: '2024-01-01',
    status: 'Aktif',
  };
  const coachViewOfCoach = sanitizeCoachForClient(sampleCoach, 'coach');
  assert(
    coachViewOfCoach.phone === '-' && coachViewOfCoach.licenseNumber === undefined,
    '3.3 [SECURITY] sanitizeCoachForClient("coach") memasker phone & licenseNumber pelatih'
  );

  // Static audit on src/
  const firebaseIdxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/firebase/index.ts'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const loginSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/auth/LoginPage.tsx'), 'utf8');
  const eRapportSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/AdminERapportView.tsx'), 'utf8');
  const rulesProd = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const rulesStaging = fs.readFileSync(path.resolve(process.cwd(), 'firestore.staging.rules'), 'utf8');

  assert(
    firebaseIdxSrc.includes('res.request || res.verificationRequest') &&
      !firebaseIdxSrc.includes('if (!res.verificationRequest)'),
    '3.4 [CODE] approvePaymentVerificationTransaction membaca res.request (sesuai response backend)'
  );

  // Ensure handleFingerprintSubmit and handleBatchManualAttendanceSubmit no longer build `INV-${date...}` or call saveInvoiceToFirestore
  const attStart = appSrc.indexOf('const handleFingerprintSubmit =');
  const attEnd = appSrc.indexOf('const handleRetryInvoices =');
  const attSection = appSrc.slice(attStart, attEnd);
  assert(
    attStart > 0 &&
      attEnd > attStart &&
      !/saveInvoiceToFirestore\s*\(/.test(attSection) &&
      attSection.includes('backendRes?.invoice'),
    '3.5 [CODE] Jalur absensi App.tsx mengonsumsi invoice atomik backend tanpa pemanggilan saveInvoiceToFirestore kedua'
  );

  assert(
    !appSrc.includes('bfa_student_passwords') &&
      !appSrc.includes('bfa_custom_admin_password') &&
      !loginSrc.includes('bfa_student_passwords') &&
      !loginSrc.includes('bfa_custom_admin_password'),
    '3.6 [SECURITY] Tidak ada pembacaan/penulisan plaintext sandi di localStorage (bfa_student_passwords / bfa_custom_admin_password)'
  );

  assert(
    appSrc.includes('visibleStudents') &&
      appSrc.includes('isReadOnly={role === \'coach\'}') &&
      eRapportSrc.includes('Terlindungi (Privasi)') &&
      !appSrc.includes('onUpdateStudentPhoto={handleUpdateStudentPhoto}'),
    '3.7 [CODE] Coach route memakai visibleStudents + isReadOnly, E-Rapport masking TTL, ParentDashboard tidak memanggil client-side updateDoc foto'
  );

  // Structural parity check between firestore.rules and firestore.staging.rules
  const normalizeRules = (s: string) =>
    s
      .replace(/isParentOfStudent/g, 'isOwner')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
      .replace(/\s+/g, ' ')
      .replace(/\s*([(){}[\],;:])\s*/g, '$1')
      .trim();
  const parityMatch = normalizeRules(rulesProd) === normalizeRules(rulesStaging);
  assert(
    parityMatch,
    '3.8 [SECURITY] Paritas 100% aturan koleksi & validator antara firestore.rules dan firestore.staging.rules'
  );

  // Check registration lock remains intact in trustedBackendService
  assert(
    service.isRegistrationEnabled() === false,
    '3.9 [LOCK] Kunci pendaftaran siswa tetap nonaktif secara default (fail-closed)'
  );

  console.log('\n======================================================================');
  console.log(`HASIL PHASE 3B.6 SUITE: ${passed} LULUS, ${failed} GAGAL`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runPhase3b6SecuritySuite().catch((err) => {
  console.error('Phase 3B.6 Security Suite error:', err);
  process.exit(1);
});
