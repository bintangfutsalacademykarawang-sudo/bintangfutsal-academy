/**
 * BFA HUB — PHASE 3B.6.2 HIGH-RISK SECURITY REMEDIATION TEST SUITE
 * Menguji secara menyeluruh (positive & negative) seluruh remediasi temuan:
 * - H-01: Isolasi PII students & coaches (root doc tanpa PII, Coach API allowlist, Firestore Rules ketat)
 * - H-02: Penutupan direct client create attendances + validasi server scope Coach (KU/jadwal, tanggal hari ini WIB, anti-overwrite)
 * - H-03: Role+identity scoped cache (`sessionCache.ts`), larangan cache domain finansial untuk Coach/Parent, purge saat logout
 * - H-04: Penutupan pemulihan sesi Parent dari localStorage tanpa Firebase Auth (fail-closed)
 * - H-05: Salted scrypt password hashing, case-sensitive verification, penghapusan fallback plaintext, penanganan legacy plaintext tanpa auto-migrate
 * - M-01: Atomisitas HADIR <-> TIDAK_HADIR (hapus unpaid INV-LAT, tolak 409 jika sudah dibayar, idempoten tanpa duplikat)
 * - M-03: Server-side payload validation pada saveInvoiceByAdmin & saveCashMutationByAdmin
 * - M-04: Serialisasi transaksi atomik approve vs reject PVR (race-safe)
 * - L-01: Fail-closed BLOCKED (exit 2) pada tests/app-auth-state.test.ts saat Auth Emulator tidak aktif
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
  getTodayWibDate,
} from '../src/server/trustedBackendService';
import { FirestoreBackendStore } from '../src/server/firestoreBackendStore';
import { createBackendRouter } from '../src/server/backendRouter';
import { hashPassword, isPasswordHash, verifyPasswordHash } from '../src/server/passwordHash';
import { validateStudentPassword } from '../src/utils/authUtils';
import {
  clearAllBfaClientCaches,
  deriveUserCacheScopeId,
  getScopedCacheKey,
  readScopedCache,
  writeScopedCache,
} from '../src/utils/sessionCache';
import {
  projectCoachForStaffApi,
  projectStudentForCoachApi,
  stripCoachSecretFieldsForPublicDoc,
  stripStudentSecretFieldsForPublicDoc,
} from '../src/utils/piiSanitizer';
import { Student } from '../src/types';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

async function runPhase3b62Suite() {
  let passed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed++;
    console.log(`  ✓ PASS: ${name}`);
  }

  console.log('======================================================================');
  console.log('BFA HUB — PHASE 3B.6.2 HIGH-RISK SECURITY REMEDIATION TEST SUITE');
  console.log('======================================================================\n');

  const todayWib = getTodayWibDate();
  const compactToday = todayWib.replace(/-/g, '');

  // =========================================================================
  // KELOMPOK 1 — H-01: ISOLASI PII STUDENTS & COACHES
  // =========================================================================
  console.log('[H-01] Isolasi PII Students & Coaches:');

  await test('H-01.1: stripStudentSecretFieldsForPublicDoc & stripCoachSecretFieldsForPublicDoc membuang seluruh field PII/password', () => {
    const { publicStudent, piiSubdoc } = stripStudentSecretFieldsForPublicDoc({
      id: 'BFA-016',
      name: 'Fadhil',
      phone: '081200000160',
      birthPlace: 'Karawang',
      birthDate: '2015-03-10',
      documents: { kk: 'secret-kk', akte: 'secret-akte' },
      customPassword: 'plaintext-secret',
    });
    assert.equal('phone' in publicStudent, false);
    assert.equal('birthPlace' in publicStudent, false);
    assert.equal('birthDate' in publicStudent, false);
    assert.equal('documents' in publicStudent, false);
    assert.equal('customPassword' in publicStudent, false);
    assert.equal(publicStudent.id, 'BFA-016');
    assert.equal(publicStudent.name, 'Fadhil');
    assert.equal(piiSubdoc.phone, '081200000160');
    assert.equal(piiSubdoc.birthPlace, 'Karawang');
    assert.equal(piiSubdoc.birthDate, '2015-03-10');
    assert.deepEqual(piiSubdoc.documents, { kk: 'secret-kk', akte: 'secret-akte' });

    const { publicCoach, privateContact } = stripCoachSecretFieldsForPublicDoc({
      id: 'COA-001',
      name: 'Coach Budi',
      phone: '081200001111',
      licenseNumber: 'AFC-C-001',
      specialization: 'Teknik Dasar',
      classGroups: ['U11'],
    });
    assert.equal('phone' in publicCoach, false);
    assert.equal('licenseNumber' in publicCoach, false);
    assert.equal(publicCoach.name, 'Coach Budi');
    assert.equal(privateContact.phone, '081200001111');
    assert.equal(privateContact.licenseNumber, 'AFC-C-001');
  });

  await test('H-01.2: registerStudentAtomic & updateStudentByAdmin memisahkan PII ke /private/pii dan root doc bersih', async () => {
    const store = new InMemoryBackendStore();
    const service = new TrustedBackendService(store, 'legacy', { allowRegistrationForTest: true });

    const created = await service.registerStudentAndIncrementCounter({
      name: 'Atlet Baru',
      birthPlace: 'Karawang',
      birthDate: '2015-04-12',
      gender: 'L',
      parentName: 'Pak Budi',
      phone: '081277778888',
      classGroupId: 'U11',
      jerseyNumber: 12,
      documents: { kk: 'data:image/png;base64,KK123' },
      customPassword: 'PasswordKuat2026!',
    });

    const rawRoot = await store.getStudent(created.generatedId);
    const pii = await store.getStudentPii(created.generatedId);
    const sec = await store.getStudentSecurity(created.generatedId);

    assert.ok(rawRoot);
    assert.equal((rawRoot as any).phone, undefined);
    assert.equal((rawRoot as any).birthPlace, undefined);
    assert.equal((rawRoot as any).birthDate, undefined);
    assert.equal((rawRoot as any).documents, undefined);
    assert.equal((rawRoot as any).customPassword, undefined);
    assert.equal(rawRoot?.hasCustomPassword, true);

    assert.equal(pii?.phone, '081277778888');
    assert.equal(pii?.birthPlace, 'Karawang');
    assert.equal(pii?.birthDate, '2015-04-12');
    assert.equal(pii?.documents?.kk, 'data:image/png;base64,KK123');

    assert.ok(sec?.passwordHash && isPasswordHash(sec.passwordHash));
    assert.equal(sec?.customPassword, undefined);

    // Admin update keeps root doc clean while updating /private/pii
    await service.updateStudentByAdmin(created.generatedId, {
      name: 'Atlet Baru Edit',
      phone: '081399990000',
      birthPlace: 'Bekasi',
      birthDate: '2015-04-13',
      documents: { akte: 'data:image/png;base64,AKTE999' },
    });

    const updatedRoot = await store.getStudent(created.generatedId);
    const updatedPii = await store.getStudentPii(created.generatedId);
    assert.equal(updatedRoot?.name, 'Atlet Baru Edit');
    assert.equal((updatedRoot as any).phone, undefined);
    assert.equal((updatedRoot as any).birthDate, undefined);
    assert.equal(updatedPii?.phone, '081399990000');
    assert.equal(updatedPii?.birthPlace, 'Bekasi');
  });

  await test('H-01.3: GET /api/coach/students & /api/coach/coaches tidak mengandung PII dan menolak Parent (403); Admin coach write mengisolasi contact', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent({
      id: 'BFA-016',
      name: 'Fadhil',
      birthPlace: 'Karawang',
      birthDate: '2015-03-10',
      gender: 'L',
      parentName: 'Bpk. Hendra',
      phone: '081200000160',
      classGroupId: 'U11',
      jerseyNumber: 10,
      joinedDate: '2025-01-01',
      status: 'Aktif',
      registrationStatus: 'DISETUJUI',
      documents: { kk: 'SECRET_KK' },
      avatar: '',
    });

    const service = new TrustedBackendService(store, 'legacy');
    const router = createBackendRouter({
      store,
      service,
      env: 'legacy',
      tokenVerifier: async (token) => {
        if (token === 'admin') return { uid: 'admin-1', claims: { role: 'admin', admin: true }, email: 'admin@example.invalid' };
        if (token === 'coach') return { uid: 'coach-1', claims: { role: 'coach', coach: true }, email: 'coach@bfa.my.id' };
        return { uid: 'parent-1', claims: { role: 'parent', studentId: 'BFA-016' } };
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api', router);

    // Admin saves coach -> isolates phone & licenseNumber
    const saveCoachRes = await request(app)
      .post('/api/admin/coaches/save')
      .set('Authorization', 'Bearer admin')
      .send({
        id: 'COA-001',
        name: 'Coach Budi',
        phone: '081200001111',
        licenseNumber: 'AFC-C-999',
        specialization: 'Teknik Dasar',
        classGroups: ['U11'],
        status: 'Aktif',
      });
    assert.equal(saveCoachRes.status, 200);
    const rawCoach = await store.getCoach('COA-001');
    const coachPrivate = await store.getCoachPrivateContact('COA-001');
    assert.equal((rawCoach as any).phone, undefined);
    assert.equal((rawCoach as any).licenseNumber, undefined);
    assert.equal(coachPrivate?.phone, '081200001111');
    assert.equal(coachPrivate?.licenseNumber, 'AFC-C-999');

    // Coach reads /api/coach/students -> zero PII
    const coachStudentsRes = await request(app)
      .get('/api/coach/students')
      .set('Authorization', 'Bearer coach');
    assert.equal(coachStudentsRes.status, 200);
    const serializedStudents = JSON.stringify(coachStudentsRes.body.students);
    assert.ok(!serializedStudents.includes('081200000160'));
    assert.ok(!serializedStudents.includes('2015-03-10'));
    assert.ok(!serializedStudents.includes('SECRET_KK'));

    // Coach reads /api/coach/coaches -> zero phone/licenseNumber
    const coachCoachesRes = await request(app)
      .get('/api/coach/coaches')
      .set('Authorization', 'Bearer coach');
    assert.equal(coachCoachesRes.status, 200);
    const serializedCoaches = JSON.stringify(coachCoachesRes.body.coaches);
    assert.ok(!serializedCoaches.includes('081200001111'));
    assert.ok(!serializedCoaches.includes('AFC-C-999'));

    // Parent rejected on Coach endpoints
    const parentTryStudents = await request(app)
      .get('/api/coach/students')
      .set('Authorization', 'Bearer parent');
    assert.equal(parentTryStudents.status, 403);

    // Coach rejected on Admin student update & coach save
    const coachTryUpdate = await request(app)
      .put('/api/admin/students/BFA-016')
      .set('Authorization', 'Bearer coach')
      .send({ name: 'Bypass' });
    assert.equal(coachTryUpdate.status, 403);

    const coachTrySaveCoach = await request(app)
      .post('/api/admin/coaches/save')
      .set('Authorization', 'Bearer coach')
      .send({ name: 'Fake Coach' });
    assert.equal(coachTrySaveCoach.status, 403);

    // Projection unit check (strict allowlist: PII fields MUST be completely absent)
    const projS = projectStudentForCoachApi({
      id: 'BFA-016',
      name: 'Fadhil',
      phone: '081200000160',
      birthPlace: 'Karawang',
      birthDate: '2015-03-10',
      documents: { kk: 'SECRET' },
      customPassword: 'secret',
    });
    assert.equal('phone' in projS, false);
    assert.equal('birthPlace' in projS, false);
    assert.equal('birthDate' in projS, false);
    assert.equal('documents' in projS, false);
    assert.equal('customPassword' in projS, false);

    const projC = projectCoachForStaffApi({
      id: 'COA-001',
      name: 'Coach Budi',
      phone: '081200001111',
      licenseNumber: 'AFC-C-999',
    });
    assert.equal('phone' in projC, false);
    assert.equal('licenseNumber' in projC, false);
  });

  await test('H-01.4 & H-02.1: firestore.rules dan firestore.staging.rules menutup Coach direct read /students & /coaches serta semua direct write /attendances', () => {
    const prodRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const stagingRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.staging.rules'), 'utf8');

    for (const [label, content] of [
      ['firestore.rules', prodRules],
      ['firestore.staging.rules', stagingRules],
    ]) {
      const studentsBlock = content.match(/match \/students\/\{studentId\}\s*\{([\s\S]*?)match \/private\/\{docId\}/);
      assert.ok(studentsBlock, `${label}: match /students block harus ada`);
      const normStudents = studentsBlock[1].replace(/\s+/g, ' ');
      assert.ok(!normStudents.includes('isCoach()'), `${label}: Coach DILARANG membaca langsung /students/{id}`);
      assert.ok(
        normStudents.includes("!request.resource.data.diff(resource.data).affectedKeys().hasAny([ 'customPassword', 'hasCustomPassword', 'phone', 'birthPlace', 'birthDate', 'documents' ])") ||
          normStudents.includes("!request.resource.data.diff(resource.data).affectedKeys().hasAny(['customPassword', 'hasCustomPassword', 'phone', 'birthPlace', 'birthDate', 'documents'])"),
        `${label}: update /students/{id} wajib memblokir PII/password/hasCustomPassword diff`
      );

      const coachesBlock = content.match(/match \/coaches\/\{coachId\}\s*\{([\s\S]*?)match \/private\/\{docId\}/);
      assert.ok(coachesBlock, `${label}: match /coaches block harus ada`);
      assert.ok(coachesBlock[1].includes('allow read: if isValidId(coachId) && isAdmin();'), `${label}: /coaches hanya Admin read`);
      assert.ok(coachesBlock[1].includes('allow write: if false;'), `${label}: /coaches wajib backend-only write`);

      const attBlock = content.match(/match \/attendances\/\{attendanceId\}\s*\{([\s\S]*?)\n\s*\}/);
      assert.ok(attBlock, `${label}: match /attendances block harus ada`);
      assert.ok(attBlock[1].includes('allow create, update, delete: if false;'), `${label}: /attendances wajib memblokir semua client write`);
      assert.ok(!content.includes('isValidCoachAttendanceCreate'), `${label}: helper unused isValidCoachAttendanceCreate harus dihapus`);
    }
  });

  // =========================================================================
  // KELOMPOK 2 — H-02 & M-01: PRESENSI SERVER-SIDE SCOPE & ATOMISITAS INVOICE
  // =========================================================================
  console.log('\n[H-02 & M-01] Scope Presensi Coach & Atomisitas HADIR <-> TIDAK_HADIR:');

  await test('H-02.2: Coach ditolak mencatat presensi tanggal historis/masa depan (403), KU di luar scope (403), & overwrite status (403); diizinkan hari ini + KU sah; Admin diizinkan koreksi historis', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent({
      id: 'BFA-016',
      name: 'Fadhil U11',
      birthPlace: 'Karawang',
      birthDate: '2015-03-10',
      gender: 'L',
      parentName: 'Wali',
      phone: '081200000160',
      classGroupId: 'U11',
      jerseyNumber: 10,
      joinedDate: '2025-01-01',
      status: 'Aktif',
      registrationStatus: 'DISETUJUI',
      documents: {},
      avatar: '',
    });
    await store.saveStudent({
      id: 'BFA-020',
      name: 'Bima U15',
      birthPlace: 'Karawang',
      birthDate: '2011-03-10',
      gender: 'L',
      parentName: 'Wali 2',
      phone: '081200002222',
      classGroupId: 'U15',
      jerseyNumber: 9,
      joinedDate: '2025-01-01',
      status: 'Aktif',
      registrationStatus: 'DISETUJUI',
      documents: {},
      avatar: '',
    });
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
    const router = createBackendRouter({
      store,
      service,
      env: 'legacy',
      tokenVerifier: async (token) => {
        if (token === 'admin') return { uid: 'admin-1', claims: { role: 'admin', admin: true }, email: 'admin@example.invalid' };
        if (token === 'coach-u11') return { uid: 'coach-u11', claims: { role: 'coach', coach: true }, email: 'coach.u11@bfa.my.id' };
        return { uid: 'coach-unregistered', claims: { role: 'coach', coach: true }, email: 'ghost@bfa.my.id' };
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api', router);

    // 1. Coach historical date -> 403 FORBIDDEN_HISTORICAL_ATTENDANCE
    const coachHistorical = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-u11')
      .send({ studentId: 'BFA-016', date: '2025-01-10', status: 'HADIR' });
    assert.equal(coachHistorical.status, 403);
    assert.equal(coachHistorical.body.error?.code, 'FORBIDDEN_HISTORICAL_ATTENDANCE');

    // 2. Coach unassigned KU (U15) -> 403 COACH_SCOPE_FORBIDDEN
    const coachWrongKu = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-u11')
      .send({ studentId: 'BFA-020', date: todayWib, status: 'HADIR' });
    assert.equal(coachWrongKu.status, 403);
    assert.equal(coachWrongKu.body.error?.code, 'COACH_SCOPE_FORBIDDEN');

    // 3. Unregistered/inactive coach -> 403 COACH_SCOPE_FORBIDDEN (fail-closed)
    const ghostCoach = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-ghost')
      .send({ studentId: 'BFA-016', date: todayWib, status: 'HADIR' });
    assert.equal(ghostCoach.status, 403);
    assert.equal(ghostCoach.body.error?.code, 'COACH_SCOPE_FORBIDDEN');

    // 4. Coach today + assigned KU (U11) -> 200 OK + atomic invoice
    const coachValid = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-u11')
      .send({ studentId: 'BFA-016', date: todayWib, status: 'HADIR' });
    assert.equal(coachValid.status, 200);
    assert.equal(coachValid.body.invoice?.id, `INV-LAT-BFA-016-${compactToday}`);

    // 5. Coach overwrite existing attendance status HADIR -> TIDAK_HADIR -> 403 COACH_OVERWRITE_FORBIDDEN
    const coachOverwrite = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer coach-u11')
      .send({ studentId: 'BFA-016', date: todayWib, status: 'TIDAK_HADIR' });
    assert.equal(coachOverwrite.status, 403);
    assert.equal(coachOverwrite.body.error?.code, 'COACH_OVERWRITE_FORBIDDEN');

    // 6. Admin historical attendance correction -> 200 OK
    const adminHistorical = await request(app)
      .post('/api/attendance/record')
      .set('Authorization', 'Bearer admin')
      .send({ studentId: 'BFA-020', date: '2025-01-10', status: 'HADIR' });
    assert.equal(adminHistorical.status, 200);
    assert.equal(adminHistorical.body.invoice?.id, 'INV-LAT-BFA-020-20250110');
  });

  await test('M-01.1: Transaksi atomik HADIR -> TIDAK_HADIR membatalkan unpaid INV-LAT dan menolak 409 jika sudah dibayar; retry HADIR tidak menduplikasi invoice', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent({
      id: 'BFA-016',
      name: 'Fadhil',
      birthPlace: 'Karawang',
      birthDate: '2015-03-10',
      gender: 'L',
      parentName: 'Wali',
      phone: '081200000160',
      classGroupId: 'U11',
      jerseyNumber: 10,
      joinedDate: '2025-01-01',
      status: 'Aktif',
      registrationStatus: 'DISETUJUI',
      documents: {},
      avatar: '',
    });
    const service = new TrustedBackendService(store, 'legacy');
    const adminActor = { uid: 'admin-1', role: 'admin' as const, email: 'admin@example.invalid' };

    // 1. Concurrent HADIR calls on same student+date -> single invoice only
    const [r1, r2] = await Promise.all([
      service.recordAttendanceWithFeeTransaction({ studentId: 'BFA-016', date: '2026-11-10', status: 'HADIR' }, adminActor),
      service.recordAttendanceWithFeeTransaction({ studentId: 'BFA-016', date: '2026-11-10', status: 'HADIR' }, adminActor),
    ]);
    assert.equal(r1.invoice?.id, 'INV-LAT-BFA-016-20261110');
    assert.equal(r2.invoice?.id, 'INV-LAT-BFA-016-20261110');
    const studentInvoices = await store.listInvoicesByStudent('BFA-016');
    assert.equal(studentInvoices.filter((i) => i.id === 'INV-LAT-BFA-016-20261110').length, 1);

    // 2. Admin changes HADIR -> TIDAK_HADIR when unpaid -> invoice deleted atomically
    const cancelRes = await service.recordAttendanceWithFeeTransaction(
      { studentId: 'BFA-016', date: '2026-11-10', status: 'TIDAK_HADIR' },
      adminActor
    );
    assert.equal(cancelRes.feeGenerated, false);
    assert.equal(cancelRes.cancelledInvoiceId, 'INV-LAT-BFA-016-20261110');
    assert.equal(await store.getInvoice('INV-LAT-BFA-016-20261110'), null);

    // 3. Re-mark HADIR, pay invoice, then attempt TIDAK_HADIR -> rejected 409 INVOICE_ALREADY_PAID
    await service.recordAttendanceWithFeeTransaction(
      { studentId: 'BFA-016', date: '2026-11-10', status: 'HADIR' },
      adminActor
    );
    await service.processInvoicePaymentAtomic({
      invoiceId: 'INV-LAT-BFA-016-20261110',
      amount: 15000,
      paymentMethod: 'Tunai',
      paymentDate: '2026-11-10',
      staffName: 'Admin BFA',
    });

    await assert.rejects(
      () =>
        service.recordAttendanceWithFeeTransaction(
          { studentId: 'BFA-016', date: '2026-11-10', status: 'TIDAK_HADIR' },
          adminActor
        ),
      (err: any) => err?.code === 'INVOICE_ALREADY_PAID' && err?.statusCode === 409
    );
    // Paid invoice and HADIR attendance remain untouched
    assert.equal((await store.getInvoice('INV-LAT-BFA-016-20261110'))?.status, 'LUNAS');
  });

  // =========================================================================
  // KELOMPOK 3 — H-03 & H-04: SCOPED CACHE & FAIL-CLOSED SESSION
  // =========================================================================
  console.log('\n[H-03 & H-04] Scoped Cache & Fail-Closed Auth Session:');

  await test('H-03.1: sessionCache memisahkan kunci berdasarkan role+identity, menolak domain finansial untuk Coach/Parent, dan clearAllBfaClientCaches membersihkan semua kunci', () => {
    const ls = createMemoryStorage({
      bfa_students: '[{"id":"LEGACY"}]',
      bfa_invoices: '[{"id":"LEGACY-INV"}]',
      bfa_cash_mutations: '[{"id":"LEGACY-MUT"}]',
      bfa_parent_session: '{"role":"parent","studentId":"BFA-016"}',
    });
    const ss = createMemoryStorage({ token: 'secret' });

    const adminUser = { role: 'admin' as const, name: 'Admin', emailOrPhone: 'admin@example.invalid' };
    const coachUser = { role: 'coach' as const, name: 'Coach Budi', emailOrPhone: 'coach@bfa.my.id' };
    const parentUser = { role: 'parent' as const, name: 'Wali', emailOrPhone: '0812', studentId: 'BFA-016' };

    assert.ok(deriveUserCacheScopeId(adminUser)?.startsWith('admin:'));
    assert.ok(deriveUserCacheScopeId(coachUser)?.startsWith('coach:'));
    assert.ok(deriveUserCacheScopeId(parentUser)?.startsWith('parent:'));

    // Coach cannot cache invoices or cash_mutations
    assert.equal(getScopedCacheKey(coachUser, 'invoices'), null);
    assert.equal(getScopedCacheKey(coachUser, 'cash_mutations'), null);
    assert.equal(writeScopedCache(coachUser, 'invoices', [{ id: 'INV-1' }], ls), false);
    assert.equal(readScopedCache(coachUser, 'invoices', ls), null);

    // Parent cannot cache cash_mutations
    assert.equal(getScopedCacheKey(parentUser, 'cash_mutations'), null);
    assert.equal(writeScopedCache(parentUser, 'cash_mutations', [{ id: 'MUT-1' }], ls), false);

    // Admin can cache invoices under its own scope, isolated from Coach/Parent
    assert.equal(writeScopedCache(adminUser, 'invoices', [{ id: 'INV-ADMIN' }], ls), true);
    assert.deepEqual(readScopedCache(adminUser, 'invoices', ls), [{ id: 'INV-ADMIN' }]);
    assert.equal(readScopedCache(parentUser, 'invoices', ls), null);

    // Purge clears ALL legacy & scoped keys + sessionStorage
    clearAllBfaClientCaches(ls, ss);
    assert.equal(ls.getItem('bfa_students'), null);
    assert.equal(ls.getItem('bfa_invoices'), null);
    assert.equal(ls.getItem('bfa_cash_mutations'), null);
    assert.equal(ls.getItem('bfa_parent_session'), null);
    assert.equal(ls.length, 0);
    assert.equal(ss.length, 0);
  });

  await test('H-03.2 & H-04.1: App.tsx & exportHelpers.ts tidak lagi memakai unscoped localStorage cache atau memulihkan sesi Parent dari localStorage', () => {
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const exportSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/utils/exportHelpers.ts'), 'utf8');

    assert.ok(!appSrc.includes("localStorage.getItem('bfa_parent_session')"), 'App.tsx dilarang membaca bfa_parent_session');
    assert.ok(!appSrc.includes("localStorage.setItem('bfa_parent_session'"), 'App.tsx dilarang menulis bfa_parent_session');
    assert.ok(!appSrc.includes("localStorage.setItem('bfa_auth_user'"), 'App.tsx dilarang menulis bfa_auth_user');
    assert.ok(!appSrc.includes("localStorage.setItem('bfa_students'"), 'App.tsx dilarang menulis unscoped bfa_students');
    assert.ok(!appSrc.includes("localStorage.setItem('bfa_invoices'"), 'App.tsx dilarang menulis unscoped bfa_invoices');
    assert.ok(!appSrc.includes("localStorage.setItem('bfa_cash_mutations'"), 'App.tsx dilarang menulis unscoped bfa_cash_mutations');
    assert.ok(!appSrc.includes("localStorage.setItem('bfa_attendances'"), 'App.tsx dilarang menulis unscoped bfa_attendances');
    assert.ok(appSrc.includes('clearAllBfaClientCaches()'), 'App.tsx wajib membersihkan seluruh cache saat unauthenticated/logout');
    assert.ok(!exportSrc.includes("localStorage.getItem('bfa_invoices')"), 'exportHelpers.ts dilarang membaca unscoped bfa_invoices');
    assert.ok(!exportSrc.includes("localStorage.getItem('bfa_students')"), 'exportHelpers.ts dilarang membaca unscoped bfa_students');
  });

  // =========================================================================
  // KELOMPOK 4 — H-05: SALTED SCRYPT PASSWORD HASHING
  // =========================================================================
  console.log('\n[H-05] Salted Scrypt Password Hashing & Case-Sensitive Verification:');

  await test('H-05.1: hashPassword menghasilkan salt unik per pemanggilan, verifyPasswordHash ketat case-sensitive, dan menolak string non-hash', () => {
    const h1 = hashPassword('BintangFutsal2026!');
    const h2 = hashPassword('BintangFutsal2026!');
    assert.notEqual(h1, h2, 'Salt acak wajib menghasilkan hash berbeda untuk sandi yang sama');
    assert.equal(isPasswordHash(h1), true);
    assert.equal(isPasswordHash('plaintext_secret'), false);
    assert.equal(verifyPasswordHash('BintangFutsal2026!', h1), true);
    assert.equal(verifyPasswordHash('bintangfutsal2026!', h1), false, 'Verifikasi wajib case-sensitive');
    assert.equal(verifyPasswordHash('plaintext_secret', 'plaintext_secret'), false, 'Plaintext bukan hash valid');
  });

  await test('H-05.2: Fallback plaintext dihapus (500 SECURITY_STORE_UNAVAILABLE) dan legacy plaintext ditolak tanpa auto-migrate atau diterima sebagai hash', async () => {
    const storeNoSec = new InMemoryBackendStore();
    await storeNoSec.saveStudent({
      id: 'BFA-016',
      name: 'Fadhil',
      birthPlace: 'Karawang',
      birthDate: '2015-03-10',
      gender: 'L',
      parentName: 'Wali',
      phone: '081200000160',
      classGroupId: 'U11',
      jerseyNumber: 10,
      joinedDate: '2025-01-01',
      status: 'Aktif',
      registrationStatus: 'DISETUJUI',
      documents: {},
      avatar: '',
    });
    (storeNoSec as any).saveStudentSecurity = undefined;
    const svcNoSec = new TrustedBackendService(storeNoSec, 'legacy');
    await assert.rejects(
      () => svcNoSec.setStudentCustomPasswordByAdmin('BFA-016', 'Rahasia123', 'Admin'),
      (err: any) => err?.code === 'SECURITY_STORE_UNAVAILABLE' && err?.statusCode === 500
    );

    // Legacy plaintext stored on student/security without passwordHash -> rejected cleanly, NOT overwritten
    const legacyStore = new InMemoryBackendStore();
    await legacyStore.saveStudent({
      id: 'BFA-016',
      name: 'Fadhil Legacy',
      birthPlace: 'Karawang',
      birthDate: '2015-03-10',
      gender: 'L',
      parentName: 'Wali',
      phone: '081200000160',
      classGroupId: 'U11',
      jerseyNumber: 10,
      joinedDate: '2025-01-01',
      status: 'Aktif',
      registrationStatus: 'DISETUJUI',
      documents: {},
      avatar: '',
      customPassword: 'LegacyPlaintext2026',
    });
    const legacySvc = new TrustedBackendService(legacyStore, 'legacy');
    const loginAttempt = await legacySvc.authenticateParentAndIssueToken({
      phone: '081200000160',
      studentId: 'BFA-016',
      password: 'LegacyPlaintext2026',
      customTokenSigner: async () => 'should-not-sign',
    });
    assert.equal(loginAttempt.success, false);
    assert.equal(loginAttempt.status, 'INVALID_CREDENTIALS');
    assert.equal(loginAttempt.requiresPassword, undefined, 'NEW-M-02: Tidak boleh membocorkan oracle requiresPassword sebelum auth');
    assert.equal(await legacyStore.getStudentSecurity('BFA-016'), null, 'Tidak boleh diam-diam memigrasi data legacy saat login');

    // Client helper validateStudentPassword is case-sensitive & rejects hash strings
    const dummySt = { id: 'BFA-016', customPassword: 'CaseSensitive2026' } as Student;
    assert.equal(validateStudentPassword(dummySt, 'CaseSensitive2026').isValid, true);
    assert.equal(validateStudentPassword(dummySt, 'casesensitive2026').isValid, false);
    const hashSt = { id: 'BFA-016', customPassword: hashPassword('CaseSensitive2026') } as Student;
    assert.equal(validateStudentPassword(hashSt, hashSt.customPassword!).isValid, false);
  });

  // =========================================================================
  // KELOMPOK 5 — M-03 & M-04: VALIDASI PAYLOAD FINANSIAL & ATOMIK PVR
  // =========================================================================
  console.log('\n[M-03 & M-04] Hardening Finansial & Serialisasi Atomik PVR:');

  await test('M-03.1: saveInvoiceByAdmin menolak studentId tidak ada (404), menolak status LUNAS/paidAmount > 0 pada invoice baru (400), dan membuang field tak dikenal', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent({
      id: 'BFA-016',
      name: 'Fadhil',
      birthPlace: 'Karawang',
      birthDate: '2015-03-10',
      gender: 'L',
      parentName: 'Wali',
      phone: '081200000160',
      classGroupId: 'U11',
      jerseyNumber: 10,
      joinedDate: '2025-01-01',
      status: 'Aktif',
      registrationStatus: 'DISETUJUI',
      documents: {},
      avatar: '',
    });
    const service = new TrustedBackendService(store, 'legacy');

    // Nonexistent studentId -> 404 NOT_FOUND
    await assert.rejects(
      () =>
        service.saveInvoiceByAdmin({
          id: 'INV-NO-STUDENT',
          studentId: 'BFA-999',
          studentName: 'Ghost',
          classGroupId: 'U11',
          type: 'Bulanan',
          period: 'November 2026',
          amount: 200000,
          status: 'BELUM BAYAR',
          dueDate: '2026-11-10',
          createdAt: '01/11/2026',
        }),
      (err: any) => err?.code === 'NOT_FOUND' && err?.statusCode === 404
    );

    // Forged LUNAS on new invoice -> VALIDATION_ERROR (HTTP 400 via router)
    await assert.rejects(
      () =>
        service.saveInvoiceByAdmin({
          id: 'INV-FORGED',
          studentId: 'BFA-016',
          studentName: 'Fadhil',
          classGroupId: 'U11',
          type: 'Bulanan',
          period: 'November 2026',
          amount: 200000,
          status: 'LUNAS',
          paidAmount: 200000,
          dueDate: '2026-11-10',
          createdAt: '01/11/2026',
        }),
      /VALIDATION_ERROR/
    );

    // Valid new invoice strips arbitrary fields & derives studentName/classGroupId from DB
    const saved = await service.saveInvoiceByAdmin({
      id: 'INV-VALID-1',
      studentId: 'BFA-016',
      type: 'Bulanan',
      period: 'November 2026',
      amount: 200000,
      dueDate: '2026-11-10',
      injectedField: 'evil',
    } as any);
    assert.equal(saved.status, 'BELUM BAYAR');
    assert.equal(saved.paidAmount, 0);
    assert.equal(saved.remainingAmount, 200000);
    assert.equal(saved.studentName, 'Fadhil');
    assert.equal((saved as any).injectedField, undefined);
  });

  await test('M-03.2: saveCashMutationByAdmin menolak pemalsuan relasi invoice/payment (VALIDATION_ERROR) dan melindungi mutasi tertaut pembayaran (409)', async () => {
    const store = new InMemoryBackendStore();
    const service = new TrustedBackendService(store, 'legacy');

    // Forged paymentId/invoiceId/source -> VALIDATION_ERROR (HTTP 400 via router)
    await assert.rejects(
      () =>
        service.saveCashMutationByAdmin({
          id: 'MUT-FORGE-1',
          date: '2026-11-18',
          type: 'Pemasukan',
          category: 'Iuran',
          amount: 150000,
          note: 'Forged',
          method: 'Transfer',
          staff: 'Admin',
          invoiceId: 'INV-001',
          paymentId: 'PAY-001',
          source: 'INVOICE_PAYMENT',
        }),
      /VALIDATION_ERROR/
    );

    // Seed payment-linked mutation directly in store, then attempt overwrite via manual endpoint -> 409
    await store.saveCashMutation({
      id: 'MUT-LINKED-1',
      date: '2026-11-18',
      type: 'Pemasukan',
      category: 'Pembayaran Tagihan',
      amount: 150000,
      note: 'Pembayaran resmi',
      method: 'Transfer',
      staff: 'Admin',
      invoiceId: 'INV-001',
      paymentId: 'PAY-001',
      source: 'INVOICE_PAYMENT',
    });
    await assert.rejects(
      () =>
        service.saveCashMutationByAdmin({
          id: 'MUT-LINKED-1',
          date: '2026-11-18',
          type: 'Pengeluaran',
          category: 'Operasional',
          amount: 50000,
          note: 'Overwrite attempt',
          method: 'Cash',
          staff: 'Admin',
        }),
      (err: any) => err?.code === 'LINKED_INVOICE_MUTATION' && err?.statusCode === 409
    );

    // Valid manual cash mutation succeeds with strict allowlist
    const manual = await service.saveCashMutationByAdmin({
      id: 'MUT-MANUAL-1',
      date: '2026-11-18',
      type: 'Pengeluaran',
      category: 'Bola Latihan',
      amount: 350000,
      note: 'Pembelian 2 bola',
      method: 'Cash',
      staff: 'Admin Edy',
      extraEvil: true,
    } as any);
    assert.equal(manual.source, 'MANUAL');
    assert.equal((manual as any).extraEvil, undefined);
  });

  await test('M-04.1: Concurrent approve vs reject PVR terserialisasi atomik (hanya 1 menang, yang lain 409 INVALID_STATE) dan FirestoreBackendStore menggunakan runTransaction', async () => {
    const store = new InMemoryBackendStore();
    await store.saveInvoice({
      id: 'INV-RACE-1',
      studentId: 'BFA-016',
      studentName: 'Fadhil',
      classGroupId: 'U11',
      type: 'Bulanan',
      period: 'November 2026',
      amount: 200000,
      paidAmount: 0,
      remainingAmount: 200000,
      status: 'BELUM BAYAR',
      dueDate: '2026-11-10',
      createdAt: '01/11/2026',
    });
    await store.savePaymentVerification({
      id: 'PVR-RACE-1',
      referenceNumber: 'TRF-RACE-1',
      studentId: 'BFA-016',
      studentName: 'Fadhil',
      classGroupId: 'U11',
      amount: 200000,
      paymentMethod: 'Transfer Bank BCA',
      invoiceIds: ['INV-RACE-1'],
      status: 'MENUNGGU_VERIFIKASI',
      submittedAt: '2026-11-18T10:00:00.000Z',
    });

    const service = new TrustedBackendService(store, 'legacy');
    const outcomes = await Promise.allSettled([
      service.approvePaymentVerificationAtomic({ requestId: 'PVR-RACE-1', verifiedBy: 'Admin 1' }),
      service.rejectPaymentVerification({ requestId: 'PVR-RACE-1', staffName: 'Admin 2', reason: 'Bukti buram' }),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1, 'Tepat 1 operasi (approve atau reject) yang boleh menang');
    assert.equal(rejected.length, 1, 'Operasi pesaing wajib ditolak');
    assert.equal((rejected[0].reason as any)?.code, 'INVALID_STATE');
    assert.equal((rejected[0].reason as any)?.statusCode, 409);

    // Verify FirestoreBackendStore has atomic transaction methods implemented
    assert.equal(typeof FirestoreBackendStore.prototype.rejectPaymentVerificationAtomicTransaction, 'function');
    assert.equal(typeof FirestoreBackendStore.prototype.recordAttendanceAtomicTransaction, 'function');
  });

  // =========================================================================
  // KELOMPOK 7 — L-01: FAIL-CLOSED EXIT CODE TEST EMULATOR
  // =========================================================================
  console.log('\n[L-01] Fail-Closed Exit Code pada Suite Emulator:');

  await test('L-01.1: tests/app-auth-state.test.ts mengembalikan exit code non-zero (2 / BLOCKED) saat Auth Emulator tidak aktif', () => {
    const res = spawnSync('npx', ['tsx', 'tests/app-auth-state.test.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test', VITE_USE_EMULATOR: 'true' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 2, `Harus exit code 2 (BLOCKED), bukan ${res.status}`);
    const combinedOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.ok(combinedOutput.includes('[BLOCKED]'), 'Output wajib mencantumkan label [BLOCKED]');
  });

  console.log(`\n🎉 PHASE 3B.6.2 HIGH-RISK SECURITY REMEDIATION SUITE SELESAI: ${passed}/${passed} LULUS.`);
}

runPhase3b62Suite().catch((err) => {
  console.error('Phase 3B.6.2 Test Suite failed:', err);
  process.exit(1);
});
