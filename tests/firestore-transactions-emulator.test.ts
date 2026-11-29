/**
 * BFA HUB — R-07 LIVE FIRESTORE TRANSACTIONS EMULATOR INTEGRATION SUITE
 * Mode: STRICT LOCAL-ONLY · EMULATOR-ONLY (demo-bfa-hub) · ZERO CLOUD/PRODUCTION/LEGACY
 *
 * Arsitektur Keamanan & Isolasi:
 * 1. ZERO static runtime import firebase-admin atau src/server/* sebelum 4 gerbang preflight lulus.
 * 2. Preflight memverifikasi cloud/credential guard, strict 127.0.0.1 isolation,
 *    identitas 2-langkah Auth Emulator (9099) & Firestore Emulator (8085) dengan timeout <= 1500ms.
 * 3. Dedicated emulator attestation bersifat jujur terhadap trust boundary (container single-UID ->
 *    provenanceAuthenticated=false -> Skenario counter global 1.2 & 1.3 DEFERRED; system/student_counter
 *    TIDAK PERNAH disentuh).
 * 4. parentPhoneIndex cleanup:
 *    - ZERO post-write .get() untuk mengklaim kepemilikan mutasi.
 *    - Grup 1-9 WAJIB phoneHash khusus RUN_ID (forbidPreExisting=true -> SHARED_BASELINE_WRITE_FORBIDDEN).
 *    - Pemulihan baseline pra-eksis WAJIB berbasis AtomicWriteProof (CAS lastUpdateTime + WriteResult.writeTime)
 *      dan kloning/kanonikalisasi bertipe Firestore native secara lossless.
 *    - Pemeriksaan updateTime, seluruh field (termasuk updatedAt), keputusan restore/delete, dan penulisan
 *      berjalan dalam SATU db.runTransaction() secara fail-closed.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type {
  DocumentReference,
  FieldValue,
  Firestore,
  GeoPoint,
  Timestamp,
} from 'firebase-admin/firestore';
import type { Auth } from 'firebase-admin/auth';
import type { Invoice, PaymentVerificationRequest, Student } from '../src/types';
import {
  EMULATOR_AUTH_HOST,
  EMULATOR_AUTH_PORT,
  EMULATOR_FIRESTORE_HOST,
  EMULATOR_FIRESTORE_PORT,
  EMULATOR_PROJECT_ID,
  assertEmulatorSuiteReachable,
  assertForbiddenCloudTargetEnvAbsent,
  assertTrustedBackendIsolationGuard,
  getTrustedAdminInstance,
  isEmulatorBlockedError,
  isTrustedAdminSdkLoaded,
} from './backend-simulator/trustedBackend';

// ============================================================================
// 1. TIPE KONTRAK BASELINE FIRESTORE-NATIVE & ATOMIC WRITE PROOF
// ============================================================================

class UnsupportedBaselineTypeError extends Error {
  constructor(path: string, reason: string) {
    super(`[BaselineTypeGuard] Field "${path}" tidak dapat dipulihkan secara lossless: ${reason}`);
    this.name = 'UnsupportedBaselineTypeError';
  }
}

class SharedBaselineWriteForbiddenError extends Error {
  public readonly code = 'SHARED_BASELINE_WRITE_FORBIDDEN' as const;
  constructor(phoneHash: string) {
    super(
      `[SHARED_BASELINE_WRITE_FORBIDDEN] parentPhoneIndex/${phoneHash} sudah ada sebelum run; ` +
        `pengujian live write WAJIB memakai phoneHash khusus RUN_ID yang belum ada.`
    );
    this.name = 'SharedBaselineWriteForbiddenError';
  }
}

interface FirestoreRuntimeCtors {
  Timestamp: typeof import('firebase-admin/firestore').Timestamp;
  GeoPoint: typeof import('firebase-admin/firestore').GeoPoint;
  DocumentReference: typeof import('firebase-admin/firestore').DocumentReference;
  FieldValue: typeof import('firebase-admin/firestore').FieldValue;
}

type CommitProofSource =
  | 'ATOMIC_CREATE_WRITE_RESULT'
  | 'ATOMIC_PRECONDITION_UPDATE_WRITE_RESULT'
  | 'CO_COMMITTED_SIBLING_PII_PROOF';

/**
 * Bukti mutasi atomik server-authoritative (TIDAK PERNAH dibuat dari .get() pasca-operasi).
 * Hanya sah dari WriteResult.writeTime (CAS lastUpdateTime / create) atau transaksi co-committed /private/pii.
 */
interface AtomicWriteProof {
  readonly verified: true;
  readonly source: CommitProofSource;
  readonly preWritePreconditionVerified: boolean;
  /** Nilai ISO aktual yang benar-benar ditulis saat commit CAS (Kondisi 1 untuk verifikasi 10.H.2) */
  readonly writtenUpdatedAtIso: string;
  readonly writtenUpdatedAtCanonical: string;
  readonly serverWriteTimeKey: string | null;
  readonly serverWriteTime: Timestamp | null;
  readonly coCommittedPiiStudentId?: string;
  readonly mutationCount: number;
}

interface PhoneIndexBaseline {
  phoneHash: string;
  existedBeforeRun: boolean;
  runExclusiveVerifiedAbsent: boolean;
  rawDocData: Record<string, unknown> | null;
  canonicalPayload: string | null;
  hasUpdatedAtField: boolean;
  baselineUpdatedAtCanonical: string | null;
  baselineUpdateTime: Timestamp | null;
  baselineUpdateTimeKey: string | null;
  baselineStudentIds: string[];
  atomicWriteProof: AtomicWriteProof | null;
  unprovenBackendWriteAttempted: boolean;
  captureAnomaly: string | null;
}

interface RunInventory {
  runStartedAtIso: string;
  studentIds: Set<string>;
  invoiceIds: Set<string>;
  paymentIds: Set<string>;
  mutationIds: Set<string>;
  pvrIds: Set<string>;
  attendanceIds: Set<string>;
  coachIds: Set<string>;
  scheduleIds: Set<string>;
  phoneIndexBaselines: Map<string, PhoneIndexBaseline>;
}

interface CleanupAuditReport {
  passed: boolean;
  deletedDocs: number;
  restoredBaselines: number;
  cleanupErrors: string[];
  baselineAnomalies: string[];
  unverifiedOrphans: string[];
  residualPaths: string[];
}

interface ScenarioRecord {
  id: string;
  name: string;
  status: 'PASS' | 'FAIL' | 'DEFERRED';
  detail: string;
}

// ============================================================================
// 2. FIRESTORE-NATIVE LOSSLESS CLONE & TAGGED CANONICALIZATION
// ============================================================================

function isPlainObjectStrict(val: unknown): val is Record<string, unknown> {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function assertNoAccessorProperties(obj: Record<string, unknown>, path: string): void {
  for (const key of Object.keys(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || typeof desc.get === 'function' || typeof desc.set === 'function') {
      throw new UnsupportedBaselineTypeError(`${path}.${key}`, 'properti accessor/getter/setter tidak diizinkan');
    }
  }
}

function isFirestoreTimestamp(v: unknown, ctors: FirestoreRuntimeCtors): v is Timestamp {
  return v instanceof ctors.Timestamp;
}

function isFirestoreGeoPoint(v: unknown, ctors: FirestoreRuntimeCtors): v is GeoPoint {
  return v instanceof ctors.GeoPoint;
}

function isFirestoreDocRef(v: unknown, ctors: FirestoreRuntimeCtors): v is DocumentReference {
  return v instanceof ctors.DocumentReference;
}

function isFirestoreVectorValue(v: unknown): v is { toArray: () => number[]; isEqual: (other: unknown) => boolean } {
  if (typeof v !== 'object' || v === null) return false;
  const ctorName = (v as any).constructor?.name;
  return ctorName === 'VectorValue' && typeof (v as any).toArray === 'function';
}

function isFirestoreBytesLike(v: unknown): v is Uint8Array | Buffer | { toUint8Array: () => Uint8Array } {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return true;
  return typeof v === 'object' && v !== null && typeof (v as any).toUint8Array === 'function';
}

function cloneFirestoreValue<T>(
  value: T,
  ctors: FirestoreRuntimeCtors,
  path: string = '$',
  seen: WeakSet<object> = new WeakSet()
): T {
  if (value === undefined) {
    throw new UnsupportedBaselineTypeError(path, 'nilai undefined tidak valid pada dokumen Firestore');
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') {
    return value;
  }
  if (typeof value !== 'object') {
    throw new UnsupportedBaselineTypeError(path, `tipe JS "${typeof value}" tidak didukung Firestore`);
  }

  if (isFirestoreTimestamp(value, ctors)) {
    return new ctors.Timestamp(value.seconds, value.nanoseconds) as unknown as T;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw new UnsupportedBaselineTypeError(path, 'Invalid Date (NaN) tidak dapat dipulihkan');
    }
    return new Date(ms) as unknown as T;
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.from(value) as unknown as T;
  }
  if (value instanceof Uint8Array) {
    return Uint8Array.from(value) as unknown as T;
  }
  if (isFirestoreBytesLike(value)) {
    return Uint8Array.from((value as any).toUint8Array()) as unknown as T;
  }
  if (isFirestoreGeoPoint(value, ctors)) {
    return new ctors.GeoPoint(value.latitude, value.longitude) as unknown as T;
  }
  if (isFirestoreDocRef(value, ctors)) {
    return value;
  }
  if (isFirestoreVectorValue(value)) {
    const arr = value.toArray();
    if (!Array.isArray(arr) || !arr.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      throw new UnsupportedBaselineTypeError(path, 'VectorValue berisi elemen non-finite');
    }
    return ctors.FieldValue.vector([...arr]) as unknown as T;
  }

  if (seen.has(value as object)) {
    throw new UnsupportedBaselineTypeError(path, 'circular reference terdeteksi');
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    const out = value.map((item, idx) => cloneFirestoreValue(item, ctors, `${path}[${idx}]`, seen));
    seen.delete(value as object);
    return out as unknown as T;
  }

  if (!isPlainObjectStrict(value)) {
    const ctorName = (value as any).constructor?.name || 'UnknownPrototype';
    throw new UnsupportedBaselineTypeError(path, `instance non-Firestore "${ctorName}" tidak didukung`);
  }
  assertNoAccessorProperties(value, path);

  const clonedObj: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    clonedObj[key] = cloneFirestoreValue(value[key], ctors, `${path}.${key}`, seen);
  }
  seen.delete(value as object);
  return clonedObj as unknown as T;
}

function canonicalFirestoreValue(
  value: unknown,
  ctors: FirestoreRuntimeCtors,
  path: string = '$',
  seen: WeakSet<object> = new WeakSet()
): string {
  if (value === undefined) {
    throw new UnsupportedBaselineTypeError(path, 'nilai undefined tidak valid pada dokumen Firestore');
  }
  if (value === null) return '["$null"]';
  if (typeof value === 'boolean') return JSON.stringify(['$bool', value]);
  if (typeof value === 'string') return JSON.stringify(['$str', value]);
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '["$num","NaN"]';
    if (value === Infinity) return '["$num","Infinity"]';
    if (value === -Infinity) return '["$num","-Infinity"]';
    if (Object.is(value, -0)) return '["$num","-0"]';
    return JSON.stringify(['$num', value]);
  }
  if (typeof value !== 'object') {
    throw new UnsupportedBaselineTypeError(path, `tipe JS "${typeof value}" tidak didukung`);
  }

  if (isFirestoreTimestamp(value, ctors)) {
    return JSON.stringify(['$timestamp', value.seconds, value.nanoseconds]);
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw new UnsupportedBaselineTypeError(path, 'Invalid Date (NaN)');
    }
    return JSON.stringify(['$date', ms]);
  }
  if (Buffer.isBuffer(value)) {
    return JSON.stringify(['$bytes', value.toString('base64')]);
  }
  if (value instanceof Uint8Array) {
    return JSON.stringify(['$bytes', Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')]);
  }
  if (isFirestoreBytesLike(value)) {
    const u8 = (value as any).toUint8Array();
    return JSON.stringify(['$bytes', Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64')]);
  }
  if (isFirestoreGeoPoint(value, ctors)) {
    const lat = Object.is(value.latitude, -0) ? '-0' : value.latitude;
    const lng = Object.is(value.longitude, -0) ? '-0' : value.longitude;
    return JSON.stringify(['$geopoint', lat, lng]);
  }
  if (isFirestoreDocRef(value, ctors)) {
    return JSON.stringify(['$docref', value.path]);
  }
  if (isFirestoreVectorValue(value)) {
    return JSON.stringify(['$vector', value.toArray().map((n) => (Object.is(n, -0) ? '-0' : n))]);
  }

  if (seen.has(value as object)) {
    throw new UnsupportedBaselineTypeError(path, 'circular reference terdeteksi');
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    const items = value.map((item, idx) => canonicalFirestoreValue(item, ctors, `${path}[${idx}]`, seen));
    seen.delete(value as object);
    return `["$arr",[${items.join(',')}]]`;
  }

  if (!isPlainObjectStrict(value)) {
    const ctorName = (value as any).constructor?.name || 'UnknownPrototype';
    throw new UnsupportedBaselineTypeError(path, `instance non-Firestore "${ctorName}" tidak didukung`);
  }
  assertNoAccessorProperties(value, path);

  const keys = Object.keys(value).sort();
  const pairs = keys.map(
    (k) => `${JSON.stringify(k)}:${canonicalFirestoreValue(value[k], ctors, `${path}.${k}`, seen)}`
  );
  seen.delete(value as object);
  return `["$map",{${pairs.join(',')}}]`;
}

function formatUpdateTimeKey(ts?: Timestamp | null): string | null {
  if (!ts) return null;
  return `${ts.seconds}.${String(ts.nanoseconds).padStart(9, '0')}`;
}

function validateParentPhoneIndexContract(
  data: Record<string, unknown>,
  ctors: FirestoreRuntimeCtors,
  phoneHash: string
): { valid: boolean; reason?: string; studentIds: string[] } {
  try {
    canonicalFirestoreValue(data, ctors, `parentPhoneIndex/${phoneHash}`);
  } catch (err: any) {
    return { valid: false, reason: err?.message || String(err), studentIds: [] };
  }
  if (Object.prototype.hasOwnProperty.call(data, 'studentIds')) {
    const rawIds = data.studentIds;
    if (!Array.isArray(rawIds) || !rawIds.every((id) => typeof id === 'string')) {
      return {
        valid: false,
        reason: `field studentIds bukan string[] valid pada parentPhoneIndex/${phoneHash}`,
        studentIds: [],
      };
    }
    return { valid: true, studentIds: [...rawIds] };
  }
  return { valid: true, studentIds: [] };
}

// ============================================================================
// 3. DEDICATED EMULATOR ISOLATION EVALUATION (HONEST TRUST BOUNDARY)
// ============================================================================

interface DedicatedEmulatorAssessment {
  localHeuristicsPassed: boolean;
  externalProvenanceAuthorityAvailable: boolean;
  provenanceAuthenticated: boolean;
  currentUid: number | null;
  checks: Record<string, boolean | string>;
  reason: string;
}

async function evaluateDedicatedEmulatorIsolation(
  db: Firestore,
  adminAuth: Auth
): Promise<DedicatedEmulatorAssessment> {
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const checks: Record<string, boolean | string> = {
    uid: currentUid !== null ? String(currentUid) : 'unknown',
    project: EMULATOR_PROJECT_ID,
    emulatorHostsLoopbackOnly:
      process.env.FIREBASE_AUTH_EMULATOR_HOST === `${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT}` &&
      process.env.FIRESTORE_EMULATOR_HOST === `${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT}`,
  };

  // Heuristik lokal: periksa proses induk firebase emulators:exec di /proc
  let hasFirebaseExecParent = false;
  let hasImportOrExportFlag = false;
  try {
    let pid = process.ppid;
    for (let depth = 0; depth < 8 && pid > 1; depth++) {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmdline.includes('emulators:exec') && cmdline.includes(EMULATOR_PROJECT_ID)) {
        hasFirebaseExecParent = true;
        if (cmdline.includes('--import') || cmdline.includes('--export-on-exit')) {
          hasImportOrExportFlag = true;
        }
        break;
      }
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      const fields = stat.slice(rparen + 2).split(' ');
      pid = Number(fields[1]) || 0;
    }
  } catch {
    hasFirebaseExecParent = false;
  }
  checks.hasFirebaseExecParent = hasFirebaseExecParent;
  checks.noImportOrExportFlag = !hasImportOrExportFlag;

  // Periksa kondisi kosong awal 10 target koleksi/auth (read-only)
  const targetCollections = [
    'students',
    'invoices',
    'invoicePayments',
    'cashMutations',
    'paymentVerificationRequests',
    'attendances',
    'coaches',
    'trainingSchedules',
    'parentPhoneIndex',
    'system',
  ];
  let allTargetsEmpty = true;
  for (const coll of targetCollections) {
    const snap = await db.collection(coll).limit(1).get();
    if (!snap.empty) {
      allTargetsEmpty = false;
      break;
    }
  }
  const authList = await adminAuth.listUsers(1);
  if (authList.users.length > 0) allTargetsEmpty = false;
  checks.initialEmulatorEmpty = allTargetsEmpty;

  const localHeuristicsPassed =
    checks.emulatorHostsLoopbackOnly === true &&
    hasFirebaseExecParent &&
    !hasImportOrExportFlag &&
    allTargetsEmpty;

  // Trust boundary jujur: container single-UID tidak memiliki otoritas provenance eksternal terpisah.
  // Oleh karena itu provenanceAuthenticated WAJIB false -> skenario counter global 1.2 & 1.3 DEFERRED.
  const externalProvenanceAuthorityAvailable = false;
  const provenanceAuthenticated = false;

  return {
    localHeuristicsPassed,
    externalProvenanceAuthorityAvailable,
    provenanceAuthenticated,
    currentUid,
    checks,
    reason:
      'Single-UID local container tanpa otoritas provenance lintas batas kepercayaan; ' +
      'counter global system/student_counter (1.2 & 1.3) dipertahankan DEFERRED secara fail-closed.',
  };
}

// ============================================================================
// 4. INVENTORY, BASELINE CAPTURE, ATOMIC CAS MUTATION, & STRICT CLEANUP
// ============================================================================

function createEmptyInventory(): RunInventory {
  return {
    runStartedAtIso: new Date().toISOString(),
    studentIds: new Set<string>(),
    invoiceIds: new Set<string>(),
    paymentIds: new Set<string>(),
    mutationIds: new Set<string>(),
    pvrIds: new Set<string>(),
    attendanceIds: new Set<string>(),
    coachIds: new Set<string>(),
    scheduleIds: new Set<string>(),
    phoneIndexBaselines: new Map<string, PhoneIndexBaseline>(),
  };
}

async function capturePhoneIndexBaseline(
  db: Firestore,
  inv: RunInventory,
  phoneHash: string,
  ctors: FirestoreRuntimeCtors,
  options: { requireAbsentForLiveWrite?: boolean } = {}
): Promise<void> {
  if (inv.phoneIndexBaselines.has(phoneHash)) return;
  const snap = await db.collection('parentPhoneIndex').doc(phoneHash).get();
  if (!snap.exists) {
    inv.phoneIndexBaselines.set(phoneHash, {
      phoneHash,
      existedBeforeRun: false,
      runExclusiveVerifiedAbsent: Boolean(options.requireAbsentForLiveWrite),
      rawDocData: null,
      canonicalPayload: null,
      hasUpdatedAtField: false,
      baselineUpdatedAtCanonical: null,
      baselineUpdateTime: null,
      baselineUpdateTimeKey: null,
      baselineStudentIds: [],
      atomicWriteProof: null,
      unprovenBackendWriteAttempted: false,
      captureAnomaly: null,
    });
    return;
  }

  if (options.requireAbsentForLiveWrite) {
    throw new SharedBaselineWriteForbiddenError(phoneHash);
  }

  const raw = (snap.data() || {}) as Record<string, unknown>;
  const contract = validateParentPhoneIndexContract(raw, ctors, phoneHash);
  if (!contract.valid) {
    inv.phoneIndexBaselines.set(phoneHash, {
      phoneHash,
      existedBeforeRun: true,
      runExclusiveVerifiedAbsent: false,
      rawDocData: null,
      canonicalPayload: null,
      hasUpdatedAtField: Object.prototype.hasOwnProperty.call(raw, 'updatedAt'),
      baselineUpdatedAtCanonical: null,
      baselineUpdateTime: snap.updateTime ?? null,
      baselineUpdateTimeKey: formatUpdateTimeKey(snap.updateTime),
      baselineStudentIds: [],
      atomicWriteProof: null,
      unprovenBackendWriteAttempted: false,
      captureAnomaly: `Kontrak baseline tidak valid pada parentPhoneIndex/${phoneHash}: ${contract.reason}`,
    });
    return;
  }

  const cloned = cloneFirestoreValue(raw, ctors, `parentPhoneIndex/${phoneHash}`);
  const hasUpdatedAtField = Object.prototype.hasOwnProperty.call(cloned, 'updatedAt');
  inv.phoneIndexBaselines.set(phoneHash, {
    phoneHash,
    existedBeforeRun: true,
    runExclusiveVerifiedAbsent: false,
    rawDocData: cloned,
    canonicalPayload: canonicalFirestoreValue(cloned, ctors, `parentPhoneIndex/${phoneHash}`),
    hasUpdatedAtField,
    baselineUpdatedAtCanonical: hasUpdatedAtField
      ? canonicalFirestoreValue(cloned.updatedAt, ctors, `parentPhoneIndex/${phoneHash}.updatedAt`)
      : '<ABSENT>',
    baselineUpdateTime: snap.updateTime ?? null,
    baselineUpdateTimeKey: formatUpdateTimeKey(snap.updateTime),
    baselineStudentIds: [...contract.studentIds],
    atomicWriteProof: null,
    unprovenBackendWriteAttempted: false,
    captureAnomaly: null,
  });
}

async function registerRunExclusivePhoneHash(
  db: Firestore,
  inv: RunInventory,
  rawPhone: string,
  normalizePhoneNumber: (p: string) => string,
  hashPhoneForIndex: (p: string) => string,
  ctors: FirestoreRuntimeCtors
): Promise<string> {
  const phoneHash = hashPhoneForIndex(normalizePhoneNumber(rawPhone));
  await capturePhoneIndexBaseline(db, inv, phoneHash, ctors, { requireAbsentForLiveWrite: true });
  return phoneHash;
}

function registerCoCommittedPiiProof(
  inv: RunInventory,
  phoneHash: string,
  runStudentId: string
): void {
  const baseline = inv.phoneIndexBaselines.get(phoneHash);
  if (!baseline || baseline.existedBeforeRun || !baseline.runExclusiveVerifiedAbsent) {
    throw new SharedBaselineWriteForbiddenError(phoneHash);
  }
  baseline.atomicWriteProof = {
    verified: true,
    source: 'CO_COMMITTED_SIBLING_PII_PROOF',
    preWritePreconditionVerified: true,
    writtenUpdatedAtIso: '',
    writtenUpdatedAtCanonical: '',
    serverWriteTimeKey: null,
    serverWriteTime: null,
    coCommittedPiiStudentId: runStudentId,
    mutationCount: (baseline.atomicWriteProof?.mutationCount ?? 0) + 1,
  };
}

/**
 * Mutasi terkontrol berbasis server precondition (create / CAS lastUpdateTime).
 * Bukti commit berasal LANGSUNG dari WriteResult.writeTime (ZERO post-write .get()).
 */
async function applyPreconditionGuardedPhoneIndexMutation(
  db: Firestore,
  inv: RunInventory,
  phoneHash: string,
  studentIdsToAppend: string[],
  ctors: FirestoreRuntimeCtors
): Promise<AtomicWriteProof> {
  const baseline = inv.phoneIndexBaselines.get(phoneHash);
  if (!baseline) {
    throw new Error(`Baseline belum di-capture untuk parentPhoneIndex/${phoneHash}`);
  }
  for (const sid of studentIdsToAppend) {
    if (!inv.studentIds.has(sid)) {
      throw new Error(`studentId "${sid}" wajib terdaftar di inv.studentIds sebelum write`);
    }
  }

  const ref = db.collection('parentPhoneIndex').doc(phoneHash);
  const writtenIso = new Date().toISOString();
  const writtenCanonical = canonicalFirestoreValue(
    writtenIso,
    ctors,
    `parentPhoneIndex/${phoneHash}.updatedAt`
  );

  // Kasus 1: Dokumen baru (server precondition exists == false via ref.create)
  if (!baseline.existedBeforeRun && baseline.atomicWriteProof === null) {
    const writeResult = await ref.create({
      studentIds: [...studentIdsToAppend],
      updatedAt: writtenIso,
    });
    const serverWriteTimeKey = formatUpdateTimeKey(writeResult.writeTime);
    if (!serverWriteTimeKey) {
      throw new Error(`Server tidak mengembalikan writeTime pada create parentPhoneIndex/${phoneHash}`);
    }
    const proof: AtomicWriteProof = {
      verified: true,
      source: 'ATOMIC_CREATE_WRITE_RESULT',
      preWritePreconditionVerified: true,
      writtenUpdatedAtIso: writtenIso,
      writtenUpdatedAtCanonical: writtenCanonical,
      serverWriteTimeKey,
      serverWriteTime: writeResult.writeTime,
      mutationCount: 1,
    };
    baseline.atomicWriteProof = proof;
    return proof;
  }

  // Kasus 2: Dokumen pra-eksis / lanjutan rantai CAS { lastUpdateTime }
  const expectedPreconditionTime =
    baseline.atomicWriteProof?.serverWriteTime ?? baseline.baselineUpdateTime;
  if (!expectedPreconditionTime) {
    throw new Error(`lastUpdateTime precondition tidak tersedia untuk parentPhoneIndex/${phoneHash}`);
  }

  const writeResult = await ref.update(
    {
      studentIds: ctors.FieldValue.arrayUnion(...studentIdsToAppend),
      updatedAt: writtenIso,
    },
    { lastUpdateTime: expectedPreconditionTime }
  );
  const serverWriteTimeKey = formatUpdateTimeKey(writeResult.writeTime);
  if (!serverWriteTimeKey) {
    throw new Error(`Server tidak mengembalikan writeTime pada CAS update parentPhoneIndex/${phoneHash}`);
  }
  const proof: AtomicWriteProof = {
    verified: true,
    source: 'ATOMIC_PRECONDITION_UPDATE_WRITE_RESULT',
    preWritePreconditionVerified: true,
    writtenUpdatedAtIso: writtenIso,
    writtenUpdatedAtCanonical: writtenCanonical,
    serverWriteTimeKey,
    serverWriteTime: writeResult.writeTime,
    mutationCount: (baseline.atomicWriteProof?.mutationCount ?? 0) + 1,
  };
  baseline.atomicWriteProof = proof;
  return proof;
}

function markUnprovenBackendPhoneIndexWrite(inv: RunInventory, phoneHash: string): void {
  const baseline = inv.phoneIndexBaselines.get(phoneHash);
  if (!baseline) {
    throw new Error(`markUnprovenBackendPhoneIndexWrite dipanggil sebelum capturePhoneIndexBaseline(${phoneHash})`);
  }
  baseline.unprovenBackendWriteAttempted = true;
  baseline.atomicWriteProof = null;
}

/**
 * STRICT FAIL-CLOSED CLEANUP & VERIFICATION
 * Urutan WAJIB:
 * 1. Cleanup & verifikasi parentPhoneIndex dalam SATU db.runTransaction() per phoneHash
 *    SEBELUM menghapus /students/{id}/private/pii (agar CO_COMMITTED_SIBLING_PII_PROOF valid).
 * 2. Hapus seluruh dokumen terinventarisasi milik RUN_ID (tanpa .catch(() => {})).
 * 3. Re-read independen untuk verifikasi 0 residual, 0 anomaly, 0 orphan, 0 error.
 */
async function executeStrictCleanupAndVerify(
  db: Firestore,
  inv: RunInventory,
  ctors: FirestoreRuntimeCtors
): Promise<CleanupAuditReport> {
  const cleanupErrors: string[] = [];
  const baselineAnomalies: string[] = [];
  const unverifiedOrphans: string[] = [];
  const residualPaths: string[] = [];
  let deletedDocs = 0;
  let restoredBaselines = 0;

  // FASE 1: parentPhoneIndex (dalam satu transaksi per dokumen: baca updateTime + validasi + putuskan + restore/delete)
  for (const [phoneHash, baseline] of inv.phoneIndexBaselines.entries()) {
    try {
      await db.runTransaction(async (tx) => {
        const ref = db.collection('parentPhoneIndex').doc(phoneHash);
        const snap = await tx.get(ref);

        if (baseline.captureAnomaly) {
          baselineAnomalies.push(baseline.captureAnomaly);
          return;
        }

        if (baseline.existedBeforeRun) {
          if (!snap.exists) {
            baselineAnomalies.push(`parentPhoneIndex/${phoneHash}: baseline pra-eksis hilang saat cleanup`);
            return;
          }
          const liveData = (snap.data() || {}) as Record<string, unknown>;
          const liveContract = validateParentPhoneIndexContract(liveData, ctors, phoneHash);
          if (!liveContract.valid) {
            baselineAnomalies.push(
              `parentPhoneIndex/${phoneHash}: payload live melanggar kontrak (${liveContract.reason})`
            );
            return;
          }

          const baseData = baseline.rawDocData!;
          const docAnomalies: string[] = [];
          const docOrphans: string[] = [];
          const allKeys = new Set([...Object.keys(baseData), ...Object.keys(liveData)]);

          for (const k of allKeys) {
            if (k === 'studentIds') continue;

            if (k === 'updatedAt') {
              const liveHasUpdatedAt = Object.prototype.hasOwnProperty.call(liveData, 'updatedAt');
              const liveUpdatedAtCanonical = liveHasUpdatedAt
                ? canonicalFirestoreValue(liveData.updatedAt, ctors, `parentPhoneIndex/${phoneHash}.updatedAt`)
                : '<ABSENT>';
              const liveUpdateTimeKey = formatUpdateTimeKey(snap.updateTime);

              if (baseline.unprovenBackendWriteAttempted || baseline.atomicWriteProof === null) {
                if (liveUpdatedAtCanonical !== baseline.baselineUpdatedAtCanonical) {
                  const tag = baseline.unprovenBackendWriteAttempted
                    ? 'UNPROVEN_MUTATION_OWNERSHIP'
                    : 'EXTERNAL_UPDATEDAT_DRIFT';
                  docAnomalies.push(
                    `parentPhoneIndex/${phoneHash}: ${tag}: updatedAt berubah tanpa AtomicWriteProof (pemulihan dibatalkan)`
                  );
                } else if (
                  baseline.baselineUpdateTimeKey === null ||
                  liveUpdateTimeKey === null ||
                  liveUpdateTimeKey !== baseline.baselineUpdateTimeKey
                ) {
                  const tag = baseline.unprovenBackendWriteAttempted
                    ? 'UNPROVEN_MUTATION_OWNERSHIP'
                    : 'EXTERNAL_UPDATEDAT_DRIFT';
                  docAnomalies.push(
                    `parentPhoneIndex/${phoneHash}: ${tag}: updateTime berubah tanpa AtomicWriteProof (pemulihan dibatalkan)`
                  );
                }
              } else {
                const proof = baseline.atomicWriteProof;
                if (
                  proof.source !== 'ATOMIC_PRECONDITION_UPDATE_WRITE_RESULT' ||
                  liveUpdatedAtCanonical !== proof.writtenUpdatedAtCanonical
                ) {
                  docAnomalies.push(
                    `parentPhoneIndex/${phoneHash}: EXTERNAL_UPDATEDAT_DRIFT: updatedAt menyimpang dari AtomicWriteProof (pemulihan dibatalkan)`
                  );
                } else if (
                  proof.serverWriteTimeKey === null ||
                  liveUpdateTimeKey === null ||
                  liveUpdateTimeKey !== proof.serverWriteTimeKey
                ) {
                  docAnomalies.push(
                    `parentPhoneIndex/${phoneHash}: EXTERNAL_UPDATETIME_DRIFT: updateTime menyimpang dari serverWriteTimeKey pada AtomicWriteProof meski nilai updatedAt sama (pemulihan dibatalkan)`
                  );
                }
              }
              continue;
            }

            const inBase = Object.prototype.hasOwnProperty.call(baseData, k);
            const inLive = Object.prototype.hasOwnProperty.call(liveData, k);
            if (!inBase || !inLive) {
              docAnomalies.push(
                `parentPhoneIndex/${phoneHash}: struktur field "${k}" berubah (inBase=${inBase}, inLive=${inLive})`
              );
            } else {
              const baseCanon = canonicalFirestoreValue(baseData[k], ctors, `parentPhoneIndex/${phoneHash}.${k}`);
              const liveCanon = canonicalFirestoreValue(liveData[k], ctors, `parentPhoneIndex/${phoneHash}.${k}`);
              if (baseCanon !== liveCanon) {
                docAnomalies.push(
                  `parentPhoneIndex/${phoneHash}: nilai/tipe field "${k}" berubah oleh aktor eksternal`
                );
              }
            }
          }

          // Validasi baseline studentIds tetap utuh (termasuk multiplisitas) & seluruh delta ID milik inv.studentIds
          const remainingLive = [...liveContract.studentIds];
          for (const baseId of baseline.baselineStudentIds) {
            const idx = remainingLive.indexOf(baseId);
            if (idx === -1) {
              docAnomalies.push(`parentPhoneIndex/${phoneHash}: baseline studentId "${baseId}" hilang`);
            } else {
              remainingLive.splice(idx, 1);
            }
          }
          for (const extraId of remainingLive) {
            if (!inv.studentIds.has(extraId)) {
              docOrphans.push(`parentPhoneIndex/${phoneHash}: unverified/foreign studentId "${extraId}"`);
            }
          }

          if (docAnomalies.length > 0 || docOrphans.length > 0) {
            baselineAnomalies.push(...docAnomalies);
            unverifiedOrphans.push(...docOrphans);
            // FAIL-CLOSED: batalkan pemulihan; JANGAN menimpa atau menghapus dokumen
            return;
          }

          const liveCanonical = canonicalFirestoreValue(liveData, ctors, `parentPhoneIndex/${phoneHash}`);
          if (liveCanonical !== baseline.canonicalPayload) {
            // NEVER tx.delete() karena existedBeforeRun === true
            tx.set(ref, cloneFirestoreValue(baseData, ctors, `parentPhoneIndex/${phoneHash}`));
            restoredBaselines++;
          }
        } else {
          // baseline.existedBeforeRun === false
          if (!snap.exists) return;

          if (!baseline.runExclusiveVerifiedAbsent) {
            baselineAnomalies.push(
              `parentPhoneIndex/${phoneHash}: dokumen tanpa verifikasi runExclusiveVerifiedAbsent tidak boleh dihapus`
            );
            return;
          }

          const liveData = (snap.data() || {}) as Record<string, unknown>;
          const liveContract = validateParentPhoneIndexContract(liveData, ctors, phoneHash);
          if (!liveContract.valid) {
            baselineAnomalies.push(
              `parentPhoneIndex/${phoneHash}: dokumen baru melanggar kontrak (${liveContract.reason})`
            );
            return;
          }

          const unexpectedKeys = Object.keys(liveData).filter((k) => k !== 'studentIds' && k !== 'updatedAt');
          if (unexpectedKeys.length > 0) {
            baselineAnomalies.push(
              `parentPhoneIndex/${phoneHash}: field eksternal tak terduga [${unexpectedKeys.join(',')}]`
            );
            return;
          }

          const proof = baseline.atomicWriteProof;
          const liveUpdateTimeKey = formatUpdateTimeKey(snap.updateTime);
          const liveUpdatedAtCanonical = Object.prototype.hasOwnProperty.call(liveData, 'updatedAt')
            ? canonicalFirestoreValue(liveData.updatedAt, ctors, `parentPhoneIndex/${phoneHash}.updatedAt`)
            : '<ABSENT>';

          if (!proof || baseline.unprovenBackendWriteAttempted) {
            baselineAnomalies.push(
              `parentPhoneIndex/${phoneHash}: UNPROVEN_MUTATION_OWNERSHIP pada dokumen baru (delete dibatalkan)`
            );
            return;
          }

          if (
            proof.source === 'ATOMIC_CREATE_WRITE_RESULT' ||
            proof.source === 'ATOMIC_PRECONDITION_UPDATE_WRITE_RESULT'
          ) {
            if (
              liveUpdatedAtCanonical !== proof.writtenUpdatedAtCanonical ||
              proof.serverWriteTimeKey === null ||
              liveUpdateTimeKey !== proof.serverWriteTimeKey
            ) {
              baselineAnomalies.push(
                `parentPhoneIndex/${phoneHash}: EXTERNAL_UPDATEDAT_DRIFT pada dokumen baru (delete dibatalkan)`
              );
              return;
            }
          } else if (proof.source === 'CO_COMMITTED_SIBLING_PII_PROOF') {
            const piiRef = db
              .collection('students')
              .doc(proof.coCommittedPiiStudentId!)
              .collection('private')
              .doc('pii');
            const piiSnap = await tx.get(piiRef);
            const piiUpdateTimeKey = piiSnap.exists ? formatUpdateTimeKey(piiSnap.updateTime) : null;
            const piiUpdatedAtCanonical =
              piiSnap.exists && Object.prototype.hasOwnProperty.call(piiSnap.data() || {}, 'updatedAt')
                ? canonicalFirestoreValue(
                    piiSnap.data()!.updatedAt,
                    ctors,
                    `students/${proof.coCommittedPiiStudentId}/private/pii.updatedAt`
                  )
                : '<ABSENT>';
            if (
              !piiSnap.exists ||
              piiUpdateTimeKey === null ||
              piiUpdateTimeKey !== liveUpdateTimeKey ||
              piiUpdatedAtCanonical !== liveUpdatedAtCanonical
            ) {
              baselineAnomalies.push(
                `parentPhoneIndex/${phoneHash}: EXTERNAL_UPDATEDAT_DRIFT/UNPROVEN: updateTime/updatedAt tidak cocok dengan transaksi co-committed /private/pii (delete dibatalkan)`
              );
              return;
            }
          }

          const foreignIds = liveContract.studentIds.filter((id) => !inv.studentIds.has(id));
          if (foreignIds.length > 0) {
            for (const fid of foreignIds) {
              unverifiedOrphans.push(`parentPhoneIndex/${phoneHash}: unverified/foreign studentId "${fid}"`);
            }
            return;
          }

          tx.delete(ref);
          deletedDocs++;
        }
      });
    } catch (err: any) {
      cleanupErrors.push(`parentPhoneIndex/${phoneHash}: ${err?.message || String(err)}`);
    }
  }

  // FASE 2: Hapus dokumen milik RUN_ID pada koleksi lain (ZERO silent catch)
  const deleteRefStrict = async (pathLabel: string, ref: DocumentReference) => {
    try {
      const snap = await ref.get();
      if (snap.exists) {
        await ref.delete();
        deletedDocs++;
      }
    } catch (err: any) {
      cleanupErrors.push(`${pathLabel}: ${err?.message || String(err)}`);
    }
  };

  for (const sId of inv.studentIds) {
    const sRef = db.collection('students').doc(sId);
    await deleteRefStrict(`students/${sId}/private/pii`, sRef.collection('private').doc('pii'));
    await deleteRefStrict(`students/${sId}/private/security`, sRef.collection('private').doc('security'));
    await deleteRefStrict(`students/${sId}`, sRef);
  }
  for (const id of inv.invoiceIds) {
    await deleteRefStrict(`invoices/${id}`, db.collection('invoices').doc(id));
  }
  for (const id of inv.paymentIds) {
    await deleteRefStrict(`invoicePayments/${id}`, db.collection('invoicePayments').doc(id));
  }
  for (const id of inv.mutationIds) {
    await deleteRefStrict(`cashMutations/${id}`, db.collection('cashMutations').doc(id));
  }
  for (const id of inv.pvrIds) {
    await deleteRefStrict(`paymentVerificationRequests/${id}`, db.collection('paymentVerificationRequests').doc(id));
  }
  for (const id of inv.attendanceIds) {
    await deleteRefStrict(`attendances/${id}`, db.collection('attendances').doc(id));
  }
  for (const id of inv.coachIds) {
    const cRef = db.collection('coaches').doc(id);
    await deleteRefStrict(`coaches/${id}/private/contact`, cRef.collection('private').doc('contact'));
    await deleteRefStrict(`coaches/${id}`, cRef);
  }
  for (const id of inv.scheduleIds) {
    await deleteRefStrict(`trainingSchedules/${id}`, db.collection('trainingSchedules').doc(id));
  }

  // FASE 3: Verifikasi pasca-cleanup independen
  const verifyAbsent = async (pathLabel: string, ref: DocumentReference) => {
    try {
      const snap = await ref.get();
      if (snap.exists) residualPaths.push(`${pathLabel} [residual-doc-exists]`);
    } catch (err: any) {
      cleanupErrors.push(`verify:${pathLabel}: ${err?.message || String(err)}`);
    }
  };

  for (const sId of inv.studentIds) {
    const sRef = db.collection('students').doc(sId);
    await verifyAbsent(`students/${sId}/private/pii`, sRef.collection('private').doc('pii'));
    await verifyAbsent(`students/${sId}/private/security`, sRef.collection('private').doc('security'));
    await verifyAbsent(`students/${sId}`, sRef);
  }
  for (const id of inv.invoiceIds) await verifyAbsent(`invoices/${id}`, db.collection('invoices').doc(id));
  for (const id of inv.paymentIds) await verifyAbsent(`invoicePayments/${id}`, db.collection('invoicePayments').doc(id));
  for (const id of inv.mutationIds) await verifyAbsent(`cashMutations/${id}`, db.collection('cashMutations').doc(id));
  for (const id of inv.pvrIds) {
    await verifyAbsent(`paymentVerificationRequests/${id}`, db.collection('paymentVerificationRequests').doc(id));
  }
  for (const id of inv.attendanceIds) await verifyAbsent(`attendances/${id}`, db.collection('attendances').doc(id));
  for (const id of inv.coachIds) await verifyAbsent(`coaches/${id}`, db.collection('coaches').doc(id));
  for (const id of inv.scheduleIds) await verifyAbsent(`trainingSchedules/${id}`, db.collection('trainingSchedules').doc(id));

  for (const [phoneHash, baseline] of inv.phoneIndexBaselines.entries()) {
    try {
      const afterSnap = await db.collection('parentPhoneIndex').doc(phoneHash).get();
      if (baseline.existedBeforeRun) {
        if (!afterSnap.exists) {
          residualPaths.push(`parentPhoneIndex/${phoneHash} [baseline-missing-after-cleanup]`);
        } else if (baseline.canonicalPayload !== null) {
          const afterCanon = canonicalFirestoreValue(
            (afterSnap.data() || {}) as Record<string, unknown>,
            ctors,
            `parentPhoneIndex/${phoneHash}`
          );
          if (afterCanon !== baseline.canonicalPayload) {
            residualPaths.push(`parentPhoneIndex/${phoneHash} [baseline-payload-mismatch]`);
          }
        } else {
          residualPaths.push(`parentPhoneIndex/${phoneHash} [baseline-capture-anomaly]`);
        }
      } else {
        if (afterSnap.exists) {
          residualPaths.push(`parentPhoneIndex/${phoneHash} [residual-doc-exists]`);
        }
      }
    } catch (err: any) {
      cleanupErrors.push(`verify:parentPhoneIndex/${phoneHash}: ${err?.message || String(err)}`);
    }
  }

  const passed =
    cleanupErrors.length === 0 &&
    baselineAnomalies.length === 0 &&
    unverifiedOrphans.length === 0 &&
    residualPaths.length === 0;

  return {
    passed,
    deletedDocs,
    restoredBaselines,
    cleanupErrors,
    baselineAnomalies,
    unverifiedOrphans,
    residualPaths,
  };
}

// ============================================================================
// 5. MAIN ENTRYPOINT — 4-STEP PREFLIGHT SEBELUM DYNAMIC IMPORT SDK
// ============================================================================

async function main(): Promise<void> {
  // GERBANG 1: Tolak variabel cloud / kredensial SEBELUM menyentuh default env atau memuat SDK
  assertForbiddenCloudTargetEnvAbsent();

  // GERBANG 2: Set default emulator lokal hanya bila belum disetel (tidak menutupi env ilegal)
  process.env.GCLOUD_PROJECT ||= EMULATOR_PROJECT_ID;
  process.env.FIREBASE_PROJECT ||= EMULATOR_PROJECT_ID;
  process.env.FIREBASE_AUTH_EMULATOR_HOST ||= `${EMULATOR_AUTH_HOST}:${EMULATOR_AUTH_PORT}`;
  process.env.FIRESTORE_EMULATOR_HOST ||= `${EMULATOR_FIRESTORE_HOST}:${EMULATOR_FIRESTORE_PORT}`;

  // GERBANG 3: Strict 127.0.0.1 loopback & project demo-bfa-hub guard
  assertTrustedBackendIsolationGuard();

  // GERBANG 4: 2-step identity probe Auth (9099) & Firestore (8085) dengan timeout <= 1500ms
  const probe = await assertEmulatorSuiteReachable({
    requireAuth: true,
    requireFirestore: true,
    timeoutMs: 1500,
  });
  assert.equal(probe.authVerified, true, 'Auth Emulator 127.0.0.1:9099 wajib terverifikasi');
  assert.equal(probe.firestoreVerified, true, 'Firestore Emulator 127.0.0.1:8085 wajib terverifikasi');

  // Bukti keras: Firebase Admin SDK belum pernah dimuat sebelum seluruh preflight lulus
  assert.equal(
    isTrustedAdminSdkLoaded(),
    false,
    'Preflight invariant: Firebase Admin SDK belum boleh dimuat sebelum seluruh 4 gerbang preflight lulus'
  );

  // Dynamic import seluruh modul server & konstruktor Firestore SETELAH preflight lulus
  const [
    { FirestoreBackendStore },
    { hashPhoneForIndex },
    { normalizePhoneNumber },
    firestoreRuntime,
  ] = await Promise.all([
    import('../src/server/firestoreBackendStore'),
    import('../src/server/loginRateLimiter'),
    import('../src/utils/phoneUtils'),
    import('firebase-admin/firestore'),
  ]);

  const ctors: FirestoreRuntimeCtors = {
    Timestamp: firestoreRuntime.Timestamp,
    GeoPoint: firestoreRuntime.GeoPoint,
    DocumentReference: firestoreRuntime.DocumentReference,
    FieldValue: firestoreRuntime.FieldValue,
  };

  const { db, auth: adminAuth } = getTrustedAdminInstance();
  const store = new FirestoreBackendStore(EMULATOR_PROJECT_ID);

  const RUN_ID = `R07_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const RUN_DIGITS = String(crypto.randomInt(100000, 999999));
  const inv = createEmptyInventory();
  const g10HarnessDocsToPurge: string[] = [];
  const results: ScenarioRecord[] = [];

  console.log('========================================================================');
  console.log('BFA HUB — R-07 FIRESTORE ATOMIC TRANSACTIONS EMULATOR SUITE');
  console.log(`RUN_ID: ${RUN_ID} | Project: ${EMULATOR_PROJECT_ID}`);
  console.log(`Auth: ${process.env.FIREBASE_AUTH_EMULATOR_HOST} | Firestore: ${process.env.FIRESTORE_EMULATOR_HOST}`);
  console.log('========================================================================\n');

  const attestation = await evaluateDedicatedEmulatorIsolation(db, adminAuth);
  console.log(
    `[ATTESTATION] localHeuristicsPassed=${attestation.localHeuristicsPassed} | ` +
      `externalProvenanceAuthority=${attestation.externalProvenanceAuthorityAvailable} | ` +
      `provenanceAuthenticated=${attestation.provenanceAuthenticated}`
  );
  console.log(`[ATTESTATION] ${attestation.reason}\n`);

  async function runScenario(id: string, name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      results.push({ id, name, status: 'PASS', detail: 'OK' });
      console.log(`✓ PASS [${id}] ${name}`);
    } catch (err: any) {
      results.push({ id, name, status: 'FAIL', detail: err?.message || String(err) });
      console.error(`✗ FAIL [${id}] ${name} — ${err?.message || err}`);
    }
  }

  function recordDeferred(id: string, name: string, reason: string): void {
    results.push({ id, name, status: 'DEFERRED', detail: reason });
    console.log(`⊘ DEFERRED [${id}] ${name} — ${reason}`);
  }

  const makeStudent = (id: string, overrides: Partial<Student> = {}): Student => ({
    id,
    name: `Siswa ${id}`,
    nickname: RUN_ID,
    classGroupId: 'U-10',
    joinedDate: '2026-11-22',
    status: 'Aktif',
    registrationStatus: 'DISETUJUI',
    phone: '',
    birthPlace: 'Karawang',
    birthDate: '2016-01-01',
    avatar: '',
    gender: 'L',
    jerseyNumber: 10,
    parentName: 'Wali Uji',
    documents: {},
    ...overrides,
  });

  const makeInvoice = (id: string, studentId: string, amount: number, overrides: Partial<Invoice> = {}): Invoice => ({
    id,
    studentId,
    studentName: `Siswa ${studentId}`,
    classGroupId: 'U-10',
    type: 'Bulanan',
    period: 'November 2026',
    amount,
    paidAmount: 0,
    remainingAmount: amount,
    status: 'BELUM BAYAR',
    dueDate: '2026-11-30',
    createdAt: '2026-11-22T00:00:00.000Z',
    ...overrides,
  });

  try {
    // -------------------------------------------------------------------------
    // GRUP 1: registerStudentAtomic (1.1 Registration Lock; 1.2 & 1.3 DEFERRED)
    // -------------------------------------------------------------------------
    await runScenario('1.1', 'registerStudentAtomic menolak pendaftaran saat Registration Lock aktif (REGISTRATION_DISABLED)', async () => {
      const prevFlag = process.env.BFA_ENABLE_STUDENT_REGISTRATION;
      delete process.env.BFA_ENABLE_STUDENT_REGISTRATION;
      try {
        let caughtCode = '';
        try {
          await store.registerStudentAtomic({ name: `Blocked ${RUN_ID}`, classGroupId: 'U-10' }, 'public');
        } catch (err: any) {
          caughtCode = err?.code || '';
        }
        assert.equal(caughtCode, 'REGISTRATION_DISABLED', 'Harus melempar REGISTRATION_DISABLED');
        const counterSnap = await db.collection('system').doc('student_counter').get();
        assert.equal(counterSnap.exists, false, 'system/student_counter tidak boleh disentuh saat terkunci');
      } finally {
        if (prevFlag !== undefined) process.env.BFA_ENABLE_STUDENT_REGISTRATION = prevFlag;
      }
    });

    assert.equal(
      attestation.provenanceAuthenticated,
      false,
      'Invariant: provenanceAuthenticated wajib false pada container single-UID'
    );
    recordDeferred(
      '1.2',
      'registerStudentAtomic mutasi counter global (sequential)',
      'provenanceAuthenticated=false; system/student_counter tidak boleh dimutasi tanpa provenance lintas trust boundary'
    );
    recordDeferred(
      '1.3',
      'registerStudentAtomic mutasi counter global (concurrent)',
      'provenanceAuthenticated=false; system/student_counter tidak boleh dimutasi tanpa provenance lintas trust boundary'
    );

    // -------------------------------------------------------------------------
    // GRUP 2: processInvoicePaymentAtomicTransaction
    // -------------------------------------------------------------------------
    const stu2 = `BFA-R07-S2-${RUN_ID}`;
    const inv2 = `INV-R07-2-${RUN_ID}`;
    const pay2a = `PAY-R07-2A-${RUN_ID}`;
    const pay2b = `PAY-R07-2B-${RUN_ID}`;
    const pay2over = `PAY-R07-2OVER-${RUN_ID}`;
    inv.studentIds.add(stu2);
    inv.invoiceIds.add(inv2);
    inv.paymentIds.add(pay2a);
    inv.paymentIds.add(pay2b);
    inv.paymentIds.add(pay2over);
    inv.mutationIds.add(`MUT_${pay2a}`);
    inv.mutationIds.add(`MUT_${pay2b}`);
    inv.mutationIds.add(`MUT_${pay2over}`);

    await runScenario('2.1', 'processInvoicePaymentAtomicTransaction: cicilan SEBAGIAN, idempotensi replay, pelunasan LUNAS, dan rollback overpayment', async () => {
      await db.collection('invoices').doc(inv2).set(makeInvoice(inv2, stu2, 200000));

      const r1 = await store.processInvoicePaymentAtomicTransaction({
        invoiceId: inv2,
        amount: 80000,
        paymentId: pay2a,
        paymentMethod: 'Tunai',
        staffName: 'Kasir R07',
      });
      assert.equal(r1.success, true);
      assert.equal(r1.alreadyProcessed, false);
      assert.equal(r1.invoice.status, 'SEBAGIAN');
      assert.equal(r1.invoice.paidAmount, 80000);
      assert.equal(r1.invoice.remainingAmount, 120000);

      // Idempotent replay dengan paymentId sama tidak boleh menggandakan paidAmount
      const rReplay = await store.processInvoicePaymentAtomicTransaction({
        invoiceId: inv2,
        amount: 80000,
        paymentId: pay2a,
        paymentMethod: 'Tunai',
        staffName: 'Kasir R07',
      });
      assert.equal(rReplay.alreadyProcessed, true);
      assert.equal(rReplay.invoice.paidAmount, 80000);

      // Overpayment harus ditolak atomik (rollback total)
      let overCaught = false;
      try {
        await store.processInvoicePaymentAtomicTransaction({
          invoiceId: inv2,
          amount: 150000,
          paymentId: pay2over,
          paymentMethod: 'Transfer Bank',
        });
      } catch (err: any) {
        overCaught = String(err?.message || '').includes('OVERPAYMENT_NOT_ALLOWED');
      }
      assert.equal(overCaught, true, 'Overpayment wajib ditolak dengan OVERPAYMENT_NOT_ALLOWED');
      assert.equal((await db.collection('invoicePayments').doc(pay2over).get()).exists, false);
      assert.equal((await db.collection('cashMutations').doc(`MUT_${pay2over}`).get()).exists, false);

      // Pelunasan sisa 120.000 -> LUNAS
      const r2 = await store.processInvoicePaymentAtomicTransaction({
        invoiceId: inv2,
        amount: 120000,
        paymentId: pay2b,
        paymentMethod: 'Transfer Bank',
        staffName: 'Kasir R07',
      });
      assert.equal(r2.invoice.status, 'LUNAS');
      assert.equal(r2.invoice.paidAmount, 200000);
      assert.equal(r2.invoice.remainingAmount, 0);
      assert.equal((await db.collection('cashMutations').doc(`MUT_${pay2b}`).get()).exists, true);
    });

    // -------------------------------------------------------------------------
    // GRUP 3: cancelInvoicePaymentAtomicTransaction
    // -------------------------------------------------------------------------
    const inv3 = `INV-R07-3-${RUN_ID}`;
    const pay3 = `PAY-R07-3-${RUN_ID}`;
    inv.invoiceIds.add(inv3);
    inv.paymentIds.add(pay3);
    inv.mutationIds.add(`MUT_${pay3}`);

    await runScenario('3.1', 'cancelInvoicePaymentAtomicTransaction: rollback atomik payment+mutation+invoice dan idempoten saat sudah BELUM BAYAR', async () => {
      await db.collection('invoices').doc(inv3).set(makeInvoice(inv3, stu2, 150000));
      await store.processInvoicePaymentAtomicTransaction({
        invoiceId: inv3,
        amount: 150000,
        paymentId: pay3,
        paymentMethod: 'Tunai',
      });

      const cancel1 = await store.cancelInvoicePaymentAtomicTransaction({
        invoiceId: inv3,
        paymentId: pay3,
        staffName: 'Admin R07',
        reason: 'Uji pembatalan R-07',
      });
      assert.equal(cancel1.success, true);
      assert.equal(cancel1.newStatus, 'BELUM BAYAR');
      assert.equal(cancel1.newPaidAmount, 0);
      assert.equal(cancel1.newRemainingAmount, 150000);
      assert.equal((await db.collection('invoicePayments').doc(pay3).get()).exists, false);
      assert.equal((await db.collection('cashMutations').doc(`MUT_${pay3}`).get()).exists, false);

      // Cancel kedua saat BELUM BAYAR -> idempoten (cancelledAmount=0)
      const cancel2 = await store.cancelInvoicePaymentAtomicTransaction({
        invoiceId: inv3,
        paymentId: pay3,
        staffName: 'Admin R07',
      });
      assert.equal(cancel2.success, true);
      assert.equal(cancel2.cancelledAmount, 0);
    });

    // -------------------------------------------------------------------------
    // GRUP 4: approvePaymentVerificationAtomicTransaction (Concurrency + Multi-Invoice)
    // -------------------------------------------------------------------------
    const stu4 = `BFA-R07-S4-${RUN_ID}`;
    const inv4a = `INV-R07-4A-${RUN_ID}`;
    const inv4b = `INV-R07-4B-${RUN_ID}`;
    const pvr4 = `PVR-R07-4-${RUN_ID}`;
    const safePvr4 = pvr4.replace(/[^a-zA-Z0-9_-]/g, '_');
    const pvr4PayA = `PAY_${safePvr4}_${inv4a}`;
    const pvr4PayB = `PAY_${safePvr4}_${inv4b}`;
    inv.studentIds.add(stu4);
    inv.invoiceIds.add(inv4a);
    inv.invoiceIds.add(inv4b);
    inv.pvrIds.add(pvr4);
    inv.paymentIds.add(pvr4PayA);
    inv.paymentIds.add(pvr4PayB);
    inv.mutationIds.add(`MUT_${pvr4PayA}`);
    inv.mutationIds.add(`MUT_${pvr4PayB}`);

    await runScenario('4.1', 'approvePaymentVerificationAtomicTransaction: concurrent double-approve via Promise.allSettled (tepat 1 sukses, alokasi multi-invoice atomik)', async () => {
      await db.collection('invoices').doc(inv4a).set(makeInvoice(inv4a, stu4, 100000));
      await db.collection('invoices').doc(inv4b).set(makeInvoice(inv4b, stu4, 50000));
      const pvrDoc: PaymentVerificationRequest = {
        id: pvr4,
        referenceNumber: `REF-${RUN_ID}`,
        studentId: stu4,
        studentName: `Siswa ${stu4}`,
        classGroupId: 'U-10',
        amount: 150000,
        paymentMethod: 'Transfer Bank',
        invoiceIds: [inv4a, inv4b],
        status: 'MENUNGGU_VERIFIKASI',
        submittedAt: new Date().toISOString(),
      };
      await db.collection('paymentVerificationRequests').doc(pvr4).set(pvrDoc);

      const settled = await Promise.allSettled([
        store.approvePaymentVerificationAtomicTransaction({ requestId: pvr4, verifiedBy: 'Admin A' }),
        store.approvePaymentVerificationAtomicTransaction({ requestId: pvr4, verifiedBy: 'Admin B' }),
      ]);

      const fulfilled = settled.filter((s) => s.status === 'fulfilled');
      const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'Tepat 1 persetujuan paralel yang boleh berhasil');
      assert.equal(rejected.length, 1, 'Persetujuan paralel kedua wajib ditolak');
      assert.ok(String(rejected[0].reason?.message || '').includes('INVALID_STATE'));

      const invA = (await db.collection('invoices').doc(inv4a).get()).data() as Invoice;
      const invB = (await db.collection('invoices').doc(inv4b).get()).data() as Invoice;
      assert.equal(invA.status, 'LUNAS');
      assert.equal(invB.status, 'LUNAS');
      assert.equal((await db.collection('invoicePayments').doc(pvr4PayA).get()).exists, true);
      assert.equal((await db.collection('invoicePayments').doc(pvr4PayB).get()).exists, true);
    });

    // -------------------------------------------------------------------------
    // GRUP 5: rejectPaymentVerificationAtomicTransaction (Approve vs Reject Race)
    // -------------------------------------------------------------------------
    const inv5 = `INV-R07-5-${RUN_ID}`;
    const pvr5 = `PVR-R07-5-${RUN_ID}`;
    const safePvr5 = pvr5.replace(/[^a-zA-Z0-9_-]/g, '_');
    const pvr5Pay = `PAY_${safePvr5}_${inv5}`;
    inv.invoiceIds.add(inv5);
    inv.pvrIds.add(pvr5);
    inv.paymentIds.add(pvr5Pay);
    inv.mutationIds.add(`MUT_${pvr5Pay}`);

    await runScenario('5.1', 'rejectPaymentVerificationAtomicTransaction: race approve vs reject via Promise.allSettled menjaga eksklusivitas status', async () => {
      await db.collection('invoices').doc(inv5).set(makeInvoice(inv5, stu4, 100000));
      await db.collection('paymentVerificationRequests').doc(pvr5).set({
        id: pvr5,
        referenceNumber: `REF5-${RUN_ID}`,
        studentId: stu4,
        studentName: `Siswa ${stu4}`,
        classGroupId: 'U-10',
        amount: 100000,
        paymentMethod: 'Transfer Bank',
        invoiceIds: [inv5],
        status: 'MENUNGGU_VERIFIKASI',
        submittedAt: new Date().toISOString(),
      });

      const settled = await Promise.allSettled([
        store.approvePaymentVerificationAtomicTransaction({ requestId: pvr5, verifiedBy: 'Admin Approve' }),
        store.rejectPaymentVerificationAtomicTransaction({ requestId: pvr5, staffName: 'Admin Reject', reason: 'Bukti buram' }),
      ]);
      const fulfilled = settled.filter((s) => s.status === 'fulfilled');
      const rejected = settled.filter((s) => s.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'Tepat 1 dari approve/reject yang boleh menang');
      assert.equal(rejected.length, 1, 'Lawan race wajib ditolak dengan INVALID_STATE');

      const finalPvr = (await db.collection('paymentVerificationRequests').doc(pvr5).get()).data() as PaymentVerificationRequest;
      assert.ok(finalPvr.status === 'DISETUJUI' || finalPvr.status === 'DITOLAK');
      if (finalPvr.status === 'DITOLAK') {
        assert.equal((await db.collection('invoicePayments').doc(pvr5Pay).get()).exists, false);
      } else {
        assert.equal((await db.collection('invoicePayments').doc(pvr5Pay).get()).exists, true);
      }
    });

    // -------------------------------------------------------------------------
    // GRUP 6: recordAttendanceAtomicTransaction (Concurrency + Paid Invoice Guard)
    // -------------------------------------------------------------------------
    const stu6 = `BFA-R07-S6-${RUN_ID}`;
    const attDate6 = '2026-11-22';
    const compact6 = '20261122';
    const attId6 = `ATT-${stu6}-${compact6}`;
    const latInvId6 = `INV-LAT-${stu6}-${compact6}`;
    const latPayId6 = `PAY-LAT-${RUN_ID}`;
    inv.studentIds.add(stu6);
    inv.attendanceIds.add(attId6);
    inv.invoiceIds.add(latInvId6);
    inv.paymentIds.add(latPayId6);
    inv.mutationIds.add(`MUT_${latPayId6}`);

    await runScenario('6.1', 'recordAttendanceAtomicTransaction: concurrent HADIR via Promise.allSettled menghasilkan tepat 1 attendance & 1 INV-LAT, lalu paid-guard menolak TIDAK_HADIR', async () => {
      const studentObj = makeStudent(stu6);
      await db.collection('students').doc(stu6).set(studentObj);

      const settled = await Promise.allSettled([
        store.recordAttendanceAtomicTransaction(
          { studentId: stu6, date: attDate6, status: 'HADIR', checkInTime: '08:00' },
          studentObj,
          { uid: 'admin-r07', role: 'admin' },
          attDate6
        ),
        store.recordAttendanceAtomicTransaction(
          { studentId: stu6, date: attDate6, status: 'HADIR', checkInTime: '08:00' },
          studentObj,
          { uid: 'admin-r07', role: 'admin' },
          attDate6
        ),
      ]);
      const rejected = settled.filter((s) => s.status === 'rejected');
      assert.equal(rejected.length, 0, 'Kedua panggilan HADIR idempoten harus selesai tanpa error');
      assert.equal((await db.collection('attendances').doc(attId6).get()).exists, true);
      assert.equal((await db.collection('invoices').doc(latInvId6).get()).exists, true);

      // Bayar INV-LAT -> lalu coba ubah ke TIDAK_HADIR -> wajib 409 INVOICE_ALREADY_PAID
      await store.processInvoicePaymentAtomicTransaction({
        invoiceId: latInvId6,
        amount: 15000,
        paymentId: latPayId6,
        paymentMethod: 'Tunai',
      });
      let conflictCode = '';
      try {
        await store.recordAttendanceAtomicTransaction(
          { studentId: stu6, date: attDate6, status: 'TIDAK_HADIR' },
          studentObj,
          { uid: 'admin-r07', role: 'admin' },
          attDate6
        );
      } catch (err: any) {
        conflictCode = err?.code || '';
      }
      assert.equal(conflictCode, 'INVOICE_ALREADY_PAID', 'Harus menolak ubah ke TIDAK_HADIR saat tagihan latihan sudah lunas');
    });

    // -------------------------------------------------------------------------
    // GRUP 7: deleteAttendanceAtomicTransaction
    // -------------------------------------------------------------------------
    const stu7 = `BFA-R07-S7-${RUN_ID}`;
    const attDate7 = '2026-11-21';
    const attId7 = `ATT-${stu7}-20261121`;
    const latInvId7 = `INV-LAT-${stu7}-20261121`;
    inv.studentIds.add(stu7);
    inv.attendanceIds.add(attId7);
    inv.invoiceIds.add(latInvId7);

    await runScenario('7.1', 'deleteAttendanceAtomicTransaction: menolak hapus saat tagihan lunas (6.1) dan menghapus atomik attendance+unpaid INV-LAT (7.1)', async () => {
      // 7.1a: Hapus presensi stu6 (tagihan lunas) -> wajib 409 INVOICE_ALREADY_PAID
      let paidDelCode = '';
      try {
        await store.deleteAttendanceAtomicTransaction(attId6);
      } catch (err: any) {
        paidDelCode = err?.code || '';
      }
      assert.equal(paidDelCode, 'INVOICE_ALREADY_PAID');
      assert.equal((await db.collection('attendances').doc(attId6).get()).exists, true);

      // 7.1b: Presensi stu7 dengan tagihan BELUM BAYAR -> terhapus atomik keduanya
      const studentObj7 = makeStudent(stu7);
      await db.collection('students').doc(stu7).set(studentObj7);
      await store.recordAttendanceAtomicTransaction(
        { studentId: stu7, date: attDate7, status: 'HADIR', checkInTime: '09:00' },
        studentObj7,
        { uid: 'admin-r07', role: 'admin' },
        attDate7
      );
      const delRes = await store.deleteAttendanceAtomicTransaction(attId7);
      assert.equal(delRes.success, true);
      assert.equal(delRes.deletedInvoiceId, latInvId7);
      assert.equal((await db.collection('attendances').doc(attId7).get()).exists, false);
      assert.equal((await db.collection('invoices').doc(latInvId7).get()).exists, false);
    });

    // -------------------------------------------------------------------------
    // GRUP 8: updateStudentProfileAtomic (PII Isolation + RUN_ID-Exclusive PhoneIndex)
    // -------------------------------------------------------------------------
    const stu8 = `BFA-R07-S8-${RUN_ID}`;
    const phone8Old = `0818${RUN_DIGITS}01`;
    const phone8New = `0818${RUN_DIGITS}02`;
    inv.studentIds.add(stu8);

    await runScenario('8.1', 'updateStudentProfileAtomic: isolasi PII/security, rotasi parentPhoneIndex khusus RUN_ID, dan concurrent merge via Promise.allSettled', async () => {
      const oldHash = await registerRunExclusivePhoneHash(db, inv, phone8Old, normalizePhoneNumber, hashPhoneForIndex, ctors);
      const newHash = await registerRunExclusivePhoneHash(db, inv, phone8New, normalizePhoneNumber, hashPhoneForIndex, ctors);

      await db.collection('students').doc(stu8).set(makeStudent(stu8));

      // Step 1: set phone8Old + customPassword -> root bebas PII/password, /private/pii & /private/security & oldHash tercipta
      await store.updateStudentProfileAtomic({
        studentId: stu8,
        rawUpdates: { phone: phone8Old, birthPlace: 'Karawang', customPassword: 'R07Password!2026' },
        adminName: 'Admin R07',
      });
      registerCoCommittedPiiProof(inv, oldHash, stu8);

      const rootSnap1 = await db.collection('students').doc(stu8).get();
      assert.equal(rootSnap1.data()?.phone, undefined, 'Root /students tidak boleh menyimpan phone');
      assert.equal(rootSnap1.data()?.customPassword, undefined, 'Root /students tidak boleh menyimpan customPassword');
      assert.equal(rootSnap1.data()?.hasCustomPassword, true);
      assert.equal((await db.collection('students').doc(stu8).collection('private').doc('security').get()).exists, true);
      assert.equal((await db.collection('parentPhoneIndex').doc(oldHash).get()).exists, true);

      // Step 2: rotasi phone8Old -> phone8New (oldHash terhapus, newHash tercipta dalam tx sama dengan /private/pii)
      await store.updateStudentProfileAtomic({
        studentId: stu8,
        rawUpdates: { phone: phone8New },
        adminName: 'Admin R07',
      });
      registerCoCommittedPiiProof(inv, newHash, stu8);
      assert.equal((await db.collection('parentPhoneIndex').doc(oldHash).get()).exists, false, 'oldHash harus bersih');
      assert.equal((await db.collection('parentPhoneIndex').doc(newHash).get()).exists, true, 'newHash harus ada');

      // Step 3: 2 pembaruan paralel pada field non-PII berbeda via Promise.allSettled -> keduanya bertahan di root, PII tetap terisolasi
      const conc = await Promise.allSettled([
        store.updateStudentProfileAtomic({
          studentId: stu8,
          rawUpdates: { position: 'Pivot' },
          adminName: 'Admin 1',
        }),
        store.updateStudentProfileAtomic({
          studentId: stu8,
          rawUpdates: { parentName: 'Pak Hendra Konkuren' },
          adminName: 'Admin 2',
        }),
      ]);
      assert.equal(conc.filter((r) => r.status === 'rejected').length, 0, 'Kedua update paralel harus sukses');
      const finalRoot = (await db.collection('students').doc(stu8).get()).data() as Student;
      assert.equal(finalRoot.position, 'Pivot', 'Field non-PII position wajib bertahan pada dokumen root');
      assert.equal(finalRoot.parentName, 'Pak Hendra Konkuren', 'Field non-PII parentName wajib bertahan pada dokumen root');
      assert.equal(finalRoot.birthPlace, undefined, 'Root /students tidak boleh menyimpan field PII birthPlace');
      const finalPiiSnap = await db.collection('students').doc(stu8).collection('private').doc('pii').get();
      assert.equal(finalPiiSnap.exists, true, 'Subdokumen /students/{id}/private/pii wajib ada');
      assert.equal(
        finalPiiSnap.data()?.birthPlace,
        'Karawang',
        'Nilai PII birthPlace wajib tetap terisolasi di /students/{id}/private/pii'
      );
    });

    // -------------------------------------------------------------------------
    // GRUP 9: Negative Read-Before-Write Transaction Enforcement
    // -------------------------------------------------------------------------
    const negDocId = `INV-R07-9NEG-${RUN_ID}`;
    inv.invoiceIds.add(negDocId);

    await runScenario('9.1', 'Negative Read-Before-Write: Firestore Admin SDK menolak tx.get() setelah tx.set() dan melakukan rollback', async () => {
      let readAfterWriteErr = false;
      try {
        await store.runTransactionInFirestore(async (tx) => {
          const ref = db.collection('invoices').doc(negDocId);
          tx.set(ref, makeInvoice(negDocId, stu2, 10000));
          await tx.get(ref); // ilegal: read after write
        });
      } catch (err: any) {
        readAfterWriteErr = /reads to be executed before all writes/i.test(String(err?.message || err));
      }
      assert.equal(readAfterWriteErr, true, 'Firestore Admin SDK wajib menolak read setelah write');
      assert.equal((await db.collection('invoices').doc(negDocId).get()).exists, false, 'Dokumen harus rollback');
    });

    // -------------------------------------------------------------------------
    // GRUP 10: parentPhoneIndex BASELINE PRESERVATION, TIPE FIRESTORE, & RACE 10.A-10.H
    // -------------------------------------------------------------------------
    await runScenario('10.A', 'parentPhoneIndex: dokumen belum ada sebelum run (ATOMIC_CREATE_WRITE_RESULT) terhapus bersih -> PASS', async () => {
      const phoneA = `0819${RUN_DIGITS}11`;
      const hashA = hashPhoneForIndex(normalizePhoneNumber(phoneA));
      const stuA = `BFA-R07-10A-${RUN_ID}`;
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashA}`);

      const subInv = createEmptyInventory();
      subInv.studentIds.add(stuA);
      await capturePhoneIndexBaseline(db, subInv, hashA, ctors, { requireAbsentForLiveWrite: true });
      await applyPreconditionGuardedPhoneIndexMutation(db, subInv, hashA, [stuA], ctors);

      const res = await executeStrictCleanupAndVerify(db, subInv, ctors);
      assert.equal(res.passed, true, `10.A harus PASS, detail: ${JSON.stringify(res)}`);
      assert.equal((await db.collection('parentPhoneIndex').doc(hashA).get()).exists, false);
    });

    await runScenario('10.B', 'parentPhoneIndex: baseline pra-eksis studentIds=[] + Timestamp + Bytes + nested meta tetap utuh & tipe terjaga -> PASS', async () => {
      const phoneB = `0819${RUN_DIGITS}22`;
      const hashB = hashPhoneForIndex(normalizePhoneNumber(phoneB));
      const stuB = `BFA-R07-10B-${RUN_ID}`;
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashB}`);

      const origTs = ctors.Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z'));
      const origBytes = Buffer.from('bfa-10b-bytes', 'utf8');
      await db.collection('parentPhoneIndex').doc(hashB).set({
        studentIds: [],
        updatedAt: '2026-01-01T00:00:00.000Z',
        createdAtTs: origTs,
        binaryTag: origBytes,
        nestedMeta: { origin: 'empty-baseline', nums: [0, 3.5, null, true] },
      });

      // Pastikan live-write policy menolak shared baseline secara default
      let forbiddenCaught = false;
      try {
        await capturePhoneIndexBaseline(db, createEmptyInventory(), hashB, ctors, { requireAbsentForLiveWrite: true });
      } catch (err: any) {
        forbiddenCaught = err instanceof SharedBaselineWriteForbiddenError;
      }
      assert.equal(forbiddenCaught, true, '10.B: requireAbsentForLiveWrite wajib menolak shared baseline');

      const subInv = createEmptyInventory();
      subInv.studentIds.add(stuB);
      await capturePhoneIndexBaseline(db, subInv, hashB, ctors);
      await applyPreconditionGuardedPhoneIndexMutation(db, subInv, hashB, [stuB], ctors);

      const res = await executeStrictCleanupAndVerify(db, subInv, ctors);
      assert.equal(res.passed, true, `10.B harus PASS, detail: ${JSON.stringify(res)}`);
      const after = await db.collection('parentPhoneIndex').doc(hashB).get();
      assert.equal(after.exists, true, '10.B: Dokumen baseline studentIds=[] TIDAK boleh dihapus');
      assert.deepEqual(after.data()?.studentIds, []);
      assert.equal(after.data()?.updatedAt, '2026-01-01T00:00:00.000Z');
      assert.ok(after.data()?.createdAtTs instanceof ctors.Timestamp, '10.B: Timestamp wajib tetap Timestamp');
      assert.ok(after.data()?.createdAtTs.isEqual(origTs));
      assert.ok(Buffer.isBuffer(after.data()?.binaryTag) || after.data()?.binaryTag instanceof Uint8Array);
      assert.equal(Buffer.from(after.data()?.binaryTag).toString('utf8'), 'bfa-10b-bytes');
    });

    await runScenario('10.C', 'parentPhoneIndex: baseline pra-eksis 1 legacy ID pulih presisi pasca CAS mutation -> PASS', async () => {
      const phoneC = `0819${RUN_DIGITS}33`;
      const hashC = hashPhoneForIndex(normalizePhoneNumber(phoneC));
      const stuC = `BFA-R07-10C-${RUN_ID}`;
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashC}`);

      await db.collection('parentPhoneIndex').doc(hashC).set({
        studentIds: ['LEGACY-10C-01'],
        updatedAt: '2026-01-02T00:00:00.000Z',
        note: 'keep-10c',
      });

      const subInv = createEmptyInventory();
      subInv.studentIds.add(stuC);
      await capturePhoneIndexBaseline(db, subInv, hashC, ctors);
      await applyPreconditionGuardedPhoneIndexMutation(db, subInv, hashC, [stuC], ctors);

      const res = await executeStrictCleanupAndVerify(db, subInv, ctors);
      assert.equal(res.passed, true, `10.C harus PASS, detail: ${JSON.stringify(res)}`);
      const after = await db.collection('parentPhoneIndex').doc(hashC).get();
      assert.equal(after.exists, true);
      assert.deepEqual(after.data()?.studentIds, ['LEGACY-10C-01']);
      assert.equal(after.data()?.updatedAt, '2026-01-02T00:00:00.000Z');
      assert.equal(after.data()?.note, 'keep-10c');
    });

    await runScenario('10.D', 'parentPhoneIndex: baseline pra-eksis multi legacy ID + rantai 2 CAS mutation pulih presisi -> PASS', async () => {
      const phoneD = `0819${RUN_DIGITS}44`;
      const hashD = hashPhoneForIndex(normalizePhoneNumber(phoneD));
      const stuD1 = `BFA-R07-10D1-${RUN_ID}`;
      const stuD2 = `BFA-R07-10D2-${RUN_ID}`;
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashD}`);

      await db.collection('parentPhoneIndex').doc(hashD).set({
        studentIds: ['LEGACY-10D-01', 'LEGACY-10D-02'],
        updatedAt: '2026-01-03T00:00:00.000Z',
        group: 'siblings',
      });

      const subInv = createEmptyInventory();
      subInv.studentIds.add(stuD1);
      subInv.studentIds.add(stuD2);
      await capturePhoneIndexBaseline(db, subInv, hashD, ctors);
      await applyPreconditionGuardedPhoneIndexMutation(db, subInv, hashD, [stuD1], ctors);
      await applyPreconditionGuardedPhoneIndexMutation(db, subInv, hashD, [stuD2], ctors);

      const res = await executeStrictCleanupAndVerify(db, subInv, ctors);
      assert.equal(res.passed, true, `10.D harus PASS, detail: ${JSON.stringify(res)}`);
      const after = await db.collection('parentPhoneIndex').doc(hashD).get();
      assert.equal(after.exists, true);
      assert.deepEqual(after.data()?.studentIds, ['LEGACY-10D-01', 'LEGACY-10D-02']);
      assert.equal(after.data()?.updatedAt, '2026-01-03T00:00:00.000Z');
    });

    await runScenario('10.E', 'parentPhoneIndex: orphan/foreign studentId tidak dihapus & memaksa cleanup FAIL', async () => {
      const phoneE = `0819${RUN_DIGITS}55`;
      const hashE = hashPhoneForIndex(normalizePhoneNumber(phoneE));
      const stuE = `BFA-R07-10E-${RUN_ID}`;
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashE}`);

      const subInv = createEmptyInventory();
      subInv.studentIds.add(stuE);
      await capturePhoneIndexBaseline(db, subInv, hashE, ctors, { requireAbsentForLiveWrite: true });
      await applyPreconditionGuardedPhoneIndexMutation(db, subInv, hashE, [stuE], ctors);

      // Suntikkan orphan ID asing yang tidak ada di subInv.studentIds
      await db.collection('parentPhoneIndex').doc(hashE).set(
        { studentIds: [stuE, 'FOREIGN-ORPHAN-999'] },
        { merge: true }
      );

      const res = await executeStrictCleanupAndVerify(db, subInv, ctors);
      assert.equal(res.passed, false, '10.E: Cleanup WAJIB FAIL saat ditemukan orphan ID');
      assert.ok(res.residualPaths.some((p) => p.includes(hashE)));
      assert.equal((await db.collection('parentPhoneIndex').doc(hashE).get()).exists, true, 'Dokumen dengan foreign ID dilarang dihapus');
    });

    await runScenario('10.F', 'parentPhoneIndex: mutasi field eksternal non-updatedAt tidak ditimpa & memaksa cleanup FAIL', async () => {
      const phoneF = `0819${RUN_DIGITS}66`;
      const hashF = hashPhoneForIndex(normalizePhoneNumber(phoneF));
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashF}`);

      await db.collection('parentPhoneIndex').doc(hashF).set({
        studentIds: ['LEGACY-10F-01'],
        updatedAt: '2026-01-05T00:00:00.000Z',
        customNote: 'v1-baseline',
      });

      const subInv = createEmptyInventory();
      await capturePhoneIndexBaseline(db, subInv, hashF, ctors);
      await db.collection('parentPhoneIndex').doc(hashF).set({ customNote: 'v2-external' }, { merge: true });

      const res = await executeStrictCleanupAndVerify(db, subInv, ctors);
      assert.equal(res.passed, false, '10.F: Cleanup WAJIB FAIL saat field baseline bermutasi');
      assert.ok(res.baselineAnomalies.some((m) => m.includes(hashF) && m.includes('customNote')));
      assert.ok(res.residualPaths.some((p) => p.includes(hashF)));
      const after = await db.collection('parentPhoneIndex').doc(hashF).get();
      assert.equal(after.exists, true);
      assert.equal(after.data()?.customNote, 'v2-external', 'Perubahan eksternal TIDAK boleh tertimpa');
    });

    await runScenario('10.G', 'parentPhoneIndex: perubahan eksternal HANYA updatedAt (tanpa own-write & pasca-CAS) terdeteksi, tidak ditimpa, residual terisi, cleanup FAIL', async () => {
      // 10.G.1: tanpa own-write, ubah hanya updatedAt
      const phoneG1 = `0819${RUN_DIGITS}71`;
      const hashG1 = hashPhoneForIndex(normalizePhoneNumber(phoneG1));
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashG1}`);

      await db.collection('parentPhoneIndex').doc(hashG1).set({
        studentIds: ['LEGACY-10G1-01'],
        updatedAt: '2026-01-06T00:00:00.000Z',
        source: 'baseline-10g1',
      });

      const subInvG1 = createEmptyInventory();
      await capturePhoneIndexBaseline(db, subInvG1, hashG1, ctors);
      const extUpdatedAt1 = '2026-11-22T23:59:59.000Z';
      await db.collection('parentPhoneIndex').doc(hashG1).set({ updatedAt: extUpdatedAt1 }, { merge: true });

      const resG1 = await executeStrictCleanupAndVerify(db, subInvG1, ctors);
      const afterG1 = await db.collection('parentPhoneIndex').doc(hashG1).get();
      assert.equal(afterG1.exists, true);
      assert.equal(afterG1.data()?.updatedAt, extUpdatedAt1, '10.G.1: updatedAt eksternal TIDAK boleh tertimpa');
      assert.deepEqual(afterG1.data()?.studentIds, ['LEGACY-10G1-01']);
      assert.ok(resG1.baselineAnomalies.some((m) => m.includes(hashG1) && m.includes('updatedAt')));
      assert.ok(resG1.residualPaths.some((p) => p.includes(hashG1)));
      assert.equal(resG1.passed, false);

      // 10.G.2: pasca CAS mutation, aktor eksternal ubah hanya updatedAt ke nilai berbeda
      const phoneG2 = `0819${RUN_DIGITS}72`;
      const hashG2 = hashPhoneForIndex(normalizePhoneNumber(phoneG2));
      const stuG2 = `BFA-R07-10G2-${RUN_ID}`;
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashG2}`);

      await db.collection('parentPhoneIndex').doc(hashG2).set({
        studentIds: ['LEGACY-10G2-01'],
        updatedAt: '2026-01-07T00:00:00.000Z',
        source: 'baseline-10g2',
      });

      const subInvG2 = createEmptyInventory();
      subInvG2.studentIds.add(stuG2);
      await capturePhoneIndexBaseline(db, subInvG2, hashG2, ctors);
      await applyPreconditionGuardedPhoneIndexMutation(db, subInvG2, hashG2, [stuG2], ctors);
      const extUpdatedAt2 = '2026-11-23T00:00:10.000Z';
      await db.collection('parentPhoneIndex').doc(hashG2).set({ updatedAt: extUpdatedAt2 }, { merge: true });

      const resG2 = await executeStrictCleanupAndVerify(db, subInvG2, ctors);
      const afterG2 = await db.collection('parentPhoneIndex').doc(hashG2).get();
      assert.equal(afterG2.exists, true);
      assert.equal(afterG2.data()?.updatedAt, extUpdatedAt2, '10.G.2: updatedAt eksternal pasca-CAS TIDAK boleh tertimpa');
      assert.ok(resG2.baselineAnomalies.some((m) => m.includes(hashG2)));
      assert.ok(resG2.residualPaths.some((p) => p.includes(hashG2)));
      assert.equal(resG2.passed, false);
    });

    await runScenario('10.H', 'parentPhoneIndex: race condition (10.H.1 opaque backend write + external updatedAt; 10.H.2 mutasi eksternal updatedAt IDENTIK terdeteksi via updateTime) -> cleanup FAIL tanpa overwrite/delete', async () => {
      // --- 10.H.1: Capture baseline -> store.syncParentPhoneIndex (opaque) -> external updatedAt -> cleanup FAIL ---
      const phoneH1 = `0819${RUN_DIGITS}81`;
      const hashH1 = hashPhoneForIndex(normalizePhoneNumber(phoneH1));
      const stuH1 = `BFA-R07-10H1-${RUN_ID}`;
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashH1}`);

      await db.collection('parentPhoneIndex').doc(hashH1).set({
        studentIds: ['LEGACY-10H1-01'],
        updatedAt: '2026-01-15T00:00:00.000Z',
        metaTag: 'baseline-10h1',
      });

      const subInvH1 = createEmptyInventory();
      subInvH1.studentIds.add(stuH1);
      await capturePhoneIndexBaseline(db, subInvH1, hashH1, ctors);

      await store.syncParentPhoneIndex(stuH1, null, phoneH1);
      const extRaceUpdatedAt1 = new Date(Date.now() + 2000).toISOString();
      await db.collection('parentPhoneIndex').doc(hashH1).set({ updatedAt: extRaceUpdatedAt1 }, { merge: true });
      markUnprovenBackendPhoneIndexWrite(subInvH1, hashH1);

      const resH1 = await executeStrictCleanupAndVerify(db, subInvH1, ctors);
      const afterH1 = await db.collection('parentPhoneIndex').doc(hashH1).get();
      assert.equal(afterH1.exists, true, '10.H.1: Dokumen baseline TIDAK boleh dihapus');
      assert.equal(afterH1.data()?.updatedAt, extRaceUpdatedAt1, '10.H.1: updatedAt eksternal TIDAK boleh tertimpa');
      assert.equal(afterH1.data()?.metaTag, 'baseline-10h1');
      assert.ok(
        resH1.baselineAnomalies.some((m) => m.includes(hashH1) && m.includes('UNPROVEN_MUTATION_OWNERSHIP')),
        '10.H.1: baselineAnomalies WAJIB mencatat UNPROVEN_MUTATION_OWNERSHIP'
      );
      assert.ok(resH1.residualPaths.some((p) => p.includes(hashH1)));
      assert.equal(resH1.passed, false, '10.H.1: Cleanup WAJIB FAIL');

      // --- 10.H.2 (KONDISI 1 WAJIB — MUTASI EKSTERNAL ABA): CAS commit -> mutasi eksternal ABA berakhir pada proofH2.writtenUpdatedAtIso IDENTIK -> terdeteksi lewat updateTime ---
      // Batasan empiris Firestore Emulator v1.22.0 (konsisten dengan semantik no-op write Cloud Firestore):
      // single no-op same-value write (.set({ updatedAt: nilai_identik }, { merge: true })) TIDAK memajukan updateTime.
      // Oleh karena itu 10.H.2 mensimulasikan mutasi eksternal ABA nyata (ubah ke nilai sementara berbeda lalu kembalikan
      // tepat ke proofH2.writtenUpdatedAtIso) sehingga nilai akhir updatedAt identik tetapi updateTime server benar-benar maju.
      const phoneH2 = `0819${RUN_DIGITS}82`;
      const hashH2 = hashPhoneForIndex(normalizePhoneNumber(phoneH2));
      const stuH2 = `BFA-R07-10H2-${RUN_ID}`;
      g10HarnessDocsToPurge.push(`parentPhoneIndex/${hashH2}`);

      await db.collection('parentPhoneIndex').doc(hashH2).set({
        studentIds: ['LEGACY-10H2-01'],
        updatedAt: '2026-01-15T00:00:00.000Z',
        metaTag: 'baseline-10h2',
      });

      const subInvH2 = createEmptyInventory();
      subInvH2.studentIds.add(stuH2);
      await capturePhoneIndexBaseline(db, subInvH2, hashH2, ctors);

      const proofH2 = await applyPreconditionGuardedPhoneIndexMutation(db, subInvH2, hashH2, [stuH2], ctors);
      assert.ok(
        typeof proofH2.writtenUpdatedAtIso === 'string' && proofH2.writtenUpdatedAtIso.length > 0,
        '10.H.2: AtomicWriteProof wajib menyimpan writtenUpdatedAtIso aktual'
      );

      // Tahap B (ABA): aktor eksternal menulis nilai updatedAt sementara yang berbeda
      const tempExternalUpdatedAt =
        proofH2.writtenUpdatedAtIso === '2026-11-23T00:00:59.000Z'
          ? '2026-11-23T00:00:58.000Z'
          : '2026-11-23T00:00:59.000Z';
      assert.notEqual(
        tempExternalUpdatedAt,
        proofH2.writtenUpdatedAtIso,
        '10.H.2: Nilai sementara ABA wajib berbeda dari proofH2.writtenUpdatedAtIso'
      );
      const extWrite1 = await db.collection('parentPhoneIndex').doc(hashH2).set(
        { updatedAt: tempExternalUpdatedAt },
        { merge: true }
      );
      const midSnapH2 = await db.collection('parentPhoneIndex').doc(hashH2).get();
      assert.equal(
        midSnapH2.data()?.updatedAt,
        tempExternalUpdatedAt,
        '10.H.2: Penulisan eksternal tahap B wajib tersimpan pada dokumen'
      );
      assert.notEqual(
        formatUpdateTimeKey(extWrite1.writeTime),
        proofH2.serverWriteTimeKey,
        '10.H.2: Penulisan eksternal tahap B wajib memajukan writeTime'
      );

      // Tahap A-akhir (ABA): aktor eksternal mengembalikan updatedAt PERSIS IDENTIK ke proofH2.writtenUpdatedAtIso
      const extWrite2 = await db.collection('parentPhoneIndex').doc(hashH2).set(
        { updatedAt: proofH2.writtenUpdatedAtIso },
        { merge: true }
      );
      const preCleanupH2 = await db.collection('parentPhoneIndex').doc(hashH2).get();
      assert.equal(
        preCleanupH2.data()?.updatedAt,
        proofH2.writtenUpdatedAtIso,
        '10.H.2: Nilai updatedAt akhir pasca mutasi ABA wajib identik dengan proofH2.writtenUpdatedAtIso'
      );
      assert.notEqual(
        formatUpdateTimeKey(extWrite2.writeTime),
        proofH2.serverWriteTimeKey,
        '10.H.2: Penulisan eksternal tahap A-akhir wajib memajukan writeTime dibandingkan proofH2.serverWriteTimeKey'
      );
      assert.notEqual(
        formatUpdateTimeKey(preCleanupH2.updateTime),
        proofH2.serverWriteTimeKey,
        '10.H.2: Firestore server updateTime pasca ABA wajib maju dibandingkan proofH2.serverWriteTimeKey'
      );

      const resH2 = await executeStrictCleanupAndVerify(db, subInvH2, ctors);
      const afterH2 = await db.collection('parentPhoneIndex').doc(hashH2).get();
      assert.equal(afterH2.exists, true, '10.H.2: Dokumen baseline TIDAK boleh dihapus');
      assert.equal(
        afterH2.data()?.updatedAt,
        proofH2.writtenUpdatedAtIso,
        '10.H.2: Nilai updatedAt akhir tidak boleh ditimpa balik ke baseline'
      );
      assert.equal(afterH2.data()?.metaTag, 'baseline-10h2', '10.H.2: Metadata baseline tidak boleh hilang atau ditimpa');
      assert.notEqual(
        formatUpdateTimeKey(afterH2.updateTime),
        proofH2.serverWriteTimeKey,
        '10.H.2: Firestore server updateTime wajib bergeser dari serverWriteTimeKey milik commit CAS'
      );
      assert.ok(
        resH2.baselineAnomalies.some((m) => m.includes(hashH2) && m.includes('EXTERNAL_UPDATETIME_DRIFT')),
        '10.H.2: baselineAnomalies WAJIB mendeteksi EXTERNAL_UPDATETIME_DRIFT meski nilai akhir updatedAt sama persis'
      );
      assert.ok(resH2.residualPaths.some((p) => p.includes(hashH2)));
      assert.equal(resH2.passed, false, '10.H.2: Cleanup WAJIB FAIL (fail-closed)');
    });
  } finally {
    // Bersihkan dokumen sintetis khusus harness Group 10 terlebih dahulu (tanpa menyembunyikan error)
    const g10PurgeErrors: string[] = [];
    for (const fullPath of Array.from(new Set(g10HarnessDocsToPurge))) {
      try {
        const [coll, docId] = fullPath.split('/');
        const ref = db.collection(coll).doc(docId);
        if ((await ref.get()).exists) {
          await ref.delete();
        }
        if ((await ref.get()).exists) {
          g10PurgeErrors.push(`${fullPath}: masih ada pasca purge harness Group 10`);
        }
      } catch (err: any) {
        g10PurgeErrors.push(`${fullPath}: ${err?.message || String(err)}`);
      }
    }
    if (g10PurgeErrors.length > 0) {
      results.push({
        id: 'CLEANUP-G10',
        name: 'Purge fixture sintetis Group 10',
        status: 'FAIL',
        detail: g10PurgeErrors.join('; '),
      });
      console.error(`✗ FAIL [CLEANUP-G10] ${g10PurgeErrors.join('; ')}`);
    }

    // Cleanup utama & verifikasi 0 residual untuk seluruh RUN_ID (Grup 1-9)
    const cleanupReport = await executeStrictCleanupAndVerify(db, inv, ctors);
    console.log('\n[CLEANUP AUDIT]', JSON.stringify(cleanupReport));
    if (cleanupReport.passed) {
      results.push({
        id: 'CLEANUP',
        name: 'Strict Cleanup & Zero-Residual Verification (Grup 1-9)',
        status: 'PASS',
        detail: `deleted=${cleanupReport.deletedDocs}, restored=${cleanupReport.restoredBaselines}`,
      });
      console.log('✓ PASS [CLEANUP] Strict Cleanup & Zero-Residual Verification');
    } else {
      results.push({
        id: 'CLEANUP',
        name: 'Strict Cleanup & Zero-Residual Verification (Grup 1-9)',
        status: 'FAIL',
        detail: JSON.stringify(cleanupReport),
      });
      console.error('✗ FAIL [CLEANUP] Cleanup gagal secara fail-closed:', JSON.stringify(cleanupReport));
    }
  }

  const passedCount = results.filter((r) => r.status === 'PASS').length;
  const failedCount = results.filter((r) => r.status === 'FAIL').length;
  const deferredCount = results.filter((r) => r.status === 'DEFERRED').length;

  console.log('\n========================================================================');
  console.log(`RINGKASAN R-07: PASS=${passedCount} | DEFERRED=${deferredCount} | FAIL=${failedCount}`);
  console.log('========================================================================');

  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  if (isEmulatorBlockedError(err)) {
    console.error(`[BLOCKED] ${err.message}`);
    process.exit(2);
  }
  console.error('[R-07 FATAL]', err);
  process.exit(1);
});
