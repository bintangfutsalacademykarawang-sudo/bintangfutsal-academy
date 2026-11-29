/**
 * BFA HUB — TRUSTED BACKEND SIMULATOR (TAHAP 5B-7B)
 * Mode: STRICT LOCAL-ONLY · EMULATOR-ONLY · SYNTHETIC DATA ONLY · NO PRODUCTION/CLOUD
 * 
 * Modul ini terisolasi di direktori tests/ dan HANYA berkomunikasi dengan Firebase Emulator Suite lokal.
 * DILARANG MENGIMPOR MODUL INI KE DALAM src/ ATAU BUNDLE FRONTEND CLIENT.
 */

import { createRequire } from 'node:module';
import type { App } from 'firebase-admin/app';
import type { Auth, UserRecord } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';

export const EMULATOR_PROJECT_ID = 'demo-bfa-hub';
export const EMULATOR_AUTH_HOST = '127.0.0.1';
export const EMULATOR_AUTH_PORT = 9099;
export const EMULATOR_FIRESTORE_HOST = '127.0.0.1';
export const EMULATOR_FIRESTORE_PORT = 8085;

export const FORBIDDEN_CLOUD_PROJECT_IDS = [
  'bfa-hub-production-2026',
  'future-wonder-jwh4c',
  'bfa-hub-staging',
] as const;

export class EmulatorBlockedError extends Error {
  public readonly code = 'EMULATOR_BLOCKED' as const;
  public readonly exitCode = 2 as const;
  public readonly target: 'auth' | 'firestore' | 'suite';

  constructor(target: 'auth' | 'firestore' | 'suite', message: string) {
    super(`[BLOCKED:${target.toUpperCase()}] ${message}`);
    this.name = 'EmulatorBlockedError';
    this.target = target;
  }
}

export function isEmulatorBlockedError(err: unknown): err is EmulatorBlockedError {
  return (
    err instanceof EmulatorBlockedError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as any).code === 'EMULATOR_BLOCKED' &&
      (err as any).exitCode === 2)
  );
}

export interface AdminContext {
  uid: string;
  role: 'admin' | 'coach' | 'parent';
  email: string;
  displayName?: string;
}

export interface RegistrationRecord {
  id: string;
  studentId: string;
  studentName: string;
  parentName: string;
  parentPhone: string;
  parentId?: string;
  familyId?: string;
  status: 'menunggu-verifikasi' | 'approved' | 'rejected';
  submittedAt: number;
}

export interface StudentRecord {
  id: string;
  name: string;
  authUid?: string;
  parentId: string;
  familyId?: string;
  status: 'menunggu-verifikasi' | 'aktif' | 'nonaktif';
  phone?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ApprovalParams {
  registrationId: string;
  studentId: string;
  simulatePartialFailure?: boolean;
}

export interface ApprovalResult {
  success: boolean;
  status: 'SUCCESS_PROVISIONED' | 'ALREADY_APPROVED' | 'PARTIAL_FAILURE_AUTH_CREATED_FIRESTORE_PENDING';
  studentId: string;
  authUid?: string;
  isNewAccount?: boolean;
  activationQueued: boolean;
  message: string;
  recoveryNeeded?: boolean;
}

export interface ResetPasswordParams {
  studentId: string;
  simulateRateLimit?: boolean;
}

export interface ResetPasswordResult {
  success: boolean;
  studentId: string;
  authUid: string;
  resetQueued: boolean;
  message: string;
}

/**
 * FAIL-CLOSED CLOUD & CREDENTIAL PREFLIGHT GUARD
 * WAJIB dijalankan SEBELUM menetapkan default env emulator maupun memuat Firebase Admin SDK.
 */
export function assertForbiddenCloudTargetEnvAbsent(env: NodeJS.ProcessEnv = process.env): void {
  const projectKeys = [
    'GCLOUD_PROJECT',
    'FIREBASE_PROJECT',
    'FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_PROJECT_ID',
  ] as const;

  for (const key of projectKeys) {
    const val = env[key]?.trim();
    if (!val) continue;
    if ((FORBIDDEN_CLOUD_PROJECT_IDS as readonly string[]).includes(val)) {
      throw new Error(
        `[TrustedBackend Cloud Guard] FATAL: Variabel ${key}="${val}" mengarah ke proyek cloud terlarang. Eksekusi diblokir sebelum memuat SDK.`
      );
    }
  }

  const forbiddenCredentialKeys = [
    'GOOGLE_APPLICATION_CREDENTIALS',
    'FIREBASE_SERVICE_ACCOUNT',
    'FIREBASE_SERVICE_ACCOUNT_EMAIL',
    'FIREBASE_SERVICE_ACCOUNT_ID',
    'GOOGLE_SERVICE_ACCOUNT_EMAIL',
    'GCP_WORKLOAD_IDENTITY_PROVIDER',
    'VERCEL_OIDC_TOKEN',
  ] as const;

  for (const key of forbiddenCredentialKeys) {
    const val = env[key]?.trim();
    if (val) {
      throw new Error(
        `[TrustedBackend Cloud Guard] FATAL: Kredensial cloud "${key}" terdeteksi pada environment. Simulator lokal dilarang berjalan dengan kredensial cloud.`
      );
    }
  }
}

/**
 * FAIL-CLOSED PREFLIGHT ENVIRONMENT GUARD
 * Memastikan eksekusi hanya berjalan di Firebase Emulator lokal 'demo-bfa-hub' pada loopback ketat 127.0.0.1.
 */
export function assertTrustedBackendIsolationGuard(): void {
  const env = process.env;
  assertForbiddenCloudTargetEnvAbsent(env);

  // 1. Validasi Project ID pada seluruh variabel project yang terisi
  const projectKeys = [
    'GCLOUD_PROJECT',
    'FIREBASE_PROJECT',
    'FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_PROJECT_ID',
  ] as const;
  let resolvedProject = '';
  for (const key of projectKeys) {
    const val = env[key]?.trim();
    if (!val) continue;
    if (val !== EMULATOR_PROJECT_ID) {
      throw new Error(
        `[TrustedBackend Guard] FATAL: ${key}="${val}" tidak valid. ` +
          `Backend simulator HANYA diizinkan berjalan pada emulator project "${EMULATOR_PROJECT_ID}".`
      );
    }
    resolvedProject = val;
  }
  if (resolvedProject !== EMULATOR_PROJECT_ID) {
    throw new Error(
      `[TrustedBackend Guard] FATAL: Project ID "${resolvedProject}" tidak valid. ` +
        `Backend simulator HANYA diizinkan berjalan pada emulator project "${EMULATOR_PROJECT_ID}".`
    );
  }

  // 2. Validasi Auth Emulator Host (ketat 127.0.0.1:9099 — tolak localhost & non-loopback)
  const authHost = env.FIREBASE_AUTH_EMULATOR_HOST?.trim();
  if (!authHost) {
    throw new Error(
      `[TrustedBackend Guard] FATAL: FIREBASE_AUTH_EMULATOR_HOST belum disetel. ` +
        `Wajib bernilai "${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT}".`
    );
  }
  if (authHost !== `${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT}`) {
    throw new Error(
      `[TrustedBackend Guard] FATAL: FIREBASE_AUTH_EMULATOR_HOST "${authHost}" ditolak. ` +
        `Hanya diizinkan tepat pada loopback IPv4 ${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT}.`
    );
  }

  // 3. Validasi Firestore Emulator Host (ketat 127.0.0.1:8085 — tolak localhost & non-loopback)
  const firestoreHost = env.FIRESTORE_EMULATOR_HOST?.trim();
  if (!firestoreHost) {
    throw new Error(
      `[TrustedBackend Guard] FATAL: FIRESTORE_EMULATOR_HOST belum disetel. ` +
        `Wajib bernilai "${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT}".`
    );
  }
  if (firestoreHost !== `${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT}`) {
    throw new Error(
      `[TrustedBackend Guard] FATAL: FIRESTORE_EMULATOR_HOST "${firestoreHost}" ditolak. ` +
        `Hanya diizinkan tepat pada loopback IPv4 ${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT}.`
    );
  }
}

async function fetchWithStrictTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const clampedTimeout = Math.min(Math.max(timeoutMs, 100), 1500);
  const timer = setTimeout(() => controller.abort(), clampedTimeout);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifikasi identitas 2-langkah Firebase Auth Emulator (127.0.0.1:9099) & Firestore Emulator (127.0.0.1:8085)
 * sebelum memuat Firebase Admin SDK. Fail-closed melempar EmulatorBlockedError (exitCode=2), tanpa process.exit().
 */
export async function assertEmulatorSuiteReachable(options: {
  requireAuth?: boolean;
  requireFirestore?: boolean;
  timeoutMs?: number;
} = {}): Promise<{ authVerified: boolean; firestoreVerified: boolean }> {
  assertTrustedBackendIsolationGuard();

  const requireAuth = options.requireAuth ?? true;
  const requireFirestore = options.requireFirestore ?? true;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 1500, 100), 1500);

  let authVerified = false;
  let firestoreVerified = false;

  if (requireAuth) {
    const configUrl = `http://${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT}/emulator/v1/projects/${EMULATOR_PROJECT_ID}/config`;
    let configJson: any = null;
    try {
      const resp = await fetchWithStrictTimeout(configUrl, { method: 'GET' }, timeoutMs);
      if (resp.status !== 200) {
        throw new EmulatorBlockedError(
          'auth',
          `Auth Emulator ${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT} mengembalikan HTTP ${resp.status} pada /config.`
        );
      }
      configJson = await resp.json();
    } catch (err: any) {
      if (isEmulatorBlockedError(err)) throw err;
      throw new EmulatorBlockedError(
        'auth',
        `Auth Emulator ${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT} tidak terjangkau atau timeout (${timeoutMs}ms): ${err?.message || err}`
      );
    }

    const hasAuthConfigShape =
      configJson &&
      typeof configJson === 'object' &&
      ('signIn' in configJson ||
        'authorizedDomains' in configJson ||
        'authDomain' in configJson ||
        'blockingFunctions' in configJson);
    if (!hasAuthConfigShape) {
      throw new EmulatorBlockedError(
        'auth',
        `Layanan pada ${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT} tidak teridentifikasi sebagai Firebase Auth Emulator (skema /config tidak cocok).`
      );
    }

    const lookupUrl = `http://${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT}/identitytoolkit.googleapis.com/v1/accounts:lookup?key=demo-api-key-for-emulator`;
    try {
      const resp2 = await fetchWithStrictTimeout(
        lookupUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        timeoutMs
      );
      const body2: any = await resp2.json();
      const validIdentityToolkitResp =
        body2 &&
        typeof body2 === 'object' &&
        ((body2.error && typeof body2.error.code === 'number' && typeof body2.error.message === 'string') ||
          Array.isArray(body2.users));
      if (!validIdentityToolkitResp) {
        throw new EmulatorBlockedError(
          'auth',
          `Endpoint Identity Toolkit pada ${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT} tidak valid.`
        );
      }
    } catch (err: any) {
      if (isEmulatorBlockedError(err)) throw err;
      throw new EmulatorBlockedError(
        'auth',
        `Probe Identity Toolkit Auth Emulator gagal: ${err?.message || err}`
      );
    }

    authVerified = true;
  }

  if (requireFirestore) {
    const rootUrl = `http://${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT}/`;
    try {
      const resp = await fetchWithStrictTimeout(rootUrl, { method: 'GET' }, timeoutMs);
      const text = (await resp.text()).trim();
      if (resp.status !== 200 || !text.includes('Ok')) {
        throw new EmulatorBlockedError(
          'firestore',
          `Firestore Emulator ${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT} root probe tidak mengembalikan "Ok" (HTTP ${resp.status}).`
        );
      }
    } catch (err: any) {
      if (isEmulatorBlockedError(err)) throw err;
      throw new EmulatorBlockedError(
        'firestore',
        `Firestore Emulator ${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT} tidak terjangkau atau timeout (${timeoutMs}ms): ${err?.message || err}`
      );
    }

    const docProbeUrl =
      `http://${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT}` +
      `/v1/projects/${EMULATOR_PROJECT_ID}/databases/(default)/documents/r07_identity_probe/nonexistent_probe_doc`;
    try {
      const resp2 = await fetchWithStrictTimeout(
        docProbeUrl,
        {
          method: 'GET',
          headers: { Authorization: 'Bearer owner' },
        },
        timeoutMs
      );
      const body2: any = await resp2.json();
      const validFirestoreRestError =
        resp2.status === 404 &&
        body2 &&
        typeof body2 === 'object' &&
        body2.error &&
        body2.error.status === 'NOT_FOUND';
      if (!validFirestoreRestError) {
        throw new EmulatorBlockedError(
          'firestore',
          `Layanan pada ${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT} tidak mengembalikan kontrak Firestore REST v1 NOT_FOUND (HTTP ${resp2.status}).`
        );
      }
    } catch (err: any) {
      if (isEmulatorBlockedError(err)) throw err;
      throw new EmulatorBlockedError(
        'firestore',
        `Probe kontrak Firestore REST v1 gagal: ${err?.message || err}`
      );
    }

    firestoreVerified = true;
  }

  return { authVerified, firestoreVerified };
}

/**
 * Lazy loader Firebase Admin SDK (ZERO static runtime import sebelum preflight lulus)
 */
interface LoadedFirebaseAdminModules {
  initializeApp: typeof import('firebase-admin/app').initializeApp;
  getApps: typeof import('firebase-admin/app').getApps;
  getAuth: typeof import('firebase-admin/auth').getAuth;
  getFirestore: typeof import('firebase-admin/firestore').getFirestore;
}

const lazyRequire = createRequire(import.meta.url);
let loadedAdminModules: LoadedFirebaseAdminModules | null = null;
let adminAppInstance: App | null = null;
let adminAuthInstance: Auth | null = null;
let adminDbInstance: Firestore | null = null;

export function isTrustedAdminSdkLoaded(): boolean {
  return loadedAdminModules !== null || adminAppInstance !== null;
}

function loadFirebaseAdminModules(): LoadedFirebaseAdminModules {
  assertTrustedBackendIsolationGuard();
  if (!loadedAdminModules) {
    const appMod = lazyRequire('firebase-admin/app') as typeof import('firebase-admin/app');
    const authMod = lazyRequire('firebase-admin/auth') as typeof import('firebase-admin/auth');
    const fsMod = lazyRequire('firebase-admin/firestore') as typeof import('firebase-admin/firestore');
    loadedAdminModules = {
      initializeApp: appMod.initializeApp,
      getApps: appMod.getApps,
      getAuth: authMod.getAuth,
      getFirestore: fsMod.getFirestore,
    };
  }
  return loadedAdminModules;
}

export function getTrustedAdminInstance(): {
  app: App;
  auth: Auth;
  db: Firestore;
} {
  assertTrustedBackendIsolationGuard();
  const { initializeApp, getApps, getAuth, getFirestore } = loadFirebaseAdminModules();

  if (!adminAppInstance) {
    const apps = getApps();
    const existing = apps.find(a => a.name === 'bfa-trusted-backend-simulator');
    if (existing) {
      adminAppInstance = existing;
    } else {
      adminAppInstance = initializeApp(
        { projectId: EMULATOR_PROJECT_ID },
        'bfa-trusted-backend-simulator'
      );
    }
    adminAuthInstance = getAuth(adminAppInstance);
    adminDbInstance = getFirestore(adminAppInstance);
  }

  return {
    app: adminAppInstance,
    auth: adminAuthInstance!,
    db: adminDbInstance!,
  };
}

// In-memory rate limiting map for password resets (per studentId: timestamps[])
const passwordResetAttempts = new Map<string, number[]>();
const RESET_RATE_LIMIT_WINDOW_MS = 60000; // 1 menit
const MAX_RESETS_PER_WINDOW = 3;

/**
 * 1. APPROVE STUDENT AND PROVISION AUTH (SIMULATOR)
 * Menyetujui pendaftaran siswa, memvalidasi isolasi keluarga, membuat akun Auth jika belum ada,
 * dan memasukkan item ke antrean aktivasi sintetis tanpa mengekspos kata sandi.
 */
export async function approveStudentAndProvisionAuth(
  adminContext: AdminContext,
  params: ApprovalParams
): Promise<ApprovalResult> {
  assertTrustedBackendIsolationGuard();

  // 1. Validasi Hak Akses Admin
  if (!adminContext || adminContext.role !== 'admin') {
    throw new Error(`[FORBIDDEN_NOT_ADMIN] Operasi persetujuan hanya diizinkan untuk peran admin terverifikasi.`);
  }

  const { studentId, registrationId, simulatePartialFailure } = params;
  if (!studentId || !registrationId) {
    throw new Error(`[INVALID_ARGUMENTS] studentId dan registrationId wajib disertakan.`);
  }

  const { auth, db } = getTrustedAdminInstance();

  // 2. Baca Dokumen Registrasi
  const regRef = db.collection('registrations').doc(registrationId);
  const regSnap = await regRef.get();
  if (!regSnap.exists) {
    throw new Error(`[REGISTRATION_NOT_FOUND] Dokumen pendaftaran "${registrationId}" tidak ditemukan.`);
  }

  const regData = regSnap.data() as RegistrationRecord;

  // 3. Validasi Status Registrasi
  if (regData.status === 'rejected') {
    throw new Error(`[REGISTRATION_REJECTED] Pendaftaran siswa telah ditolak dan tidak dapat disetujui.`);
  }

  // Idempotency: Jika sudah berstatus approved dan student sudah ada authUid
  if (regData.status === 'approved') {
    const studentRef = db.collection('students').doc(studentId);
    const studentSnap = await studentRef.get();
    if (studentSnap.exists && studentSnap.data()?.authUid) {
      return {
        success: true,
        status: 'ALREADY_APPROVED',
        studentId,
        authUid: studentSnap.data()?.authUid,
        isNewAccount: false,
        activationQueued: false,
        message: `Pendaftaran ${studentId} sudah disetujui sebelumnya (idempoten).`,
      };
    }
  }

  // 4. Isolasi Keluarga: Tentukan parentId yang valid
  // PENTING: Jangan menganggap nomor WhatsApp sama membuktikan hubungan keluarga tanpa verifikasi parentId/familyId.
  const parentId = regData.parentId || `parent_${regData.parentPhone.replace(/\D/g, '')}_${regData.familyId || 'fam1'}`;
  const parentEmail = `syn_parent_${parentId.toLowerCase()}@local.test`;

  // 5. Temukan atau Buat Akun Auth untuk Orang Tua
  let parentAuthUser: UserRecord;
  let isNewAccount = false;

  try {
    parentAuthUser = await auth.getUserByEmail(parentEmail);
  } catch (err: any) {
    if (err.code === 'auth/user-not-found') {
      // Buat akun baru sintetis untuk orang tua (tangani TOCTOU race jika panggilan paralel lebih dulu membuat akun)
      try {
        parentAuthUser = await auth.createUser({
          email: parentEmail,
          displayName: regData.parentName,
          emailVerified: true,
        });
        isNewAccount = true;
      } catch (createErr: any) {
        if (createErr?.code === 'auth/email-already-exists') {
          parentAuthUser = await auth.getUserByEmail(parentEmail);
          isNewAccount = false;
        } else {
          throw createErr;
        }
      }
    } else {
      throw err;
    }
  }

  // 6. Perbarui Custom Claims dengan relasi studentIds yang aman
  const existingClaims = (parentAuthUser.customClaims || {}) as Record<string, any>;
  const currentStudentIds: string[] = Array.isArray(existingClaims.studentIds) ? existingClaims.studentIds : [];
  if (!currentStudentIds.includes(studentId)) {
    currentStudentIds.push(studentId);
  }

  await auth.setCustomUserClaims(parentAuthUser.uid, {
    ...existingClaims,
    role: 'parent',
    parentId,
    studentIds: currentStudentIds,
    phone: regData.parentPhone,
  });

  // 7. Penanganan Kegagalan Parsial (Simulasi Error)
  if (simulatePartialFailure) {
    return {
      success: false,
      status: 'PARTIAL_FAILURE_AUTH_CREATED_FIRESTORE_PENDING',
      studentId,
      authUid: parentAuthUser.uid,
      isNewAccount,
      activationQueued: false,
      message: `Kegagalan parsial: Akun Auth telah dibuat (${parentAuthUser.uid}), namun sinkronisasi Firestore tertunda.`,
      recoveryNeeded: true,
    };
  }

  // 8. Tulis Dokumen Siswa dan Perbarui Status Registrasi di Firestore
  const studentRef = db.collection('students').doc(studentId);
  const now = Date.now();

  const batch = db.batch();
  batch.set(studentRef, {
    id: studentId,
    name: regData.studentName,
    authUid: parentAuthUser.uid,
    parentId,
    familyId: regData.familyId || null,
    phone: regData.parentPhone,
    status: 'aktif',
    createdAt: regData.submittedAt || now,
    updatedAt: now,
  }, { merge: true });

  batch.update(regRef, {
    status: 'approved',
    approvedBy: adminContext.uid,
    approvedAt: now,
    authUid: parentAuthUser.uid,
  });

  // 9. Antrean Aktivasi Sintetis (Tanpa Menyimpan Kata Sandi/Rahasia)
  const queueRef = db.collection('activationQueue').doc(`act_${studentId}_${now}`);
  batch.set(queueRef, {
    queueId: `act_${studentId}_${now}`,
    type: 'account_activation',
    studentId,
    parentId,
    parentEmail,
    status: 'ready_to_send',
    createdAt: now,
    processed: false,
  });

  await batch.commit();

  return {
    success: true,
    status: 'SUCCESS_PROVISIONED',
    studentId,
    authUid: parentAuthUser.uid,
    isNewAccount,
    activationQueued: true,
    message: `Siswa ${studentId} berhasil disetujui dan akun Auth terhubung.`,
  };
}

/**
 * RECOVERY HELPER UNTUK KEGAGALAN PARSIAL
 * Menyelesaikan sinkronisasi dokumen siswa yang tertunda tanpa membuat akun Auth baru.
 */
export async function repairPartialApproval(
  adminContext: AdminContext,
  studentId: string,
  registrationId: string,
  authUid: string
): Promise<ApprovalResult> {
  assertTrustedBackendIsolationGuard();

  if (!adminContext || adminContext.role !== 'admin') {
    throw new Error(`[FORBIDDEN_NOT_ADMIN] Operasi pemulihan hanya diizinkan untuk admin.`);
  }

  const { db } = getTrustedAdminInstance();
  const regRef = db.collection('registrations').doc(registrationId);
  const studentRef = db.collection('students').doc(studentId);

  const regSnap = await regRef.get();
  if (!regSnap.exists) {
    throw new Error(`[REGISTRATION_NOT_FOUND] Dokumen pendaftaran "${registrationId}" tidak ditemukan.`);
  }
  const regData = regSnap.data() as RegistrationRecord;
  const now = Date.now();

  const batch = db.batch();
  batch.set(studentRef, {
    id: studentId,
    name: regData.studentName,
    authUid,
    parentId: regData.parentId || `parent_${studentId}`,
    status: 'aktif',
    updatedAt: now,
  }, { merge: true });

  batch.update(regRef, {
    status: 'approved',
    approvedBy: adminContext.uid,
    approvedAt: now,
    authUid,
  });

  const queueRef = db.collection('activationQueue').doc(`act_${studentId}_repaired_${now}`);
  batch.set(queueRef, {
    queueId: `act_${studentId}_repaired_${now}`,
    type: 'account_activation_repaired',
    studentId,
    authUid,
    status: 'ready_to_send',
    createdAt: now,
    processed: false,
  });

  await batch.commit();

  return {
    success: true,
    status: 'SUCCESS_PROVISIONED',
    studentId,
    authUid,
    isNewAccount: false,
    activationQueued: true,
    message: `Pemulihan kegagalan parsial untuk siswa ${studentId} berhasil diselesaikan.`,
  };
}

/**
 * 2. RESET STUDENT PASSWORD BY ADMIN (SIMULATOR)
 * Mereset password akun siswa secara aman:
 * - Otorisasi admin ketat
 * - Rate limiting
 * - Memperbarui Auth langsung tanpa menyimpan password baru di Firestore/log
 * - Mengantrekan notifikasi sintetis
 */
export async function resetStudentPasswordByAdmin(
  adminContext: AdminContext,
  params: ResetPasswordParams
): Promise<ResetPasswordResult> {
  assertTrustedBackendIsolationGuard();

  // 1. Validasi Admin
  if (!adminContext || adminContext.role !== 'admin') {
    throw new Error(`[FORBIDDEN_NOT_ADMIN] Reset sandi hanya diizinkan untuk peran admin.`);
  }

  const { studentId, simulateRateLimit } = params;
  if (!studentId) {
    throw new Error(`[INVALID_ARGUMENTS] studentId wajib disertakan.`);
  }

  // 2. Rate Limiting Check
  const now = Date.now();
  const attempts = passwordResetAttempts.get(studentId) || [];
  const recentAttempts = attempts.filter(t => (now - t) < RESET_RATE_LIMIT_WINDOW_MS);

  if (simulateRateLimit || recentAttempts.length >= MAX_RESETS_PER_WINDOW) {
    throw new Error(
      `[RATE_LIMIT_EXCEEDED] Batas frekuensi reset kata sandi tercapai untuk siswa ${studentId}. Coba lagi nanti.`
    );
  }

  recentAttempts.push(now);
  passwordResetAttempts.set(studentId, recentAttempts);

  const { auth, db } = getTrustedAdminInstance();

  // 3. Cari Siswa di Firestore
  const studentRef = db.collection('students').doc(studentId);
  const studentSnap = await studentRef.get();
  if (!studentSnap.exists) {
    throw new Error(`[STUDENT_NOT_FOUND] Siswa dengan ID "${studentId}" tidak ditemukan.`);
  }

  const studentData = studentSnap.data() as StudentRecord;
  if (!studentData.authUid) {
    throw new Error(`[STUDENT_AUTH_NOT_PROVISIONED] Siswa "${studentId}" belum memiliki akun Firebase Auth terhubung.`);
  }

  // 4. Perbarui Password di Firebase Auth Langsung
  // Buat kata sandi sintetis yang aman
  const tempSyntheticPassword = `SynTempPass!2026_${Math.random().toString(36).slice(2, 10)}`;
  await auth.updateUser(studentData.authUid, {
    password: tempSyntheticPassword,
  });

  // 5. Antrekan Notifikasi Reset Sintetis (DILARANG MENYIMPAN SANDI DI FIRESTORE ATAU LOG)
  const queueRef = db.collection('activationQueue').doc(`reset_${studentId}_${now}`);
  await queueRef.set({
    queueId: `reset_${studentId}_${now}`,
    type: 'password_reset',
    studentId,
    authUid: studentData.authUid,
    status: 'queued',
    createdAt: now,
    processed: false,
    // CATATAN KEAMANAN: Kata sandi TIDAK PERNAH disimpan di dokumen ini.
  });

  return {
    success: true,
    studentId,
    authUid: studentData.authUid,
    resetQueued: true,
    message: `Kata sandi akun siswa ${studentId} berhasil direset dan event notifikasi diantrekan secara aman.`,
  };
}

/**
 * PEMBERSIHAN DATA SINTETIS BERLAPIS (ISOLATED CLEANUP)
 * Menghapus HANYA data dan akun Auth yang dibuat oleh runner pengujian ini.
 */
export async function cleanupSyntheticBackendData(
  createdStudentIds: string[],
  createdRegistrationIds: string[],
  createdAuthUids: string[]
): Promise<{
  deletedStudents: number;
  deletedRegistrations: number;
  deletedAuthUsers: number;
  remainingAuthUsersCount: number;
  cleanupErrors: string[];
}> {
  assertTrustedBackendIsolationGuard();
  const { auth, db } = getTrustedAdminInstance();

  let deletedStudents = 0;
  let deletedRegistrations = 0;
  let deletedAuthUsers = 0;
  const cleanupErrors: string[] = [];

  // 1. Hapus Dokumen Siswa Sintetis
  for (const sId of createdStudentIds) {
    try {
      await db.collection('students').doc(sId).delete();
      deletedStudents++;
    } catch (err: any) {
      cleanupErrors.push(`students/${sId}: ${err?.message || String(err)}`);
    }
  }

  // 2. Hapus Dokumen Registrasi Sintetis
  for (const rId of createdRegistrationIds) {
    try {
      await db.collection('registrations').doc(rId).delete();
      deletedRegistrations++;
    } catch (err: any) {
      cleanupErrors.push(`registrations/${rId}: ${err?.message || String(err)}`);
    }
  }

  // 3. Hapus Dokumen Antrean Aktivasi Sintetis untuk Siswa yang Dibuat
  for (const sId of createdStudentIds) {
    try {
      const qSnaps = await db.collection('activationQueue').where('studentId', '==', sId).get();
      for (const doc of qSnaps.docs) {
        await doc.ref.delete();
      }
    } catch (err: any) {
      cleanupErrors.push(`activationQueue[studentId=${sId}]: ${err?.message || String(err)}`);
    }
  }

  // 4. Hapus Akun Auth Sintetis
  const uniqueUids = Array.from(new Set(createdAuthUids));
  for (const uid of uniqueUids) {
    try {
      await auth.deleteUser(uid);
      deletedAuthUsers++;
    } catch (err: any) {
      if (err?.code !== 'auth/user-not-found') {
        cleanupErrors.push(`auth/${uid}: ${err?.message || String(err)}`);
      }
    }
  }

  // 5. Audit Jumlah Akun Auth Tersisa pada Emulator
  let remainingAuthUsersCount = 0;
  try {
    const listRes = await auth.listUsers(100);
    remainingAuthUsersCount = listRes.users.length;
  } catch (err: any) {
    console.error('[cleanupSyntheticBackendData] Gagal mengaudit sisa akun:', err);
    cleanupErrors.push(`auth/listUsers: ${err?.message || String(err)}`);
  }

  return {
    deletedStudents,
    deletedRegistrations,
    deletedAuthUsers,
    remainingAuthUsersCount,
    cleanupErrors,
  };
}
