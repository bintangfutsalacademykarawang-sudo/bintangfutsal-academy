/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { AlertCircle, LogOut } from 'lucide-react';
import { 
  Role, 
  RouteId, 
  Student, 
  CashMutation, 
  Invoice, 
  Attendance, 
  SkillIndicator, 
  ToastMessage, 
  AuthUser, 
  StudentReport, 
  TrainingSchedule,
  PaymentVerificationRequest,
  ApprovalDiagnosticResult 
} from './types';
import { runApprovalWithDiagnostics } from './utils/approvalDiagnostic';

import { 
  INITIAL_STUDENTS, 
  INITIAL_CASH_MUTATIONS, 
  INITIAL_INVOICES, 
  INITIAL_ATTENDANCES, 
  INITIAL_SKILL_INDICATORS, 
  INITIAL_STUDENT_REPORTS, 
  INITIAL_SCHEDULES, 
  createDefaultReport, 
  formatDateIndo, 
  getNextStudentId, 
  sanitizeStudentsList 
} from './data/initialData';
import { isExactPhoneMatch, isValidIndonesianMobile, normalizePhoneNumber } from './utils/phoneUtils';

import { LoginPage, AuthenticatedSiblingSummary } from './components/auth/LoginPage';
import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { ToastContainer } from './components/Toast';

import { AdminDashboardView } from './components/views/AdminDashboardView';
import { AdminRegistrationsView } from './components/views/AdminRegistrationsView';
import { AdminStudentsView } from './components/views/AdminStudentsView';
import { AdminKeuanganView } from './components/views/AdminKeuanganView';
import { AdminERapportView } from './components/views/AdminERapportView';
import { AdminAttendanceView } from './components/views/AdminAttendanceView';
import { AdminFingerprintView } from './components/views/AdminFingerprintView';
import { AdminInvoicesView } from './components/views/AdminInvoicesView';
import { AdminCoachesView } from './components/views/AdminCoachesView';
import { AdminPaymentVerificationsView } from './components/views/AdminPaymentVerificationsView';
import { Coach } from './types/coach';
import { collection, onSnapshot } from 'firebase/firestore';

import { ParentDashboardView } from './components/views/ParentDashboardView';
import { ParentAttendanceView } from './components/views/ParentAttendanceView';
import { ParentPaymentView } from './components/views/ParentPaymentView';
import { ParentPaymentsHistoryView } from './components/views/ParentPaymentsHistoryView';

import { RecordCashModal } from './components/modals/RecordCashModal';
import { FingerprintModal } from './components/modals/FingerprintModal';
import { StudentFormModal } from './components/modals/StudentFormModal';
import { StudentDetailModal } from './components/modals/StudentDetailModal';
import { EditReportModal } from './components/modals/EditReportModal';
import { ReceiptModal } from './components/modals/ReceiptModal';
import { CameraModal } from './components/modals/CameraModal';
import { GenerateInvoiceModal } from './components/modals/GenerateInvoiceModal';
import { CreateScheduleModal } from './components/modals/CreateScheduleModal';
import { StudentBarcodeModal } from './components/modals/StudentBarcodeModal';
import { RegistrationSubmittedModal } from './components/modals/RegistrationSubmittedModal';
import { PaymentSubmitData } from './components/modals/InvoicePaymentModal';
import { generateIdempotentPaymentId, generateManualMutationId } from './utils/financeHelpers';
import { 
  testFirestoreConnection,
  seedInitialFirestoreDataIfEmpty,
  saveStudentToFirestore,
  hydrateStudentWithPii,
  approveStudentRegistration,
  rejectStudentRegistration,
  saveReportToFirestore,
  saveInvoiceToFirestore,
  fetchMonthlyInvoicesByPeriod,
  deleteInvoiceFromFirestore,
  saveAttendanceToFirestore,
  deleteAttendanceFromFirestore,
  saveScheduleToFirestore,
  deleteScheduleFromFirestore,
  subscribeToStudents,
  subscribeToStudentDoc,
  subscribeToReports,
  subscribeToStudentReport,
  subscribeToInvoices,
  subscribeToStudentInvoices,
  subscribeToAttendances,
  subscribeToStudentAttendances,
  subscribeToSchedules,
  saveCashMutationToFirestore,
  deleteCashMutationFromFirestore,
  subscribeToCashMutations,
  subscribeToOperationalCashMutations,
  processInvoicePaymentTransaction,
  cancelInvoicePaymentTransaction,
  CancelPaymentInput,
  CancelPaymentResult,
  wipeDemoDataFromFirestore,
  fetchStudentsDirectly,
  getStudentsCount,
  FirestoreDiagnosticInfo,
  cleanForFirestore,
  peekNextStudentId,
  isClientStudentRegistrationEnabled,
  CLIENT_REGISTRATION_DISABLED_MESSAGE,
  subscribeToPaymentVerificationRequests,
  subscribeToStudentPaymentVerifications,
  approvePaymentVerificationTransaction,
  rejectPaymentVerificationRequest,
  deleteStudentFromFirestore,
  isFirestoreQuotaError,
  db,
  auth,
  resolvedEnv
} from './firebase';
import { signInWithCustomToken } from 'firebase/auth';
import { backendApi } from './services/backendApiAdapter';
import {
  sanitizeStudentsForRole,
  sanitizeStudentForClient,
  sanitizeCoachForClient
} from './utils/piiSanitizer';
import {
  subscribeToBfaAuthState,
  signInWithBfaAdapter,
  signOutBfaAdapter
} from './firebase/authAdapter';
import {
  setBfaQuotaCooldown,
  isBfaQuotaCooldownActive,
  clearBfaQuotaCooldown,
  getBfaQuotaCooldownRemainingMinutes,
  getBfaQuotaLastErrorMessage
} from './utils/quotaHelpers';
import {
  clearAllBfaClientCaches,
  readScopedCache,
  writeScopedCache
} from './utils/sessionCache';

export type AuthState = 'checking' | 'authenticated' | 'unauthenticated';

// Explicit Production Write Allowlist:
// Only official BFA production hostnames ("bfa.my.id" and "www.bfa.my.id") are granted write permission to Cloud Firestore.
// All preview environments (*.run.app), localhost, 127.0.0.1, or other hostnames are strictly READ-ONLY (WRITE_ENABLED = false).
const getIsProductionWriteEnabled = (): boolean => {
  if (typeof window === 'undefined') return false;
  const hostname = window.location.hostname.toLowerCase();

  // Explicit deny checks
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.run.app')) {
    return false;
  }

  // Explicit allowlist: only official BFA production domain
  if (hostname === 'bfa.my.id' || hostname === 'www.bfa.my.id') {
    return true;
  }

  // All other hostnames default to false (read-only)
  return false;
};

const WRITE_ENABLED = getIsProductionWriteEnabled();
const STUDENT_REGISTRATION_ENABLED = isClientStudentRegistrationEnabled();

export default function App() {
  // Authentication session state managed via Firebase Auth Adapter:
  // 'checking' on initial mount, transitioned strictly to 'authenticated' or 'unauthenticated'.
  // localStorage is NEVER treated as proof of authentication to grant database access.
  const [authState, setAuthState] = useState<AuthState>('checking');
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);

  // Default role starts safely as 'admin' until verified by Firebase Auth (H-04: localStorage is NEVER auth proof)
  const [role, setRole] = useState<Role>('admin');
  const [currentRoute, setCurrentRoute] = useState<RouteId>('dashboard');

  // Authenticated post-login sibling summaries returned ONLY after verified Parent auth / switch-student (NEW-M-02)
  const [authParentSiblings, setAuthParentSiblings] = useState<AuthenticatedSiblingSummary[]>([]);

  // Helper untuk membersihkan seluruh state domain in-memory saat logout, switch akun, atau unauthenticated (H-03)
  const clearInMemoryDomainState = () => {
    setStudents([]);
    setInvoices([]);
    setCashMutations([]);
    setAttendances([]);
    setStudentReports({});
    setCoaches([]);
    setPaymentVerificationRequests([]);
    setSchedules(INITIAL_SCHEDULES);
    setAuthParentSiblings([]);
  };

  // Subscribe to Firebase Auth session changes (H-04: FAIL-CLOSED — tanpa pemulihan Parent dari localStorage)
  useEffect(() => {
    let isMounted = true;

    const unsubscribe = subscribeToBfaAuthState((session) => {
      if (!isMounted) return;

      if (session && session.authUser) {
        if (session.authUser.role === 'admin') {
          // 1. Firebase Auth has a verified Admin session
          setCurrentUser(session.authUser);
          setRole('admin');
          setAuthState('authenticated');

          // Hydrate scoped cache ONLY for this verified Admin identity
          const cachedStudents = readScopedCache<Student[]>(session.authUser, 'students');
          if (Array.isArray(cachedStudents) && cachedStudents.length > 0) {
            setStudents(sanitizeStudentsList(cachedStudents).list);
          }
          const cachedInvoices = readScopedCache<Invoice[]>(session.authUser, 'invoices');
          if (Array.isArray(cachedInvoices)) setInvoices(cachedInvoices);
          const cachedMutations = readScopedCache<CashMutation[]>(session.authUser, 'cash_mutations');
          if (Array.isArray(cachedMutations)) setCashMutations(cachedMutations);
          const cachedAtt = readScopedCache<Attendance[]>(session.authUser, 'attendances');
          if (Array.isArray(cachedAtt)) setAttendances(cachedAtt);
          const cachedRep = readScopedCache<Record<string, StudentReport>>(session.authUser, 'student_reports');
          if (cachedRep && typeof cachedRep === 'object') setStudentReports(cachedRep);

          // Ensure currentRoute is restored to an admin route, never stuck in a parent- route
          setCurrentRoute((prev) => {
            if (!prev || prev.startsWith('parent-')) {
              const savedRoute = readScopedCache<RouteId>(session.authUser, 'route');
              if (savedRoute && !savedRoute.startsWith('parent-')) {
                return savedRoute;
              }
              return 'dashboard';
            }
            return prev;
          });
        } else if (session.authUser.role === 'coach') {
          // 1b. Firebase Auth has a verified Coach session (strictly restricted to coach modules, ZERO finance/PII cache)
          const coachAllowedRoutes: RouteId[] = ['students', 'attendance', 'erapport', 'fingerprint'];
          setInvoices([]);
          setCashMutations([]);
          setPaymentVerificationRequests([]);
          setCurrentUser(session.authUser);
          setRole('coach');
          setAuthState('authenticated');

          const cachedCoachStudents = readScopedCache<Student[]>(session.authUser, 'students');
          setStudents(
            Array.isArray(cachedCoachStudents)
              ? sanitizeStudentsForRole(cachedCoachStudents, 'coach')
              : []
          );
          const cachedAtt = readScopedCache<Attendance[]>(session.authUser, 'attendances');
          if (Array.isArray(cachedAtt)) setAttendances(cachedAtt);
          const cachedRep = readScopedCache<Record<string, StudentReport>>(session.authUser, 'student_reports');
          if (cachedRep && typeof cachedRep === 'object') setStudentReports(cachedRep);

          setCurrentRoute((prev) => {
            if (prev && coachAllowedRoutes.includes(prev)) {
              return prev;
            }
            const savedRoute = readScopedCache<RouteId>(session.authUser, 'route');
            if (savedRoute && coachAllowedRoutes.includes(savedRoute)) {
              return savedRoute;
            }
            return 'attendance';
          });
        } else if (session.authUser.role === 'parent') {
          // 2. Firebase Auth has a verified Parent session (Custom Token with claims.role === 'parent')
          setCashMutations([]);
          setCoaches([]);
          setCurrentUser(session.authUser);
          setRole('parent');
          setAuthState('authenticated');

          const cachedParentStudents = readScopedCache<Student[]>(session.authUser, 'students');
          if (Array.isArray(cachedParentStudents)) setStudents(cachedParentStudents);
          const cachedParentInvoices = readScopedCache<Invoice[]>(session.authUser, 'invoices');
          if (Array.isArray(cachedParentInvoices)) setInvoices(cachedParentInvoices);
          const cachedAtt = readScopedCache<Attendance[]>(session.authUser, 'attendances');
          if (Array.isArray(cachedAtt)) setAttendances(cachedAtt);
          const cachedRep = readScopedCache<Record<string, StudentReport>>(session.authUser, 'student_reports');
          if (cachedRep && typeof cachedRep === 'object') setStudentReports(cachedRep);

          setCurrentRoute((prev) => (prev && prev.startsWith('parent-') ? prev : 'parent-dashboard'));
        }
      } else {
        // 3. H-04 FAIL-CLOSED: Tanpa sesi Firebase Auth aktif, JANGAN pernah memulihkan sesi dari localStorage.
        // Bersihkan seluruh cache domain & state in-memory agar tidak ada data tersisa pada perangkat bersama.
        setCurrentUser(null);
        setRole('admin');
        setAuthState('unauthenticated');
        clearAllBfaClientCaches();
        clearInMemoryDomainState();
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  // Application Data States (H-03: dimulai kosong sebelum autentikasi terverifikasi; cache hanya dimuat per role+identitas)
  const [students, setStudents] = useState<Student[]>([]);

  // Least-privilege student projection for views & modals (Coach never receives student PII)
  const visibleStudents = useMemo(
    () => (role === 'coach' ? sanitizeStudentsForRole(students, 'coach') : students),
    [students, role]
  );

  // Find active student strictly matching current verified parent session
  const activeParentStudent = useMemo(() => {
    if (!currentUser || currentUser.role !== 'parent') return null;

    // 1. Strict exact match by studentId (case-insensitive & whitespace-trimmed)
    if (currentUser.studentId) {
      const cleanId = currentUser.studentId.trim().toUpperCase();
      const foundById = students.find((s) => s.id && s.id.trim().toUpperCase() === cleanId);
      if (foundById) {
        return foundById;
      }
    }

    // 2. Strict exact match by verified parent phone number
    if (currentUser.emailOrPhone && isValidIndonesianMobile(currentUser.emailOrPhone)) {
      const matchingByPhone = students.filter((s) => isExactPhoneMatch(s.phone, currentUser.emailOrPhone));
      if (matchingByPhone.length === 1) {
        return matchingByPhone[0];
      }
      if (matchingByPhone.length > 1) {
        if (currentUser.studentId) {
          const cleanId = currentUser.studentId.trim().toUpperCase();
          const byId = matchingByPhone.find((s) => s.id && s.id.trim().toUpperCase() === cleanId);
          if (byId) return byId;
        }
        if (currentUser.studentName) {
          const cleanName = currentUser.studentName.trim().toLowerCase();
          const byName = matchingByPhone.find((s) => s.name.trim().toLowerCase() === cleanName);
          if (byName) return byName;
        }
        return matchingByPhone[0];
      }
    }

    // NEVER fallback to students[0] or another arbitrary student!
    return null;
  }, [currentUser, students]);

  // List of all verified sibling students for the authenticated Parent session (NEW-M-02)
  const parentSiblings = useMemo<Student[]>(() => {
    if (!currentUser || currentUser.role !== 'parent') return [];

    const byId = new Map<string, Student>();
    const activePhone = activeParentStudent?.phone || currentUser.emailOrPhone || '';

    // 1. Include hydrated student docs sharing the same verified parent phone
    if (activePhone && isValidIndonesianMobile(activePhone)) {
      for (const s of students) {
        if (s.id && isExactPhoneMatch(s.phone, activePhone)) {
          byId.set(s.id.trim().toUpperCase(), s);
        }
      }
    } else if (activeParentStudent?.id) {
      byId.set(activeParentStudent.id.trim().toUpperCase(), activeParentStudent);
    }

    // 2. Merge authenticated sibling summaries from /api/auth/login-parent or /api/parent/switch-student
    for (const sib of authParentSiblings) {
      const key = String(sib.id || '').trim().toUpperCase();
      if (!key || byId.has(key)) continue;
      byId.set(key, {
        id: sib.id,
        name: sib.name,
        classGroupId: sib.classGroupId,
        gender: 'L',
        position: '',
        parentName: activeParentStudent?.parentName || currentUser.name,
        phone: activePhone,
        status: 'Aktif',
        avatar: '',
        birthPlace: '',
        birthDate: '',
        joinedDate: '',
        jerseyNumber: 0,
        documents: {},
        registrationStatus: 'DISETUJUI',
      });
    }

    return Array.from(byId.values());
  }, [currentUser, activeParentStudent, students, authParentSiblings]);

  const [cashMutations, setCashMutations] = useState<CashMutation[]>([]);

  const [schedules, setSchedules] = useState<TrainingSchedule[]>(INITIAL_SCHEDULES);

  useEffect(() => {
    if (authState === 'authenticated' && currentUser) {
      writeScopedCache(currentUser, 'training_schedules', schedules);
    }
  }, [schedules, authState, currentUser]);

  // Auto-refresh tick every 60 seconds to update live schedule statuses without page reload
  const [, setStatusTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setStatusTick(t => t + 1), 60000);
    return () => clearInterval(timer);
  }, []);

  const [invoices, setInvoices] = useState<Invoice[]>([]);

  const [attendances, setAttendances] = useState<Attendance[]>([]);

  // Per-student E-Rapport reports (H-03: dimulai kosong sebelum autentikasi; dimuat per sesi terverifikasi)
  const [studentReports, setStudentReports] = useState<Record<string, StudentReport>>({});

  const [registeredStudentId, setRegisteredStudentId] = useState<string>('');

  // Coaches state (dimuat setelah autentikasi sesuai peran: Admin via /api/admin/coaches, Coach via /api/coach/coaches)
  const [coaches, setCoaches] = useState<Coach[]>([]);

  // H-03: Persistensi cache HANYA setelah autentikasi aktif dengan kunci terisolasi per role + identitas
  useEffect(() => {
    if (authState !== 'authenticated' || !currentUser || students.length === 0) return;
    const studentsToPersist =
      currentUser.role === 'coach'
        ? sanitizeStudentsForRole(students, 'coach')
        : students;
    writeScopedCache(currentUser, 'students', studentsToPersist);
  }, [students, authState, currentUser]);

  useEffect(() => {
    if (authState !== 'authenticated' || !currentUser || currentUser.role !== 'admin') return;
    writeScopedCache(currentUser, 'cash_mutations', cashMutations);
  }, [cashMutations, authState, currentUser]);

  useEffect(() => {
    if (authState !== 'authenticated' || !currentUser || currentUser.role === 'coach') return;
    writeScopedCache(currentUser, 'invoices', invoices);
  }, [invoices, authState, currentUser]);

  useEffect(() => {
    if (authState !== 'authenticated' || !currentUser) return;
    writeScopedCache(currentUser, 'attendances', attendances);
  }, [attendances, authState, currentUser]);

  useEffect(() => {
    if (authState !== 'authenticated' || !currentUser) return;
    writeScopedCache(currentUser, 'student_reports', studentReports);
  }, [studentReports, authState, currentUser]);

  // Cloud synchronization status & diagnostics (safe, without secrets)
  const [cloudSyncStatus, setCloudSyncStatus] = useState<{
    status: 'connecting' | 'connected' | 'error' | 'offline';
    source: 'server' | 'cache' | 'local_fallback';
    docCount: number;
    expectedCount: number;
    lastSynced: string | null;
    isQuotaExhausted: boolean;
    isPartialCache: boolean;
    errorMessage: string | null;
  }>(() => {
    const quotaActive = isBfaQuotaCooldownActive();
    const quotaMsg = quotaActive ? getBfaQuotaLastErrorMessage() : null;
    return {
      status: quotaActive ? 'error' : 'connecting',
      source: quotaActive ? 'local_fallback' : 'server',
      docCount: 0,
      expectedCount: 24,
      lastSynced: null,
      isQuotaExhausted: quotaActive,
      isPartialCache: false,
      errorMessage: quotaMsg || (quotaActive ? 'Batas kuota harian Cloud Firestore terlampaui. Menampilkan data dari cache lokal (cooldown aktif).' : null),
    };
  });

  // Real-time synchronization for Students with online Firebase Firestore
  // Tahap 1: Dibatasi ketat per role (Admin memuat daftar lengkap, Parent memuat single doc anak, Tamu tidak memuat listener)
  useEffect(() => {
    let unsubStudents: (() => void) | undefined;

    // Strict Auth Guard: Never trigger Firestore queries or listeners until Firebase Auth session is verified
    if (authState !== 'authenticated' || !currentUser) {
      return;
    }

    // Quota Cooldown Guard: Jangan pasang listener server jika cooldown masih aktif pasca-reload
    if (isBfaQuotaCooldownActive()) {
      const remaining = getBfaQuotaCooldownRemainingMinutes();
      const cachedMsg = getBfaQuotaLastErrorMessage() || 'Batas kuota harian Cloud Firestore terlampaui. Menampilkan data dari cache lokal (cooldown aktif).';
      setCloudSyncStatus((prev) => ({
        ...prev,
        status: 'error',
        source: prev.docCount > 0 ? 'cache' : 'local_fallback',
        isQuotaExhausted: true,
        errorMessage: remaining > 0 ? `${cachedMsg} (Jeda ${remaining} menit)` : cachedMsg,
      }));
      return;
    }

    if (currentUser?.role === 'admin') {
      // Admin: Query hitungan siswa via aggregation & pasang listener real-time daftar siswa + hidrasi /private/pii
      getStudentsCount().then((count) => {
        if (typeof count === 'number' && count > 0) {
          setCloudSyncStatus((prev) => ({
            ...prev,
            expectedCount: count,
            isPartialCache: students.length < count && prev.isPartialCache,
          }));
        }
      });

      unsubStudents = subscribeToStudents(
        async (cloudStudents, meta) => {
          if (cloudStudents && cloudStudents.length > 0) {
            const { list: sanitizedBase } = sanitizeStudentsList(cloudStudents);
            // Hydrate isolated PII subdocuments for newly created/updated students whose root doc has no PII
            const hydrated = await Promise.all(
              sanitizedBase.map((st) =>
                !st.phone && !st.birthDate ? hydrateStudentWithPii(st) : Promise.resolve(st)
              )
            );
            setStudents(hydrated);
            const isPartial = hydrated.length < 24;
            if (!meta.fromCache) {
              clearBfaQuotaCooldown();
            }
            setCloudSyncStatus((prev) => ({
              status: meta.fromCache ? 'connecting' : 'connected',
              source: meta.fromCache ? 'cache' : 'server',
              docCount: hydrated.length,
              expectedCount: prev.expectedCount || Math.max(hydrated.length, 24),
              lastSynced: meta.timestamp,
              isQuotaExhausted: false,
              isPartialCache: isPartial,
              errorMessage: null,
            }));
          } else if (cloudStudents && cloudStudents.length === 0) {
            if (!meta.fromCache) {
              clearBfaQuotaCooldown();
            }
            setCloudSyncStatus((prev) => ({
              ...prev,
              status: meta.fromCache ? 'connecting' : 'connected',
              source: meta.fromCache ? 'cache' : 'server',
              lastSynced: meta.timestamp,
              errorMessage: null,
            }));
          }
        },
        (err, isQuota) => {
          setCloudSyncStatus((prev) => {
            let userFriendlyMsg: string;
            if (isQuota) {
              if (prev.isPartialCache) {
                userFriendlyMsg = 'Batas kuota harian Cloud Firestore (free tier read) terlampaui (resource-exhausted). Perangkat ini memuat data siswa dari cache peramban lokal. Database Cloud di Firebase tetap aman.';
              } else if (prev.docCount >= 20) {
                userFriendlyMsg = 'Batas kuota harian Cloud Firestore terlampaui (resource-exhausted). Menampilkan siswa dari cache lokal terverifikasi. Data di Firebase tetap aman.';
              } else {
                userFriendlyMsg = 'Batas kuota harian Cloud Firestore terlampaui (resource-exhausted). Menampilkan cache lokal aman.';
              }
              setBfaQuotaCooldown(userFriendlyMsg);
            } else {
              userFriendlyMsg = err?.message || 'Gagal tersambung ke database Firestore';
            }

            return {
              ...prev,
              status: 'error',
              source: prev.docCount > 0 ? 'cache' : 'local_fallback',
              isQuotaExhausted: isQuota,
              errorMessage: userFriendlyMsg,
            };
          });
        }
      );
    } else if (currentUser?.role === 'coach') {
      // H-01: Coach TIDAK membaca koleksi root /students secara langsung di Firestore;
      // memuat proyeksi operasional aman (ZERO PII) melalui Trusted Backend GET /api/coach/students.
      let cancelled = false;
      (async () => {
        try {
          const token = await auth.currentUser?.getIdToken();
          if (!token || cancelled) return;
          const res = await backendApi.getCoachStudents(token);
          if (cancelled) return;
          const rawList = Array.isArray(res?.students) ? (res.students as Student[]) : [];
          const sanitized = sanitizeStudentsForRole(rawList, 'coach');
          setStudents(sanitized);
          setCloudSyncStatus((prev) => ({
            ...prev,
            status: 'connected',
            source: 'server',
            docCount: sanitized.length,
            expectedCount: Math.max(sanitized.length, prev.expectedCount || 24),
            lastSynced: new Date().toLocaleTimeString('id-ID'),
            isQuotaExhausted: false,
            isPartialCache: false,
            errorMessage: null,
          }));
        } catch (err: any) {
          if (cancelled) return;
          console.warn('[Coach Safe Roster] Gagal memuat daftar operasional siswa:', err?.message || err);
          setCloudSyncStatus((prev) => ({
            ...prev,
            status: 'error',
            errorMessage: err?.message || 'Gagal memuat daftar operasional siswa dari server.',
          }));
        }
      })();
      unsubStudents = () => {
        cancelled = true;
      };
    } else if (currentUser?.role === 'parent' && currentUser.studentId) {
      // Parent: Hanya memantau 1 dokumen anak resmi (+ hidrasi /private/pii pemilik)
      const cleanStudentId = currentUser.studentId.trim();
      unsubStudents = subscribeToStudentDoc(
        cleanStudentId,
        async (childDoc, meta) => {
          if (childDoc) {
            const hydratedChild =
              !childDoc.phone && !childDoc.birthDate ? await hydrateStudentWithPii(childDoc) : childDoc;
            if (!meta.fromCache) {
              clearBfaQuotaCooldown();
            }
            setStudents((prev) => {
              const exists = prev.some((s) => s.id === hydratedChild.id);
              return exists
                ? prev.map((s) => (s.id === hydratedChild.id ? hydratedChild : s))
                : [...prev, hydratedChild];
            });
            setCloudSyncStatus((prev) => ({
              ...prev,
              status: meta.fromCache ? 'connecting' : 'connected',
              source: meta.fromCache ? 'cache' : 'server',
              docCount: 1,
              lastSynced: meta.timestamp,
              isQuotaExhausted: false,
              errorMessage: null,
            }));
          }
        },
        (err, isQuota) => {
          if (isQuota) {
            const parentMsg = 'Batas kuota harian Cloud Firestore terlampaui. Menampilkan profil anak dari cache lokal.';
            setBfaQuotaCooldown(parentMsg);
            setCloudSyncStatus((prev) => ({
              ...prev,
              status: 'error',
              source: 'cache',
              isQuotaExhausted: true,
              errorMessage: parentMsg,
            }));
          }
        }
      );
    }

    return () => {
      if (unsubStudents) unsubStudents();
    };
  }, [authState, currentUser, currentUser?.role, currentUser?.studentId]);

  // Tahap 2: Stabilkan rute invoice untuk mencegah siklus unmount/remount saat navigasi tab admin
  const isAdminInvoiceRoute = currentUser?.role === 'admin' && ['dashboard', 'keuangan', 'invoices', 'payment-verifications'].includes(currentRoute);
  const isParentInvoiceRoute = role === 'parent' && ['parent-dashboard', 'parent-payment', 'parent-payments', 'parent-attendance'].includes(currentRoute);

  useEffect(() => {
    let unsub: (() => void) | undefined;

    // Strict Auth Guard: Never trigger Firestore queries or listeners until Firebase Auth session is verified
    if (authState !== 'authenticated' || !currentUser) {
      return;
    }

    if (isAdminInvoiceRoute) {
      unsub = subscribeToInvoices(
        (cloudInvoices) => {
          if (cloudInvoices) {
            setInvoices(cloudInvoices);
          }
        },
        (err) => {
          if (isFirestoreQuotaError(err)) {
            setBfaQuotaCooldown('Batas kuota harian Cloud Firestore terlampaui saat memuat data tagihan.');
          }
        },
        50
      );
    } else if (isParentInvoiceRoute && activeParentStudent?.id) {
      unsub = subscribeToStudentInvoices(
        activeParentStudent.id,
        (childInvoices) => {
          if (childInvoices) {
            setInvoices(childInvoices);
          }
        },
        (err) => {
          if (isFirestoreQuotaError(err)) {
            setBfaQuotaCooldown('Batas kuota harian Cloud Firestore terlampaui saat memuat data tagihan.');
          }
        }
      );
    }

    return () => {
      if (unsub) unsub();
    };
  }, [authState, currentUser, isAdminInvoiceRoute, isParentInvoiceRoute, activeParentStudent?.id]);

  // Lifecycle-scoped listener for Cash Mutations: Active only when viewing dashboard route (AdminKeuanganView manages its own scoped listener & pagination)
  useEffect(() => {
    let unsub: (() => void) | undefined;

    // Strict Auth Guard: Never trigger Firestore queries or listeners until Firebase Auth session is verified
    if (authState !== 'authenticated' || !currentUser) {
      return;
    }

    if (currentUser?.role === 'admin' && currentRoute === 'dashboard') {
      unsub = subscribeToCashMutations((cloudMutations) => {
        if (cloudMutations) {
          setCashMutations(cloudMutations);
        }
      }, undefined, 50);
    }

    return () => {
      if (unsub) unsub();
    };
  }, [authState, currentUser, currentUser?.role, currentRoute]);

  // Tahap 2: Stabilkan rute absensi untuk mencegah remount berulang antara dashboard dan absensi
  const isAdminAttendanceRoute =
    (currentUser?.role === 'admin' && ['dashboard', 'attendance', 'erapport', 'fingerprint'].includes(currentRoute)) ||
    (currentUser?.role === 'coach' && ['attendance', 'erapport', 'fingerprint'].includes(currentRoute));
  const isParentAttendanceRoute = role === 'parent' && ['parent-dashboard', 'parent-attendance', 'parent-report'].includes(currentRoute);

  useEffect(() => {
    let unsub: (() => void) | undefined;

    // Strict Auth Guard: Never trigger Firestore queries or listeners until Firebase Auth session is verified
    if (authState !== 'authenticated' || !currentUser) {
      return;
    }

    if (isAdminAttendanceRoute) {
      const attendanceLimit = currentRoute === 'dashboard' ? 40 : 150;
      unsub = subscribeToAttendances(
        (cloudAttendances) => {
          if (cloudAttendances) {
            const realAttendances = cloudAttendances.filter(
              (att) => !att.date?.startsWith('2026-09') && !att.id?.startsWith('ATT-202609')
            );
            setAttendances(realAttendances);
          }
        },
        (err) => {
          if (isFirestoreQuotaError(err)) {
            setBfaQuotaCooldown('Batas kuota harian Cloud Firestore terlampaui saat memuat absensi.');
          }
        },
        attendanceLimit
      );
    } else if (isParentAttendanceRoute && activeParentStudent?.id) {
      unsub = subscribeToStudentAttendances(
        activeParentStudent.id,
        (childAttendances) => {
          if (childAttendances) {
            setAttendances(childAttendances);
          }
        },
        (err) => {
          if (isFirestoreQuotaError(err)) {
            setBfaQuotaCooldown('Batas kuota harian Cloud Firestore terlampaui saat memuat absensi.');
          }
        }
      );
    }

    return () => {
      if (unsub) unsub();
    };
  }, [authState, currentUser, isAdminAttendanceRoute, isParentAttendanceRoute, activeParentStudent?.id, currentRoute === 'dashboard']);

  // Lifecycle-scoped listener for Student Reports: Active only when viewing E-Rapport routes
  useEffect(() => {
    let unsub: (() => void) | undefined;

    // Strict Auth Guard: Never trigger Firestore queries or listeners until Firebase Auth session is verified
    if (authState !== 'authenticated' || !currentUser) {
      return;
    }

    if ((role === 'admin' || role === 'coach') && currentRoute === 'erapport') {
      unsub = subscribeToReports((cloudReports) => {
        if (cloudReports && Object.keys(cloudReports).length > 0) {
          const sanitized: Record<string, StudentReport> = {};
          for (const [id, rep] of Object.entries(cloudReports)) {
            if (rep.evaluationDate === '2026-09-25' || rep.coachNotes?.includes('first touch')) {
              sanitized[id] = createDefaultReport(id);
            } else {
              sanitized[id] = rep;
            }
          }
          setStudentReports((prev) => ({ ...prev, ...sanitized }));
        }
      });
    } else if (role === 'parent' && currentRoute === 'parent-report' && activeParentStudent?.id) {
      unsub = subscribeToStudentReport(activeParentStudent.id, (childReport) => {
        if (childReport) {
          setStudentReports((prev) => ({ ...prev, [activeParentStudent.id]: childReport }));
        }
      });
    }

    return () => {
      if (unsub) unsub();
    };
  }, [authState, currentUser, role, currentRoute, activeParentStudent?.id]);

  // Payment Verification Requests State & Scoped Real-time Subscription (Limit 50, scoped to financial screens)
  const [paymentVerificationRequests, setPaymentVerificationRequests] = useState<PaymentVerificationRequest[]>([]);

  const isAdminVerificationRoute = currentUser?.role === 'admin' && ['dashboard', 'invoices', 'payment-verifications', 'keuangan'].includes(currentRoute);
  const isParentVerificationRoute = role === 'parent' && ['parent-dashboard', 'parent-payment', 'parent-payments'].includes(currentRoute);

  useEffect(() => {
    let unsub: (() => void) | undefined;

    // Strict Auth Guard: Never trigger Firestore queries or listeners until Firebase Auth session is verified
    if (authState !== 'authenticated' || !currentUser) {
      return;
    }

    if (isAdminVerificationRoute) {
      unsub = subscribeToPaymentVerificationRequests(
        (reqs) => {
          if (reqs) {
            setPaymentVerificationRequests(reqs);
          }
        },
        (err) => {
          if (isFirestoreQuotaError(err)) {
            setBfaQuotaCooldown('Batas kuota harian Cloud Firestore terlampaui saat memuat verifikasi pembayaran.');
          }
        },
        50
      );
    } else if (isParentVerificationRoute && activeParentStudent?.id) {
      unsub = subscribeToStudentPaymentVerifications(
        activeParentStudent.id,
        (reqs) => {
          if (reqs) {
            setPaymentVerificationRequests(reqs);
          }
        },
        (err) => {
          if (isFirestoreQuotaError(err)) {
            setBfaQuotaCooldown('Batas kuota harian Cloud Firestore terlampaui saat memuat verifikasi pembayaran.');
          }
        }
      );
    }

    return () => {
      if (unsub) unsub();
    };
  }, [authState, currentUser, isAdminVerificationRoute, isParentVerificationRoute, activeParentStudent?.id]);

  const pendingPaymentVerificationsCount = useMemo(() => {
    return paymentVerificationRequests.filter((r) => r.status === 'MENUNGGU_VERIFIKASI').length;
  }, [paymentVerificationRequests]);

  const handleApprovePaymentVerification = async (requestId: string, staffName?: string, note?: string) => {
    const updatedReq = await approvePaymentVerificationTransaction({
      requestId,
      staffName: staffName || currentUser?.name || 'Admin BFA',
      note,
    });
    setPaymentVerificationRequests((prev) =>
      prev.map((r) => (r.id === requestId ? updatedReq : r))
    );
  };

  const handleRejectPaymentVerification = async (requestId: string, reason: string, staffName?: string) => {
    await rejectPaymentVerificationRequest({
      requestId,
      reason,
      staffName: staffName || currentUser?.name || 'Admin BFA',
    });
    setPaymentVerificationRequests((prev) =>
      prev.map((r) =>
        r.id === requestId
          ? {
              ...r,
              status: 'DITOLAK',
              rejectionReason: reason,
              verifiedAt: new Date().toISOString(),
              verifiedBy: staffName || currentUser?.name || 'Admin BFA',
            }
          : r
      )
    );
  };

  // Auto-heal local state if any student record in memory has an empty ID (local only, never overwrite Firebase)
  useEffect(() => {
    if (students.length > 0) {
      const { list, changed } = sanitizeStudentsList(students);
      if (changed) {
        setStudents(list);
      }
    }
  }, [students]);

  // Toast Notification System
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const showToast = (message: string, type: 'success' | 'warning' | 'info' | 'error' = 'success') => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3500);
  };

  const handleDismissToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  const lastSyncAttemptRef = useRef<number>(0);

  // Manual cloud re-synchronization with diagnostic reporting & cooldown safety
  const handleManualSyncCloud = async () => {
    if (isBfaQuotaCooldownActive() || cloudSyncStatus.isQuotaExhausted) {
      const remainingMinutes = getBfaQuotaCooldownRemainingMinutes();
      const cooldownMsg = remainingMinutes > 0
        ? `Batas kuota harian Cloud Firestore (free tier) sedang terlampaui. Masa jeda aman aktif (~${remainingMinutes} menit lagi). Data aman dimuat dari cache lokal.`
        : 'Batas kuota harian Cloud Firestore (free tier) sedang terlampaui. Data aman dimuat dari cache lokal tanpa membebani server.';
      showToast(cooldownMsg, 'info');
      return;
    }

    const now = Date.now();
    const elapsed = now - lastSyncAttemptRef.current;
    if (elapsed < 30000) {
      const waitSec = Math.ceil((30000 - elapsed) / 1000);
      showToast(`Mohon tunggu ${waitSec} detik sebelum mencoba sinkronisasi ulang untuk menjaga kuota Firestore.`, 'warning');
      return;
    }

    lastSyncAttemptRef.current = now;
    setCloudSyncStatus((prev) => ({ ...prev, status: 'connecting', errorMessage: null }));
    showToast('Menghubungi cloud server untuk sinkronisasi data siswa...', 'info');

    if (currentUser?.role === 'coach') {
      try {
        const token = await auth.currentUser?.getIdToken();
        if (!token) {
          showToast('Sesi Firebase Auth tidak aktif. Silakan login ulang.', 'error');
          return;
        }
        const res = await backendApi.getCoachStudents(token);
        const sanitized = sanitizeStudentsForRole(Array.isArray(res?.students) ? res.students : [], 'coach');
        setStudents(sanitized);
        setCloudSyncStatus({
          status: 'connected',
          source: 'server',
          docCount: sanitized.length,
          expectedCount: Math.max(sanitized.length, 24),
          lastSynced: new Date().toLocaleTimeString('id-ID'),
          isQuotaExhausted: false,
          isPartialCache: false,
          errorMessage: null,
        });
        showToast(`✓ Sinkronisasi Operasional Berhasil! ${sanitized.length} data siswa aktif termuat.`, 'success');
      } catch (err: any) {
        showToast(err?.message || 'Gagal sinkronisasi daftar operasional siswa.', 'error');
      }
      return;
    }

    const { students: freshStudents, meta, error, isQuotaExhausted } = await fetchStudentsDirectly();
    if (error || !freshStudents || freshStudents.length === 0) {
      let friendlyMsg = error || 'Tidak ada dokumen diterima dari server';
      if (isQuotaExhausted) {
        friendlyMsg = cloudSyncStatus.isPartialCache
          ? 'Batas kuota harian Cloud Firestore (free tier) masih terlampaui (resource-exhausted). Perangkat ini masih memuat 10 data awal. Database Cloud Firebase tetap aman berisi 24 siswa.'
          : 'Batas kuota harian Cloud Firestore (free tier) masih terlampaui (resource-exhausted). Menampilkan 24 siswa dari cache lokal terverifikasi.';
        // Set cooldown hanya ketika teridentifikasi RESOURCE_EXHAUSTED
        setBfaQuotaCooldown(friendlyMsg);
      }
      setCloudSyncStatus((prev) => ({
        ...prev,
        status: 'error',
        isQuotaExhausted: !!isQuotaExhausted,
        errorMessage: friendlyMsg,
      }));
      showToast(isQuotaExhausted ? 'Batas Kuota Cloud (resource-exhausted)' : friendlyMsg, 'error');
    } else {
      // Sukses terhubung ke server: bersihkan cooldown flag
      clearBfaQuotaCooldown();
      const { list: sanitizedBase } = sanitizeStudentsList(freshStudents);
      const hydrated = await Promise.all(
        sanitizedBase.map((st) =>
          !st.phone && !st.birthDate ? hydrateStudentWithPii(st) : Promise.resolve(st)
        )
      );
      setStudents(hydrated);
      const isPartial = hydrated.length < 24;
      setCloudSyncStatus({
        status: 'connected',
        source: meta.source,
        docCount: hydrated.length,
        expectedCount: 24,
        lastSynced: meta.timestamp,
        isQuotaExhausted: false,
        isPartialCache: isPartial,
        errorMessage: null,
      });
      showToast(`✓ Sinkronisasi Cloud Berhasil! ${hydrated.length} data siswa aktif termuat.`, 'success');
    }
  };

  // Auth Handlers
  const handleLogin = async (
    user: AuthUser,
    password?: string,
    siblings?: AuthenticatedSiblingSummary[]
  ) => {
    // Strict registration verification for parent portal access
    if (user.role === 'parent' && user.studentId) {
      const targetStudent = students.find((s) => s.id === user.studentId);
      if (targetStudent) {
        if (targetStudent.registrationStatus === 'MENUNGGU_VERIFIKASI') {
          showToast('Pendaftaran Anda sedang menunggu verifikasi Admin BFA.', 'warning');
          return;
        }
        if (targetStudent.registrationStatus === 'DITOLAK') {
          showToast('Pendaftaran Anda belum disetujui. Silakan hubungi Admin BFA.', 'error');
          return;
        }
      }
    }

    // Authenticate through Firebase Auth Adapter when in emulator mode with provided password
    if (resolvedEnv.isEmulator && password) {
      try {
        const session = await signInWithBfaAdapter({
          identifier: user.studentId || user.emailOrPhone,
          password,
          role: user.role,
          studentId: user.studentId,
          studentName: user.studentName,
          staffName: user.name,
        });

        // Clear any temporary edit/detail/report states & domain states from previous accounts
        clearAllBfaClientCaches();
        clearInMemoryDomainState();
        setStudentToEdit(null);
        setStudentForDetail(null);
        setEditingReportStudent(null);
        setInvoiceForReceipt(null);
        setCapturedCameraData(null);

        if (user.role === 'parent' && Array.isArray(siblings) && siblings.length > 0) {
          setAuthParentSiblings(siblings);
        }

        setCurrentUser(session.authUser);
        setRole(session.authUser.role);
        setAuthState('authenticated');
        const nextRoute: RouteId =
          session.authUser.role === 'admin'
            ? 'dashboard'
            : session.authUser.role === 'coach'
              ? 'attendance'
              : 'parent-dashboard';
        setCurrentRoute(nextRoute);
        writeScopedCache(session.authUser, 'route', nextRoute);
        return;
      } catch (err: any) {
        console.error('[Auth Adapter] Sign-in failed:', err);
        showToast(`Gagal login via Firebase Auth: ${err?.message || 'Kredensial tidak valid'}`, 'error');
        return;
      }
    }

    // H-04 FAIL-CLOSED: Login non-emulator WAJIB memiliki sesi Firebase Auth aktif (auth.currentUser)
    if (!auth.currentUser) {
      showToast('Autentikasi ditolak: Sesi Firebase Auth resmi tidak aktif. Silakan login kembali.', 'error');
      setCurrentUser(null);
      setAuthState('unauthenticated');
      clearAllBfaClientCaches();
      clearInMemoryDomainState();
      return;
    }

    // Bersihkan cache akun sebelumnya sebelum mengaktifkan akun baru (H-03)
    clearAllBfaClientCaches();
    clearInMemoryDomainState();
    setStudentToEdit(null);
    setStudentForDetail(null);
    setEditingReportStudent(null);
    setInvoiceForReceipt(null);
    setCapturedCameraData(null);

    if (user.role === 'parent' && Array.isArray(siblings) && siblings.length > 0) {
      setAuthParentSiblings(siblings);
    }

    setCurrentUser(user);
    setRole(user.role);
    setAuthState('authenticated');
    const nextRoute: RouteId =
      user.role === 'admin'
        ? 'dashboard'
        : user.role === 'coach'
          ? 'attendance'
          : 'parent-dashboard';
    setCurrentRoute(nextRoute);
    writeScopedCache(user, 'route', nextRoute);
  };

  // Realtime Session Authorization Guard:
  // If an active session belongs to a student whose registration is pending or rejected,
  // immediately revoke the session and purge all caches.
  useEffect(() => {
    if (currentUser?.role === 'parent' && currentUser.studentId && students.length > 0) {
      const st = students.find((s) => s.id === currentUser.studentId);
      if (st) {
        if (st.registrationStatus === 'MENUNGGU_VERIFIKASI') {
          setCurrentUser(null);
          setAuthState('unauthenticated');
          clearAllBfaClientCaches();
          clearInMemoryDomainState();
          signOutBfaAdapter().catch(() => {});
          showToast('Pendaftaran Anda sedang menunggu verifikasi Admin BFA.', 'warning');
        } else if (st.registrationStatus === 'DITOLAK') {
          setCurrentUser(null);
          setAuthState('unauthenticated');
          clearAllBfaClientCaches();
          clearInMemoryDomainState();
          signOutBfaAdapter().catch(() => {});
          showToast('Pendaftaran Anda belum disetujui. Silakan hubungi Admin BFA.', 'error');
        }
      }
    }
  }, [students, currentUser]);

  // Logout is the only official way to switch account / role as requested (H-03: purge ALL caches & states)
  const handleLogout = async () => {
    try {
      await signOutBfaAdapter();
    } catch (e) {
      console.warn('[Auth Adapter] Sign out notice:', e);
    }
    clearAllBfaClientCaches();
    clearInMemoryDomainState();
    setCurrentUser(null);
    setAuthState('unauthenticated');
    setRole('admin');
    setRegisteredStudentId('');
    setStudentToEdit(null);
    setStudentForDetail(null);
    setEditingReportStudent(null);
    setInvoiceForReceipt(null);
    setCapturedCameraData(null);
    showToast('Anda telah keluar dari sesi BFA HUB. Silakan login kembali.', 'info');
  };

  const handleNavigate = (route: RouteId) => {
    // Route guard: akun orang tua tidak diizinkan membuka modul manajemen admin/pelatih
    if (currentUser?.role === 'parent' && !route.startsWith('parent-')) {
      setCurrentRoute('parent-dashboard');
      showToast('Akses ditolak: Portal Orang Tua tidak memiliki izin membuka modul manajemen admin.', 'warning');
      return;
    }
    // Route guard: akun pelatih dibatasi hanya ke modul siswa (read-only), absensi, e-rapport, & fingerprint
    if (currentUser?.role === 'coach') {
      const coachAllowedRoutes: RouteId[] = ['students', 'attendance', 'erapport', 'fingerprint'];
      if (!coachAllowedRoutes.includes(route)) {
        setCurrentRoute('attendance');
        showToast('Akses terbatas: Pelatih hanya dapat mengakses modul Absensi, Data Siswa (lihat), E-Rapport, dan Fingerprint.', 'warning');
        return;
      }
    }
    // Route guard: akun admin tidak diarahkan ke rute parent kecuali melalui simulasi eksplisit
    if (currentUser?.role === 'admin' && route.startsWith('parent-')) {
      setCurrentRoute('dashboard');
      return;
    }
    setCurrentRoute(route);
    if (currentUser) {
      writeScopedCache(currentUser, 'route', route);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Modal Control States
  const [isRecordCashOpen, setIsRecordCashOpen] = useState(false);
  const [isFingerprintOpen, setIsFingerprintOpen] = useState(false);
  const [isStudentFormOpen, setIsStudentFormOpen] = useState(false);
  const [studentToEdit, setStudentToEdit] = useState<Student | null>(null);
  const [isStudentDetailOpen, setIsStudentDetailOpen] = useState(false);
  const [studentForDetail, setStudentForDetail] = useState<Student | null>(null);
  
  // Edit Report Modal States
  const [isEditReportOpen, setIsEditReportOpen] = useState(false);
  const [editingReportStudent, setEditingReportStudent] = useState<Student | null>(null);
  const [editingReportIndicators, setEditingReportIndicators] = useState<SkillIndicator[]>([]);
  const [editingReportNotes, setEditingReportNotes] = useState<string>('');

  const [isReceiptOpen, setIsReceiptOpen] = useState(false);
  const [invoiceForReceipt, setInvoiceForReceipt] = useState<Invoice | null>(null);
  const [isGenerateInvoiceModalOpen, setIsGenerateInvoiceModalOpen] = useState(false);
  const [isCreateScheduleOpen, setIsCreateScheduleOpen] = useState(false);
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [cameraTarget, setCameraTarget] = useState<'photo' | 'kk' | 'akte' | 'kia' | 'ijazah' | null>(null);
  const [capturedCameraData, setCapturedCameraData] = useState<{
    dataUrl: string;
    target: 'photo' | 'kk' | 'akte' | 'kia' | 'ijazah';
    timestamp: number;
  } | null>(null);
  const [newlyRegisteredStudent, setNewlyRegisteredStudent] = useState<Student | null>(null);
  const [isNewStudentBarcodeOpen, setIsNewStudentBarcodeOpen] = useState(false);
  const [isRegistrationSubmittedOpen, setIsRegistrationSubmittedOpen] = useState(false);
  const [candidateNextId, setCandidateNextId] = useState<string | null>(null);

  // On-demand fetch of candidate preview ID only when registration is enabled and form opens
  const handleOpenAddStudent = () => {
    if (!isClientStudentRegistrationEnabled()) {
      showToast(CLIENT_REGISTRATION_DISABLED_MESSAGE, 'warning');
      return;
    }
    setStudentToEdit(null);
    setCandidateNextId(null);
    setIsStudentFormOpen(true);
    peekNextStudentId().then((id) => {
      setCandidateNextId(id);
    });
  };

  // Lifecycle-scoped listener for Training Schedules: Active only when viewing schedule-related routes or modals
  const isScheduleActive =
    (currentUser?.role === 'admin' && (['dashboard', 'attendance'].includes(currentRoute) || isFingerprintOpen || isCreateScheduleOpen)) ||
    (currentUser?.role === 'coach' && (currentRoute === 'attendance' || isFingerprintOpen || isCreateScheduleOpen)) ||
    (role === 'parent' && ['parent-dashboard', 'parent-attendance'].includes(currentRoute));

  useEffect(() => {
    let unsub: (() => void) | undefined;

    // Strict Auth Guard: Never trigger Firestore queries or listeners until Firebase Auth session is verified
    if (authState !== 'authenticated' || !currentUser) {
      return;
    }

    if (isScheduleActive) {
      unsub = subscribeToSchedules(
        (cloudSchedules) => {
          if (cloudSchedules && cloudSchedules.length > 0) {
            setSchedules(cloudSchedules);
          }
        },
        (err) => {
          if (isFirestoreQuotaError(err)) {
            setBfaQuotaCooldown('Batas kuota harian Cloud Firestore terlampaui saat memuat jadwal latihan.');
          }
        }
      );
    }

    return () => {
      if (unsub) unsub();
    };
  }, [authState, currentUser, isScheduleActive]);

  // Coaches loader (H-01):
  // - Admin: loads hydrated coaches via GET /api/admin/coaches (including /private/contact) + live listener fallback
  // - Coach: loads safe non-PII projection via GET /api/coach/coaches (no phone/licenseNumber)
  useEffect(() => {
    if (authState !== 'authenticated' || !currentUser) {
      return;
    }

    if (currentUser.role === 'coach') {
      let cancelled = false;
      (async () => {
        try {
          const token = await auth.currentUser?.getIdToken();
          if (!token || cancelled) return;
          const res = await backendApi.getCoachCoaches(token);
          if (!cancelled && Array.isArray(res?.coaches)) {
            setCoaches(res.coaches.map((c: Coach) => sanitizeCoachForClient(c, 'coach')));
          }
        } catch (err) {
          console.warn('[Coach Safe List] Gagal memuat daftar pelatih:', err);
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    if (currentUser.role !== 'admin') {
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const token = await auth.currentUser?.getIdToken();
        if (!token || cancelled) return;
        const res = await backendApi.getAdminCoaches(token);
        if (!cancelled && Array.isArray(res?.coaches) && res.coaches.length > 0) {
          setCoaches(res.coaches);
        }
      } catch (err) {
        console.warn('[Admin Coaches API] Fallback ke listener koleksi coaches:', err);
      }
    })();

    try {
      const coachesCol = collection(db, 'coaches');
      const unsubscribe = onSnapshot(
        coachesCol,
        (snapshot) => {
          const loaded: Coach[] = [];
          snapshot.forEach((docSnap) => {
            const data = docSnap.data() as Coach;
            if (data && data.id && data.name) {
              loaded.push(data);
            }
          });
          loaded.sort((a, b) => a.id.localeCompare(b.id));
          if (loaded.length > 0) {
            setCoaches((prev) => {
              const prevById = new Map(prev.map((c) => [c.id, c]));
              return loaded.map((c) => {
                const existing = prevById.get(c.id);
                return {
                  ...c,
                  phone: c.phone || existing?.phone || '',
                  licenseNumber: c.licenseNumber ?? existing?.licenseNumber,
                };
              });
            });
          }
        },
        (error) => {
          console.warn('[Firestore] coaches listener notice:', error);
        }
      );

      return () => {
        cancelled = true;
        unsubscribe();
      };
    } catch (err) {
      console.warn('[Firestore] coaches subscription error:', err);
      return () => {
        cancelled = true;
      };
    }
  }, [authState, currentUser, currentUser?.role]);

  // Coach Management Handlers (H-01: routed through Trusted Backend to isolate phone/licenseNumber)
  const handleSaveCoach = async (coachData: Coach) => {
    if (!WRITE_ENABLED) {
      setCoaches((prev) => {
        const idx = prev.findIndex((c) => c.id === coachData.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = coachData;
          return next;
        }
        return [...prev, coachData];
      });
      showToast(
        `Data ${coachData.name} tersimpan di memori sesi (Mode Preview: Cloud write dinonaktifkan)`,
        'info'
      );
      return;
    }

    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        throw new Error('Sesi Firebase Auth Admin tidak aktif. Silakan login kembali.');
      }
      const cleanPayload: Partial<Coach> = { ...coachData };
      if (cleanPayload.photoUrl && cleanPayload.photoUrl.startsWith('data:')) {
        delete cleanPayload.photoUrl;
      }

      const sanitizedPayload = cleanForFirestore(cleanPayload);
      const res = await backendApi.saveCoachByAdmin(sanitizedPayload, token);
      const savedCoach: Coach = res?.coach || coachData;

      setCoaches((prev) => {
        const idx = prev.findIndex((c) => c.id === savedCoach.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = savedCoach;
          return next;
        }
        return [...prev, savedCoach];
      });

      showToast(`Data pelatih ${savedCoach.name} berhasil disimpan ke database.`, 'success');
    } catch (err: any) {
      console.error('[Backend] Gagal menyimpan pelatih:', err);
      showToast(`Gagal menyimpan pelatih ke cloud: ${err?.message || 'Error koneksi database'}`, 'error');
    }
  };

  const handleToggleCoachStatus = async (coachId: string, currentStatus: 'Aktif' | 'Non-Aktif') => {
    const newStatus = currentStatus === 'Aktif' ? 'Non-Aktif' : 'Aktif';
    const targetCoach = coaches.find((c) => c.id === coachId);
    if (!targetCoach) return;

    const updatedCoach: Coach = { ...targetCoach, status: newStatus };

    if (!WRITE_ENABLED) {
      setCoaches((prev) => prev.map((c) => (c.id === coachId ? updatedCoach : c)));
      showToast(
        `Status ${targetCoach.name} diubah menjadi "${newStatus}" (Mode Preview: Cloud write dinonaktifkan)`,
        'info'
      );
      return;
    }

    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        throw new Error('Sesi Firebase Auth Admin tidak aktif. Silakan login kembali.');
      }
      await backendApi.toggleCoachStatusByAdmin(coachId, newStatus, token);
      setCoaches((prev) => prev.map((c) => (c.id === coachId ? updatedCoach : c)));
      showToast(`Status pelatih ${targetCoach.name} diubah menjadi "${newStatus}".`, 'success');
    } catch (err: any) {
      console.error('[Backend] Gagal memperbarui status pelatih:', err);
      showToast(`Gagal memperbarui status pelatih: ${err?.message || 'Error koneksi database'}`, 'error');
    }
  };

  // Cash Mutation Operations (Persistent Firestore Collection)
  const handleAddCashMutation = async (mutationData: Omit<CashMutation, 'id'>) => {
    const newId = generateManualMutationId();
    const newMutation: CashMutation = {
      id: newId,
      ...mutationData,
      source: 'MANUAL',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    // Optimistic UI update
    setCashMutations((prev) => [newMutation, ...prev]);

    try {
      await saveCashMutationToFirestore(newMutation);
      showToast(
        `Transaksi ${newMutation.category} (${newMutation.type}) sebesar Rp${newMutation.amount.toLocaleString('id-ID')} berhasil dicatat & tersimpan!`,
        'success'
      );
    } catch (err) {
      console.warn('Gagal menyimpan mutasi ke cloud:', err);
      showToast('Gagal menyimpan mutasi kas ke database cloud.', 'error');
    }
  };

  const handleDeleteMutation = async (id: string) => {
    const item = cashMutations.find((m) => m.id === id);
    setCashMutations((prev) => prev.filter((m) => m.id !== id));

    try {
      await deleteCashMutationFromFirestore(id);
      showToast(`Mutasi kas ${item?.note || id} berhasil dihapus.`, 'info');
    } catch (err) {
      console.warn('Gagal menghapus mutasi dari cloud:', err);
      showToast('Gagal menghapus mutasi kas dari database cloud.', 'error');
    }
  };

  // Parent profile/photo updates are Admin-only via StudentFormModal (blocked for Parent by Firestore Rules)

  // Schedule Operations (Admin-only via Trusted Backend — NEW-H-01)
  const [scheduleToEdit, setScheduleToEdit] = useState<TrainingSchedule | null>(null);

  const handleSaveSchedule = async (scheduleData: Omit<TrainingSchedule, 'id'>, editId?: string) => {
    if (currentUser?.role !== 'admin') {
      showToast('Akses ditolak: Hanya Admin yang berhak membuat atau mengubah jadwal latihan.', 'warning');
      return;
    }

    const targetSchedule: TrainingSchedule = editId
      ? { ...scheduleData, id: editId }
      : {
          id: `SCH-${scheduleData.date.replace(/-/g, '')}-${String(schedules.length + 1).padStart(3, '0')}`,
          ...scheduleData,
        };

    try {
      await saveScheduleToFirestore(targetSchedule);
      if (editId) {
        setSchedules((prev) =>
          prev.map((s) => (s.id === editId ? targetSchedule : s))
        );
        showToast(
          `✓ Jadwal sesi latihan ${scheduleData.classGroupId} (${scheduleData.dayName}) berhasil diperbarui & tersinkron online!`,
          'success'
        );
      } else {
        setSchedules((prev) => [targetSchedule, ...prev]);
        showToast(
          `✓ Jadwal sesi latihan ${targetSchedule.classGroupId} (${targetSchedule.dayName}) berhasil disimpan & disiarkan real-time ke Dashboard Orang Tua!`,
          'success'
        );
      }
      setScheduleToEdit(null);
    } catch (err: any) {
      console.warn('Trusted Backend schedule save error:', err);
      showToast(
        `Gagal menyimpan jadwal latihan: ${err?.message || 'Akses ditolak atau gangguan server.'}`,
        'error'
      );
    }
  };

  const handleOpenEditSchedule = (sch: TrainingSchedule) => {
    if (currentUser?.role !== 'admin') {
      showToast('Akses ditolak: Hanya Admin yang berhak mengubah jadwal latihan.', 'warning');
      return;
    }
    setScheduleToEdit(sch);
    setIsCreateScheduleOpen(true);
  };

  const handleOpenAddSchedule = () => {
    if (currentUser?.role !== 'admin') {
      showToast('Akses ditolak: Hanya Admin yang berhak membuat jadwal latihan.', 'warning');
      return;
    }
    setScheduleToEdit(null);
    setIsCreateScheduleOpen(true);
  };

  const handleDeleteSchedule = async (id: string) => {
    if (currentUser?.role !== 'admin') {
      showToast('Akses ditolak: Hanya Admin yang berhak menghapus jadwal latihan.', 'warning');
      return;
    }
    try {
      await deleteScheduleFromFirestore(id);
      setSchedules((prev) => prev.filter((s) => s.id !== id));
      showToast('✓ Jadwal sesi latihan berhasil dihapus.', 'info');
    } catch (err: any) {
      console.warn('Trusted Backend schedule delete error:', err);
      showToast(
        `Gagal menghapus jadwal latihan: ${err?.message || 'Akses ditolak atau gangguan server.'}`,
        'error'
      );
    }
  };

  // Fingerprint & Manual Attendance Logic (Database-First)
  const handleFingerprintSubmit = async (
    studentId: string,
    date: string,
    time: string,
    status: 'HADIR' | 'TIDAK_HADIR',
    notes?: string,
    method?: 'BARCODE' | 'FINGERPRINT' | 'MANUAL'
  ): Promise<{ success: boolean; attendance: Attendance; invoiceCreated?: boolean }> => {
    const student = students.find((s) => s.id === studentId);
    if (!student) {
      throw new Error(`Data siswa dengan ID "${studentId}" tidak ditemukan.`);
    }

    const existingIndex = attendances.findIndex((a) => a.studentId === studentId && a.date === date);
    let targetAtt: Attendance;

    if (existingIndex >= 0) {
      // Update existing attendance record
      targetAtt = {
        ...attendances[existingIndex],
        status,
        checkInTime: time,
        feeGenerated: status === 'HADIR',
        ...(notes !== undefined ? { notes } : {}),
        method: method || attendances[existingIndex].method || 'MANUAL',
      };
    } else {
      // Create new attendance record
      targetAtt = {
        id: `ATT-${date.replace(/-/g, '')}-${student.id.replace('BFA-', '') || Math.floor(100 + Math.random() * 900)}`,
        studentId: student.id,
        studentName: student.name,
        classGroupId: student.classGroupId,
        date,
        checkInTime: time,
        status,
        feeGenerated: status === 'HADIR',
        ...(notes ? { notes } : {}),
        method: method || 'MANUAL',
      };
    }

    // 1. DATABASE-FIRST: Simpan ke backend atomik (/api/attendance/record) terlebih dahulu.
    // Backend secara atomik mencatat presensi dan menerbitkan invoice latihan Rp15.000 (jika HADIR & belum ada).
    // Jika operasi server ini gagal/error, eksekusi berhenti dan state lokal TIDAK disentuh.
    const backendRes = await saveAttendanceToFirestore(targetAtt);
    const savedAtt: Attendance = backendRes?.attendance || targetAtt;

    // 2. SETELAH BACKEND BERHASIL: Perbarui state React (cache terskopi disimpan otomatis oleh useEffect)
    setAttendances((prev) => {
      const idx = prev.findIndex((a) => a.studentId === studentId && a.date === date);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = savedAtt;
        return next;
      }
      return [savedAtt, ...prev];
    });

    const isManual = method === 'MANUAL';
    let invoiceCreated = false;

    // 3. SINKRONISASI TAGIHAN ATOMIK DARI BACKEND (tanpa memanggil saveInvoiceToFirestore Admin-only)
    if (status === 'HADIR') {
      const backendInvoice = backendRes?.invoice;
      if (backendInvoice) {
        const alreadyInState = invoices.some((inv) => inv.id === backendInvoice.id);
        setInvoices((prev) => {
          const exists = prev.some((inv) => inv.id === backendInvoice.id);
          return exists
            ? prev.map((inv) => (inv.id === backendInvoice.id ? backendInvoice : inv))
            : [backendInvoice, ...prev];
        });
        if (!alreadyInState) {
          invoiceCreated = true;
        }
      }

      if (invoiceCreated) {
        showToast(
          `Absensi ${isManual ? 'manual ' : ''}${student.name} berhasil tersimpan (HADIR) & Tagihan Sesi Latihan Rp15.000 otomatis diterbitkan!`,
          'success'
        );
      } else {
        showToast(
          `Absensi ${isManual ? 'manual ' : ''}${student.name} berhasil diperbarui (HADIR) pada sesi ${date} jam ${time}.`,
          'success'
        );
      }
    } else {
      const cancelledId = backendRes?.cancelledInvoiceId;
      if (cancelledId) {
        setInvoices((prev) => prev.filter((inv) => inv.id !== cancelledId));
      }
      showToast(
        `Absensi ${isManual ? 'manual ' : ''}${student.name} tersimpan (${notes || 'TIDAK HADIR'}).${cancelledId ? ' Tagihan sesi latihan yang belum dibayar ikut dibatalkan.' : ' Bebas biaya iuran latihan.'}`,
        'info'
      );
    }

    return { success: true, attendance: savedAtt, invoiceCreated };
  };

  // Batch Manual Attendance Submit (Database-First Atomik via /api/attendance/record)
  const handleBatchManualAttendanceSubmit = async (
    items: Array<{
      studentId: string;
      date: string;
      time: string;
      status: 'HADIR' | 'TIDAK_HADIR';
      notes?: string;
    }>
  ): Promise<{
    successCount: number;
    failCount: number;
    errors: string[];
    attendanceSuccessCount: number;
    attendanceFailCount: number;
    attendanceErrors: Array<{ studentId: string; studentName: string; error: string }>;
    invoiceSuccessCount: number;
    invoiceFailCount: number;
    invoiceErrors: Array<{
      studentId: string;
      studentName: string;
      invoiceId: string;
      error: string;
      invoiceData: Invoice;
    }>;
  }> => {
    let attendanceSuccessCount = 0;
    let attendanceFailCount = 0;
    const attendanceErrors: Array<{ studentId: string; studentName: string; error: string }> = [];

    let invoiceSuccessCount = 0;
    const invoiceFailCount = 0;
    const invoiceErrors: Array<{
      studentId: string;
      studentName: string;
      invoiceId: string;
      error: string;
      invoiceData: Invoice;
    }> = [];

    const updatedAttendances: Attendance[] = [];
    const createdInvoices: Invoice[] = [];
    const cancelledInvoiceIds: string[] = [];

    for (const item of items) {
      const student = students.find((s) => s.id === item.studentId);
      const studentName = student?.name || item.studentId;

      try {
        if (!student) {
          throw new Error(`Data siswa ${item.studentId} tidak ditemukan.`);
        }

        const existingIndex = attendances.findIndex(
          (a) => a.studentId === item.studentId && a.date === item.date
        );
        let targetAtt: Attendance;

        if (existingIndex >= 0) {
          targetAtt = {
            ...attendances[existingIndex],
            status: item.status,
            checkInTime: item.time,
            feeGenerated: item.status === 'HADIR',
            ...(item.notes !== undefined ? { notes: item.notes } : {}),
            method: 'MANUAL',
          };
        } else {
          targetAtt = {
            id: `ATT-${item.date.replace(/-/g, '')}-${student.id.replace('BFA-', '') || Math.floor(100 + Math.random() * 900)}`,
            studentId: student.id,
            studentName: student.name,
            classGroupId: student.classGroupId,
            date: item.date,
            checkInTime: item.time,
            status: item.status,
            feeGenerated: item.status === 'HADIR',
            ...(item.notes ? { notes: item.notes } : {}),
            method: 'MANUAL',
          };
        }

        // Database-First Atomik: Backend mencatat presensi + invoice latihan (jika HADIR) dalam satu transaksi
        const backendRes = await saveAttendanceToFirestore(targetAtt);
        const savedAtt: Attendance = backendRes?.attendance || targetAtt;
        updatedAttendances.push(savedAtt);
        attendanceSuccessCount++;

        if (item.status === 'HADIR' && backendRes?.invoice) {
          const backendInv = backendRes.invoice;
          const alreadyKnown =
            invoices.some((inv) => inv.id === backendInv.id) ||
            createdInvoices.some((inv) => inv.id === backendInv.id);
          if (!alreadyKnown) {
            createdInvoices.push(backendInv);
            invoiceSuccessCount++;
          }
        } else if (item.status === 'TIDAK_HADIR' && backendRes?.cancelledInvoiceId) {
          cancelledInvoiceIds.push(backendRes.cancelledInvoiceId);
        }
      } catch (err: any) {
        console.error(`Gagal presensi untuk ${item.studentId}:`, err);
        attendanceFailCount++;
        attendanceErrors.push({
          studentId: item.studentId,
          studentName,
          error: err?.message || 'Gagal menyimpan presensi',
        });
      }
    }

    // Perbarui state React secara sekaligus (batched; cache terskopi disimpan oleh useEffect)
    if (updatedAttendances.length > 0) {
      setAttendances((prev) => {
        const next = [...prev];
        for (const att of updatedAttendances) {
          const idx = next.findIndex((a) => a.studentId === att.studentId && a.date === att.date);
          if (idx >= 0) {
            next[idx] = att;
          } else {
            next.unshift(att);
          }
        }
        return next;
      });
    }

    if (createdInvoices.length > 0 || cancelledInvoiceIds.length > 0) {
      const cancelledSet = new Set(cancelledInvoiceIds);
      setInvoices((prev) => [
        ...createdInvoices,
        ...prev.filter((p) => !cancelledSet.has(p.id) && !createdInvoices.some((c) => c.id === p.id)),
      ]);
    }

    // Kumpulan string error gabungan untuk kompatibilitas
    const combinedErrors: string[] = [
      ...attendanceErrors.map((e) => `[Presensi] ${e.studentName}: ${e.error}`),
      ...invoiceErrors.map((e) => `[Tagihan] ${e.studentName}: ${e.error}`),
    ];

    // Toast ringkasan transparan
    if (attendanceFailCount === 0 && invoiceFailCount === 0) {
      showToast(
        `✓ Berhasil mencatat presensi massal ${attendanceSuccessCount} siswa.${
          createdInvoices.length > 0 ? ` (${createdInvoices.length} tagihan sesi Rp15.000 diterbitkan)` : ''
        }`,
        'success'
      );
    } else if (attendanceSuccessCount > 0 && invoiceFailCount > 0 && attendanceFailCount === 0) {
      showToast(
        `Presensi ${attendanceSuccessCount} siswa tersimpan, TETAPI ${invoiceFailCount} tagihan sesi latihan belum berhasil disimpan ke database. Periksa rincian di dialog.`,
        'warning'
      );
    } else if (attendanceSuccessCount > 0) {
      showToast(
        `Presensi: ${attendanceSuccessCount} berhasil, ${attendanceFailCount} gagal.${invoiceFailCount > 0 ? ` (${invoiceFailCount} tagihan gagal)` : ''}`,
        'warning'
      );
    } else {
      showToast(`Gagal mencatat presensi untuk seluruh ${attendanceFailCount} siswa.`, 'error');
    }

    return {
      successCount: attendanceSuccessCount,
      failCount: attendanceFailCount,
      errors: combinedErrors,
      attendanceSuccessCount,
      attendanceFailCount,
      attendanceErrors,
      invoiceSuccessCount,
      invoiceFailCount,
      invoiceErrors,
    };
  };

  // Recovery Handler: Menerbitkan ulang invoice yang gagal tanpa mengulang presensi (ADMIN ONLY)
  const handleRetryInvoices = async (
    invoicesToSave: Invoice[]
  ): Promise<{ successCount: number; failCount: number; errors: string[] }> => {
    if (currentUser?.role !== 'admin') {
      throw new Error('Akses ditolak: Hanya Admin yang berhak menerbitkan ulang tagihan.');
    }
    let successCount = 0;
    let failCount = 0;
    const errors: string[] = [];
    const savedInvoices: Invoice[] = [];

    for (const inv of invoicesToSave) {
      try {
        await saveInvoiceToFirestore(inv);
        savedInvoices.push(inv);
        successCount++;
      } catch (err: any) {
        failCount++;
        errors.push(`${inv.studentName || inv.studentId}: ${err?.message || 'Gagal menyimpan tagihan'}`);
      }
    }

    if (savedInvoices.length > 0) {
      setInvoices((prev) => [...savedInvoices, ...prev.filter((p) => !savedInvoices.some((s) => s.id === p.id))]);
      showToast(`✓ Berhasil menerbitkan ulang ${successCount} tagihan latihan ke database.`, 'success');
    }

    if (failCount > 0) {
      showToast(`Masih terdapat ${failCount} tagihan yang gagal diterbitkan ke database.`, 'warning');
    }

    return { successCount, failCount, errors };
  };

  const handleQuickMarkAttendance = (studentId: string, date: string, status: 'HADIR' | 'TIDAK_HADIR') => {
    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    handleFingerprintSubmit(studentId, date, timeStr, status).catch((err) => {
      console.error('Quick mark attendance error:', err);
      showToast('Gagal mencatat presensi cepat: ' + (err?.message || 'Koneksi error'), 'error');
    });
  };

  // Delete attendance record feature requested by user (ADMIN ONLY)
  const handleDeleteAttendance = (attendanceId: string) => {
    if (currentUser?.role !== 'admin') {
      showToast('Akses ditolak: Hanya Admin yang berhak menghapus catatan absensi.', 'warning');
      return;
    }
    const target = attendances.find((a) => a.id === attendanceId);
    setAttendances((prev) => prev.filter((a) => a.id !== attendanceId));

    deleteAttendanceFromFirestore(attendanceId).catch((e) =>
      console.warn('Firestore attendance delete error:', e)
    );

    if (target) {
      // If an unpaid training fee invoice was automatically generated for this session, remove it too
      setInvoices((prev) =>
        prev.filter(
          (inv) =>
            !(
              inv.studentId === target.studentId &&
              inv.attendanceDate === target.date &&
              inv.type === 'Latihan' &&
              inv.status === 'BELUM BAYAR'
            )
        )
      );
      showToast(`Catatan absensi ${target.studentName} (${target.date}) berhasil dihapus.`, 'info');
    } else {
      showToast('Catatan absensi berhasil dihapus.', 'info');
    }
  };

  // Open SPP Configuration Modal
  const handleGenerateMonthlyInvoices = () => {
    setIsGenerateInvoiceModalOpen(true);
  };

  // Generate Monthly Invoices with custom settings from Modal
  const handleConfirmGenerateInvoices = async (config: {
    period: string;
    dueDate: string;
    issueDate: string;
    amount: number;
    classGroupId: string;
    targetMode?: 'ALL' | 'GROUP' | 'CUSTOM';
    selectedStudentIds?: string[];
  }) => {
    let count = 0;
    let skippedCount = 0;
    let protectedPaidCount = 0;
    const newInvoices: Invoice[] = [];
    const dateFormatted = config.issueDate.split('-').reverse().join('/');
    const cleanPeriod = (config.period || '').trim();
    const normPeriod = cleanPeriod.toLowerCase();

    if (!cleanPeriod) {
      showToast('Periode tagihan tidak boleh kosong.', 'error');
      return;
    }

    const mode = config.targetMode || (config.classGroupId === 'ALL' ? 'ALL' : config.selectedStudentIds?.length ? 'CUSTOM' : 'GROUP');
    const selectedIdsSet = new Set(config.selectedStudentIds || []);

    const targetedStudents = students.filter((st) => {
      if (st.status !== 'Aktif') return false;
      if (mode === 'CUSTOM') return selectedIdsSet.has(st.id);
      if (mode === 'GROUP') return config.classGroupId === 'ALL' || st.classGroupId === config.classGroupId;
      return true; // ALL
    });

    if (targetedStudents.length === 0) {
      showToast(`Tidak ada siswa aktif yang cocok dengan target penerbitan ${cleanPeriod}.`, 'warning');
      return;
    }

    // 1. Kumpulkan seluruh invoice SPP yang sudah ada di memori lokal untuk periode ini
    const existingMonthlyMap = new Map<string, Invoice>();
    invoices.forEach((inv) => {
      if (inv.studentId && inv.type === 'Bulanan' && (inv.period || '').trim().toLowerCase() === normPeriod) {
        existingMonthlyMap.set(inv.studentId, inv);
      }
    });

    // 2. Query Firestore secara otoritatif untuk memastikan tidak ada tagihan terlewat akibat batasan limit query memori (Fail-Closed)
    try {
      const cloudMonthlyInvoices = await fetchMonthlyInvoicesByPeriod(cleanPeriod);
      cloudMonthlyInvoices.forEach((inv) => {
        if (inv.studentId && inv.type === 'Bulanan') {
          const current = existingMonthlyMap.get(inv.studentId);
          // Prioritaskan invoice yang memiliki status LUNAS atau ada pembayaran riil (paidAmount > 0)
          if (
            !current ||
            (inv.paidAmount || 0) > (current.paidAmount || 0) ||
            inv.status === 'LUNAS' ||
            inv.status === 'SEBAGIAN'
          ) {
            existingMonthlyMap.set(inv.studentId, inv);
          }
        }
      });
    } catch (err: any) {
      console.error('Pengecekan tagihan server gagal:', err);
      showToast(
        `Gagal memeriksa data tagihan di server: ${err?.message || 'Koneksi terputus'}. Penerbitan dibatalkan demi keamanan data.`,
        'error'
      );
      return;
    }

    // 3. Evaluasi setiap siswa target: jika sudah ada invoice untuk periode ini (apapun tanggal terbitnya), lewati!
    targetedStudents.forEach((st) => {
      const existingInv = existingMonthlyMap.get(st.id);
      if (existingInv) {
        // PERLINDUNGAN: Siswa sudah memiliki tagihan untuk periode ini.
        // Jangan pernah membuat tagihan kedua dan jangan pernah menimpa dokumen lama.
        skippedCount++;
        if (
          existingInv.status === 'LUNAS' ||
          existingInv.status === 'SEBAGIAN' ||
          (typeof existingInv.paidAmount === 'number' && existingInv.paidAmount > 0)
        ) {
          protectedPaidCount++;
        }
        return;
      }

      // Siswa belum memiliki tagihan SPP untuk periode ini: terbitkan tagihan baru
      const invId = `INV-${config.issueDate.replace(/-/g, '')}-${st.id.replace('BFA-', '') || Math.floor(100 + Math.random() * 900)}`;
      newInvoices.push({
        id: invId,
        studentId: st.id,
        studentName: st.name,
        classGroupId: st.classGroupId,
        type: 'Bulanan',
        period: cleanPeriod,
        amount: config.amount,
        paidAmount: 0,
        remainingAmount: config.amount,
        status: 'BELUM BAYAR',
        dueDate: config.dueDate,
        createdAt: dateFormatted,
      });
      count++;
    });

    // 4. Simpan tagihan baru ke Firestore terlebih dahulu (Database-First)
    if (count > 0) {
      const savedInvoices: Invoice[] = [];
      const failedInvoices: Invoice[] = [];

      await Promise.all(
        newInvoices.map(async (inv) => {
          try {
            await saveInvoiceToFirestore(inv);
            savedInvoices.push(inv);
          } catch (e) {
            failedInvoices.push(inv);
            console.error('Gagal menyimpan tagihan ke Firestore:', inv.id, e);
          }
        })
      );

      const successCount = savedInvoices.length;
      const failedCount = failedInvoices.length;

      // HANYA perbarui state lokal untuk tagihan yang BENAR-BENAR BERHASIL disimpan ke Firestore
      if (successCount > 0) {
        setInvoices((prev) => [...savedInvoices, ...prev]);
      }

      if (failedCount > 0 && successCount > 0) {
        showToast(
          `Berhasil menerbitkan ${successCount} tagihan SPP (${cleanPeriod}), namun ${failedCount} tagihan gagal disimpan ke server. ${skippedCount > 0 ? `${skippedCount} siswa dilewati.` : ''}`,
          'warning'
        );
      } else if (failedCount > 0 && successCount === 0) {
        showToast(
          `Seluruh ${failedCount} tagihan SPP gagal disimpan ke server. Tidak ada data lokal yang diubah. Silakan periksa jaringan Anda.`,
          'error'
        );
      } else if (skippedCount > 0) {
        const protectMsg = protectedPaidCount > 0 ? ` (${protectedPaidCount} berstatus Lunas/Cicilan dilindungi)` : '';
        showToast(
          `Berhasil menerbitkan ${successCount} tagihan SPP (${cleanPeriod}). ${skippedCount} siswa dilewati karena sudah memiliki tagihan${protectMsg}.`,
          'success'
        );
      } else {
        showToast(
          `Berhasil menerbitkan ${successCount} tagihan SPP (${cleanPeriod}) jatuh tempo ${config.dueDate}!`,
          'success'
        );
      }
    } else {
      if (skippedCount > 0) {
        const protectMsg = protectedPaidCount > 0 ? ` Termasuk ${protectedPaidCount} tagihan Lunas/Cicilan yang aman terlindungi.` : '';
        showToast(
          `Seluruh siswa sasaran (${skippedCount} siswa) sudah memiliki tagihan SPP untuk periode ${cleanPeriod}.${protectMsg}`,
          'info'
        );
      } else {
        showToast(
          `Tidak ada siswa aktif yang cocok dengan target penerbitan ${cleanPeriod}.`,
          'warning'
        );
      }
    }
  };

  // Atomic Invoice Payment Processor (runTransaction: Invoice + Payment + CashMutation)
  const handleProcessPayment = async (data: PaymentSubmitData) => {
    try {
      const result = await processInvoicePaymentTransaction({
        paymentId: data.paymentId,
        invoiceId: data.invoiceId,
        amount: data.amount,
        paymentMethod: data.paymentMethod,
        paymentDate: data.paymentDate,
        staffName: currentUser?.name || 'Admin BFA',
        note: data.note,
      });

      // Optimistic updates
      setInvoices((prev) =>
        prev.map((inv) => (inv.id === result.invoice.id ? result.invoice : inv))
      );
      setCashMutations((prev) => {
        const exists = prev.some((m) => m.id === result.mutation.id);
        return exists ? prev : [result.mutation, ...prev];
      });

      showToast(
        `✓ Pembayaran ${result.invoice.studentName} sebesar Rp${data.amount.toLocaleString('id-ID')} berhasil dicatat & masuk ke Buku Kas!`,
        'success'
      );
    } catch (err: any) {
      console.error('Gagal memproses pembayaran atomik:', err);
      showToast(`Gagal memproses pembayaran: ${err?.message || 'Error'}`, 'error');
      throw err;
    }
  };

  // Atomic Invoice Payment Correction / Cancellation
  const handleCancelInvoicePayment = async (
    data: CancelPaymentInput
  ): Promise<{
    success: boolean;
    invoiceId: string;
    paymentId: string;
    mutationId?: string;
    invoice?: Invoice;
    message: string;
  }> => {
    try {
      // 1. Panggil transaksi atomik backend Firestore (tidak ada optimistic update sebelum transaksi sukses)
      const result = await cancelInvoicePaymentTransaction({
        invoiceId: data.invoiceId,
        paymentId: data.paymentId,
        staffName: data.staffName || currentUser?.name || 'Admin BFA',
        reason: data.reason,
      });

      // 2. Update state invoices hanya setelah backend sukses
      setInvoices((prev) => prev.map((inv) => (inv.id === result.invoice.id ? result.invoice : inv)));

      // 3. Hapus cash mutation yang dikoreksi berdasarkan cancelledMutationId atau relasi tagihan/pembayaran
      setCashMutations((prev) =>
        prev.filter(
          (m) =>
            m.id !== result.cancelledMutationId &&
            m.invoiceId !== data.invoiceId &&
            m.paymentId !== data.paymentId &&
            m.id !== data.paymentId
        )
      );

      // 4. Update status antrean verifikasi jika pembayaran ini berasal dari konfirmasi orang tua
      if (result.cancelledVerificationId) {
        setPaymentVerificationRequests((prev) =>
          prev.map((r) =>
            r.id === result.cancelledVerificationId
              ? {
                  ...r,
                  status: 'DIBATALKAN_ADMIN',
                  cancelledAt: new Date().toISOString(),
                  cancelledBy: data.staffName || currentUser?.name || 'Admin BFA',
                  cancellationReason: data.reason || 'Pembayaran dibatalkan oleh Admin / Kasir',
                  cancelledPaymentId: data.paymentId,
                }
              : r
          )
        );
      }

      const successMsg = `✓ Pembayaran ${result.invoice.studentName} sebesar Rp${result.cancelledAmount.toLocaleString('id-ID')} berhasil dibatalkan. Tagihan & Buku Kas telah disesuaikan!`;
      showToast(successMsg, 'success');

      return {
        success: true,
        invoiceId: data.invoiceId,
        paymentId: data.paymentId,
        mutationId: result.cancelledMutationId,
        invoice: result.invoice,
        message: successMsg,
      };
    } catch (err: any) {
      console.error('Gagal membatalkan pembayaran invoice:', err);
      const errMsg = err?.message || 'Terjadi kesalahan saat membatalkan pembayaran.';
      showToast(`Gagal membatalkan pembayaran: ${errMsg}`, 'error');
      throw err;
    }
  };

  // Mark invoice paid manually (Quick action with pre-generated idempotent paymentId)
  const handleMarkInvoicePaid = async (id: string) => {
    const targetInv = invoices.find((inv) => inv.id === id);
    if (!targetInv) return;

    const remaining = targetInv.remainingAmount !== undefined 
      ? targetInv.remainingAmount 
      : targetInv.amount;
    const paymentAmount = remaining > 0 ? remaining : targetInv.amount;
    const paymentId = generateIdempotentPaymentId(id);

    await handleProcessPayment({
      paymentId,
      invoiceId: id,
      amount: paymentAmount,
      paymentMethod: 'Manual Verifikasi Admin',
      paymentDate: new Date().toISOString().split('T')[0],
      note: `Pelunasan ${targetInv.type} (${targetInv.period}) - ${targetInv.studentName}`,
    });
  };

  // Delete single invoice
  const handleDeleteInvoice = (id: string) => {
    const targetInv = invoices.find((inv) => inv.id === id);
    setInvoices((prev) => prev.filter((inv) => inv.id !== id));

    deleteInvoiceFromFirestore(id).catch((e) =>
      console.warn('Firestore invoice delete error:', e)
    );

    showToast(
      `✓ Tagihan ${targetInv ? `${targetInv.studentName} (${targetInv.type} ${targetInv.period})` : id} berhasil dihapus.`,
      'info'
    );
  };

  // Student Form Submit (Add or Edit) - Database-First with Atomic Counter
  const handleSaveStudent = async (data: Omit<Student, 'id' | 'joinedDate'> & { id?: string }) => {
    const isExisting = Boolean(data.id && students.some((s) => s.id === data.id));
    if (isExisting && data.id) {
      // Edit mode: Update existing student
      const existing = students.find((s) => s.id === data.id);
      const updatedStudent: Student = {
        ...(existing || {}),
        ...data,
        id: data.id,
        joinedDate: existing?.joinedDate || '2024-01-10',
      } as Student;

      try {
        await saveStudentToFirestore(updatedStudent);

        setStudents((prev) =>
          prev.map((s) => (s.id === data.id ? updatedStudent : s))
        );

        // If parent user is currently logged in, sync active parent session in memory (H-04: no localStorage session write)
        if (currentUser?.role === 'parent' && (currentUser.studentId === data.id || currentUser.studentName === existing?.name)) {
          const updatedAuthUser: AuthUser = {
            ...currentUser,
            studentName: updatedStudent.name,
            name: updatedStudent.parentName || currentUser.name,
            emailOrPhone: updatedStudent.phone || currentUser.emailOrPhone,
          };
          setCurrentUser(updatedAuthUser);
        }

        showToast(`Data siswa ${data.name} (${data.id}) berhasil diperbarui & tersimpan online!`, 'success');
      } catch (err: any) {
        console.error('[Firestore] Gagal memperbarui data siswa:', err);
        showToast(`Gagal menyimpan perubahan siswa: ${err?.message || 'Error koneksi database'}`, 'error');
      }
    } else {
      if (currentUser?.role !== 'admin') {
        showToast('Akses ditolak: Hanya Admin yang berwenang menambahkan siswa baru secara langsung.', 'error');
        return;
      }
      if (!isClientStudentRegistrationEnabled()) {
        showToast(CLIENT_REGISTRATION_DISABLED_MESSAGE, 'error');
        return;
      }
      // Add new student: STRICT BACKEND-ONLY via POST /api/admin/students/register
      try {
        const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : '';
        if (!idToken) {
          showToast('Sesi Firebase Auth Admin tidak ditemukan. Silakan login ulang sebagai Admin.', 'error');
          return;
        }
        showToast('Memproses alokasi nomor ID melalui server resmi BFA...', 'info');
        const payload: Omit<Student, 'id' | 'joinedDate'> & { id?: string } = {
          ...data,
          status: data.status || 'Aktif',
          registrationStatus: 'DISETUJUI',
          registrationDate: new Date().toISOString(),
          verifiedAt: new Date().toISOString(),
          verifiedBy: currentUser?.name || 'Admin BFA',
        };
        const res = await backendApi.registerStudentByAdmin(payload, idToken);
        if (!res?.success || !res?.student) {
          throw new Error(res?.error?.message || 'Gagal mendaftarkan siswa baru melalui server.');
        }
        const newStudent: Student = res.student;

        // Only update local state AFTER backend atomic transaction succeeds
        setStudents((prev) => [newStudent, ...prev]);

        // Initialize default report for newly added student
        const defaultRep = createDefaultReport(newStudent.id, newStudent.name, newStudent.position);
        setStudentReports((prev) => ({
          ...prev,
          [newStudent.id]: defaultRep,
        }));
        saveReportToFirestore(newStudent.id, defaultRep).catch((e) => console.warn('Firestore report sync:', e));

        // Update candidate preview ID for next registration
        peekNextStudentId().then((id) => setCandidateNextId(id));

        // Automatically trigger official Athlete Barcode Pass modal
        setNewlyRegisteredStudent(newStudent);
        setIsNewStudentBarcodeOpen(true);
        setIsStudentFormOpen(false);
        setStudentToEdit(null);

        showToast(
          `✓ Siswa baru ${newStudent.name} (${newStudent.id} - ${newStudent.classGroupId}) berhasil didaftarkan & tersimpan permanen di cloud!`,
          'success'
        );
      } catch (err: any) {
        console.error('[Backend] Gagal membuat siswa baru:', err);
        showToast(`Gagal mendaftarkan siswa baru: ${err?.message || 'Error alokasi nomor ID'}`, 'error');
      }
    }
  };

  // Register New Member from Login Page (Strict MENUNGGU_VERIFIKASI & De-duplication)
  const handleRegisterNewMemberFromLogin = async (data: Omit<Student, 'id' | 'joinedDate'> & { id?: string }) => {
    if (!isClientStudentRegistrationEnabled()) {
      showToast(CLIENT_REGISTRATION_DISABLED_MESSAGE, 'error');
      return;
    }
    try {
      const cleanPhone = (data.phone || '').trim();
      const normPhone = normalizePhoneNumber(cleanPhone);
      const cleanName = (data.name || '').trim().toLowerCase();
      const cleanBirthDate = (data.birthDate || '').trim();

      // 1. Guard Duplicate: Check if there is already a pending registration with the same phone and student name
      const existingPending = students.find((s) => {
        if (s.registrationStatus !== 'MENUNGGU_VERIFIKASI') return false;
        const matchPhone = isExactPhoneMatch(s.phone, cleanPhone) || normalizePhoneNumber(s.phone || '') === normPhone;
        const matchName = (s.name || '').trim().toLowerCase() === cleanName;
        return matchPhone && matchName;
      });

      if (existingPending) {
        showToast(
          `Pendaftaran untuk ananda ${data.name} dengan nomor WhatsApp ini sudah ada di antrean (ID: ${existingPending.id}) dan sedang menunggu verifikasi Admin BFA.`,
          'warning'
        );
        setNewlyRegisteredStudent(existingPending);
        setIsRegistrationSubmittedOpen(true);
        setIsStudentFormOpen(false);
        return;
      }

      // 2. Guard Duplicate: Check if student is already an active approved student
      const existingApproved = students.find((s) => {
        if (s.registrationStatus === 'MENUNGGU_VERIFIKASI' || s.registrationStatus === 'DITOLAK') return false;
        const matchName = (s.name || '').trim().toLowerCase() === cleanName;
        const matchBirth = (s.birthDate || '').trim() === cleanBirthDate;
        return matchName && matchBirth;
      });

      if (existingApproved) {
        showToast(
          `Ananda ${data.name} sudah terdaftar aktif dengan ID ${existingApproved.id}. Silakan masuk menggunakan form login.`,
          'info'
        );
        setIsStudentFormOpen(false);
        return;
      }

      showToast('Memproses alokasi nomor ID resmi & menyimpan berkas ke cloud...', 'info');

      // 3. Send registration to trusted server endpoint POST /api/students/register (Fail-closed: no client fallback)
      const resData = await backendApi.registerStudent({
        name: data.name,
        nickname: data.nickname,
        birthPlace: data.birthPlace,
        birthDate: data.birthDate,
        gender: data.gender,
        parentName: data.parentName,
        phone: data.phone,
        classGroupId: data.classGroupId,
        jerseyNumber: data.jerseyNumber,
        position: data.position,
        documents: data.documents,
        customPassword: data.customPassword,
      });

      if (!resData?.success || !resData?.student) {
        throw new Error(resData?.error?.message || 'Gagal mengirim pendaftaran ke server BFA.');
      }

      const newStudent: Student = resData.student;

      // Only update local state AFTER Firestore transaction / API succeeds
      setStudents((prev) => [newStudent, ...prev.filter((s) => s.id !== newStudent.id)]);

      peekNextStudentId().then((id) => setCandidateNextId(id)).catch(() => {});

      setIsStudentFormOpen(false);

      // Open dedicated RegistrationSubmittedModal
      setNewlyRegisteredStudent(newStudent);
      setIsRegistrationSubmittedOpen(true);

      showToast(
        `✓ Pendaftaran berhasil dikirim! ID Pendaftaran Anda adalah ${newStudent.id}. Sedang menunggu persetujuan Admin BFA.`,
        'success'
      );
    } catch (err: any) {
      console.error('[Firestore] Gagal registrasi siswa baru dari login:', err);
      showToast(`Gagal mendaftarkan siswa baru: ${err?.message || 'Error alokasi nomor ID'}`, 'error');
    }
  };

  // Admin Action: Setujui Pendaftaran Calon Siswa Baru (with Forensic Android Diagnostics Telemetry)
  const handleApproveRegistration = async (studentId: string): Promise<ApprovalDiagnosticResult> => {
    const adminName = currentUser?.name || 'Admin BFA';
    const { result, success } = await runApprovalWithDiagnostics(studentId, adminName);

    if (success) {
      // Update state in memory ONLY when transaction resolves successfully
      setStudents((prev) =>
        prev.map((s) =>
          s.id === studentId
            ? {
                ...s,
                registrationStatus: 'DISETUJUI' as const,
                status: 'Aktif' as const,
                verifiedAt: new Date().toISOString(),
                verifiedBy: adminName,
              }
            : s
        )
      );

      // Initialize default report if not already present
      const target = students.find((s) => s.id === studentId);
      if (target && !studentReports[studentId]) {
        const defaultRep = createDefaultReport(target.id, target.name, target.position);
        setStudentReports((prev) => ({
          ...prev,
          [target.id]: defaultRep,
        }));
        saveReportToFirestore(target.id, defaultRep).catch((e) => console.warn('Report sync on approval:', e));
      }
    }

    return result;
  };


  // Admin Action: Tolak Pendaftaran Calon Siswa Baru
  const handleRejectRegistration = async (studentId: string, reason: string) => {
    try {
      const adminName = currentUser?.name || 'Admin BFA';
      await rejectStudentRegistration(studentId, adminName, reason);

      // Update state in memory (pure callback; cache is persisted reactively via useEffect([students]))
      setStudents((prev) =>
        prev.map((s) =>
          s.id === studentId
            ? {
                ...s,
                registrationStatus: 'DITOLAK' as const,
                status: 'Non-Aktif' as const,
                rejectionReason: reason,
                verifiedAt: new Date().toISOString(),
                verifiedBy: adminName,
              }
            : s
        )
      );
    } catch (err: any) {
      console.error('Gagal menolak pendaftaran:', err);
      throw err;
    }
  };

  // E-Rapport Open Edit Modal for a specific student
  const handleOpenEditReportForStudent = (
    student: Student,
    currentIndicators: SkillIndicator[],
    currentNotes: string
  ) => {
    setEditingReportStudent(student);
    setEditingReportIndicators(currentIndicators);
    setEditingReportNotes(currentNotes);
    setIsEditReportOpen(true);
  };

  // Save Report for a specific student (dengan pembaruan tanggal, kehadiran, & sesi riil)
  const handleSaveReportForStudent = (
    studentId: string,
    indicators: SkillIndicator[],
    notes: string,
    evaluationDate?: string,
    attendancePercent?: number,
    totalSessions?: number
  ) => {
    const prevRep = studentReports[studentId];
    const updatedRep: StudentReport = {
      studentId,
      skillIndicators: indicators,
      coachNotes: notes,
      evaluationDate: evaluationDate || new Date().toISOString().split('T')[0],
      attendancePercent: typeof attendancePercent === 'number' ? attendancePercent : (prevRep?.attendancePercent ?? 0),
      totalSessions: typeof totalSessions === 'number' ? totalSessions : (prevRep?.totalSessions ?? 0),
    };

    setStudentReports((prev) => ({ ...prev, [studentId]: updatedRep }));

    saveReportToFirestore(studentId, updatedRep).catch((e) => console.warn('Firestore report sync:', e));

    const st = students.find((s) => s.id === studentId);
    showToast(`✓ Nilai E-Rapport untuk ${st?.name || studentId} berhasil disimpan!`, 'success');
  };

  // Save Full Report with evaluationDate, attendance, and sessions
  const handleSaveFullReportForStudent = (
    studentId: string,
    indicators: SkillIndicator[],
    notes: string,
    evaluationDate?: string,
    attendancePercent?: number,
    totalSessions?: number
  ) => {
    handleSaveReportForStudent(studentId, indicators, notes, evaluationDate, attendancePercent, totalSessions);
  };

  // Add new student AND immediately create their E-Rapport - Strict Backend-Only Registration
  const handleAddNewStudentWithReport = (
    studentData: Omit<Student, 'id' | 'joinedDate'> & { id?: string },
    reportData: {
      indicators: SkillIndicator[];
      notes: string;
      evaluationDate: string;
      attendancePercent: number;
      totalSessions: number;
    }
  ): string => {
    const previewAssignedId = candidateNextId || '';
    if (currentUser?.role !== 'admin') {
      showToast('Akses ditolak: Hanya Admin yang berwenang mendaftarkan siswa baru.', 'error');
      return '';
    }
    if (!isClientStudentRegistrationEnabled()) {
      showToast(CLIENT_REGISTRATION_DISABLED_MESSAGE, 'error');
      return '';
    }

    (async () => {
      const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : '';
      if (!idToken) {
        throw new Error('Sesi Firebase Auth Admin tidak ditemukan. Silakan login ulang sebagai Admin.');
      }
      const res = await backendApi.registerStudentByAdmin(
        {
          ...studentData,
          registrationStatus: 'DISETUJUI',
          verifiedBy: currentUser?.name || 'Admin BFA',
        },
        idToken
      );
      if (!res?.success || !res?.student) {
        throw new Error(res?.error?.message || 'Gagal mendaftarkan siswa baru melalui server.');
      }
      return res.student as Student;
    })()
      .then((newStudent) => {
        const newRep: StudentReport = {
          studentId: newStudent.id,
          skillIndicators: reportData.indicators,
          coachNotes: reportData.notes,
          evaluationDate: reportData.evaluationDate,
          attendancePercent: reportData.attendancePercent,
          totalSessions: reportData.totalSessions,
        };

        setStudents((prev) => [newStudent, ...prev]);

        setStudentReports((prev) => ({
          ...prev,
          [newStudent.id]: newRep,
        }));

        saveReportToFirestore(newStudent.id, newRep).catch((e) => console.warn('Firestore report sync:', e));
        peekNextStudentId().then((id) => setCandidateNextId(id));

        showToast(
          `✓ Siswa baru ${newStudent.name} (${newStudent.id}) & E-Rapport berhasil disimpan online!`,
          'success'
        );
      })
      .catch((err) => {
        console.error('[Backend] Gagal menambahkan siswa baru dengan rapor:', err);
        showToast(`Gagal mendaftarkan siswa baru: ${err?.message || 'Error alokasi nomor ID'}`, 'error');
      });

    return previewAssignedId;
  };

  // Send WhatsApp Report for a specific student
  const handleSendWhatsAppForStudent = (student: Student, report: StudentReport) => {
    const totalScore = report.skillIndicators.reduce((acc, curr) => acc + curr.score, 0);
    const ovrRating = Math.round(totalScore / (report.skillIndicators.length || 1));

    let phoneNum = student.phone.replace(/[^0-9]/g, '');
    if (phoneNum.startsWith('0')) {
      phoneNum = '62' + phoneNum.substring(1);
    }

    const message = 
`*BINTANG FUTSAL ACADEMY*
*KARAWANG • 13 PERFORMANCE RADAR*
━━━━━━━━━━━━━━━━━━━━
Yth. ${student.parentName},

Berikut laporan performa & evaluasi resmi atlet BFA:
• *Nama Siswa*: ${student.name}
• *ID Siswa*: ${student.id}
• *Kelompok*: ${student.classGroupId} (#${student.jerseyNumber} - ${student.position})
• *Tempat, Tgl Lahir*: ${student.birthPlace || 'Karawang'}, ${formatDateIndo(student.birthDate)}
• *OVR Rating*: *${ovrRating}*
• *Kehadiran*: ${report.attendancePercent || 100}% (${report.totalSessions || 17} Sesi)

*⚽ TEKNIK (SKILLS)*:
- Passing: ${report.skillIndicators.find((i) => i.key === 'pass')?.score ?? 83}
- Ball Control: ${report.skillIndicators.find((i) => i.key === 'ctrl')?.score ?? 81}
- Dribbling: ${report.skillIndicators.find((i) => i.key === 'drib')?.score ?? 84}
- Shooting: ${report.skillIndicators.find((i) => i.key === 'shoot')?.score ?? 80}

*🏃 FISIK & MOTORIK*:
- Stamina: ${report.skillIndicators.find((i) => i.key === 'stamina')?.score ?? 80}
- Kelincahan: ${report.skillIndicators.find((i) => i.key === 'kelincahan')?.score ?? 88}
- Koordinasi: ${report.skillIndicators.find((i) => i.key === 'koordinasi')?.score ?? 88}
- Keseimbangan: ${report.skillIndicators.find((i) => i.key === 'keseimbangan')?.score ?? 84}

*🧠 MENTAL & SIKAP*:
- Percaya Diri: ${report.skillIndicators.find((i) => i.key === 'p_diri')?.score ?? 85}
- Fokus: ${report.skillIndicators.find((i) => i.key === 'fokus')?.score ?? 82}
- Disiplin: ${report.skillIndicators.find((i) => i.key === 'disiplin')?.score ?? 85}
- Kerja Sama: ${report.skillIndicators.find((i) => i.key === 'k_sama')?.score ?? 82}
- Sportivitas: ${report.skillIndicators.find((i) => i.key === 'sportif')?.score ?? 85}

*CATATAN COACHING STAFF*:
"${report.coachNotes}"

Official Performance Report • BFA Karawang
#WeGrowTogether`;

    const encodedMessage = encodeURIComponent(message);
    const waUrl = `https://api.whatsapp.com/send?phone=${phoneNum}&text=${encodedMessage}`;
    window.open(waUrl, '_blank');
    showToast(`Membuka WhatsApp ke wali ${student.name} (${student.phone})...`, 'success');
  };

  // Parent Payment Confirmation (Awaiting Admin Verification - No direct Firestore mutations)
  const handleParentPaymentSuccess = async (
    method: string, 
    trxId: string, 
    request?: PaymentVerificationRequest
  ) => {
    const targetStudent = activeParentStudent;
    if (!targetStudent) return;

    if (request) {
      setPaymentVerificationRequests((prev) => [
        request,
        ...prev.filter((r) => r.id !== request.id),
      ]);
    }

    // Hitung total tagihan aktif yang diajukan konfirmasi
    const unpaidChildInvoices = invoices.filter(
      (inv) => inv.studentId === targetStudent.id && inv.status !== 'LUNAS'
    );
    const totalSubmitted = unpaidChildInvoices.reduce((sum, inv) => {
      const remaining = inv.remainingAmount !== undefined ? inv.remainingAmount : inv.amount;
      return sum + Math.max(0, remaining);
    }, 0);

    // Keamanan: TIDAK memanggil processInvoicePaymentTransaction dan TIDAK memutasi invoices/cashMutations.
    // Tagihan tetap berstatus BELUM BAYAR / SEBAGIAN sampai Admin memverifikasi dana masuk di menu Keuangan.
    if (totalSubmitted > 0) {
      showToast(
        `✓ Konfirmasi pembayaran (${method} - Ref: ${trxId}) ananda ${targetStudent.name} sebesar Rp${totalSubmitted.toLocaleString('id-ID')} terkirim. Menunggu verifikasi Admin BFA.`,
        'info'
      );
    } else {
      showToast(
        `Seluruh tagihan ananda ${targetStudent.name} sudah berstatus LUNAS.`,
        'info'
      );
    }
  };

  // Camera Capture Handler
  const handleCameraCapture = (dataUrl: string, target: 'photo' | 'kk' | 'akte' | 'kia' | 'ijazah') => {
    setCapturedCameraData({
      dataUrl,
      target,
      timestamp: Date.now(),
    });

    if (target === 'photo') {
      showToast('✓ Foto profil dari live kamera berhasil dipasang ke formulir!', 'success');
    } else {
      showToast(`✓ Dokumen ${target.toUpperCase()} dari live kamera siap disimpan!`, 'success');
    }
  };

  const handleOpenDetail = (st: Student) => {
    setStudentForDetail(st);
    setIsStudentDetailOpen(true);
  };

  const handleEditFromDetail = (st: Student) => {
    setIsStudentDetailOpen(false);
    setStudentToEdit(st);
    setIsStudentFormOpen(true);
  };

  // Archive Student Handler (Safe soft-delete: updates status to Non-Aktif, preserving student doc & all history)
  const handleArchiveStudent = async (student: Student) => {
    const updatedStudent: Student = {
      ...student,
      status: 'Non-Aktif',
    };

    try {
      await saveStudentToFirestore(updatedStudent);

      setStudents((prev) =>
        prev.map((s) => (s.id === student.id ? updatedStudent : s))
      );

      setIsStudentDetailOpen(false);
      showToast(`✓ Siswa ${student.name} (${student.id}) berhasil diarsipkan (Non-Aktif). Seluruh data & histori tetap tersimpan aman.`, 'success');
    } catch (err: any) {
      console.error('[Firestore] Gagal mengarsipkan siswa:', err);
      showToast(`Gagal mengarsipkan siswa: ${err?.message || 'Error koneksi database'}`, 'error');
    }
  };

  // Reactivate Student Handler
  const handleReactivateStudent = async (student: Student) => {
    const updatedStudent: Student = {
      ...student,
      status: 'Aktif',
    };

    try {
      await saveStudentToFirestore(updatedStudent);

      setStudents((prev) =>
        prev.map((s) => (s.id === student.id ? updatedStudent : s))
      );

      setIsStudentDetailOpen(false);
      showToast(`✓ Siswa ${student.name} (${student.id}) berhasil diaktifkan kembali!`, 'success');
    } catch (err: any) {
      console.error('[Firestore] Gagal mengaktifkan kembali siswa:', err);
      showToast(`Gagal mengaktifkan kembali siswa: ${err?.message || 'Error koneksi database'}`, 'error');
    }
  };

  // Permanent Delete Handler for Inactive / Archived Students
  const handleDeleteStudent = async (student: Student): Promise<void> => {
    // 1. Strict Security Guard: Only Admin role can perform permanent deletion
    if (currentUser?.role !== 'admin') {
      showToast('Akses ditolak: Hanya Admin yang berwenang menghapus data siswa.', 'error');
      throw new Error('Akses ditolak: Hanya Admin yang berwenang.');
    }

    // 2. Strict Status Guard: Never allow deleting Active students
    if (student.status === 'Aktif') {
      showToast(`Penghapusan ditolak: Siswa ${student.name} masih berstatus Aktif. Siswa Aktif tidak boleh dihapus melalui fitur ini.`, 'error');
      throw new Error('Siswa berstatus Aktif tidak boleh dihapus.');
    }

    // 3. Strict ID Validation: ID must exist and be valid string
    if (!student.id || typeof student.id !== 'string' || !student.id.trim()) {
      showToast('Error: Dokumen siswa tidak memiliki ID yang valid.', 'error');
      throw new Error('ID Siswa tidak valid.');
    }

    try {
      showToast(`Menghapus arsip siswa ${student.name} (${student.id}) dari database...`, 'info');

      // 4. Delete student document directly from Firestore (no cascade)
      await deleteStudentFromFirestore(student.id);

      // 5. Update local state in memory (scoped cache updated reactively via useEffect)
      setStudents((prev) => prev.filter((s) => s.id !== student.id));

      setIsStudentDetailOpen(false);
      showToast(`✓ Siswa ${student.name} (${student.id}) berhasil dihapus permanen dari arsip. Riwayat tagihan, pembayaran, dan Buku Kas tetap utuh.`, 'success');
    } catch (err: any) {
      console.error('[Firestore] Gagal menghapus permanen siswa:', err);
      showToast(`Gagal menghapus siswa ${student.name}: ${err?.message || 'Error koneksi database'}. Data tetap dipertahankan.`, 'error');
      throw err;
    }
  };

  const handleSetStudentPasswordByAdmin = async (studentId: string, newPass: string): Promise<void> => {
    const cleanPass = (newPass || '').trim();
    if (!cleanPass || cleanPass.length < 6) {
      throw new Error('Kata sandi baru minimal harus 6 karakter.');
    }
    const targetStudent = students.find((s) => s.id === studentId);
    if (!targetStudent) {
      throw new Error('Data siswa tidak ditemukan.');
    }
    const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : '';
    if (!idToken) {
      throw new Error('Sesi Firebase Admin tidak aktif. Silakan login ulang.');
    }

    // 1. Simpan melalui endpoint backend Admin-only ke /students/{id}/private/security
    await backendApi.setStudentPassword(
      studentId,
      cleanPass,
      currentUser?.name || 'Admin BFA',
      idToken
    );

    const updatedStudent: Student = {
      ...targetStudent,
      hasCustomPassword: true,
      customPassword: undefined,
    };

    // 2. Hanya setelah backend berhasil: perbarui state lokal React tanpa menyimpan sandi plaintext ke localStorage
    setStudents((prev) =>
      prev.map((s) => (s.id === studentId ? updatedStudent : s))
    );

    if (studentForDetail && studentForDetail.id === studentId) {
      setStudentForDetail(updatedStudent);
    }
  };

  const handleResetStudentPassword = async (studentId: string, newPass: string): Promise<void> => {
    await handleSetStudentPasswordByAdmin(studentId, newPass);
  };

  const handleResetAdminPassword = (_newPass: string) => {
    // Fail-closed: Admin password reset must be handled via Firebase Auth
  };

  // Switch active child for authenticated multi-student family accounts (NEW-M-02: server-verified)
  const handleSwitchStudent = async (newStudentId: string) => {
    const cleanNewId = newStudentId.trim().toUpperCase();
    const targetCandidate =
      parentSiblings.find((s) => s.id && s.id.trim().toUpperCase() === cleanNewId) ||
      students.find((s) => s.id && s.id.trim().toUpperCase() === cleanNewId);
    if (!targetCandidate) {
      showToast('Data ananda tidak ditemukan dalam daftar saudara terverifikasi.', 'error');
      return;
    }

    // Authenticated Firebase ID Token is mandatory to switch sibling (no passwordless re-login)
    const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : '';
    if (!idToken) {
      showToast('Sesi Firebase Auth tidak aktif. Silakan login kembali.', 'error');
      return;
    }

    try {
      const res = await backendApi.switchParentStudent(cleanNewId, idToken);
      if (!res || !res.success || !res.token || res.token.startsWith('bfa_parent_token_')) {
        showToast(res?.message || 'Gagal memperbarui token Firebase Auth untuk beralih akun anak.', 'error');
        return;
      }

      await signInWithCustomToken(auth, res.token);

      // Clear previous child's finance/attendance views before new subscription hydrates
      setInvoices([]);
      setAttendances([]);
      setPaymentVerificationRequests([]);

      if (Array.isArray(res.siblings) && res.siblings.length > 0) {
        setAuthParentSiblings(res.siblings);
      }

      const resolvedUser = res.user;
      const updatedUser: AuthUser = {
        ...currentUser!,
        studentId: resolvedUser?.studentId || targetCandidate.id,
        studentName: resolvedUser?.studentName || targetCandidate.name,
        studentIds:
          Array.isArray(res.siblings) && res.siblings.length > 0
            ? res.siblings.map((s: AuthenticatedSiblingSummary) => s.id)
            : currentUser?.studentIds,
        name: resolvedUser?.name || targetCandidate.parentName || currentUser!.name,
        emailOrPhone: resolvedUser?.phone || targetCandidate.phone || currentUser!.emailOrPhone,
      };
      setCurrentUser(updatedUser);
      showToast(
        `✓ Berhasil beralih ke portal ananda ${updatedUser.studentName} (${updatedUser.studentId}).`,
        'success'
      );
    } catch (tokenErr: any) {
      console.warn('[SwitchStudent] Pembaruan Firebase Custom Token gagal:', tokenErr);
      showToast(
        tokenErr?.message || 'Gagal memperbarui sesi Firebase Auth saat beralih akun anak.',
        'error'
      );
    }
  };

  // 1. Initial Auth State Verification screen (Fail-closed loading indicator)
  if (authState === 'checking') {
    return (
      <div className="min-h-screen bg-[#0A192F] flex flex-col items-center justify-center p-4">
        <div className="w-12 h-12 border-4 border-amber-400 border-t-transparent rounded-full animate-spin mb-4" />
        <p className="text-white text-sm font-semibold tracking-wide">Memeriksa Sesi BFA HUB...</p>
      </div>
    );
  }

  // 2. If user is unauthenticated or has no valid session, render the Dedicated Login Page!
  if (authState === 'unauthenticated' || !currentUser) {
    return (
      <>
        <LoginPage
          students={students}
          onLogin={handleLogin}
          onShowToast={showToast}
          onOpenRegister={handleOpenAddStudent}
          isRegistrationEnabled={STUDENT_REGISTRATION_ENABLED}
          prefilledIdentifier={registeredStudentId}
          onResetStudentPassword={handleResetStudentPassword}
          onResetAdminPassword={handleResetAdminPassword}
          cloudSyncStatus={cloudSyncStatus}
        />

        <StudentFormModal
          isOpen={isStudentFormOpen}
          editStudent={null}
          nextStudentId={candidateNextId}
          isRegistrationEnabled={STUDENT_REGISTRATION_ENABLED}
          onClose={() => setIsStudentFormOpen(false)}
          onSubmit={handleRegisterNewMemberFromLogin}
          onOpenLiveCamera={(target) => {
            setCameraTarget(target);
            setIsCameraOpen(true);
          }}
          capturedItem={capturedCameraData}
        />

        <CameraModal
          isOpen={isCameraOpen}
          target={cameraTarget}
          onClose={() => setIsCameraOpen(false)}
          onCapture={handleCameraCapture}
        />

        <RegistrationSubmittedModal
          isOpen={isRegistrationSubmittedOpen}
          student={newlyRegisteredStudent}
          onClose={() => {
            setIsRegistrationSubmittedOpen(false);
          }}
        />

        <ToastContainer toasts={toasts} onDismiss={handleDismissToast} />
      </>
    );
  }

  return (
    <div className="bg-slate-50 text-slate-800 min-h-screen flex flex-col font-sans selection:bg-orange-500 selection:text-white">
      {/* Top Header - Role is locked without free switcher button */}
      <Header
        role={role}
        currentUser={currentUser}
        onLogoClick={() => handleNavigate(role === 'admin' ? 'dashboard' : role === 'coach' ? 'attendance' : 'parent-dashboard')}
        onLogout={handleLogout}
        parentSiblings={parentSiblings}
        onSwitchStudent={handleSwitchStudent}
        activeStudentId={activeParentStudent?.id}
      />

      {/* Main Container - maximized width for modern PC screens */}
      <div className="flex-1 flex w-full max-w-[1600px] 2xl:max-w-[1800px] mx-auto px-4 sm:px-6 lg:px-8 py-6 gap-6">
        {/* Desktop Sidebar & Mobile Bottom Nav */}
        <Sidebar
          role={role}
          currentRoute={currentRoute}
          onNavigate={handleNavigate}
          onOpenRecordCash={() => setIsRecordCashOpen(true)}
          onOpenFingerprint={() => setIsFingerprintOpen(true)}
          pendingRegistrationsCount={students.filter((s) => s.registrationStatus === 'MENUNGGU_VERIFIKASI').length}
          pendingPaymentVerificationsCount={pendingPaymentVerificationsCount}
        />

        {/* Main Content Viewport */}
        <main className="flex-1 pb-20 md:pb-6 min-w-0">
          {role === 'admin' && (
            <>
              {currentRoute === 'dashboard' && (
                <AdminDashboardView
                  students={students}
                  cashMutations={cashMutations}
                  invoices={invoices}
                  attendances={attendances}
                  schedules={schedules}
                  pendingPaymentVerificationsCount={pendingPaymentVerificationsCount}
                  onNavigate={handleNavigate}
                  onOpenRecordCash={() => setIsRecordCashOpen(true)}
                  onOpenFingerprint={() => setIsFingerprintOpen(true)}
                  onGenerateInvoices={handleGenerateMonthlyInvoices}
                  onOpenCreateSchedule={handleOpenAddSchedule}
                  onEditSchedule={handleOpenEditSchedule}
                  onDeleteSchedule={handleDeleteSchedule}
                  onViewParentDashboard={() => {
                    setRole('parent');
                    setCurrentRoute('parent-dashboard');
                  }}
                  cloudSyncStatus={cloudSyncStatus}
                  onRetrySync={handleManualSyncCloud}
                />
              )}

              {currentRoute === 'registrations' && (
                <AdminRegistrationsView
                  students={students}
                  onApprove={handleApproveRegistration}
                  onReject={handleRejectRegistration}
                  onShowToast={showToast}
                  adminName={currentUser?.name || 'Admin BFA'}
                />
              )}

              {currentRoute === 'payment-verifications' && (
                <AdminPaymentVerificationsView
                  verificationRequests={paymentVerificationRequests}
                  invoices={invoices}
                  onApprove={handleApprovePaymentVerification}
                  onReject={handleRejectPaymentVerification}
                  onShowToast={showToast}
                  adminName={currentUser?.name || 'Admin BFA'}
                />
              )}

              {currentRoute === 'students' && (
                <AdminStudentsView
                  students={students}
                  onOpenAddStudent={handleOpenAddStudent}
                  onOpenEditStudent={(st) => {
                    setStudentToEdit(st);
                    setIsStudentFormOpen(true);
                  }}
                  onOpenDetailStudent={handleOpenDetail}
                  onArchiveStudent={handleArchiveStudent}
                  onReactivateStudent={handleReactivateStudent}
                  onDeleteStudent={handleDeleteStudent}
                  cloudSyncStatus={cloudSyncStatus}
                  onRetrySync={handleManualSyncCloud}
                  isRegistrationEnabled={STUDENT_REGISTRATION_ENABLED}
                />
              )}

              {currentRoute === 'coaches' && (
                <AdminCoachesView
                  coaches={coaches}
                  onSaveCoach={handleSaveCoach}
                  onToggleCoachStatus={handleToggleCoachStatus}
                  isReadOnlyPreview={!WRITE_ENABLED}
                />
              )}

              {currentRoute === 'keuangan' && (
                <AdminKeuanganView
                  cashMutations={cashMutations}
                  invoices={invoices}
                  students={students}
                  onOpenRecordCash={() => setIsRecordCashOpen(true)}
                  onDeleteMutation={handleDeleteMutation}
                  onMarkInvoicePaid={handleMarkInvoicePaid}
                  onProcessPayment={handleProcessPayment}
                  onCancelInvoicePayment={handleCancelInvoicePayment}
                  onShowReceipt={(inv) => {
                    setInvoiceForReceipt(inv);
                    setIsReceiptOpen(true);
                  }}
                  onGenerateInvoices={handleGenerateMonthlyInvoices}
                />
              )}

              {currentRoute === 'erapport' && (
                <AdminERapportView
                  students={students}
                  studentReports={studentReports}
                  attendances={attendances}
                  onSaveReportForStudent={handleSaveReportForStudent}
                  onSaveFullReportForStudent={handleSaveFullReportForStudent}
                  onAddNewStudentWithReport={handleAddNewStudentWithReport}
                  onSendWhatsApp={handleSendWhatsAppForStudent}
                  onOpenEditReportForStudent={handleOpenEditReportForStudent}
                  onShowToast={showToast}
                  isParentView={false}
                  isRegistrationEnabled={STUDENT_REGISTRATION_ENABLED}
                />
              )}

              {currentRoute === 'attendance' && (
                <AdminAttendanceView
                  attendances={attendances}
                  students={students}
                  schedules={schedules}
                  onOpenFingerprint={() => setIsFingerprintOpen(true)}
                  onOpenCreateSchedule={handleOpenAddSchedule}
                  onEditSchedule={handleOpenEditSchedule}
                  onDeleteSchedule={handleDeleteSchedule}
                  onQuickMarkAttendance={handleQuickMarkAttendance}
                  onDeleteAttendance={handleDeleteAttendance}
                  onManualAttendanceSubmit={(studentId, date, time, status, notes) =>
                    handleFingerprintSubmit(studentId, date, time, status, notes, 'MANUAL')
                  }
                  onBatchManualAttendanceSubmit={handleBatchManualAttendanceSubmit}
                  onRetryInvoices={handleRetryInvoices}
                />
              )}

              {currentRoute === 'fingerprint' && (
                <AdminFingerprintView
                  onOpenFingerprint={() => setIsFingerprintOpen(true)}
                  onShowToast={showToast}
                />
              )}

              {currentRoute === 'invoices' && (
                <AdminInvoicesView
                  invoices={invoices}
                  verificationRequests={paymentVerificationRequests}
                  onNavigate={handleNavigate}
                  onGenerateInvoices={handleGenerateMonthlyInvoices}
                  onMarkInvoicePaid={handleMarkInvoicePaid}
                  onProcessPayment={handleProcessPayment}
                  onCancelInvoicePayment={handleCancelInvoicePayment}
                  onShowReceipt={(inv) => {
                    setInvoiceForReceipt(inv);
                    setIsReceiptOpen(true);
                  }}
                  onDeleteInvoice={handleDeleteInvoice}
                />
              )}
            </>
          )}

          {role === 'coach' && (
            <>
              {currentRoute === 'students' && (
                <AdminStudentsView
                  students={visibleStudents}
                  onOpenAddStudent={() => {}}
                  onOpenEditStudent={() => {}}
                  onOpenDetailStudent={handleOpenDetail}
                  cloudSyncStatus={cloudSyncStatus}
                  onRetrySync={handleManualSyncCloud}
                  isReadOnly={true}
                />
              )}

              {currentRoute === 'erapport' && (
                <AdminERapportView
                  students={visibleStudents}
                  studentReports={studentReports}
                  attendances={attendances}
                  onSaveReportForStudent={handleSaveReportForStudent}
                  onSaveFullReportForStudent={handleSaveFullReportForStudent}
                  onSendWhatsApp={handleSendWhatsAppForStudent}
                  onOpenEditReportForStudent={handleOpenEditReportForStudent}
                  onShowToast={showToast}
                  isParentView={false}
                  isRegistrationEnabled={false}
                  isReadOnly={true}
                />
              )}

              {currentRoute === 'attendance' && (
                <AdminAttendanceView
                  attendances={attendances}
                  students={visibleStudents}
                  schedules={schedules}
                  onOpenFingerprint={() => setIsFingerprintOpen(true)}
                  onQuickMarkAttendance={handleQuickMarkAttendance}
                  onManualAttendanceSubmit={(studentId, date, time, status, notes) =>
                    handleFingerprintSubmit(studentId, date, time, status, notes, 'MANUAL')
                  }
                  onBatchManualAttendanceSubmit={handleBatchManualAttendanceSubmit}
                />
              )}

              {currentRoute === 'fingerprint' && (
                <AdminFingerprintView
                  onOpenFingerprint={() => setIsFingerprintOpen(true)}
                  onShowToast={showToast}
                />
              )}
            </>
          )}

          {role === 'parent' && (
            <>
              {!activeParentStudent ? (
                <div className="max-w-md mx-auto my-12 bg-white p-8 rounded-3xl border border-rose-200 shadow-md text-center space-y-4">
                  <div className="w-14 h-14 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center mx-auto font-bold shadow-xs">
                    <AlertCircle className="w-8 h-8" />
                  </div>
                  <h2 className="text-lg font-black text-slate-900 tracking-tight">
                    Data Siswa Tidak Ditemukan
                  </h2>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Sistem tidak menemukan data atlet resmi yang terhubung dengan akun Anda ({currentUser?.emailOrPhone || currentUser?.studentId || 'Wali'}). Demi perlindungan privasi, sistem tidak menampilkan data siswa lain.
                  </p>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="w-full py-2.5 px-4 bg-[#0F274E] hover:bg-blue-950 text-white font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-2"
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Keluar & Login Kembali</span>
                  </button>
                </div>
              ) : (
                <>
                  {currentRoute === 'parent-dashboard' && (
                    <ParentDashboardView
                      student={activeParentStudent}
                      allStudents={parentSiblings.length > 0 ? parentSiblings : students}
                      invoices={invoices}
                      attendances={attendances}
                      schedules={schedules}
                      verificationRequests={paymentVerificationRequests}
                      onNavigate={handleNavigate}
                      onOpenDetailStudent={handleOpenDetail}
                      onSwitchStudent={handleSwitchStudent}
                      onUpdatePassword={async (studentId, currentPass, newPass) => {
                        try {
                          const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : '';
                          if (!idToken) {
                            throw new Error('Sesi autentikasi portal tidak aktif. Silakan login ulang.');
                          }
                          await backendApi.changeParentStudentPassword(
                            studentId,
                            currentPass,
                            newPass,
                            idToken
                          );
                          return true;
                        } catch (err: any) {
                          const msg = String(err?.message || '');
                          if (
                            msg.toLowerCase().includes('saat ini salah') ||
                            msg.toLowerCase().includes('password lama salah') ||
                            msg.includes('INVALID_CREDENTIALS')
                          ) {
                            return false;
                          }
                          throw err;
                        }
                      }}
                      onShowToast={showToast}
                    />
                  )}

                  {currentRoute === 'parent-attendance' && (
                    <ParentAttendanceView
                      student={activeParentStudent}
                      invoices={invoices}
                      attendances={attendances}
                      schedules={schedules}
                      onNavigate={handleNavigate}
                    />
                  )}

                  {currentRoute === 'parent-payment' && (
                    <ParentPaymentView
                      student={activeParentStudent}
                      invoices={invoices}
                      onNavigate={handleNavigate}
                      onPaymentSuccess={handleParentPaymentSuccess}
                      onShowToast={showToast}
                    />
                  )}

                  {currentRoute === 'parent-payments' && (
                    <ParentPaymentsHistoryView
                      student={activeParentStudent}
                      invoices={invoices}
                      verificationRequests={paymentVerificationRequests}
                      onNavigate={handleNavigate}
                      onShowReceipt={(inv) => {
                        setInvoiceForReceipt(inv);
                        setIsReceiptOpen(true);
                      }}
                    />
                  )}

                  {currentRoute === 'parent-report' && (
                    <AdminERapportView
                      students={students}
                      currentStudentId={activeParentStudent.id}
                      studentReports={studentReports}
                      attendances={attendances}
                      onSaveReportForStudent={handleSaveReportForStudent}
                      onSendWhatsApp={handleSendWhatsAppForStudent}
                      onOpenEditReportForStudent={handleOpenEditReportForStudent}
                      onShowToast={showToast}
                      isParentView={true}
                    />
                  )}
                </>
              )}
            </>
          )}
        </main>
      </div>

      {/* Global Modals */}
      <RecordCashModal
        isOpen={isRecordCashOpen}
        onClose={() => setIsRecordCashOpen(false)}
        onSubmit={handleAddCashMutation}
      />

      <FingerprintModal
        isOpen={isFingerprintOpen}
        students={role === 'coach' ? visibleStudents : students}
        schedules={schedules}
        onClose={() => setIsFingerprintOpen(false)}
        onSubmit={handleFingerprintSubmit}
      />

      <StudentFormModal
        isOpen={isStudentFormOpen}
        editStudent={studentToEdit}
        nextStudentId={candidateNextId}
        isRegistrationEnabled={STUDENT_REGISTRATION_ENABLED}
        onClose={() => {
          setIsStudentFormOpen(false);
          setStudentToEdit(null);
        }}
        onSubmit={handleSaveStudent}
        onOpenLiveCamera={(target) => {
          setCameraTarget(target);
          setIsCameraOpen(true);
        }}
        capturedItem={capturedCameraData}
        isParentRole={role === 'parent'}
      />

      <StudentDetailModal
        isOpen={isStudentDetailOpen}
        student={
          role === 'coach' && studentForDetail
            ? sanitizeStudentForClient(studentForDetail, 'coach')
            : studentForDetail
        }
        skillIndicators={
          studentForDetail
            ? studentReports[studentForDetail.id]?.skillIndicators || INITIAL_SKILL_INDICATORS
            : INITIAL_SKILL_INDICATORS
        }
        invoices={invoices}
        attendances={attendances}
        onClose={() => setIsStudentDetailOpen(false)}
        onEdit={role === 'admin' ? handleEditFromDetail : undefined}
        onArchive={role === 'admin' ? handleArchiveStudent : undefined}
        onReactivate={role === 'admin' ? handleReactivateStudent : undefined}
        onDelete={role === 'admin' ? handleDeleteStudent : undefined}
        onSetCustomPassword={role === 'admin' ? handleSetStudentPasswordByAdmin : undefined}
        onShowToast={showToast}
        isReadOnly={role === 'coach'}
      />

      <EditReportModal
        isOpen={isEditReportOpen}
        studentName={editingReportStudent?.name}
        studentId={editingReportStudent?.id}
        initialIndicators={editingReportIndicators}
        initialNotes={editingReportNotes}
        initialEvaluationDate={
          editingReportStudent ? studentReports[editingReportStudent.id]?.evaluationDate : undefined
        }
        initialAttendancePercent={
          editingReportStudent ? studentReports[editingReportStudent.id]?.attendancePercent : 0
        }
        initialTotalSessions={
          editingReportStudent ? studentReports[editingReportStudent.id]?.totalSessions : 0
        }
        onClose={() => setIsEditReportOpen(false)}
        onSubmit={(inds, nts, evalDate, attPercent, totSessions) => {
          if (editingReportStudent) {
            handleSaveReportForStudent(
              editingReportStudent.id,
              inds,
              nts,
              evalDate,
              attPercent,
              totSessions
            );
          }
        }}
      />

      <ReceiptModal
        isOpen={isReceiptOpen}
        invoice={invoiceForReceipt}
        onClose={() => setIsReceiptOpen(false)}
      />

      <CameraModal
        isOpen={isCameraOpen}
        target={cameraTarget}
        onClose={() => setIsCameraOpen(false)}
        onCapture={handleCameraCapture}
      />

      <GenerateInvoiceModal
        isOpen={isGenerateInvoiceModalOpen}
        students={students}
        invoices={invoices}
        onClose={() => setIsGenerateInvoiceModalOpen(false)}
        onConfirm={handleConfirmGenerateInvoices}
      />

      <CreateScheduleModal
        isOpen={isCreateScheduleOpen}
        scheduleToEdit={scheduleToEdit}
        onClose={() => {
          setIsCreateScheduleOpen(false);
          setScheduleToEdit(null);
        }}
        onSubmit={handleSaveSchedule}
        coaches={
          role === 'coach'
            ? coaches.map((c) => sanitizeCoachForClient(c, 'coach'))
            : coaches
        }
      />

      {/* Newly Registered Student Barcode Pass Modal */}
      <StudentBarcodeModal
        isOpen={isNewStudentBarcodeOpen}
        student={newlyRegisteredStudent}
        isNewRegistration={true}
        onClose={() => {
          setIsNewStudentBarcodeOpen(false);
          setNewlyRegisteredStudent(null);
        }}
      />

      {/* Toast Notification Container */}
      <ToastContainer toasts={toasts} onDismiss={handleDismissToast} />
    </div>
  );
}
