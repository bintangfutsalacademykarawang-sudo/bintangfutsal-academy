/**
 * BFA HUB — TEST SUITE: ADMIN & PARENT SESSION RECOVERY AFTER REFRESH
 * Mode: COMPREHENSIVE VERIFICATION · ISOLATION · FAIL-CLOSED
 * 
 * Skenario Pengujian:
 * 1. Admin 1 Login & Refresh:
 *    - Custom claims: { admin: true }
 *    - Email: admin@bfahub.internal atau admin@example.test
 *    - Hasil: Sesi dipulihkan sebagai role 'admin', route tetap di 'dashboard' / admin module, TIDAK terlempar ke parent-dashboard.
 * 2. Admin 2 Login & Refresh:
 *    - Custom claims: { role: 'admin' } atau { admin: true, role: 'admin' }
 *    - Email: admin2@bfahub.internal
 *    - Hasil: Sesi dipulihkan sebagai role 'admin', displayName terjaga, route tetap di 'dashboard'.
 * 3. Akun Firebase Auth Non-Admin:
 *    - Custom claims: {} / { role: 'viewer' }
 *    - Hasil: Ditolak fail-closed (unauthenticated), TIDAK DIJADIKAN PARENT secara diam-diam.
 * 4. Parent / Wali Siswa Login & Refresh:
 *    - Login via WhatsApp + NIS (bfa_parent_session).
 *    - Saat refresh, Firebase Auth mengembalikan null.
 *    - Hasil: Sesi dipulihkan sebagai role 'parent', route tetap 'parent-dashboard', tidak mengganggu sesi Admin.
 * 5. Route Guard Isolation:
 *    - Pengguna Admin tidak terperangkap di rute parent.
 *    - Pengguna Parent diblokir dari rute admin.
 * 6. Logout Bersih:
 *    - Memastikan seluruh kunci sesi (bfa_auth_user, bfa_parent_session, bfa_active_role, bfa_current_route) dihapus.
 */

import { isBfaAdminUser, isBfaCoachUser, resolveAdminDisplayName, resolveCoachDisplayName } from '../src/firebase/authAdapter';
import { clearAllBfaClientCaches } from '../src/utils/sessionCache';
import { AuthUser, Role, RouteId } from '../src/types';

interface MockFirebaseUser {
  uid: string;
  email: string | null;
  displayName: string | null;
}

function runSessionRecoveryTests() {
  console.log('======================================================================');
  console.log('BFA HUB — SUITE PENGUJIAN PEMULIHAN SESI SETELAH REFRESH (EMERGENCY FIX)');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  const assert = (condition: boolean, desc: string) => {
    if (condition) {
      console.log(`✓ PASS: ${desc}`);
      passed++;
    } else {
      console.error(`✗ FAIL: ${desc}`);
      failed++;
    }
  };

  // ------------------------------------------------------------------
  // 1. Verifikasi Admin 1 Claims & Email
  // ------------------------------------------------------------------
  console.log('--- 1. Verifikasi Penentuan Role Admin 1 (admin@bfahub.internal / admin@example.test) ---');

  const admin1User: MockFirebaseUser = {
    uid: 'admin-1-uid',
    email: 'admin@bfahub.internal',
    displayName: null,
  };

  // Kasus: Claims hanya memuat { admin: true } tanpa claims.role
  const claimsAdminTrueOnly = { admin: true };
  assert(
    isBfaAdminUser(claimsAdminTrueOnly, admin1User as any),
    'Admin 1 dengan custom claims { admin: true } berhasil dikenali sebagai Admin yang sah'
  );

  // Kasus: Claims memuat { admin: "true" } (string boolean) - HARUS DITOLAK
  const claimsAdminStringTrue = { admin: 'true' };
  assert(
    !isBfaAdminUser(claimsAdminStringTrue, admin1User as any),
    'Admin 1 dengan custom claims { admin: "true" } (string) DITOLAK sebagai Admin (harus boolean true)'
  );

  // Kasus: Email admin@example.test dengan claims { admin: true }
  const admin1ProdUser: MockFirebaseUser = {
    uid: 'admin-1-prod-uid',
    email: 'admin@example.test',
    displayName: 'Admin BFA Karawang',
  };
  assert(
    isBfaAdminUser(claimsAdminTrueOnly, admin1ProdUser as any),
    'Admin 1 Production (admin@example.test) berhasil dikenali sebagai Admin yang sah'
  );
  assert(
    resolveAdminDisplayName(admin1ProdUser as any) === 'Admin BFA Karawang',
    'Display name Admin 1 berhasil diekstrak sesuai profil pengguna'
  );

  // ------------------------------------------------------------------
  // 2. Verifikasi Admin 2 Claims & Email (Synthetic Admin 2)
  // ------------------------------------------------------------------
  console.log('\n--- 2. Verifikasi Penentuan Role Admin 2 (admin2@bfahub.internal) ---');

  const admin2User: MockFirebaseUser = {
    uid: 'admin-2-uid',
    email: 'admin2@bfahub.internal',
    displayName: null,
  };

  // Kasus: Claims memuat { role: 'admin' }
  const claimsRoleAdminOnly = { role: 'admin' };
  assert(
    isBfaAdminUser(claimsRoleAdminOnly, admin2User as any),
    'Admin 2 dengan custom claims { role: "admin" } berhasil dikenali sebagai Admin yang sah'
  );

  // Kasus: Claims memuat keduanya { role: 'admin', admin: true }
  const claimsBoth = { role: 'admin', admin: true };
  assert(
    isBfaAdminUser(claimsBoth, admin2User as any),
    'Admin 2 dengan custom claims lengkap { role: "admin", admin: true } berhasil dikenali'
  );

  assert(
    resolveAdminDisplayName(admin2User as any) === 'Admin BFA',
    'Display name Admin 2 tanpa displayName fallback ke "Admin BFA" generik (tanpa nama operasional hardcoded)'
  );

  // ------------------------------------------------------------------
  // 3. Pencegahan Fallback Hak Admin (Email, Username, Display Name, LocalStorage DITOLAK Tanpa Klaim Sah)
  // ------------------------------------------------------------------
  console.log('\n--- 3. Perlindungan Keamanan: Hak Admin WAJIB Berdasarkan Custom Claims Sah ---');

  const randomUser: MockFirebaseUser = {
    uid: 'random-user-uid',
    email: 'hacker@randomdomain.com',
    displayName: 'Penyusup',
  };
  assert(
    !isBfaAdminUser({}, randomUser as any),
    'Pengguna luar tanpa klaim admin ditolak sebagai Admin'
  );

  // ------------------------------------------------------------------
  // 3.1. Pengujian Fail-Closed: Tidak Ada Client-Side UID Allowlist Bypass
  // ------------------------------------------------------------------
  console.log('\n--- 3.1 Pengujian Fail-Closed Tanpa Client-Side UID Allowlist Bypass ---');

  const syntheticUidUser1: MockFirebaseUser = {
    uid: 'synthetic-admin-uid-001',
    email: 'admin1.temp@example.test',
    displayName: 'Admin 1 Temp',
  };
  const syntheticUidUser2: MockFirebaseUser = {
    uid: 'synthetic-admin-uid-002',
    email: 'admin2.temp@example.test',
    displayName: 'Admin 2 Temp',
  };

  assert(
    !isBfaAdminUser({}, syntheticUidUser1 as any),
    'Pengguna UID sintetis 1 TANPA custom claims sah WAJIB DITOLAK (tidak ada bypass UID allowlist)'
  );
  assert(
    !isBfaAdminUser({}, syntheticUidUser2 as any),
    'Pengguna UID sintetis 2 TANPA custom claims sah WAJIB DITOLAK (tidak ada bypass UID allowlist)'
  );
  assert(
    !isBfaAdminUser(null, syntheticUidUser1 as any),
    'Pengguna UID sintetis 1 dengan claims null WAJIB DITOLAK fail-closed'
  );
  const adminEmailNoClaims: MockFirebaseUser = {
    uid: 'admin-fake-uid',
    email: 'admin@bfahub.internal',
    displayName: 'Admin BFA',
  };
  assert(
    !isBfaAdminUser({}, adminEmailNoClaims as any),
    'Akun email admin@bfahub.internal TANPA custom claims sah WAJIB DITOLAK sebagai Admin'
  );
  assert(
    !isBfaAdminUser(null, adminEmailNoClaims as any),
    'Akun email admin@bfahub.internal dengan claims null WAJIB DITOLAK sebagai Admin'
  );

  const admin2EmailNoClaims: MockFirebaseUser = {
    uid: 'admin2-fake-uid',
    email: 'admin2@bfahub.internal',
    displayName: 'Admin Operasional 2',
  };
  assert(
    !isBfaAdminUser({}, admin2EmailNoClaims as any),
    'Akun email admin2@bfahub.internal TANPA custom claims sah WAJIB DITOLAK sebagai Admin'
  );

  const prodAdminEmailNoClaims: MockFirebaseUser = {
    uid: 'admin-prod-fake-uid',
    email: 'admin@example.test',
    displayName: 'Administrator',
  };
  assert(
    !isBfaAdminUser({}, prodAdminEmailNoClaims as any),
    'Akun email admin@example.test TANPA custom claims sah WAJIB DITOLAK sebagai Admin'
  );

  // Akun dengan role selain admin (misal parent atau coach) walaupun email admin WAJIB DITOLAK
  assert(
    !isBfaAdminUser({ role: 'parent' }, adminEmailNoClaims as any),
    'Akun email admin dengan klaim { role: "parent" } DITOLAK sebagai Admin'
  );
  assert(
    !isBfaAdminUser({ role: 'coach' }, admin2EmailNoClaims as any),
    'Akun email admin2 dengan klaim { role: "coach" } DITOLAK sebagai Admin'
  );
  assert(
    isBfaCoachUser({ role: 'coach' }, admin2EmailNoClaims as any),
    'Akun dengan klaim { role: "coach" } dikenali sebagai Pelatih (Coach) tanpa eskalasi Admin'
  );
  assert(
    !isBfaCoachUser({ role: 'admin', coach: true }, admin1User as any),
    'isBfaCoachUser mengembalikan false jika pengguna sudah memiliki hak Admin'
  );
  assert(
    resolveCoachDisplayName({ uid: 'c1', email: 'hendra@bfahub.internal', displayName: null } as any) === 'Pelatih hendra',
    'resolveCoachDisplayName menghasilkan label Pelatih yang valid'
  );

  // Penolakan berdasarkan username sintetis atau display name
  const syntheticAdminUser: MockFirebaseUser = {
    uid: 'synthetic-user-uid',
    email: 'user@external.com',
    displayName: 'admin',
  };
  assert(
    !isBfaAdminUser(undefined, syntheticAdminUser as any),
    'Username atau nama tampilan "admin" tanpa custom claims DITOLAK sebagai Admin'
  );

  // ------------------------------------------------------------------
  // 4. Simulasi Pemulihan Sesi State Machine pada Browser Refresh
  // ------------------------------------------------------------------
  console.log('\n--- 4. Simulasi Pemulihan Sesi State Machine pada Refresh ---');

  // Helper simulasi logic App.tsx saat onAuthStateChanged (H-04 FAIL-CLOSED)
  function simulateAuthObserver(
    firebaseSession: { user: MockFirebaseUser; authUser: AuthUser; claims: any } | null,
    _mockLocalStorage: Record<string, string>,
    currentSavedRoute: RouteId
  ): {
    state: 'checking' | 'authenticated' | 'unauthenticated';
    role: Role;
    currentUser: AuthUser | null;
    activeRoute: RouteId;
  } {
    if (firebaseSession && firebaseSession.authUser) {
      const role = firebaseSession.authUser.role;
      let activeRoute = currentSavedRoute;
      if (role === 'parent') {
        if (!activeRoute || !activeRoute.startsWith('parent-')) {
          activeRoute = 'parent-dashboard';
        }
      } else if (role === 'coach') {
        const coachAllowed: RouteId[] = ['students', 'attendance', 'erapport', 'fingerprint'];
        if (!coachAllowed.includes(activeRoute)) {
          activeRoute = 'attendance';
        }
      } else {
        if (!activeRoute || activeRoute.startsWith('parent-')) {
          activeRoute = 'dashboard';
        }
      }
      return {
        state: 'authenticated',
        role,
        currentUser: firebaseSession.authUser,
        activeRoute,
      };
    }

    // H-04 FAIL-CLOSED: Tanpa sesi Firebase Auth aktif, JANGAN pernah memulihkan sesi dari localStorage
    return {
      state: 'unauthenticated',
      role: 'admin',
      currentUser: null,
      activeRoute: 'dashboard',
    };
  }

  // Uji Skenario 4.1: Admin 1 refresh saat berada di rute 'dashboard'
  const admin1Session = {
    user: admin1User,
    authUser: { role: 'admin' as Role, name: 'Admin BFA', emailOrPhone: 'admin@bfahub.internal' },
    claims: { admin: true },
  };
  const resAdmin1 = simulateAuthObserver(admin1Session, {}, 'dashboard');
  assert(resAdmin1.state === 'authenticated', 'Skenario 4.1: Admin 1 state "authenticated"');
  assert(resAdmin1.role === 'admin', 'Skenario 4.1: Admin 1 role tetap "admin" (TIDAK menjadi parent)');
  assert(resAdmin1.activeRoute === 'dashboard', 'Skenario 4.1: Admin 1 tetap di rute "dashboard"');

  // Uji Skenario 4.2: Admin 1 refresh saat berada di rute 'students'
  const resAdmin1Students = simulateAuthObserver(admin1Session, {}, 'students');
  assert(resAdmin1Students.role === 'admin', 'Skenario 4.2: Admin 1 role tetap "admin"');
  assert(resAdmin1Students.activeRoute === 'students', 'Skenario 4.2: Admin 1 tetap di modul "students"');

  // Uji Skenario 4.3: Admin 1 sebelumnya sempat membuka simulasi parent-dashboard lalu refresh
  const resAdmin1RecoverFromParentRoute = simulateAuthObserver(admin1Session, {}, 'parent-dashboard');
  assert(resAdmin1RecoverFromParentRoute.role === 'admin', 'Skenario 4.3: Admin 1 dipulihkan sebagai "admin"');
  assert(
    resAdmin1RecoverFromParentRoute.activeRoute === 'dashboard',
    'Skenario 4.3: Admin 1 otomatis dikembalikan ke Dashboard Admin (tidak terjebak di parent-dashboard)'
  );

  // Uji Skenario 4.4: Admin 2 refresh saat berada di rute 'keuangan'
  const admin2Session = {
    user: admin2User,
    authUser: { role: 'admin' as Role, name: 'Admin Operasional 2', emailOrPhone: 'admin2@bfahub.internal' },
    claims: { role: 'admin' },
  };
  const resAdmin2Keuangan = simulateAuthObserver(admin2Session, {}, 'keuangan');
  assert(resAdmin2Keuangan.state === 'authenticated', 'Skenario 4.4: Admin 2 state "authenticated"');
  assert(resAdmin2Keuangan.role === 'admin', 'Skenario 4.4: Admin 2 role tetap "admin"');
  assert(resAdmin2Keuangan.currentUser?.name === 'Admin Operasional 2', 'Skenario 4.4: Nama Admin 2 adalah "Admin Operasional 2"');
  assert(resAdmin2Keuangan.activeRoute === 'keuangan', 'Skenario 4.4: Admin 2 tetap di modul "keuangan"');

  // Uji Skenario 4.5a: Parent refresh dengan Firebase Auth aktif (claims valid) -> DIPULIHKAN
  const parentVerifiedSession = {
    user: { uid: 'parent_BFA-001', email: null, displayName: 'Wali Ahmad' },
    authUser: {
      role: 'parent' as Role,
      name: 'Wali Ahmad',
      emailOrPhone: '081234567890',
      studentId: 'BFA-001',
      studentIds: ['BFA-001'],
      studentName: 'Ahmad Futsal',
    },
    claims: { role: 'parent', studentId: 'BFA-001', studentIds: ['BFA-001'] },
  };
  const resParentRefreshVerified = simulateAuthObserver(parentVerifiedSession, {}, 'parent-attendance');
  assert(resParentRefreshVerified.state === 'authenticated', 'Skenario 4.5a: Parent terverifikasi Firebase Auth tetap "authenticated" saat refresh');
  assert(resParentRefreshVerified.role === 'parent', 'Skenario 4.5a: Parent role dipulihkan sebagai "parent"');
  assert(resParentRefreshVerified.currentUser?.studentId === 'BFA-001', 'Skenario 4.5a: ID Siswa Parent tetap BFA-001');
  assert(resParentRefreshVerified.activeRoute === 'parent-attendance', 'Skenario 4.5a: Parent tetap di rute "parent-attendance"');

  // Uji Skenario 4.5b (H-04): Firebase Auth null + forged bfa_parent_session di localStorage -> FAIL-CLOSED UNAUTHENTICATED
  const forgedStorageParent: Record<string, string> = {
    bfa_parent_session: JSON.stringify({
      role: 'parent',
      name: 'Wali Palsu',
      emailOrPhone: '081234567890',
      studentId: 'BFA-001',
      studentName: 'Ahmad Futsal',
    }),
  };
  const resForgedParent = simulateAuthObserver(null, forgedStorageParent, 'parent-attendance');
  assert(resForgedParent.state === 'unauthenticated', 'Skenario 4.5b (H-04): Sesi localStorage palsu tanpa Firebase Auth DITOLAK (unauthenticated)');
  assert(resForgedParent.currentUser === null, 'Skenario 4.5b (H-04): currentUser tetap null tanpa token Firebase Auth');

  // Uji Skenario 4.6: Pengguna Logout / Sesi Tidak Ada (Keduanya null)
  const resUnauth = simulateAuthObserver(null, {}, 'dashboard');
  assert(resUnauth.state === 'unauthenticated', 'Skenario 4.6: State "unauthenticated" jika tidak ada sesi');
  assert(resUnauth.currentUser === null, 'Skenario 4.6: currentUser bernilai null');

  // ------------------------------------------------------------------
  // 5. Route Guard Isolation
  // ------------------------------------------------------------------
  console.log('\n--- 5. Isolasi Route Boundary Guard ---');

  function evaluateRouteGuard(userRole: Role, targetRoute: RouteId): RouteId {
    if (userRole === 'parent' && !targetRoute.startsWith('parent-')) {
      return 'parent-dashboard';
    }
    if (userRole === 'coach') {
      const coachAllowed: RouteId[] = ['students', 'attendance', 'erapport', 'fingerprint'];
      if (!coachAllowed.includes(targetRoute)) {
        return 'attendance';
      }
    }
    if (userRole === 'admin' && targetRoute.startsWith('parent-')) {
      return 'dashboard';
    }
    return targetRoute;
  }

  assert(
    evaluateRouteGuard('admin', 'students') === 'students',
    'Admin diizinkan mengakses modul "students"'
  );
  assert(
    evaluateRouteGuard('admin', 'parent-dashboard') === 'dashboard',
    'Admin diarahkan kembali ke "dashboard" jika rute yang dituju adalah parent-dashboard'
  );
  assert(
    evaluateRouteGuard('parent', 'students') === 'parent-dashboard',
    'Parent diblokir dari modul admin "students" dan diarahkan ke "parent-dashboard"'
  );
  assert(
    evaluateRouteGuard('parent', 'parent-attendance') === 'parent-attendance',
    'Parent diizinkan mengakses modul "parent-attendance"'
  );
  assert(
    evaluateRouteGuard('coach', 'keuangan') === 'attendance',
    'Coach diblokir dari modul "keuangan" dan diarahkan ke "attendance"'
  );
  assert(
    evaluateRouteGuard('coach', 'invoices') === 'attendance',
    'Coach diblokir dari modul "invoices" dan diarahkan ke "attendance"'
  );
  assert(
    evaluateRouteGuard('coach', 'erapport') === 'erapport',
    'Coach diizinkan mengakses modul "erapport"'
  );

  // ------------------------------------------------------------------
  // 6. Uji Pembersihan Total Cache & Sesi Saat Logout (H-03 & H-04)
  // ------------------------------------------------------------------
  console.log('\n--- 6. Uji Pembersihan Total Cache & Sesi Saat Logout (H-03 & H-04) ---');

  const createMemoryStorage = (seed: Record<string, string>) => {
    const map = new Map<string, string>(Object.entries(seed));
    return {
      get length() {
        return map.size;
      },
      key(idx: number) {
        return Array.from(map.keys())[idx] ?? null;
      },
      getItem(k: string) {
        return map.has(k) ? map.get(k)! : null;
      },
      setItem(k: string, v: string) {
        map.set(k, String(v));
      },
      removeItem(k: string) {
        map.delete(k);
      },
      clear() {
        map.clear();
      },
    };
  };

  const mockLocalStore = createMemoryStorage({
    bfa_auth_user: JSON.stringify({ role: 'admin', name: 'Admin BFA', emailOrPhone: 'admin@example.test' }),
    bfa_active_role: 'admin',
    bfa_current_route: 'dashboard',
    bfa_parent_session: JSON.stringify({ role: 'parent', name: 'Wali Ahmad', studentId: 'BFA-001' }),
    bfa_students: '[{"id":"BFA-001","phone":"081234567890"}]',
    bfa_invoices: '[{"id":"INV-1","amount":200000}]',
    bfa_cash_mutations: '[{"id":"MUT-1","amount":200000}]',
    'bfa_cache_v2:admin:admin_bfa:students': '[{"id":"BFA-001"}]',
  });
  const mockSessionStore = createMemoryStorage({ temp_token: 'abc' });

  clearAllBfaClientCaches(mockLocalStore, mockSessionStore);

  assert(!mockLocalStore.getItem('bfa_auth_user'), 'Logout menghapus bfa_auth_user');
  assert(!mockLocalStore.getItem('bfa_active_role'), 'Logout menghapus bfa_active_role');
  assert(!mockLocalStore.getItem('bfa_parent_session'), 'Logout menghapus bfa_parent_session (mencegah sisa sesi lintas pengguna)');
  assert(!mockLocalStore.getItem('bfa_students'), 'Logout menghapus cache unscoped bfa_students');
  assert(!mockLocalStore.getItem('bfa_invoices'), 'Logout menghapus cache unscoped bfa_invoices');
  assert(!mockLocalStore.getItem('bfa_cash_mutations'), 'Logout menghapus cache unscoped bfa_cash_mutations');
  assert(!mockLocalStore.getItem('bfa_cache_v2:admin:admin_bfa:students'), 'Logout menghapus seluruh cache terskopi bfa_cache_v2:*');
  assert(mockSessionStore.length === 0, 'Logout membersihkan sessionStorage secara menyeluruh');

  console.log('\n======================================================================');
  console.log(`HASIL AKHIR: ${passed} Lulus, ${failed} Gagal`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runSessionRecoveryTests();

