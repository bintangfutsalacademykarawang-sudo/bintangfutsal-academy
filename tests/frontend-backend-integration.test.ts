/**
 * BFA HUB — FRONTEND & BACKEND LEGACY INTEGRATION TEST SUITE
 * Mode: ZERO-TRUST · END-TO-END API INTEGRATION · RBAC VERIFICATION
 */

import { 
  TrustedBackendService, 
  InMemoryBackendStore,
  getTodayWibDate,
} from '../src/server/trustedBackendService';
import { createBackendRouter } from '../src/server/backendRouter';
import express from 'express';
import request from 'supertest';

async function runIntegrationTestSuite() {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`  ✓ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${testName} ${detail ? `(${detail})` : ''}`);
      failed++;
    }
  }

  console.log('======================================================================');
  console.log('BFA HUB — FRONTEND & BACKEND LEGACY INTEGRATION TEST SUITE');
  console.log('======================================================================\n');

  const store = new InMemoryBackendStore();
  const lockedDefaultRouter = createBackendRouter({ store, env: 'legacy' });
  const lockedApp = express();
  lockedApp.use(express.json());
  lockedApp.use('/api', lockedDefaultRouter);
  const lockedRegRes = await request(lockedApp)
    .post('/api/students/register')
    .send({ name: 'Blocked Test', birthDate: '2015-01-01', phone: '08123456789' });
  assert(
    lockedRegRes.status === 503 && lockedRegRes.body.error?.code === 'REGISTRATION_DISABLED',
    '0.1 Default router menolak POST /api/students/register dengan 503 REGISTRATION_DISABLED'
  );

  const service = new TrustedBackendService(store, 'legacy', { allowRegistrationForTest: true });
  const app = express();
  app.use(express.json());

  const adminToken = 'verified_firebase_id_token_admin';
  const coachToken = 'verified_firebase_id_token_coach';
  const paymentParentToken = 'verified_firebase_id_token_parent_payment';
  let authorizedPaymentStudentId = '';

  app.use(
    '/api',
    createBackendRouter({
      store,
      service,
      env: 'legacy',
      tokenVerifier: async (token) => {
        if (token === adminToken) {
          return { uid: 'admin-uid-1', claims: { role: 'admin', admin: true }, email: 'admin@example.invalid' };
        }
        if (token === coachToken) {
          return { uid: 'coach-uid-1', claims: { role: 'coach', coach: true }, email: 'coach@bfa.my.id' };
        }
        if (token === paymentParentToken) {
          return { uid: 'parent-uid-1', claims: { role: 'parent', parent: true, studentIds: [authorizedPaymentStudentId] }, email: 'parent@example.invalid' };
        }
        const err: any = new Error('Invalid token');
        err.statusCode = 401;
        err.code = 'INVALID_TOKEN';
        throw err;
      },
    })
  );

  // 1. Verifikasi endpoint deprecated /api/auth/login-admin -> 410 Gone
  console.log('[1] Pengujian Penonaktifan Endpoint Deprecated /api/auth/login-admin:');
  const deprecatedAdminRes = await request(app)
    .post('/api/auth/login-admin')
    .send({ email: 'admin@example.invalid', password: 'any' });

  assert(
    deprecatedAdminRes.status === 410 && deprecatedAdminRes.body.error?.code === 'DEPRECATED_ENDPOINT',
    '1.1 POST /api/auth/login-admin mengembalikan 410 DEPRECATED_ENDPOINT (Admin & Pelatih wajib Firebase Auth Client SDK)'
  );

  // 2. Registrasi Siswa via Backend API
  console.log('\n[2] Pengujian Integrasi Pendaftaran Siswa & Atomic Counter:');
  const regRes = await request(app)
    .post('/api/students/register')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      name: 'Rian Mahendra',
      birthPlace: 'Karawang',
      birthDate: '2015-06-15',
      gender: 'L',
      parentName: 'Bpk. Hendra',
      phone: '081300001111',
      classGroupId: 'U11',
      jerseyNumber: 10,
    });

  assert(regRes.status === 201 && regRes.body.generatedId === 'BFA-084', '2.1 Siswa baru berhasil didaftarkan dengan NIS atomik BFA-084');
  const studentId = regRes.body.generatedId;

  // 3. Login Parent via Backend API
  console.log('\n[3] Pengujian Integrasi Login Parent (WhatsApp + Student ID):');
  const parentLoginRes = await request(app)
    .post('/api/auth/login-parent')
    .send({ phone: '081300001111', studentId: '084' });

  assert(parentLoginRes.status === 200 && parentLoginRes.body.success === true, '3.1 Parent berhasil login menggunakan WhatsApp dan normalisasi Student ID (084 -> BFA-084)');
  const parentToken = parentLoginRes.body.token;

  // 4. Pencatatan Presensi oleh Pelatih & Penerbitan Invoice Latihan Rp 15.000
  console.log('\n[4] Pengujian Integrasi Presensi (Pelatih) & Invoice Latihan Rp 15.000:');
  const todayWib = getTodayWibDate();
  await store.saveCoach({
    id: 'COA-001',
    userId: 'coach-uid-1',
    email: 'coach@bfa.my.id',
    name: 'Coach Satu',
    phone: '-',
    specialization: 'Teknik Dasar',
    classGroups: ['U11'],
    joinedDate: '2025-01-01',
    status: 'Aktif',
  } as any);
  const attendanceRes = await request(app)
    .post('/api/attendance/record')
    .set('Authorization', `Bearer ${coachToken}`)
    .send({
      studentId,
      date: todayWib,
      status: 'HADIR',
      method: 'BARCODE',
    });

  assert(attendanceRes.status === 200 && attendanceRes.body.invoice?.amount === 15000, '4.1 Pelatih berhasil mencatat presensi HADIR dan sistem menerbitkan invoice latihan Rp 15.000');
  const invoiceId = attendanceRes.body.invoice.id;

  // 4.2 Parent payment verification endpoint: server-side validation + atomic idempotency
  authorizedPaymentStudentId = studentId;
  const paymentRequestBody = {
    id: 'PVR-INT-001',
    studentId,
    invoiceIds: [invoiceId],
    amount: 5000,
    paymentMethod: 'Transfer Bank',
    invoiceDetails: [{ id: 'FORGED-INVOICE', amount: 999999999 }],
    notes: 'Pembayaran sebagian',
  };
  const pvrHeaders = { Authorization: `Bearer ${paymentParentToken}` };
  const pvrResults = await Promise.all([
    request(app).post('/api/payment-verifications/create').set(pvrHeaders).send(paymentRequestBody),
    request(app).post('/api/payment-verifications/create').set(pvrHeaders).send(paymentRequestBody),
  ]);
  assert(
    pvrResults.every((result) => result.status === 201 || result.status === 200) &&
      pvrResults.filter((result) => result.status === 201).length === 1,
    '4.2 [ATOMIC IDEMPOTENCY] Dua request bersamaan hanya membuat satu payment verification'
  );
  const storedPvr = await store.getPaymentVerification('PVR-INT-001');
  assert(
    Boolean(storedPvr) &&
      storedPvr?.invoiceDetails?.[0]?.id === invoiceId &&
      storedPvr?.invoiceDetails?.[0]?.amount === 15000 &&
      storedPvr?.invoiceDetails?.[0]?.id !== 'FORGED-INVOICE',
    '4.3 [SERVER-TRUSTED DATA] Detail invoice berasal dari Firestore/store, bukan payload client'
  );

  const duplicateInvoiceRes = await request(app)
    .post('/api/payment-verifications/create')
    .set(pvrHeaders)
    .send({ ...paymentRequestBody, id: 'PVR-INT-DUP', invoiceIds: [invoiceId, invoiceId] });
  assert(duplicateInvoiceRes.status === 400, '4.4 [NEGATIVE] ID invoice duplikat ditolak');

  const forgedInvoiceRes = await request(app)
    .post('/api/payment-verifications/create')
    .set(pvrHeaders)
    .send({ ...paymentRequestBody, id: 'PVR-INT-FORGED', invoiceIds: ['INVOICE-NOT-OWNED'] });
  assert(forgedInvoiceRes.status === 403, '4.5 [NEGATIVE] Invoice tidak dikenal/tidak dimiliki siswa ditolak');

  const overpaymentPvrRes = await request(app)
    .post('/api/payment-verifications/create')
    .set(pvrHeaders)
    .send({ ...paymentRequestBody, id: 'PVR-INT-OVER', amount: 15001 });
  assert(overpaymentPvrRes.status === 400, '4.6 [NEGATIVE] Nominal melebihi sisa tagihan ditolak');

  const invalidMethodRes = await request(app)
    .post('/api/payment-verifications/create')
    .set(pvrHeaders)
    .send({ ...paymentRequestBody, id: 'PVR-INT-METHOD', paymentMethod: 'Metode Palsu' });
  assert(invalidMethodRes.status === 400, '4.7 [NEGATIVE] Metode pembayaran di luar allowlist ditolak');

  const invalidIdRes = await request(app)
    .post('/api/payment-verifications/create')
    .set(pvrHeaders)
    .send({ ...paymentRequestBody, id: '../unsafe-id' });
  assert(invalidIdRes.status === 400, '4.8 [NEGATIVE] ID dokumen dengan karakter path ditolak');

  // 5. Pembayaran Invoice Atomik & Buku Kas Mutasi (Admin Only)
  console.log('\n[5] Pengujian Integrasi Pembayaran Invoice & Buku Kas Mutasi (Admin):');
  const paymentRes = await request(app)
    .post('/api/invoices/pay')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      invoiceId,
      amount: 15000,
      method: 'Tunai',
      staff: 'Admin BFA',
      note: 'Pelunasan Latihan',
    });

  assert(paymentRes.status === 200 && paymentRes.body.invoice.status === 'LUNAS', '5.1 Pembayaran penuh oleh Admin melunasi invoice dan mencatat mutasi kas secara atomik');

  // 6. Uji Penolakan Akses Lintas Peran (Negative RBAC)
  console.log('\n[6] Pengujian Penolakan Akses Lintas Peran (Negative RBAC):');
  const forbiddenPayParent = await request(app)
    .post('/api/invoices/pay')
    .set('Authorization', `Bearer ${parentToken}`)
    .send({ invoiceId, amount: 15000, method: 'Tunai', staff: 'Parent' });
  assert(forbiddenPayParent.status === 403, '6.1 [NEGATIVE] Token Parent ditolak saat mengakses pembayaran admin (403 Forbidden)');

  const forbiddenPayCoach = await request(app)
    .post('/api/invoices/pay')
    .set('Authorization', `Bearer ${coachToken}`)
    .send({ invoiceId, amount: 15000, method: 'Tunai', staff: 'Coach' });
  assert(forbiddenPayCoach.status === 403, '6.2 [NEGATIVE] Token Pelatih ditolak saat mengakses modul keuangan/pembayaran admin (403 Forbidden)');

  const forbiddenAttParent = await request(app)
    .post('/api/attendance/record')
    .set('Authorization', `Bearer ${parentToken}`)
    .send({ studentId, date: '2026-11-04', status: 'HADIR', method: 'MANUAL' });
  assert(forbiddenAttParent.status === 403, '6.3 [NEGATIVE] Token Parent ditolak saat mencoba mencatat presensi (403 Forbidden)');

  console.log('\n======================================================================');
  console.log(`RINGKASAN INTEGRASI LEGACY: ${passed} Lulus, ${failed} Gagal`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runIntegrationTestSuite().catch(err => {
  console.error('Fatal Integration Test Error:', err);
  process.exit(1);
});
