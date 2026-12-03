/**
 * BFA HUB — FIRESTORE BACKEND STORE
 * Mode: KEYLESS-WIF · ZERO-TRUST · FIREBASE ADMIN SDK · STRICT TARGET ISOLATION
 * 
 * Lapisan repository nyata menggunakan Firebase Admin SDK untuk menghubungkan
 * backend ke Firestore named database yang terverifikasi.
 */

import { getFirestore, Firestore, Transaction, FieldValue } from 'firebase-admin/firestore';
import { initFirebaseAdmin, getWifGoogleAuthForProject, EMULATOR_PROJECT_ID } from './firebaseAdminInit.js';
import {
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  LEGACY_SERVICE_ACCOUNT_EMAIL,
  LOCKED_PRODUCTION_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DATABASE_ID,
  PRODUCTION_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_OIDC_ISSUER,
  PRODUCTION_OIDC_AUDIENCE,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
  assertValidDestinationWifTarget,
  assertValidSourceLegacyTarget,
} from './vercelWifService.js';
import type { VercelOidcValidationPolicy } from './keylessWifSigner.js';
import {
  BackendDataStore,
  AttendanceActorContext,
  AttendancePayload,
  AttendanceTransactionResult,
  DeleteAttendanceTransactionResult,
  SaveDocOptions,
  CancelPaymentPayload,
  CancelPaymentResult,
  ProcessPaymentPayload,
  ApproveVerificationPayload,
  RejectVerificationPayload,
  StudentSecurityProfile,
  createRegistrationDisabledError,
  evaluateCoachAttendanceAuthorization,
  getTodayWibDate,
  validateUniquePvrInvoiceIds,
} from './trustedBackendService.js';
import {
  Student,
  StudentReport,
  Invoice,
  Attendance,
  CashMutation,
  PaymentVerificationRequest,
  RegistrationStatus,
  TrainingSchedule,
} from '../types.js';
import { Coach } from '../types/coach.js';
import { InvoicePayment } from '../types/finance.js';
import { hashPasswordAsync, isPasswordHash } from './passwordHash.js';
import { hashPhoneForIndex } from './loginRateLimiter.js';
import { normalizePhoneNumber, buildLegacyPhoneQueryVariants } from '../utils/phoneUtils.js';
import { stripStudentSecretFieldsForPublicDoc } from '../utils/piiSanitizer.js';

function stripUndefined<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) {
    return obj.map((v) => stripUndefined(v)) as unknown as T;
  }
  if (typeof obj === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj as Record<string, any>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return obj;
}

export const EMULATOR_DATABASE_ID = '(default)';
export const STUDENT_COUNTER_FLOOR_SEQUENCE = 83;

export function getFloorSequenceForStore(store?: any): number {
  const pId = store?.projectId;
  return pId === PRODUCTION_PROJECT_ID ? 0 : STUDENT_COUNTER_FLOOR_SEQUENCE;
}

function parsePositiveIntegerCounter(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
    return 0;
  }
  return raw;
}

/**
 * Menghitung high-water mark counter siswa secara konsisten dan monoton naik.
 * Selalu mempertimbangkan floor minimum 83, field `value`, field `lastSequence`,
 * dan (opsional) sequence dokumen siswa tertinggi yang ada.
 */
export function resolveEffectiveStudentCounterSequence(
  counterData?: Record<string, any> | null,
  maxStudentDocSequence: number = 0,
  floorSequence: number = STUDENT_COUNTER_FLOOR_SEQUENCE
): number {
  const rawValue = parsePositiveIntegerCounter(counterData?.value);
  const rawLastSequence = parsePositiveIntegerCounter(counterData?.lastSequence);
  const validMaxDocSeq = parsePositiveIntegerCounter(maxStudentDocSequence);
  return Math.max(floorSequence, rawValue, rawLastSequence, validMaxDocSeq);
}

export {
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  LOCKED_PRODUCTION_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_DATABASE_ID,
  EMULATOR_PROJECT_ID,
};

export function assertProductionLockGuard(
  targetProject: string,
  options?: { allowProductionWifTarget?: boolean }
): void {
  const allowProd = Boolean(options?.allowProductionWifTarget);
  const env = process.env;
  const configuredProject =
    env.GCLOUD_PROJECT ||
    env.FIREBASE_PROJECT ||
    env.FIREBASE_PROJECT_ID ||
    env.VITE_FIREBASE_PROJECT_ID;

  if (!allowProd) {
    if (targetProject === LOCKED_PRODUCTION_PROJECT_ID || configuredProject === LOCKED_PRODUCTION_PROJECT_ID) {
      throw new Error(
        `[Firestore Store Guard] FATAL: Proyek produksi "${LOCKED_PRODUCTION_PROJECT_ID}" dikunci (PRODUCTION LOCK)! Akses dilarang keras.`
      );
    }
    return;
  }

  // Mode Production opt-in: larang keras fallback ke Legacy maupun Emulator
  if (targetProject !== PRODUCTION_PROJECT_ID) {
    throw new Error(
      `[Firestore Store Guard] FATAL: Mode Production opt-in: target "${targetProject}" DITOLAK sebagai destination Production; wajib "${PRODUCTION_PROJECT_ID}" (fallback ke Legacy dilarang).`
    );
  }
}

// Alias kompatibilitas untuk pengujian isolasi
export const assertStagingIsolationGuard = assertProductionLockGuard;

/**
 * Guard eksplisit memastikan pasangan Source (future-wonder-jwh4c / e02f4d35)
 * dan Destination (bfa-hub-production-2026 / e02d4f35) tidak pernah tertukar.
 */
export function assertDatabaseTargetPairNotSwapped(params: {
  sourceProjectId: string;
  sourceDatabaseId: string;
  destinationProjectId: string;
  destinationDatabaseId: string;
  destinationServiceAccountEmail?: string;
  destinationWifProviderResourceName?: string;
}): void {
  assertValidSourceLegacyTarget({
    projectId: params.sourceProjectId,
    databaseId: params.sourceDatabaseId,
  });
  assertValidDestinationWifTarget({
    projectId: params.destinationProjectId,
    databaseId: params.destinationDatabaseId,
    serviceAccountEmail: params.destinationServiceAccountEmail,
    wifProviderResourceName: params.destinationWifProviderResourceName,
  });
}

export interface FirestoreBackendStoreOptions {
  allowProductionWifTarget?: boolean;
  databaseId?: string;
  serviceAccountId?: string;
  wifProviderResourceName?: string;
  oidcIssuer?: string;
  oidcAudience?: string;
  expectedSubject?: string;
  oidcValidationPolicy?: VercelOidcValidationPolicy;
}

const verifiedFirestoreStoreInstances = new WeakSet<FirestoreBackendStore>();

/**
 * Memverifikasi bahwa objek store benar-benar merupakan instance `FirestoreBackendStore`
 * yang selesai dikonstruksi melalui constructor resmi (bukan mock/Proxy/Object.create).
 */
export function isVerifiedFirestoreBackendStore(
  candidate: unknown
): candidate is FirestoreBackendStore {
  return (
    candidate instanceof FirestoreBackendStore &&
    verifiedFirestoreStoreInstances.has(candidate)
  );
}

export class FirestoreBackendStore implements BackendDataStore {
  public readonly projectId: string;
  public readonly databaseId: string;
  private db: Firestore;

  constructor(projectId: string = LEGACY_PROJECT_ID, options: FirestoreBackendStoreOptions = {}) {
    const allowProductionWifTarget = Boolean(options.allowProductionWifTarget);

    assertProductionLockGuard(projectId, { allowProductionWifTarget });

    if (
      projectId !== LEGACY_PROJECT_ID &&
      projectId !== EMULATOR_PROJECT_ID &&
      !(allowProductionWifTarget && projectId === PRODUCTION_PROJECT_ID)
    ) {
      throw new Error(
        `[Firestore Store] FATAL: Project ID "${projectId}" tidak diizinkan. Target sah hanya "${LEGACY_PROJECT_ID}" atau "${EMULATOR_PROJECT_ID}".`
      );
    }

    this.projectId = projectId;
    let resolvedProdWifProvider: string | undefined;
    let resolvedProdServiceAccount: string | undefined;
    let resolvedProdExpectedSub: string | undefined;
    let resolvedProdOidcIssuer: string | undefined;
    let resolvedProdOidcAudience: string | undefined;

    if (projectId === PRODUCTION_PROJECT_ID && allowProductionWifTarget) {
      const hasEmulatorEnv = Boolean(
        process.env.FIRESTORE_EMULATOR_HOST ||
        process.env.FIREBASE_AUTH_EMULATOR_HOST ||
        process.env.VITE_USE_EMULATOR === 'true' ||
        process.env.VITE_DEV_TARGET === 'emulator' ||
        process.env.VITE_FIREBASE_ENV === 'emulator'
      );
      if (hasEmulatorEnv) {
        throw new Error(
          '[Firestore Store] FATAL: Environment emulator (VITE_USE_EMULATOR / VITE_DEV_TARGET / VITE_FIREBASE_ENV=emulator / FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST) ditolak keras pada mode Production.'
        );
      }

      if (process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined) {
        const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
        if (vercelEnv !== 'production') {
          throw new Error(
            `[Firestore Store] FATAL: Production opt-in pada Vercel hanya diizinkan saat VERCEL_ENV="production" (diterima: "${vercelEnv || '<kosong>'}").`
          );
        }
      }

      // ZERO silent fallback ke konstanta Production: seluruh identitas Production wajib eksplisit
      const explicitDbId = (
        options.databaseId !== undefined ? options.databaseId : (process.env.FIRESTORE_DATABASE_ID ?? '')
      ).trim();
      if (!explicitDbId) {
        throw new Error(
          `[Firestore Store] FATAL: FIRESTORE_DATABASE_ID wajib disetel secara eksplisit pada mode Production ("${PRODUCTION_DATABASE_ID}"). Fallback konstanta ditolak.`
        );
      }
      this.databaseId = explicitDbId;

      const explicitSaEmail = (
        options.serviceAccountId !== undefined
          ? options.serviceAccountId
          : (
              process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ??
              process.env.FIREBASE_SERVICE_ACCOUNT_ID ??
              process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ??
              ''
            )
      ).trim();
      if (!explicitSaEmail) {
        throw new Error(
          `[Firestore Store] FATAL: FIREBASE_SERVICE_ACCOUNT_EMAIL wajib disetel secara eksplisit pada mode Production ("${PRODUCTION_SERVICE_ACCOUNT_EMAIL}"). Fallback konstanta ditolak.`
        );
      }

      const explicitWifProvider = (
        options.wifProviderResourceName !== undefined
          ? options.wifProviderResourceName
          : (process.env.GCP_WORKLOAD_IDENTITY_PROVIDER ?? '')
      ).trim();
      if (!explicitWifProvider) {
        throw new Error(
          '[Firestore Store] FATAL: GCP_WORKLOAD_IDENTITY_PROVIDER wajib disetel secara eksplisit pada mode Production.'
        );
      }

      const explicitExpectedSub = (
        options.expectedSubject !== undefined
          ? options.expectedSubject
          : (process.env.VERCEL_OIDC_EXPECTED_SUB ?? '')
      ).trim();
      if (!explicitExpectedSub) {
        throw new Error(
          `[Firestore Store] FATAL: VERCEL_OIDC_EXPECTED_SUB wajib disetel secara eksplisit pada mode Production ("${PRODUCTION_OIDC_EXPECTED_SUBJECT}"). Fallback konstanta ditolak.`
        );
      }

      const explicitOidcIssuer = (
        options.oidcIssuer !== undefined ? options.oidcIssuer : (process.env.VERCEL_OIDC_ISSUER ?? '')
      ).trim();
      if (explicitOidcIssuer !== PRODUCTION_OIDC_ISSUER) {
        throw new Error(
          `[Firestore Store] FATAL: VERCEL_OIDC_ISSUER wajib disetel eksplisit ke "${PRODUCTION_OIDC_ISSUER}" (diterima: "${explicitOidcIssuer || '<kosong>'}").`
        );
      }

      const explicitOidcAudience = (
        options.oidcAudience !== undefined ? options.oidcAudience : (process.env.VERCEL_OIDC_AUDIENCE ?? '')
      ).trim();
      if (explicitOidcAudience !== PRODUCTION_OIDC_AUDIENCE) {
        throw new Error(
          `[Firestore Store] FATAL: VERCEL_OIDC_AUDIENCE wajib disetel eksplisit ke "${PRODUCTION_OIDC_AUDIENCE}" (diterima: "${explicitOidcAudience || '<kosong>'}").`
        );
      }

      assertValidDestinationWifTarget({
        projectId: this.projectId,
        databaseId: this.databaseId,
        serviceAccountEmail: explicitSaEmail,
        wifProviderResourceName: explicitWifProvider,
        expectedSubject: explicitExpectedSub,
      });

      resolvedProdWifProvider = explicitWifProvider;
      resolvedProdServiceAccount = explicitSaEmail;
      resolvedProdExpectedSub = explicitExpectedSub;
      resolvedProdOidcIssuer = explicitOidcIssuer;
      resolvedProdOidcAudience = explicitOidcAudience;
    } else if (projectId === LEGACY_PROJECT_ID) {
      this.databaseId = options.databaseId || LEGACY_DATABASE_ID;
      assertValidSourceLegacyTarget({
        projectId: this.projectId,
        databaseId: this.databaseId,
      });
    } else {
      this.databaseId = EMULATOR_DATABASE_ID;
    }

    if ((projectId === LEGACY_PROJECT_ID || projectId === PRODUCTION_PROJECT_ID) && (!this.databaseId || this.databaseId === '(default)')) {
      throw new Error('[Firestore Store] FATAL: Cloud project wajib menggunakan named database ID (bukan "(default)").');
    }

    const serviceAccountId =
      projectId === PRODUCTION_PROJECT_ID && allowProductionWifTarget
        ? resolvedProdServiceAccount
        : projectId === LEGACY_PROJECT_ID
          ? (
              options.serviceAccountId ||
              process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
              process.env.FIREBASE_SERVICE_ACCOUNT_ID ||
              process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ||
              LEGACY_SERVICE_ACCOUNT_EMAIL
            )
          : undefined;

    // 1. Inisialisasi Firebase Admin App (validasi keyless & WIF dilakukan sebelum initializeApp)
    const adminApp = initFirebaseAdmin({
      projectId,
      serviceAccountId,
      requireKeylessWif: allowProductionWifTarget ? true : undefined,
      allowProductionWifTarget,
      wifProviderResourceName: allowProductionWifTarget ? resolvedProdWifProvider : options.wifProviderResourceName,
      oidcIssuer: allowProductionWifTarget ? resolvedProdOidcIssuer : options.oidcIssuer,
      oidcAudience: allowProductionWifTarget ? resolvedProdOidcAudience : options.oidcAudience,
      expectedSubject: allowProductionWifTarget ? resolvedProdExpectedSub : options.expectedSubject,
      oidcValidationPolicy: options.oidcValidationPolicy,
    });

    // 2. Wajib memilih named database secara eksplisit (tanpa silent fallback ke "(default)")
    this.db =
      projectId === EMULATOR_PROJECT_ID
        ? getFirestore(adminApp)
        : getFirestore(adminApp, this.databaseId);

    // 3. Pada runtime Vercel / WIF / Production, hubungkan transport Firestore ke ExternalAccountClient WIF
    if (projectId !== EMULATOR_PROJECT_ID && (allowProductionWifTarget || !process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
      const wifAuth = getWifGoogleAuthForProject(projectId, serviceAccountId, {
        requireKeylessWif: allowProductionWifTarget ? true : undefined,
        allowProductionWifTarget,
        wifProviderResourceName: allowProductionWifTarget ? resolvedProdWifProvider : options.wifProviderResourceName,
        oidcIssuer: allowProductionWifTarget ? resolvedProdOidcIssuer : options.oidcIssuer,
        oidcAudience: allowProductionWifTarget ? resolvedProdOidcAudience : options.oidcAudience,
        expectedSubject: allowProductionWifTarget ? resolvedProdExpectedSub : options.expectedSubject,
        oidcValidationPolicy: options.oidcValidationPolicy,
      });
      if (allowProductionWifTarget && !wifAuth) {
        throw new Error('[Firestore Store] FATAL: Keyless WIF GoogleAuth wajib tersedia pada mode Production.');
      }
      if (wifAuth) {
        try {
          this.db.settings({ auth: wifAuth as any });
        } catch (settingsErr: any) {
          const existingAuth = (this.db as any)?._settings?.auth;
          if (!existingAuth) {
            throw new Error(
              `[Firestore Store] FATAL: Instance Firestore sudah terbeku tanpa WIF auth; menolak fallback ADC (${settingsErr?.message || settingsErr}).`
            );
          }
        }
      }
    }

    verifiedFirestoreStoreInstances.add(this);
  }

  private isRegistrationEnabled(): boolean {
    return process.env.BFA_ENABLE_STUDENT_REGISTRATION === 'true';
  }

  private getFloorSequence(): number {
    return getFloorSequenceForStore(this);
  }

  async getStudentCounter(): Promise<number> {
    const counterDocRef = this.db.collection('system').doc('student_counter');
    const snap = await counterDocRef.get();
    const floor = getFloorSequenceForStore(this);
    if (!snap.exists) {
      return floor === 1 ? 0 : floor; // Baseline default 0 for Fresh Production (yielding BFA-001) or 83 for Legacy
    }
    return resolveEffectiveStudentCounterSequence(snap.data() as Record<string, any>, 0, floor);
  }

  async setStudentCounter(nextSeq: number): Promise<void> {
    if (!this.isRegistrationEnabled()) {
      throw createRegistrationDisabledError(
        'Pembaruan counter siswa dikunci sementara (REGISTRATION_DISABLED).'
      );
    }
    if (typeof nextSeq !== 'number' || !Number.isFinite(nextSeq) || !Number.isInteger(nextSeq)) {
      const err: any = new Error(
        `[Student Counter Guard] INVALID_COUNTER_VALUE: Nilai counter siswa tidak valid (${String(nextSeq)}).`
      );
      err.code = 'INVALID_COUNTER_VALUE';
      err.statusCode = 400;
      throw err;
    }

    const floor = getFloorSequenceForStore(this);
    const counterDocRef = this.db.collection('system').doc('student_counter');
    await this.db.runTransaction(async (transaction: Transaction) => {
      const snap = await transaction.get(counterDocRef);
      const currentEffective = resolveEffectiveStudentCounterSequence(
        snap.exists ? (snap.data() as Record<string, any>) : null,
        0,
        floor
      );

      if (nextSeq < floor || nextSeq < currentEffective) {
        const err: any = new Error(
          `[Student Counter Guard] COUNTER_REGRESSION_BLOCKED: Nilai counter baru (${nextSeq}) tidak boleh turun di bawah floor (${floor}) atau nilai efektif tersimpan (${currentEffective}).`
        );
        err.code = 'COUNTER_REGRESSION_BLOCKED';
        err.statusCode = 409;
        throw err;
      }

      transaction.set(
        counterDocRef,
        {
          value: nextSeq,
          lastSequence: nextSeq,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
    });
  }

  async getStudent(id: string): Promise<Student | null> {
    const docRef = this.db.collection('students').doc(id);
    const snap = await docRef.get();
    return snap.exists ? (snap.data() as Student) : null;
  }

  async saveStudent(student: Student, options?: SaveDocOptions): Promise<void> {
    const docRef = this.db.collection('students').doc(student.id);
    if (!this.isRegistrationEnabled()) {
      const existingSnap = await docRef.get();
      if (!existingSnap.exists) {
        throw createRegistrationDisabledError(
          'Pembuatan dokumen siswa baru dikunci sementara (REGISTRATION_DISABLED).'
        );
      }
    }
    const payload: Record<string, any> = stripUndefined({ ...student });
    if (options?.deleteFields && options.deleteFields.length > 0) {
      for (const field of options.deleteFields) {
        payload[field] = FieldValue.delete();
      }
    }
    await docRef.set(payload, { merge: true });
  }

  async listStudents(): Promise<Student[]> {
    const snapshot = await this.db.collection('students').get();
    const students: Student[] = [];
    snapshot.forEach(doc => {
      students.push({ ...(doc.data() as Student), id: doc.id });
    });
    return students;
  }

  async deleteStudentWithPrivateSubdocs(studentId: string, phoneHashesToClean: string[] = []): Promise<void> {
    const uniqueHashes = Array.from(new Set(phoneHashesToClean.filter(Boolean)));
    const studentRef = this.db.collection('students').doc(studentId);
    await this.db.runTransaction(async (transaction: Transaction) => {
      const idxSnapshots = new Map<string, FirebaseFirestore.DocumentSnapshot>();
      for (const phoneHash of uniqueHashes) {
        const idxRef = this.db.collection('parentPhoneIndex').doc(phoneHash);
        idxSnapshots.set(phoneHash, await transaction.get(idxRef));
      }

      transaction.delete(studentRef.collection('private').doc('pii'));
      transaction.delete(studentRef.collection('private').doc('security'));
      transaction.delete(studentRef);

      const nowIso = new Date().toISOString();
      for (const phoneHash of uniqueHashes) {
        const idxRef = this.db.collection('parentPhoneIndex').doc(phoneHash);
        const snap = idxSnapshots.get(phoneHash);
        if (!snap || !snap.exists) continue;
        const currentIds = Array.isArray(snap.data()?.studentIds)
          ? snap.data()!.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
          : [];
        const remainingIds = currentIds.filter((id: string) => id !== studentId);
        if (remainingIds.length === 0) {
          transaction.delete(idxRef);
        } else if (remainingIds.length !== currentIds.length) {
          transaction.set(
            idxRef,
            {
              studentIds: remainingIds,
              updatedAt: nowIso,
            },
            { merge: true }
          );
        }
      }
    });
  }

  async getStudentIdsByPhoneHash(phoneHash: string): Promise<string[]> {
    const snap = await this.db.collection('parentPhoneIndex').doc(phoneHash).get();
    if (!snap.exists) return [];
    const data = snap.data();
    return Array.isArray(data?.studentIds)
      ? data.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
      : [];
  }

  async syncParentPhoneIndex(studentId: string, oldPhone?: string | null, newPhone?: string | null): Promise<void> {
    const oldNorm = oldPhone ? normalizePhoneNumber(oldPhone) : '';
    const newNorm = newPhone ? normalizePhoneNumber(newPhone) : '';
    const oldHash = oldNorm && oldNorm !== newNorm ? hashPhoneForIndex(oldNorm) : '';
    const newHash = newNorm ? hashPhoneForIndex(newNorm) : '';
    if (!oldHash && !newHash) return;

    await this.db.runTransaction(async (transaction: Transaction) => {
      const oldRef = oldHash ? this.db.collection('parentPhoneIndex').doc(oldHash) : null;
      const newRef = newHash ? this.db.collection('parentPhoneIndex').doc(newHash) : null;
      const oldSnap = oldRef ? await transaction.get(oldRef) : null;
      const newSnap = newRef && newHash !== oldHash ? await transaction.get(newRef) : oldSnap;
      const nowIso = new Date().toISOString();

      if (oldRef && oldSnap && oldSnap.exists) {
        const currentIds = Array.isArray(oldSnap.data()?.studentIds)
          ? oldSnap.data()!.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
          : [];
        const remainingIds = currentIds.filter((id: string) => id !== studentId);
        if (remainingIds.length === 0) {
          transaction.delete(oldRef);
        } else if (remainingIds.length !== currentIds.length) {
          transaction.set(oldRef, { studentIds: remainingIds, updatedAt: nowIso }, { merge: true });
        }
      }

      if (newRef) {
        const currentNewIds =
          newSnap && newSnap.exists && Array.isArray(newSnap.data()?.studentIds)
            ? newSnap.data()!.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
            : [];
        if (!currentNewIds.includes(studentId)) {
          currentNewIds.push(studentId);
        }
        transaction.set(newRef, { studentIds: currentNewIds, updatedAt: nowIso }, { merge: true });
      }
    });
  }

  async updateStudentProfileAtomic(params: {
    studentId: string;
    rawUpdates?: Partial<Student>;
    adminName?: string;
    rootDoc?: Student;
    deleteFields?: string[];
    piiDoc?: Record<string, any>;
    securityDoc?: StudentSecurityProfile;
    securityDocIsLegacyMigration?: boolean;
    oldPhonesToClean?: string[];
    newPhoneToIndex?: string | null;
  }): Promise<Student> {
    const cleanId = params.studentId.trim();
    const studentRef = this.db.collection('students').doc(cleanId);
    const piiRef = studentRef.collection('private').doc('pii');
    const securityRef = studentRef.collection('private').doc('security');
    const fieldsToDelete = params.deleteFields ?? [
      'phone',
      'birthPlace',
      'birthDate',
      'documents',
      'customPassword',
    ];

    return await this.db.runTransaction(async (transaction: Transaction) => {
      // 1. READ PHASE (ALL reads before ANY write — NEW-ADV-L-03)
      const liveStudentSnap = await transaction.get(studentRef);
      const existingPiiSnap = await transaction.get(piiRef);
      const existingSecSnap = await transaction.get(securityRef);

      if (!liveStudentSnap.exists && !params.rootDoc) {
        const err: any = new Error(`NOT_FOUND: Siswa dengan ID ${cleanId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }

      const liveExisting: Student = liveStudentSnap.exists
        ? ({ ...(liveStudentSnap.data() as Student), id: cleanId } as Student)
        : ({ ...(params.rootDoc as Student), id: cleanId } as Student);
      const livePii: Record<string, any> | null = existingPiiSnap.exists
        ? (existingPiiSnap.data() as Record<string, any>)
        : null;
      const liveSec: StudentSecurityProfile | null = existingSecSnap.exists
        ? (existingSecSnap.data() as StudentSecurityProfile)
        : null;

      // Ekstrak data publik vs PII dari dokumen live hasil transaction.get(studentRef)
      const { publicStudent: liveCleanExisting, piiSubdoc: liveLegacyRootPii } =
        stripStudentSecretFieldsForPublicDoc(liveExisting);

      // Gunakan rawUpdates (delta field yang diubah Admin ini) agar perubahan Admin lain
      // yang berkomit bersamaan pada field berbeda TIDAK tertimpa oleh pembacaan lama (NEW-ADV-L-03).
      const deltaSource: Partial<Student> =
        params.rawUpdates !== undefined ? params.rawUpdates : (params.rootDoc || {});
      const { publicStudent: cleanUpdates, piiSubdoc: incomingPii } =
        stripStudentSecretFieldsForPublicDoc(deltaSource);

      delete (cleanUpdates as any).id;
      delete (cleanUpdates as any).customPassword;

      const mergedPii: Record<string, any> =
        params.rawUpdates !== undefined
          ? {
              ...liveLegacyRootPii,
              ...(livePii || {}),
              ...incomingPii,
            }
          : {
              ...liveLegacyRootPii,
              ...(livePii || {}),
              ...(params.piiDoc || {}),
              ...incomingPii,
            };
      delete mergedPii.updatedAt;

      // Kumpulkan nomor telepon lama dari state transaksi terbaru (jangan gunakan oldPhones pra-transaksi saat retry rawUpdates)
      const liveOldPhones = new Set<string>(
        params.rawUpdates !== undefined ? [] : (params.oldPhonesToClean || [])
      );
      if (liveExisting.phone && String(liveExisting.phone).trim() && String(liveExisting.phone).trim() !== '-') {
        liveOldPhones.add(String(liveExisting.phone).trim());
      }
      if (livePii?.phone && String(livePii.phone).trim() && String(livePii.phone).trim() !== '-') {
        liveOldPhones.add(String(livePii.phone).trim());
      }

      const effectiveNewPhone =
        incomingPii.phone !== undefined
          ? String(incomingPii.phone || '')
          : params.rawUpdates === undefined && params.newPhoneToIndex !== undefined && params.newPhoneToIndex !== null
            ? String(params.newPhoneToIndex)
            : String(mergedPii.phone || '');

      const newNorm = effectiveNewPhone ? normalizePhoneNumber(effectiveNewPhone) : '';
      const newHash = newNorm ? hashPhoneForIndex(newNorm) : '';
      const oldHashes = Array.from(
        new Set(
          Array.from(liveOldPhones)
            .map((p) => (p ? normalizePhoneNumber(p) : ''))
            .filter((norm) => Boolean(norm) && norm !== newNorm)
            .map((norm) => hashPhoneForIndex(norm))
            .filter(Boolean)
        )
      );

      // Lanjutkan READ PHASE untuk dokumen parentPhoneIndex sebelum ada operasi write
      const oldIdxSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
      for (const h of oldHashes) {
        oldIdxSnaps.set(h, await transaction.get(this.db.collection('parentPhoneIndex').doc(h)));
      }
      const newIdxSnap = newHash
        ? await transaction.get(this.db.collection('parentPhoneIndex').doc(newHash))
        : null;

      // Evaluasi kredensial & hasCustomPassword berdasarkan state transaksi terbaru
      const liveRootPass =
        typeof liveExisting.customPassword === 'string' && liveExisting.customPassword.trim().length > 0
          ? liveExisting.customPassword.trim()
          : '';
      const liveSecPass =
        typeof liveSec?.customPassword === 'string' && liveSec.customPassword.trim().length > 0
          ? liveSec.customPassword.trim()
          : '';
      const incomingPass =
        typeof params.rawUpdates?.customPassword === 'string' &&
        params.rawUpdates.customPassword.trim().length > 0 &&
        params.rawUpdates.customPassword.trim() !== '********'
          ? params.rawUpdates.customPassword.trim()
          : '';

      const liveHasValidHash = Boolean(liveSec?.passwordHash && isPasswordHash(liveSec.passwordHash));
      const nowIso = new Date().toISOString();
      // AUDIT-3B69-M-02: Jika params.securityDoc berasal dari pra-hash migrasi legacy (bukan perubahan
      // sandi eksplisit di rawUpdates) dan /private/security live sudah memiliki passwordHash valid
      // (mis. akibat ganti/reset sandi konkuren oleh Parent atau Admin lain sebelum retry/commit),
      // buang params.securityDoc yang basi agar hash sandi terbaru tidak pernah tertimpa.
      const isLegacyMigrationSecurityDoc = Boolean(
        params.securityDocIsLegacyMigration || (params.rawUpdates !== undefined && !incomingPass)
      );
      let effectiveSecurityDoc: StudentSecurityProfile | undefined =
        isLegacyMigrationSecurityDoc && liveHasValidHash ? undefined : params.securityDoc;

      const plaintextToMigrate =
        incomingPass || (!liveHasValidHash ? (liveSecPass || liveRootPass) : '');
      if (
        plaintextToMigrate &&
        (!effectiveSecurityDoc?.passwordHash || !isPasswordHash(effectiveSecurityDoc.passwordHash))
      ) {
        const computedHash = await hashPasswordAsync(plaintextToMigrate);
        effectiveSecurityDoc = {
          passwordHash: computedHash,
          hashAlgorithm: 'scrypt',
          updatedAt: nowIso,
          updatedBy: params.adminName || 'Admin BFA',
        };
      }

      const requiresPasswordProtection = Boolean(
        liveExisting.hasCustomPassword ||
          cleanUpdates.hasCustomPassword ||
          params.rootDoc?.hasCustomPassword ||
          liveHasValidHash ||
          Boolean(effectiveSecurityDoc?.passwordHash && isPasswordHash(effectiveSecurityDoc.passwordHash)) ||
          liveRootPass ||
          liveSecPass ||
          incomingPass
      );

      // ADV-H-03: Pastikan akun dengan hasCustomPassword === true memiliki hash sandi yang valid
      // sebelum menghapus customPassword legacy dari dokumen root.
      if (requiresPasswordProtection) {
        const candidateHash = effectiveSecurityDoc?.passwordHash || liveSec?.passwordHash;
        if (!isPasswordHash(candidateHash)) {
          const err: any = new Error(
            `SECURITY_MIGRATION_FAILED: Hash sandi untuk siswa ${cleanId} tidak ditemukan atau tidak valid di /private/security.`
          );
          err.statusCode = 500;
          err.code = 'SECURITY_MIGRATION_FAILED';
          throw err;
        }
      }

      // Hitung mergedRoot dari snapshot transaksi terbaru (liveCleanExisting + cleanUpdates)
      const liveMergedRoot: Student = {
        ...liveCleanExisting,
        ...cleanUpdates,
        id: cleanId,
        hasCustomPassword: requiresPasswordProtection,
      } as Student;

      delete (liveMergedRoot as any).phone;
      delete (liveMergedRoot as any).birthPlace;
      delete (liveMergedRoot as any).birthDate;
      delete (liveMergedRoot as any).documents;
      delete (liveMergedRoot as any).customPassword;

      // 2. WRITE PHASE
      if (effectiveSecurityDoc) {
        const secPayload: Record<string, any> = stripUndefined({
          ...effectiveSecurityDoc,
          updatedAt: nowIso,
        });
        if (secPayload.passwordHash) {
          secPayload.customPassword = FieldValue.delete();
        }
        transaction.set(securityRef, secPayload, { merge: true });
      }

      if (Object.keys(mergedPii).length > 0) {
        transaction.set(
          piiRef,
          stripUndefined({
            ...mergedPii,
            updatedAt: nowIso,
          }),
          { merge: true }
        );
      }

      for (const h of oldHashes) {
        const oldRef = this.db.collection('parentPhoneIndex').doc(h);
        const snap = oldIdxSnaps.get(h);
        if (!snap || !snap.exists) continue;
        const currentIds = Array.isArray(snap.data()?.studentIds)
          ? snap.data()!.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
          : [];
        const remainingIds = currentIds.filter((id: string) => id !== cleanId);
        if (remainingIds.length === 0) {
          transaction.delete(oldRef);
        } else if (remainingIds.length !== currentIds.length) {
          transaction.set(oldRef, { studentIds: remainingIds, updatedAt: nowIso }, { merge: true });
        }
      }

      if (newHash) {
        const newRef = this.db.collection('parentPhoneIndex').doc(newHash);
        const currentNewIds =
          newIdxSnap && newIdxSnap.exists && Array.isArray(newIdxSnap.data()?.studentIds)
            ? newIdxSnap.data()!.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
            : [];
        if (!currentNewIds.includes(cleanId)) {
          currentNewIds.push(cleanId);
        }
        transaction.set(newRef, { studentIds: currentNewIds, updatedAt: nowIso }, { merge: true });
      }

      const rootPayload: Record<string, any> = stripUndefined({ ...liveMergedRoot });
      if (fieldsToDelete.length > 0) {
        for (const field of fieldsToDelete) {
          rootPayload[field] = FieldValue.delete();
        }
      }
      transaction.set(studentRef, rootPayload, { merge: true });

      return {
        ...liveMergedRoot,
        phone: (mergedPii.phone ?? '') as string,
        birthPlace: (mergedPii.birthPlace ?? '') as string,
        birthDate: (mergedPii.birthDate ?? '') as string,
        documents: (mergedPii.documents ?? {}) as Student['documents'],
      };
    });
  }

  async findStudentsByLegacyRootPhone(normalizedPhone: string): Promise<Student[]> {
    if (!normalizedPhone) return [];
    const queryValues = buildLegacyPhoneQueryVariants(normalizedPhone);
    if (queryValues.length === 0) return [];
    const snap = await this.db
      .collection('students')
      .where('phone', 'in', queryValues)
      .limit(10)
      .get();
    const list: Student[] = [];
    snap.forEach((docSnap) => {
      list.push({ ...(docSnap.data() as Student), id: docSnap.id });
    });
    return list;
  }

  async getStudentReport(studentId: string): Promise<StudentReport | null> {
    const snap = await this.db.collection('studentReports').doc(studentId).get();
    return snap.exists ? (snap.data() as StudentReport) : null;
  }

  async saveStudentReport(studentId: string, report: StudentReport): Promise<void> {
    await this.db
      .collection('studentReports')
      .doc(studentId)
      .set(stripUndefined({ ...report }), { merge: true });
  }

  async getCoach(id: string): Promise<Coach | null> {
    const snap = await this.db.collection('coaches').doc(id).get();
    return snap.exists ? ({ ...(snap.data() as Coach), id: snap.id }) : null;
  }

  async listCoaches(): Promise<Coach[]> {
    const snapshot = await this.db.collection('coaches').get();
    const list: Coach[] = [];
    snapshot.forEach((docSnap) => {
      list.push({ ...(docSnap.data() as Coach), id: docSnap.id });
    });
    return list;
  }

  async saveCoach(coach: Coach, options?: SaveDocOptions): Promise<void> {
    const payload: Record<string, any> = stripUndefined({ ...coach });
    if (options?.deleteFields && options.deleteFields.length > 0) {
      for (const field of options.deleteFields) {
        payload[field] = FieldValue.delete();
      }
    }
    await this.db.collection('coaches').doc(coach.id).set(payload, { merge: true });
  }

  async getCoachPrivateContact(coachId: string): Promise<Record<string, any> | null> {
    const snap = await this.db.collection('coaches').doc(coachId).collection('private').doc('contact').get();
    return snap.exists ? (snap.data() as Record<string, any>) : null;
  }

  async saveCoachPrivateContact(coachId: string, contact: Record<string, any>): Promise<void> {
    await this.db
      .collection('coaches')
      .doc(coachId)
      .collection('private')
      .doc('contact')
      .set(stripUndefined({ ...contact, updatedAt: new Date().toISOString() }), { merge: true });
  }

  async getTrainingSchedule(id: string): Promise<TrainingSchedule | null> {
    const snap = await this.db.collection('trainingSchedules').doc(id).get();
    return snap.exists ? ({ ...(snap.data() as TrainingSchedule), id: snap.id }) : null;
  }

  async listTrainingSchedules(): Promise<TrainingSchedule[]> {
    const snapshot = await this.db.collection('trainingSchedules').get();
    const list: TrainingSchedule[] = [];
    snapshot.forEach((docSnap) => {
      list.push({ ...(docSnap.data() as TrainingSchedule), id: docSnap.id });
    });
    return list;
  }

  async saveTrainingSchedule(schedule: TrainingSchedule): Promise<void> {
    await this.db.collection('trainingSchedules').doc(schedule.id).set(stripUndefined(schedule), { merge: true });
  }

  async deleteTrainingSchedule(id: string): Promise<void> {
    await this.db.collection('trainingSchedules').doc(id).delete();
  }

  async getStudentPii(studentId: string): Promise<Record<string, any> | null> {
    const snap = await this.db.collection('students').doc(studentId).collection('private').doc('pii').get();
    return snap.exists ? (snap.data() as Record<string, any>) : null;
  }

  async saveStudentPii(studentId: string, pii: Record<string, any>): Promise<void> {
    await this.db
      .collection('students')
      .doc(studentId)
      .collection('private')
      .doc('pii')
      .set(stripUndefined({ ...pii, updatedAt: new Date().toISOString() }), { merge: true });
  }

  async getStudentSecurity(studentId: string): Promise<StudentSecurityProfile | null> {
    const snap = await this.db.collection('students').doc(studentId).collection('private').doc('security').get();
    return snap.exists ? (snap.data() as StudentSecurityProfile) : null;
  }

  async saveStudentSecurity(studentId: string, sec: StudentSecurityProfile): Promise<void> {
    const payload: Record<string, any> = stripUndefined({
      ...sec,
      updatedAt: new Date().toISOString(),
    });
    if (payload.passwordHash) {
      payload.customPassword = FieldValue.delete();
    }
    await this.db
      .collection('students')
      .doc(studentId)
      .collection('private')
      .doc('security')
      .set(payload, { merge: true });
  }

  async getInvoice(id: string): Promise<Invoice | null> {
    const docRef = this.db.collection('invoices').doc(id);
    const snap = await docRef.get();
    return snap.exists ? (snap.data() as Invoice) : null;
  }

  async saveInvoice(invoice: Invoice): Promise<void> {
    const docRef = this.db.collection('invoices').doc(invoice.id);
    await docRef.set(stripUndefined(invoice), { merge: true });
  }

  async deleteInvoice(id: string): Promise<void> {
    await this.db.collection('invoices').doc(id).delete();
  }

  async listInvoicesByStudent(studentId: string): Promise<Invoice[]> {
    const snapshot = await this.db.collection('invoices').where('studentId', '==', studentId).get();
    const invoices: Invoice[] = [];
    snapshot.forEach(doc => {
      invoices.push(doc.data() as Invoice);
    });
    return invoices;
  }

  async getAttendance(id: string): Promise<Attendance | null> {
    const docRef = this.db.collection('attendances').doc(id);
    const snap = await docRef.get();
    return snap.exists ? (snap.data() as Attendance) : null;
  }

  async saveAttendance(attendance: Attendance): Promise<void> {
    const docRef = this.db.collection('attendances').doc(attendance.id);
    await docRef.set(stripUndefined(attendance), { merge: true });
  }

  async deleteAttendance(id: string): Promise<void> {
    await this.db.collection('attendances').doc(id).delete();
  }

  async saveInvoicePayment(payment: InvoicePayment): Promise<void> {
    const docRef = this.db.collection('invoicePayments').doc(payment.id);
    await docRef.set(stripUndefined(payment), { merge: true });
  }

  async getInvoicePayment(id: string): Promise<InvoicePayment | null> {
    const snap = await this.db.collection('invoicePayments').doc(id).get();
    return snap.exists ? ({ ...(snap.data() as InvoicePayment), id: snap.id }) : null;
  }

  async deleteInvoicePayment(id: string): Promise<void> {
    await this.db.collection('invoicePayments').doc(id).delete();
  }

  async listInvoicePaymentsByInvoice(invoiceId: string): Promise<InvoicePayment[]> {
    const snapshot = await this.db.collection('invoicePayments').where('invoiceId', '==', invoiceId).get();
    const list: InvoicePayment[] = [];
    snapshot.forEach(doc => {
      list.push({ ...(doc.data() as InvoicePayment), id: doc.id });
    });
    return list;
  }

  async saveCashMutation(mutation: CashMutation): Promise<void> {
    const docRef = this.db.collection('cashMutations').doc(mutation.id);
    await docRef.set(stripUndefined(mutation), { merge: true });
  }

  async getCashMutation(id: string): Promise<CashMutation | null> {
    const snap = await this.db.collection('cashMutations').doc(id).get();
    return snap.exists ? ({ ...(snap.data() as CashMutation), id: snap.id }) : null;
  }

  async deleteCashMutation(id: string): Promise<void> {
    await this.db.collection('cashMutations').doc(id).delete();
  }

  async listCashMutationsByInvoice(invoiceId: string): Promise<CashMutation[]> {
    const snapshot = await this.db.collection('cashMutations').where('invoiceId', '==', invoiceId).get();
    const list: CashMutation[] = [];
    snapshot.forEach(doc => {
      list.push({ ...(doc.data() as CashMutation), id: doc.id });
    });
    return list;
  }

  async getPaymentVerification(id: string): Promise<PaymentVerificationRequest | null> {
    const docRef = this.db.collection('paymentVerificationRequests').doc(id);
    const snap = await docRef.get();
    return snap.exists ? (snap.data() as PaymentVerificationRequest) : null;
  }

  async savePaymentVerification(request: PaymentVerificationRequest): Promise<void> {
    const docRef = this.db.collection('paymentVerificationRequests').doc(request.id);
    await docRef.set(stripUndefined(request), { merge: true });
  }

  async createPaymentVerificationIfAbsent(request: PaymentVerificationRequest): Promise<boolean> {
    const docRef = this.db.collection('paymentVerificationRequests').doc(request.id);
    return await this.db.runTransaction(async (transaction: Transaction) => {
      const existing = await transaction.get(docRef);
      if (existing.exists) return false;
      transaction.create(docRef, stripUndefined(request));
      return true;
    });
  }

  /**
   * Jalankan transaksi Firestore sungguhan menggunakan Firebase Admin SDK.
   */
  async runTransactionInFirestore<T>(updateFunction: (transaction: Transaction) => Promise<T>): Promise<T> {
    return await this.db.runTransaction(updateFunction);
  }

  /**
   * ATOMIC INVOICE PAYMENT TRANSACTION (ADMIN SDK READ-BEFORE-WRITE)
   */
  async processInvoicePaymentAtomicTransaction(payload: ProcessPaymentPayload): Promise<{
    success: boolean;
    alreadyProcessed?: boolean;
    invoice: Invoice;
    payment: InvoicePayment;
    mutation: CashMutation;
  }> {
    const effectiveMethod = payload.paymentMethod || payload.method || 'Tunai';
    const effectiveStaff = payload.staffName || payload.staff || 'Admin BFA';
    const paymentId = payload.paymentId?.trim() || `PAY-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const mutationId = `MUT_${paymentId}`;

    const invoiceRef = this.db.collection('invoices').doc(payload.invoiceId.trim());
    const paymentRef = this.db.collection('invoicePayments').doc(paymentId);
    const mutationRef = this.db.collection('cashMutations').doc(mutationId);

    return await this.db.runTransaction(async (transaction: Transaction) => {
      // 1. READ PHASE FIRST
      const invSnap = await transaction.get(invoiceRef);
      if (!invSnap.exists) {
        const err: any = new Error(`NOT_FOUND: Invoice ${payload.invoiceId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const currentInv = invSnap.data() as Invoice;

      const paySnap = await transaction.get(paymentRef);
      const mutSnap = await transaction.get(mutationRef);

      if (paySnap.exists) {
        const existingPay = paySnap.data() as InvoicePayment;
        const existingMut = mutSnap.exists
          ? (mutSnap.data() as CashMutation)
          : ({
              id: mutationId,
              date: existingPay.date,
              type: 'Pemasukan',
              category: currentInv.type === 'Bulanan' ? 'SPP Bulanan' : 'Pembayaran Tagihan Siswa',
              amount: existingPay.amount,
              note: existingPay.note || `Pembayaran ${currentInv.type}`,
              method: effectiveMethod,
              staff: effectiveStaff,
              source: 'INVOICE_PAYMENT',
              invoiceId: currentInv.id,
              paymentId,
            } as CashMutation);

        return {
          success: true,
          alreadyProcessed: true,
          invoice: currentInv,
          payment: existingPay,
          mutation: existingMut,
        };
      }

      const invTotal = Number(currentInv.amount) || 0;
      const currentPaid =
        currentInv.paidAmount !== undefined
          ? Number(currentInv.paidAmount) || 0
          : currentInv.status === 'LUNAS'
            ? invTotal
            : 0;
      const remaining =
        currentInv.remainingAmount !== undefined
          ? Number(currentInv.remainingAmount)
          : Math.max(0, invTotal - currentPaid);

      if (payload.amount > remaining) {
        throw new Error(
          `OVERPAYMENT_NOT_ALLOWED: Nominal pembayaran Rp ${payload.amount.toLocaleString()} melebihi sisa tagihan Rp ${remaining.toLocaleString()}`
        );
      }

      const nowIso = new Date().toISOString();
      const dateStr = payload.paymentDate || nowIso.split('T')[0];
      const timeStr = nowIso.split('T')[1].slice(0, 8);
      const newPaidAmount = currentPaid + payload.amount;
      const newRemainingAmount = Math.max(0, invTotal - newPaidAmount);
      const newStatus: 'LUNAS' | 'SEBAGIAN' = newRemainingAmount <= 0 ? 'LUNAS' : 'SEBAGIAN';

      const paymentRecord: InvoicePayment = {
        id: paymentId,
        paymentId,
        invoiceId: currentInv.id,
        studentId: currentInv.studentId,
        amount: payload.amount,
        date: dateStr,
        time: timeStr,
        paymentMethod: effectiveMethod,
        method: effectiveMethod,
        staff: effectiveStaff,
        note: payload.note || `Pembayaran ${newStatus}`,
        transactionId: payload.transactionId || `TRX-${paymentId}`,
        receiptUrl: payload.receiptUrl,
        mutationId,
        createdAt: nowIso,
      };

      const cashCategory =
        currentInv.type === 'Bulanan'
          ? 'SPP Bulanan'
          : currentInv.type === 'Latihan'
            ? 'Iuran Sesi Lapangan'
            : (currentInv.type || 'Pembayaran Tagihan Siswa');

      const cashMutation: CashMutation = {
        id: mutationId,
        date: dateStr,
        time: timeStr,
        type: 'Pemasukan',
        category: cashCategory,
        note: `Pembayaran ${currentInv.type} (${currentInv.period}) - ${currentInv.studentName} [${currentInv.id}]`,
        method: effectiveMethod,
        amount: payload.amount,
        staff: effectiveStaff,
        source: 'INVOICE_PAYMENT',
        paymentId,
        invoiceId: currentInv.id,
        idempotencyKey: `IDEMP_${paymentId}`,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const updatedPayments = currentInv.payments ? [...currentInv.payments, paymentRecord] : [paymentRecord];

      const updatedInvoice: Invoice = {
        ...currentInv,
        paidAmount: newPaidAmount,
        remainingAmount: newRemainingAmount,
        status: newStatus,
        paidAt: newStatus === 'LUNAS' ? nowIso : currentInv.paidAt,
        transactionId: payload.transactionId || currentInv.transactionId || `TRX-${paymentId}`,
        paymentMethod: effectiveMethod,
        payments: updatedPayments,
        updatedAt: nowIso,
      };

      // 2. WRITE PHASE
      transaction.set(paymentRef, stripUndefined(paymentRecord));
      transaction.set(mutationRef, stripUndefined(cashMutation));
      transaction.set(invoiceRef, stripUndefined(updatedInvoice), { merge: true });

      return {
        success: true,
        alreadyProcessed: false,
        invoice: updatedInvoice,
        payment: paymentRecord,
        mutation: cashMutation,
      };
    });
  }

  /**
   * ATOMIC CANCEL INVOICE PAYMENT TRANSACTION (ADMIN SDK READ-BEFORE-WRITE)
   */
  async cancelInvoicePaymentAtomicTransaction(payload: CancelPaymentPayload): Promise<CancelPaymentResult> {
    const cleanInvoiceId = payload.invoiceId.trim();
    const cleanPaymentId = payload.paymentId.trim();
    const invoiceRef = this.db.collection('invoices').doc(cleanInvoiceId);

    // Pre-resolve candidate payment & mutation refs outside transaction, re-verify via transaction.get inside (NEW-ADV-L-02)
    let paymentRef = this.db.collection('invoicePayments').doc(cleanPaymentId);
    const directPaySnap = await paymentRef.get();
    let preloadedPay: InvoicePayment | null = directPaySnap.exists
      ? ({ ...(directPaySnap.data() as InvoicePayment), id: directPaySnap.id })
      : null;

    if (!preloadedPay) {
      // 1. Deterministic query by paymentId or transactionId
      const qByPayId = await this.db.collection('invoicePayments').where('paymentId', '==', cleanPaymentId).get();
      let matched = qByPayId.docs.find((d) => {
        const data = d.data() as InvoicePayment;
        return !data.invoiceId || data.invoiceId === cleanInvoiceId;
      });

      if (!matched) {
        const qByTrxId = await this.db.collection('invoicePayments').where('transactionId', '==', cleanPaymentId).get();
        matched = qByTrxId.docs.find((d) => {
          const data = d.data() as InvoicePayment;
          return !data.invoiceId || data.invoiceId === cleanInvoiceId;
        });
      }

      // 2. Fallback to all invoicePayments of this invoice (without .limit(20) truncation)
      if (!matched) {
        const qInv = await this.db.collection('invoicePayments').where('invoiceId', '==', cleanInvoiceId).get();
        matched = qInv.docs.find((d) => {
          const data = d.data() as InvoicePayment;
          return d.id === cleanPaymentId || data.paymentId === cleanPaymentId || data.transactionId === cleanPaymentId;
        });
      }

      if (matched) {
        paymentRef = matched.ref;
        preloadedPay = { ...(matched.data() as InvoicePayment), id: matched.id };
      }
    }

    const candidateMutIds = new Set<string>([`MUT_${cleanPaymentId}`, cleanPaymentId]);
    if (preloadedPay) {
      if (preloadedPay.mutationId) candidateMutIds.add(preloadedPay.mutationId);
      candidateMutIds.add(`MUT_${preloadedPay.id}`);
      if (preloadedPay.paymentId) candidateMutIds.add(`MUT_${preloadedPay.paymentId}`);
    }

    // Deterministic cashMutations lookup by paymentId first (never misses >20 installments)
    const targetPayKeys = Array.from(
      new Set(
        [cleanPaymentId, preloadedPay?.id, preloadedPay?.paymentId]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      )
    );
    for (const payKey of targetPayKeys) {
      const qMutByPay = await this.db.collection('cashMutations').where('paymentId', '==', payKey).get();
      qMutByPay.forEach((d) => {
        const mData = d.data() as CashMutation;
        if (!mData.invoiceId || mData.invoiceId === cleanInvoiceId) {
          candidateMutIds.add(d.id);
        }
      });
    }

    // Full invoice-scoped scan (without .limit(20) cap) filtered strictly to the target paymentId
    const qMutInv = await this.db.collection('cashMutations').where('invoiceId', '==', cleanInvoiceId).get();
    qMutInv.forEach((d) => {
      const mData = d.data() as CashMutation;
      if (
        mData.paymentId === cleanPaymentId ||
        d.id === `MUT_${cleanPaymentId}` ||
        (preloadedPay &&
          (mData.paymentId === preloadedPay.id ||
            mData.paymentId === preloadedPay.paymentId ||
            d.id === preloadedPay.mutationId ||
            d.id === `MUT_${preloadedPay.id}`))
      ) {
        candidateMutIds.add(d.id);
      }
    });

    let pvrRef: FirebaseFirestore.DocumentReference | null = null;
    const pvrMatch = (preloadedPay?.id || cleanPaymentId).match(/^PAY_(PVR-[A-Za-z0-9_-]+?)_(.+)$/);
    if (pvrMatch && pvrMatch[1]) {
      pvrRef = this.db.collection('paymentVerificationRequests').doc(pvrMatch[1]);
    }

    return await this.db.runTransaction(async (transaction: Transaction) => {
      // 1. READ PHASE FIRST
      const invSnap = await transaction.get(invoiceRef);
      if (!invSnap.exists) {
        const err: any = new Error(`NOT_FOUND: Tagihan dengan ID "${cleanInvoiceId}" tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const currentInv = invSnap.data() as Invoice;

      const paySnap = await transaction.get(paymentRef);
      const currentPay: InvoicePayment | null = paySnap.exists
        ? ({ ...(paySnap.data() as InvoicePayment), id: paySnap.id })
        : null;

      // ADV-H-02: Hanya hapus CashMutation yang secara eksplisit terikat pada paymentId yang dibatalkan
      const mutRefsToDelete: FirebaseFirestore.DocumentReference[] = [];
      const deletedMutIds: string[] = [];
      for (const mId of candidateMutIds) {
        const mRef = this.db.collection('cashMutations').doc(mId);
        const mSnap = await transaction.get(mRef);
        if (mSnap.exists) {
          const mData = mSnap.data() as CashMutation;
          const belongsToTargetPayment =
            mData.paymentId === cleanPaymentId ||
            mId === `MUT_${cleanPaymentId}` ||
            mId === cleanPaymentId ||
            (currentPay &&
              (mData.paymentId === currentPay.id ||
                mData.paymentId === currentPay.paymentId ||
                mId === currentPay.mutationId ||
                mId === `MUT_${currentPay.id}`));
          if (belongsToTargetPayment) {
            mutRefsToDelete.push(mRef);
            deletedMutIds.push(mId);
          }
        }
      }

      let currentPvr: PaymentVerificationRequest | null = null;
      if (pvrRef) {
        const pvrSnap = await transaction.get(pvrRef);
        if (pvrSnap.exists) {
          currentPvr = { ...(pvrSnap.data() as PaymentVerificationRequest), id: pvrSnap.id };
        }
      }

      if (currentPay && currentPay.invoiceId && currentPay.invoiceId !== cleanInvoiceId) {
        throw new Error(
          `VALIDATION_ERROR: Pembayaran "${currentPay.id}" tidak terdaftar pada tagihan "${cleanInvoiceId}"`
        );
      }

      const nowIso = new Date().toISOString();
      const invTotal = Number(currentInv.amount) || 0;
      const oldPaidAmount =
        currentInv.paidAmount !== undefined
          ? Number(currentInv.paidAmount) || 0
          : currentInv.status === 'LUNAS'
            ? invTotal
            : 0;

      if (!currentPay && currentInv.status === 'BELUM BAYAR' && oldPaidAmount === 0) {
        return {
          success: true,
          invoice: currentInv,
          cancelledPaymentId: cleanPaymentId,
          cancelledAmount: 0,
          cancelledMutationId: '',
          newPaidAmount: 0,
          newRemainingAmount: invTotal,
          newStatus: 'BELUM BAYAR',
          cancelledVerificationId: currentPvr?.id,
        };
      }

      const embeddedPay = Array.isArray(currentInv.payments)
        ? currentInv.payments.find((p) => {
            const pid = p.paymentId || p.id;
            return pid === cleanPaymentId || p.transactionId === cleanPaymentId;
          })
        : undefined;

      const isLegacySinglePaymentMatch =
        !Array.isArray(currentInv.payments) || currentInv.payments.length === 0
          ? cleanPaymentId === currentInv.transactionId || cleanPaymentId === `PAY-${cleanInvoiceId}`
          : false;

      if (!currentPay && !embeddedPay && !isLegacySinglePaymentMatch) {
        const err: any = new Error(
          `NOT_FOUND: Pembayaran dengan ID "${cleanPaymentId}" tidak ditemukan pada tagihan "${cleanInvoiceId}"`
        );
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }

      const cancelledAmount = currentPay
        ? Number(currentPay.amount) || 0
        : embeddedPay
          ? Number(embeddedPay.amount) || 0
          : oldPaidAmount;

      const newPaidAmount = Math.max(0, oldPaidAmount - cancelledAmount);
      const newRemainingAmount = Math.max(0, invTotal - newPaidAmount);
      const newStatus: 'LUNAS' | 'SEBAGIAN' | 'BELUM BAYAR' =
        newRemainingAmount <= 0 ? 'LUNAS' : newPaidAmount > 0 ? 'SEBAGIAN' : 'BELUM BAYAR';

      const updatedPayments = Array.isArray(currentInv.payments)
        ? currentInv.payments.filter((p) => {
            const pid = p.paymentId || p.id;
            return pid !== cleanPaymentId && pid !== currentPay?.id && p.transactionId !== cleanPaymentId;
          })
        : undefined;

      const lastRemainingPayment =
        updatedPayments && updatedPayments.length > 0 ? updatedPayments[updatedPayments.length - 1] : undefined;

      const updatedInvoice: Invoice = {
        ...currentInv,
        paidAmount: newPaidAmount,
        remainingAmount: newRemainingAmount,
        status: newStatus,
        paidAt: newStatus === 'LUNAS' ? currentInv.paidAt : '',
        transactionId:
          newPaidAmount > 0
            ? (lastRemainingPayment?.transactionId || currentInv.transactionId || '')
            : '',
        paymentMethod:
          newPaidAmount > 0
            ? (lastRemainingPayment?.paymentMethod || lastRemainingPayment?.method || currentInv.paymentMethod || '')
            : '',
        updatedAt: nowIso,
        ...(updatedPayments !== undefined ? { payments: updatedPayments } : {}),
      };

      // 2. WRITE PHASE
      if (currentPay) transaction.delete(paymentRef);
      for (const mRef of mutRefsToDelete) transaction.delete(mRef);
      transaction.set(invoiceRef, stripUndefined(updatedInvoice), { merge: true });

      if (pvrRef && currentPvr && currentPvr.status !== 'DIBATALKAN_ADMIN') {
        transaction.set(
          pvrRef,
          stripUndefined({
            ...currentPvr,
            status: 'DIBATALKAN_ADMIN',
            cancelledAt: nowIso,
            cancelledBy: payload.staffName || 'Admin BFA',
            cancellationReason: payload.reason || 'Pembayaran dibatalkan oleh Admin / Kasir',
            cancelledPaymentId: currentPay?.id || cleanPaymentId,
            updatedAt: nowIso,
          }),
          { merge: true }
        );
      }

      return {
        success: true,
        invoice: updatedInvoice,
        cancelledPaymentId: currentPay?.id || cleanPaymentId,
        cancelledAmount,
        cancelledMutationId: currentPay?.mutationId || deletedMutIds[0] || '',
        newPaidAmount,
        newRemainingAmount,
        newStatus,
        cancelledVerificationId: currentPvr?.id,
      };
    });
  }

  /**
   * ATOMIC PAYMENT VERIFICATION APPROVAL (ADMIN SDK READ-BEFORE-WRITE)
   */
  async approvePaymentVerificationAtomicTransaction(payload: ApproveVerificationPayload): Promise<{
    request: PaymentVerificationRequest;
    processedInvoices: Invoice[];
    createdPayments: InvoicePayment[];
  }> {
    const cleanReqId = payload.requestId.trim();
    const reqRef = this.db.collection('paymentVerificationRequests').doc(cleanReqId);

    return await this.db.runTransaction(async (transaction: Transaction) => {
      // 1. READ PHASE FIRST
      const reqSnap = await transaction.get(reqRef);
      if (!reqSnap.exists) {
        const err: any = new Error(`NOT_FOUND: Permintaan verifikasi ${cleanReqId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const currentReq = reqSnap.data() as PaymentVerificationRequest;

      if (currentReq.status !== 'MENUNGGU_VERIFIKASI') {
        const err: any = new Error(`INVALID_STATE: Permintaan berstatus ${currentReq.status}, tidak dapat disetujui ulang`);
        err.statusCode = 409;
        err.code = 'INVALID_STATE';
        throw err;
      }

      const reqAmount = typeof currentReq.amount === 'number' ? currentReq.amount : Number(currentReq.amount);
      if (!Number.isFinite(reqAmount) || reqAmount <= 0) {
        throw new Error(`VALIDATION_ERROR: Nominal konfirmasi pembayaran tidak valid (${currentReq.amount})`);
      }

      // NEW-H-03: Tolak duplikasi invoiceIds DI DALAM transaksi Firestore sebelum memuat/memproses invoice
      const uniqueInvoiceIds = validateUniquePvrInvoiceIds(currentReq.invoiceIds);
      const safeReqId = cleanReqId.replace(/[^a-zA-Z0-9_-]/g, '_');

      const invoiceList: Array<{
        id: string;
        ref: FirebaseFirestore.DocumentReference;
        paymentId: string;
        mutationId: string;
        data: Invoice;
        invTotal: number;
        currentPaid: number;
        currentRemaining: number;
      }> = [];

      for (const cleanInvId of uniqueInvoiceIds) {
        const invRef = this.db.collection('invoices').doc(cleanInvId);
        const safeInvId = cleanInvId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const paymentId = `PAY_${safeReqId}_${safeInvId}`;
        const mutationId = `MUT_${paymentId}`;
        const paymentRef = this.db.collection('invoicePayments').doc(paymentId);

        const invSnap = await transaction.get(invRef);
        const existingPaySnap = await transaction.get(paymentRef);
        if (existingPaySnap.exists) {
          const err: any = new Error(
            `INVALID_STATE: Pembayaran ${paymentId} untuk tagihan ${cleanInvId} sudah pernah diproses.`
          );
          err.statusCode = 409;
          err.code = 'INVALID_STATE';
          throw err;
        }
        if (!invSnap.exists) {
          const err: any = new Error(
            `VALIDATION_ERROR: Tagihan ${cleanInvId} pada permintaan verifikasi tidak ditemukan di database.`
          );
          err.statusCode = 400;
          err.code = 'VALIDATION_ERROR';
          throw err;
        }
        const data = invSnap.data() as Invoice;
        if (data.studentId !== currentReq.studentId) {
          throw new Error(
            `VALIDATION_ERROR: Invoice ${cleanInvId} bukan milik siswa ${currentReq.studentId}. Persetujuan dibatalkan.`
          );
        }
        const invTotal = Number(data.amount) || 0;
        const currentPaid =
          data.paidAmount !== undefined
            ? Number(data.paidAmount) || 0
            : data.status === 'LUNAS'
              ? invTotal
              : 0;
        const currentRemaining = Math.max(0, invTotal - currentPaid);
        invoiceList.push({
          id: cleanInvId,
          ref: invRef,
          paymentId,
          mutationId,
          data,
          invTotal,
          currentPaid,
          currentRemaining,
        });
      }

      const totalActualRemaining = invoiceList.reduce((sum, item) => sum + item.currentRemaining, 0);
      if (invoiceList.length === 0 || totalActualRemaining <= 0) {
        throw new Error('INVALID_STATE: Semua tagihan terkait sudah lunas sebelum verifikasi diproses.');
      }
      if (reqAmount > totalActualRemaining) {
        throw new Error(
          `OVERPAYMENT_NOT_ALLOWED: Nominal konfirmasi Rp ${reqAmount.toLocaleString()} melebihi total sisa tagihan Rp ${totalActualRemaining.toLocaleString()}`
        );
      }

      const nowIso = new Date().toISOString();
      const timeNow = nowIso.split('T')[1].slice(0, 8);
      const dateNow = nowIso.slice(0, 10);

      let remainingFunds = reqAmount;
      const processedInvoices: Invoice[] = [];
      const createdPayments: InvoicePayment[] = [];
      const processedPaymentIds: string[] = [];
      const processedMutationIds: string[] = [];

      // 2. WRITE PHASE
      for (const item of invoiceList) {
        if (remainingFunds <= 0) break;
        if (item.currentRemaining <= 0) continue;

        const allocation = Math.min(remainingFunds, item.currentRemaining);
        if (allocation <= 0) continue;
        remainingFunds -= allocation;

        const paymentId = item.paymentId;
        const mutationId = item.mutationId;

        processedPaymentIds.push(paymentId);
        processedMutationIds.push(mutationId);

        const newPaid = item.currentPaid + allocation;
        const newRemaining = Math.max(0, item.invTotal - newPaid);
        const newStatus: 'LUNAS' | 'SEBAGIAN' = newRemaining <= 0 ? 'LUNAS' : 'SEBAGIAN';

        const paymentRecord: InvoicePayment = {
          id: paymentId,
          paymentId,
          invoiceId: item.id,
          studentId: currentReq.studentId,
          amount: allocation,
          date: dateNow,
          time: timeNow,
          paymentMethod: currentReq.paymentMethod || 'Transfer Bank',
          method: currentReq.paymentMethod || 'Transfer Bank',
          transactionId: currentReq.referenceNumber || `TRX-${paymentId}`,
          staff: payload.verifiedBy,
          note: payload.notes || `Verifikasi Transfer ${currentReq.referenceNumber}`,
          receiptUrl: currentReq.proofUrl,
          mutationId,
          createdAt: nowIso,
        };

        const cashCategory =
          item.data.type === 'Bulanan'
            ? 'SPP Bulanan'
            : item.data.type === 'Latihan'
              ? 'Iuran Sesi Lapangan'
              : (item.data.type || 'SPP Bulanan');

        const cashMutation: CashMutation = {
          id: mutationId,
          date: dateNow,
          time: timeNow,
          type: 'Pemasukan',
          category: cashCategory,
          amount: allocation,
          note: `Verifikasi Pembayaran ${item.data.type} (${item.data.period}) - ${currentReq.studentName} [Ref: ${currentReq.referenceNumber}]`,
          method: currentReq.paymentMethod || 'Transfer Bank',
          staff: payload.verifiedBy,
          source: 'INVOICE_PAYMENT',
          invoiceId: item.id,
          paymentId,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const updatedInvoice: Invoice = {
          ...item.data,
          paidAmount: newPaid,
          remainingAmount: newRemaining,
          status: newStatus,
          paidAt: newStatus === 'LUNAS' ? nowIso : item.data.paidAt,
          transactionId: currentReq.referenceNumber || item.data.transactionId,
          paymentMethod: currentReq.paymentMethod || item.data.paymentMethod,
          payments: item.data.payments ? [...item.data.payments, paymentRecord] : [paymentRecord],
          updatedAt: nowIso,
        };

        transaction.set(this.db.collection('invoicePayments').doc(paymentId), stripUndefined(paymentRecord));
        transaction.set(this.db.collection('cashMutations').doc(mutationId), stripUndefined(cashMutation));
        transaction.set(item.ref, stripUndefined(updatedInvoice), { merge: true });

        processedInvoices.push(updatedInvoice);
        createdPayments.push(paymentRecord);
      }

      const updatedRequest: PaymentVerificationRequest = {
        ...currentReq,
        status: 'DISETUJUI',
        verifiedAt: nowIso,
        verifiedBy: payload.verifiedBy,
        notes: payload.notes || currentReq.notes,
        processedPaymentIds,
        processedMutationIds,
        updatedAt: nowIso,
      };

      transaction.set(reqRef, stripUndefined(updatedRequest), { merge: true });

      return {
        request: updatedRequest,
        processedInvoices,
        createdPayments,
      };
    });
  }

  /**
   * ATOMIC ATTENDANCE + TRAINING INVOICE TRANSACTION (NEW-H-01 & NEW-H-02)
   * Menegakkan ID deterministik (ATT-{studentId}-{YYYYMMDD}) serta memverifikasi seluruh
   * otorisasi Coach (tanggal hari ini, scope KU/jadwal Admin, anti-overwrite) DI DALAM db.runTransaction().
   */
  async recordAttendanceAtomicTransaction(
    payload: AttendancePayload,
    student: Student,
    actor: AttendanceActorContext = { uid: 'internal-admin', role: 'admin' },
    todayWib: string = getTodayWibDate()
  ): Promise<AttendanceTransactionResult> {
    const compactDate = payload.date.replace(/-/g, '');
    const deterministicAttId = `ATT-${student.id}-${compactDate}`;
    const requestedId = actor.role === 'coach' ? '' : (payload.attendanceId?.trim() || '');
    const deterministicInvoiceId = `INV-LAT-${student.id}-${compactDate}`;

    // Pre-query kandidat attendances, invoices, coaches, dan schedules; verifikasi ulang via transaction.get di dalam transaksi
    const [preAttSnap, preInvSnap, preCoachesSnap, preSchedulesSnap] = await Promise.all([
      this.db
        .collection('attendances')
        .where('studentId', '==', student.id)
        .where('date', '==', payload.date)
        .get(),
      this.db.collection('invoices').where('studentId', '==', student.id).get(),
      actor.role === 'coach' ? this.db.collection('coaches').get() : Promise.resolve(null),
      actor.role === 'coach'
        ? this.db.collection('trainingSchedules').where('date', '==', payload.date).get()
        : Promise.resolve(null),
    ]);

    const candidateAttendanceIds = new Set<string>([deterministicAttId]);
    if (requestedId) candidateAttendanceIds.add(requestedId);
    preAttSnap.forEach((docSnap) => candidateAttendanceIds.add(docSnap.id));

    const candidateInvoiceIds = new Set<string>([deterministicInvoiceId]);
    preInvSnap.forEach((docSnap) => {
      const inv = docSnap.data() as Invoice;
      if (inv?.type === 'Latihan' && inv?.attendanceDate === payload.date) {
        candidateInvoiceIds.add(docSnap.id);
      }
    });

    const candidateCoachRefs: FirebaseFirestore.DocumentReference[] = [];
    if (preCoachesSnap) {
      preCoachesSnap.forEach((docSnap) => candidateCoachRefs.push(docSnap.ref));
    }
    const candidateScheduleRefs: FirebaseFirestore.DocumentReference[] = [];
    if (preSchedulesSnap) {
      preSchedulesSnap.forEach((docSnap) => candidateScheduleRefs.push(docSnap.ref));
    }

    return await this.db.runTransaction(async (transaction: Transaction) => {
      // 1. READ PHASE (ALL reads before ANY write)
      let existingAttendance: Attendance | null = null;
      for (const attId of candidateAttendanceIds) {
        const ref = this.db.collection('attendances').doc(attId);
        const snap = await transaction.get(ref);
        if (snap.exists) {
          const data = { ...(snap.data() as Attendance), id: snap.id };
          if (data.studentId === student.id && data.date === payload.date) {
            if (!existingAttendance || snap.id === deterministicAttId) {
              existingAttendance = data;
            }
          }
        }
      }

      const txCoaches: Coach[] = [];
      for (const cRef of candidateCoachRefs) {
        const cSnap = await transaction.get(cRef);
        if (cSnap.exists) {
          txCoaches.push({ ...(cSnap.data() as Coach), id: cSnap.id });
        }
      }

      const txSchedules: TrainingSchedule[] = [];
      for (const sRef of candidateScheduleRefs) {
        const sSnap = await transaction.get(sRef);
        if (sSnap.exists) {
          txSchedules.push({ ...(sSnap.data() as TrainingSchedule), id: sSnap.id });
        }
      }

      // NEW-H-01 & NEW-H-02: Enforce otorisasi Coach & anti-overwrite DI DALAM transaksi atomik
      evaluateCoachAttendanceAuthorization({
        actor,
        student,
        payload,
        existingAttendance,
        coaches: txCoaches,
        schedules: txSchedules,
        todayWib,
      });

      let existingTrainingInvoice: Invoice | null = null;
      let existingTrainingInvoiceRef: FirebaseFirestore.DocumentReference | null = null;
      for (const invId of candidateInvoiceIds) {
        const ref = this.db.collection('invoices').doc(invId);
        const snap = await transaction.get(ref);
        if (snap.exists) {
          const data = { ...(snap.data() as Invoice), id: snap.id };
          if (data.type === 'Latihan' && (data.attendanceDate === payload.date || data.id === deterministicInvoiceId)) {
            existingTrainingInvoice = data;
            existingTrainingInvoiceRef = ref;
            break;
          }
        }
      }

      if (
        existingAttendance &&
        existingAttendance.status === payload.status &&
        existingAttendance.checkInTime === (payload.checkInTime || existingAttendance.checkInTime)
      ) {
        return {
          attendance: existingAttendance,
          feeGenerated: Boolean(existingAttendance.feeGenerated || existingTrainingInvoice),
          invoice: existingTrainingInvoice || undefined,
        };
      }

      const isHadir = payload.status === 'HADIR';
      let feeGenerated = false;
      let resultInvoice: Invoice | undefined;
      let cancelledInvoiceId: string | undefined;

      // 2. WRITE PHASE
      if (isHadir) {
        if (!existingTrainingInvoice) {
          const nowIso = new Date().toISOString();
          const newInvRef = this.db.collection('invoices').doc(deterministicInvoiceId);
          resultInvoice = {
            id: deterministicInvoiceId,
            studentId: student.id,
            studentName: student.name,
            classGroupId: student.classGroupId,
            type: 'Latihan',
            period: `Sesi Latihan (${payload.date})`,
            attendanceDate: payload.date,
            amount: 15000,
            paidAmount: 0,
            remainingAmount: 15000,
            status: 'BELUM BAYAR',
            dueDate: payload.date,
            idempotencyKey: `IDEMP_LAT_${student.id}_${compactDate}`,
            createdAt: nowIso,
            updatedAt: nowIso,
          } as Invoice;
          transaction.set(newInvRef, stripUndefined(resultInvoice));
        } else {
          resultInvoice = existingTrainingInvoice;
        }
        feeGenerated = true;
      } else {
        if (existingTrainingInvoice && existingTrainingInvoiceRef) {
          const isPaid =
            existingTrainingInvoice.status === 'LUNAS' ||
            existingTrainingInvoice.status === 'SEBAGIAN' ||
            (typeof existingTrainingInvoice.paidAmount === 'number' && existingTrainingInvoice.paidAmount > 0);
          if (isPaid) {
            const err: any = new Error(
              `CONFLICT: Tidak dapat mengubah presensi ke TIDAK_HADIR karena tagihan latihan ${existingTrainingInvoice.id} sudah dibayar (${existingTrainingInvoice.status}). Batalkan pembayaran terlebih dahulu.`
            );
            err.statusCode = 409;
            err.code = 'INVOICE_ALREADY_PAID';
            throw err;
          }
          transaction.delete(existingTrainingInvoiceRef);
          cancelledInvoiceId = existingTrainingInvoice.id;
        }
        feeGenerated = false;
        resultInvoice = undefined;
      }

      const writeAttId = existingAttendance?.id || deterministicAttId;
      const writeAttRef = this.db.collection('attendances').doc(writeAttId);
      const newAttendance: Attendance = {
        id: writeAttId,
        studentId: student.id,
        studentName: student.name,
        classGroupId: student.classGroupId,
        date: payload.date,
        checkInTime: payload.checkInTime || new Date().toTimeString().slice(0, 5),
        status: payload.status,
        feeGenerated,
        method: payload.method || existingAttendance?.method || 'MANUAL',
        ...(payload.notes !== undefined
          ? { notes: payload.notes }
          : existingAttendance?.notes
            ? { notes: existingAttendance.notes }
            : {}),
      };

      transaction.set(writeAttRef, stripUndefined(newAttendance), { merge: true });

      return {
        attendance: newAttendance,
        feeGenerated,
        invoice: resultInvoice,
        ...(cancelledInvoiceId ? { cancelledInvoiceId } : {}),
      };
    });
  }

  /**
   * ATOMIC DELETE ATTENDANCE + PAID TRAINING INVOICE GUARD (NEW-H-02)
   */
  async deleteAttendanceAtomicTransaction(attendanceId: string): Promise<DeleteAttendanceTransactionResult> {
    const cleanId = attendanceId.trim();
    const attRef = this.db.collection('attendances').doc(cleanId);
    const preSnap = await attRef.get();
    if (!preSnap.exists) {
      const err: any = new Error(`NOT_FOUND: Catatan presensi ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }
    const preAtt = { ...(preSnap.data() as Attendance), id: preSnap.id };
    const compactDate = preAtt.date.replace(/-/g, '');
    const deterministicInvoiceId = `INV-LAT-${preAtt.studentId}-${compactDate}`;

    const preInvSnap = await this.db
      .collection('invoices')
      .where('studentId', '==', preAtt.studentId)
      .get();
    const candidateInvoiceIds = new Set<string>([deterministicInvoiceId]);
    preInvSnap.forEach((docSnap) => {
      const inv = docSnap.data() as Invoice;
      if (inv?.type === 'Latihan' && inv?.attendanceDate === preAtt.date) {
        candidateInvoiceIds.add(docSnap.id);
      }
    });

    return await this.db.runTransaction(async (transaction: Transaction) => {
      const attSnap = await transaction.get(attRef);
      if (!attSnap.exists) {
        const err: any = new Error(`NOT_FOUND: Catatan presensi ${cleanId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const currentAtt = { ...(attSnap.data() as Attendance), id: attSnap.id };

      const relatedRefsToDelete: Array<{ id: string; ref: FirebaseFirestore.DocumentReference }> = [];
      for (const invId of candidateInvoiceIds) {
        const invRef = this.db.collection('invoices').doc(invId);
        const invSnap = await transaction.get(invRef);
        if (!invSnap.exists) continue;
        const inv = { ...(invSnap.data() as Invoice), id: invSnap.id };
        if (
          inv.studentId === currentAtt.studentId &&
          inv.type === 'Latihan' &&
          (inv.attendanceDate === currentAtt.date || inv.id === deterministicInvoiceId)
        ) {
          const isPaid =
            inv.status === 'LUNAS' ||
            inv.status === 'SEBAGIAN' ||
            (typeof inv.paidAmount === 'number' && inv.paidAmount > 0);
          if (isPaid) {
            const err: any = new Error(
              `CONFLICT: Tidak dapat menghapus presensi ${cleanId} karena tagihan latihan ${inv.id} sudah dibayar (${inv.status}). Batalkan pembayaran terlebih dahulu.`
            );
            err.statusCode = 409;
            err.code = 'INVOICE_ALREADY_PAID';
            throw err;
          }
          relatedRefsToDelete.push({ id: inv.id, ref: invRef });
        }
      }

      transaction.delete(attRef);
      for (const item of relatedRefsToDelete) {
        transaction.delete(item.ref);
      }

      return {
        success: true,
        deletedAttendanceId: cleanId,
        deletedInvoiceId: relatedRefsToDelete[0]?.id,
      };
    });
  }

  /**
   * ATOMIC PAYMENT VERIFICATION REJECTION (M-04)
   * Mencegah race condition approve vs reject melalui satu transaksi Firestore.
   */
  async rejectPaymentVerificationAtomicTransaction(
    payload: RejectVerificationPayload
  ): Promise<PaymentVerificationRequest> {
    const cleanReqId = (payload.requestId || '').trim();
    const reqRef = this.db.collection('paymentVerificationRequests').doc(cleanReqId);

    return await this.db.runTransaction(async (transaction: Transaction) => {
      const reqSnap = await transaction.get(reqRef);
      if (!reqSnap.exists) {
        const err: any = new Error(`NOT_FOUND: Permintaan verifikasi ${cleanReqId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }

      const currentReq = reqSnap.data() as PaymentVerificationRequest;
      if (currentReq.status !== 'MENUNGGU_VERIFIKASI') {
        const err: any = new Error(
          `INVALID_STATE: Permintaan berstatus ${currentReq.status}, tidak dapat ditolak ulang`
        );
        err.statusCode = 409;
        err.code = 'INVALID_STATE';
        throw err;
      }

      const nowIso = new Date().toISOString();
      const updatedRequest: PaymentVerificationRequest = {
        ...currentReq,
        status: 'DITOLAK',
        rejectionReason:
          payload.reason?.trim() || 'Bukti transfer tidak sesuai / dana belum masuk rekening kasir.',
        verifiedAt: nowIso,
        verifiedBy: payload.staffName || 'Admin BFA',
        updatedAt: nowIso,
      };

      transaction.set(reqRef, stripUndefined(updatedRequest), { merge: true });
      return updatedRequest;
    });
  }

  /**
   * ATOMIC STUDENT REGISTRATION & COUNTER INCREMENT (FIREBASE ADMIN SDK TRANSACTION)
   * Menjamin keterbacaan counter dan dokumen siswa secara atomik dalam 1 transaksi db.runTransaction().
   * Memisahkan PII (/private/pii) dan kredensial sandi (/private/security).
   */
  async registerStudentAtomic(
    payload: Partial<Student>,
    registeredByRole: 'admin' | 'public' = 'public'
  ): Promise<{ student: Student; generatedId: string }> {
    if (!this.isRegistrationEnabled()) {
      throw createRegistrationDisabledError();
    }

    // NEW-M-03: Hitung async scrypt SEBELUM memasuki transaksi Firestore agar tidak memblokir event loop
    const rawCustomPassword =
      typeof payload.customPassword === 'string' && payload.customPassword.trim().length > 0
        ? payload.customPassword.trim()
        : undefined;
    const precomputedHash = rawCustomPassword ? await hashPasswordAsync(rawCustomPassword) : undefined;

    return await this.db.runTransaction(async (transaction: Transaction) => {
      const counterRef = this.db.collection('system').doc('student_counter');
      const studentsCollRef = this.db.collection('students');

      // 1. READ PHASE: Read system counter doc inside transaction
      let counterSnap;
      try {
        counterSnap = await transaction.get(counterRef);
      } catch (err: any) {
        const counterErr: any = new Error(
          `[Atomic Transaction] Gagal memverifikasi counter siswa dari Firestore Admin SDK: ${err?.message || err}. Registrasi dibatalkan.`
        );
        counterErr.code = 'COUNTER_UNVERIFIED';
        counterErr.statusCode = 503;
        throw counterErr;
      }

      // 2. READ PHASE: Scan existing students inside transaction to establish high-water mark sequence
      let maxDocSeq = 0;
      try {
        const studentsSnap = await transaction.get(studentsCollRef);
        studentsSnap.forEach((docSnap) => {
          const rawId = docSnap.id || docSnap.data()?.id || '';
          const match = String(rawId).match(/^BFA-(\d+)$/i);
          if (match) {
            const num = parseInt(match[1], 10);
            if (!isNaN(num) && num > maxDocSeq) {
              maxDocSeq = num;
            }
          }
        });
      } catch (err: any) {
        const scanErr: any = new Error(
          `[Atomic Transaction] Gagal membaca koleksi siswa dari Firestore Admin SDK: ${err?.message || err}. Registrasi dibatalkan untuk mencegah duplikasi.`
        );
        scanErr.code = 'COUNTER_UNVERIFIED';
        scanErr.statusCode = 503;
        throw scanErr;
      }

      const floor = getFloorSequenceForStore(this);
      const currentSequence = resolveEffectiveStudentCounterSequence(
        counterSnap.exists ? (counterSnap.data() as Record<string, any>) : null,
        maxDocSeq,
        floor
      );

      let nextSequence = currentSequence + 1;
      let candidateId = `BFA-${String(nextSequence).padStart(3, '0')}`;
      let candidateRef = studentsCollRef.doc(candidateId);

      // 3. READ PHASE: Check candidate document ID uniqueness inside transaction
      let candidateSnap;
      try {
        candidateSnap = await transaction.get(candidateRef);
        let attempts = 0;
        while (candidateSnap.exists && attempts < 100) {
          attempts++;
          nextSequence++;
          candidateId = `BFA-${String(nextSequence).padStart(3, '0')}`;
          candidateRef = studentsCollRef.doc(candidateId);
          candidateSnap = await transaction.get(candidateRef);
        }

        if (candidateSnap.exists) {
          throw new Error(`[Atomic Transaction] Konflik keunikan ID: Gagal menemukan ID siswa unik setelah ${attempts} percobaan.`);
        }
      } catch (err: any) {
        if (!err?.message?.includes('Konflik keunikan ID')) {
          const checkErr: any = new Error(
            `[Atomic Transaction] Gagal memverifikasi keunikan ID siswa di Firestore: ${err?.message || err}.`
          );
          checkErr.code = 'COUNTER_UNVERIFIED';
          checkErr.statusCode = 503;
          throw checkErr;
        }
        throw err;
      }

      const nowIso = new Date().toISOString();
      const initialRegStatus: RegistrationStatus = registeredByRole === 'admin' ? 'DISETUJUI' : 'MENUNGGU_VERIFIKASI';

      const {
        id: _ignoreId,
        registrationStatus: _ignoreRegStatus,
        verifiedAt: _ignoreVerifiedAt,
        verifiedBy: _ignoreVerifiedBy,
        customPassword: _ignoreCustomPass,
        ...safePayload
      } = payload;

      // H-01: Dokumen root /students/{id} TIDAK boleh menyimpan PII (phone, birthPlace, birthDate, documents) atau customPassword
      const { publicStudent, piiSubdoc } = stripStudentSecretFieldsForPublicDoc(safePayload);
      const hasCustomPassword = Boolean(precomputedHash);

      const finalStudent: Student = {
        ...publicStudent,
        id: candidateId,
        joinedDate: payload.joinedDate || nowIso.split('T')[0],
        registrationStatus: initialRegStatus,
        status: (payload.status as any) || 'Aktif',
        hasCustomPassword,
        ...(registeredByRole === 'admin'
          ? {
              verifiedAt: payload.verifiedAt || nowIso,
              verifiedBy: payload.verifiedBy || 'SYSTEM_ADMIN_BFA',
            }
          : {}),
      } as Student;

      // 4. WRITE PHASE: Execute all atomic commits (transaction.set) after all reads finish
      transaction.set(
        counterRef,
        {
          value: nextSequence,
          lastSequence: nextSequence,
          lastAllocatedId: candidateId,
          updatedAt: nowIso,
        },
        { merge: true }
      );

      transaction.set(candidateRef, stripUndefined(finalStudent), { merge: true });

      // Subkoleksi PII terisolasi dari Coach (/students/{id}/private/pii)
      const piiRef = candidateRef.collection('private').doc('pii');
      transaction.set(
        piiRef,
        stripUndefined({
          ...piiSubdoc,
          updatedAt: nowIso,
        }),
        { merge: true }
      );

      // NEW-M-06: Indeks lookup O(1) parentPhoneIndex/{phoneHash}
      const normPhone = piiSubdoc.phone ? normalizePhoneNumber(piiSubdoc.phone) : '';
      if (normPhone) {
        const phoneIdxRef = this.db.collection('parentPhoneIndex').doc(hashPhoneForIndex(normPhone));
        transaction.set(
          phoneIdxRef,
          {
            studentIds: FieldValue.arrayUnion(candidateId),
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      // Subkoleksi keamanan sandi terisolasi (H-05 & NEW-M-03: salted async scrypt hash)
      if (hasCustomPassword && precomputedHash) {
        const securityRef = candidateRef.collection('private').doc('security');
        transaction.set(
          securityRef,
          {
            passwordHash: precomputedHash,
            hashAlgorithm: 'scrypt',
            updatedAt: nowIso,
            updatedBy: registeredByRole === 'admin' ? 'SYSTEM_ADMIN_BFA' : 'SELF_REGISTRATION',
          },
          { merge: true }
        );
      }

      return { student: finalStudent, generatedId: candidateId };
    });
  }
}


