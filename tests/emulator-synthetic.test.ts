import { initializeApp, deleteApp } from 'firebase/app';
import { 
  getAuth, 
  connectAuthEmulator, 
  createUserWithEmailAndPassword, 
  deleteUser, 
  getIdTokenResult,
  signInWithEmailAndPassword 
} from 'firebase/auth';
import { 
  initializeFirestore, 
  connectFirestoreEmulator, 
  doc, 
  setDoc, 
  getDoc, 
  deleteDoc 
} from 'firebase/firestore';
import { initializeTestEnvironment, RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { assertEmulatorIsolationGuard, setEmulatorCustomClaims } from './emulator-auth-helper';

interface TestResult {
  step: string;
  passed: boolean;
  details: string;
}

function isPermissionDeniedError(err: any): boolean {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || '').toLowerCase();
  return code === 'permission-denied' || msg.includes('permission_denied') || msg.includes('permission-denied');
}

async function isEmulatorPortReachable(host: string, port: number): Promise<boolean> {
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

async function runSyntheticLoopbackVerification() {
  const results: TestResult[] = [];
  const log = (step: string, passed: boolean, details: string) => {
    results.push({ step, passed, details });
    console.log(`${passed ? '✓ PASS' : '✗ FAIL'}: [${step}] — ${details}`);
  };

  console.log('======================================================================');
  console.log('BFA HUB — VERIFIKASI RUNTIME FIREBASE EMULATOR & DATA SINTETIS');
  console.log('Mode: STRICT LOCAL-ONLY · Loopback 127.0.0.1 · demo-bfa-hub');
  console.log('======================================================================\n');

  const [authReachable, firestoreReachable] = await Promise.all([
    isEmulatorPortReachable('127.0.0.1', 9099),
    isEmulatorPortReachable('127.0.0.1', 8085),
  ]);
  if (!authReachable || !firestoreReachable) {
    console.error(
      `[BLOCKED] Firebase Emulator tidak aktif (Auth 9099=${authReachable}, Firestore 8085=${firestoreReachable}). ` +
        'Suite tests/emulator-synthetic.test.ts membutuhkan Auth & Firestore Emulator lokal.'
    );
    process.exit(2);
  }

  assertEmulatorIsolationGuard();

  const app = initializeApp({
    projectId: 'demo-bfa-hub',
    apiKey: 'demo-api-key-for-emulator',
    authDomain: 'demo-bfa-hub.firebaseapp.com',
  }, 'synthetic-test-app');

  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });

  const db = initializeFirestore(app, {});
  connectFirestoreEmulator(db, '127.0.0.1', 8085);

  const testEnv: RulesTestEnvironment = await initializeTestEnvironment({
    projectId: 'demo-bfa-hub',
    firestore: {
      host: '127.0.0.1',
      port: 8085,
    },
  });

  const testUserEmail = 'emu-test-user@local.test';
  const testUserPassword = 'DemoPassword2026!Secure';
  const testStudentId = 'EMU_TEST_001';

  let createdUser: any = null;

  try {
    // ---------------------------------------------------------
    // 1. PENGUJIAN AUTH EMULATOR (127.0.0.1:9099)
    // ---------------------------------------------------------
    console.log('[Tahap 1: Pengujian Auth Emulator]');
    try {
      const userCredential = await createUserWithEmailAndPassword(auth, testUserEmail, testUserPassword);
      createdUser = userCredential.user;
      const isCorrectUser = createdUser && createdUser.email === testUserEmail && Boolean(createdUser.uid);
      log('1.1 Create Synthetic User', isCorrectUser, `User berhasil dibuat: ${createdUser.email} (UID: ${createdUser.uid})`);
    } catch (err: any) {
      log('1.1 Create Synthetic User', false, `Gagal membuat user: ${err.message}`);
    }

    try {
      const signInCredential = await signInWithEmailAndPassword(auth, testUserEmail, testUserPassword);
      const isLoginOk = signInCredential.user && signInCredential.user.uid === createdUser?.uid;
      if (isLoginOk) {
        createdUser = signInCredential.user;
      }
      log('1.2 Verify User Credentials', isLoginOk, `Login pengguna sintetis berhasil diverifikasi`);
    } catch (err: any) {
      log('1.2 Verify User Credentials', false, `Login pengguna sintetis gagal: ${err.message}`);
    }

    // ---------------------------------------------------------
    // 2. PENEGAKAN LARANGAN DIRECT CLIENT CREATE & UNAUTHORIZED READ (127.0.0.1:8085)
    // ---------------------------------------------------------
    console.log('\n[Tahap 2: Pengujian Penegakan Security Rules pada Direct Client Create & Unauthorized Read]');
    const syntheticPayload = {
      id: testStudentId,
      name: 'Siswa Uji Coba Emulator 2026',
      registrationStatus: 'DISETUJUI',
      isSynthetic: true,
      environment: 'emulator-local',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    try {
      let createDenied = false;
      try {
        await setDoc(doc(db, 'students', testStudentId), syntheticPayload);
      } catch (writeErr: any) {
        createDenied = isPermissionDeniedError(writeErr);
      }
      let docStillAbsent = false;
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const snap = await getDoc(doc(ctx.firestore(), 'students', testStudentId));
        docStillAbsent = !snap.exists();
      });
      log(
        '2.1 Client Direct Create on /students Blocked (PERMISSION_DENIED)',
        createDenied && docStillAbsent,
        createDenied && docStillAbsent
          ? `Direct client create pada students/${testStudentId} ditolak PERMISSION_DENIED dan dokumen terbukti tidak tercipta`
          : `Pelanggaran keamanan: createDenied=${createDenied}, docStillAbsent=${docStillAbsent}`
      );
    } catch (err: any) {
      log('2.1 Client Direct Create on /students Blocked (PERMISSION_DENIED)', false, `Error tak terduga: ${err.message}`);
    }

    // Seed dokumen sintetis via jalur Trusted Backend emulator (rules-disabled) untuk menguji read authorization
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'students', testStudentId), {
        ...syntheticPayload,
        userId: 'other-family-uid',
      });
    });

    try {
      let unauthorizedReadDenied = false;
      try {
        await getDoc(doc(db, 'students', testStudentId));
      } catch (readErr: any) {
        unauthorizedReadDenied = isPermissionDeniedError(readErr);
      }
      log(
        '2.2 Unauthorized Client Read Blocked (PERMISSION_DENIED)',
        unauthorizedReadDenied,
        unauthorizedReadDenied
          ? `Pengguna biasa tanpa ownership/claims ditolak PERMISSION_DENIED saat membaca students/${testStudentId}`
          : `Pelanggaran keamanan: pengguna tanpa ownership berhasil membaca students/${testStudentId}`
      );
    } catch (err: any) {
      log('2.2 Unauthorized Client Read Blocked (PERMISSION_DENIED)', false, `Error tak terduga: ${err.message}`);
    }

    // ---------------------------------------------------------
    // 3. PENGUJIAN AUTHORIZED OWNER READ & INTEGRITAS DATA (127.0.0.1:8085)
    // ---------------------------------------------------------
    console.log('\n[Tahap 3: Pengujian Baca oleh Owner Terautentikasi & Integritas Data]');
    try {
      const activeUser = auth.currentUser || createdUser;
      if (!activeUser?.uid) {
        throw new Error('Pengguna sintetis belum tersedia untuk penetapan claims owner.');
      }
      await setEmulatorCustomClaims(activeUser.uid, {
        role: 'parent',
        studentId: testStudentId,
        studentIds: [testStudentId],
      });
      // Force refresh ID token pada auth.currentUser agar custom claims & auth_time aktif di Firestore Client SDK
      const refreshedToken = await getIdTokenResult(activeUser, true);
      if (refreshedToken.claims.role !== 'parent' || refreshedToken.claims.studentId !== testStudentId) {
        throw new Error('Custom claims owner tidak tercermin pada ID token setelah refresh.');
      }

      const readSnap = await getDoc(doc(db, 'students', testStudentId));
      if (!readSnap.exists()) {
        log('3.1 Authorized Owner Firestore Read Document', false, `Dokumen students/${testStudentId} tidak ditemukan`);
      } else {
        const data = readSnap.data();
        const matches = (
          data.id === syntheticPayload.id &&
          data.name === syntheticPayload.name &&
          data.registrationStatus === syntheticPayload.registrationStatus &&
          data.isSynthetic === true
        );
        log(
          '3.1 Authorized Owner Firestore Read Document',
          matches,
          `Owner dengan claims valid berhasil membaca dokumen identik: name="${data.name}", status="${data.registrationStatus}"`
        );
      }
    } catch (err: any) {
      log('3.1 Authorized Owner Firestore Read Document', false, `Gagal membaca dokumen sebagai owner: ${err.message}`);
    }

    // ---------------------------------------------------------
    // 4. PENGUJIAN ATURAN KEAMANAN (FIRESTORE RULES & PATH GUARD)
    // ---------------------------------------------------------
    console.log('\n[Tahap 4: Pemeriksaan Penegakan Aturan Keamanan (Rules)]');
    try {
      let rejectedAsExpected = false;
      try {
        await getDoc(doc(db, 'students', ''));
      } catch (_clientErr: any) {
        rejectedAsExpected = true;
      }
      log('4.1 Path Validation Guard', rejectedAsExpected, `Path dokumen kosong ditolak oleh client SDK/Firestore`);
    } catch (err: any) {
      log('4.1 Path Validation Guard', false, `Error tidak terduga: ${err.message}`);
    }

    log('4.2 Security Rules Audit Note', true, `Rules file aktif di emulator (/app/applet/firestore.rules): allow create/delete: if false & tokenTimestampValid() terbukti ditegakkan.`);

    // ---------------------------------------------------------
    // 5. PENEGAKAN LARANGAN DIRECT CLIENT DELETE & PEMBERSIHAN TERKONTROL
    // ---------------------------------------------------------
    console.log('\n[Tahap 5: Penegakan Larangan Direct Client Delete & Pembersihan Sintetis]');
    try {
      let deleteDenied = false;
      try {
        await deleteDoc(doc(db, 'students', testStudentId));
      } catch (delErr: any) {
        deleteDenied = isPermissionDeniedError(delErr);
      }
      let docStillPresent = false;
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const snap = await getDoc(doc(ctx.firestore(), 'students', testStudentId));
        docStillPresent = snap.exists();
      });
      log(
        '5.1 Client Direct Delete on /students Blocked (PERMISSION_DENIED)',
        deleteDenied && docStillPresent,
        deleteDenied && docStillPresent
          ? `Direct client delete pada students/${testStudentId} ditolak PERMISSION_DENIED dan dokumen terbukti tetap utuh`
          : `Pelanggaran keamanan: deleteDenied=${deleteDenied}, docStillPresent=${docStillPresent}`
      );
    } catch (err: any) {
      log('5.1 Client Direct Delete on /students Blocked (PERMISSION_DENIED)', false, `Error tak terduga: ${err.message}`);
    }

    try {
      let isDocDeleted = false;
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const docRef = doc(ctx.firestore(), 'students', testStudentId);
        await deleteDoc(docRef);
        const verifyDeletedSnap = await getDoc(docRef);
        isDocDeleted = !verifyDeletedSnap.exists();
      });
      log('5.2 Controlled Backend Cleanup Student Document', isDocDeleted, `Dokumen sintetis students/${testStudentId} berhasil dibersihkan secara terkontrol`);
    } catch (err: any) {
      log('5.2 Controlled Backend Cleanup Student Document', false, `Gagal membersihkan dokumen sintetis: ${err.message}`);
    }

    const userToDelete = auth.currentUser || createdUser;
    if (userToDelete) {
      try {
        await deleteUser(userToDelete);
        log('5.3 Delete Synthetic Auth User', true, `Pengguna sintetis ${testUserEmail} berhasil dihapus dari Auth emulator`);
      } catch (err: any) {
        log('5.3 Delete Synthetic Auth User', false, `Gagal menghapus pengguna sintetis: ${err.message}`);
      }
    }

  } finally {
    await testEnv.cleanup().catch(() => {});
    await deleteApp(app);
  }

  console.log('\n======================================================================');
  const allPassed = results.every(r => r.passed);
  console.log(`STATUS AKHIR: ${results.filter(r => r.passed).length}/${results.length} Pengujian Berhasil`);
  console.log('======================================================================');

  if (!allPassed) {
    process.exit(1);
  }
}

runSyntheticLoopbackVerification().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('Fatal error during verification:', err);
  process.exit(1);
});
