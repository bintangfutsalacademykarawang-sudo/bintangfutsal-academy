/**
 * BFA HUB — FIRESTORE SECURITY RULES EMULATOR TEST SUITE
 * Runtime test using @firebase/rules-unit-testing against local Firestore Emulator ONLY.
 * Never connects to cloud/live Firestore (future-wonder-jwh4c or bfa-hub-production-2026).
 *
 * Cara menjalankan dengan Java + Firebase Emulator:
 *   npx firebase emulators:exec --only firestore --project demo-bfa-hub-rules-test "npm run test:rules"
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { addDoc, collection, deleteDoc, doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import { TrustedBackendService, InMemoryBackendStore } from '../src/server/trustedBackendService';

const EMULATOR_HOST = '127.0.0.1';
const EMULATOR_PORT = Number(process.env.FIRESTORE_EMULATOR_PORT || 8085);
const PROJECT_ID = process.env.RULES_EMULATOR_PROJECT_ID || 'demo-bfa-hub-rules-test';

async function checkEmulatorReachable(host: string, port: number): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`http://${host}:${port}/`, { signal: controller.signal });
    clearTimeout(timer);
    return res.status < 500;
  } catch {
    return false;
  }
}

async function runFirestoreRulesTests() {
  console.log('======================================================================');
  console.log('BFA HUB — FIRESTORE RULES EMULATOR RUNTIME TEST (@firebase/rules-unit-testing)');
  console.log(`Target Emulator: ${EMULATOR_HOST}:${EMULATOR_PORT} (${PROJECT_ID})`);
  console.log('======================================================================\n');

  const reachable = await checkEmulatorReachable(EMULATOR_HOST, EMULATOR_PORT);
  if (!reachable) {
    console.error(
      `[BLOCKED] EMULATOR TIDAK AKTIF pada ${EMULATOR_HOST}:${EMULATOR_PORT}. ` +
        'Tes runtime Firestore Rules membutuhkan Firebase Firestore Emulator (yang memerlukan runtime Java). ' +
        'Tidak boleh mengklaim lulus tanpa eksekusi emulator nyata.'
    );
    process.exit(2);
  }

  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');

  const testEnv: RulesTestEnvironment = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: EMULATOR_HOST,
      port: EMULATOR_PORT,
      rules,
    },
  });

  let passed = 0;
  async function runCase(name: string, fn: () => Promise<void>) {
    await fn();
    passed++;
    console.log(`  ✓ PASS: ${name}`);
  }

  try {
    // Seed dummy data strictly inside local emulator via security-rules-disabled helper
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const bypassDb = context.firestore();
      await setDoc(doc(bypassDb, 'students', 'BFA-016'), {
        id: 'BFA-016',
        name: 'Fadhil',
        phone: '081200000160',
        status: 'Aktif',
        registrationStatus: 'DISETUJUI',
        userId: 'parent-uid-1',
      });
      await setDoc(doc(bypassDb, 'students', 'BFA-017'), {
        id: 'BFA-017',
        name: 'Siswa Lain',
        phone: '081999999999',
        status: 'Aktif',
        registrationStatus: 'DISETUJUI',
        userId: 'parent-uid-2',
      });
      await setDoc(doc(bypassDb, 'system', 'student_counter'), {
        lastSequence: 83,
        value: 83,
        lastAllocatedId: 'BFA-083',
      });
      await setDoc(doc(bypassDb, 'students', 'BFA-016', 'private', 'pii'), {
        phone: '081200000160',
        birthPlace: 'Karawang',
        birthDate: '2015-03-10',
      });
      await setDoc(doc(bypassDb, 'students', 'BFA-016', 'private', 'security'), {
        customPassword: 'hashed_or_secret_value',
      });
      await setDoc(doc(bypassDb, 'coaches', 'COA-001'), {
        id: 'COA-001',
        name: 'Coach Budi',
        status: 'Aktif',
      });
      await setDoc(doc(bypassDb, 'coaches', 'COA-001', 'private', 'contact'), {
        phone: '081200001111',
        licenseNumber: 'AFC-C-001',
      });
      await setDoc(doc(bypassDb, 'invoices', 'INV-001'), {
        id: 'INV-001',
        studentId: 'BFA-016',
        amount: 150000,
        status: 'BELUM BAYAR',
      });
      await setDoc(doc(bypassDb, 'invoices', 'INV-002'), {
        id: 'INV-002',
        studentId: 'BFA-017',
        amount: 150000,
        status: 'BELUM BAYAR',
      });
      await setDoc(doc(bypassDb, 'invoicePayments', 'PAY-001'), {
        id: 'PAY-001',
        invoiceId: 'INV-001',
        studentId: 'BFA-016',
        amount: 150000,
      });
      await setDoc(doc(bypassDb, 'cashMutations', 'MUT-001'), {
        id: 'MUT-001',
        type: 'Pemasukan',
        amount: 150000,
      });
      await setDoc(doc(bypassDb, 'trainingSchedules', 'SCH-SEED-001'), {
        id: 'SCH-SEED-001',
        date: '2026-11-18',
        dayName: 'Rabu',
        startTime: '16:00',
        endTime: '18:00',
        classGroupId: 'U11',
        courtName: 'Lapangan Utama',
        coaches: ['COA-001'],
        status: 'Akan Datang',
        managedByAdmin: true,
      });
      await setDoc(doc(bypassDb, 'studentReports', 'BFA-016'), {
        studentId: 'BFA-016',
        period: '2026-S1',
        coachNote: 'Progres baik',
      });
      await setDoc(doc(bypassDb, 'parentPhoneIndex', 'hash_dummy_phone'), {
        studentIds: ['BFA-016'],
      });
    });

    const validAuthTime = Math.floor(Date.now() / 1000);
    const publicDb = testEnv.unauthenticatedContext().firestore();
    const parentDb = testEnv
      .authenticatedContext('parent-uid-1', {
        auth_time: validAuthTime,
        role: 'parent',
        studentId: 'BFA-016',
        studentIds: ['BFA-016'],
      })
      .firestore();
    const adminDb = testEnv
      .authenticatedContext('admin-uid-1', {
        auth_time: validAuthTime,
        role: 'admin',
        admin: true,
      })
      .firestore();
    const coachDb = testEnv
      .authenticatedContext('coach-uid-1', {
        auth_time: validAuthTime,
        role: 'coach',
        coach: true,
      })
      .firestore();

    // 1. Public user creates /students/BFA-999 or via addDoc -> PERMISSION_DENIED
    await runCase('1. Public user tidak dapat membuat /students/BFA-999 (setDoc & addDoc -> PERMISSION_DENIED)', async () => {
      await assertFails(
        setDoc(doc(publicDb, 'students', 'BFA-999'), {
          id: 'BFA-999',
          name: 'Public Bypass',
          registrationStatus: 'MENUNGGU_VERIFIKASI',
        })
      );
      await assertFails(
        addDoc(collection(publicDb, 'students'), {
          name: 'Public AddDoc Bypass',
          registrationStatus: 'MENUNGGU_VERIFIKASI',
        })
      );
    });

    // 2. Parent creates new student or modifies/reads unrelated student -> PERMISSION_DENIED; reads own -> ALLOWED
    await runCase('2. Parent tidak dapat membuat /students/BFA-999 maupun mengubah/membaca siswa lain (ownership tetap utuh)', async () => {
      await assertFails(
        setDoc(doc(parentDb, 'students', 'BFA-999'), {
          id: 'BFA-999',
          name: 'Parent Bypass',
          userId: 'parent-uid-1',
          registrationStatus: 'MENUNGGU_VERIFIKASI',
        })
      );
      await assertFails(
        updateDoc(doc(parentDb, 'students', 'BFA-016'), { name: 'Diubah Parent' })
      );
      await assertFails(getDoc(doc(parentDb, 'students', 'BFA-017')));
      const ownSnap = await assertSucceeds(getDoc(doc(parentDb, 'students', 'BFA-016')));
      assert.equal(ownSnap.data()?.id, 'BFA-016');
    });

    // 3. Admin Client SDK creates new student document -> PERMISSION_DENIED
    await runCase('3. Admin Client SDK tidak dapat membuat /students/BFA-999 (setDoc & addDoc -> PERMISSION_DENIED)', async () => {
      await assertFails(
        setDoc(doc(adminDb, 'students', 'BFA-999'), {
          id: 'BFA-999',
          name: 'Admin Client Bypass',
          registrationStatus: 'DISETUJUI',
        })
      );
      await assertFails(
        addDoc(collection(adminDb, 'students'), {
          name: 'Admin Client AddDoc Bypass',
          registrationStatus: 'DISETUJUI',
        })
      );
    });

    // 4. Coach blocked from direct /students read/write (must use PII-stripped backend GET /api/coach/students)
    await runCase('4. Coach ditolak membaca langsung maupun menulis /students (isolasi PII H-01) -> PERMISSION_DENIED', async () => {
      await assertFails(getDoc(doc(coachDb, 'students', 'BFA-016')));
      await assertFails(
        setDoc(doc(coachDb, 'students', 'BFA-998'), { name: 'Coach Create' })
      );
      await assertFails(
        updateDoc(doc(coachDb, 'students', 'BFA-016'), { name: 'Diubah Coach' })
      );
      await assertFails(deleteDoc(doc(coachDb, 'students', 'BFA-016')));
    });

    // 5. Admin Client SDK modifies or deletes /system/student_counter -> PERMISSION_DENIED
    await runCase('5. Admin Client SDK tidak dapat menulis atau menghapus /system/student_counter -> PERMISSION_DENIED', async () => {
      await assertFails(
        setDoc(doc(adminDb, 'system', 'student_counter'), { lastSequence: 999 }, { merge: true })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'system', 'student_counter'), { lastSequence: 999 })
      );
      await assertFails(deleteDoc(doc(adminDb, 'system', 'student_counter')));
    });

    // 6. Parent & Coach cannot read or modify /system/student_counter -> PERMISSION_DENIED
    await runCase('6. Parent dan Coach tidak dapat membaca maupun mengubah /system/student_counter -> PERMISSION_DENIED', async () => {
      await assertFails(getDoc(doc(parentDb, 'system', 'student_counter')));
      await assertFails(
        setDoc(doc(parentDb, 'system', 'student_counter'), { lastSequence: 1 }, { merge: true })
      );
      await assertFails(
        setDoc(doc(coachDb, 'system', 'student_counter'), { lastSequence: 1 }, { merge: true })
      );
    });

    // 7. Admin reads /system/student_counter -> ALLOWED
    await runCase('7. Admin dapat membaca /system/student_counter -> ALLOWED', async () => {
      const snap = await assertSucceeds(getDoc(doc(adminDb, 'system', 'student_counter')));
      assert.equal(snap.data()?.lastSequence, 83);
    });

    // 8. Admin can update non-PII operational fields on /students/BFA-016, but CANNOT write PII/password/hasCustomPassword directly via Client SDK
    await runCase('8. Admin dapat memperbarui field non-PII /students/BFA-016, tetapi ditolak menulis PII/customPassword/hasCustomPassword via Client SDK', async () => {
      await assertSucceeds(
        updateDoc(doc(adminDb, 'students', 'BFA-016'), { nickname: 'Fadhil Update' })
      );
      const updated = await assertSucceeds(getDoc(doc(adminDb, 'students', 'BFA-016')));
      assert.equal(updated.data()?.nickname, 'Fadhil Update');
      await assertFails(
        updateDoc(doc(adminDb, 'students', 'BFA-016'), { phone: '081200009999' })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'students', 'BFA-016'), { customPassword: 'plaintext_leak' })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'students', 'BFA-016'), { hasCustomPassword: false })
      );
    });

    // 9. Backend Admin SDK pathway obeys application registration lock (Admin SDK itself bypasses Rules)
    await runCase('9. Jalur Backend Admin SDK tetap tunduk pada registration lock (503 REGISTRATION_DISABLED)', async () => {
      const store = new InMemoryBackendStore();
      const lockedService = new TrustedBackendService(store, 'legacy');
      await assert.rejects(
        () =>
          lockedService.registerStudentAndIncrementCounter({
            name: 'Locked Test',
            birthPlace: 'Karawang',
            birthDate: '2015-01-01',
            gender: 'L',
            parentName: 'Wali Test',
            phone: '081234567890',
            classGroupId: 'U11',
            jerseyNumber: 7,
          }),
        (err: any) => err?.code === 'REGISTRATION_DISABLED' && err?.statusCode === 503
      );

      // Admin SDK (represented by rules-disabled context) is not blocked by Rules, proving backend lock is essential
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const backendBypassRulesDb = context.firestore();
        await assertSucceeds(
          setDoc(doc(backendBypassRulesDb, 'students', 'BFA-084'), {
            id: 'BFA-084',
            name: 'Resmi Via Backend',
            registrationStatus: 'DISETUJUI',
          })
        );
      });
    });

    // 10. Default deny blocks subcollections and unmatched collections (no permissive wildcard bypass)
    await runCase('10. Default deny memblokir subcollection /students/BFA-016/private dan koleksi tak terdaftar -> PERMISSION_DENIED', async () => {
      await assertFails(
        setDoc(doc(adminDb, 'students', 'BFA-016', 'private', 'secret'), { note: 'bypass' })
      );
      await assertFails(
        setDoc(doc(adminDb, 'unmatchedCollection', 'doc1'), { flag: true })
      );
      await assertFails(getDoc(doc(publicDb, 'unmatchedCollection', 'doc1')));
    });

    // 11. Financial collections (invoices, invoicePayments, cashMutations): all client writes denied; scoped read intact
    await runCase('11. Koleksi finansial (invoices, invoicePayments, cashMutations) menolak semua client write -> PERMISSION_DENIED', async () => {
      await assertFails(
        setDoc(doc(adminDb, 'invoices', 'INV-CLIENT'), { id: 'INV-CLIENT', studentId: 'BFA-016', amount: 15000 })
      );
      await assertFails(
        setDoc(doc(coachDb, 'invoices', 'INV-COACH'), { id: 'INV-COACH', studentId: 'BFA-016', amount: 15000 })
      );
      await assertFails(
        setDoc(doc(parentDb, 'invoicePayments', 'PAY-FORGE'), { id: 'PAY-FORGE', studentId: 'BFA-016', amount: 150000 })
      );
      await assertFails(
        setDoc(doc(adminDb, 'cashMutations', 'MUT-CLIENT'), { id: 'MUT-CLIENT', amount: 10000 })
      );
      // Read scoping: Parent can read own invoice & payment, denied on other student & cashMutations; Coach denied on all financial
      await assertSucceeds(getDoc(doc(parentDb, 'invoices', 'INV-001')));
      await assertSucceeds(getDoc(doc(parentDb, 'invoicePayments', 'PAY-001')));
      await assertFails(getDoc(doc(parentDb, 'invoices', 'INV-002')));
      await assertFails(getDoc(doc(parentDb, 'cashMutations', 'MUT-001')));
      await assertFails(getDoc(doc(coachDb, 'invoices', 'INV-001')));
      await assertFails(getDoc(doc(coachDb, 'cashMutations', 'MUT-001')));
      await assertSucceeds(getDoc(doc(adminDb, 'cashMutations', 'MUT-001')));
    });

    // 12. PVR valid Parent create -> ALLOWED; status/verifiedBy spoofing or cross-student -> DENIED; update/delete -> DENIED
    await runCase('12. PVR hanya boleh dibuat Parent pemilik dengan status MENUNGGU_VERIFIKASI; spoofing status/field/update/delete ditolak', async () => {
      await assertSucceeds(
        setDoc(doc(parentDb, 'paymentVerificationRequests', 'PVR-VALID-1'), {
          id: 'PVR-VALID-1',
          referenceNumber: 'TRF-2026-001',
          studentId: 'BFA-016',
          studentName: 'Fadhil',
          classGroupId: 'U11',
          amount: 150000,
          paymentMethod: 'Transfer Bank BCA',
          invoiceIds: ['INV-001'],
          status: 'MENUNGGU_VERIFIKASI',
          submittedAt: '2026-11-18T10:00:00.000Z',
        })
      );
      // Spoof status DISETUJUI -> DENIED
      await assertFails(
        setDoc(doc(parentDb, 'paymentVerificationRequests', 'PVR-SPOOF-1'), {
          id: 'PVR-SPOOF-1',
          referenceNumber: 'TRF-2026-002',
          studentId: 'BFA-016',
          studentName: 'Fadhil',
          classGroupId: 'U11',
          amount: 150000,
          paymentMethod: 'Transfer Bank BCA',
          invoiceIds: ['INV-001'],
          status: 'DISETUJUI',
          submittedAt: '2026-11-18T10:00:00.000Z',
        })
      );
      // Spoof verifiedBy field -> DENIED
      await assertFails(
        setDoc(doc(parentDb, 'paymentVerificationRequests', 'PVR-SPOOF-2'), {
          id: 'PVR-SPOOF-2',
          referenceNumber: 'TRF-2026-003',
          studentId: 'BFA-016',
          studentName: 'Fadhil',
          classGroupId: 'U11',
          amount: 150000,
          paymentMethod: 'Transfer Bank BCA',
          invoiceIds: ['INV-001'],
          status: 'MENUNGGU_VERIFIKASI',
          verifiedBy: 'Fake Admin',
          submittedAt: '2026-11-18T10:00:00.000Z',
        })
      );
      // Cross-student PVR -> DENIED
      await assertFails(
        setDoc(doc(parentDb, 'paymentVerificationRequests', 'PVR-OTHER-1'), {
          id: 'PVR-OTHER-1',
          referenceNumber: 'TRF-2026-004',
          studentId: 'BFA-017',
          studentName: 'Siswa Lain',
          classGroupId: 'U11',
          amount: 150000,
          paymentMethod: 'Transfer Bank BCA',
          invoiceIds: ['INV-002'],
          status: 'MENUNGGU_VERIFIKASI',
          submittedAt: '2026-11-18T10:00:00.000Z',
        })
      );
      // Client update/delete on PVR -> DENIED even for Admin
      await assertFails(
        updateDoc(doc(adminDb, 'paymentVerificationRequests', 'PVR-VALID-1'), { status: 'DISETUJUI' })
      );
      await assertFails(deleteDoc(doc(adminDb, 'paymentVerificationRequests', 'PVR-VALID-1')));
    });

    // 13. Student PII & security subcollections isolation
    await runCase('13. Subkoleksi /students/{id}/private/pii memblokir Coach & /private/security memblokir seluruh client', async () => {
      await assertSucceeds(getDoc(doc(adminDb, 'students', 'BFA-016', 'private', 'pii')));
      await assertSucceeds(getDoc(doc(parentDb, 'students', 'BFA-016', 'private', 'pii')));
      await assertFails(getDoc(doc(parentDb, 'students', 'BFA-017', 'private', 'pii')));
      await assertFails(getDoc(doc(coachDb, 'students', 'BFA-016', 'private', 'pii')));
      await assertFails(getDoc(doc(adminDb, 'students', 'BFA-016', 'private', 'security')));
      await assertFails(getDoc(doc(parentDb, 'students', 'BFA-016', 'private', 'security')));
      await assertFails(
        setDoc(doc(adminDb, 'students', 'BFA-016', 'private', 'security'), { customPassword: 'x' })
      );
    });

    // 14. Coaches & /coaches/{id}/private isolation (H-01: Coach reads via /api/coach/coaches; writes via /api/admin/coaches/*)
    await runCase('14. Koleksi coaches memblokir baca langsung Coach/Parent dan seluruh direct client write (Admin baca saja) -> PERMISSION_DENIED', async () => {
      await assertSucceeds(getDoc(doc(adminDb, 'coaches', 'COA-001')));
      await assertSucceeds(getDoc(doc(adminDb, 'coaches', 'COA-001', 'private', 'contact')));
      await assertFails(getDoc(doc(coachDb, 'coaches', 'COA-001')));
      await assertFails(getDoc(doc(parentDb, 'coaches', 'COA-001')));
      await assertFails(getDoc(doc(coachDb, 'coaches', 'COA-001', 'private', 'contact')));
      await assertFails(updateDoc(doc(coachDb, 'coaches', 'COA-001'), { status: 'Non-Aktif' }));
      await assertFails(updateDoc(doc(adminDb, 'coaches', 'COA-001'), { status: 'Non-Aktif' }));
    });

    // 15. Attendances: ALL direct client writes DENIED (H-02: 100% Trusted Backend /api/attendance/record)
    await runCase('15. Attendances memblokir seluruh direct client create/update/delete untuk Coach, Parent, maupun Admin -> PERMISSION_DENIED', async () => {
      await assertFails(
        setDoc(doc(coachDb, 'attendances', 'ATT-BFA-016-20261118'), {
          id: 'ATT-BFA-016-20261118',
          studentId: 'BFA-016',
          studentName: 'Fadhil',
          classGroupId: 'U11',
          date: '2026-11-18',
          status: 'HADIR',
        })
      );
      await assertFails(
        setDoc(doc(adminDb, 'attendances', 'ATT-BFA-016-20261118'), {
          id: 'ATT-BFA-016-20261118',
          studentId: 'BFA-016',
          studentName: 'Fadhil',
          classGroupId: 'U11',
          date: '2026-11-18',
          status: 'HADIR',
        })
      );
      await assertFails(
        setDoc(doc(parentDb, 'attendances', 'ATT-PARENT'), {
          id: 'ATT-PARENT',
          studentId: 'BFA-016',
          studentName: 'Fadhil',
          classGroupId: 'U11',
          date: '2026-11-18',
          status: 'HADIR',
        })
      );
    });

    // 16. TrainingSchedules (NEW-H-01): ALL direct client writes DENIED (Coach, Parent, Admin); Authenticated read ALLOWED
    await runCase('16. TrainingSchedules (NEW-H-01) menolak semua direct client write (Coach/Admin/Parent) dan mengizinkan baca terautentikasi', async () => {
      await assertSucceeds(getDoc(doc(parentDb, 'trainingSchedules', 'SCH-SEED-001')));
      await assertSucceeds(getDoc(doc(coachDb, 'trainingSchedules', 'SCH-SEED-001')));
      await assertSucceeds(getDoc(doc(adminDb, 'trainingSchedules', 'SCH-SEED-001')));
      await assertFails(getDoc(doc(publicDb, 'trainingSchedules', 'SCH-SEED-001')));
      await assertFails(
        setDoc(doc(coachDb, 'trainingSchedules', 'SCH-COACH-BYPASS'), {
          id: 'SCH-COACH-BYPASS',
          date: '2026-11-18',
          dayName: 'Rabu',
          startTime: '16:00',
          endTime: '18:00',
          classGroupId: 'U15',
          courtName: 'Lapangan Utama',
          coaches: ['COA-001'],
          status: 'Akan Datang',
        })
      );
      await assertFails(
        updateDoc(doc(coachDb, 'trainingSchedules', 'SCH-SEED-001'), { classGroupId: 'U15' })
      );
      await assertFails(deleteDoc(doc(coachDb, 'trainingSchedules', 'SCH-SEED-001')));
      await assertFails(
        setDoc(doc(adminDb, 'trainingSchedules', 'SCH-ADMIN-CLIENT'), {
          id: 'SCH-ADMIN-CLIENT',
          date: '2026-11-18',
          dayName: 'Rabu',
          startTime: '16:00',
          endTime: '18:00',
          classGroupId: 'U11',
          courtName: 'Lapangan Utama',
          status: 'Akan Datang',
        })
      );
      await assertFails(deleteDoc(doc(adminDb, 'trainingSchedules', 'SCH-SEED-001')));
      await assertFails(
        setDoc(doc(parentDb, 'trainingSchedules', 'SCH-PARENT'), {
          id: 'SCH-PARENT',
          date: '2026-11-18',
          dayName: 'Rabu',
          startTime: '16:00',
          endTime: '18:00',
          classGroupId: 'U11',
          courtName: 'Lapangan Utama',
          status: 'Akan Datang',
        })
      );
    });

    // 17. StudentReports (NEW-M-04): Coach write/delete DENIED; Admin write ALLOWED; Coach/Parent read ALLOWED
    await runCase('17. StudentReports (NEW-M-04) menolak write/delete oleh Coach dan Parent, hanya Admin yang dapat menulis', async () => {
      await assertSucceeds(getDoc(doc(coachDb, 'studentReports', 'BFA-016')));
      await assertSucceeds(getDoc(doc(parentDb, 'studentReports', 'BFA-016')));
      await assertFails(getDoc(doc(parentDb, 'studentReports', 'BFA-017')));
      await assertFails(
        updateDoc(doc(coachDb, 'studentReports', 'BFA-016'), { coachNote: 'Coach Bypass Write' })
      );
      await assertFails(deleteDoc(doc(coachDb, 'studentReports', 'BFA-016')));
      await assertFails(
        updateDoc(doc(parentDb, 'studentReports', 'BFA-016'), { coachNote: 'Parent Bypass' })
      );
      await assertSucceeds(
        updateDoc(doc(adminDb, 'studentReports', 'BFA-016'), { coachNote: 'Disahkan Admin' })
      );
    });

    // 18. Students direct client delete DENIED even for Admin (NEW-M-05: must go via DELETE /api/admin/students/:id)
    await runCase('18. Students (NEW-M-05) menolak direct client delete bahkan untuk Admin -> PERMISSION_DENIED', async () => {
      await assertFails(deleteDoc(doc(adminDb, 'students', 'BFA-016')));
      await assertFails(deleteDoc(doc(coachDb, 'students', 'BFA-016')));
      await assertFails(deleteDoc(doc(parentDb, 'students', 'BFA-016')));
    });

    // 19. parentPhoneIndex (NEW-M-06): strictly backend-only (no client read/write for any role)
    await runCase('19. parentPhoneIndex (NEW-M-06) menolak seluruh client read dan write untuk semua role -> PERMISSION_DENIED', async () => {
      await assertFails(getDoc(doc(publicDb, 'parentPhoneIndex', 'hash_dummy_phone')));
      await assertFails(getDoc(doc(parentDb, 'parentPhoneIndex', 'hash_dummy_phone')));
      await assertFails(getDoc(doc(coachDb, 'parentPhoneIndex', 'hash_dummy_phone')));
      await assertFails(getDoc(doc(adminDb, 'parentPhoneIndex', 'hash_dummy_phone')));
      await assertFails(setDoc(doc(adminDb, 'parentPhoneIndex', 'hash_forge'), { studentIds: ['BFA-016'] }));
    });

    // 20. tokenTimestampValid(): missing or non-positive auth_time MUST be rejected fail-closed even with Admin/Parent claims
    await runCase('20. tokenTimestampValid() menolak token tanpa auth_time atau auth_time <= 0 meski memiliki klaim Admin/Parent -> PERMISSION_DENIED', async () => {
      const parentNoAuthTimeDb = testEnv
        .authenticatedContext('parent-uid-1', {
          role: 'parent',
          studentId: 'BFA-016',
          studentIds: ['BFA-016'],
        })
        .firestore();
      const adminNoAuthTimeDb = testEnv
        .authenticatedContext('admin-uid-1', {
          role: 'admin',
          admin: true,
        })
        .firestore();
      const parentZeroAuthTimeDb = testEnv
        .authenticatedContext('parent-uid-1', {
          auth_time: 0,
          role: 'parent',
          studentId: 'BFA-016',
          studentIds: ['BFA-016'],
        })
        .firestore();
      const adminNegativeAuthTimeDb = testEnv
        .authenticatedContext('admin-uid-1', {
          auth_time: -10,
          role: 'admin',
          admin: true,
        })
        .firestore();

      await assertFails(getDoc(doc(parentNoAuthTimeDb, 'students', 'BFA-016')));
      await assertFails(getDoc(doc(adminNoAuthTimeDb, 'students', 'BFA-016')));
      await assertFails(getDoc(doc(adminNoAuthTimeDb, 'system', 'student_counter')));
      await assertFails(getDoc(doc(parentZeroAuthTimeDb, 'students', 'BFA-016')));
      await assertFails(getDoc(doc(adminNegativeAuthTimeDb, 'system', 'student_counter')));
    });

    console.log(`\n🎉 FIRESTORE RULES EMULATOR TEST SELESAI: ${passed}/20 LULUS.`);
  } finally {
    await testEnv.clearFirestore();
    await testEnv.cleanup();
  }
}

runFirestoreRulesTests().catch((err) => {
  console.error('Firestore Rules Emulator Test failed:', err);
  process.exit(1);
});
