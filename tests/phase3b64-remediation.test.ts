/**
 * BFA HUB — PHASE 3B.6.4 CRITICAL AUTHORIZATION & FINANCIAL INTEGRITY REMEDIATION TEST SUITE
 *
 * Kategori Pengujian (dilabeli eksplisit, tanpa mencampur bukti unit/static dengan emulator runtime):
 * - [IN-MEMORY UNIT]: Pengujian deterministik pada TrustedBackendService, InMemoryBackendStore, passwordHash, loginRateLimiter
 * - [EXPRESS/SUPERTEST INTEGRATION]: Pengujian kontrak HTTP, RBAC, rate-limit, dan payload pada backendRouter
 * - [STATIC RULES AUDIT]: Verifikasi statis paritas firestore.rules & firestore.staging.rules (BUKAN pengganti emulator runtime)
 * - [EMULATOR PREFLIGHT]: Verifikasi fail-closed exit code 2 (BLOCKED) pada suite emulator saat emulator lokal tidak aktif
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import express from 'express';
import request from 'supertest';
import {
  InMemoryBackendStore,
  TrustedBackendService,
  UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
  getTodayWibDate,
  validateUniquePvrInvoiceIds,
} from '../src/server/trustedBackendService';
import { FirestoreBackendStore } from '../src/server/firestoreBackendStore';
import { createBackendRouter } from '../src/server/backendRouter';
import {
  hashPasswordAsync,
  verifyPasswordHashAsync,
  isValidScryptParams,
} from '../src/server/passwordHash';
import {
  SlidingWindowLoginRateLimiter,
  hashPhoneForIndex,
} from '../src/server/loginRateLimiter';

function buildStudent(overrides: Record<string, any> = {}) {
  return {
    id: 'BFA-016',
    name: 'Fadhil Pratama',
    birthPlace: 'Karawang',
    birthDate: '2015-03-10',
    gender: 'L' as const,
    parentName: 'Bpk. Hendra',
    phone: '081200000160',
    classGroupId: 'U11',
    position: 'Flank',
    jerseyNumber: 10,
    joinedDate: '2025-01-01',
    status: 'Aktif' as const,
    registrationStatus: 'DISETUJUI' as const,
    documents: { kk: 'data:image/png;base64,SECRET_KK' },
    avatar: '',
    ...overrides,
  };
}

function buildTestApp(
  store: InMemoryBackendStore,
  service: TrustedBackendService,
  rateLimiter?: SlidingWindowLoginRateLimiter
) {
  const router = createBackendRouter({
    store,
    service,
    env: 'legacy',
    loginRateLimiter: rateLimiter,
    tokenVerifier: async (token) => {
      if (token === 'admin') {
        return { uid: 'admin-1', claims: { role: 'admin', admin: true }, email: 'admin@example.invalid' };
      }
      if (token === 'coach-u11') {
        return { uid: 'coach-u11', claims: { role: 'coach', coach: true }, email: 'coach.u11@bfa.my.id' };
      }
      if (token === 'parent-016') {
        return {
          uid: 'parent_uid_016',
          claims: { role: 'parent', studentId: 'BFA-016', studentIds: ['BFA-016', 'BFA-017'] },
        };
      }
      if (token === 'parent-stranger') {
        return {
          uid: 'parent_uid_stranger',
          claims: { role: 'parent', studentId: 'BFA-099', studentIds: ['BFA-099'] },
        };
      }
      throw new Error('Invalid test token');
    },
  });
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  return app;
}

async function runPhase3b64Suite() {
  let passed = 0;

  async function test(label: string, fn: () => Promise<void> | void) {
    await fn();
    passed++;
    console.log(`  ✓ PASS: ${label}`);
  }

  console.log('======================================================================');
  console.log('BFA HUB — PHASE 3B.6.4 CRITICAL AUTHORIZATION & INTEGRITY TEST SUITE');
  console.log('======================================================================\n');

  const todayWib = getTodayWibDate();
  const compactToday = todayWib.replace(/-/g, '');

  // =========================================================================
  // PRIORITAS 1 — NEW-H-01: COACH SELF-ASSIGNMENT VIA TRAINING SCHEDULES
  // =========================================================================
  console.log('[PRIORITAS 1 — NEW-H-01] Training Schedules Admin-Only & Anti Self-Assignment:');

  await test('[EXPRESS/SUPERTEST INTEGRATION] NEW-H-01.1: Coach U11 ditolak membuat/mengubah/menghapus jadwal U15 (403); Admin berhasil membuat & menugaskan Coach', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Atlet U11', classGroupId: 'U11' }));
    await store.saveStudent(buildStudent({ id: 'BFA-020', name: 'Atlet U15', classGroupId: 'U15', phone: '081200002222' }));
    await store.saveCoach({
      id: 'COA-U11',
      userId: 'coach-u11',
      email: 'coach.u11@bfa.my.id',
      name: 'Coach U11',
      phone: '-',
      specialization: 'KU-11',
      classGroups: ['U11'],
      joinedDate: '2024-01-01',
      status: 'Aktif',
    } as any);

    const service = new TrustedBackendService(store, 'legacy');
    const app = buildTestApp(store, service);

    // Negative: Coach attempts to create U15 schedule -> 403
    const coachCreate = await request(app)
      .post('/api/admin/schedules/save')
      .set('Authorization', 'Bearer coach-u11')
      .send({
        id: 'SCH-SELF-ASSIGN-U15',
        date: todayWib,
        dayName: 'Kamis',
        startTime: '16:00',
        endTime: '18:00',
        classGroupId: 'U15',
        courtName: 'Lapangan A',
        coaches: ['COA-U11'],
        status: 'Akan Datang',
      });
    assert.equal(coachCreate.status, 403);
    assert.equal(await store.getTrainingSchedule('SCH-SELF-ASSIGN-U15'), null);

    // Negative: Parent attempts to create schedule -> 403
    const parentCreate = await request(app)
      .post('/api/admin/schedules/save')
      .set('Authorization', 'Bearer parent-016')
      .send({
        id: 'SCH-PARENT-FORGE',
        date: todayWib,
        dayName: 'Kamis',
        startTime: '16:00',
        endTime: '18:00',
        classGroupId: 'U11',
        courtName: 'Lapangan A',
        coaches: [],
        status: 'Akan Datang',
      });
    assert.equal(parentCreate.status, 403);

    // Negative: Untrusted/coach-authored schedule (managedByAdmin: false) MUST NOT authorize U15 attendance
    await store.saveTrainingSchedule({
      id: 'SCH-UNTRUSTED-COACH',
      date: todayWib,
      dayName: 'Kamis',
      startTime: '16:00',
      endTime: '18:00',
      classGroupId: 'U15',
      courtName: 'Lapangan A',
      coaches: ['COA-U11'],
      status: 'Akan Datang',
      managedByAdmin: false,
    } as any);

    const attViaUntrustedSchedule = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-u11')
      .send({ studentId: 'BFA-020', date: todayWib, status: 'HADIR' });
    assert.equal(attViaUntrustedSchedule.status, 403);
    assert.equal(attViaUntrustedSchedule.body.error?.code, 'COACH_SCOPE_FORBIDDEN');

    // Positive: Admin creates verified schedule assigning Coach U11 to U15
    const adminCreate = await request(app)
      .post('/api/admin/schedules/save')
      .set('Authorization', 'Bearer admin')
      .send({
        id: 'SCH-ADMIN-U15',
        date: todayWib,
        dayName: 'Kamis',
        startTime: '16:00',
        endTime: '18:00',
        classGroupId: 'U15',
        courtName: 'Lapangan Utama',
        coaches: ['COA-U11'],
        status: 'Akan Datang',
      });
    assert.equal(adminCreate.status, 200);
    assert.equal(adminCreate.body.schedule?.managedByAdmin, true);

    // Positive: Coach U11 can now record U15 attendance on today's admin-verified schedule
    const attViaAdminSchedule = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-u11')
      .send({ studentId: 'BFA-020', date: todayWib, status: 'HADIR' });
    assert.equal(attViaAdminSchedule.status, 200);
    assert.equal(attViaAdminSchedule.body.attendance?.id, `ATT-BFA-020-${compactToday}`);

    // Negative: Coach cannot delete Admin schedule -> 403
    const coachDelete = await request(app)
      .delete('/api/admin/schedules/SCH-ADMIN-U15')
      .set('Authorization', 'Bearer coach-u11');
    assert.equal(coachDelete.status, 403);
    assert.ok(await store.getTrainingSchedule('SCH-ADMIN-U15'));

    // Positive: Admin deletes schedule -> 200
    const adminDelete = await request(app)
      .delete('/api/admin/schedules/SCH-ADMIN-U15')
      .set('Authorization', 'Bearer admin');
    assert.equal(adminDelete.status, 200);
    assert.equal(await store.getTrainingSchedule('SCH-ADMIN-U15'), null);
  });

  await test('[STATIC RULES AUDIT] NEW-H-01.2: firestore.rules & firestore.staging.rules menutup seluruh client write pada trainingSchedules', () => {
    for (const file of ['firestore.rules', 'firestore.staging.rules']) {
      const content = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
      const schBlock = content.match(/match \/trainingSchedules\/\{scheduleId\}\s*\{([\s\S]*?)\n\s*\}/);
      assert.ok(schBlock, `${file}: blok trainingSchedules harus ada`);
      assert.ok(schBlock[1].includes('allow write: if false;'), `${file}: trainingSchedules wajib allow write: if false;`);
      assert.ok(!content.includes('isValidScheduleWrite'), `${file}: helper unused isValidScheduleWrite harus dihapus`);
    }
  });

  // =========================================================================
  // PRIORITAS 2 — NEW-H-02: DETERMINISTIC ATTENDANCE ID & TRANSACTIONAL AUTHZ
  // =========================================================================
  console.log('\n[PRIORITAS 2 — NEW-H-02] Deterministic Attendance ID, Race Safety & Delete Guard:');

  await test('[EXPRESS/SUPERTEST INTEGRATION] NEW-H-02.1: Arbitrary client attendanceId diabaikan, ID deterministik ATT-{studentId}-{YYYYMMDD}, Coach overwrite & race ditolak atomik', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', classGroupId: 'U11' }));
    await store.saveCoach({
      id: 'COA-U11',
      userId: 'coach-u11',
      email: 'coach.u11@bfa.my.id',
      name: 'Coach U11',
      phone: '-',
      specialization: 'KU-11',
      classGroups: ['U11'],
      joinedDate: '2024-01-01',
      status: 'Aktif',
    } as any);
    const service = new TrustedBackendService(store, 'legacy');
    const app = buildTestApp(store, service);

    // 1. Coach passes forged arbitrary attendanceId -> server strips/ignores it and writes canonical ID
    const first = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-u11')
      .send({
        attendanceId: 'ATT-FORGED-CUSTOM-999',
        studentId: 'BFA-016',
        date: todayWib,
        status: 'HADIR',
      });
    assert.equal(first.status, 200);
    assert.equal(first.body.attendance?.id, `ATT-BFA-016-${compactToday}`);

    // 2. Coach tries overwrite using a DIFFERENT arbitrary attendanceId -> MUST fail 403 COACH_OVERWRITE_FORBIDDEN
    const overwriteAttempt = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-u11')
      .send({
        attendanceId: 'ATT-BYPASS-DUPLICATE-002',
        studentId: 'BFA-016',
        date: todayWib,
        status: 'TIDAK_HADIR',
      });
    assert.equal(overwriteAttempt.status, 403);
    assert.equal(overwriteAttempt.body.error?.code, 'COACH_OVERWRITE_FORBIDDEN');

    const attList = store.getAllAttendances().filter((a) => a.studentId === 'BFA-016');
    assert.equal(attList.length, 1, 'Tidak boleh ada duplikat dokumen presensi untuk (studentId, date)');
    assert.equal(attList[0].id, `ATT-BFA-016-${compactToday}`);
    assert.equal(attList[0].status, 'HADIR');
  });

  await test('[IN-MEMORY UNIT] NEW-H-02.2: Concurrent Coach requests (HADIR vs TIDAK_HADIR) terserialisasi di dalam transaksi atomik tanpa bypass/duplikasi', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', classGroupId: 'U11' }));
    await store.saveCoach({
      id: 'COA-U11',
      userId: 'coach-u11',
      email: 'coach.u11@bfa.my.id',
      name: 'Coach U11',
      phone: '-',
      specialization: 'KU-11',
      classGroups: ['U11'],
      joinedDate: '2024-01-01',
      status: 'Aktif',
    } as any);
    const service = new TrustedBackendService(store, 'legacy');
    const coachActor = { uid: 'coach-u11', role: 'coach' as const, email: 'coach.u11@bfa.my.id' };

    const outcomes = await Promise.allSettled([
      service.recordAttendanceWithFeeTransaction(
        { attendanceId: 'ATT-RACE-1', studentId: 'BFA-016', date: todayWib, status: 'HADIR' },
        coachActor
      ),
      service.recordAttendanceWithFeeTransaction(
        { attendanceId: 'ATT-RACE-2', studentId: 'BFA-016', date: todayWib, status: 'TIDAK_HADIR' },
        coachActor
      ),
    ]);

    const ok = outcomes.filter((o) => o.status === 'fulfilled');
    const err = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(ok.length, 1, 'Tepat 1 request Coach yang boleh menang');
    assert.equal(err.length, 1, 'Request pesaing dengan status berbeda wajib ditolak atomik');
    assert.equal((err[0].reason as any)?.code, 'COACH_OVERWRITE_FORBIDDEN');
    assert.equal(store.getAllAttendances().filter((a) => a.studentId === 'BFA-016').length, 1);
  });

  await test('[IN-MEMORY UNIT] NEW-H-02.3: deleteAttendanceByAdmin menolak 409 INVOICE_ALREADY_PAID jika invoice latihan LUNAS/SEBAGIAN, dan menghapus atomik jika BELUM BAYAR', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', classGroupId: 'U11' }));
    const service = new TrustedBackendService(store, 'legacy');
    const adminActor = { uid: 'admin-1', role: 'admin' as const, email: 'admin@example.invalid' };

    // A. Unpaid invoice -> atomic delete removes both attendance and unpaid INV-LAT
    const rec1 = await service.recordAttendanceWithFeeTransaction(
      { studentId: 'BFA-016', date: '2026-11-11', status: 'HADIR' },
      adminActor
    );
    assert.equal(rec1.attendance.id, 'ATT-BFA-016-20261111');
    assert.ok(await store.getInvoice('INV-LAT-BFA-016-20261111'));

    const del1 = await service.deleteAttendanceByAdmin('ATT-BFA-016-20261111');
    assert.equal(del1.success, true);
    assert.equal(del1.deletedInvoiceId, 'INV-LAT-BFA-016-20261111');
    assert.equal(await store.getInvoice('INV-LAT-BFA-016-20261111'), null);
    assert.equal(store.getAllAttendances().filter((a) => a.studentId === 'BFA-016').length, 0);

    // B. Partially paid (SEBAGIAN) invoice -> MUST reject 409 INVOICE_ALREADY_PAID
    await service.recordAttendanceWithFeeTransaction(
      { studentId: 'BFA-016', date: '2026-11-12', status: 'HADIR' },
      adminActor
    );
    await service.processInvoicePaymentAtomic({
      invoiceId: 'INV-LAT-BFA-016-20261112',
      amount: 5000,
      paymentMethod: 'Tunai',
      paymentDate: '2026-11-12',
      staffName: 'Admin BFA',
    });
    assert.equal((await store.getInvoice('INV-LAT-BFA-016-20261112'))?.status, 'SEBAGIAN');

    await assert.rejects(
      () => service.deleteAttendanceByAdmin('ATT-BFA-016-20261112'),
      (err: any) => err?.code === 'INVOICE_ALREADY_PAID' && err?.statusCode === 409
    );
    assert.ok(await store.getInvoice('INV-LAT-BFA-016-20261112'), 'Invoice SEBAGIAN harus tetap utuh');
    assert.equal(store.getAllAttendances().filter((a) => a.studentId === 'BFA-016').length, 1, 'Presensi harus tetap utuh');
    assert.equal(typeof FirestoreBackendStore.prototype.deleteAttendanceAtomicTransaction, 'function');
  });

  // =========================================================================
  // PRIORITAS 3 — NEW-H-03: PVR DUPLICATE INVOICE IDS
  // =========================================================================
  console.log('\n[PRIORITAS 3 — NEW-H-03] Anti-Duplikasi invoiceIds pada PVR:');

  await test('[EXPRESS/SUPERTEST INTEGRATION] NEW-H-03.1: PVR dengan duplicate invoiceIds [INV-001, INV-001] ditolak 400 tanpa mutasi invoice/payment/kas', async () => {
    assert.throws(() => validateUniquePvrInvoiceIds(['INV-001', 'INV-001']), /VALIDATION_ERROR/);
    assert.throws(() => validateUniquePvrInvoiceIds(['INV-001', ' inv-001 ']), /VALIDATION_ERROR/);

    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016' }));
    await store.saveInvoice({
      id: 'INV-DUP-001',
      studentId: 'BFA-016',
      studentName: 'Fadhil Pratama',
      classGroupId: 'U11',
      type: 'Bulanan',
      period: 'November 2026',
      amount: 150000,
      paidAmount: 0,
      remainingAmount: 150000,
      status: 'BELUM BAYAR',
      dueDate: '2026-11-10',
      createdAt: '01/11/2026',
    });
    await store.savePaymentVerification({
      id: 'PVR-DUP-ATTACK',
      referenceNumber: 'TRF-DUP-001',
      studentId: 'BFA-016',
      studentName: 'Fadhil Pratama',
      classGroupId: 'U11',
      amount: 300000,
      paymentMethod: 'Transfer Bank BCA',
      invoiceIds: ['INV-DUP-001', 'INV-DUP-001'],
      status: 'MENUNGGU_VERIFIKASI',
      submittedAt: '2026-11-18T10:00:00.000Z',
    });

    const service = new TrustedBackendService(store, 'legacy');
    const app = buildTestApp(store, service);

    const res = await request(app)
      .post('/api/payment-verifications/approve')
      .set('Authorization', 'Bearer admin')
      .send({ requestId: 'PVR-DUP-ATTACK', verifiedBy: 'Admin BFA' });

    assert.equal(res.status, 400);
    assert.equal(res.body.error?.code, 'VALIDATION_FAILED');

    // Verify ZERO mutation on invoice, payment, cash mutation, and PVR status
    const inv = await store.getInvoice('INV-DUP-001');
    assert.equal(inv?.status, 'BELUM BAYAR');
    assert.equal(inv?.paidAmount, 0);
    assert.equal(inv?.remainingAmount, 150000);
    assert.equal((await store.listInvoicePaymentsByInvoice('INV-DUP-001')).length, 0);
    assert.equal(store.getAllCashMutations().length, 0);
    assert.equal((await store.getPaymentVerification('PVR-DUP-ATTACK'))?.status, 'MENUNGGU_VERIFIKASI');
  });

  await test('[IN-MEMORY UNIT] NEW-H-03.2: PVR dengan invoiceIds unik [INV-001, INV-002] tetap berhasil disetujui atomik', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016' }));
    for (const id of ['INV-OK-1', 'INV-OK-2']) {
      await store.saveInvoice({
        id,
        studentId: 'BFA-016',
        studentName: 'Fadhil Pratama',
        classGroupId: 'U11',
        type: 'Bulanan',
        period: 'November 2026',
        amount: 100000,
        paidAmount: 0,
        remainingAmount: 100000,
        status: 'BELUM BAYAR',
        dueDate: '2026-11-10',
        createdAt: '01/11/2026',
      });
    }
    await store.savePaymentVerification({
      id: 'PVR-OK-MULTI',
      referenceNumber: 'TRF-OK-001',
      studentId: 'BFA-016',
      studentName: 'Fadhil Pratama',
      classGroupId: 'U11',
      amount: 200000,
      paymentMethod: 'Transfer Bank BCA',
      invoiceIds: ['INV-OK-1', 'INV-OK-2'],
      status: 'MENUNGGU_VERIFIKASI',
      submittedAt: '2026-11-18T10:00:00.000Z',
    });

    const service = new TrustedBackendService(store, 'legacy');
    const approved = await service.approvePaymentVerificationAtomic({
      requestId: 'PVR-OK-MULTI',
      verifiedBy: 'Admin BFA',
    });
    assert.equal(approved.request.status, 'DISETUJUI');
    assert.equal(approved.processedInvoices.length, 2);
    assert.equal((await store.getInvoice('INV-OK-1'))?.status, 'LUNAS');
    assert.equal((await store.getInvoice('INV-OK-2'))?.status, 'LUNAS');
    assert.equal(store.getAllCashMutations().length, 2);
  });

  // =========================================================================
  // PRIORITAS 4 — NEW-M-01: LEGACY PII & CUSTOMPASSWORD ROOT CLEANUP
  // =========================================================================
  console.log('\n[PRIORITAS 4 — NEW-M-01] Cleanup Semantik PII & customPassword Root Dokumen Legacy:');

  await test('[IN-MEMORY UNIT] NEW-M-01.1: updateStudentByAdmin, setStudentCustomPasswordByAdmin, dan saveCoachByAdmin memindahkan PII legacy lalu menghapus field root via deleteFields', async () => {
    const store = new InMemoryBackendStore();
    const deletedStudentFieldsLog: string[][] = [];
    const deletedCoachFieldsLog: string[][] = [];

    const origSaveStudent = store.saveStudent.bind(store);
    store.saveStudent = async (student, options) => {
      if (options?.deleteFields) deletedStudentFieldsLog.push([...options.deleteFields]);
      return origSaveStudent(student, options);
    };
    const origSaveCoach = store.saveCoach.bind(store);
    store.saveCoach = async (coach, options) => {
      if (options?.deleteFields) deletedCoachFieldsLog.push([...options.deleteFields]);
      return origSaveCoach(coach, options);
    };

    // Seed legacy root student with plaintext PII + customPassword directly on root
    await origSaveStudent(
      buildStudent({
        id: 'BFA-LEG-1',
        phone: '081277776666',
        birthPlace: 'Karawang',
        birthDate: '2014-06-15',
        documents: { kk: 'LEGACY_KK' },
        customPassword: 'LegacyRootPlaintext',
      })
    );

    const service = new TrustedBackendService(store, 'legacy');

    // Admin updates ONLY name (does not resend phone/birthDate/documents) -> MUST preserve legacy PII into /private/pii AND delete from root!
    await service.updateStudentByAdmin('BFA-LEG-1', { name: 'Nama Diperbarui' });

    const rootAfter = await store.getStudent('BFA-LEG-1');
    const piiAfter = await store.getStudentPii('BFA-LEG-1');
    assert.equal(rootAfter?.name, 'Nama Diperbarui');
    assert.equal('phone' in (rootAfter as any), false);
    assert.equal('birthPlace' in (rootAfter as any), false);
    assert.equal('birthDate' in (rootAfter as any), false);
    assert.equal('documents' in (rootAfter as any), false);
    assert.equal('customPassword' in (rootAfter as any), false);
    assert.equal(piiAfter?.phone, '081277776666', 'Legacy phone wajib diselamatkan ke /private/pii sebelum root dihapus');
    assert.equal(piiAfter?.birthPlace, 'Karawang');
    assert.equal(piiAfter?.birthDate, '2014-06-15');
    assert.deepEqual(piiAfter?.documents, { kk: 'LEGACY_KK' });
    assert.ok(
      deletedStudentFieldsLog.some((fields) =>
        ['phone', 'birthPlace', 'birthDate', 'documents', 'customPassword'].every((f) => fields.includes(f))
      ),
      'saveStudent wajib meneruskan deleteFields untuk penghapusan eksplisit (FieldValue.delete() di Firestore)'
    );

    // Admin sets custom password -> writes scrypt hash to /private/security & requests deleteFields ['customPassword']
    await service.setStudentCustomPasswordByAdmin('BFA-LEG-1', 'SandiBaru2026!', 'Admin BFA');
    const secAfter = await store.getStudentSecurity('BFA-LEG-1');
    assert.ok(secAfter?.passwordHash?.startsWith('scrypt$'));
    assert.equal('customPassword' in (await store.getStudent('BFA-LEG-1') as any), false);

    // Legacy Coach root doc with phone & licenseNumber -> migrated to /private/contact & deleted from root
    await origSaveCoach({
      id: 'COA-LEG-1',
      name: 'Coach Legacy',
      phone: '081355554444',
      licenseNumber: 'AFC-B-LEGACY',
      specialization: 'Kiper',
      classGroups: ['U11'],
      joinedDate: '2024-01-01',
      status: 'Aktif',
    } as any);

    await service.toggleCoachStatusByAdmin('COA-LEG-1', 'Non-Aktif');
    const coachRoot = await store.getCoach('COA-LEG-1');
    const coachPrivate = await store.getCoachPrivateContact('COA-LEG-1');
    assert.equal(coachRoot?.status, 'Non-Aktif');
    assert.equal('phone' in (coachRoot as any), false);
    assert.equal('licenseNumber' in (coachRoot as any), false);
    assert.equal(coachPrivate?.phone, '081355554444');
    assert.equal(coachPrivate?.licenseNumber, 'AFC-B-LEGACY');
    assert.ok(
      deletedCoachFieldsLog.some((fields) => fields.includes('phone') && fields.includes('licenseNumber')),
      'saveCoach wajib meneruskan deleteFields untuk menghapus phone & licenseNumber dari root'
    );
  });

  // =========================================================================
  // PRIORITAS 5 — NEW-M-02: ANTI-ENUMERATION PARENT LOGIN & AUTHENTICATED SWITCH
  // =========================================================================
  console.log('\n[PRIORITAS 5 — NEW-M-02] Anti-Enumeration Parent Login & Authenticated Switch-Student:');

  await test('[EXPRESS/SUPERTEST INTEGRATION] NEW-M-02.1: Login Parent wajib phone + studentId; semua kegagalan pra-auth seragam (401 INVALID_CREDENTIALS); tidak bocor siblings sebelum auth', async () => {
    const store = new InMemoryBackendStore();
    const service = new TrustedBackendService(store, 'legacy', { allowRegistrationForTest: true });

    const s1 = await service.registerStudentAndIncrementCounter(
      {
        name: 'Anak Pertama',
        birthPlace: 'Karawang',
        birthDate: '2014-01-01',
        gender: 'L',
        parentName: 'Bpk. Budi',
        phone: '081290001111',
        classGroupId: 'U12',
        jerseyNumber: 7,
        customPassword: 'KeluargaPassword2026!',
      },
      'admin'
    );
    const s2 = await service.registerStudentAndIncrementCounter(
      {
        name: 'Anak Kedua',
        birthPlace: 'Karawang',
        birthDate: '2016-01-01',
        gender: 'L',
        parentName: 'Bpk. Budi',
        phone: '081290001111',
        classGroupId: 'U10',
        jerseyNumber: 8,
        customPassword: 'KeluargaPassword2026!',
      },
      'admin'
    );
    const sPending = await service.registerStudentAndIncrementCounter(
      {
        name: 'Anak Pending',
        birthPlace: 'Karawang',
        birthDate: '2017-01-01',
        gender: 'L',
        parentName: 'Bpk. Budi',
        phone: '081290001111',
        classGroupId: 'U9',
        jerseyNumber: 9,
        customPassword: 'KeluargaPassword2026!',
      },
      'public'
    );

    // Override signer for deterministic test without cloud IAM
    const origAuth = service.authenticateParentAndIssueToken.bind(service);
    service.authenticateParentAndIssueToken = (params) =>
      origAuth({ ...params, customTokenSigner: async ({ uid }) => `mock-signed-token-${uid}` });

    const app = buildTestApp(
      store,
      service,
      new SlidingWindowLoginRateLimiter({ windowMs: 60_000, maxIpAttempts: 100, maxIdentityAttempts: 100 })
    );

    // 1. Phone only (no studentId) -> 401 uniform, NO siblings, NO MULTIPLE_CHILDREN
    const phoneOnly = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081290001111' });

    // 2. Unknown phone + NIS -> 401 uniform
    const unknownPhone = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '089999999999', studentId: s1.generatedId, password: 'wrong' });

    // 3. Mismatched NIS -> 401 uniform
    const wrongNis = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081290001111', studentId: 'BFA-999', password: 'KeluargaPassword2026!' });

    // 4. Unapproved / pending student -> 401 uniform
    const pendingAttempt = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081290001111', studentId: sPending.generatedId, password: 'KeluargaPassword2026!' });

    // 5. Wrong password -> 401 uniform
    const wrongPass = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081290001111', studentId: s1.generatedId, password: 'SalahPassword!' });

    const allFailed = [phoneOnly, unknownPhone, wrongNis, pendingAttempt, wrongPass];
    for (const res of allFailed) {
      assert.equal(res.status, 401);
      assert.equal(res.body.success, false);
      assert.equal(res.body.error?.code, 'INVALID_CREDENTIALS');
      assert.equal(res.body.error?.message, UNIFORM_PARENT_AUTH_ERROR_MESSAGE);
      assert.deepEqual(res.body, phoneOnly.body, 'Semua kegagalan pra-auth wajib mengembalikan bentuk respons identik');
      assert.equal(res.body.siblings, undefined, 'siblings DILARANG muncul pada respons gagal pra-auth');
      assert.equal(res.body.requiresPassword, undefined, 'requiresPassword oracle DILARANG muncul');
      assert.ok(!JSON.stringify(res.body).includes('Anak Pertama'));
      assert.ok(!JSON.stringify(res.body).includes('Anak Kedua'));
    }

    // 6. Authenticated valid login -> 200 OK with verified siblings (excluding pending child!)
    const validLogin = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081290001111', studentId: s1.generatedId, password: 'KeluargaPassword2026!' });
    assert.equal(validLogin.status, 200);
    assert.equal(validLogin.body.success, true);
    assert.deepEqual(
      validLogin.body.siblings.map((s: any) => s.id).sort(),
      [s1.generatedId, s2.generatedId].sort()
    );
  });

  await test('[EXPRESS/SUPERTEST INTEGRATION] NEW-M-02.2: POST /api/parent/switch-student hanya menerima sesi Parent terautentikasi & saudara sekandung yang disetujui', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak', phone: '081200000160' }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik', phone: '081200000160', classGroupId: 'U9' }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.saveStudent(buildStudent({ id: 'BFA-099', name: 'Keluarga Lain', phone: '081900009999' }));
    await store.saveStudentPii('BFA-099', { phone: '081900009999' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    const origSwitch = service.switchParentStudentAndIssueToken.bind(service);
    service.switchParentStudentAndIssueToken = (params) =>
      origSwitch({ ...params, customTokenSigner: async ({ uid }) => `switched-token-${uid}` });

    const app = buildTestApp(store, service);

    // Negative: Unauthenticated -> 401
    const noAuth = await request(app).post('/api/parent/switch-student').send({ studentId: 'BFA-017' });
    assert.equal(noAuth.status, 401);

    // Negative: Coach role -> 403
    const coachTry = await request(app)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer coach-u11')
      .send({ studentId: 'BFA-017' });
    assert.equal(coachTry.status, 403);

    // Negative: Parent tries to switch to unrelated student (BFA-099) -> 403 PERMISSION_DENIED
    const stealTry = await request(app)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-099' });
    assert.equal(stealTry.status, 403);

    // Positive: Parent switches to verified sibling BFA-017 -> 200 OK with new custom token
    const validSwitch = await request(app)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });
    assert.equal(validSwitch.status, 200);
    assert.equal(validSwitch.body.success, true);
    assert.equal(validSwitch.body.user?.studentId, 'BFA-017');
    assert.equal(validSwitch.body.user?.claims?.studentId, 'BFA-017');
    assert.ok(validSwitch.body.token.startsWith('switched-token-parent_'));
  });

  // =========================================================================
  // PRIORITAS 6 — NEW-M-03: ASYNC SCRYPT BOUNDS & RATE LIMITING
  // =========================================================================
  console.log('\n[PRIORITAS 6 — NEW-M-03] Async Scrypt Parameter Bounds & Privacy-Preserving Rate Limiter:');

  await test('[IN-MEMORY UNIT] NEW-M-03.1: hashPasswordAsync / verifyPasswordHashAsync aman, case-sensitive, dan menolak parameter scrypt out-of-bounds tanpa crash', async () => {
    const h = await hashPasswordAsync('SandiAman2026!');
    assert.equal(await verifyPasswordHashAsync('SandiAman2026!', h), true);
    assert.equal(await verifyPasswordHashAsync('sandiaman2026!', h), false);

    // Out-of-bounds scrypt parameter validation
    assert.equal(isValidScryptParams(16384, 8, 1), true);
    assert.equal(isValidScryptParams(1048576, 8, 1), false, 'N terlalu besar harus ditolak');
    assert.equal(isValidScryptParams(12345, 8, 1), false, 'N bukan pangkat dua harus ditolak');
    assert.equal(isValidScryptParams(16384, 32, 1), false, 'r terlalu besar harus ditolak');
    assert.equal(isValidScryptParams(16384, 8, 16), false, 'p terlalu besar harus ditolak');

    // Malicious stored hash with extreme N/r/p rejected gracefully (false, no throw/OOM)
    const fakeSalt = 'a'.repeat(32);
    const fakeKey = 'b'.repeat(128);
    assert.equal(await verifyPasswordHashAsync('test1234', `scrypt$1048576$8$1$${fakeSalt}$${fakeKey}`), false);
    assert.equal(await verifyPasswordHashAsync('test1234', `scrypt$12345$8$1$${fakeSalt}$${fakeKey}`), false);
    assert.equal(await verifyPasswordHashAsync('x'.repeat(300), h), false, 'Password terlalu panjang ditolak bersih');
  });

  await test('[EXPRESS/SUPERTEST INTEGRATION] NEW-M-03.2: Rate limiter login-parent mengembalikan 429 + Retry-After dan tidak menyimpan nomor HP mentah', async () => {
    const store = new InMemoryBackendStore();
    const service = new TrustedBackendService(store, 'legacy');
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIpAttempts: 3,
      maxIdentityAttempts: 3,
    });
    const app = buildTestApp(store, service, limiter);

    const rawPhone = '081200000160';
    for (let i = 0; i < 3; i++) {
      const r = await request(app)
        .post('/api/auth/login-parent')
        .send({ phone: rawPhone, studentId: 'BFA-016', password: 'wrong' });
      assert.equal(r.status, 401);
    }

    const blocked = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: rawPhone, studentId: 'BFA-016', password: 'wrong' });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error?.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers['retry-after']) >= 1, 'Header Retry-After wajib ada pada HTTP 429');

    // Privacy check: raw phone number MUST NOT appear anywhere inside internal limiter keys
    const internalBuckets: Map<string, number[]> = (limiter as any).buckets;
    for (const key of internalBuckets.keys()) {
      assert.ok(!key.includes(rawPhone), 'Raw phone number DILARANG tersimpan sebagai key rate limiter');
      assert.ok(!key.includes('81200000160'));
    }
  });

  // =========================================================================
  // PRIORITAS 7 — NEW-M-04: STUDENT REPORTS BACKEND-ONLY WRITE
  // =========================================================================
  console.log('\n[PRIORITAS 7 — NEW-M-04] Otorisasi studentReports (Trusted Backend-Only Write):');

  await test('[STATIC RULES AUDIT] NEW-M-04.1: firestore.rules & firestore.staging.rules menutup seluruh client write studentReports dan mempertahankan read Coach/Parent', () => {
    for (const file of ['firestore.rules', 'firestore.staging.rules']) {
      const content = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
      const repBlock = content.match(/match \/studentReports\/\{studentId\}\s*\{([\s\S]*?)\n\s*\}/);
      assert.ok(repBlock, `${file}: blok studentReports harus ada`);
      assert.ok(repBlock[1].includes('allow write: if false;'), `${file}: studentReports seluruh client write wajib ditutup; perubahan hanya melalui Trusted Backend`);
      assert.ok(!/allow\\s+(?:create|update|delete)\\s*:/.test(repBlock[1]), `${file}: tidak boleh ada izin client create/update/delete pada studentReports`);
      assert.ok(!/allow\\s+write\\s*:\\s*(?!if false\\s*;)/.test(repBlock[1]), `${file}: seluruh client write studentReports harus tetap ditutup`);
      assert.ok(repBlock[1].includes('isCoach()'), `${file}: Coach read studentReports tetap dipertahankan`);
    }
  });

  // =========================================================================
  // PRIORITAS 8 — NEW-M-05: ARCHIVED STUDENT DELETION & AUDIT PRESERVATION
  // =========================================================================
  console.log('\n[PRIORITAS 8 — NEW-M-05] Penghapusan Siswa Arsip Backend-Only & Preservasi Riwayat:');

  await test('[EXPRESS/SUPERTEST INTEGRATION] NEW-M-05.1: DELETE /api/admin/students/:id menolak siswa Aktif (409), menolak non-Admin (403), dan menghapus arsip + private subdocs tanpa menyentuh riwayat finansial', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-ACT', status: 'Aktif', phone: '081211110001' }));
    await store.saveStudent(buildStudent({ id: 'BFA-ARC', status: 'Non-Aktif', phone: '081211110002' }));
    await store.saveStudentPii('BFA-ARC', { phone: '081211110002', birthPlace: 'Karawang' });
    await store.saveStudentSecurity('BFA-ARC', { passwordHash: await hashPasswordAsync('ArsipPass2026!') });
    const arcPhoneHash = hashPhoneForIndex('081211110002');
    await store.syncParentPhoneIndex('BFA-ARC', null, '081211110002');

    // Historical records that MUST survive student deletion
    await store.saveInvoice({
      id: 'INV-HIST-ARC',
      studentId: 'BFA-ARC',
      studentName: 'Siswa Arsip',
      classGroupId: 'U11',
      type: 'Bulanan',
      period: 'Oktober 2026',
      amount: 150000,
      paidAmount: 150000,
      remainingAmount: 0,
      status: 'LUNAS',
      dueDate: '2026-10-10',
      createdAt: '01/10/2026',
    });
    await store.saveCashMutation({
      id: 'MUT-HIST-ARC',
      date: '2026-10-05',
      type: 'Pemasukan',
      category: 'Pembayaran Tagihan',
      amount: 150000,
      note: 'Riwayat Kas',
      method: 'Transfer',
      staff: 'Admin',
      invoiceId: 'INV-HIST-ARC',
      paymentId: 'PAY-HIST-ARC',
      source: 'INVOICE_PAYMENT',
    });

    const service = new TrustedBackendService(store, 'legacy');
    const app = buildTestApp(store, service);

    // Negative: Coach rejected -> 403
    const coachDel = await request(app)
      .delete('/api/admin/students/BFA-ARC')
      .set('Authorization', 'Bearer coach-u11');
    assert.equal(coachDel.status, 403);

    // Negative: Active student rejected -> 409 STUDENT_ACTIVE_ARCHIVE_REQUIRED
    const activeDel = await request(app)
      .delete('/api/admin/students/BFA-ACT')
      .set('Authorization', 'Bearer admin');
    assert.equal(activeDel.status, 409);
    assert.equal(activeDel.body.error?.code, 'STUDENT_ACTIVE_ARCHIVE_REQUIRED');
    assert.ok(await store.getStudent('BFA-ACT'));

    // Positive: Archived (Non-Aktif) student deleted cleanly with subdocs + phone index, while finance history preserved
    const archiveDel = await request(app)
      .delete('/api/admin/students/BFA-ARC')
      .set('Authorization', 'Bearer admin');
    assert.equal(archiveDel.status, 200);
    assert.equal(archiveDel.body.success, true);
    assert.equal(archiveDel.body.deletedStudentId, 'BFA-ARC');

    assert.equal(await store.getStudent('BFA-ARC'), null);
    assert.equal(await store.getStudentPii('BFA-ARC'), null);
    assert.equal(await store.getStudentSecurity('BFA-ARC'), null);
    assert.deepEqual(await store.getStudentIdsByPhoneHash(arcPhoneHash), []);

    // Historical audit trail preserved 100%
    assert.ok(await store.getInvoice('INV-HIST-ARC'), 'Riwayat invoice wajib dipertahankan');
    assert.equal(store.getAllCashMutations().length, 1, 'Riwayat Buku Kas wajib dipertahankan');
  });

  await test('[STATIC RULES AUDIT] NEW-M-05.2: firestore.rules & firestore.staging.rules menetapkan allow delete: if false pada /students/{studentId}', () => {
    for (const file of ['firestore.rules', 'firestore.staging.rules']) {
      const content = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
      const studentsBlock = content.match(/match \/students\/\{studentId\}\s*\{([\s\S]*?)match \/private\/\{docId\}/);
      assert.ok(studentsBlock, `${file}: blok students harus ada`);
      assert.ok(studentsBlock[1].includes('allow delete: if false;'), `${file}: students delete wajib allow delete: if false;`);
    }
  });

  // =========================================================================
  // PRIORITAS 9 — NEW-M-06: O(1) BOUNDED PARENT LOGIN READ EFFICIENCY
  // =========================================================================
  console.log('\n[PRIORITAS 9 — NEW-M-06] Efisiensi Read Login Parent O(1) (Zero N+1 Collection Scan):');

  await test('[IN-MEMORY UNIT] NEW-M-06.1: Login Parent dengan 100 siswa di store TIDAK melakukan listStudents() dan total reads bounded O(1)', async () => {
    const store = new InMemoryBackendStore();
    const service = new TrustedBackendService(store, 'legacy', { allowRegistrationForTest: true });

    let targetId = '';
    for (let i = 1; i <= 100; i++) {
      const phone = `08120000${String(1000 + i)}`;
      const reg = await service.registerStudentAndIncrementCounter(
        {
          name: `Atlet Ke-${i}`,
          birthPlace: 'Karawang',
          birthDate: '2015-01-01',
          gender: 'L',
          parentName: `Wali ${i}`,
          phone,
          classGroupId: 'U11',
          jerseyNumber: i % 99,
          customPassword: `PassAtlet${i}!`,
        },
        'admin'
      );
      if (i === 57) targetId = reg.generatedId;
    }

    store.resetReadCounts();

    const loginRes = await service.authenticateParentAndIssueToken({
      phone: '081200001057',
      studentId: targetId,
      password: 'PassAtlet57!',
      customTokenSigner: async ({ uid }) => `token-${uid}`,
    });

    assert.equal(loginRes.success, true);
    assert.equal(store.readCounts.listStudents, 0, 'DILARANG memanggil listStudents() full scan saat login Parent');
    const totalReads =
      store.readCounts.getStudent +
      store.readCounts.getStudentPii +
      store.readCounts.getStudentSecurity +
      store.readCounts.getStudentIdsByPhoneHash +
      store.readCounts.findStudentsByLegacyRootPhone;
    assert.ok(
      totalReads <= 6,
      `Total Firestore reads saat login Parent wajib O(1) <= 6, aktual=${totalReads} (${JSON.stringify(store.readCounts)})`
    );
  });

  await test('[STATIC RULES AUDIT] NEW-M-06.2: firestore.rules & firestore.staging.rules menutup seluruh akses client pada /parentPhoneIndex/{phoneHash}', () => {
    for (const file of ['firestore.rules', 'firestore.staging.rules']) {
      const content = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
      const idxBlock = content.match(/match \/parentPhoneIndex\/\{phoneHash\}\s*\{([\s\S]*?)\n\s*\}/);
      assert.ok(idxBlock, `${file}: blok parentPhoneIndex harus ada`);
      assert.ok(idxBlock[1].includes('allow read, write: if false;'), `${file}: parentPhoneIndex wajib backend-only`);
    }
  });

  // =========================================================================
  // PRIORITAS 10 — TEST QUALITY: FAIL-CLOSED EMULATOR PREFLIGHT (EXIT CODE 2)
  // =========================================================================
  console.log('\n[PRIORITAS 10] Verifikasi Fail-Closed BLOCKED (Exit Code 2) pada Semua Suite Emulator:');

  for (const emulatorSuite of [
    'tests/firestore-rules-emulator.test.ts',
    'tests/auth-adapter.test.ts',
    'tests/parent-login-emulator.test.ts',
    'tests/emulator-synthetic.test.ts',
    'tests/app-auth-state.test.ts',
  ]) {
    await test(`[EMULATOR PREFLIGHT] ${emulatorSuite} mengembalikan exit code 2 + [BLOCKED] tanpa emulator aktif`, () => {
      const res = spawnSync('npx', ['tsx', emulatorSuite], {
        cwd: process.cwd(),
        env: { ...process.env, NODE_ENV: 'test', VITE_USE_EMULATOR: 'true' },
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.equal(res.status, 2, `${emulatorSuite}: wajib exit code 2 (BLOCKED), bukan ${res.status}`);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      assert.ok(out.includes('[BLOCKED]'), `${emulatorSuite}: output wajib memuat label [BLOCKED]`);
    });
  }

  console.log(`\n🎉 PHASE 3B.6.4 REMEDIATION TEST SUITE SELESAI: ${passed}/${passed} LULUS.`);
}

runPhase3b64Suite().catch((err) => {
  console.error('Phase 3B.6.4 Remediation Test Suite failed:', err);
  process.exit(1);
});
