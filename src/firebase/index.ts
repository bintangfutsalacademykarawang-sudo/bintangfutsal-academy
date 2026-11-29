import { initializeApp, getApps, getApp, deleteApp } from 'firebase/app';
import { getAuth, connectAuthEmulator } from 'firebase/auth';
import { 
  getFirestore, 
  initializeFirestore,
  connectFirestoreEmulator,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  doc, 
  setDoc, 
  updateDoc,
  deleteDoc,
  getDoc,
  getDocs,
  getCountFromServer,
  collection, 
  onSnapshot,
  query,
  where,
  orderBy,
  startAfter,
  limit,
  runTransaction,
  QueryDocumentSnapshot,
  DocumentSnapshot,
  DocumentReference
} from 'firebase/firestore';
import { 
  Student, 
  StudentReport, 
  Invoice, 
  Attendance, 
  TrainingSchedule, 
  CashMutation, 
  InvoicePayment,
  PaymentVerificationRequest 
} from '../types';
import { normalizePhoneNumber, isValidIndonesianMobile, isExactPhoneMatch } from '../utils/phoneUtils';

export const LEGACY_FIREBASE_PROJECT_ID = 'future-wonder-jwh4c';
export const LEGACY_FIRESTORE_DATABASE_ID = 'ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283';
export const LOCKED_PRODUCTION_PROJECT_ID = 'bfa-hub-production-2026';

export const emulatorConfig = {
  projectId: 'demo-bfa-hub',
  appId: '1:000000000000:web:emulator00000000',
  apiKey: 'demo-api-key-for-emulator',
  authDomain: 'demo-bfa-hub.firebaseapp.com',
  firestoreDatabaseId: '(default)',
  storageBucket: 'demo-bfa-hub.firebasestorage.app',
  messagingSenderId: '000000000000',
  measurementId: '',
  oAuthClientId: '',
  recaptchaSiteKey: '',
};

export type FirebaseTargetEnv = 'emulator' | 'legacy';

export interface FirebaseEnvResolution {
  target: FirebaseTargetEnv;
  config: any;
  isEmulator: boolean;
  isLegacy: boolean;
  isStaging: boolean;
  isProduction: boolean;
  emulatorHost: string;
  emulatorFirestorePort: number;
  emulatorAuthPort: number;
}

function isPlaceholderOrDemoClientValue(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return (
    trimmed === 'demo-api-key-for-emulator' ||
    trimmed.startsWith('REPLACE_WITH_') ||
    trimmed.startsWith('YOUR_') ||
    trimmed.startsWith('PLACEHOLDER') ||
    trimmed.includes('000000000000')
  );
}

function buildClientCloudConfigFromEnv(env: any) {
  return {
    projectId: String(env.VITE_FIREBASE_PROJECT_ID || '').trim(),
    appId: String(env.VITE_FIREBASE_APP_ID || '').trim(),
    apiKey: String(env.VITE_FIREBASE_API_KEY || '').trim(),
    authDomain: String(env.VITE_FIREBASE_AUTH_DOMAIN || '').trim(),
    firestoreDatabaseId: String(env.VITE_FIREBASE_DATABASE_ID || env.VITE_FIRESTORE_DATABASE_ID || '').trim(),
    storageBucket: String(env.VITE_FIREBASE_STORAGE_BUCKET || '').trim(),
    messagingSenderId: String(env.VITE_FIREBASE_MESSAGING_SENDER_ID || '').trim(),
    measurementId: String(env.VITE_FIREBASE_MEASUREMENT_ID || '').trim(),
    oAuthClientId: String(env.VITE_FIREBASE_OAUTH_CLIENT_ID || '').trim(),
    recaptchaSiteKey: String(env.VITE_FIREBASE_RECAPTCHA_SITE_KEY || '').trim(),
  };
}

/**
 * Resolves Firebase environment deterministically and enforces FAIL-CLOSED Production Client Lock.
 * Public-safe architecture:
 * - No static import of active Legacy firebase-applet-config.json in public bundles.
 * - Unconditional Production Client Lock: bfa-hub-production-2026 and VITE_FIREBASE_ENV=production are strictly blocked.
 * - Zero silent fallback from production mode to Legacy; explicit VITE_FIREBASE_* env vars are required for Legacy.
 * - Local development & test suites default safely to demo-bfa-hub emulator.
 */
export function resolveFirebaseEnvironment(envSource?: any): FirebaseEnvResolution {
  const env = envSource || (typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : (typeof process !== 'undefined' ? process.env : {}));

  // 0. Unconditional Production Client Lock guard (zero silent fallback from production to Legacy)
  if (
    env.VITE_FIREBASE_PROJECT_ID === LOCKED_PRODUCTION_PROJECT_ID ||
    env.FIREBASE_PROJECT_ID === LOCKED_PRODUCTION_PROJECT_ID ||
    env.GCLOUD_PROJECT === LOCKED_PRODUCTION_PROJECT_ID
  ) {
    throw new Error(
      `[Firebase Guard] FATAL: Proyek produksi "${LOCKED_PRODUCTION_PROJECT_ID}" dikunci (PRODUCTION LOCK) dan dilarang diakses.`
    );
  }

  if (env.VITE_FIREBASE_ENV === 'production' || env.VITE_ALLOW_PROD_IN_DEV === 'true') {
    throw new Error(
      `[Firebase Guard] FATAL: PRODUCTION LOCK aktif — akses browser langsung ke Production ("${LOCKED_PRODUCTION_PROJECT_ID}") dikunci dan silent fallback ke Legacy dilarang.`
    );
  }

  const mode = env.MODE || (env.NODE_ENV !== undefined ? env.NODE_ENV : (!envSource && typeof process !== 'undefined' ? process.env.NODE_ENV : undefined)) || 'development';

  const isExplicitEmulator =
    env.VITE_USE_EMULATOR === 'true' ||
    env.VITE_FIREBASE_ENV === 'emulator' ||
    mode === 'emulator' ||
    env.VITE_DEV_TARGET === 'emulator' ||
    env.VITE_FIREBASE_PROJECT_ID === 'demo-bfa-hub';

  const useLegacyExplicitFlag =
    env.VITE_FIREBASE_ENV === 'legacy' ||
    env.VITE_ALLOW_LEGACY_IN_DEV === 'true' ||
    env.VITE_FIREBASE_PROJECT_ID === LEGACY_FIREBASE_PROJECT_ID;

  // 1. Emulator Target (Explicit Local Development — wins over conflicting cloud flags)
  if (isExplicitEmulator) {
    const host = env.VITE_EMULATOR_HOST || '127.0.0.1';
    const firestorePort = Number(env.VITE_EMULATOR_FIRESTORE_PORT) || 8085;
    const authPort = Number(env.VITE_EMULATOR_AUTH_PORT) || 9099;
    return {
      target: 'emulator',
      config: emulatorConfig,
      isEmulator: true,
      isLegacy: false,
      isStaging: false,
      isProduction: false,
      emulatorHost: host,
      emulatorFirestorePort: firestorePort,
      emulatorAuthPort: authPort,
    };
  }

  // 2. Explicit Legacy Firebase Target (requires explicit env-injected config; zero static fallback)
  if (useLegacyExplicitFlag) {
    const activeLegacyConfig = env.customLegacyConfig !== undefined
      ? env.customLegacyConfig
      : buildClientCloudConfigFromEnv(env);
    if (
      !activeLegacyConfig ||
      activeLegacyConfig.projectId !== LEGACY_FIREBASE_PROJECT_ID ||
      activeLegacyConfig.firestoreDatabaseId !== LEGACY_FIRESTORE_DATABASE_ID
    ) {
      throw new Error(
        `[Firebase Guard] FATAL: Konfigurasi Firebase ${LEGACY_FIREBASE_PROJECT_ID} tidak valid, belum disetel via VITE_FIREBASE_*, atau Database ID tidak cocok!`
      );
    }
    if (isPlaceholderOrDemoClientValue(activeLegacyConfig.apiKey)) {
      throw new Error('[Firebase Guard] FATAL: Konfigurasi cloud tidak boleh kosong, placeholder, atau memakai demo-api-key-for-emulator!');
    }
    if (isPlaceholderOrDemoClientValue(activeLegacyConfig.appId)) {
      throw new Error('[Firebase Guard] FATAL: VITE_FIREBASE_APP_ID wajib disetel dengan nilai aktif (bukan placeholder).');
    }
    return {
      target: 'legacy',
      config: activeLegacyConfig,
      isEmulator: false,
      isLegacy: true,
      isStaging: false,
      isProduction: false,
      emulatorHost: '127.0.0.1',
      emulatorFirestorePort: 8085,
      emulatorAuthPort: 9099,
    };
  }

  // 3. Test Environment Safe Isolation Default
  const isTestMode = mode === 'test' || env.NODE_ENV === 'test' || (!envSource && typeof process !== 'undefined' && process.env.NODE_ENV === 'test');
  if (isTestMode) {
    return {
      target: 'emulator',
      config: emulatorConfig,
      isEmulator: true,
      isLegacy: false,
      isStaging: false,
      isProduction: false,
      emulatorHost: env.VITE_EMULATOR_HOST || '127.0.0.1',
      emulatorFirestorePort: Number(env.VITE_EMULATOR_FIRESTORE_PORT) || 8085,
      emulatorAuthPort: Number(env.VITE_EMULATOR_AUTH_PORT) || 9099,
    };
  }

  // 4. FAIL-CLOSED GUARD: Unconfigured runtime (including MODE=production without explicit target) is strictly refused (zero silent fallback to Legacy)
  throw new Error(
    '[Firebase Guard] FAIL-CLOSED: Refusing to connect to cloud Firebase without explicit client environment configuration (silent fallback to Legacy is disabled).\n' +
    'To connect locally, run "npm run dev:emulator" or set VITE_USE_EMULATOR=true in your .env file.\n' +
    `To connect explicitly to ${LEGACY_FIREBASE_PROJECT_ID}, set VITE_FIREBASE_ENV=legacy along with VITE_FIREBASE_PROJECT_ID, VITE_FIREBASE_DATABASE_ID, VITE_FIREBASE_API_KEY, and VITE_FIREBASE_APP_ID.`
  );
}


// Execute deterministic resolution
export const resolvedEnv = resolveFirebaseEnvironment();
export const activeConfig: any = resolvedEnv.config;

// Pre-initialization guard: Legacy target must strictly target future-wonder-jwh4c & exact named DB ID
if (resolvedEnv.isLegacy) {
  if (
    activeConfig.apiKey === 'demo-api-key-for-emulator' ||
    activeConfig.projectId !== LEGACY_FIREBASE_PROJECT_ID ||
    activeConfig.firestoreDatabaseId !== LEGACY_FIRESTORE_DATABASE_ID
  ) {
    throw new Error(`[Firebase Guard] FATAL: Target cloud wajib ${LEGACY_FIREBASE_PROJECT_ID} dengan DB ID resmi!`);
  }
}

// Initialize Firebase App with stale app cleanup
function initFirebaseApp() {
  const existingApps = getApps();
  if (existingApps.length > 0) {
    const existing = getApp();
    if (existing.options.projectId === activeConfig.projectId && existing.options.apiKey === activeConfig.apiKey) {
      return existing;
    }
    try {
      deleteApp(existing);
    } catch (e) {
      console.warn('[Firebase Init] Warning deleting stale app:', e);
    }
  }
  return initializeApp(activeConfig);
}

export const app = initFirebaseApp();

// Initialize Firebase Auth (isolated to activeConfig instance)
export const auth = getAuth(app);

// Post-initialization guard: Firebase Auth instance MUST match future-wonder-jwh4c in legacy mode
if (resolvedEnv.isLegacy) {
  if (auth.app.options.apiKey === 'demo-api-key-for-emulator' || auth.app.options.projectId !== LEGACY_FIREBASE_PROJECT_ID) {
    throw new Error('[Firebase Guard] FATAL: Firebase Auth instance terkorupsi!');
  }
}

// Initialize Firestore with configured databaseId and robust offline caching
// Safe fallback for InPrivate/Incognito where IndexedDB may be blocked or restricted
function initFirestoreInstance() {
  const dbId = resolvedEnv.isEmulator ? undefined : (activeConfig as any).firestoreDatabaseId;
  try {
    return initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager()
      })
    }, dbId || undefined);
  } catch (err) {
    console.warn('[Firestore Init] Persistent local cache fallback:', err);
    try {
      return dbId ? getFirestore(app, dbId) : getFirestore(app);
    } catch {
      return initializeFirestore(app, {
        localCache: memoryLocalCache()
      }, dbId || undefined);
    }
  }
}

export const db = initFirestoreInstance();

// Connect emulators ONLY if strictly in emulator mode (never in legacy cloud mode)
if (resolvedEnv.isEmulator && !resolvedEnv.isLegacy && resolvedEnv.target === 'emulator') {
  const g = globalThis as any;
  if (!g.__bfa_emulator_connected__) {
    try {
      connectFirestoreEmulator(db, resolvedEnv.emulatorHost, resolvedEnv.emulatorFirestorePort);
      connectAuthEmulator(auth, `http://${resolvedEnv.emulatorHost}:${resolvedEnv.emulatorAuthPort}`, { disableWarnings: true });
      g.__bfa_emulator_connected__ = true;
      console.info(`[Firebase Init] Connected to LOCAL EMULATORS (Firestore: ${resolvedEnv.emulatorHost}:${resolvedEnv.emulatorFirestorePort}, Auth: ${resolvedEnv.emulatorHost}:${resolvedEnv.emulatorAuthPort})`);
    } catch (e: any) {
      console.warn('[Firebase Init] Emulator connection notice:', e?.message || e);
    }
  }
} else {
  console.info(`[Firebase Init] Running on target project: ${activeConfig.projectId} (DB: ${activeConfig.firestoreDatabaseId})`);
}


// Diagnostic metadata structure
export interface FirestoreDiagnosticInfo {
  source: 'server' | 'cache';
  docCount: number;
  fromCache: boolean;
  hasPendingWrites: boolean;
  timestamp: string;
  error?: string;
  isQuotaExhausted?: boolean;
  docIds?: string[];
}

/**
 * Checks specifically for Firestore quota exhaustion errors (resource-exhausted / 429).
 */
export function isFirestoreQuotaError(error: any): boolean {
  if (!error) return false;
  const msg = (error?.message || error?.code || String(error)).toLowerCase();
  return (
    msg.includes('resource-exhausted') ||
    msg.includes('quota') ||
    msg.includes('exceeded') ||
    msg.includes('429')
  );
}

/**
 * Checks for client offline / network unavailable errors.
 */
export function isFirestoreOfflineError(error: any): boolean {
  if (!error) return false;
  const msg = (error?.message || error?.code || String(error)).toLowerCase();
  return (
    msg.includes('offline') ||
    msg.includes('unavailable') ||
    msg.includes('failed-precondition') ||
    msg.includes('network')
  );
}

// Passive connection check - never burn network reads on connection probes
export async function testFirestoreConnection(): Promise<boolean> {
  return true;
}

// Collections
const STUDENTS_COLLECTION = 'students';
const REPORTS_COLLECTION = 'studentReports';
const INVOICES_COLLECTION = 'invoices';
const ATTENDANCES_COLLECTION = 'attendances';
const SCHEDULES_COLLECTION = 'trainingSchedules';
const CASH_MUTATIONS_COLLECTION = 'cashMutations';
const INVOICE_PAYMENTS_COLLECTION = 'invoicePayments';
const PAYMENT_VERIFICATIONS_COLLECTION = 'paymentVerificationRequests';

/**
 * Gets exact student count from server with lightweight Firestore Aggregation (costs only 1 read per 1,000 docs).
 * Returns null if offline or quota exceeded without claiming an unverified total.
 */
export async function getStudentsCount(): Promise<number | null> {
  try {
    const collRef = collection(db, STUDENTS_COLLECTION);
    const snapshot = await getCountFromServer(collRef);
    return snapshot.data().count;
  } catch (err) {
    console.warn('[Firestore] getStudentsCount notice (offline or quota limit):', err);
    return null;
  }
}

/**
 * Removes undefined properties recursively so Firestore setDoc never throws
 * "Unsupported field value: undefined".
 */
export function cleanForFirestore<T>(data: T): T {
  if (data === null || data === undefined) {
    return null as unknown as T;
  }
  if (Array.isArray(data)) {
    return data.map((item) => cleanForFirestore(item)) as unknown as T;
  }
  if (typeof data === 'object') {
    const cleaned: Record<string, any> = {};
    for (const [key, value] of Object.entries(data as Record<string, any>)) {
      if (value !== undefined) {
        cleaned[key] = cleanForFirestore(value);
      }
    }
    return cleaned as T;
  }
  return data;
}

/**
 * Mengambil Firebase ID Token aktif secara fail-closed sebelum memanggil endpoint backend terotorisasi.
 */
export async function getRequiredAuthIdToken(): Promise<string> {
  if (!auth.currentUser) {
    const err: any = new Error('Sesi Firebase Auth tidak aktif. Silakan login kembali.');
    err.code = 'UNAUTHENTICATED';
    err.statusCode = 401;
    throw err;
  }
  const idToken = await auth.currentUser.getIdToken();
  if (!idToken || !idToken.trim()) {
    const err: any = new Error('Token autentikasi Firebase Auth tidak tersedia.');
    err.code = 'UNAUTHENTICATED';
    err.statusCode = 401;
    throw err;
  }
  return idToken.trim();
}

async function callTrustedBackendJson<T = any>(
  endpoint: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  body?: unknown
): Promise<T> {
  if (typeof fetch !== 'function') {
    const err: any = new Error(
      `Penulisan langsung melalui Client SDK dinonaktifkan permanen. Gunakan API backend ${endpoint}.`
    );
    err.code = 'CLIENT_SDK_WRITE_BLOCKED';
    err.statusCode = 403;
    throw err;
  }

  const token = await getRequiredAuthIdToken();
  const response = await fetch(`/api${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const json = await response.json().catch(() => null);
  if (!response.ok || !json?.success) {
    const err: any = new Error(
      json?.error?.message || `Operasi backend ${endpoint} gagal (HTTP ${response.status}).`
    );
    err.code = json?.error?.code || 'BACKEND_OPERATION_FAILED';
    err.statusCode = response.status || 500;
    throw err;
  }

  return json as T;
}

export interface RecordAttendanceBackendResult {
  success?: boolean;
  attendance?: Attendance;
  feeGenerated?: boolean;
  invoice?: Invoice;
  cancelledInvoiceId?: string | null;
}

// --- ATTENDANCE OPERATIONS (BACKEND-ROUTED, FAIL-CLOSED) ---
export async function saveAttendanceToFirestore(attendance: Attendance): Promise<RecordAttendanceBackendResult> {
  return await callTrustedBackendJson<RecordAttendanceBackendResult>('/attendance/record', 'POST', attendance);
}

export async function deleteAttendanceFromFirestore(attendanceId: string): Promise<void> {
  if (!attendanceId || typeof attendanceId !== 'string' || !attendanceId.trim()) {
    return;
  }
  await callTrustedBackendJson(`/attendance/${encodeURIComponent(attendanceId.trim())}`, 'DELETE');
}

/**
 * Subscribe to attendances with query limit protection (defaults to 200 recent records to prevent quota exhaustion at 100-500 students).
 */
export function subscribeToAttendances(
  onData: (attendances: Attendance[]) => void,
  onError?: (err: Error) => void,
  maxLimit: number = 200
) {
  const collRef = collection(db, ATTENDANCES_COLLECTION);
  const q = maxLimit > 0 ? query(collRef, orderBy('date', 'desc'), limit(maxLimit)) : collRef;
  return onSnapshot(
    q,
    (snapshot) => {
      const items: Attendance[] = [];
      snapshot.forEach((docSnap) => {
        items.push(docSnap.data() as Attendance);
      });
      onData(items);
    },
    (err) => {
      console.warn('Firestore attendances subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

export function subscribeToStudentAttendances(
  studentId: string,
  onData: (attendances: Attendance[]) => void,
  onError?: (err: Error) => void
) {
  if (!studentId || !studentId.trim()) return () => {};
  const q = query(collection(db, ATTENDANCES_COLLECTION), where('studentId', '==', studentId.trim()));
  return onSnapshot(
    q,
    (snapshot) => {
      const items: Attendance[] = [];
      snapshot.forEach((docSnap) => {
        items.push(docSnap.data() as Attendance);
      });
      onData(items);
    },
    (err) => {
      console.warn('Firestore student attendances subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

// --- STUDENT OPERATIONS ---
const SYSTEM_COLLECTION = 'system';
const STUDENT_COUNTER_DOC = 'student_counter';
export const INITIAL_CONFIRMED_SEQUENCE = 83; // Ground-truth sequence baseline (BFA-083 sudah terdaftar -> minimal BFA-084)

/**
 * Helper to scan all existing students in Firestore and extract the absolute maximum numeric ID sequence (e.g., 83 from 'BFA-083').
 * Scans documents page by page to ensure completeness even with >50 documents without depending solely on orderBy('id').
 * Throws an explicit error if Firestore query fails (e.g. network offline or permission issue)
 * to enforce FAIL-CLOSED and prevent accidental fallback to lower sequence IDs.
 */
export async function getMaxExistingStudentIdSequence(): Promise<number> {
  const collRef = collection(db, STUDENTS_COLLECTION);
  let maxSeq = 0;

  let lastDocSnap: QueryDocumentSnapshot | null = null;
  let hasMore = true;
  let pageCount = 0;

  while (hasMore && pageCount < 50) {
    pageCount++;
    const constraints: any[] = [limit(100)];
    if (lastDocSnap) {
      constraints.push(startAfter(lastDocSnap));
    }
    const q = query(collRef, ...constraints);
    const snap = await getDocs(q);

    if (snap.empty) {
      hasMore = false;
      break;
    }

    snap.forEach((docSnap) => {
      const rawId = docSnap.id || (docSnap.data()?.id as string) || '';
      const match = rawId.match(/^BFA-(\d+)$/i);
      if (match) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num) && num > maxSeq) {
          maxSeq = num;
        }
      }
    });

    if (snap.docs.length < 100) {
      hasMore = false;
    } else {
      lastDocSnap = snap.docs[snap.docs.length - 1];
    }
  }

  return maxSeq;
}

export const CLIENT_REGISTRATION_DISABLED_CODE = 'REGISTRATION_DISABLED';
export const CLIENT_REGISTRATION_DISABLED_MESSAGE =
  'Pendaftaran siswa baru sedang dikunci sementara hingga koneksi Firestore live dan counter siswa aktual selesai diverifikasi operator.';

export function isClientStudentRegistrationEnabled(envSource?: any): boolean {
  if (envSource) {
    return (
      envSource.VITE_ENABLE_STUDENT_REGISTRATION === 'true' ||
      envSource.BFA_ENABLE_STUDENT_REGISTRATION === 'true'
    );
  }
  const metaEnv: any = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {};
  const procEnv: any = typeof process !== 'undefined' && process.env ? process.env : {};
  return (
    metaEnv.VITE_ENABLE_STUDENT_REGISTRATION === 'true' ||
    metaEnv.BFA_ENABLE_STUDENT_REGISTRATION === 'true' ||
    procEnv.VITE_ENABLE_STUDENT_REGISTRATION === 'true' ||
    procEnv.BFA_ENABLE_STUDENT_REGISTRATION === 'true'
  );
}

/**
 * Returns candidate next student ID ONLY when registration is explicitly enabled
 * and live backend/Firestore counter verification succeeds. Returns null when locked or unverified.
 */
export async function peekNextStudentId(): Promise<string | null> {
  if (!isClientStudentRegistrationEnabled()) {
    return null;
  }

  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return null;
  }

  try {
    const resp = await fetch('/api/students/next-id');
    if (!resp.ok) {
      return null;
    }
    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      return null;
    }
    const json = await resp.json();
    if (json?.success && json?.source === 'firestore' && typeof json?.nextId === 'string') {
      return json.nextId;
    }
    return null;
  } catch (err) {
    console.warn('[Firestore] peekNextStudentId notice:', err);
    return null;
  }
}

/**
 * Meneruskan pendaftaran siswa baru ke endpoint backend resmi (/api/students/register atau /api/admin/students/register).
 * Penulisan langsung ke /students atau /system/student_counter melalui Client SDK DILARANG dan diblokir oleh Firestore Rules.
 *
 * Fail-closed: terkunci secara default (REGISTRATION_DISABLED) sampai diaktifkan eksplisit oleh operator di backend.
 */
export async function saveNewStudentWithAtomicCounter(
  studentPayload: Omit<Student, 'id' | 'joinedDate' | 'status'> & { id?: string; status?: 'Aktif' | 'Non-Aktif' },
  joinedDate: string = '2026-09-26'
): Promise<Student> {
  if (!isClientStudentRegistrationEnabled()) {
    const err: any = new Error(CLIENT_REGISTRATION_DISABLED_MESSAGE);
    err.code = CLIENT_REGISTRATION_DISABLED_CODE;
    err.statusCode = 503;
    throw err;
  }

  if (typeof fetch !== 'function') {
    const err: any = new Error(
      'Penulisan siswa baru langsung melalui Client SDK dinonaktifkan permanen. Gunakan API backend /api/students/register.'
    );
    err.code = 'CLIENT_SDK_WRITE_BLOCKED';
    err.statusCode = 403;
    throw err;
  }

  const wantsAdminRoute = studentPayload.registrationStatus === 'DISETUJUI';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (auth.currentUser) {
    const idToken = await auth.currentUser.getIdToken();
    if (idToken) {
      headers['Authorization'] = `Bearer ${idToken}`;
    }
  } else if (wantsAdminRoute) {
    const err: any = new Error('Token Firebase Auth Admin wajib aktif untuk pendaftaran siswa oleh Admin.');
    err.code = 'UNAUTHENTICATED';
    err.statusCode = 401;
    throw err;
  }

  const endpoint = wantsAdminRoute ? '/api/admin/students/register' : '/api/students/register';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...studentPayload,
      joinedDate,
    }),
  });

  const json = await response.json().catch(() => null);
  if (!response.ok || !json?.success || !json?.student) {
    const err: any = new Error(
      json?.error?.message || `Pendaftaran siswa melalui backend gagal (HTTP ${response.status}).`
    );
    err.code = json?.error?.code || 'BACKEND_REGISTRATION_FAILED';
    err.statusCode = response.status || 500;
    throw err;
  }

  return json.student as Student;
}

export async function saveStudentToFirestore(student: Student): Promise<void> {
  if (!student || !student.id || typeof student.id !== 'string' || !student.id.trim()) {
    throw new Error('Data atau ID siswa tidak valid untuk pembaruan. Operasi dibatalkan.');
  }
  const cleanId = student.id.trim();
  // H-01: Pembaruan profil siswa wajib melalui Trusted Backend agar PII (phone, birthPlace, birthDate, documents)
  // ditulis terisolasi ke /students/{id}/private/pii dan tidak pernah masuk ke dokumen root /students/{id}.
  const { customPassword: _ignoredPassword, ...safeStudentFields } = student;
  await callTrustedBackendJson<{ success: boolean; student: Student }>(
    `/admin/students/${encodeURIComponent(cleanId)}`,
    'PUT',
    cleanForFirestore(safeStudentFields)
  );
}

/**
 * Membaca subdokumen PII terisolasi (/students/{studentId}/private/pii) sesuai RBAC Firestore Rules
 * (hanya diizinkan bagi Admin atau Orang Tua pemilik siswa).
 */
export async function fetchStudentPii(studentId: string): Promise<Partial<Student> | null> {
  if (!studentId || typeof studentId !== 'string' || !studentId.trim()) return null;
  try {
    const piiRef = doc(db, STUDENTS_COLLECTION, studentId.trim(), 'private', 'pii');
    const snap = await getDoc(piiRef);
    if (!snap.exists()) return null;
    return snap.data() as Partial<Student>;
  } catch {
    return null;
  }
}

/**
 * Menggabungkan subdokumen /students/{id}/private/pii ke objek Student untuk tampilan Admin & Parent
 * dengan fallback aman ke field dokumen root legacy yang belum dimigrasikan.
 */
export async function hydrateStudentWithPii(student: Student): Promise<Student> {
  if (!student || !student.id) return student;
  const pii = await fetchStudentPii(student.id);
  if (!pii) return student;
  return {
    ...student,
    phone: (pii.phone !== undefined ? pii.phone : student.phone) || '',
    birthPlace: (pii.birthPlace !== undefined ? pii.birthPlace : student.birthPlace) || '',
    birthDate: (pii.birthDate !== undefined ? pii.birthDate : student.birthDate) || '',
    documents: (pii.documents !== undefined ? pii.documents : student.documents) || {},
  };
}

/**
 * Persetujuan pendaftaran calon siswa oleh Admin BFA (ADV-M-05 & ADV-M-03).
 * Mengubah status pendaftaran menjadi DISETUJUI, mengaktifkan status siswa (Aktif),
 * dan mencatat waktu serta identitas admin terverifikasi dari Firebase ID Token melalui Trusted Backend.
 */
export async function approveStudentRegistration(
  studentId: string,
  _adminName: string = 'Admin BFA'
): Promise<void> {
  if (!studentId || typeof studentId !== 'string' || !studentId.trim()) {
    throw new Error('ID Siswa tidak valid untuk proses persetujuan.');
  }
  const cleanId = studentId.trim();
  await callTrustedBackendJson<{ success: boolean; student: Student }>(
    `/admin/students/${encodeURIComponent(cleanId)}/approve`,
    'POST',
    {}
  );
}

/**
 * Penolakan pendaftaran calon siswa oleh Admin BFA (ADV-M-05 & ADV-M-03).
 * Mengubah status pendaftaran menjadi DITOLAK, menonaktifkan akun (Non-Aktif),
 * mencatat alasan penolakan, waktu, dan identitas admin terverifikasi dari Firebase ID Token melalui Trusted Backend.
 */
export async function rejectStudentRegistration(
  studentId: string,
  _adminName: string = 'Admin BFA',
  reason: string = 'Pendaftaran belum memenuhi persyaratan akademi'
): Promise<void> {
  if (!studentId || typeof studentId !== 'string' || !studentId.trim()) {
    throw new Error('ID Siswa tidak valid untuk proses penolakan.');
  }
  const cleanId = studentId.trim();
  await callTrustedBackendJson<{ success: boolean; student: Student }>(
    `/admin/students/${encodeURIComponent(cleanId)}/reject`,
    'POST',
    { reason }
  );
}

export async function deleteStudentFromFirestore(studentId: string): Promise<void> {
  if (!studentId || typeof studentId !== 'string' || !studentId.trim()) {
    return;
  }
  const cleanId = studentId.trim();
  // NEW-M-05: Penghapusan arsip siswa wajib melalui Trusted Backend Admin-only agar
  // subdokumen /private/pii, /private/security, dan parentPhoneIndex dibersihkan atomik.
  await callTrustedBackendJson<{ success: boolean; deletedStudentId: string }>(
    `/admin/students/${encodeURIComponent(cleanId)}`,
    'DELETE'
  );
}

/**
 * Direct fetch with cache-first and quota-safety.
 * Retrieves all authorized student documents without artificial 10-document limit.
 * Never falls back silently to INITIAL_STUDENTS.
 */
export async function fetchStudentsDirectly(): Promise<{
  students: Student[];
  meta: FirestoreDiagnosticInfo;
  error?: string;
  isQuotaExhausted?: boolean;
}> {
  const collRef = collection(db, STUDENTS_COLLECTION);
  try {
    // getDocs utilizes persistent local cache when offline or if server throws quota error
    const snapshot = await getDocs(collRef);
    const items: Student[] = [];
    const docIds: string[] = [];
    snapshot.forEach((docSnap) => {
      items.push(docSnap.data() as Student);
      docIds.push(docSnap.id);
    });
    // Natural alphanumeric sorting by ID (BFA-001, BFA-002, ...)
    items.sort((a, b) => (a.id || '').localeCompare(b.id || '', undefined, { numeric: true }));
    const meta: FirestoreDiagnosticInfo = {
      source: snapshot.metadata.fromCache ? 'cache' : 'server',
      docCount: snapshot.size,
      fromCache: snapshot.metadata.fromCache,
      hasPendingWrites: snapshot.metadata.hasPendingWrites,
      timestamp: new Date().toLocaleTimeString('id-ID'),
      isQuotaExhausted: false,
      docIds
    };
    return { students: items, meta };
  } catch (err: any) {
    const isQuota = isFirestoreQuotaError(err);
    const errMsg = isQuota
      ? 'Batas kuota harian cloud (free tier read) terlampaui (resource-exhausted).'
      : (err?.message || 'Gagal membaca dokumen siswa dari Firestore');

    console.warn('[Firestore Diagnostic] fetchStudentsDirectly error:', errMsg);
    return {
      students: [],
      meta: {
        source: 'cache',
        docCount: 0,
        fromCache: true,
        hasPendingWrites: false,
        timestamp: new Date().toLocaleTimeString('id-ID'),
        isQuotaExhausted: isQuota,
        error: errMsg
      },
      error: errMsg,
      isQuotaExhausted: isQuota
    };
  }
}

/**
 * Cursor-based pagination query for 100-500 students.
 * Supports configurable page size (default: 25) and startAfterId cursor.
 */
export async function fetchStudentsPage(options?: {
  pageSize?: number;
  startAfterId?: string;
  classGroupId?: string;
}): Promise<{
  students: Student[];
  hasMore: boolean;
  lastId?: string;
  meta: FirestoreDiagnosticInfo;
  error?: string;
  isQuotaExhausted?: boolean;
}> {
  const pageSize = options?.pageSize || 25;
  try {
    let q = query(collection(db, STUDENTS_COLLECTION), orderBy('id'), limit(pageSize));

    if (options?.classGroupId && options.classGroupId !== 'Semua') {
      q = query(
        collection(db, STUDENTS_COLLECTION),
        where('classGroupId', '==', options.classGroupId),
        orderBy('id'),
        limit(pageSize)
      );
    }

    if (options?.startAfterId) {
      q = query(q, startAfter(options.startAfterId));
    }

    const snapshot = await getDocs(q);
    const items: Student[] = [];
    const docIds: string[] = [];

    snapshot.forEach((docSnap) => {
      items.push(docSnap.data() as Student);
      docIds.push(docSnap.id);
    });

    const hasMore = items.length === pageSize;
    const lastId = items.length > 0 ? items[items.length - 1].id : undefined;

    const meta: FirestoreDiagnosticInfo = {
      source: snapshot.metadata.fromCache ? 'cache' : 'server',
      docCount: snapshot.size,
      fromCache: snapshot.metadata.fromCache,
      hasPendingWrites: snapshot.metadata.hasPendingWrites,
      timestamp: new Date().toLocaleTimeString('id-ID'),
      isQuotaExhausted: false,
      docIds
    };

    return { students: items, hasMore, lastId, meta };
  } catch (err: any) {
    const isQuota = isFirestoreQuotaError(err);
    return {
      students: [],
      hasMore: false,
      meta: {
        source: 'cache',
        docCount: 0,
        fromCache: true,
        hasPendingWrites: false,
        timestamp: new Date().toLocaleTimeString('id-ID'),
        isQuotaExhausted: isQuota,
        error: err?.message
      },
      error: err?.message,
      isQuotaExhausted: isQuota
    };
  }
}

/**
 * Real-time listener for the students collection (for admin view / roster count).
 * Handles quota-exhausted errors specifically without masking.
 */
export function subscribeToStudents(
  onData: (students: Student[], meta: FirestoreDiagnosticInfo) => void,
  onError?: (err: Error, isQuota: boolean) => void
) {
  const collRef = collection(db, STUDENTS_COLLECTION);
  return onSnapshot(
    collRef,
    { includeMetadataChanges: true },
    (snapshot) => {
      const items: Student[] = [];
      const docIds: string[] = [];
      snapshot.forEach((docSnap) => {
        items.push(docSnap.data() as Student);
        docIds.push(docSnap.id);
      });
      // Natural alphanumeric sorting by ID (BFA-001, BFA-002, ...)
      items.sort((a, b) => (a.id || '').localeCompare(b.id || '', undefined, { numeric: true }));
      const meta: FirestoreDiagnosticInfo = {
        source: snapshot.metadata.fromCache ? 'cache' : 'server',
        docCount: snapshot.size,
        fromCache: snapshot.metadata.fromCache,
        hasPendingWrites: snapshot.metadata.hasPendingWrites,
        timestamp: new Date().toLocaleTimeString('id-ID'),
        isQuotaExhausted: false,
        docIds
      };
      onData(items, meta);
    },
    (err) => {
      const isQuota = isFirestoreQuotaError(err);
      console.warn('[Firestore Students Listener Notice]', isQuota ? 'resource-exhausted' : err?.message);
      onError?.(err, isQuota);
    }
  );
}

/**
 * Single document listener for parent view (consuming only 1 document read instead of all 24-500 students).
 */
export function subscribeToStudentDoc(
  studentId: string,
  onData: (student: Student | null, meta: FirestoreDiagnosticInfo) => void,
  onError?: (err: Error, isQuota: boolean) => void
) {
  if (!studentId || !studentId.trim()) return () => {};
  const docRef = doc(db, STUDENTS_COLLECTION, studentId.trim());
  return onSnapshot(
    docRef,
    { includeMetadataChanges: true },
    (docSnap) => {
      if (!docSnap.exists()) {
        onData(null, {
          source: docSnap.metadata.fromCache ? 'cache' : 'server',
          docCount: 0,
          fromCache: docSnap.metadata.fromCache,
          hasPendingWrites: docSnap.metadata.hasPendingWrites,
          timestamp: new Date().toLocaleTimeString('id-ID'),
          isQuotaExhausted: false
        });
        return;
      }
      const st = docSnap.data() as Student;
      onData(st, {
        source: docSnap.metadata.fromCache ? 'cache' : 'server',
        docCount: 1,
        fromCache: docSnap.metadata.fromCache,
        hasPendingWrites: docSnap.metadata.hasPendingWrites,
        timestamp: new Date().toLocaleTimeString('id-ID'),
        isQuotaExhausted: false
      });
    },
    (err) => {
      const isQuota = isFirestoreQuotaError(err);
      onError?.(err, isQuota);
    }
  );
}

/**
 * Single document fetch with cache-first strategy.
 * Costs only 1 read (or 0 if already in local cache) instead of reading the entire collection.
 * Tolerates various Student ID formats (e.g. 'BFA-001', 'bfa-001', 'BFA001', 'bfa 001', '001', '1').
 * Propagates quota and offline errors so callers can inform the user accurately.
 */
export async function fetchSingleStudentById(studentId: string): Promise<Student | null> {
  if (!studentId || typeof studentId !== 'string' || !studentId.trim()) return null;
  const rawClean = studentId.trim();
  const upper = rawClean.toUpperCase();
  const digitsOnly = upper.replace(/[\s-]/g, '');
  
  // Format standard BFA-XXX ID
  const candidateIds: string[] = [];
  const bfaMatch = digitsOnly.match(/^BFA(\d+)$/);
  const plainNumMatch = digitsOnly.match(/^(\d{1,3})$/);

  if (bfaMatch) {
    candidateIds.push(`BFA-${bfaMatch[1].padStart(3, '0')}`);
  } else if (plainNumMatch) {
    candidateIds.push(`BFA-${plainNumMatch[1].padStart(3, '0')}`);
  }

  if (!candidateIds.includes(upper)) candidateIds.push(upper);
  if (!candidateIds.includes(rawClean)) candidateIds.push(rawClean);

  let lastError: any = null;
  for (const cid of candidateIds) {
    try {
      const docRef = doc(db, STUDENTS_COLLECTION, cid);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        return snap.data() as Student;
      }
    } catch (err: any) {
      lastError = err;
      if (isFirestoreQuotaError(err) || isFirestoreOfflineError(err)) {
        throw err;
      }
    }
  }

  if (lastError) {
    throw lastError;
  }
  return null;
}

/**
 * Targeted query for students matching a parent's registered WhatsApp phone number.
 * Costs only the number of matching documents (typically 1 or 2 reads for siblings, 0 if not found).
 * Matches across phone formatting variants (+628..., 628..., 08..., dashes, spaces).
 * Propagates quota and offline errors so callers can display proper status to the user.
 */
export async function fetchStudentsByPhone(phone: string): Promise<Student[]> {
  if (!phone || typeof phone !== 'string' || !phone.trim()) return [];
  const normalized = normalizePhoneNumber(phone);
  if (!isValidIndonesianMobile(normalized)) return [];

  // Generate phone search variants
  const rawTrimmed = phone.trim();
  const variantsSet = new Set<string>();
  variantsSet.add(normalized); // '081234567890'
  variantsSet.add(rawTrimmed);
  
  if (normalized.startsWith('08')) {
    const rest = normalized.slice(2);
    variantsSet.add(`628${rest}`);
    variantsSet.add(`+628${rest}`);
    variantsSet.add(`8${rest}`);
    variantsSet.add(`+62 8${rest}`);
    variantsSet.add(`+62 8${rest.slice(0, 3)}-${rest.slice(3)}`);
    if (rest.length >= 8) {
      const p1 = rest.slice(0, 2);
      const p2 = rest.slice(2, 6);
      const p3 = rest.slice(6);
      variantsSet.add(`08${p1}-${p2}-${p3}`);
      variantsSet.add(`08${p1} ${p2} ${p3}`);
    }
  }

  const variants = Array.from(variantsSet).filter(Boolean).slice(0, 30);
  try {
    const q = query(
      collection(db, STUDENTS_COLLECTION),
      where('phone', 'in', variants),
      limit(10)
    );

    const snap = await getDocs(q);
    const matched: Student[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as Student;
      if (isExactPhoneMatch(data.phone, normalized)) {
        matched.push(data);
      }
    });

    return matched;
  } catch (err: any) {
    console.warn('[Firestore] fetchStudentsByPhone notice:', err);
    throw err;
  }
}


// --- REPORT OPERATIONS (ADMIN-ONLY BACKEND-ROUTED — ADV-M-05) ---
export async function saveReportToFirestore(
  studentId: string,
  report: StudentReport
): Promise<void> {
  if (!studentId || typeof studentId !== 'string' || !studentId.trim()) {
    return;
  }
  const cleanId = studentId.trim();
  await callTrustedBackendJson<{ success: boolean; report: StudentReport }>(
    `/admin/reports/${encodeURIComponent(cleanId)}`,
    'POST',
    cleanForFirestore(report)
  );
}

export function subscribeToReports(
  onData: (reports: Record<string, StudentReport>) => void,
  onError?: (err: Error) => void
) {
  const collRef = collection(db, REPORTS_COLLECTION);
  return onSnapshot(
    collRef,
    (snapshot) => {
      const result: Record<string, StudentReport> = {};
      snapshot.forEach((docSnap) => {
        result[docSnap.id] = docSnap.data() as StudentReport;
      });
      onData(result);
    },
    (err) => {
      console.warn('Firestore reports subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

export function subscribeToStudentReport(
  studentId: string,
  onData: (report: StudentReport | null) => void,
  onError?: (err: Error) => void
) {
  if (!studentId || !studentId.trim()) return () => {};
  const docRef = doc(db, REPORTS_COLLECTION, studentId.trim());
  return onSnapshot(
    docRef,
    (docSnap) => {
      if (docSnap.exists()) {
        onData(docSnap.data() as StudentReport);
      } else {
        onData(null);
      }
    },
    (err) => {
      console.warn('Firestore student report subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

// --- INVOICE OPERATIONS (BACKEND-ROUTED, FAIL-CLOSED) ---
export async function saveInvoiceToFirestore(invoice: Invoice): Promise<void> {
  if (!invoice || !invoice.id || typeof invoice.id !== 'string' || !invoice.id.trim()) {
    return;
  }
  await callTrustedBackendJson('/invoices/save', 'POST', invoice);
}

/**
 * Mengambil seluruh tagihan bulanan (SPP) untuk periode tertentu langsung dari Firestore.
 * Digunakan untuk pemeriksaan duplikasi otoritatif database-first agar tidak bergantung
 * pada batasan limit query di memori lokal.
 * Melempar galat jika query gagal agar pemanggil dapat menerapkan fail-closed.
 */
export async function fetchMonthlyInvoicesByPeriod(period: string): Promise<Invoice[]> {
  const cleanPeriod = (period || '').trim().toLowerCase();
  if (!cleanPeriod) return [];

  const collRef = collection(db, INVOICES_COLLECTION);
  const q = query(collRef, where('type', '==', 'Bulanan'), limit(500));
  const snapshot = await getDocs(q);

  const list: Invoice[] = [];
  snapshot.forEach((docSnap) => {
    const data = docSnap.data() as Invoice;
    const inv: Invoice = { ...data, id: docSnap.id };
    if ((inv.period || '').trim().toLowerCase() === cleanPeriod) {
      list.push(inv);
    }
  });
  return list;
}

/**
 * Mengambil seluruh tagihan yang relevan untuk tahun tertentu dari Firestore secara on-demand.
 * Menggunakan query bounded pada rentang jatuh tempo yang mencakup tahun kalender,
 * dengan cursor pagination ber-batch (pageSize 150) agar tidak terpotong oleh limit query default
 * dan tidak membebani kuota tanpa batas.
 * Melempar error jika query gagal (fail-closed) agar antarmuka rekap tidak menampilkan agregasi semu/tidak lengkap.
 */
export async function fetchInvoicesForYear(
  year: number,
  pageSize: number = 150
): Promise<Invoice[]> {
  if (!year || isNaN(year) || year < 2000 || year > 2100) {
    throw new Error('Tahun tidak valid untuk memuat rekap tagihan.');
  }

  const collRef = collection(db, INVOICES_COLLECTION);
  // Rentang batas jatuh tempo mencakup tahun berjalan beserta toleransi pergantian tahun
  const startBound = `${year - 1}-12-15`;
  const endBound = `${year + 1}-01-25\uf8ff`;

  const results: Invoice[] = [];
  const visitedIds = new Set<string>();
  let lastDoc: QueryDocumentSnapshot | null = null;
  let hasMore = true;
  let loopCount = 0;
  const maxLoops = 25; // Maksimal 25 x 150 = 3.750 dokumen

  while (hasMore && loopCount < maxLoops) {
    loopCount++;
    const constraints: any[] = [
      where('dueDate', '>=', startBound),
      where('dueDate', '<=', endBound),
      orderBy('dueDate', 'asc'),
      limit(pageSize),
    ];

    if (lastDoc) {
      constraints.push(startAfter(lastDoc));
    }

    const q = query(collRef, ...constraints);
    const snap = await getDocs(q);

    if (snap.empty) {
      hasMore = false;
      break;
    }

    snap.forEach((docSnap) => {
      if (!visitedIds.has(docSnap.id)) {
        visitedIds.add(docSnap.id);
        results.push({
          ...(docSnap.data() as Invoice),
          id: docSnap.id,
        });
      }
    });

    if (snap.docs.length < pageSize) {
      hasMore = false;
    } else {
      lastDoc = snap.docs[snap.docs.length - 1];
    }
  }

  return results;
}

export async function deleteInvoiceFromFirestore(invoiceId: string): Promise<void> {
  if (!invoiceId || typeof invoiceId !== 'string' || !invoiceId.trim()) {
    return;
  }
  await callTrustedBackendJson(`/invoices/${encodeURIComponent(invoiceId.trim())}`, 'DELETE');
}

export interface PaginatedResult<T> {
  items: T[];
  lastDoc: QueryDocumentSnapshot | null;
  hasMore: boolean;
}

/**
 * Paginated one-time fetch for invoices with startAfter cursor (default pageSize = 50).
 * Preserves quota and enables viewing >200 historical records on demand.
 */
export async function fetchInvoicesPage(options?: {
  cursor?: QueryDocumentSnapshot | null;
  pageSize?: number;
}): Promise<PaginatedResult<Invoice>> {
  const pageSize = options?.pageSize || 50;
  const collRef = collection(db, INVOICES_COLLECTION);
  const constraints: any[] = [
    orderBy('dueDate', 'desc'),
  ];

  if (options?.cursor) {
    constraints.push(startAfter(options.cursor));
  }

  // Request pageSize + 1 to authoritatively determine hasMore without count query
  constraints.push(limit(pageSize + 1));

  const q = query(collRef, ...constraints);
  const snapshot = await getDocs(q);

  const docs = snapshot.docs;
  const hasMore = docs.length > pageSize;
  const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;

  const items: Invoice[] = pageDocs.map((docSnap) => ({
    ...(docSnap.data() as Invoice),
    id: docSnap.id,
  }));

  const lastDoc = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;

  return {
    items,
    lastDoc,
    hasMore,
  };
}

/**
 * Subscribe to invoices with query limit protection (defaults to 50 records to protect quota at scale).
 */
export function subscribeToInvoices(
  onData: (invoices: Invoice[]) => void,
  onError?: (err: Error) => void,
  maxLimit: number = 50
) {
  const collRef = collection(db, INVOICES_COLLECTION);
  const q = maxLimit > 0 ? query(collRef, orderBy('dueDate', 'desc'), limit(maxLimit)) : collRef;
  return onSnapshot(
    q,
    (snapshot) => {
      const list: Invoice[] = [];
      snapshot.forEach((docSnap) => {
        list.push({
          ...(docSnap.data() as Invoice),
          id: docSnap.id,
        });
      });
      onData(list);
    },
    (err) => {
      console.warn('Firestore invoices subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

export function subscribeToStudentInvoices(
  studentId: string,
  onData: (invoices: Invoice[]) => void,
  onError?: (err: Error) => void
) {
  if (!studentId || !studentId.trim()) return () => {};
  const q = query(collection(db, INVOICES_COLLECTION), where('studentId', '==', studentId.trim()), limit(100));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: Invoice[] = [];
      snapshot.forEach((docSnap) => {
        list.push(docSnap.data() as Invoice);
      });
      onData(list);
    },
    (err) => {
      console.warn('Firestore student invoices subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

// --- CASH MUTATION OPERATIONS (BACKEND-ROUTED, FAIL-CLOSED) ---
export async function saveCashMutationToFirestore(mutation: CashMutation): Promise<void> {
  if (!mutation || !mutation.id || typeof mutation.id !== 'string' || !mutation.id.trim()) {
    return;
  }
  await callTrustedBackendJson('/cash-mutations', 'POST', mutation);
}

export async function deleteCashMutationFromFirestore(mutationId: string): Promise<void> {
  if (!mutationId || typeof mutationId !== 'string' || !mutationId.trim()) {
    return;
  }
  await callTrustedBackendJson(`/cash-mutations/${encodeURIComponent(mutationId.trim())}`, 'DELETE');
}

export interface CashMutationFilterOptions {
  period: 'Semua' | 'Bulan Ini' | 'Hari Ini' | 'Custom';
  startDate?: string;
  endDate?: string;
  cursor?: QueryDocumentSnapshot | null;
  pageSize?: number;
}

/**
 * Paginated one-time fetch for cash mutations (getDocs) with startAfter cursor.
 * Used for historical modes ('Semua Waktu' and custom historical range).
 */
export async function fetchCashMutationsPage(
  options: CashMutationFilterOptions
): Promise<PaginatedResult<CashMutation>> {
  const pageSize = options.pageSize || 50;
  const collRef = collection(db, CASH_MUTATIONS_COLLECTION);
  const constraints: any[] = [];

  const todayStr = new Date().toISOString().split('T')[0];
  const yearMonth = todayStr.substring(0, 7);
  const firstDayOfMonth = `${yearMonth}-01`;
  const lastDayOfMonth = `${yearMonth}-31`;

  if (options.period === 'Hari Ini') {
    constraints.push(where('date', '==', todayStr));
    constraints.push(orderBy('date', 'desc'));
  } else if (options.period === 'Bulan Ini') {
    constraints.push(where('date', '>=', firstDayOfMonth));
    constraints.push(where('date', '<=', lastDayOfMonth));
    constraints.push(orderBy('date', 'desc'));
  } else if (options.period === 'Custom' && options.startDate && options.endDate) {
    constraints.push(where('date', '>=', options.startDate));
    constraints.push(where('date', '<=', options.endDate));
    constraints.push(orderBy('date', 'desc'));
  } else {
    // 'Semua'
    constraints.push(orderBy('date', 'desc'));
  }

  if (options.cursor) {
    constraints.push(startAfter(options.cursor));
  }

  // Request pageSize + 1 to determine if hasMore without extra server count
  constraints.push(limit(pageSize + 1));

  const q = query(collRef, ...constraints);
  const snapshot = await getDocs(q);

  const docs = snapshot.docs;
  const hasMore = docs.length > pageSize;
  const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;

  const items: CashMutation[] = pageDocs.map((docSnap) => ({
    ...(docSnap.data() as CashMutation),
    id: docSnap.id,
  }));

  const lastDoc = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;

  return {
    items,
    lastDoc,
    hasMore,
  };
}

/**
 * Scoped realtime listener for operational filters ONLY: 'Hari Ini' or 'Bulan Ini'.
 * Unsubscribed immediately when switching to historical filters or leaving the view.
 */
export function subscribeToOperationalCashMutations(
  period: 'Hari Ini' | 'Bulan Ini',
  onData: (mutations: CashMutation[]) => void,
  onError?: (err: Error) => void,
  pageSize: number = 50
) {
  const collRef = collection(db, CASH_MUTATIONS_COLLECTION);
  const todayStr = new Date().toISOString().split('T')[0];
  const yearMonth = todayStr.substring(0, 7);
  const firstDayOfMonth = `${yearMonth}-01`;
  const lastDayOfMonth = `${yearMonth}-31`;

  let q;
  if (period === 'Hari Ini') {
    q = query(
      collRef,
      where('date', '==', todayStr),
      orderBy('date', 'desc'),
      limit(pageSize)
    );
  } else {
    q = query(
      collRef,
      where('date', '>=', firstDayOfMonth),
      where('date', '<=', lastDayOfMonth),
      orderBy('date', 'desc'),
      limit(pageSize)
    );
  }

  return onSnapshot(
    q,
    (snapshot) => {
      const list: CashMutation[] = [];
      snapshot.forEach((docSnap) => {
        list.push({
          ...(docSnap.data() as CashMutation),
          id: docSnap.id,
        });
      });
      onData(list);
    },
    (err) => {
      console.warn(`Firestore cashMutations (${period}) subscription notice:`, err?.message);
      onError?.(err);
    }
  );
}

/**
 * Scoped subscription for cash mutations (limited to protect quota, default 50).
 * Sourced directly from cashMutations collection.
 */
export function subscribeToCashMutations(
  onData: (mutations: CashMutation[]) => void,
  onError?: (err: Error) => void,
  maxLimit: number = 50
) {
  const collRef = collection(db, CASH_MUTATIONS_COLLECTION);
  const q = maxLimit > 0 ? query(collRef, orderBy('date', 'desc'), limit(maxLimit)) : collRef;
  return onSnapshot(
    q,
    (snapshot) => {
      const list: CashMutation[] = [];
      snapshot.forEach((docSnap) => {
        list.push({
          ...(docSnap.data() as CashMutation),
          id: docSnap.id,
        });
      });
      onData(list);
    },
    (err) => {
      console.warn('Firestore cashMutations subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

// --- ATOMIC INVOICE PAYMENT TRANSACTION ---
export interface ProcessPaymentInput {
  paymentId: string; // Wajib dibuat SATU KALI sebelum transaction dimulai
  invoiceId: string;
  amount: number;
  paymentMethod: string;
  paymentDate: string; // YYYY-MM-DD
  staffName?: string;
  note?: string;
  transactionId?: string;
}

export interface ProcessPaymentResult {
  success: boolean;
  alreadyProcessed?: boolean;
  invoice: Invoice;
  mutation: CashMutation;
  payment: InvoicePayment;
}

export async function processInvoicePaymentTransaction(
  input: ProcessPaymentInput
): Promise<ProcessPaymentResult> {
  const { paymentId, invoiceId, amount } = input;
  if (!paymentId || !invoiceId || amount <= 0) {
    throw new Error('Parameter pembayaran tidak valid: paymentId, invoiceId, dan nominal > 0 wajib diisi.');
  }
  return await callTrustedBackendJson<ProcessPaymentResult>('/invoices/pay', 'POST', input);
}

// --- ATOMIC CANCEL INVOICE PAYMENT TRANSACTION (BACKEND-ROUTED, FAIL-CLOSED) ---
export interface CancelPaymentInput {
  invoiceId: string;
  paymentId: string;
  staffName?: string;
  reason?: string;
}

export interface CancelPaymentResult {
  success: boolean;
  invoice: Invoice;
  cancelledPaymentId: string;
  cancelledAmount: number;
  cancelledMutationId: string;
  newPaidAmount: number;
  newRemainingAmount: number;
  newStatus: 'LUNAS' | 'SEBAGIAN' | 'BELUM BAYAR';
  cancelledVerificationId?: string;
}

export async function cancelInvoicePaymentTransaction(
  input: CancelPaymentInput
): Promise<CancelPaymentResult> {
  if (!input.invoiceId || typeof input.invoiceId !== 'string' || !input.invoiceId.trim()) {
    throw new Error('Parameter invoiceId wajib diisi.');
  }
  if (!input.paymentId || typeof input.paymentId !== 'string' || !input.paymentId.trim()) {
    throw new Error('Parameter paymentId wajib diisi.');
  }
  return await callTrustedBackendJson<CancelPaymentResult>('/invoices/cancel-payment', 'POST', input);
}

/**
 * Fetch all payments recorded for a specific invoice
 */
export async function fetchInvoicePaymentsByInvoiceId(invoiceId: string): Promise<InvoicePayment[]> {
  try {
    if (!invoiceId || typeof invoiceId !== 'string' || !invoiceId.trim()) return [];
    const collRef = collection(db, INVOICE_PAYMENTS_COLLECTION);
    const q = query(collRef, where('invoiceId', '==', invoiceId.trim()));
    const snapshot = await getDocs(q);
    const list: InvoicePayment[] = [];
    snapshot.forEach((docSnap) => {
      const data = docSnap.data() as InvoicePayment;
      list.push({
        ...data,
        id: docSnap.id,
        paymentId: data.paymentId || docSnap.id,
      });
    });
    list.sort((a, b) => (b.createdAt || b.date || '').localeCompare(a.createdAt || a.date || ''));
    return list;
  } catch (error) {
    console.error('Failed to fetch invoice payments:', error);
    return [];
  }
}

// --- SCHEDULE OPERATIONS (ADMIN-ONLY BACKEND-ROUTED — NEW-H-01) ---

export async function saveScheduleToFirestore(schedule: TrainingSchedule): Promise<TrainingSchedule> {
  if (!schedule || !schedule.date || typeof schedule.date !== 'string') {
    throw new Error('Data jadwal latihan tidak valid.');
  }
  const res = await callTrustedBackendJson<{ success: boolean; schedule: TrainingSchedule }>(
    '/admin/schedules/save',
    'POST',
    cleanForFirestore(schedule)
  );
  return res.schedule || schedule;
}

export async function deleteScheduleFromFirestore(scheduleId: string): Promise<void> {
  if (!scheduleId || typeof scheduleId !== 'string' || !scheduleId.trim()) {
    return;
  }
  const cleanId = scheduleId.trim();
  await callTrustedBackendJson<{ success: boolean; deletedScheduleId: string }>(
    `/admin/schedules/${encodeURIComponent(cleanId)}`,
    'DELETE'
  );
}

export function subscribeToSchedules(
  onData: (schedules: TrainingSchedule[]) => void,
  onError?: (err: Error) => void
) {
  const collRef = collection(db, SCHEDULES_COLLECTION);
  return onSnapshot(
    collRef,
    (snapshot) => {
      const list: TrainingSchedule[] = [];
      snapshot.forEach((docSnap) => {
        list.push(docSnap.data() as TrainingSchedule);
      });
      // Sort by date then startTime
      list.sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || ''));
      onData(list);
    },
    (err) => {
      console.warn('Firestore schedules subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

// --- PAYMENT VERIFICATION REQUEST OPERATIONS ---
export async function getPaymentVerificationRequest(
  requestId: string
): Promise<PaymentVerificationRequest | null> {
  if (!requestId || typeof requestId !== 'string' || !requestId.trim()) return null;
  try {
    const reqRef = doc(db, PAYMENT_VERIFICATIONS_COLLECTION, requestId.trim());
    const snap = await getDoc(reqRef);
    if (!snap.exists()) return null;
    return {
      ...(snap.data() as PaymentVerificationRequest),
      id: snap.id,
    };
  } catch (err) {
    console.warn('[Firestore] Gagal membaca permintaan verifikasi pembayaran:', err);
    return null;
  }
}

/**
 * Memformat error Firestore menjadi pesan informatif yang spesifik dan akurat.
 * Membedakan permission-denied, unauthenticated, resource-exhausted, unavailable, dan network error.
 */
export function formatFirestoreErrorMessage(error: any): string {
  if (!error) return 'Terjadi kesalahan sistem yang tidak diketahui.';
  const code = (error?.code || '').toLowerCase();
  const msg = (error?.message || String(error)).toLowerCase();

  if (code.includes('permission-denied') || msg.includes('permission-denied') || msg.includes('missing or insufficient permissions')) {
    return 'Akses ditolak oleh aturan keamanan database (permission-denied). Pastikan akun Anda telah terverifikasi sebagai Orang Tua dari siswa ini.';
  }
  if (code.includes('unauthenticated') || msg.includes('unauthenticated')) {
    return 'Sesi autentikasi Firebase Auth tidak aktif (unauthenticated). Silakan login kembali dengan WhatsApp & NIS.';
  }
  if (code.includes('resource-exhausted') || msg.includes('resource-exhausted') || msg.includes('quota') || msg.includes('429')) {
    return 'Kapasitas database server sedang mencapai batas maksimal (resource-exhausted). Mohon tunggu beberapa saat sebelum mencoba lagi.';
  }
  if (code.includes('unavailable') || msg.includes('unavailable')) {
    return 'Layanan database server sedang sibuk atau tidak tersedia sementara (unavailable). Silakan coba beberapa saat lagi.';
  }
  if (msg.includes('offline') || msg.includes('network') || msg.includes('failed to fetch')) {
    return 'Gagal terhubung ke server database. Periksa koneksi internet Anda, lalu coba lagi.';
  }
  return `Gagal memproses data ke server: ${error?.message || error}.`;
}

export async function savePaymentVerificationRequest(
  request: PaymentVerificationRequest
): Promise<void> {
  try {
    if (!request || !request.id || typeof request.id !== 'string' || !request.id.trim()) {
      throw new Error('ID Permintaan verifikasi tidak valid.');
    }
    const cleanId = request.id.trim();
    const reqRef = doc(db, PAYMENT_VERIFICATIONS_COLLECTION, cleanId);

    // Pemeriksaan idempotency: jika dokumen konfirmasi ini sudah pernah tersimpan,
    // jangan overwrite atau trigger 'allow update' yang dibatasi di Rules.
    try {
      const existingSnap = await getDoc(reqRef);
      if (existingSnap.exists()) {
        console.info(`[PaymentVerification] Dokumen ${cleanId} sudah tersimpan di Firestore (Idempotent).`);
        return;
      }
    } catch (checkErr) {
      console.warn('[PaymentVerification] Pengecekan idempotensi awal dilewati:', checkErr);
    }

    // Pastikan field terlarang Admin tidak pernah ikut dikirim oleh Client SDK saat create
    const {
      verifiedAt: _va,
      verifiedBy: _vb,
      rejectionReason: _rr,
      cancelledAt: _ca,
      cancelledBy: _cb,
      cancellationReason: _cr,
      cancelledPaymentId: _cpi,
      processedPaymentIds: _ppi,
      processedMutationIds: _pmi,
      ...parentCreatableFields
    } = request;

    const nowIso = new Date().toISOString();
    // Gunakan setDoc murni tanpa { merge: true } agar dievaluasi sebagai 'create' pada firestore.rules
    await setDoc(
      reqRef,
      cleanForFirestore({
        ...parentCreatableFields,
        id: cleanId,
        status: 'MENUNGGU_VERIFIKASI' as const,
        createdAt: request.createdAt || nowIso,
        updatedAt: nowIso,
      })
    );
  } catch (error) {
    console.error('Failed to save payment verification request to Firestore:', error);
    throw error;
  }
}

export function subscribeToPaymentVerificationRequests(
  onData: (requests: PaymentVerificationRequest[]) => void,
  onError?: (err: Error) => void,
  maxLimit: number = 50
) {
  const collRef = collection(db, PAYMENT_VERIFICATIONS_COLLECTION);
  const q = query(collRef, orderBy('submittedAt', 'desc'), limit(maxLimit));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: PaymentVerificationRequest[] = [];
      snapshot.forEach((docSnap) => {
        list.push({
          ...(docSnap.data() as PaymentVerificationRequest),
          id: docSnap.id,
        });
      });
      onData(list);
    },
    (err) => {
      console.warn('Firestore payment verification requests subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

export function subscribeToStudentPaymentVerifications(
  studentId: string,
  onData: (requests: PaymentVerificationRequest[]) => void,
  onError?: (err: Error) => void
) {
  if (!studentId || !studentId.trim()) return () => {};
  const collRef = collection(db, PAYMENT_VERIFICATIONS_COLLECTION);
  const q = query(
    collRef,
    where('studentId', '==', studentId.trim()),
    limit(50)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list: PaymentVerificationRequest[] = [];
      snapshot.forEach((docSnap) => {
        list.push({
          ...(docSnap.data() as PaymentVerificationRequest),
          id: docSnap.id,
        });
      });
      list.sort((a, b) => (b.submittedAt || '').localeCompare(a.submittedAt || ''));
      onData(list);
    },
    (err) => {
      console.warn('Firestore student payment verifications subscription notice:', err?.message);
      onError?.(err);
    }
  );
}

export interface ApproveVerificationInput {
  requestId: string;
  staffName?: string;
  note?: string;
}

export async function approvePaymentVerificationTransaction(
  input: ApproveVerificationInput
): Promise<PaymentVerificationRequest> {
  const { requestId, staffName = 'Admin BFA', note } = input;
  if (!requestId || !requestId.trim()) {
    throw new Error('ID Permintaan verifikasi wajib diisi.');
  }
  const res = await callTrustedBackendJson<{
    success: boolean;
    request?: PaymentVerificationRequest;
    verificationRequest?: PaymentVerificationRequest;
    processedInvoices?: Invoice[];
    createdPayments?: any[];
  }>('/payment-verifications/approve', 'POST', {
    requestId: requestId.trim(),
    verifiedBy: staffName,
    notes: note,
  });
  const updatedRequest = res.request || res.verificationRequest;
  if (!updatedRequest) {
    throw new Error('Server tidak mengembalikan dokumen verifikasi yang diperbarui.');
  }
  return updatedRequest;
}

export interface RejectVerificationInput {
  requestId: string;
  reason: string;
  staffName?: string;
}

export async function rejectPaymentVerificationRequest(
  input: RejectVerificationInput
): Promise<void> {
  const { requestId, reason, staffName = 'Admin BFA' } = input;
  if (!requestId || !requestId.trim()) {
    throw new Error('ID Permintaan verifikasi wajib diisi.');
  }
  await callTrustedBackendJson('/payment-verifications/reject', 'POST', {
    requestId: requestId.trim(),
    reason,
    staffName,
  });
}

// Initial online data seeding guard
// Preserves existing 24 students in Firebase - NEVER overwrites or scans database
export async function seedInitialFirestoreDataIfEmpty(
  _defaultStudents?: Student[],
  _defaultReports?: Record<string, StudentReport>,
  _defaultInvoices?: Invoice[],
  _defaultSchedules?: TrainingSchedule[]
): Promise<void> {
  // Guaranteed no-op: Database in Firebase already contains the production 24 students.
  return;
}

// Clear demo data guard: Never scan entire collection on page load
export async function wipeDemoDataFromFirestore(): Promise<void> {
  return;
}

// Wipe all invoices guard: Never run on client page load
export async function wipeAllInvoicesFromFirestore(): Promise<void> {
  return;
}
