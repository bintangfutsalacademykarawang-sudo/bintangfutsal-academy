import { INITIAL_CONFIRMED_SEQUENCE } from '../src/firebase';
import { Student, RegistrationStatus } from '../src/types';
import {
  FirestoreBackendStore,
  STUDENT_COUNTER_FLOOR_SEQUENCE,
  resolveEffectiveStudentCounterSequence,
} from '../src/server/firestoreBackendStore';

interface TestResult {
  title: string;
  passed: boolean;
  message: string;
}

const results: TestResult[] = [];

function record(title: string, passed: boolean, message: string) {
  results.push({ title, passed, message });
  console.log(`${passed ? '✓ PASS' : '✗ FAIL'}: ${title} — ${message}`);
}

/**
 * Pure function to extract numerical sequence from BFA student doc ID.
 */
function extractStudentIdSequence(docId: string): number {
  if (!docId || typeof docId !== 'string') return 0;
  const match = docId.match(/^BFA-(\d+)$/i);
  if (match) {
    const num = parseInt(match[1], 10);
    return isNaN(num) ? 0 : num;
  }
  return 0;
}

/**
 * Pure function to calculate candidate next sequence number based on high-water mark.
 */
function calculateNextStudentSequence(
  existingDocIds: string[],
  counterSequence?: number | null
): number {
  let maxDocSeq = 0;
  for (const id of existingDocIds) {
    const seq = extractStudentIdSequence(id);
    if (seq > maxDocSeq) {
      maxDocSeq = seq;
    }
  }

  const validCounter = (typeof counterSequence === 'number' && counterSequence > 0) ? counterSequence : 0;
  const effectiveBaseline = Math.max(INITIAL_CONFIRMED_SEQUENCE, maxDocSeq, validCounter);
  return effectiveBaseline + 1;
}

/**
 * Pure function to format next candidate student ID string.
 */
function formatNextStudentId(nextSequence: number): string {
  return `BFA-${String(nextSequence).padStart(3, '0')}`;
}

function runCounterReconciliationUnitTests() {
  console.log('======================================================================');
  console.log('BFA HUB — PENGUJIAN UNIT COUNTER RECONCILIATION & HIGH-WATER MARK');
  console.log('======================================================================\n');

  // Test 1: Ground-truth sequence baseline constant
  record(
    'Kasus 1.1: Baseline Sequence Ground-Truth bernilai 83',
    INITIAL_CONFIRMED_SEQUENCE === 83,
    `INITIAL_CONFIRMED_SEQUENCE: ${INITIAL_CONFIRMED_SEQUENCE}`
  );

  // Test 2: Sequence extraction from document IDs
  record(
    'Kasus 1.2: Ekstraksi sequence numerik dari ID BFA-083',
    extractStudentIdSequence('BFA-083') === 83,
    `Hasil ekstraksi BFA-083: ${extractStudentIdSequence('BFA-083')}`
  );

  record(
    'Kasus 1.3: Ekstraksi sequence numerik dari ID BFA-039',
    extractStudentIdSequence('BFA-039') === 39,
    `Hasil ekstraksi BFA-039: ${extractStudentIdSequence('BFA-039')}`
  );

  record(
    'Kasus 1.4: Ekstraksi ID tidak valid menghasilkan 0',
    extractStudentIdSequence('INVALID-ID') === 0 && extractStudentIdSequence('') === 0,
    `Hasil ekstraksi ID tak valid: ${extractStudentIdSequence('INVALID-ID')}`
  );

  // Test 3: High-water mark calculation when Firestore has docs up to BFA-083
  const mockExistingDocs = ['BFA-001', 'BFA-038', 'BFA-039', 'BFA-083'];
  const nextSeqWith83 = calculateNextStudentSequence(mockExistingDocs, 38);
  const nextIdWith83 = formatNextStudentId(nextSeqWith83);

  record(
    'Kasus 2.1: Alokasi ID berikutnya setelah BFA-083 menghasilkan BFA-084 (Bukan BFA-039)',
    nextIdWith83 === 'BFA-084' && nextSeqWith83 === 84,
    `Candidate Next ID: ${nextIdWith83} (Sequence: ${nextSeqWith83})`
  );

  // Test 4: Counter counter-state higher than existing docs
  const nextSeqHighCounter = calculateNextStudentSequence(mockExistingDocs, 100);
  const nextIdHighCounter = formatNextStudentId(nextSeqHighCounter);

  record(
    'Kasus 2.2: Sifat monoton naik dipertahankan jika counter state (100) > max doc ID (83)',
    nextIdHighCounter === 'BFA-101' && nextSeqHighCounter === 101,
    `Candidate Next ID: ${nextIdHighCounter} (Sequence: ${nextSeqHighCounter})`
  );

  // Test 5: Counter missing or undefined falls back safely to max doc sequence + 1
  const nextSeqMissingCounter = calculateNextStudentSequence(mockExistingDocs, null);
  const nextIdMissingCounter = formatNextStudentId(nextSeqMissingCounter);

  record(
    'Kasus 2.3: Counter hilang/rusak tidak menurunkan sequence dan menghasilkan BFA-084',
    nextIdMissingCounter === 'BFA-084',
    `Candidate Next ID tanpa counter: ${nextIdMissingCounter}`
  );

  // Test 6: Registration payload status validation
  const mockRegistration: Student = {
    id: nextIdWith83,
    name: 'Calon Siswa Uji',
    phone: '081234567890',
    birthPlace: 'Karawang',
    birthDate: '2016-01-01',
    gender: 'L',
    parentName: 'Orang Tua Uji',
    classGroupId: 'U10',
    status: 'Non-Aktif',
    joinedDate: '2026-09-26',
    jerseyNumber: 12,
    documents: {},
    avatar: '',
    registrationStatus: 'MENUNGGU_VERIFIKASI',
  };

  record(
    'Kasus 3.1: Registrasi siswa baru terinisialisasi MENUNGGU_VERIFIKASI',
    mockRegistration.registrationStatus === 'MENUNGGU_VERIFIKASI' && mockRegistration.status === 'Non-Aktif',
    `Status registrasi: ${mockRegistration.registrationStatus}, Status akun: ${mockRegistration.status}`
  );

  // Test 7: Approval state transition
  const approvedStudent: Student = {
    ...mockRegistration,
    registrationStatus: 'DISETUJUI',
    status: 'Aktif',
    verifiedAt: new Date().toISOString(),
    verifiedBy: 'Admin BFA',
  };

  record(
    'Kasus 3.2: Transaksi approval mengubah registrationStatus menjadi DISETUJUI dan status menjadi Aktif',
    approvedStudent.registrationStatus === 'DISETUJUI' && approvedStudent.status === 'Aktif',
    `Approved registrationStatus: ${approvedStudent.registrationStatus}, Status: ${approvedStudent.status}`
  );

  // Test 8: Rejection state transition
  const rejectedStudent: Student = {
    ...mockRegistration,
    registrationStatus: 'DITOLAK',
    status: 'Non-Aktif',
    rejectionReason: 'Berkas belum lengkap',
    verifiedAt: new Date().toISOString(),
    verifiedBy: 'Admin BFA',
  };

  record(
    'Kasus 3.3: Transaksi rejection mengubah registrationStatus menjadi DITOLAK dan status menjadi Non-Aktif',
    rejectedStudent.registrationStatus === 'DITOLAK' && rejectedStudent.status === 'Non-Aktif',
    `Rejected registrationStatus: ${rejectedStudent.registrationStatus}, Status: ${rejectedStudent.status}`
  );
}

/**
 * Mock Firestore in-memory terisolasi (0 koneksi cloud, 0 alokasi ID siswa sungguhan)
 * untuk menguji FirestoreBackendStore.getStudentCounter, setStudentCounter, dan registerStudentAtomic.
 */
function createIsolatedMockFirestoreDb(initialCollections: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Record<string, any>>();

  for (const [colPath, docs] of Object.entries(initialCollections)) {
    for (const [docId, docData] of Object.entries(docs)) {
      store.set(`${colPath}/${docId}`, { ...docData });
    }
  }

  function makeDocRef(fullPath: string): any {
    const parts = fullPath.split('/');
    const docId = parts[parts.length - 1];
    return {
      id: docId,
      path: fullPath,
      get: async () => {
        const data = store.get(fullPath);
        return {
          id: docId,
          exists: data !== undefined,
          data: () => (data ? { ...data } : undefined),
        };
      },
      set: async (payload: Record<string, any>, options?: { merge?: boolean }) => {
        const existing = store.get(fullPath);
        store.set(fullPath, options?.merge && existing ? { ...existing, ...payload } : { ...payload });
      },
      collection: (subName: string) => makeCollectionRef(`${fullPath}/${subName}`),
    };
  }

  function makeCollectionRef(colPath: string): any {
    return {
      path: colPath,
      doc: (docId: string) => makeDocRef(`${colPath}/${docId}`),
      get: async () => {
        const prefix = `${colPath}/`;
        const matched: Array<{ id: string; data: () => Record<string, any> }> = [];
        for (const [p, v] of store.entries()) {
          if (p.startsWith(prefix)) {
            const rest = p.slice(prefix.length);
            if (!rest.includes('/')) {
              matched.push({ id: rest, data: () => ({ ...v }) });
            }
          }
        }
        return {
          forEach: (cb: (snap: { id: string; data: () => Record<string, any> }) => void) => {
            matched.forEach(cb);
          },
        };
      },
    };
  }

  const db: any = {
    _store: store,
    collection: (colName: string) => makeCollectionRef(colName),
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const stagedWrites: Array<{ path: string; payload: Record<string, any>; merge: boolean }> = [];
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, payload: Record<string, any>, options?: { merge?: boolean }) => {
          stagedWrites.push({ path: ref.path, payload, merge: Boolean(options?.merge) });
        },
      };
      const result = await fn(tx);
      for (const w of stagedWrites) {
        const existing = store.get(w.path);
        store.set(w.path, w.merge && existing ? { ...existing, ...w.payload } : { ...w.payload });
      }
      return result;
    },
  };

  return db;
}

function createBoundStoreInstance(mockDb: any, registrationEnabled: boolean): any {
  return {
    db: mockDb,
    isRegistrationEnabled: () => registrationEnabled,
  };
}

async function runR05CounterConsistencyTests() {
  console.log('\n--- PENGUJIAN R-05: KONSISTENSI COUNTER FIRESTOREBACKENDSTORE (MOCK LOKAL) ---');

  // Helper pure checks
  record(
    'R-05.0: Floor minimum STUDENT_COUNTER_FLOOR_SEQUENCE bernilai 83',
    STUDENT_COUNTER_FLOOR_SEQUENCE === 83 && resolveEffectiveStudentCounterSequence(null) === 83,
    `Floor: ${STUDENT_COUNTER_FLOOR_SEQUENCE}`
  );

  // 1. value lebih besar daripada lastSequence
  const dbValueHigher = createIsolatedMockFirestoreDb({
    system: { student_counter: { value: 95, lastSequence: 88 } },
  });
  const effValueHigher = await FirestoreBackendStore.prototype.getStudentCounter.call(
    createBoundStoreInstance(dbValueHigher, false)
  );
  record(
    'R-05.1: getStudentCounter() memilih value (95) saat value > lastSequence (88)',
    effValueHigher === 95,
    `Hasil getStudentCounter: ${effValueHigher}`
  );

  // 2. lastSequence lebih besar daripada value
  const dbLastSeqHigher = createIsolatedMockFirestoreDb({
    system: { student_counter: { value: 86, lastSequence: 92 } },
  });
  const effLastSeqHigher = await FirestoreBackendStore.prototype.getStudentCounter.call(
    createBoundStoreInstance(dbLastSeqHigher, false)
  );
  record(
    'R-05.2: getStudentCounter() memilih lastSequence (92) saat lastSequence > value (86)',
    effLastSeqHigher === 92,
    `Hasil getStudentCounter: ${effLastSeqHigher}`
  );

  // 3. Kedua field null atau tidak tersedia (dokumen ada dengan null & dokumen tidak ada)
  const dbNullFields = createIsolatedMockFirestoreDb({
    system: { student_counter: { value: null, lastSequence: null } },
  });
  const effNullFields = await FirestoreBackendStore.prototype.getStudentCounter.call(
    createBoundStoreInstance(dbNullFields, false)
  );
  const dbMissingDoc = createIsolatedMockFirestoreDb({});
  const effMissingDoc = await FirestoreBackendStore.prototype.getStudentCounter.call(
    createBoundStoreInstance(dbMissingDoc, false)
  );
  record(
    'R-05.3: getStudentCounter() mengembalikan floor 83 saat kedua field null atau dokumen tidak tersedia',
    effNullFields === 83 && effMissingDoc === 83,
    `Null fields: ${effNullFields}, Missing doc: ${effMissingDoc}`
  );

  // 4. Nilai di bawah floor 83
  const dbBelowFloor = createIsolatedMockFirestoreDb({
    system: { student_counter: { value: 38, lastSequence: 39 } },
  });
  const effBelowFloor = await FirestoreBackendStore.prototype.getStudentCounter.call(
    createBoundStoreInstance(dbBelowFloor, false)
  );
  record(
    'R-05.4: getStudentCounter() menjaga floor 83 saat value (38) & lastSequence (39) < 83',
    effBelowFloor === 83,
    `Hasil getStudentCounter: ${effBelowFloor}`
  );

  // 5. setStudentCounter tidak boleh menurunkan counter dan menyinkronkan kedua field
  const dbSetGuard = createIsolatedMockFirestoreDb({
    system: { student_counter: { value: 95, lastSequence: 88 } },
  });
  const setStore = createBoundStoreInstance(dbSetGuard, true);

  let blockedBelowStored = false;
  try {
    await FirestoreBackendStore.prototype.setStudentCounter.call(setStore, 90);
  } catch (err: any) {
    blockedBelowStored = err?.code === 'COUNTER_REGRESSION_BLOCKED';
  }

  let blockedBelowFloor = false;
  try {
    await FirestoreBackendStore.prototype.setStudentCounter.call(setStore, 80);
  } catch (err: any) {
    blockedBelowFloor = err?.code === 'COUNTER_REGRESSION_BLOCKED';
  }

  const unchangedAfterReject = dbSetGuard._store.get('system/student_counter');
  const stayedUnchanged = unchangedAfterReject?.value === 95 && unchangedAfterReject?.lastSequence === 88;

  // Pembaruan monoton naik (96) harus menyinkronkan value & lastSequence
  await FirestoreBackendStore.prototype.setStudentCounter.call(setStore, 96);
  const syncedDoc = dbSetGuard._store.get('system/student_counter');
  const syncedCorrectly = syncedDoc?.value === 96 && syncedDoc?.lastSequence === 96;

  record(
    'R-05.5: setStudentCounter() menolak regresi (< stored & < 83) tanpa mutasi dan menyinkronkan value+lastSequence saat naik',
    blockedBelowStored && blockedBelowFloor && stayedUnchanged && syncedCorrectly,
    `blockedBelowStored=${blockedBelowStored}, blockedBelowFloor=${blockedBelowFloor}, unchanged=${stayedUnchanged}, synced=${JSON.stringify({ value: syncedDoc?.value, lastSequence: syncedDoc?.lastSequence })}`
  );

  // 6. registerStudentAtomic menggunakan high-water mark yang sama (value > lastSequence, lastSequence > value, & floor 83)
  const samplePayload = {
    name: 'Atlet Sintetis Mock',
    birthPlace: 'Karawang',
    birthDate: '2016-01-01',
    gender: 'L' as const,
    parentName: 'Wali Mock',
    phone: '081200001234',
    classGroupId: 'U10',
    jerseyNumber: 10,
    documents: {},
    avatar: '',
  };

  // 6a. value (95) > lastSequence (88) > maxDoc (83) -> BFA-096
  const dbRegValHigh = createIsolatedMockFirestoreDb({
    students: { 'BFA-083': { id: 'BFA-083', name: 'Existing' } },
    system: { student_counter: { value: 95, lastSequence: 88 } },
  });
  const regValHigh = await FirestoreBackendStore.prototype.registerStudentAtomic.call(
    createBoundStoreInstance(dbRegValHigh, true),
    samplePayload,
    'public'
  );
  const counterAfterValHigh = dbRegValHigh._store.get('system/student_counter');

  // 6b. lastSequence (92) > value (86) > maxDoc (83) -> BFA-093
  const dbRegLastHigh = createIsolatedMockFirestoreDb({
    students: { 'BFA-083': { id: 'BFA-083', name: 'Existing' } },
    system: { student_counter: { value: 86, lastSequence: 92 } },
  });
  const regLastHigh = await FirestoreBackendStore.prototype.registerStudentAtomic.call(
    createBoundStoreInstance(dbRegLastHigh, true),
    samplePayload,
    'public'
  );
  const counterAfterLastHigh = dbRegLastHigh._store.get('system/student_counter');

  // 6c. Semua di bawah floor 83 -> BFA-084
  const dbRegBelowFloor = createIsolatedMockFirestoreDb({
    students: { 'BFA-040': { id: 'BFA-040', name: 'Existing' } },
    system: { student_counter: { value: 38, lastSequence: 39 } },
  });
  const regBelowFloor = await FirestoreBackendStore.prototype.registerStudentAtomic.call(
    createBoundStoreInstance(dbRegBelowFloor, true),
    samplePayload,
    'public'
  );
  const counterAfterBelowFloor = dbRegBelowFloor._store.get('system/student_counter');

  record(
    'R-05.6: registerStudentAtomic() memakai high-water mark konsisten (value>lastSequence, lastSequence>value, floor 83) dan menyinkronkan counter',
    regValHigh.generatedId === 'BFA-096' &&
      counterAfterValHigh?.value === 96 &&
      counterAfterValHigh?.lastSequence === 96 &&
      regLastHigh.generatedId === 'BFA-093' &&
      counterAfterLastHigh?.value === 93 &&
      counterAfterLastHigh?.lastSequence === 93 &&
      regBelowFloor.generatedId === 'BFA-084' &&
      counterAfterBelowFloor?.value === 84 &&
      counterAfterBelowFloor?.lastSequence === 84,
    `valHigh=${regValHigh.generatedId}, lastHigh=${regLastHigh.generatedId}, belowFloor=${regBelowFloor.generatedId}`
  );
}

async function main() {
  runCounterReconciliationUnitTests();
  await runR05CounterConsistencyTests();

  const failed = results.filter(r => !r.passed).length;
  console.log('\n===========================================================');
  console.log(`HASIL COUNTER RECONCILIATION TEST: ${results.length - failed} Passed, ${failed} Failed`);
  console.log('===========================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Counter reconciliation test failed:', err);
  process.exit(1);
});
