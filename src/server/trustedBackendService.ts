/**
 * BFA HUB — TRUSTED BACKEND SERVICE (LEGACY TARGET & ZERO-TRUST SERVER LAYER)
 * Mode: ZERO-TRUST · ATOMIC OPERATIONS · SERVER-AUTHORITATIVE FINANCIAL WRITES
 *
 * Layanan backend tepercaya ini mengisolasi seluruh operasi sensitif:
 * 1. Pendaftaran siswa & generator counter NIS atomik (Baseline 83 -> BFA-084+).
 * 2. Pencatatan presensi + penerbitan invoice latihan Rp 15.000 idempoten, serta hapus presensi Admin-only.
 * 3. Pemrosesan pembayaran invoice atomik, pembatalan pembayaran atomik, & buku kas mutasi (anti-overpayment).
 * 4. Approval & rejection verifikasi transfer pembayaran atomik.
 * 5. Manajemen tagihan SPP/tagihan manual (Admin Only) & mutasi kas manual dengan proteksi ledger.
 * 6. Autentikasi Parent dengan Custom Token + manajemen sandi siswa via subkoleksi /private/security.
 */

import { normalizePhoneNumber } from '../utils/phoneUtils.js';
import admin from 'firebase-admin';
import crypto from 'crypto';

import { initFirebaseAdmin } from './firebaseAdminInit.js';
import {
  generateFirebaseCustomTokenKeyless,
  isValidWifProviderResourceName,
  isProductionWifContext,
  resolveEffectiveOidcValidationPolicy,
  redactWifSecrets,
  WifSignerConfig,
} from './keylessWifSigner.js';
import {
  assertNoSandboxAdcOrStaticPrivateKey,
  assertValidDestinationWifTarget,
  LEGACY_PROJECT_ID,
  LEGACY_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
} from './vercelWifService.js';

import {
  Student,
  Invoice,
  Attendance,
  CashMutation,
  PaymentVerificationRequest,
  RegistrationStatus,
  StudentReport,
  TrainingSchedule,
} from '../types.js';
import { Coach } from '../types/coach.js';
import { InvoicePayment } from '../types/finance.js';
import {
  hashPasswordAsync,
  isPasswordHash,
  verifyPasswordHashAsync,
} from './passwordHash.js';
import { hashPhoneForIndex } from './loginRateLimiter.js';
import {
  stripStudentSecretFieldsForPublicDoc,
  stripCoachSecretFieldsForPublicDoc,
  projectStudentForCoachApi,
  projectCoachForStaffApi,
} from '../utils/piiSanitizer.js';

export const UNIFORM_PARENT_AUTH_ERROR_MESSAGE =
  'Nomor WhatsApp, ID Siswa (NIS), atau kata sandi tidak valid, atau akun belum aktif.';

/**
 * NEW-H-03 & ADV-L-02: Validasi ketat daftar invoiceIds pada PVR.
 * Menolak array kosong, elemen kosong, duplikasi ID tagihan (case-insensitive),
 * maupun potensi collision ID setelah normalisasi karakter non-alfanumerik (`safeInvId`).
 */
export function validateUniquePvrInvoiceIds(invoiceIds: unknown): string[] {
  if (!Array.isArray(invoiceIds) || invoiceIds.length === 0) {
    throw new Error('VALIDATION_ERROR: Tidak ada invoiceIds yang tercantum');
  }
  const seenCanonical = new Set<string>();
  const seenNormalizedPaymentKey = new Set<string>();
  const cleaned: string[] = [];
  for (const rawId of invoiceIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) {
      throw new Error('VALIDATION_ERROR: Setiap elemen invoiceIds wajib berupa ID tagihan yang valid.');
    }
    const cleanId = rawId.trim();
    const canonicalKey = cleanId.toUpperCase();
    const safeInvKey = canonicalKey.replace(/[^A-Z0-9_-]/g, '_');
    if (seenCanonical.has(canonicalKey) || seenNormalizedPaymentKey.has(safeInvKey)) {
      throw new Error(
        `VALIDATION_ERROR: Duplikasi atau benturan (collision) invoiceId terdeteksi pada permintaan verifikasi (${cleanId}). Persetujuan dibatalkan.`
      );
    }
    seenCanonical.add(canonicalKey);
    seenNormalizedPaymentKey.add(safeInvKey);
    cleaned.push(cleanId);
  }
  return cleaned;
}

/**
 * NEW-H-01, NEW-H-02, ADV-M-01 & ADV-L-02: Evaluasi otorisasi presensi Pelatih yang bersifat murni (pure)
 * sehingga dapat dijalankan secara identik DI DALAM transaksi atomik (InMemory & Firestore).
 * - Jadwal HANYA dipercaya jika diverifikasi & dikelola Admin melalui allowlist ketat (`managedByAdmin === true`).
 * - Coach dilarang menimpa presensi yang sudah ada (termasuk mengubah status, checkInTime, atau notes).
 */
export function evaluateCoachAttendanceAuthorization(params: {
  actor: AttendanceActorContext;
  student: Student;
  payload: AttendancePayload;
  existingAttendance: Attendance | null;
  coaches: Coach[];
  schedules: TrainingSchedule[];
  todayWib: string;
}): void {
  const { actor, student, payload, existingAttendance, coaches, schedules, todayWib } = params;
  if (actor.role === 'admin') return;

  if (payload.date !== todayWib) {
    const err: any = new Error(
      `FORBIDDEN_HISTORICAL_ATTENDANCE: Pelatih hanya dapat mencatat presensi untuk tanggal hari ini (${todayWib}). Perubahan tanggal ${payload.date} hanya diperbolehkan bagi Admin.`
    );
    err.statusCode = 403;
    err.code = 'FORBIDDEN_HISTORICAL_ATTENDANCE';
    throw err;
  }

  if (existingAttendance) {
    const statusChanged = existingAttendance.status !== payload.status;
    const checkInChanged =
      payload.checkInTime !== undefined &&
      payload.checkInTime.trim() !== '' &&
      payload.checkInTime.trim() !== existingAttendance.checkInTime;
    const notesChanged =
      payload.notes !== undefined &&
      payload.notes !== (existingAttendance.notes ?? '');

    if (statusChanged || checkInChanged || notesChanged) {
      const err: any = new Error(
        'COACH_OVERWRITE_FORBIDDEN: Perubahan status, jam masuk (checkInTime), atau catatan presensi yang sudah tercatat hanya diperbolehkan oleh Admin.'
      );
      err.statusCode = 403;
      err.code = 'COACH_OVERWRITE_FORBIDDEN';
      throw err;
    }
  }

  const claims = actor.claims || {};
  const claimCoachId = typeof claims.coachId === 'string' ? claims.coachId.trim() : '';
  const claimCoachName = typeof claims.coachName === 'string' ? claims.coachName.trim().toLowerCase() : '';
  const actorEmail = (actor.email || (typeof claims.email === 'string' ? claims.email : '') || '')
    .trim()
    .toLowerCase();

  const matchedCoach = coaches.find((c) => {
    if (!c) return false;
    const coachAny = c as any;
    if (claimCoachId && c.id === claimCoachId) return true;
    if (actor.uid && (coachAny.uid === actor.uid || coachAny.userId === actor.uid)) return true;
    if (coachAny.email && actorEmail && String(coachAny.email).trim().toLowerCase() === actorEmail) return true;
    if (claimCoachName && c.name && c.name.trim().toLowerCase() === claimCoachName) return true;
    return false;
  });

  if (!matchedCoach || matchedCoach.status !== 'Aktif') {
    const err: any = new Error(
      'COACH_SCOPE_FORBIDDEN: Profil pelatih aktif tidak ditemukan atau tidak terhubung pada database untuk akun ini.'
    );
    err.statusCode = 403;
    err.code = 'COACH_SCOPE_FORBIDDEN';
    throw err;
  }

  const targetKu = normalizeClassGroupCode(student.classGroupId);
  const coachKus = Array.isArray(matchedCoach.classGroups)
    ? matchedCoach.classGroups.map((g) => normalizeClassGroupCode(g))
    : [];
  const assignedByKu = coachKus.includes('ALL') || (targetKu.length > 0 && coachKus.includes(targetKu));

  const coachIdentifiers = new Set(
    [matchedCoach.id, matchedCoach.name, claimCoachName]
      .filter(Boolean)
      .map((s) => String(s).trim().toLowerCase())
  );

  // ADV-M-01: Allowlist ketat — Hanya jadwal yang secara eksplisit memiliki managedByAdmin === true
  // (dan bukan createdByRole === 'coach') yang boleh menjadi sumber penugasan Coach.
  const assignedBySchedule = schedules.some((sch) => {
    if (!sch || sch.date !== payload.date) return false;
    const schAny = sch as any;
    if (schAny.managedByAdmin !== true || schAny.createdByRole === 'coach') {
      return false;
    }
    const schKus = [
      ...(Array.isArray(sch.classGroups) ? sch.classGroups : []),
      ...(sch.classGroupId ? [sch.classGroupId] : []),
    ].map((g) => normalizeClassGroupCode(g));
    const kuMatch = schKus.includes('ALL') || (targetKu.length > 0 && schKus.includes(targetKu));
    if (!kuMatch) return false;
    const schCoaches = Array.isArray(sch.coaches)
      ? sch.coaches.map((c) => String(c).trim().toLowerCase())
      : [];
    return schCoaches.some((c) => coachIdentifiers.has(c));
  });

  if (!assignedByKu && !assignedBySchedule) {
    const err: any = new Error(
      `COACH_SCOPE_FORBIDDEN: Pelatih ${matchedCoach.name} tidak memiliki penugasan aktif untuk kelompok usia ${student.classGroupId} pada tanggal ${payload.date}.`
    );
    err.statusCode = 403;
    err.code = 'COACH_SCOPE_FORBIDDEN';
    throw err;
  }
}

export const INITIAL_CONFIRMED_SEQUENCE = 83; // Baseline NIS: BFA-083 telah terdaftar -> minimal BFA-084

export const REGISTRATION_DISABLED_CODE = 'REGISTRATION_DISABLED';
export const REGISTRATION_DISABLED_MESSAGE =
  'Pendaftaran siswa baru sedang dikunci sementara (REGISTRATION_DISABLED) hingga koneksi Firestore live dan counter siswa aktual selesai diverifikasi operator.';

export function createRegistrationDisabledError(detail?: string): Error & { statusCode: number; code: string } {
  const err: any = new Error(detail || REGISTRATION_DISABLED_MESSAGE);
  err.statusCode = 503;
  err.code = REGISTRATION_DISABLED_CODE;
  return err;
}

export function isStudentRegistrationEnabled(overrideFlag?: boolean): boolean {
  if (process.env.BFA_ENABLE_STUDENT_REGISTRATION === 'true') {
    return true;
  }
  return overrideFlag === true;
}

export interface TrustedBackendServiceOptions {
  allowRegistrationForTest?: boolean;
  todayDateProvider?: () => string;
  allowProductionTarget?: boolean;
}

export interface AttendanceActorContext {
  uid: string;
  role: 'admin' | 'coach';
  email?: string;
  claims?: Record<string, any>;
  todayDateOverride?: string;
}

export function getTodayWibDate(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().split('T')[0];
  }
}

export function normalizeClassGroupCode(value?: string): string {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '');
}

export interface BackendStudentPayload {
  name: string;
  nickname?: string;
  birthPlace: string;
  birthDate: string;
  gender: 'L' | 'P';
  parentName: string;
  phone: string;
  classGroupId: string;
  jerseyNumber: number;
  position?: string;
  documents?: { kk?: string; akte?: string; kia?: string; ijazah?: string };
  customPassword?: string;
}

export interface AttendancePayload {
  attendanceId?: string;
  studentId: string;
  date: string; // YYYY-MM-DD
  checkInTime?: string;
  status: 'HADIR' | 'TIDAK_HADIR';
  method?: 'BARCODE' | 'FINGERPRINT' | 'MANUAL';
  notes?: string;
}

export interface ProcessPaymentPayload {
  paymentId?: string;
  invoiceId: string;
  amount: number;
  method?: string;
  paymentMethod?: string;
  paymentDate?: string;
  staff?: string;
  staffName?: string;
  note?: string;
  transactionId?: string;
  receiptUrl?: string;
}

export interface CancelPaymentPayload {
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

export interface ApproveVerificationPayload {
  requestId: string;
  verifiedBy: string;
  notes?: string;
}

export interface RejectVerificationPayload {
  requestId: string;
  reason: string;
  staffName?: string;
}

export function normalizeStudentIdInput(input: string): string {
  const trimmed = (input || '').trim().toUpperCase();
  if (!trimmed) return '';
  const match = trimmed.match(/^(?:BFA[-_\s]*)?(\d+)$/);
  if (match) {
    const num = parseInt(match[1], 10);
    if (!Number.isNaN(num)) {
      return `BFA-${String(num).padStart(3, '0')}`;
    }
  }
  return trimmed;
}

export interface ParentAuthResult {
  success: boolean;
  token?: string;
  status?: 'AUTHENTICATED' | 'MULTIPLE_CHILDREN' | 'UNAPPROVED' | 'INVALID_CREDENTIALS' | 'NOT_FOUND' | 'AUTH_TOKEN_FAILED';
  requiresPassword?: boolean;
  user?: {
    role: 'parent';
    name: string;
    phone: string;
    studentId: string;
    studentName: string;
    classGroupId: string;
    claims: {
      role: 'parent';
      studentId: string;
      studentIds: string[];
    };
  };
  siblings?: Array<{
    id: string;
    name: string;
    parentName?: string;
    classGroupId: string;
    registrationStatus?: string;
  }>;
  message?: string;
}

export interface AdminAuthResult {
  success: boolean;
  token?: string;
  status?: 'AUTHENTICATED' | 'INACTIVE_ACCOUNT' | 'INVALID_CREDENTIALS';
  user?: {
    role: 'admin';
    name: string;
    email: string;
    claims: {
      role: 'admin';
      admin: true;
    };
  };
  message?: string;
}

export interface StudentSecurityProfile {
  passwordHash?: string;
  hashAlgorithm?: 'scrypt';
  /** Legacy plaintext field (read-only detection; NEVER written by new code) */
  customPassword?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface AttendanceTransactionResult {
  attendance: Attendance;
  feeGenerated: boolean;
  invoice?: Invoice;
  cancelledInvoiceId?: string;
}

export interface SaveDocOptions {
  deleteFields?: string[];
}

export interface DeleteAttendanceTransactionResult {
  success: boolean;
  deletedAttendanceId: string;
  deletedInvoiceId?: string;
}

/**
 * Backend Data Store Interface (Memory/Firestore Pluggable)
 */
export interface BackendDataStore {
  getStudentCounter(): Promise<number>;
  setStudentCounter(nextSeq: number): Promise<void>;
  getStudent(id: string): Promise<Student | null>;
  saveStudent(student: Student, options?: SaveDocOptions): Promise<void>;
  listStudents(): Promise<Student[]>;
  deleteStudentWithPrivateSubdocs?(studentId: string, phoneHashesToClean?: string[]): Promise<void>;
  getCoach?(id: string): Promise<Coach | null>;
  listCoaches?(): Promise<Coach[]>;
  saveCoach?(coach: Coach, options?: SaveDocOptions): Promise<void>;
  getCoachPrivateContact?(coachId: string): Promise<Record<string, any> | null>;
  saveCoachPrivateContact?(coachId: string, contact: Record<string, any>): Promise<void>;
  getTrainingSchedule?(id: string): Promise<TrainingSchedule | null>;
  listTrainingSchedules?(): Promise<TrainingSchedule[]>;
  saveTrainingSchedule?(schedule: TrainingSchedule): Promise<void>;
  deleteTrainingSchedule?(id: string): Promise<void>;
  getStudentReport?(studentId: string): Promise<StudentReport | null>;
  saveStudentReport?(studentId: string, report: StudentReport): Promise<void>;
  getInvoice(id: string): Promise<Invoice | null>;
  saveInvoice(invoice: Invoice): Promise<void>;
  listInvoicesByStudent(studentId: string): Promise<Invoice[]>;
  deleteInvoice?(id: string): Promise<void>;
  getAttendance(id: string): Promise<Attendance | null>;
  saveAttendance(attendance: Attendance): Promise<void>;
  deleteAttendance?(id: string): Promise<void>;
  recordAttendanceAtomicTransaction?(
    payload: AttendancePayload,
    student: Student,
    actor?: AttendanceActorContext,
    todayWib?: string
  ): Promise<AttendanceTransactionResult>;
  deleteAttendanceAtomicTransaction?(attendanceId: string): Promise<DeleteAttendanceTransactionResult>;
  saveInvoicePayment(payment: InvoicePayment): Promise<void>;
  getInvoicePayment?(id: string): Promise<InvoicePayment | null>;
  deleteInvoicePayment?(id: string): Promise<void>;
  listInvoicePaymentsByInvoice?(invoiceId: string): Promise<InvoicePayment[]>;
  saveCashMutation(mutation: CashMutation): Promise<void>;
  getCashMutation?(id: string): Promise<CashMutation | null>;
  deleteCashMutation?(id: string): Promise<void>;
  listCashMutationsByInvoice?(invoiceId: string): Promise<CashMutation[]>;
  getPaymentVerification(id: string): Promise<PaymentVerificationRequest | null>;
  savePaymentVerification(request: PaymentVerificationRequest): Promise<void>;
  createPaymentVerificationIfAbsent?(request: PaymentVerificationRequest): Promise<boolean>;
  getStudentPii?(studentId: string): Promise<Record<string, any> | null>;
  saveStudentPii?(studentId: string, pii: Record<string, any>): Promise<void>;
  getStudentSecurity?(studentId: string): Promise<StudentSecurityProfile | null>;
  saveStudentSecurity?(studentId: string, sec: StudentSecurityProfile): Promise<void>;
  getStudentIdsByPhoneHash?(phoneHash: string): Promise<string[]>;
  syncParentPhoneIndex?(studentId: string, oldPhone?: string | null, newPhone?: string | null): Promise<void>;
  updateStudentProfileAtomic?(params: {
    studentId: string;
    rawUpdates?: Partial<Student>;
    adminName?: string;
    rootDoc?: Student;
    deleteFields: string[];
    piiDoc?: Record<string, any>;
    securityDoc?: StudentSecurityProfile;
    securityDocIsLegacyMigration?: boolean;
    oldPhonesToClean: string[];
    newPhoneToIndex?: string;
  }): Promise<Student | void>;
  findStudentsByLegacyRootPhone?(normalizedPhone: string): Promise<Student[]>;
  registerStudentAtomic?(payload: Partial<Student>, registeredByRole?: 'admin' | 'public'): Promise<{ student: Student; generatedId: string }>;
  processInvoicePaymentAtomicTransaction?(payload: ProcessPaymentPayload): Promise<{
    success: boolean;
    alreadyProcessed?: boolean;
    invoice: Invoice;
    payment: InvoicePayment;
    mutation: CashMutation;
  }>;
  cancelInvoicePaymentAtomicTransaction?(payload: CancelPaymentPayload): Promise<CancelPaymentResult>;
  approvePaymentVerificationAtomicTransaction?(payload: ApproveVerificationPayload): Promise<{
    request: PaymentVerificationRequest;
    processedInvoices: Invoice[];
    createdPayments: InvoicePayment[];
  }>;
  rejectPaymentVerificationAtomicTransaction?(payload: RejectVerificationPayload): Promise<PaymentVerificationRequest>;
  projectId?: string;
  databaseId?: string;
}

/**
 * In-Memory Data Store Implementation for Tests and Staging Simulation
 */
export class InMemoryBackendStore implements BackendDataStore {
  public readonly projectId: string = 'demo-bfa-hub';
  public readonly databaseId: string = '(default)';
  private counter: number = INITIAL_CONFIRMED_SEQUENCE;
  private counterLock: Promise<void> = Promise.resolve();
  private pvrLocks: Map<string, Promise<void>> = new Map();
  private attendanceLocks: Map<string, Promise<void>> = new Map();
  private students: Map<string, Student> = new Map();
  private studentPii: Map<string, Record<string, any>> = new Map();
  private studentSecurity: Map<string, StudentSecurityProfile> = new Map();
  private parentPhoneIndex: Map<string, Set<string>> = new Map();
  private coaches: Map<string, Coach> = new Map();
  private coachPrivateContacts: Map<string, Record<string, any>> = new Map();
  private trainingSchedules: Map<string, TrainingSchedule> = new Map();
  private studentReports: Map<string, StudentReport> = new Map();
  private invoices: Map<string, Invoice> = new Map();
  private attendances: Map<string, Attendance> = new Map();
  private invoicePayments: Map<string, InvoicePayment> = new Map();
  private cashMutations: Map<string, CashMutation> = new Map();
  private paymentVerifications: Map<string, PaymentVerificationRequest> = new Map();
  public readCounts = {
    getStudent: 0,
    listStudents: 0,
    getStudentPii: 0,
    getStudentSecurity: 0,
    getStudentIdsByPhoneHash: 0,
    findStudentsByLegacyRootPhone: 0,
  };

  resetReadCounts(): void {
    this.readCounts = {
      getStudent: 0,
      listStudents: 0,
      getStudentPii: 0,
      getStudentSecurity: 0,
      getStudentIdsByPhoneHash: 0,
      findStudentsByLegacyRootPhone: 0,
    };
  }

  private indexStudentPhone(studentId: string, phone?: string | null): void {
    if (!phone) return;
    const norm = normalizePhoneNumber(phone);
    if (!norm) return;
    const phoneHash = hashPhoneForIndex(norm);
    const set = this.parentPhoneIndex.get(phoneHash) || new Set<string>();
    set.add(studentId);
    this.parentPhoneIndex.set(phoneHash, set);
  }

  private removeStudentFromPhoneIndex(studentId: string, phone?: string | null): void {
    if (!phone) return;
    const norm = normalizePhoneNumber(phone);
    if (!norm) return;
    const phoneHash = hashPhoneForIndex(norm);
    const set = this.parentPhoneIndex.get(phoneHash);
    if (set) {
      set.delete(studentId);
      if (set.size === 0) this.parentPhoneIndex.delete(phoneHash);
    }
  }

  async getStudentCounter(): Promise<number> {
    return this.counter;
  }
  async setStudentCounter(nextSeq: number): Promise<void> {
    this.counter = nextSeq;
  }
  async getNextStudentCounterAtomic(): Promise<number> {
    let releaseLock: () => void = () => {};
    const nextLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const currentLock = this.counterLock;
    this.counterLock = nextLock;

    await currentLock;
    try {
      this.counter += 1;
      return this.counter;
    } finally {
      releaseLock();
    }
  }

  async registerStudentAtomic(
    payload: Partial<Student>,
    registeredByRole: 'admin' | 'public' = 'public'
  ): Promise<{ student: Student; generatedId: string }> {
    const rawCustomPassword =
      typeof payload.customPassword === 'string' && payload.customPassword.trim().length > 0
        ? payload.customPassword.trim()
        : undefined;
    const precomputedHash = rawCustomPassword ? await hashPasswordAsync(rawCustomPassword) : undefined;

    let releaseLock: () => void = () => {};
    const nextLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const currentLock = this.counterLock;
    this.counterLock = nextLock;

    await currentLock;
    try {
      let maxDocSeq = 0;
      for (const s of this.students.values()) {
        const match = String(s.id).match(/^BFA-(\d+)$/i);
        if (match) {
          const num = parseInt(match[1], 10);
          if (num > maxDocSeq) maxDocSeq = num;
        }
      }
      const currentSequence = Math.max(INITIAL_CONFIRMED_SEQUENCE, maxDocSeq, this.counter);
      let nextSequence = currentSequence + 1;
      let candidateId = `BFA-${String(nextSequence).padStart(3, '0')}`;

      while (this.students.has(candidateId)) {
        nextSequence++;
        candidateId = `BFA-${String(nextSequence).padStart(3, '0')}`;
      }

      this.counter = nextSequence;
      const initialRegStatus: RegistrationStatus = registeredByRole === 'admin' ? 'DISETUJUI' : 'MENUNGGU_VERIFIKASI';
      const nowIso = new Date().toISOString();

      // H-01 & H-05: Pisahkan PII ke /private/pii dan hash sandi dengan salted scrypt ke /private/security
      const { publicStudent, piiSubdoc } = stripStudentSecretFieldsForPublicDoc(payload);
      const hasCustomPassword = Boolean(precomputedHash);

      const storedRootStudent: Student = {
        ...publicStudent,
        id: candidateId,
        hasCustomPassword,
        registrationStatus: initialRegStatus,
      } as Student;

      // Dokumen root /students/{id} TIDAK menyimpan phone, birthPlace, birthDate, documents, atau customPassword
      this.students.set(candidateId, storedRootStudent);
      this.studentPii.set(candidateId, {
        ...piiSubdoc,
        updatedAt: nowIso,
      });
      if (piiSubdoc.phone) {
        this.indexStudentPhone(candidateId, piiSubdoc.phone);
      }
      if (hasCustomPassword && precomputedHash) {
        this.studentSecurity.set(candidateId, {
          passwordHash: precomputedHash,
          hashAlgorithm: 'scrypt',
          updatedAt: nowIso,
          updatedBy: registeredByRole === 'admin' ? 'SYSTEM_ADMIN_BFA' : 'SELF_REGISTRATION',
        });
      }
      return { student: storedRootStudent, generatedId: candidateId };
    } finally {
      releaseLock();
    }
  }
  async getStudent(id: string): Promise<Student | null> {
    this.readCounts.getStudent += 1;
    return this.students.get(id) || null;
  }
  async saveStudent(student: Student, options?: SaveDocOptions): Promise<void> {
    const existing = this.students.get(student.id);
    const merged: Record<string, any> = { ...(existing || {}), ...student };
    if (options?.deleteFields && options.deleteFields.length > 0) {
      for (const field of options.deleteFields) {
        delete merged[field];
      }
    }
    this.students.set(student.id, merged as Student);
  }
  async listStudents(): Promise<Student[]> {
    this.readCounts.listStudents += 1;
    return Array.from(this.students.values());
  }
  async deleteStudentWithPrivateSubdocs(studentId: string, phoneHashesToClean: string[] = []): Promise<void> {
    const existing = this.students.get(studentId);
    const pii = this.studentPii.get(studentId);
    if (existing?.phone) this.removeStudentFromPhoneIndex(studentId, existing.phone);
    if (pii?.phone) this.removeStudentFromPhoneIndex(studentId, pii.phone);
    for (const h of phoneHashesToClean) {
      const set = this.parentPhoneIndex.get(h);
      if (set) {
        set.delete(studentId);
        if (set.size === 0) this.parentPhoneIndex.delete(h);
      }
    }
    this.students.delete(studentId);
    this.studentPii.delete(studentId);
    this.studentSecurity.delete(studentId);
  }
  async getCoach(id: string): Promise<Coach | null> {
    return this.coaches.get(id) || null;
  }
  async listCoaches(): Promise<Coach[]> {
    return Array.from(this.coaches.values());
  }
  async saveCoach(coach: Coach, options?: SaveDocOptions): Promise<void> {
    const existing = this.coaches.get(coach.id);
    const merged: Record<string, any> = { ...(existing || {}), ...coach };
    if (options?.deleteFields && options.deleteFields.length > 0) {
      for (const field of options.deleteFields) {
        delete merged[field];
      }
    }
    this.coaches.set(coach.id, merged as Coach);
  }
  async getCoachPrivateContact(coachId: string): Promise<Record<string, any> | null> {
    return this.coachPrivateContacts.get(coachId) || null;
  }
  async saveCoachPrivateContact(coachId: string, contact: Record<string, any>): Promise<void> {
    this.coachPrivateContacts.set(coachId, { ...(this.coachPrivateContacts.get(coachId) || {}), ...contact });
  }
  async getTrainingSchedule(id: string): Promise<TrainingSchedule | null> {
    return this.trainingSchedules.get(id) || null;
  }
  async listTrainingSchedules(): Promise<TrainingSchedule[]> {
    return Array.from(this.trainingSchedules.values());
  }
  async saveTrainingSchedule(schedule: TrainingSchedule): Promise<void> {
    this.trainingSchedules.set(schedule.id, { ...schedule });
  }
  async deleteTrainingSchedule(id: string): Promise<void> {
    this.trainingSchedules.delete(id);
  }
  async getStudentReport(studentId: string): Promise<StudentReport | null> {
    return this.studentReports.get(studentId) || null;
  }
  async saveStudentReport(studentId: string, report: StudentReport): Promise<void> {
    this.studentReports.set(studentId, { ...report, studentId });
  }
  async getStudentPii(studentId: string): Promise<Record<string, any> | null> {
    this.readCounts.getStudentPii += 1;
    return this.studentPii.get(studentId) || null;
  }
  async saveStudentPii(studentId: string, pii: Record<string, any>): Promise<void> {
    // ADV-L-01: Pure write without hidden parentPhoneIndex side-effects so tests exercise real syncParentPhoneIndex
    const prev = this.studentPii.get(studentId);
    const merged = { ...(prev || {}), ...pii };
    this.studentPii.set(studentId, merged);
  }
  async getStudentSecurity(studentId: string): Promise<StudentSecurityProfile | null> {
    this.readCounts.getStudentSecurity += 1;
    return this.studentSecurity.get(studentId) || null;
  }
  async saveStudentSecurity(studentId: string, sec: StudentSecurityProfile): Promise<void> {
    const next: StudentSecurityProfile = { ...(this.studentSecurity.get(studentId) || {}), ...sec };
    if (next.passwordHash) {
      delete next.customPassword;
    }
    this.studentSecurity.set(studentId, next);
  }
  async getStudentIdsByPhoneHash(phoneHash: string): Promise<string[]> {
    this.readCounts.getStudentIdsByPhoneHash += 1;
    const set = this.parentPhoneIndex.get(phoneHash);
    return set ? Array.from(set) : [];
  }
  async syncParentPhoneIndex(studentId: string, oldPhone?: string | null, newPhone?: string | null): Promise<void> {
    if (oldPhone) {
      const oldNorm = normalizePhoneNumber(oldPhone);
      const newNorm = newPhone ? normalizePhoneNumber(newPhone) : '';
      if (oldNorm && oldNorm !== newNorm) {
        this.removeStudentFromPhoneIndex(studentId, oldNorm);
      }
    }
    if (newPhone) {
      this.indexStudentPhone(studentId, newPhone);
    }
  }
  async updateStudentProfileAtomic(params: {
    studentId: string;
    rootDoc: Student;
    deleteFields: string[];
    piiDoc?: Record<string, any>;
    securityDoc?: StudentSecurityProfile;
    securityDocIsLegacyMigration?: boolean;
    oldPhonesToClean: string[];
    newPhoneToIndex?: string;
  }): Promise<void> {
    // Snapshot state for atomic rollback if any step throws
    const prevRoot = this.students.get(params.studentId);
    const prevPii = this.studentPii.get(params.studentId);
    const prevSec = this.studentSecurity.get(params.studentId);
    try {
      if (params.piiDoc && Object.keys(params.piiDoc).length > 0) {
        await this.saveStudentPii(params.studentId, params.piiDoc);
      }
      if (params.securityDoc) {
        // AUDIT-3B69-M-02: Jangan timpa passwordHash valid di /private/security dengan hasil pra-hash migrasi legacy.
        const liveHasValidHash = Boolean(prevSec?.passwordHash && isPasswordHash(prevSec.passwordHash));
        if (!params.securityDocIsLegacyMigration || !liveHasValidHash) {
          await this.saveStudentSecurity(params.studentId, params.securityDoc);
        }
      }
      for (const oldPhone of params.oldPhonesToClean) {
        await this.syncParentPhoneIndex(params.studentId, oldPhone, params.newPhoneToIndex || '');
      }
      if (params.oldPhonesToClean.length === 0 && params.newPhoneToIndex) {
        await this.syncParentPhoneIndex(params.studentId, null, params.newPhoneToIndex);
      }
      await this.saveStudent(params.rootDoc, { deleteFields: params.deleteFields });
    } catch (err) {
      if (prevRoot) this.students.set(params.studentId, prevRoot);
      else this.students.delete(params.studentId);
      if (prevPii) this.studentPii.set(params.studentId, prevPii);
      else this.studentPii.delete(params.studentId);
      if (prevSec) this.studentSecurity.set(params.studentId, prevSec);
      else this.studentSecurity.delete(params.studentId);
      throw err;
    }
  }
  async findStudentsByLegacyRootPhone(normalizedPhone: string): Promise<Student[]> {
    this.readCounts.findStudentsByLegacyRootPhone += 1;
    const matches: Student[] = [];
    for (const s of this.students.values()) {
      if (s.phone && normalizePhoneNumber(s.phone) === normalizedPhone) {
        matches.push(s);
        if (matches.length >= 10) break;
      }
    }
    return matches;
  }
  private async withKeyLock<T>(lockMap: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const nextLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prevLock = lockMap.get(key) || Promise.resolve();
    lockMap.set(key, nextLock);
    await prevLock;
    try {
      return await fn();
    } finally {
      release();
      if (lockMap.get(key) === nextLock) {
        lockMap.delete(key);
      }
    }
  }
  async recordAttendanceAtomicTransaction(
    payload: AttendancePayload,
    student: Student,
    actor: AttendanceActorContext = { uid: 'internal-admin', role: 'admin' },
    todayWib: string = getTodayWibDate()
  ): Promise<AttendanceTransactionResult> {
    const compactDate = payload.date.replace(/-/g, '');
    const lockKey = `${student.id}:${compactDate}`;
    return await this.withKeyLock(this.attendanceLocks, lockKey, async () => {
      const deterministicAttId = `ATT-${student.id}-${compactDate}`;
      const requestedId = actor.role === 'coach' ? '' : (payload.attendanceId?.trim() || '');
      const requestedExisting =
        requestedId && requestedId !== deterministicAttId ? this.attendances.get(requestedId) : undefined;
      const validRequestedExisting =
        requestedExisting &&
        requestedExisting.studentId === student.id &&
        requestedExisting.date === payload.date
          ? requestedExisting
          : undefined;

      // Cari existing attendance deterministik atau legacy untuk pasangan (studentId, date)
      const existingByDate = Array.from(this.attendances.values()).find(
        (att) => att.studentId === student.id && att.date === payload.date
      );
      const existingAttendance =
        this.attendances.get(deterministicAttId) || validRequestedExisting || existingByDate || null;

      // NEW-H-01 & NEW-H-02: Enforce otorisasi Coach (tanggal, scope KU/jadwal admin, anti-overwrite) DI DALAM lock atomik
      evaluateCoachAttendanceAuthorization({
        actor,
        student,
        payload,
        existingAttendance,
        coaches: Array.from(this.coaches.values()),
        schedules: Array.from(this.trainingSchedules.values()),
        todayWib,
      });

      const deterministicInvoiceId = `INV-LAT-${student.id}-${compactDate}`;
      const studentInvoices = Array.from(this.invoices.values()).filter((i) => i.studentId === student.id);
      const existingTrainingInvoice =
        this.invoices.get(deterministicInvoiceId) ||
        studentInvoices.find(
          (inv) =>
            inv.type === 'Latihan' &&
            (inv.attendanceDate === payload.date || inv.id === deterministicInvoiceId)
        );

      if (
        existingAttendance &&
        existingAttendance.status === payload.status &&
        existingAttendance.checkInTime === (payload.checkInTime || existingAttendance.checkInTime)
      ) {
        return {
          attendance: existingAttendance,
          feeGenerated: Boolean(existingAttendance.feeGenerated || existingTrainingInvoice),
          invoice: existingTrainingInvoice,
        };
      }

      const isHadir = payload.status === 'HADIR';
      let feeGenerated = false;
      let resultInvoice: Invoice | undefined;
      let cancelledInvoiceId: string | undefined;

      if (isHadir) {
        if (!existingTrainingInvoice) {
          const nowIso = new Date().toISOString();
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
          this.invoices.set(deterministicInvoiceId, { ...resultInvoice });
        } else {
          resultInvoice = existingTrainingInvoice;
        }
        feeGenerated = true;
      } else {
        if (existingTrainingInvoice) {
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
          this.invoices.delete(existingTrainingInvoice.id);
          cancelledInvoiceId = existingTrainingInvoice.id;
        }
        feeGenerated = false;
        resultInvoice = undefined;
      }

      // NEW-H-02: ID deterministik untuk semua dokumen baru (dan selalu untuk Coach)
      const writeAttendanceId = existingAttendance?.id || deterministicAttId;
      const newAttendance: Attendance = {
        id: writeAttendanceId,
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

      this.attendances.set(newAttendance.id, { ...newAttendance });

      return {
        attendance: newAttendance,
        feeGenerated,
        invoice: resultInvoice,
        ...(cancelledInvoiceId ? { cancelledInvoiceId } : {}),
      };
    });
  }

  async deleteAttendanceAtomicTransaction(attendanceId: string): Promise<DeleteAttendanceTransactionResult> {
    const cleanId = attendanceId.trim();
    const peek = this.attendances.get(cleanId);
    if (!peek) {
      const err: any = new Error(`NOT_FOUND: Catatan presensi ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }
    const compactDate = peek.date.replace(/-/g, '');
    const lockKey = `${peek.studentId}:${compactDate}`;
    return await this.withKeyLock(this.attendanceLocks, lockKey, async () => {
      const existing = this.attendances.get(cleanId);
      if (!existing) {
        const err: any = new Error(`NOT_FOUND: Catatan presensi ${cleanId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const deterministicInvoiceId = `INV-LAT-${existing.studentId}-${compactDate}`;
      const relatedLatihan = Array.from(this.invoices.values()).filter(
        (inv) =>
          inv.studentId === existing.studentId &&
          inv.type === 'Latihan' &&
          (inv.attendanceDate === existing.date || inv.id === deterministicInvoiceId)
      );

      for (const inv of relatedLatihan) {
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
      }

      this.attendances.delete(cleanId);
      let deletedInvoiceId: string | undefined;
      for (const inv of relatedLatihan) {
        this.invoices.delete(inv.id);
        if (!deletedInvoiceId) deletedInvoiceId = inv.id;
      }

      return {
        success: true,
        deletedAttendanceId: cleanId,
        deletedInvoiceId,
      };
    });
  }
  async rejectPaymentVerificationAtomicTransaction(
    payload: RejectVerificationPayload
  ): Promise<PaymentVerificationRequest> {
    const cleanReqId = (payload.requestId || '').trim();
    if (!cleanReqId) {
      throw new Error('VALIDATION_ERROR: requestId wajib diisi');
    }
    return await this.withKeyLock(this.pvrLocks, cleanReqId, async () => {
      const request = this.paymentVerifications.get(cleanReqId);
      if (!request) {
        const err: any = new Error(`NOT_FOUND: Permintaan verifikasi ${cleanReqId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      if (request.status !== 'MENUNGGU_VERIFIKASI') {
        const err: any = new Error(
          `INVALID_STATE: Permintaan berstatus ${request.status}, tidak dapat ditolak ulang`
        );
        err.statusCode = 409;
        err.code = 'INVALID_STATE';
        throw err;
      }
      const nowIso = new Date().toISOString();
      const updatedRequest: PaymentVerificationRequest = {
        ...request,
        status: 'DITOLAK',
        rejectionReason:
          payload.reason?.trim() || 'Bukti transfer tidak sesuai / dana belum masuk rekening kasir.',
        verifiedAt: nowIso,
        verifiedBy: payload.staffName || 'Admin BFA',
        updatedAt: nowIso,
      };
      this.paymentVerifications.set(cleanReqId, { ...updatedRequest });
      return updatedRequest;
    });
  }
  async withPvrLock<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    return await this.withKeyLock(this.pvrLocks, requestId.trim(), fn);
  }
  async getInvoice(id: string): Promise<Invoice | null> {
    return this.invoices.get(id) || null;
  }
  async saveInvoice(invoice: Invoice): Promise<void> {
    this.invoices.set(invoice.id, { ...invoice });
  }
  async deleteInvoice(id: string): Promise<void> {
    this.invoices.delete(id);
  }
  async listInvoicesByStudent(studentId: string): Promise<Invoice[]> {
    return Array.from(this.invoices.values()).filter(i => i.studentId === studentId);
  }
  async getAttendance(id: string): Promise<Attendance | null> {
    return this.attendances.get(id) || null;
  }
  async saveAttendance(attendance: Attendance): Promise<void> {
    this.attendances.set(attendance.id, { ...attendance });
  }
  async deleteAttendance(id: string): Promise<void> {
    this.attendances.delete(id);
  }
  async saveInvoicePayment(payment: InvoicePayment): Promise<void> {
    this.invoicePayments.set(payment.id, { ...payment });
  }
  async getInvoicePayment(id: string): Promise<InvoicePayment | null> {
    return this.invoicePayments.get(id) || null;
  }
  async deleteInvoicePayment(id: string): Promise<void> {
    this.invoicePayments.delete(id);
  }
  async listInvoicePaymentsByInvoice(invoiceId: string): Promise<InvoicePayment[]> {
    return Array.from(this.invoicePayments.values()).filter(p => p.invoiceId === invoiceId);
  }
  async saveCashMutation(mutation: CashMutation): Promise<void> {
    this.cashMutations.set(mutation.id, { ...mutation });
  }
  async getCashMutation(id: string): Promise<CashMutation | null> {
    return this.cashMutations.get(id) || null;
  }
  async deleteCashMutation(id: string): Promise<void> {
    this.cashMutations.delete(id);
  }
  async listCashMutationsByInvoice(invoiceId: string): Promise<CashMutation[]> {
    return Array.from(this.cashMutations.values()).filter(m => m.invoiceId === invoiceId);
  }
  async getPaymentVerification(id: string): Promise<PaymentVerificationRequest | null> {
    return this.paymentVerifications.get(id) || null;
  }
  async savePaymentVerification(request: PaymentVerificationRequest): Promise<void> {
    this.paymentVerifications.set(request.id, { ...request });
  }

  async createPaymentVerificationIfAbsent(request: PaymentVerificationRequest): Promise<boolean> {
    return await this.withPvrLock(request.id, async () => {
      if (this.paymentVerifications.has(request.id)) return false;
      this.paymentVerifications.set(request.id, { ...request });
      return true;
    });
  }

  // Debug Helpers
  getAllPaymentVerifications(): PaymentVerificationRequest[] {
    return Array.from(this.paymentVerifications.values());
  }
  getAllCashMutations(): CashMutation[] {
    return Array.from(this.cashMutations.values());
  }
  getAllInvoicePayments(): InvoicePayment[] {
    return Array.from(this.invoicePayments.values());
  }
  getAllInvoices(): Invoice[] {
    return Array.from(this.invoices.values());
  }
  getAllAttendances(): Attendance[] {
    return Array.from(this.attendances.values());
  }
}

/**
 * FAIL-CLOSED ENVIRONMENT GUARD (PRODUCTION LOCK)
 */
export function assertStagingBackendIsolation(
  targetEnv: string,
  options?: { allowProductionTarget?: boolean }
): void {
  const allowProd = Boolean(options?.allowProductionTarget);
  const isProdEnv = targetEnv === 'production' || targetEnv === 'bfa-hub-production-2026';

  if (isProdEnv && !allowProd) {
    throw new Error(
      '[TrustedBackend Guard] FATAL: Eksekusi backend langsung ke Firebase Production bfa-hub-production-2026 DITOLAK. ' +
      'Operasi ini dibatasi hanya untuk target Legacy (future-wonder-jwh4c) / Emulator terkontrol.'
    );
  }

  if (allowProd && !isProdEnv) {
    throw new Error(
      `[TrustedBackend Guard] FATAL: Mode Production opt-in menolak target env "${targetEnv}" (fallback ke Legacy/Emulator dilarang).`
    );
  }
}

/**
 * TRUSTED BACKEND SERVICE IMPLEMENTATION
 */
export class TrustedBackendService {
  constructor(
    private store: BackendDataStore,
    private env: string = 'legacy',
    private options: TrustedBackendServiceOptions = {}
  ) {
    assertStagingBackendIsolation(env, { allowProductionTarget: options.allowProductionTarget });

    const storeProjectId = (store as any)?.projectId;
    const isProdEnv =
      env === 'production' ||
      env === PRODUCTION_PROJECT_ID ||
      Boolean(options.allowProductionTarget);
    if (isProdEnv && storeProjectId !== PRODUCTION_PROJECT_ID) {
      throw new Error(
        `[TrustedBackend Guard] FATAL: Service Production menolak store dengan projectId "${storeProjectId || '<kosong>'}" (wajib "${PRODUCTION_PROJECT_ID}").`
      );
    }
    if (!isProdEnv && storeProjectId === PRODUCTION_PROJECT_ID) {
      throw new Error(
        `[TrustedBackend Guard] FATAL: Service non-Production ("${env}") menolak store Production ("${PRODUCTION_PROJECT_ID}").`
      );
    }
  }

  public isRegistrationEnabled(): boolean {
    if (process.env.BFA_ENABLE_STUDENT_REGISTRATION === 'true') {
      return true;
    }
    const isCloudTarget =
      this.store?.projectId === 'future-wonder-jwh4c' ||
      this.store?.projectId === PRODUCTION_PROJECT_ID ||
      this.store?.constructor?.name === 'FirestoreBackendStore';
    if (isCloudTarget || process.env.VERCEL === '1') {
      return false;
    }
    return this.options.allowRegistrationForTest === true;
  }

  /**
   * 1. ATOMIC STUDENT REGISTRATION WITH MONOTONIC COUNTER
   */
  async registerStudentAndIncrementCounter(
    payload: BackendStudentPayload,
    registeredByRole: 'admin' | 'public' = 'public'
  ): Promise<{ student: Student; generatedId: string }> {
    if (!this.isRegistrationEnabled()) {
      throw createRegistrationDisabledError();
    }

    if (!payload.name || payload.name.trim().length === 0) {
      throw new Error('VALIDATION_ERROR: Nama siswa wajib diisi');
    }
    if (!payload.birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(payload.birthDate)) {
      throw new Error('VALIDATION_ERROR: Format tanggal lahir tidak valid (harus YYYY-MM-DD)');
    }
    if (!payload.phone || payload.phone.trim().length === 0) {
      throw new Error('VALIDATION_ERROR: Nomor WhatsApp orang tua wajib diisi');
    }

    const normalizedPhone = normalizePhoneNumber(payload.phone);
    if (!normalizedPhone || normalizedPhone.length < 9) {
      throw new Error('VALIDATION_ERROR: Nomor telepon tidak valid');
    }

    const initialRegStatus: RegistrationStatus = registeredByRole === 'admin' ? 'DISETUJUI' : 'MENUNGGU_VERIFIKASI';
    const nowIso = new Date().toISOString();

    const baseStudentPayload: Partial<Student> = {
      name: payload.name.trim(),
      nickname: payload.nickname?.trim() || payload.name.trim().split(' ')[0],
      avatar: '',
      birthPlace: payload.birthPlace?.trim() || '-',
      birthDate: payload.birthDate,
      gender: payload.gender || 'L',
      parentName: payload.parentName?.trim() || '-',
      phone: normalizedPhone,
      classGroupId: payload.classGroupId || 'U10',
      status: 'Aktif',
      joinedDate: nowIso.split('T')[0],
      position: (payload.position as any) || 'Belum Ditentukan',
      jerseyNumber: payload.jerseyNumber || 0,
      documents: payload.documents || {},
      customPassword: payload.customPassword?.trim() || undefined,
      registrationStatus: initialRegStatus,
      registrationDate: nowIso,
      verifiedAt: registeredByRole === 'admin' ? nowIso : undefined,
      verifiedBy: registeredByRole === 'admin' ? 'SYSTEM_ADMIN_BFA' : undefined,
    };

    if (typeof (this.store as any).registerStudentAtomic === 'function') {
      return await (this.store as any).registerStudentAtomic(baseStudentPayload, registeredByRole);
    }

    let nextSeq: number;
    try {
      nextSeq = typeof (this.store as any).getNextStudentCounterAtomic === 'function'
        ? await (this.store as any).getNextStudentCounterAtomic()
        : ((await this.store.getStudentCounter()) + 1);
    } catch (err: any) {
      if (err?.code === 'REGISTRATION_DISABLED' || err?.code === 'COUNTER_UNVERIFIED') {
        throw err;
      }
      const counterErr: any = new Error(
        `Gagal memverifikasi counter siswa live dari store: ${err?.message || err}`
      );
      counterErr.code = 'COUNTER_UNVERIFIED';
      counterErr.statusCode = 503;
      throw counterErr;
    }
    await this.store.setStudentCounter(nextSeq);
    const formattedId = `BFA-${String(nextSeq).padStart(3, '0')}`;

    const newStudent: Student = {
      ...baseStudentPayload,
      id: formattedId,
    } as Student;

    await this.store.saveStudent(newStudent);
    return { student: newStudent, generatedId: formattedId };
  }

  /**
   * 1B. ADMIN-ONLY STUDENT PROFILE UPDATE (H-01, NEW-M-01, ADV-H-03, ADV-M-04)
   * - Menyalin PII legacy dari root ke /private/pii SEBELUM menghapus field PII di root.
   * - ADV-H-03: Jika dokumen root/security legacy masih menyimpan `customPassword` plaintext dan
   *   belum memiliki `passwordHash`, sistem secara otomatis meng-hash ke salted scrypt, menulis ke
   *   `/private/security`, dan memverifikasi pembacaan hash (`isPasswordHash`) SEBELUM menghapus
   *   `customPassword` dari root. Jika penyimpanan/verifikasi `/private/security` gagal, operasi
   *   batal tertutup (fail-closed) tanpa menghapus kredensial legacy atau membuka login tanpa sandi.
   * - ADV-M-04: Membersihkan seluruh nomor telepon lama dari root maupun `/private/pii` dan
   *   menjalankan pembaruan secara atomik via `updateStudentProfileAtomic` bila didukung store.
   */
  async updateStudentByAdmin(
    studentId: string,
    updates: Partial<Student>,
    adminName: string = 'Admin BFA'
  ): Promise<Student> {
    const cleanId = (studentId || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: ID siswa wajib diisi untuk pembaruan');
    }
    const existing = await this.store.getStudent(cleanId);
    if (!existing) {
      const err: any = new Error(`NOT_FOUND: Siswa dengan ID ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const existingPii =
      typeof this.store.getStudentPii === 'function' ? await this.store.getStudentPii(cleanId) : null;
    const existingSec =
      typeof this.store.getStudentSecurity === 'function' ? await this.store.getStudentSecurity(cleanId) : null;

    const { publicStudent: cleanExisting, piiSubdoc: legacyRootPii } = stripStudentSecretFieldsForPublicDoc(existing);
    const { publicStudent: cleanUpdates, piiSubdoc: incomingPii } = stripStudentSecretFieldsForPublicDoc(updates);

    delete (cleanUpdates as any).id;
    delete (cleanUpdates as any).customPassword;

    const mergedPii: Record<string, any> = {
      ...legacyRootPii,
      ...(existingPii || {}),
      ...incomingPii,
    };

    const legacyRootPass =
      typeof existing.customPassword === 'string' && existing.customPassword.trim().length > 0
        ? existing.customPassword.trim()
        : '';
    const legacySecPass =
      typeof existingSec?.customPassword === 'string' && existingSec.customPassword.trim().length > 0
        ? existingSec.customPassword.trim()
        : '';
    const incomingPass =
      typeof updates.customPassword === 'string' && updates.customPassword.trim().length > 0 &&
      updates.customPassword.trim() !== '********'
        ? updates.customPassword.trim()
        : '';

    const hasValidExistingHash = Boolean(existingSec?.passwordHash && isPasswordHash(existingSec.passwordHash));
    const requiresPasswordProtection = Boolean(
      existing.hasCustomPassword ||
        cleanUpdates.hasCustomPassword ||
        hasValidExistingHash ||
        legacyRootPass ||
        legacySecPass ||
        incomingPass
    );

    const nowIso = new Date().toISOString();
    let migratedSecurityDoc: StudentSecurityProfile | undefined;

    // ADV-H-03: Jika ada sandi baru atau sandi legacy plaintext yang belum ter-hash,
    // hash dengan salted scrypt dan simpan ke /private/security terlebih dahulu.
    const plaintextToMigrate = incomingPass || (!hasValidExistingHash ? (legacySecPass || legacyRootPass) : '');
    if (plaintextToMigrate) {
      if (typeof this.store.saveStudentSecurity !== 'function' || typeof this.store.getStudentSecurity !== 'function') {
        const err: any = new Error(
          'SECURITY_STORE_UNAVAILABLE: Penyimpanan /private/security tidak tersedia untuk mengamankan kredensial siswa.'
        );
        err.statusCode = 500;
        err.code = 'SECURITY_STORE_UNAVAILABLE';
        throw err;
      }
      const computedHash = await hashPasswordAsync(plaintextToMigrate);
      migratedSecurityDoc = {
        passwordHash: computedHash,
        hashAlgorithm: 'scrypt',
        updatedAt: nowIso,
        updatedBy: adminName,
      };
    }

    // Kumpulkan seluruh nomor lama baik dari root maupun /private/pii (ADV-M-04)
    const oldPhonesSet = new Set<string>();
    if (existing.phone && existing.phone.trim() && existing.phone.trim() !== '-') {
      oldPhonesSet.add(existing.phone.trim());
    }
    if (existingPii?.phone && String(existingPii.phone).trim() && String(existingPii.phone).trim() !== '-') {
      oldPhonesSet.add(String(existingPii.phone).trim());
    }
    const nextPhone = (mergedPii.phone || '') as string;

    const mergedRoot: Student = {
      ...cleanExisting,
      ...cleanUpdates,
      id: cleanId,
      // ADV-H-03: Pertahankan hasCustomPassword = true jika akun sebelumnya memiliki sandi / hash / legacy customPassword
      hasCustomPassword: requiresPasswordProtection,
    } as Student;

    delete (mergedRoot as any).phone;
    delete (mergedRoot as any).birthPlace;
    delete (mergedRoot as any).birthDate;
    delete (mergedRoot as any).documents;
    delete (mergedRoot as any).customPassword;

    const hasAnyPii = Object.keys(mergedPii).length > 0;
    const piiPayloadToWrite = hasAnyPii ? { ...mergedPii, updatedAt: nowIso } : undefined;

    const securityDocIsLegacyMigration = Boolean(migratedSecurityDoc && !incomingPass);

    if (typeof this.store.updateStudentProfileAtomic === 'function') {
      const txMerged = await this.store.updateStudentProfileAtomic({
        studentId: cleanId,
        rawUpdates: updates,
        adminName,
        rootDoc: mergedRoot,
        deleteFields: ['phone', 'birthPlace', 'birthDate', 'documents', 'customPassword'],
        piiDoc: piiPayloadToWrite,
        securityDoc: migratedSecurityDoc,
        securityDocIsLegacyMigration,
        oldPhonesToClean: Array.from(oldPhonesSet),
        newPhoneToIndex: nextPhone,
      });
      if (txMerged && typeof txMerged === 'object' && 'id' in txMerged) {
        return txMerged;
      }
    } else {
      if (piiPayloadToWrite) {
        if (typeof this.store.saveStudentPii !== 'function') {
          const err: any = new Error('PII store tidak tersedia untuk pemisahan data pribadi siswa.');
          err.statusCode = 500;
          err.code = 'PII_STORE_UNAVAILABLE';
          throw err;
        }
        await this.store.saveStudentPii(cleanId, piiPayloadToWrite);
      }

      if (migratedSecurityDoc) {
        // AUDIT-3B69-M-02: Periksa ulang /private/security sebelum menulis migrasi legacy agar tidak menimpa hash terbaru.
        const latestSecBeforeWrite = await this.store.getStudentSecurity!(cleanId);
        const latestHasValidHash = Boolean(
          latestSecBeforeWrite?.passwordHash && isPasswordHash(latestSecBeforeWrite.passwordHash)
        );
        if (!securityDocIsLegacyMigration || !latestHasValidHash) {
          await this.store.saveStudentSecurity!(cleanId, migratedSecurityDoc);
        }
        const verifiedSec = await this.store.getStudentSecurity!(cleanId);
        if (!verifiedSec?.passwordHash || !isPasswordHash(verifiedSec.passwordHash)) {
          const err: any = new Error(
            'SECURITY_VERIFICATION_FAILED: Gagal memverifikasi hash kredensial di /private/security. Penghapusan kredensial legacy dibatalkan.'
          );
          err.statusCode = 500;
          err.code = 'SECURITY_VERIFICATION_FAILED';
          throw err;
        }
      }

      if (typeof this.store.syncParentPhoneIndex === 'function') {
        const oldPhones = Array.from(oldPhonesSet);
        if (oldPhones.length > 0) {
          for (const oldPh of oldPhones) {
            await this.store.syncParentPhoneIndex(cleanId, oldPh, nextPhone);
          }
        } else if (nextPhone) {
          await this.store.syncParentPhoneIndex(cleanId, null, nextPhone);
        }
      }

      // NEW-ADV-L-03: Re-read latest student doc right before saveStudent on non-transactional stores
      // so concurrent field updates from another Admin are not overwritten by stale pre-hash state.
      const latestBeforeSave = (await this.store.getStudent(cleanId)) || existing;
      const { publicStudent: latestCleanExisting } = stripStudentSecretFieldsForPublicDoc(latestBeforeSave);
      const latestMergedRoot: Student = {
        ...latestCleanExisting,
        ...cleanUpdates,
        id: cleanId,
        hasCustomPassword: Boolean(requiresPasswordProtection || latestBeforeSave.hasCustomPassword),
      } as Student;
      delete (latestMergedRoot as any).phone;
      delete (latestMergedRoot as any).birthPlace;
      delete (latestMergedRoot as any).birthDate;
      delete (latestMergedRoot as any).documents;
      delete (latestMergedRoot as any).customPassword;

      await this.store.saveStudent(latestMergedRoot, {
        deleteFields: ['phone', 'birthPlace', 'birthDate', 'documents', 'customPassword'],
      });

      const latestPii =
        typeof this.store.getStudentPii === 'function'
          ? (await this.store.getStudentPii(cleanId)) || mergedPii
          : mergedPii;

      return {
        ...latestMergedRoot,
        phone: (latestPii.phone ?? '') as string,
        birthPlace: (latestPii.birthPlace ?? '') as string,
        birthDate: (latestPii.birthDate ?? '') as string,
        documents: (latestPii.documents ?? {}) as Student['documents'],
      };
    }

    return {
      ...mergedRoot,
      phone: (mergedPii.phone ?? '') as string,
      birthPlace: (mergedPii.birthPlace ?? '') as string,
      birthDate: (mergedPii.birthDate ?? '') as string,
      documents: (mergedPii.documents ?? {}) as Student['documents'],
    };
  }

  /**
   * 1B-1A. ADMIN-ONLY STUDENT REGISTRATION APPROVAL (ADV-M-05)
   * Memproses persetujuan pendaftaran calon siswa melalui Trusted Backend dengan identitas
   * verifiedBy yang diturunkan dari token Admin terverifikasi + migrasi PII/kredensial/phoneIndex.
   */
  async approveStudentRegistrationByAdmin(
    studentId: string,
    verifiedAdminLabel: string = 'Admin BFA'
  ): Promise<Student> {
    const cleanId = (studentId || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: ID siswa wajib diisi untuk proses persetujuan');
    }
    const existing = await this.store.getStudent(cleanId);
    if (!existing) {
      const err: any = new Error(`NOT_FOUND: Data calon siswa dengan ID ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    if (existing.registrationStatus === 'DISETUJUI' && existing.status === 'Aktif') {
      return await this.updateStudentByAdmin(cleanId, {}, verifiedAdminLabel);
    }

    const nowIso = new Date().toISOString();
    return await this.updateStudentByAdmin(
      cleanId,
      {
        registrationStatus: 'DISETUJUI',
        status: 'Aktif',
        verifiedAt: nowIso,
        verifiedBy: verifiedAdminLabel,
      },
      verifiedAdminLabel
    );
  }

  /**
   * 1B-1B. ADMIN-ONLY STUDENT REGISTRATION REJECTION (ADV-M-05)
   */
  async rejectStudentRegistrationByAdmin(
    studentId: string,
    reason: string = 'Pendaftaran belum memenuhi persyaratan akademi',
    verifiedAdminLabel: string = 'Admin BFA'
  ): Promise<Student> {
    const cleanId = (studentId || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: ID siswa wajib diisi untuk proses penolakan');
    }
    const existing = await this.store.getStudent(cleanId);
    if (!existing) {
      const err: any = new Error(`NOT_FOUND: Data calon siswa dengan ID ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const cleanReason =
      typeof reason === 'string' && reason.trim().length > 0
        ? reason.trim()
        : 'Pendaftaran belum memenuhi persyaratan akademi';

    if (existing.registrationStatus === 'DITOLAK' && existing.status === 'Non-Aktif') {
      return await this.updateStudentByAdmin(cleanId, {}, verifiedAdminLabel);
    }

    const nowIso = new Date().toISOString();
    return await this.updateStudentByAdmin(
      cleanId,
      {
        registrationStatus: 'DITOLAK',
        status: 'Non-Aktif',
        rejectionReason: cleanReason,
        verifiedAt: nowIso,
        verifiedBy: verifiedAdminLabel,
      },
      verifiedAdminLabel
    );
  }

  /**
   * 1B-1C. ADMIN-ONLY STUDENT E-RAPOR SAVE (ADV-M-05 & NEW-M-04)
   */
  async saveStudentReportByAdmin(
    studentId: string,
    report: Partial<StudentReport>,
    verifiedAdminLabel: string = 'Admin BFA'
  ): Promise<StudentReport> {
    const cleanId = (studentId || report?.studentId || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: studentId wajib diisi untuk menyimpan rapor siswa');
    }
    if (!report || typeof report !== 'object') {
      throw new Error('VALIDATION_ERROR: Data rapor siswa tidak valid');
    }
    if (typeof this.store.saveStudentReport !== 'function') {
      throw new Error('REPORT_STORE_UNAVAILABLE: Store rapor siswa tidak tersedia');
    }
    const nowIso = new Date().toISOString();
    const normalizedReport: StudentReport = {
      ...(report as StudentReport),
      studentId: cleanId,
      ...({
        lastUpdated: (report as any).lastUpdated || nowIso.split('T')[0],
        updatedBy: verifiedAdminLabel,
        updatedAt: nowIso,
      } as any),
    };
    await this.store.saveStudentReport(cleanId, normalizedReport);
    return normalizedReport;
  }

  /**
   * 1B-2. ADMIN-ONLY STUDENT DELETION (NEW-M-05)
   * Menolak penghapusan siswa berstatus Aktif (wajib arsip/Non-Aktif terlebih dahulu).
   * Menghapus dokumen root + /private/pii + /private/security + parentPhoneIndex,
   * sambil mempertahankan seluruh ledger historis (invoices, payments, cashMutations, attendances, PVR, studentReports).
   */
  async deleteStudentByAdmin(studentId: string): Promise<{
    success: boolean;
    deletedStudentId: string;
    preservedHistoricalRecords: boolean;
  }> {
    const cleanId = (studentId || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: studentId wajib diisi');
    }
    const existing = await this.store.getStudent(cleanId);
    if (!existing) {
      const err: any = new Error(`NOT_FOUND: Siswa dengan ID ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    if (existing.status === 'Aktif') {
      const err: any = new Error(
        `CONFLICT: Siswa ${cleanId} masih berstatus Aktif. Arsipkan atau ubah status menjadi Non-Aktif terlebih dahulu sebelum menghapus permanen.`
      );
      err.statusCode = 409;
      err.code = 'STUDENT_ACTIVE_ARCHIVE_REQUIRED';
      throw err;
    }

    const pii =
      typeof this.store.getStudentPii === 'function' ? await this.store.getStudentPii(cleanId) : null;
    const phoneHashes: string[] = [];
    for (const rawPhone of [existing.phone, pii?.phone]) {
      const norm = normalizePhoneNumber(rawPhone || '');
      if (norm) {
        phoneHashes.push(hashPhoneForIndex(norm));
      }
    }

    if (typeof this.store.deleteStudentWithPrivateSubdocs !== 'function') {
      const err: any = new Error(
        'STUDENT_DELETE_UNAVAILABLE: Store backend tidak mendukung pembersihan subkoleksi private siswa.'
      );
      err.statusCode = 500;
      err.code = 'STUDENT_DELETE_UNAVAILABLE';
      throw err;
    }

    await this.store.deleteStudentWithPrivateSubdocs(cleanId, Array.from(new Set(phoneHashes)));
    return {
      success: true,
      deletedStudentId: cleanId,
      preservedHistoricalRecords: true,
    };
  }

  /**
   * 1C. COACH SAFE OPERATIONAL PROJECTIONS (H-01)
   * Mengembalikan daftar siswa & pelatih dengan allowlist ketat tanpa PII.
   */
  async listStudentsForCoachSafe(): Promise<Array<Record<string, any>>> {
    const all = await this.store.listStudents();
    return all.map((st) => projectStudentForCoachApi(st));
  }

  async listCoachesForStaffSafe(): Promise<Array<Record<string, any>>> {
    if (typeof this.store.listCoaches !== 'function') return [];
    const all = await this.store.listCoaches();
    return all.map((c) => projectCoachForStaffApi(c));
  }

  async listCoachesForAdmin(): Promise<Coach[]> {
    if (typeof this.store.listCoaches !== 'function') return [];
    const all = await this.store.listCoaches();
    const hydrated: Coach[] = [];
    for (const c of all) {
      let phone = c.phone || '';
      let licenseNumber = c.licenseNumber;
      if (typeof this.store.getCoachPrivateContact === 'function') {
        const priv = await this.store.getCoachPrivateContact(c.id);
        if (priv?.phone !== undefined) phone = priv.phone;
        if (priv?.licenseNumber !== undefined) licenseNumber = priv.licenseNumber;
      }
      hydrated.push({
        ...c,
        phone,
        ...(licenseNumber !== undefined ? { licenseNumber } : {}),
      });
    }
    return hydrated;
  }

  async saveCoachByAdmin(coach: Partial<Coach>): Promise<Coach> {
    if (!coach || !coach.id || !coach.id.trim()) {
      throw new Error('VALIDATION_ERROR: ID pelatih wajib diisi');
    }
    if (!coach.name || !coach.name.trim()) {
      throw new Error('VALIDATION_ERROR: Nama pelatih wajib diisi');
    }
    if (typeof this.store.saveCoach !== 'function') {
      throw new Error('COACH_STORE_UNAVAILABLE: Store pelatih tidak tersedia');
    }

    const cleanId = coach.id.trim();
    const existing = typeof this.store.getCoach === 'function' ? await this.store.getCoach(cleanId) : null;
    const existingContact =
      typeof this.store.getCoachPrivateContact === 'function'
        ? await this.store.getCoachPrivateContact(cleanId)
        : null;
    const { privateContact: legacyRootContact } = existing
      ? stripCoachSecretFieldsForPublicDoc(existing)
      : { privateContact: {} as Record<string, any> };
    const { publicCoach, privateContact: incomingContact } = stripCoachSecretFieldsForPublicDoc(coach);

    const mergedContact: Record<string, any> = {
      ...legacyRootContact,
      ...(existingContact || {}),
      ...incomingContact,
    };

    // NEW-M-01: Simpan /private/contact lebih dulu sebelum menghapus field sensitif dari root
    if (Object.keys(mergedContact).length > 0 && typeof this.store.saveCoachPrivateContact === 'function') {
      await this.store.saveCoachPrivateContact(cleanId, {
        ...mergedContact,
        updatedAt: new Date().toISOString(),
      });
    }

    const rootCoach: Coach = {
      ...publicCoach,
      id: cleanId,
      name: coach.name.trim(),
      status: coach.status === 'Non-Aktif' ? 'Non-Aktif' : 'Aktif',
      classGroups: Array.isArray(coach.classGroups) ? coach.classGroups : [],
      joinedDate: coach.joinedDate || existing?.joinedDate || new Date().toISOString().split('T')[0],
    } as Coach;
    delete (rootCoach as any).phone;
    delete (rootCoach as any).licenseNumber;

    await this.store.saveCoach(rootCoach, {
      deleteFields: ['phone', 'licenseNumber'],
    });

    return {
      ...rootCoach,
      phone: (mergedContact.phone ?? '') as string,
      ...(mergedContact.licenseNumber !== undefined ? { licenseNumber: mergedContact.licenseNumber } : {}),
    };
  }

  async toggleCoachStatusByAdmin(coachId: string, status: 'Aktif' | 'Non-Aktif'): Promise<Coach> {
    const cleanId = (coachId || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: ID pelatih wajib diisi');
    }
    if (status !== 'Aktif' && status !== 'Non-Aktif') {
      throw new Error('VALIDATION_ERROR: Status pelatih harus Aktif atau Non-Aktif');
    }
    if (typeof this.store.getCoach !== 'function' || typeof this.store.saveCoach !== 'function') {
      throw new Error('COACH_STORE_UNAVAILABLE: Store pelatih tidak tersedia');
    }
    const existing = await this.store.getCoach(cleanId);
    if (!existing) {
      const err: any = new Error(`NOT_FOUND: Pelatih ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }
    const { publicCoach, privateContact: legacyRootContact } = stripCoachSecretFieldsForPublicDoc(existing);
    if (Object.keys(legacyRootContact).length > 0 && typeof this.store.saveCoachPrivateContact === 'function') {
      const existingContact =
        typeof this.store.getCoachPrivateContact === 'function'
          ? await this.store.getCoachPrivateContact(cleanId)
          : null;
      await this.store.saveCoachPrivateContact(cleanId, {
        ...legacyRootContact,
        ...(existingContact || {}),
        updatedAt: new Date().toISOString(),
      });
    }
    const updated: Coach = { ...publicCoach, id: cleanId, status } as Coach;
    delete (updated as any).phone;
    delete (updated as any).licenseNumber;
    await this.store.saveCoach(updated, {
      deleteFields: ['phone', 'licenseNumber'],
    });
    return updated;
  }

  /**
   * 1D. ADMIN-ONLY TRAINING SCHEDULE MANAGEMENT (NEW-H-01)
   * Menutup celah Coach self-assignment: hanya Admin terautentikasi yang dapat membuat,
   * mengubah, atau menghapus trainingSchedules melalui Trusted Backend.
   */
  async saveTrainingScheduleByAdmin(
    schedule: Partial<TrainingSchedule>,
    adminName: string = 'Admin BFA'
  ): Promise<TrainingSchedule> {
    if (!schedule || typeof schedule !== 'object') {
      throw new Error('VALIDATION_ERROR: Data jadwal latihan wajib diisi');
    }
    if (!schedule.date || !/^\d{4}-\d{2}-\d{2}$/.test(String(schedule.date).trim())) {
      throw new Error('VALIDATION_ERROR: Tanggal jadwal latihan wajib berformat YYYY-MM-DD');
    }
    if (typeof this.store.saveTrainingSchedule !== 'function') {
      throw new Error('SCHEDULE_STORE_UNAVAILABLE: Store jadwal latihan tidak tersedia');
    }

    const cleanId =
      typeof schedule.id === 'string' && schedule.id.trim().length > 0
        ? schedule.id.trim()
        : `SCH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const normalizedClassGroups = Array.isArray(schedule.classGroups)
      ? schedule.classGroups.map((g) => String(g).trim()).filter(Boolean)
      : schedule.classGroupId
        ? String(schedule.classGroupId)
            .split(',')
            .map((g) => g.trim())
            .filter(Boolean)
        : [];

    if (normalizedClassGroups.length === 0) {
      throw new Error('VALIDATION_ERROR: Minimal satu Kelompok Usia (classGroups) wajib dipilih');
    }

    const normalizedCoaches = Array.isArray(schedule.coaches)
      ? schedule.coaches.map((c) => String(c).trim()).filter(Boolean)
      : [];

    const nowIso = new Date().toISOString();
    const existing =
      typeof this.store.getTrainingSchedule === 'function'
        ? await this.store.getTrainingSchedule(cleanId)
        : null;

    const validStatus: TrainingSchedule['status'] =
      schedule.status === 'Sedang Berjalan' || schedule.status === 'Selesai'
        ? schedule.status
        : 'Akan Datang';

    const normalizedSchedule: TrainingSchedule & {
      managedByAdmin: true;
      updatedBy: string;
      updatedAt: string;
      createdAt: string;
    } = {
      id: cleanId,
      date: String(schedule.date).trim(),
      dayName:
        (schedule.dayName && String(schedule.dayName).trim()) ||
        existing?.dayName ||
        String(schedule.date).trim(),
      startTime: String(schedule.startTime || '15:30').trim(),
      endTime: String(schedule.endTime || '17:30').trim(),
      classGroupId:
        (schedule.classGroupId && String(schedule.classGroupId).trim()) ||
        normalizedClassGroups.join(', '),
      classGroups: normalizedClassGroups,
      courtName:
        (schedule.courtName && String(schedule.courtName).trim()) ||
        existing?.courtName ||
        'Bintang Futsal Arena',
      coaches: normalizedCoaches,
      status: validStatus,
      managedByAdmin: true,
      updatedBy: adminName,
      createdAt: (existing as any)?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    await this.store.saveTrainingSchedule(normalizedSchedule);
    return normalizedSchedule;
  }

  async deleteTrainingScheduleByAdmin(
    scheduleId: string
  ): Promise<{ success: boolean; deletedScheduleId: string }> {
    const cleanId = (scheduleId || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: scheduleId wajib diisi');
    }
    if (typeof this.store.deleteTrainingSchedule !== 'function') {
      throw new Error('SCHEDULE_STORE_UNAVAILABLE: Store jadwal latihan tidak tersedia');
    }
    if (typeof this.store.getTrainingSchedule === 'function') {
      const existing = await this.store.getTrainingSchedule(cleanId);
      if (!existing) {
        const err: any = new Error(`NOT_FOUND: Jadwal latihan ${cleanId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
    }
    await this.store.deleteTrainingSchedule(cleanId);
    return { success: true, deletedScheduleId: cleanId };
  }

  /**
   * 2. ATOMIC ATTENDANCE & Rp 15.000 TRAINING INVOICE GENERATOR (NEW-H-01 & NEW-H-02)
   * Idempoten, deterministik (ATT-{studentId}-{YYYYMMDD}), dan mengevaluasi seluruh
   * otorisasi Pelatih + cek existing/overwrite DI DALAM transaksi atomik (anti-TOCTOU).
   */
  async recordAttendanceWithFeeTransaction(
    payload: AttendancePayload,
    actor?: AttendanceActorContext
  ): Promise<AttendanceTransactionResult> {
    if (!payload.studentId || !payload.date) {
      throw new Error('VALIDATION_ERROR: studentId dan date wajib diisi');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.date)) {
      throw new Error('VALIDATION_ERROR: Format tanggal presensi harus YYYY-MM-DD');
    }
    if (payload.status !== 'HADIR' && payload.status !== 'TIDAK_HADIR') {
      throw new Error('VALIDATION_ERROR: status presensi harus HADIR atau TIDAK_HADIR');
    }

    const student = await this.store.getStudent(payload.studentId);
    if (!student) {
      const err: any = new Error(`NOT_FOUND: Siswa dengan ID ${payload.studentId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const effectiveActor: AttendanceActorContext = actor || { uid: 'internal-admin', role: 'admin' };
    const todayWib =
      effectiveActor.todayDateOverride ||
      (typeof this.options.todayDateProvider === 'function' ? this.options.todayDateProvider() : getTodayWibDate());

    // NEW-H-02: Untuk Coach, abaikan attendanceId arbitrer dari client sepenuhnya
    const sanitizedPayload: AttendancePayload =
      effectiveActor.role === 'coach'
        ? { ...payload, attendanceId: undefined }
        : payload;

    // Jalur transaksi atomik tunggal (FirestoreBackendStore & InMemoryBackendStore)
    if (typeof this.store.recordAttendanceAtomicTransaction === 'function') {
      return await this.store.recordAttendanceAtomicTransaction(
        sanitizedPayload,
        student,
        effectiveActor,
        todayWib
      );
    }

    // Fallback untuk custom mock store tanpa recordAttendanceAtomicTransaction
    const compactDate = sanitizedPayload.date.replace(/-/g, '');
    const deterministicAttId = `ATT-${student.id}-${compactDate}`;
    const existingAttendance = await this.store.getAttendance(deterministicAttId);

    const coaches = typeof this.store.listCoaches === 'function' ? await this.store.listCoaches() : [];
    const schedules =
      typeof this.store.listTrainingSchedules === 'function' ? await this.store.listTrainingSchedules() : [];
    evaluateCoachAttendanceAuthorization({
      actor: effectiveActor,
      student,
      payload: sanitizedPayload,
      existingAttendance,
      coaches,
      schedules,
      todayWib,
    });

    const studentInvoices = await this.store.listInvoicesByStudent(student.id);
    const deterministicInvoiceId = `INV-LAT-${student.id}-${compactDate}`;
    const existingTrainingInvoice = studentInvoices.find(
      (inv) =>
        inv.type === 'Latihan' &&
        (inv.attendanceDate === sanitizedPayload.date || inv.id === deterministicInvoiceId)
    );

    if (
      existingAttendance &&
      existingAttendance.status === sanitizedPayload.status &&
      existingAttendance.checkInTime === (sanitizedPayload.checkInTime || existingAttendance.checkInTime)
    ) {
      return {
        attendance: existingAttendance,
        feeGenerated: Boolean(existingAttendance.feeGenerated || existingTrainingInvoice),
        invoice: existingTrainingInvoice,
      };
    }

    const isHadir = sanitizedPayload.status === 'HADIR';
    let feeGenerated = false;
    let createdInvoice: Invoice | undefined;
    let cancelledInvoiceId: string | undefined;

    if (isHadir) {
      if (!existingTrainingInvoice) {
        const existingById = await this.store.getInvoice(deterministicInvoiceId);
        if (!existingById) {
          const nowIso = new Date().toISOString();
          createdInvoice = {
            id: deterministicInvoiceId,
            studentId: student.id,
            studentName: student.name,
            classGroupId: student.classGroupId,
            type: 'Latihan',
            period: `Sesi Latihan (${sanitizedPayload.date})`,
            attendanceDate: sanitizedPayload.date,
            amount: 15000,
            paidAmount: 0,
            remainingAmount: 15000,
            status: 'BELUM BAYAR',
            dueDate: sanitizedPayload.date,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await this.store.saveInvoice(createdInvoice);
        } else {
          createdInvoice = existingById;
        }
      } else {
        createdInvoice = existingTrainingInvoice;
      }
      feeGenerated = true;
    } else if (existingTrainingInvoice) {
      const isPaid =
        existingTrainingInvoice.status === 'LUNAS' ||
        existingTrainingInvoice.status === 'SEBAGIAN' ||
        (typeof existingTrainingInvoice.paidAmount === 'number' && existingTrainingInvoice.paidAmount > 0);
      if (isPaid) {
        const err: any = new Error(
          `CONFLICT: Tidak dapat mengubah presensi ke TIDAK_HADIR karena tagihan latihan ${existingTrainingInvoice.id} sudah dibayar (${existingTrainingInvoice.status}).`
        );
        err.statusCode = 409;
        err.code = 'INVOICE_ALREADY_PAID';
        throw err;
      }
      if (typeof this.store.deleteInvoice === 'function') {
        await this.store.deleteInvoice(existingTrainingInvoice.id);
        cancelledInvoiceId = existingTrainingInvoice.id;
      }
      feeGenerated = false;
      createdInvoice = undefined;
    }

    const newAttendance: Attendance = {
      id: existingAttendance?.id || deterministicAttId,
      studentId: student.id,
      studentName: student.name,
      classGroupId: student.classGroupId,
      date: sanitizedPayload.date,
      checkInTime: sanitizedPayload.checkInTime || new Date().toTimeString().slice(0, 5),
      status: sanitizedPayload.status,
      feeGenerated,
      method: sanitizedPayload.method || existingAttendance?.method || 'MANUAL',
      ...(sanitizedPayload.notes !== undefined
        ? { notes: sanitizedPayload.notes }
        : existingAttendance?.notes
          ? { notes: existingAttendance.notes }
          : {}),
    };

    await this.store.saveAttendance(newAttendance);

    return {
      attendance: newAttendance,
      feeGenerated,
      invoice: createdInvoice,
      ...(cancelledInvoiceId ? { cancelledInvoiceId } : {}),
    };
  }

  /**
   * 2B. DELETE ATTENDANCE & UNPAID TRAINING INVOICE ATOMICALLY (ADMIN ONLY — NEW-H-02)
   * Menolak penghapusan (409 INVOICE_ALREADY_PAID) jika tagihan latihan terkait sudah dibayar (LUNAS/SEBAGIAN).
   */
  async deleteAttendanceByAdmin(attendanceId: string): Promise<DeleteAttendanceTransactionResult> {
    if (!attendanceId || !attendanceId.trim()) {
      throw new Error('VALIDATION_ERROR: attendanceId wajib diisi');
    }
    const cleanId = attendanceId.trim();

    if (typeof this.store.deleteAttendanceAtomicTransaction === 'function') {
      return await this.store.deleteAttendanceAtomicTransaction(cleanId);
    }

    const existing = await this.store.getAttendance(cleanId);
    if (!existing) {
      const err: any = new Error(`NOT_FOUND: Catatan presensi ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const compactDate = existing.date.replace(/-/g, '');
    const deterministicInvoiceId = `INV-LAT-${existing.studentId}-${compactDate}`;
    const studentInvoices = await this.store.listInvoicesByStudent(existing.studentId);
    const relatedLatihan = studentInvoices.filter(
      (inv) =>
        inv.type === 'Latihan' &&
        (inv.attendanceDate === existing.date || inv.id === deterministicInvoiceId)
    );

    for (const inv of relatedLatihan) {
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
    }

    if (typeof this.store.deleteAttendance === 'function') {
      await this.store.deleteAttendance(cleanId);
    }

    let deletedInvoiceId: string | undefined;
    for (const inv of relatedLatihan) {
      if (typeof this.store.deleteInvoice === 'function') {
        await this.store.deleteInvoice(inv.id);
        if (!deletedInvoiceId) deletedInvoiceId = inv.id;
      }
    }

    return {
      success: true,
      deletedAttendanceId: cleanId,
      deletedInvoiceId,
    };
  }

  /**
   * 2C. ADMIN-ONLY INVOICE CREATION / SAVE / BATCH / DELETE (M-03 HARDENED)
   * Strict allowlist, verifikasi eksistensi siswa, dan penolakan manipulasi status LUNAS/paidAmount.
   */
  async saveInvoiceByAdmin(invoice: Invoice): Promise<Invoice> {
    if (!invoice || !invoice.id || typeof invoice.id !== 'string' || !invoice.id.trim()) {
      throw new Error('VALIDATION_ERROR: ID invoice wajib diisi');
    }
    if (!invoice.studentId || typeof invoice.studentId !== 'string' || !invoice.studentId.trim()) {
      throw new Error('VALIDATION_ERROR: studentId pada invoice wajib diisi');
    }
    if (typeof invoice.amount !== 'number' || !Number.isFinite(invoice.amount) || invoice.amount <= 0) {
      throw new Error('VALIDATION_ERROR: Nominal invoice harus angka > 0');
    }
    if (!invoice.type || typeof invoice.type !== 'string' || !invoice.type.trim()) {
      throw new Error('VALIDATION_ERROR: Tipe tagihan (type) wajib diisi');
    }
    if (!invoice.period || typeof invoice.period !== 'string' || !invoice.period.trim()) {
      throw new Error('VALIDATION_ERROR: Periode tagihan (period) wajib diisi');
    }

    const cleanId = invoice.id.trim();
    const cleanStudentId = invoice.studentId.trim();

    // Verifikasi eksistensi siswa di store
    const student = await this.store.getStudent(cleanStudentId);
    if (!student) {
      const err: any = new Error(`NOT_FOUND: Siswa dengan ID ${cleanStudentId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const existing = await this.store.getInvoice(cleanId);
    const rawAny = invoice as any;

    if (!existing) {
      // Invoice baru TIDAK BOLEH langsung disisipkan sebagai LUNAS / SEBAGIAN atau memiliki paidAmount > 0
      const hasForgedPaidStatus = invoice.status === 'LUNAS' || invoice.status === 'SEBAGIAN';
      const hasForgedPaidAmount =
        typeof invoice.paidAmount === 'number' && invoice.paidAmount !== 0;
      const hasForgedRemaining =
        typeof invoice.remainingAmount === 'number' && invoice.remainingAmount !== invoice.amount;
      const hasForgedPayments =
        (Array.isArray(invoice.payments) && invoice.payments.length > 0) ||
        Boolean(rawAny.paidAt) ||
        Boolean(rawAny.transactionId);

      if (hasForgedPaidStatus || hasForgedPaidAmount || hasForgedRemaining || hasForgedPayments) {
        throw new Error(
          'VALIDATION_ERROR: Tagihan baru tidak dapat langsung dibuat berstatus LUNAS/SEBAGIAN atau dengan paidAmount > 0. Gunakan endpoint pembayaran invoice resmi.'
        );
      }
    } else {
      if (existing.studentId !== cleanStudentId) {
        throw new Error(
          'VALIDATION_ERROR: Tidak dapat memindahkan kepemilikan studentId pada tagihan yang sudah ada.'
        );
      }
      const existingPaid = Number(existing.paidAmount) || 0;
      const isExistingPaid =
        existing.status === 'LUNAS' || existing.status === 'SEBAGIAN' || existingPaid > 0;

      if (
        isExistingPaid &&
        invoice.status === 'BELUM BAYAR' &&
        (!invoice.paidAmount || invoice.paidAmount === 0)
      ) {
        const err: any = new Error(
          `CONFLICT: Tagihan ${cleanId} sudah memiliki status ${existing.status} dengan pembayaran riil. Tidak boleh ditimpa menjadi BELUM BAYAR.`
        );
        err.statusCode = 409;
        err.code = 'INVOICE_ALREADY_PAID';
        throw err;
      }

      if (
        (invoice.status && invoice.status !== existing.status) ||
        (typeof invoice.paidAmount === 'number' && invoice.paidAmount !== existingPaid)
      ) {
        throw new Error(
          'VALIDATION_ERROR: Status pembayaran dan paidAmount hanya boleh diubah melalui transaksi pembayaran/pembatalan resmi.'
        );
      }

      if (invoice.amount < existingPaid) {
        throw new Error(
          `VALIDATION_ERROR: Nominal tagihan (${invoice.amount}) tidak boleh lebih kecil dari jumlah yang sudah dibayar (${existingPaid}).`
        );
      }
    }

    const nowIso = new Date().toISOString();
    const serverPaidAmount = existing ? (Number(existing.paidAmount) || 0) : 0;
    const serverRemainingAmount = Math.max(0, invoice.amount - serverPaidAmount);
    const serverStatus: Invoice['status'] = existing
      ? serverPaidAmount <= 0
        ? 'BELUM BAYAR'
        : serverRemainingAmount <= 0
          ? 'LUNAS'
          : 'SEBAGIAN'
      : 'BELUM BAYAR';

    // Strict allowlist — tidak melakukan spread mentah dari request body
    const normalizedInvoice: Invoice = {
      id: cleanId,
      studentId: cleanStudentId,
      studentName: (invoice.studentName && invoice.studentName.trim()) || student.name,
      classGroupId: (invoice.classGroupId && invoice.classGroupId.trim()) || student.classGroupId,
      type: invoice.type,
      period: invoice.period.trim(),
      ...(invoice.attendanceDate ? { attendanceDate: invoice.attendanceDate } : existing?.attendanceDate ? { attendanceDate: existing.attendanceDate } : {}),
      amount: invoice.amount,
      paidAmount: serverPaidAmount,
      remainingAmount: serverRemainingAmount,
      status: serverStatus,
      dueDate: (invoice.dueDate && invoice.dueDate.trim()) || existing?.dueDate || nowIso.slice(0, 10),
      ...(existing?.paidAt ? { paidAt: existing.paidAt } : {}),
      ...(existing?.transactionId ? { transactionId: existing.transactionId } : {}),
      ...(existing?.paymentMethod ? { paymentMethod: existing.paymentMethod } : {}),
      ...(existing?.payments ? { payments: existing.payments } : {}),
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    await this.store.saveInvoice(normalizedInvoice);
    return normalizedInvoice;
  }

  async batchCreateInvoicesByAdmin(invoicesList: Invoice[]): Promise<{
    savedInvoices: Invoice[];
    skippedIds: string[];
    failed: Array<{ id: string; error: string }>;
  }> {
    if (!Array.isArray(invoicesList) || invoicesList.length === 0) {
      throw new Error('VALIDATION_ERROR: Daftar invoice wajib berupa array non-kosong');
    }

    const savedInvoices: Invoice[] = [];
    const skippedIds: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    for (const inv of invoicesList) {
      try {
        const existing = inv?.id ? await this.store.getInvoice(inv.id.trim()) : null;
        if (existing) {
          skippedIds.push(existing.id);
          continue;
        }
        const saved = await this.saveInvoiceByAdmin(inv);
        savedInvoices.push(saved);
      } catch (err: any) {
        if (err?.code === 'INVOICE_ALREADY_PAID') {
          skippedIds.push(inv.id);
        } else {
          failed.push({ id: inv?.id || 'UNKNOWN', error: err?.message || 'Gagal menyimpan tagihan' });
        }
      }
    }

    return { savedInvoices, skippedIds, failed };
  }

  async deleteInvoiceByAdmin(invoiceId: string): Promise<{ success: boolean; deletedInvoiceId: string }> {
    if (!invoiceId || !invoiceId.trim()) {
      throw new Error('VALIDATION_ERROR: invoiceId wajib diisi');
    }
    const cleanId = invoiceId.trim();
    const existing = await this.store.getInvoice(cleanId);
    if (!existing) {
      const err: any = new Error(`NOT_FOUND: Tagihan ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    if (
      existing.status === 'LUNAS' ||
      existing.status === 'SEBAGIAN' ||
      (typeof existing.paidAmount === 'number' && existing.paidAmount > 0)
    ) {
      const err: any = new Error(
        'VALIDATION_ERROR: Tagihan yang sudah memiliki pembayaran (LUNAS/SEBAGIAN) tidak boleh dihapus langsung. Gunakan fitur Pembatalan Pembayaran terlebih dahulu.'
      );
      err.statusCode = 409;
      err.code = 'INVOICE_HAS_PAYMENTS';
      throw err;
    }

    if (typeof this.store.deleteInvoice === 'function') {
      await this.store.deleteInvoice(cleanId);
    }
    return { success: true, deletedInvoiceId: cleanId };
  }

  /**
   * 3. ATOMIC INVOICE PAYMENT & CASH MUTATION (ANTI-OVERPAYMENT + IDEMPOTENT)
   */
  async processInvoicePaymentAtomic(payload: ProcessPaymentPayload): Promise<{
    success: boolean;
    alreadyProcessed?: boolean;
    invoice: Invoice;
    payment: InvoicePayment;
    mutation: CashMutation;
  }> {
    if (!payload.invoiceId || typeof payload.amount !== 'number' || !Number.isFinite(payload.amount) || payload.amount <= 0) {
      throw new Error('VALIDATION_ERROR: invoiceId dan amount > 0 wajib diisi');
    }

    const effectiveMethod = payload.paymentMethod || payload.method || 'Tunai';
    const effectiveStaff = payload.staffName || payload.staff || 'Admin BFA';

    if (typeof this.store.processInvoicePaymentAtomicTransaction === 'function') {
      return await this.store.processInvoicePaymentAtomicTransaction({
        ...payload,
        method: effectiveMethod,
        paymentMethod: effectiveMethod,
        staff: effectiveStaff,
        staffName: effectiveStaff,
      });
    }

    const invoice = await this.store.getInvoice(payload.invoiceId);
    if (!invoice) {
      const err: any = new Error(`NOT_FOUND: Invoice ${payload.invoiceId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const requestedPaymentId = payload.paymentId?.trim();
    if (requestedPaymentId && typeof this.store.getInvoicePayment === 'function') {
      const existingPay = await this.store.getInvoicePayment(requestedPaymentId);
      if (existingPay) {
        const existingMut =
          (typeof this.store.getCashMutation === 'function'
            ? await this.store.getCashMutation(`MUT_${requestedPaymentId}`)
            : null) ||
          ({
            id: `MUT_${requestedPaymentId}`,
            date: existingPay.date,
            type: 'Pemasukan',
            category: 'SPP Bulanan',
            amount: existingPay.amount,
            note: existingPay.note || `Pembayaran ${invoice.type}`,
            method: effectiveMethod,
            staff: effectiveStaff,
            source: 'INVOICE_PAYMENT',
            invoiceId: invoice.id,
            paymentId: existingPay.id,
          } as CashMutation);
        return {
          success: true,
          alreadyProcessed: true,
          invoice,
          payment: existingPay,
          mutation: existingMut,
        };
      }
    }

    const currentPaid = invoice.paidAmount || 0;
    const remaining = invoice.remainingAmount !== undefined ? invoice.remainingAmount : (invoice.amount - currentPaid);

    if (payload.amount > remaining) {
      throw new Error(
        `OVERPAYMENT_NOT_ALLOWED: Nominal pembayaran Rp ${payload.amount.toLocaleString()} melebihi sisa tagihan Rp ${remaining.toLocaleString()}`
      );
    }

    const nowIso = new Date().toISOString();
    const dateStr = payload.paymentDate || nowIso.split('T')[0];
    const timeStr = nowIso.split('T')[1].slice(0, 8);
    const paymentId = requestedPaymentId || `PAY-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
    const mutationId = `MUT_${paymentId}`;

    const newPaidAmount = currentPaid + payload.amount;
    const newRemainingAmount = Math.max(0, invoice.amount - newPaidAmount);
    const newStatus: 'LUNAS' | 'SEBAGIAN' = newRemainingAmount <= 0 ? 'LUNAS' : 'SEBAGIAN';

    const paymentRecord: InvoicePayment = {
      id: paymentId,
      paymentId,
      invoiceId: invoice.id,
      studentId: invoice.studentId,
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
      invoice.type === 'Bulanan'
        ? 'SPP Bulanan'
        : invoice.type === 'Latihan'
          ? 'Iuran Sesi Lapangan'
          : (invoice.type || 'Pembayaran Tagihan Siswa');

    const cashMutation: CashMutation = {
      id: mutationId,
      date: dateStr,
      time: timeStr,
      type: 'Pemasukan',
      category: cashCategory,
      note: `Pembayaran ${invoice.type} (${invoice.period}) - ${invoice.studentName} [${invoice.id}]`,
      method: effectiveMethod,
      amount: payload.amount,
      staff: effectiveStaff,
      source: 'INVOICE_PAYMENT',
      paymentId,
      invoiceId: invoice.id,
      idempotencyKey: `IDEMP_${paymentId}`,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const updatedPayments = invoice.payments ? [...invoice.payments, paymentRecord] : [paymentRecord];

    const updatedInvoice: Invoice = {
      ...invoice,
      paidAmount: newPaidAmount,
      remainingAmount: newRemainingAmount,
      status: newStatus,
      paidAt: newStatus === 'LUNAS' ? nowIso : invoice.paidAt,
      transactionId: payload.transactionId || invoice.transactionId || `TRX-${paymentId}`,
      paymentMethod: effectiveMethod,
      payments: updatedPayments,
      updatedAt: nowIso,
    };

    await this.store.saveInvoicePayment(paymentRecord);
    await this.store.saveCashMutation(cashMutation);
    await this.store.saveInvoice(updatedInvoice);

    return {
      success: true,
      alreadyProcessed: false,
      invoice: updatedInvoice,
      payment: paymentRecord,
      mutation: cashMutation,
    };
  }

  /**
   * 3B. ATOMIC CANCEL INVOICE PAYMENT & LEDGER ROLLBACK (ADMIN ONLY)
   */
  async cancelInvoicePaymentAtomic(payload: CancelPaymentPayload): Promise<CancelPaymentResult> {
    const cleanInvoiceId = (payload.invoiceId || '').trim();
    const cleanPaymentId = (payload.paymentId || '').trim();

    if (!cleanInvoiceId || !cleanPaymentId) {
      throw new Error('VALIDATION_ERROR: invoiceId dan paymentId wajib diisi');
    }

    if (typeof this.store.cancelInvoicePaymentAtomicTransaction === 'function') {
      return await this.store.cancelInvoicePaymentAtomicTransaction(payload);
    }

    const currentInv = await this.store.getInvoice(cleanInvoiceId);
    if (!currentInv) {
      const err: any = new Error(`NOT_FOUND: Tagihan dengan ID "${cleanInvoiceId}" tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    let currentPay =
      typeof this.store.getInvoicePayment === 'function'
        ? await this.store.getInvoicePayment(cleanPaymentId)
        : null;

    if (!currentPay && typeof this.store.listInvoicePaymentsByInvoice === 'function') {
      const invPays = await this.store.listInvoicePaymentsByInvoice(cleanInvoiceId);
      currentPay =
        invPays.find(
          (p) =>
            p.id === cleanPaymentId ||
            p.paymentId === cleanPaymentId ||
            p.transactionId === cleanPaymentId
        ) || null;
    }

    if (currentPay && currentPay.invoiceId && currentPay.invoiceId !== cleanInvoiceId) {
      throw new Error(
        `VALIDATION_ERROR: Pembayaran "${currentPay.id}" tidak terdaftar pada tagihan "${cleanInvoiceId}"`
      );
    }

    const nowIso = new Date().toISOString();
    const targetPayId = currentPay?.id || cleanPaymentId;
    const targetPayPaymentId = currentPay?.paymentId || targetPayId;
    const candidateMutIds = new Set<string>([`MUT_${cleanPaymentId}`, cleanPaymentId]);
    if (currentPay) {
      if (currentPay.mutationId) candidateMutIds.add(currentPay.mutationId);
      candidateMutIds.add(`MUT_${currentPay.id}`);
    }
    // ADV-H-02: Hanya tambahkan mutasi kas yang terikat langsung pada paymentId yang dibatalkan
    // (DILARANG menghapus mutasi kas dari pembayaran parsial lain pada invoice yang sama!)
    if (typeof this.store.listCashMutationsByInvoice === 'function') {
      const muts = await this.store.listCashMutationsByInvoice(cleanInvoiceId);
      for (const m of muts) {
        if (!m) continue;
        const matchesThisPayment =
          m.paymentId === cleanPaymentId ||
          m.paymentId === targetPayId ||
          m.paymentId === targetPayPaymentId ||
          m.id === `MUT_${cleanPaymentId}` ||
          m.id === `MUT_${targetPayId}` ||
          (currentPay?.mutationId && m.id === currentPay.mutationId);
        if (matchesThisPayment) {
          candidateMutIds.add(m.id);
        }
      }
    }

    // Check PVR association
    let linkedPvrId: string | undefined;
    const pvrMatch = (currentPay?.id || cleanPaymentId).match(/^PAY_(PVR-[A-Za-z0-9_-]+?)_(.+)$/);
    if (pvrMatch && pvrMatch[1]) {
      const pvrDoc = await this.store.getPaymentVerification(pvrMatch[1]);
      if (pvrDoc) {
        linkedPvrId = pvrDoc.id;
        await this.store.savePaymentVerification({
          ...pvrDoc,
          status: 'DIBATALKAN_ADMIN',
          cancelledAt: nowIso,
          cancelledBy: payload.staffName || 'Admin BFA',
          cancellationReason: payload.reason || 'Pembayaran dibatalkan oleh Admin / Kasir',
          cancelledPaymentId: currentPay?.id || cleanPaymentId,
          updatedAt: nowIso,
        });
      }
    }

    if (typeof this.store.deleteCashMutation === 'function') {
      for (const mutId of candidateMutIds) {
        await this.store.deleteCashMutation(mutId);
      }
    }

    if (currentPay && typeof this.store.deleteInvoicePayment === 'function') {
      await this.store.deleteInvoicePayment(currentPay.id);
    }

    const invTotal = Number(currentInv.amount) || 0;
    const oldPaidAmount =
      currentInv.paidAmount !== undefined
        ? Number(currentInv.paidAmount) || 0
        : currentInv.status === 'LUNAS'
          ? invTotal
          : 0;
    const cancelledAmount = currentPay
      ? Number(currentPay.amount) || oldPaidAmount
      : oldPaidAmount;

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
        cancelledVerificationId: linkedPvrId,
      };
    }

    if (!currentPay && (currentInv.status === 'SEBAGIAN' || (Array.isArray(currentInv.payments) && currentInv.payments.length > 0))) {
      const err: any = new Error(
        `NOT_FOUND: Pembayaran "${cleanPaymentId}" tidak ditemukan pada tagihan "${cleanInvoiceId}".`
      );
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const newPaidAmount = currentPay ? Math.max(0, oldPaidAmount - cancelledAmount) : 0;
    const newRemainingAmount = Math.max(0, invTotal - newPaidAmount);
    const newStatus: 'LUNAS' | 'SEBAGIAN' | 'BELUM BAYAR' =
      newRemainingAmount <= 0 ? 'LUNAS' : newPaidAmount > 0 ? 'SEBAGIAN' : 'BELUM BAYAR';

    const updatedPayments = Array.isArray(currentInv.payments)
      ? currentInv.payments.filter((p) => {
          const pid = p.paymentId || p.id;
          return pid !== cleanPaymentId && pid !== currentPay?.id && p.transactionId !== cleanPaymentId;
        })
      : undefined;

    const updatedInvoice: Invoice = {
      ...currentInv,
      paidAmount: newPaidAmount,
      remainingAmount: newRemainingAmount,
      status: newStatus,
      paidAt: newStatus === 'LUNAS' ? currentInv.paidAt : '',
      transactionId: newPaidAmount > 0 ? (currentInv.transactionId || '') : '',
      paymentMethod: newPaidAmount > 0 ? (currentInv.paymentMethod || '') : '',
      updatedAt: nowIso,
      ...(updatedPayments !== undefined ? { payments: updatedPayments } : {}),
    };

    await this.store.saveInvoice(updatedInvoice);

    return {
      success: true,
      invoice: updatedInvoice,
      cancelledPaymentId: currentPay?.id || cleanPaymentId,
      cancelledAmount,
      cancelledMutationId: currentPay?.mutationId || Array.from(candidateMutIds)[0] || '',
      newPaidAmount,
      newRemainingAmount,
      newStatus,
      cancelledVerificationId: linkedPvrId,
    };
  }

  /**
   * 4. ATOMIC PAYMENT VERIFICATION APPROVAL (WITH STRICT OWNERSHIP & NO-PARTIAL-MUTATION GUARDS)
   */
  async approvePaymentVerificationAtomic(payload: ApproveVerificationPayload): Promise<{
    request: PaymentVerificationRequest;
    processedInvoices: Invoice[];
    createdPayments: InvoicePayment[];
  }> {
    if (!payload.requestId || !payload.requestId.trim()) {
      throw new Error('VALIDATION_ERROR: requestId wajib diisi');
    }

    if (typeof this.store.approvePaymentVerificationAtomicTransaction === 'function') {
      return await this.store.approvePaymentVerificationAtomicTransaction(payload);
    }

    const executeInMemoryApprove = async () => {
      const request = await this.store.getPaymentVerification(payload.requestId.trim());
      if (!request) {
        const err: any = new Error(`NOT_FOUND: Permintaan verifikasi ${payload.requestId} tidak ditemukan`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }

      if (request.status !== 'MENUNGGU_VERIFIKASI') {
        const err: any = new Error(`INVALID_STATE: Permintaan berstatus ${request.status}, tidak dapat disetujui ulang`);
        err.statusCode = 409;
        err.code = 'INVALID_STATE';
        throw err;
      }

      const reqAmount = typeof request.amount === 'number' ? request.amount : Number(request.amount);
      if (!Number.isFinite(reqAmount) || reqAmount <= 0) {
        throw new Error(`VALIDATION_ERROR: Nominal verifikasi tidak valid (${request.amount})`);
      }

      // NEW-H-03: Tolak duplikasi invoiceIds SEBELUM dan DI DALAM transaksi agar setiap invoice diproses maks 1x
      const uniqueInvoiceIds = validateUniquePvrInvoiceIds(request.invoiceIds);

      // Validasi pra-mutasi (mencegah mutasi parsial jika ada invoice tidak ditemukan, invoice asing, atau nominal melebihi sisa)
      const loadedInvoices: Array<{ invoice: Invoice; unpaid: number }> = [];
      for (const cleanInvId of uniqueInvoiceIds) {
        const invoice = await this.store.getInvoice(cleanInvId);
        if (!invoice) {
          const err: any = new Error(
            `VALIDATION_ERROR: Tagihan ${cleanInvId} pada permintaan verifikasi tidak ditemukan di database.`
          );
          err.statusCode = 400;
          err.code = 'VALIDATION_ERROR';
          throw err;
        }
        if (invoice.studentId !== request.studentId) {
          throw new Error(
            `VALIDATION_ERROR: Invoice ${invoice.id} bukan milik siswa ${request.studentId}. Persetujuan dibatalkan.`
          );
        }
        const unpaid =
          invoice.remainingAmount !== undefined
            ? invoice.remainingAmount
            : Math.max(0, invoice.amount - (invoice.paidAmount || 0));
        if (invoice.status !== 'LUNAS' && unpaid > 0) {
          loadedInvoices.push({ invoice, unpaid });
        }
      }

      const totalActualRemaining = loadedInvoices.reduce((acc, item) => acc + item.unpaid, 0);
      if (loadedInvoices.length === 0 || totalActualRemaining <= 0) {
        throw new Error('INVALID_STATE: Semua tagihan terkait sudah lunas sebelum verifikasi.');
      }
      if (reqAmount > totalActualRemaining) {
        throw new Error(
          `OVERPAYMENT_NOT_ALLOWED: Nominal konfirmasi Rp ${reqAmount.toLocaleString()} melebihi total sisa tagihan aktual Rp ${totalActualRemaining.toLocaleString()}`
        );
      }

      let remainingFunds = reqAmount;
      const processedInvoices: Invoice[] = [];
      const createdPayments: InvoicePayment[] = [];
      const paymentIds: string[] = [];
      const mutationIds: string[] = [];

      const safeReqId = request.id.replace(/[^a-zA-Z0-9_-]/g, '_');

      for (const { invoice, unpaid } of loadedInvoices) {
        if (remainingFunds <= 0) break;

        const allocateAmount = Math.min(remainingFunds, unpaid);
        const safeInvId = invoice.id.replace(/[^a-zA-Z0-9_-]/g, '_');
        const stablePaymentId = `PAY_${safeReqId}_${safeInvId}`;

        const res = await this.processInvoicePaymentAtomic({
          paymentId: stablePaymentId,
          invoiceId: invoice.id,
          amount: allocateAmount,
          method: request.paymentMethod || 'Transfer Bank',
          staff: payload.verifiedBy,
          note: `Verifikasi Transfer ${request.referenceNumber}`,
          transactionId: request.referenceNumber,
          receiptUrl: request.proofUrl,
        });

        remainingFunds -= allocateAmount;
        processedInvoices.push(res.invoice);
        createdPayments.push(res.payment);
        paymentIds.push(res.payment.id);
        mutationIds.push(res.mutation.id);
      }

      const nowIso = new Date().toISOString();
      const updatedRequest: PaymentVerificationRequest = {
        ...request,
        status: 'DISETUJUI',
        verifiedAt: nowIso,
        verifiedBy: payload.verifiedBy,
        notes: payload.notes || request.notes,
        processedPaymentIds: paymentIds,
        processedMutationIds: mutationIds,
        updatedAt: nowIso,
      };

      await this.store.savePaymentVerification(updatedRequest);

      return {
        request: updatedRequest,
        processedInvoices,
        createdPayments,
      };
    };

    if (typeof (this.store as any).withPvrLock === 'function') {
      return await (this.store as any).withPvrLock(payload.requestId.trim(), executeInMemoryApprove);
    }
    return await executeInMemoryApprove();
  }

  /**
   * 4B. ATOMIC REJECT PAYMENT VERIFICATION (ADMIN ONLY — M-04)
   */
  async rejectPaymentVerification(payload: RejectVerificationPayload): Promise<PaymentVerificationRequest> {
    const cleanReqId = (payload.requestId || '').trim();
    if (!cleanReqId) {
      throw new Error('VALIDATION_ERROR: requestId wajib diisi');
    }

    if (typeof this.store.rejectPaymentVerificationAtomicTransaction === 'function') {
      return await this.store.rejectPaymentVerificationAtomicTransaction({
        ...payload,
        requestId: cleanReqId,
      });
    }

    const request = await this.store.getPaymentVerification(cleanReqId);
    if (!request) {
      const err: any = new Error(`NOT_FOUND: Permintaan verifikasi ${cleanReqId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    if (request.status !== 'MENUNGGU_VERIFIKASI') {
      const err: any = new Error(
        `INVALID_STATE: Permintaan berstatus ${request.status}, tidak dapat ditolak ulang`
      );
      err.statusCode = 409;
      err.code = 'INVALID_STATE';
      throw err;
    }

    const nowIso = new Date().toISOString();
    const updatedRequest: PaymentVerificationRequest = {
      ...request,
      status: 'DITOLAK',
      rejectionReason: payload.reason?.trim() || 'Bukti transfer tidak sesuai / dana belum masuk rekening kasir.',
      verifiedAt: nowIso,
      verifiedBy: payload.staffName || 'Admin BFA',
      updatedAt: nowIso,
    };

    await this.store.savePaymentVerification(updatedRequest);
    return updatedRequest;
  }

  /**
   * 4C. ADMIN CASH MUTATIONS MANAGEMENT (M-03 HARDENED — STRICT ALLOWLIST & LINKED-LEDGER GUARD)
   */
  async saveCashMutationByAdmin(mutation: CashMutation): Promise<CashMutation> {
    if (!mutation || !mutation.id || typeof mutation.id !== 'string' || !mutation.id.trim()) {
      throw new Error('VALIDATION_ERROR: ID mutasi kas wajib diisi');
    }
    if (!mutation.date || !/^\d{4}-\d{2}-\d{2}$/.test(mutation.date)) {
      throw new Error('VALIDATION_ERROR: Tanggal mutasi kas harus berformat YYYY-MM-DD');
    }
    if (mutation.type !== 'Pemasukan' && mutation.type !== 'Pengeluaran') {
      throw new Error('VALIDATION_ERROR: Tipe mutasi kas harus Pemasukan atau Pengeluaran');
    }
    if (typeof mutation.amount !== 'number' || !Number.isFinite(mutation.amount) || mutation.amount <= 0) {
      throw new Error('VALIDATION_ERROR: Nominal mutasi kas harus angka > 0');
    }

    // M-03: Tolak percobaan menyisipkan field terkait pembayaran invoice melalui endpoint mutasi manual
    const rawAny = mutation as any;
    if (rawAny.paymentId || rawAny.invoiceId || rawAny.source === 'INVOICE_PAYMENT') {
      throw new Error(
        'VALIDATION_ERROR: Mutasi kas manual tidak boleh menyertakan paymentId, invoiceId, atau source INVOICE_PAYMENT.'
      );
    }

    const cleanId = mutation.id.trim();
    const existing =
      typeof this.store.getCashMutation === 'function' ? await this.store.getCashMutation(cleanId) : null;
    if (existing && (existing.source === 'INVOICE_PAYMENT' || existing.paymentId || existing.invoiceId)) {
      const err: any = new Error(
        'CONFLICT: Mutasi kas hasil pembayaran invoice tidak boleh ditimpa melalui endpoint kas manual.'
      );
      err.statusCode = 409;
      err.code = 'LINKED_INVOICE_MUTATION';
      throw err;
    }

    const nowIso = new Date().toISOString();
    // Strict allowlist — tidak melakukan spread mentah dari payload client
    const normalized: CashMutation = {
      id: cleanId,
      date: mutation.date,
      ...(mutation.time ? { time: String(mutation.time).trim() } : { time: nowIso.split('T')[1].slice(0, 8) }),
      type: mutation.type,
      category: (mutation.category && String(mutation.category).trim()) || 'Operasional',
      note: (mutation.note && String(mutation.note).trim()) || '-',
      method: (mutation.method && String(mutation.method).trim()) || 'Tunai',
      amount: mutation.amount,
      staff: (mutation.staff && String(mutation.staff).trim()) || 'Admin BFA',
      ...(mutation.idempotencyKey ? { idempotencyKey: String(mutation.idempotencyKey).trim() } : {}),
      source: 'MANUAL',
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    await this.store.saveCashMutation(normalized);
    return normalized;
  }

  async deleteCashMutationByAdmin(mutationId: string): Promise<{ success: boolean; deletedMutationId: string }> {
    const cleanId = (mutationId || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: mutationId wajib diisi');
    }

    const existing =
      typeof this.store.getCashMutation === 'function'
        ? await this.store.getCashMutation(cleanId)
        : null;

    if (!existing) {
      const err: any = new Error(`NOT_FOUND: Mutasi kas ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    if (existing.source === 'INVOICE_PAYMENT' || existing.paymentId || existing.invoiceId) {
      const err: any = new Error(
        'VALIDATION_ERROR: Mutasi kas hasil pembayaran invoice tidak dapat dihapus langsung. Gunakan Pembatalan Pembayaran Invoice agar Buku Kas tetap konsisten.'
      );
      err.statusCode = 409;
      err.code = 'LINKED_INVOICE_MUTATION';
      throw err;
    }

    if (typeof this.store.deleteCashMutation === 'function') {
      await this.store.deleteCashMutation(cleanId);
    }
    return { success: true, deletedMutationId: cleanId };
  }

  /**
   * 4D. ADMIN STUDENT CUSTOM PASSWORD MANAGEMENT (/students/{id}/private/security — H-05 & ADV-H-03)
   * Menyimpan salted scrypt hash secara fail-closed, memverifikasi pembacaan hash kembali,
   * lalu baru menghapus customPassword legacy di root.
   */
  async setStudentCustomPasswordByAdmin(
    studentId: string,
    newPassword: string,
    adminName: string = 'Admin BFA'
  ): Promise<{ success: boolean; studentId: string; hasCustomPassword: boolean }> {
    const cleanId = (studentId || '').trim();
    const cleanPass = (newPassword || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: studentId wajib diisi');
    }
    if (cleanPass.length < 6) {
      throw new Error('VALIDATION_ERROR: Kata sandi baru minimal harus 6 karakter');
    }

    if (typeof this.store.saveStudentSecurity !== 'function') {
      const err: any = new Error(
        'SECURITY_STORE_UNAVAILABLE: Penyimpanan terisolasi /private/security tidak tersedia. Fallback plaintext ke dokumen siswa ditolak.'
      );
      err.statusCode = 500;
      err.code = 'SECURITY_STORE_UNAVAILABLE';
      throw err;
    }

    const student = await this.store.getStudent(cleanId);
    if (!student) {
      const err: any = new Error(`NOT_FOUND: Siswa dengan ID ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const nowIso = new Date().toISOString();
    // NEW-M-03: Async scrypt non-blocking
    const hashed = await hashPasswordAsync(cleanPass);

    await this.store.saveStudentSecurity(cleanId, {
      passwordHash: hashed,
      hashAlgorithm: 'scrypt',
      updatedAt: nowIso,
      updatedBy: adminName,
    });

    if (typeof this.store.getStudentSecurity === 'function') {
      const verifiedSec = await this.store.getStudentSecurity(cleanId);
      if (!verifiedSec?.passwordHash || !isPasswordHash(verifiedSec.passwordHash)) {
        const err: any = new Error(
          'SECURITY_VERIFICATION_FAILED: Gagal memverifikasi hash sandi di /private/security. Penghapusan kredensial legacy dibatalkan.'
        );
        err.statusCode = 500;
        err.code = 'SECURITY_VERIFICATION_FAILED';
        throw err;
      }
    }

    // NEW-M-01 & ADV-H-03: Tandai hasCustomPassword: true dan HAPUS eksplisit customPassword legacy di root via deleteFields
    const updatedStudent: Student = {
      ...student,
      hasCustomPassword: true,
    };
    delete updatedStudent.customPassword;
    await this.store.saveStudent(updatedStudent, {
      deleteFields: ['customPassword'],
    });

    return { success: true, studentId: cleanId, hasCustomPassword: true };
  }

  /**
   * 4E. PARENT STUDENT PASSWORD CHANGE (/students/{id}/private/security — H-05, NEW-M-03, ADV-H-03)
   * Verifikasi case-sensitive async scrypt; menolak fail-closed jika hasCustomPassword === true tetapi hash hilang.
   */
  async changeStudentPasswordByParent(
    studentId: string,
    currentPassword: string,
    newPassword: string
  ): Promise<{ success: boolean; studentId: string; hasCustomPassword: boolean }> {
    const cleanId = (studentId || '').trim();
    const cleanCurrent = (currentPassword || '').trim();
    const cleanNew = (newPassword || '').trim();
    if (!cleanId) {
      throw new Error('VALIDATION_ERROR: studentId wajib diisi');
    }
    if (cleanNew.length < 6) {
      throw new Error('VALIDATION_ERROR: Kata sandi baru minimal harus 6 karakter');
    }

    const student = await this.store.getStudent(cleanId);
    if (!student) {
      const err: any = new Error(`NOT_FOUND: Siswa dengan ID ${cleanId} tidak ditemukan`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const secProfile =
      typeof this.store.getStudentSecurity === 'function'
        ? await this.store.getStudentSecurity(cleanId)
        : null;

    if (secProfile?.passwordHash && isPasswordHash(secProfile.passwordHash)) {
      const validCurrent = cleanCurrent ? await verifyPasswordHashAsync(cleanCurrent, secProfile.passwordHash) : false;
      if (!validCurrent) {
        const err: any = new Error('Password saat ini tidak sesuai.');
        err.statusCode = 401;
        err.code = 'INVALID_CREDENTIALS';
        throw err;
      }
    } else if (
      student.hasCustomPassword === true ||
      Boolean(secProfile?.passwordHash) ||
      (typeof secProfile?.customPassword === 'string' && secProfile.customPassword.trim().length > 0) ||
      (typeof student.customPassword === 'string' && student.customPassword.trim().length > 0)
    ) {
      const err: any = new Error(
        'PASSWORD_MIGRATION_REQUIRED: Kata sandi akun masih menggunakan format legacy atau belum tersinkron ke /private/security dan memerlukan pengaturan ulang oleh Admin BFA.'
      );
      err.statusCode = 403;
      err.code = 'PASSWORD_MIGRATION_REQUIRED';
      throw err;
    }

    return await this.setStudentCustomPasswordByAdmin(cleanId, cleanNew, `Parent (${cleanId})`);
  }

  /**
   * Helper internal untuk menerbitkan Firebase Custom Token Parent (WIF / Admin SDK / Test)
   */
  private async mintParentCustomToken(params: {
    opaqueUid: string;
    targetStudentId: string;
    claims: { role: 'parent'; studentId: string; studentIds: string[] };
    oidcToken?: string;
    wifConfig?: WifSignerConfig;
    customTokenSigner?: (p: { uid: string; claims: Record<string, any> }) => Promise<string>;
  }): Promise<{ ok: true; token: string } | { ok: false; message: string }> {
    const { opaqueUid, targetStudentId, claims } = params;
    const isVercelRuntime = process.env.VERCEL === '1';
    const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
    const isProductionTarget = Boolean(
      this.env === 'production' ||
      this.env === PRODUCTION_PROJECT_ID ||
      this.options.allowProductionTarget ||
      this.store?.projectId === PRODUCTION_PROJECT_ID ||
      params.wifConfig?.allowProductionTarget ||
      params.wifConfig?.projectId === PRODUCTION_PROJECT_ID
    );
    const isProductionRuntime = Boolean(
      isProductionTarget ||
      process.env.NODE_ENV === 'production' ||
      vercelEnv === 'production'
    );
    const isExplicitEmulator = Boolean(
      !isProductionTarget &&
      (
        this.env === 'emulator' ||
        process.env.VITE_USE_EMULATOR === 'true' ||
        process.env.VITE_DEV_TARGET === 'emulator' ||
        process.env.FIREBASE_AUTH_EMULATOR_HOST
      )
    );
    const isLocalUnitTest = process.env.NODE_ENV === 'test' && !isVercelRuntime && !isProductionRuntime;
    const allowSyntheticTestToken = !isVercelRuntime && !isProductionRuntime && (isExplicitEmulator || isLocalUnitTest);

    // F-02: Production menolak mutlak customTokenSigner alternatif yang dapat memintas Keyless WIF
    if (isProductionTarget && params.customTokenSigner) {
      return {
        ok: false,
        message: 'Mode Production melarang customTokenSigner alternatif di luar jalur Keyless WIF.',
      };
    }

    // F-02: Production pada Vercel hanya boleh berjalan saat VERCEL_ENV="production"
    if (isProductionTarget && (isVercelRuntime || process.env.VERCEL_ENV !== undefined) && vercelEnv !== 'production') {
      return {
        ok: false,
        message: `Mode Production pada Vercel hanya diizinkan saat VERCEL_ENV="production" (diterima: "${vercelEnv || '<kosong>'}").`,
      };
    }

    let customToken = '';

    if (params.customTokenSigner) {
      try {
        customToken = await params.customTokenSigner({ uid: opaqueUid, claims });
      } catch (_signerErr: any) {
        if (!allowSyntheticTestToken) {
          return {
            ok: false,
            message: 'Layanan autentikasi custom signer gagal menerbitkan token.',
          };
        }
      }
    }

    if (!customToken) {
      const rawEnvWifProvider = process.env.GCP_WORKLOAD_IDENTITY_PROVIDER?.trim();
      const hasRawEnvWif = Boolean(rawEnvWifProvider && rawEnvWifProvider.length > 0);

      if (!params.wifConfig && hasRawEnvWif && !isValidWifProviderResourceName(rawEnvWifProvider)) {
        console.warn('[TrustedBackend] Konfigurasi GCP_WORKLOAD_IDENTITY_PROVIDER tidak valid (fail-closed, no fallback).');
        return {
          ok: false,
          message:
            'Konfigurasi GCP_WORKLOAD_IDENTITY_PROVIDER tidak valid. Wajib menggunakan format //iam.googleapis.com/projects/{PROJECT_NUMBER}/locations/global/workloadIdentityPools/{POOL}/providers/{PROVIDER}.',
        };
      }

      const hasWifConfig = Boolean(params.wifConfig || hasRawEnvWif);

      // F-02: Production wajib menggunakan Keyless WIF — tolak langsung bila WIF provider tidak tersedia (ZERO fallback non-WIF)
      if (isProductionTarget && !hasWifConfig) {
        return {
          ok: false,
          message: 'Mode Production mewajibkan konfigurasi Keyless WIF (GCP_WORKLOAD_IDENTITY_PROVIDER). Fallback Admin SDK non-WIF dan token sintetis ditolak.',
        };
      }

      if (hasWifConfig) {
        try {
          assertNoSandboxAdcOrStaticPrivateKey();

          const envProjectId = process.env.FIREBASE_PROJECT_ID?.trim() || process.env.GCLOUD_PROJECT?.trim();
          const envSaEmail = (
            process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
            process.env.FIREBASE_SERVICE_ACCOUNT_ID ||
            process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL
          )?.trim();

          const effectiveWifProvider =
            params.wifConfig?.wifProviderResourceName ||
            params.wifConfig?.wifAudience ||
            rawEnvWifProvider;

          const targetsProdByIdentity = isProductionWifContext({
            projectId: params.wifConfig?.projectId || envProjectId,
            serviceAccountEmail: params.wifConfig?.serviceAccountEmail || envSaEmail,
            wifProviderResourceName: effectiveWifProvider,
            allowProductionTarget: params.wifConfig?.allowProductionTarget,
            vercelEnv: '', // Jangan jadikan VERCEL_ENV sendiri sebagai pemicu switch Legacy -> Production
          });

          const isProdWif = Boolean(
            (this.env === 'production' || this.env === PRODUCTION_PROJECT_ID || this.store?.projectId === PRODUCTION_PROJECT_ID) &&
            this.options.allowProductionTarget === true
          );

          // Cegah kebocoran identitas Production saat berjalan di service Legacy (non-opt-in)
          if (!isProdWif && (targetsProdByIdentity || isProductionTarget)) {
            throw new Error(
              '[TrustedBackend] FATAL: Identitas Production WIF ditolak pada service non-Production (PRODUCTION LOCK).'
            );
          }

          let resolvedConfig: WifSignerConfig;
          if (isProdWif) {
            const prodProjectId = (params.wifConfig?.projectId || envProjectId || '').trim();
            const prodSaEmail = (params.wifConfig?.serviceAccountEmail || envSaEmail || '').trim();
            const rawProdSub =
              params.wifConfig?.expectedSubject !== undefined
                ? params.wifConfig.expectedSubject
                : process.env.VERCEL_OIDC_EXPECTED_SUB;
            const prodExpectedSub = (rawProdSub ?? '').trim();

            const rawProdIssuer =
              params.wifConfig?.oidcIssuer !== undefined
                ? params.wifConfig.oidcIssuer
                : process.env.VERCEL_OIDC_ISSUER;
            const prodOidcIssuer = (rawProdIssuer ?? '').trim();

            const rawProdAudience =
              params.wifConfig?.oidcAudience !== undefined
                ? params.wifConfig.oidcAudience
                : process.env.VERCEL_OIDC_AUDIENCE;
            const prodOidcAudience = (rawProdAudience ?? '').trim();

            assertValidDestinationWifTarget({
              projectId: prodProjectId,
              serviceAccountEmail: prodSaEmail,
              wifProviderResourceName: effectiveWifProvider,
              expectedSubject: prodExpectedSub,
            });

            const prodPolicy = resolveEffectiveOidcValidationPolicy({
              policy: params.wifConfig?.oidcValidationPolicy,
              oidcIssuer: prodOidcIssuer,
              oidcAudience: prodOidcAudience,
              expectedSubject: prodExpectedSub,
              projectId: prodProjectId,
              serviceAccountEmail: prodSaEmail,
              wifProviderResourceName: effectiveWifProvider,
              allowProductionTarget: true,
            });

            resolvedConfig = {
              ...(params.wifConfig || {}),
              wifProviderResourceName: effectiveWifProvider,
              wifAudience: effectiveWifProvider,
              oidcAudience: prodPolicy?.expectedAudience,
              oidcIssuer: prodPolicy?.expectedIssuer,
              expectedSubject: prodPolicy?.expectedSubject,
              oidcValidationPolicy: prodPolicy,
              serviceAccountEmail: prodSaEmail,
              projectId: prodProjectId,
              allowProductionTarget: true,
            };
          } else {
            const legacyProjectId = params.wifConfig?.projectId || envProjectId || LEGACY_PROJECT_ID;
            const legacySaEmail = params.wifConfig?.serviceAccountEmail || envSaEmail || LEGACY_SERVICE_ACCOUNT_EMAIL;
            const legacyPolicy = resolveEffectiveOidcValidationPolicy({
              policy: params.wifConfig?.oidcValidationPolicy,
              oidcIssuer: params.wifConfig?.oidcIssuer || process.env.VERCEL_OIDC_ISSUER,
              oidcAudience: params.wifConfig?.oidcAudience || process.env.VERCEL_OIDC_AUDIENCE,
              expectedSubject: params.wifConfig?.expectedSubject || process.env.VERCEL_OIDC_EXPECTED_SUB,
              projectId: legacyProjectId,
              serviceAccountEmail: legacySaEmail,
              wifProviderResourceName: effectiveWifProvider,
              allowProductionTarget: false,
            });

            resolvedConfig = {
              ...(params.wifConfig || {}),
              wifProviderResourceName: effectiveWifProvider,
              oidcAudience: legacyPolicy?.expectedAudience ?? params.wifConfig?.oidcAudience ?? process.env.VERCEL_OIDC_AUDIENCE,
              oidcIssuer: legacyPolicy?.expectedIssuer ?? params.wifConfig?.oidcIssuer ?? process.env.VERCEL_OIDC_ISSUER,
              expectedSubject: legacyPolicy?.expectedSubject ?? params.wifConfig?.expectedSubject ?? process.env.VERCEL_OIDC_EXPECTED_SUB,
              oidcValidationPolicy: legacyPolicy,
              serviceAccountEmail: legacySaEmail,
              projectId: legacyProjectId,
              allowProductionTarget: false,
            };
          }

          customToken = await generateFirebaseCustomTokenKeyless({
            uid: opaqueUid,
            claims,
            config: resolvedConfig,
            oidcToken: params.oidcToken,
            fetchFn: resolvedConfig.fetchFn,
          });
        } catch (wifErr: any) {
          console.warn('[TrustedBackend] Keyless WIF signing failed (fail-closed, no ADC fallback):', redactWifSecrets(wifErr?.message));
          return {
            ok: false,
            message: 'Autentikasi serverless Keyless WIF gagal menerbitkan token resmi. Periksa validitas Vercel OIDC, WIF Provider, dan izin IAM signBlob.',
          };
        }
      }
    }

    if (!customToken) {
      if (isVercelRuntime || isProductionTarget || isProductionRuntime) {
        return {
          ok: false,
          message: 'Runtime Production / Vercel wajib menggunakan konfigurasi Keyless WIF yang terverifikasi (fallback non-WIF dan token sintetis diblokir).',
        };
      }
      if (!admin.apps.length) {
        try {
          initFirebaseAdmin();
        } catch (_initErr: any) {
          // Ditangani oleh guard fail-closed di bawah jika Admin App tidak tersedia
        }
      }
      if (admin.apps.length) {
        try {
          customToken = await admin.auth().createCustomToken(opaqueUid, claims);
        } catch (_adminErr: any) {
          if (allowSyntheticTestToken) {
            customToken = `bfa_parent_token_${targetStudentId}_${Date.now()}`;
          } else {
            return {
              ok: false,
              message: 'Layanan autentikasi server (Firebase Token) gagal menerbitkan token resmi. Periksa konfigurasi WIF / izin signing server.',
            };
          }
        }
      } else {
        if (allowSyntheticTestToken) {
          customToken = `bfa_parent_token_${targetStudentId}_${Date.now()}`;
        } else {
          return {
            ok: false,
            message: 'Layanan Firebase Admin belum siap atau izin signing server tidak tersedia.',
          };
        }
      }
    }

    return { ok: true, token: customToken };
  }

  /**
   * Resolusi saudara kandung O(1)/bounded SETELAH autentikasi berhasil (NEW-M-06).
   * Menggunakan parentPhoneIndex/{phoneHash} dan fallback query terbatas pada legacy root phone.
   * TIDAK PERNAH memanggil listStudents() + N+1 getStudentPii().
   */
  private async resolveAuthenticatedSiblingsBounded(
    normalizedPhone: string,
    targetStudent: Student
  ): Promise<Student[]> {
    const phoneHash = hashPhoneForIndex(normalizedPhone);
    const candidateIds = new Set<string>([targetStudent.id]);

    if (typeof this.store.getStudentIdsByPhoneHash === 'function') {
      const indexed = await this.store.getStudentIdsByPhoneHash(phoneHash);
      for (const sid of indexed) {
        if (sid && candidateIds.size < 10) candidateIds.add(sid);
      }
    }

    // Fallback terbatas untuk saudara kandung legacy yang belum terindeks ke parentPhoneIndex
    if (typeof this.store.findStudentsByLegacyRootPhone === 'function') {
      const legacyMatches = await this.store.findStudentsByLegacyRootPhone(normalizedPhone);
      for (const st of legacyMatches) {
        if (st?.id && candidateIds.size < 10) candidateIds.add(st.id);
      }
    }

    const validSiblings: Student[] = [];
    for (const sid of candidateIds) {
      let st: Student | null = sid === targetStudent.id ? targetStudent : await this.store.getStudent(sid);
      if (!st) continue;
      if (st.registrationStatus === 'MENUNGGU_VERIFIKASI' || st.registrationStatus === 'DITOLAK') {
        continue;
      }
      let stPhone = st.phone;
      if (!stPhone && typeof this.store.getStudentPii === 'function') {
        const pii = await this.store.getStudentPii(st.id);
        if (pii?.phone) stPhone = pii.phone;
      }
      if (normalizePhoneNumber(stPhone || '') === normalizedPhone) {
        validSiblings.push({ ...st, phone: stPhone || st.phone });
      }
    }

    return validSiblings.length > 0 ? validSiblings : [targetStudent];
  }

  /**
   * 5. PARENT AUTHENTICATION & CUSTOM TOKEN ISSUANCE (NEW-M-02, NEW-M-03, NEW-M-06, ADV-H-03)
   * - Wajib menyertakan phone + studentId (NIS).
   * - Tidak pernah membocorkan daftar siblings sebelum autentikasi berhasil.
   * - Pesan & status gagal seragam (INVALID_CREDENTIALS) untuk mencegah enumerasi.
   * - Lookup O(1) langsung berdasarkan studentId + /private/pii + /private/security + parentPhoneIndex.
   * - Verifikasi sandi menggunakan async scrypt (non-blocking) dan FAIL-CLOSED apabila akun
   *   memerlukan sandi (hasCustomPassword === true / legacy customPassword) tetapi hash tidak tersedia.
   */
  async authenticateParentAndIssueToken(params: {
    phone: string;
    studentId?: string;
    password?: string;
    oidcToken?: string;
    wifConfig?: WifSignerConfig;
    customTokenSigner?: (p: { uid: string; claims: Record<string, any> }) => Promise<string>;
  }): Promise<ParentAuthResult> {
    const normalizedPhone = normalizePhoneNumber(params.phone);
    const studentIdInput = (params.studentId || '').trim();

    if (!normalizedPhone || !studentIdInput) {
      return {
        success: false,
        status: 'INVALID_CREDENTIALS',
        message: UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
      };
    }

    const normalizedInputId = normalizeStudentIdInput(studentIdInput);
    let targetStudent = await this.store.getStudent(normalizedInputId);
    if (!targetStudent && studentIdInput.toUpperCase() !== normalizedInputId) {
      targetStudent = await this.store.getStudent(studentIdInput.trim());
    }

    if (!targetStudent) {
      return {
        success: false,
        status: 'INVALID_CREDENTIALS',
        message: UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
      };
    }

    let targetPhone = targetStudent.phone;
    if (!targetPhone && typeof this.store.getStudentPii === 'function') {
      const pii = await this.store.getStudentPii(targetStudent.id);
      if (pii?.phone) targetPhone = pii.phone;
    }

    if (normalizePhoneNumber(targetPhone || '') !== normalizedPhone) {
      return {
        success: false,
        status: 'INVALID_CREDENTIALS',
        message: UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
      };
    }

    if (targetStudent.registrationStatus === 'MENUNGGU_VERIFIKASI' || targetStudent.registrationStatus === 'DITOLAK') {
      return {
        success: false,
        status: 'INVALID_CREDENTIALS',
        message: UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
      };
    }

    // H-05, NEW-M-03 & ADV-H-03: Verifikasi salted scrypt hash (async, case-sensitive) dari /students/{id}/private/security.
    // Fail-closed: jika akun memerlukan password (hasCustomPassword === true, storedHash ada, atau legacy customPassword ada),
    // login WAJIB menyajikan password yang cocok dengan hash scrypt valid. Tidak pernah ada fallback login tanpa password!
    const secProfile =
      typeof this.store.getStudentSecurity === 'function'
        ? await this.store.getStudentSecurity(targetStudent.id)
        : null;

    const storedHash = secProfile?.passwordHash;
    const hasLegacyPlaintext =
      !storedHash &&
      Boolean(
        (typeof secProfile?.customPassword === 'string' && secProfile.customPassword.trim().length > 0) ||
          (typeof targetStudent.customPassword === 'string' && targetStudent.customPassword.trim().length > 0)
      );
    const requiresPassword =
      Boolean(storedHash) ||
      hasLegacyPlaintext ||
      targetStudent.hasCustomPassword === true;

    if (requiresPassword) {
      if (!storedHash || !isPasswordHash(storedHash) || !params.password || !params.password.trim()) {
        return {
          success: false,
          status: 'INVALID_CREDENTIALS',
          message: UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
        };
      }
      const isMatch = await verifyPasswordHashAsync(params.password, storedHash);
      if (!isMatch) {
        return {
          success: false,
          status: 'INVALID_CREDENTIALS',
          message: UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
        };
      }
    }

    const hydratedTarget: Student = { ...targetStudent, phone: targetPhone || targetStudent.phone };
    const validSiblings = await this.resolveAuthenticatedSiblingsBounded(normalizedPhone, hydratedTarget);
    const matchedIds = validSiblings.map((s) => s.id);
    const opaqueUid =
      'parent_' +
      crypto
        .createHash('sha256')
        .update(`bfa_parent_uid_${normalizedPhone}`)
        .digest('hex')
        .slice(0, 24);

    const claims = {
      role: 'parent' as const,
      studentId: hydratedTarget.id,
      studentIds: matchedIds,
    };

    const minted = await this.mintParentCustomToken({
      opaqueUid,
      targetStudentId: hydratedTarget.id,
      claims,
      oidcToken: params.oidcToken,
      wifConfig: params.wifConfig,
      customTokenSigner: params.customTokenSigner,
    });

    if (!minted.ok) {
      return {
        success: false,
        status: 'AUTH_TOKEN_FAILED',
        message: minted.message,
      };
    }

    return {
      success: true,
      status: 'AUTHENTICATED',
      token: minted.token,
      user: {
        role: 'parent',
        name: hydratedTarget.parentName,
        phone: hydratedTarget.phone,
        studentId: hydratedTarget.id,
        studentName: hydratedTarget.name,
        classGroupId: hydratedTarget.classGroupId,
        claims,
      },
      siblings: validSiblings.map((s) => ({
        id: s.id,
        name: s.name,
        classGroupId: s.classGroupId,
        registrationStatus: s.registrationStatus,
      })),
    };
  }

  /**
   * 5B. POST-AUTHENTICATION SIBLING SWITCH (NEW-M-02 & ADV-M-02)
   * - Memverifikasi klaim studentIds token Parent.
   * - ADV-M-02: Memverifikasi ulang nomor WhatsApp terkini dari siswa sesi aktif (activeStudentId)
   *   maupun siswa tujuan (targetStudentId) di database live, serta memastikan opaqueUid dari nomor
   *   WhatsApp terkini cocok dengan `currentUid` pemanggil. Jika Admin telah mengubah nomor WA anak
   *   ke keluarga lain, perpindahan ditolak 403 tanpa membocorkan nomor WA keluarga baru.
   */
  async switchParentStudentAndIssueToken(params: {
    currentUid: string;
    currentClaims: Record<string, any>;
    targetStudentId: string;
    oidcToken?: string;
    wifConfig?: WifSignerConfig;
    customTokenSigner?: (p: { uid: string; claims: Record<string, any> }) => Promise<string>;
  }): Promise<ParentAuthResult> {
    const claims = params.currentClaims || {};
    const isParent = claims.role === 'parent' || claims.parent === true;
    const allowedIds: string[] = Array.isArray(claims.studentIds)
      ? claims.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
      : claims.studentId
        ? [String(claims.studentId).trim()]
        : [];

    const normalizedTargetId = normalizeStudentIdInput(params.targetStudentId || '');
    if (!isParent || !normalizedTargetId || !allowedIds.includes(normalizedTargetId)) {
      const err: any = new Error(
        'PERMISSION_DENIED: Akun anak tujuan tidak termasuk dalam daftar saudara yang terotorisasi pada sesi Parent ini.'
      );
      err.statusCode = 403;
      err.code = 'PERMISSION_DENIED';
      throw err;
    }

    const targetStudent = await this.store.getStudent(normalizedTargetId);
    if (
      !targetStudent ||
      targetStudent.registrationStatus === 'MENUNGGU_VERIFIKASI' ||
      targetStudent.registrationStatus === 'DITOLAK'
    ) {
      const err: any = new Error('NOT_FOUND: Akun anak tujuan tidak ditemukan atau belum aktif.');
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    let targetPhone = targetStudent.phone;
    if (typeof this.store.getStudentPii === 'function') {
      const pii = await this.store.getStudentPii(targetStudent.id);
      if (pii?.phone) targetPhone = pii.phone;
    }
    const normalizedTargetPhone = normalizePhoneNumber(targetPhone || '');
    if (!normalizedTargetPhone) {
      const err: any = new Error(
        'PERMISSION_DENIED: Relasi nomor WhatsApp akun anak tujuan tidak valid atau telah berubah.'
      );
      err.statusCode = 403;
      err.code = 'PERMISSION_DENIED';
      throw err;
    }

    // ADV-M-02: Verifikasi bahwa nomor WhatsApp terkini anak tujuan masih cocok dengan
    // identitas Parent pemanggil (baik via deterministic opaqueUid maupun via activeStudentId sesi).
    const expectedTargetOpaqueUid =
      'parent_' +
      crypto
        .createHash('sha256')
        .update(`bfa_parent_uid_${normalizedTargetPhone}`)
        .digest('hex')
        .slice(0, 24);

    const activeStudentId = typeof claims.studentId === 'string' ? claims.studentId.trim() : '';
    let activePhoneNormalized = '';
    if (activeStudentId) {
      const activeStudent =
        activeStudentId === targetStudent.id
          ? targetStudent
          : await this.store.getStudent(activeStudentId);
      if (activeStudent) {
        let actPh = activeStudent.phone;
        if (typeof this.store.getStudentPii === 'function') {
          const actPii = await this.store.getStudentPii(activeStudent.id);
          if (actPii?.phone) actPh = actPii.phone;
        }
        activePhoneNormalized = normalizePhoneNumber(actPh || '');
      }
    }

    // Jika currentUid merupakan opaqueUid deterministik (`parent_<24hex>`), wajib sama persis dengan expectedTargetOpaqueUid
    const isDeterministicParentUid = /^parent_[a-f0-9]{24}$/.test(params.currentUid || '');
    const uidMatchesTargetPhone = !isDeterministicParentUid || params.currentUid === expectedTargetOpaqueUid;
    const activeSiblingPhoneMatches = !activePhoneNormalized || activePhoneNormalized === normalizedTargetPhone;

    if (!uidMatchesTargetPhone || !activeSiblingPhoneMatches) {
      const err: any = new Error(
        'PERMISSION_DENIED: Relasi nomor WhatsApp orang tua untuk akun anak tujuan telah berubah. Silakan login ulang.'
      );
      err.statusCode = 403;
      err.code = 'PERMISSION_DENIED';
      throw err;
    }

    const hydratedTarget: Student = { ...targetStudent, phone: targetPhone || targetStudent.phone };

    const validSiblings = await this.resolveAuthenticatedSiblingsBounded(normalizedTargetPhone, hydratedTarget);
    const verifiedSiblingIds = validSiblings
      .map((s) => s.id)
      .filter((id) => allowedIds.includes(id));

    if (!verifiedSiblingIds.includes(hydratedTarget.id)) {
      const err: any = new Error(
        'PERMISSION_DENIED: Akun anak tujuan tidak lagi terhubung dengan nomor WhatsApp sesi Parent ini.'
      );
      err.statusCode = 403;
      err.code = 'PERMISSION_DENIED';
      throw err;
    }

    const finalStudentIds = verifiedSiblingIds;

    const nextClaims = {
      role: 'parent' as const,
      studentId: hydratedTarget.id,
      studentIds: finalStudentIds,
    };

    const minted = await this.mintParentCustomToken({
      opaqueUid: expectedTargetOpaqueUid,
      targetStudentId: hydratedTarget.id,
      claims: nextClaims,
      oidcToken: params.oidcToken,
      wifConfig: params.wifConfig,
      customTokenSigner: params.customTokenSigner,
    });

    if (!minted.ok) {
      return {
        success: false,
        status: 'AUTH_TOKEN_FAILED',
        message: minted.message,
      };
    }

    return {
      success: true,
      status: 'AUTHENTICATED',
      token: minted.token,
      user: {
        role: 'parent',
        name: hydratedTarget.parentName,
        phone: hydratedTarget.phone,
        studentId: hydratedTarget.id,
        studentName: hydratedTarget.name,
        classGroupId: hydratedTarget.classGroupId,
        claims: nextClaims,
      },
      siblings: validSiblings
        .filter((s) => finalStudentIds.includes(s.id))
        .map((s) => ({
          id: s.id,
          name: s.name,
          classGroupId: s.classGroupId,
          registrationStatus: s.registrationStatus,
        })),
    };
  }

  /**
   * 6. ADMIN AUTHENTICATION (DEPRECATED: Admin authentication must use Firebase Auth Client SDK & ID Token verification)
   */
  async authenticateAdminAndIssueToken(_params: {
    email: string;
    password: string;
    isActive?: boolean;
  }): Promise<AdminAuthResult> {
    throw new Error('NOT_IMPLEMENTED: Autentikasi Admin manual dengan password statis telah dinonaktifkan. Gunakan Firebase Auth Client SDK dan verifikasi ID Token.');
  }
}
