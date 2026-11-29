import React, { useState } from 'react';
import { Role, Student, AuthUser } from '../../types';
import { 
  Shield, 
  User, 
  Lock, 
  Eye, 
  EyeOff, 
  ArrowRight, 
  CheckCircle2, 
  HelpCircle,
  UserPlus,
  Users,
  X,
  AlertCircle
} from 'lucide-react';
import { BFALogo } from '../common/BFALogo';
import { ForgotPasswordModal } from '../modals/ForgotPasswordModal';
import { normalizePhoneNumber, isValidIndonesianMobile } from '../../utils/phoneUtils';
import { resolvedEnv } from '../../firebase';
import { 
  isBfaAdminUser, 
  isBfaCoachUser,
  resolveAdminDisplayName,
  resolveCoachDisplayName 
} from '../../firebase/authAdapter';
import { signInWithCustomToken, signInWithEmailAndPassword, getIdTokenResult } from 'firebase/auth';
import { auth } from '../../firebase';
import { backendApi } from '../../services/backendApiAdapter';

export interface AuthenticatedSiblingSummary {
  id: string;
  name: string;
  classGroupId: string;
  registrationStatus?: string;
}

interface LoginPageProps {
  students: Student[];
  onLogin: (user: AuthUser, password?: string, siblings?: AuthenticatedSiblingSummary[]) => void;
  onShowToast: (msg: string, type?: 'success' | 'warning' | 'info' | 'error') => void;
  onOpenRegister?: () => void;
  isRegistrationEnabled?: boolean;
  prefilledIdentifier?: string;
  onResetStudentPassword?: (studentId: string, newPassword: string) => void;
  onResetAdminPassword?: (newPassword: string) => void;
  cloudSyncStatus?: {
    status: 'connecting' | 'connected' | 'error' | 'offline';
    isQuotaExhausted?: boolean;
    isPartialCache?: boolean;
    docCount?: number;
    expectedCount?: number;
  };
}

export const LoginPage: React.FC<LoginPageProps> = ({
  students,
  onLogin,
  onShowToast,
  onOpenRegister,
  isRegistrationEnabled = false,
  prefilledIdentifier = '',
  onResetStudentPassword,
  onResetAdminPassword,
  cloudSyncStatus,
}) => {
  const [activeTab, setActiveTab] = useState<'parent' | 'admin'>('parent');
  
  // Parent Form State
  const [parentPhone, setParentPhone] = useState(() => {
    try {
      const remembered = localStorage.getItem('bfa_remembered_parent_id') || prefilledIdentifier;
      if (remembered.includes('|')) {
        return remembered.split('|')[0] || '';
      }
      return remembered.startsWith('08') || remembered.startsWith('62') ? remembered : '';
    } catch {
      return prefilledIdentifier;
    }
  });

  const [parentStudentId, setParentStudentId] = useState(() => {
    try {
      const remembered = localStorage.getItem('bfa_remembered_parent_id');
      if (remembered && remembered.includes('|')) {
        return remembered.split('|')[1] || '';
      }
      if (remembered && !remembered.startsWith('08') && !remembered.startsWith('62')) {
        return remembered;
      }
    } catch {}
    return '';
  });

  const [parentPassword, setParentPassword] = useState('');
  const [showParentPassword, setShowParentPassword] = useState(false);

  // Admin Form State
  const [adminUsername, setAdminUsername] = useState(() => {
    try { return localStorage.getItem('bfa_remembered_admin_user') || ''; } catch { return ''; }
  });
  const [adminPassword, setAdminPassword] = useState('');
  const [showAdminPassword, setShowAdminPassword] = useState(false);

  const [rememberMe, setRememberMe] = useState(true);
  const [isForgotPasswordOpen, setIsForgotPasswordOpen] = useState(false);
  const [isVerifyingParent, setIsVerifyingParent] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Handle Parent Login Submission (NEW-M-02: Wajib Nomor WhatsApp + NIS; tanpa enumerasi saudara pra-autentikasi)
  const handleParentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isVerifyingParent) return;
    setAuthError(null);
    const phoneInput = parentPhone.trim();
    const studentIdInput = parentStudentId.trim();

    if (!phoneInput || !studentIdInput) {
      const msg = 'Wajib memasukkan Nomor WhatsApp terdaftar dan ID Siswa (NIS).';
      setAuthError(msg);
      onShowToast(msg, 'warning');
      return;
    }

    const normalizedPhone = normalizePhoneNumber(phoneInput);
    if (!isValidIndonesianMobile(normalizedPhone)) {
      const msg = 'Nomor WhatsApp tidak valid. Pastikan diawali 08... (minimal 10 digit).';
      setAuthError(msg);
      onShowToast(msg, 'warning');
      return;
    }

    setIsVerifyingParent(true);
    try {
      const res = await backendApi.loginParent(
        phoneInput,
        studentIdInput,
        parentPassword.trim() || undefined
      );

      if (!res || !res.success) {
        const msg = res?.error?.message || res?.message || 'Autentikasi gagal diverifikasi server.';
        setAuthError(msg);
        onShowToast(msg, 'error');
        setIsVerifyingParent(false);
        return;
      }

      if (res.token) {
        if (res.token.startsWith('bfa_parent_token_')) {
          if (!resolvedEnv.isEmulator) {
            const msg = 'Token autentikasi sintetis ditolak pada runtime cloud. Hubungi admin untuk verifikasi konfigurasi backend.';
            setAuthError(msg);
            onShowToast(msg, 'error');
            setIsVerifyingParent(false);
            return;
          }
        } else {
          await signInWithCustomToken(auth, res.token);
        }
      } else {
        const msg = 'Token otorisasi server tidak diterima.';
        setAuthError(msg);
        onShowToast(msg, 'error');
        setIsVerifyingParent(false);
        return;
      }

      if (rememberMe) {
        try {
          localStorage.setItem('bfa_remembered_parent_id', `${phoneInput}|${res.user?.studentId || studentIdInput}`);
        } catch {}
      }

      const userData = res.user;
      const verifiedSiblings: AuthenticatedSiblingSummary[] = Array.isArray(res.siblings)
        ? res.siblings
        : [];
      const siblingIds: string[] = Array.isArray(userData?.claims?.studentIds)
        ? userData.claims.studentIds
        : verifiedSiblings.map((s) => s.id);

      onLogin(
        {
          role: 'parent',
          name: userData?.name || 'Orang Tua',
          emailOrPhone: userData?.phone || phoneInput,
          studentId: userData?.studentId,
          studentName: userData?.studentName,
          studentIds: siblingIds,
        },
        undefined,
        verifiedSiblings
      );
      onShowToast(`Selamat datang, ${userData?.name || 'Orang Tua'}! Berhasil masuk ke portal ananda ${userData?.studentName || ''}.`, 'success');
    } catch (e: any) {
      const msg = e?.message || 'Gagal memverifikasi autentikasi ke server.';
      setAuthError(msg);
      onShowToast(msg, 'error');
    } finally {
      setIsVerifyingParent(false);
    }
  };

  // Handle Admin Login Submission via Firebase Auth Client SDK
  const handleAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const user = adminUsername.trim();
    const pass = adminPassword.trim();

    if (!user || !pass) {
      onShowToast('Silakan isi Username dan Password Admin.', 'warning');
      return;
    }

    if (rememberMe) {
      try { localStorage.setItem('bfa_remembered_admin_user', adminUsername); } catch {}
    }

    try {
      let adminEmail = user;
      const cleanUser = user.toLowerCase();
      if (cleanUser === 'admin') adminEmail = 'admin@bfahub.internal';
      else if (!adminEmail.includes('@')) adminEmail = `${cleanUser}@bfahub.internal`;

      const cred = await signInWithEmailAndPassword(auth, adminEmail, pass);
      const idToken = await cred.user.getIdToken(true);
      const tokenResult = await getIdTokenResult(cred.user, true);
      const claims = tokenResult.claims;

      const isAdmin = isBfaAdminUser(claims, cred.user);
      const isCoach = isBfaCoachUser(claims, cred.user);
      if (!isAdmin && !isCoach) {
        throw new Error('Akses ditolak: Akun tidak memiliki otorisasi custom claims Admin atau Pelatih yang sah.');
      }

      const resolvedRole: Role = isAdmin ? 'admin' : 'coach';
      const resolvedName = isAdmin
        ? resolveAdminDisplayName(cred.user, adminUsername)
        : resolveCoachDisplayName(cred.user, adminUsername);

      const authUser: AuthUser = {
        role: resolvedRole,
        name: resolvedName,
        emailOrPhone: cred.user.email || adminEmail,
      };

      onLogin(authUser, idToken);
      onShowToast(
        isAdmin
          ? `Selamat datang, ${authUser.name}! Berhasil masuk ke portal manajemen BFA via Firebase Auth.`
          : `Selamat datang, ${authUser.name}! Berhasil masuk ke portal Pelatih BFA.`,
        'success'
      );
    } catch (err: any) {
      const msg = `Login Admin/Pelatih gagal: ${err.message || 'Kredensial salah atau akun belum terdaftar di Firebase Auth'}.`;
      setAuthError(msg);
      onShowToast(msg, 'error');
    }
  };

  const handleResetStudentPasswordInternal = (studentId: string, newPassword: string) => {
    if (onResetStudentPassword) {
      onResetStudentPassword(studentId, newPassword);
    }

    setParentStudentId(studentId);
  };

  const handleResetAdminPasswordInternal = (newPassword: string) => {
    if (onResetAdminPassword) {
      onResetAdminPassword(newPassword);
    }

    setAdminPassword(newPassword);
  };

  return (
    <div className="min-h-screen bg-slate-100 flex flex-col justify-center py-10 px-4 sm:px-6 lg:px-8">
      {/* Header Logo & Title */}
      <div className="sm:mx-auto sm:w-full sm:max-w-md text-center">
        <div className="flex flex-col items-center justify-center mb-2">
          <BFALogo className="w-16 h-20 drop-shadow-lg mb-1.5 transition-transform hover:scale-105" />
          <div className="flex items-center gap-2">
            <span className="text-2xl font-black tracking-tight text-slate-900">BFA HUB</span>
            <span className="text-xs bg-blue-900 text-white font-bold px-2 py-0.5 rounded-full">2026</span>
          </div>
        </div>
        <p className="text-xs text-slate-500 font-medium">
          Bintang Futsal Academy Karawang • Sistem Terintegrasi
        </p>
      </div>

      {/* Main Login Card */}
      <div className="mt-6 sm:mx-auto sm:w-full sm:max-w-md">
        <div className="bg-white py-7 px-6 sm:px-8 rounded-3xl shadow-xl border border-slate-200">
          
          {/* Partial Cache Notice if Quota is Exhausted */}
          {cloudSyncStatus?.isQuotaExhausted && cloudSyncStatus?.isPartialCache && (
            <div className="mb-5 p-3 bg-amber-50 border border-amber-200 rounded-2xl text-[11px] text-amber-900 leading-relaxed space-y-1">
              <p className="font-extrabold flex items-center gap-1.5 text-amber-950">
                <span>⚠️ Catatan Sinkronisasi Cloud</span>
              </p>
              <p>
                Perangkat ini memuat 10 data siswa dari cache lokal karena batas kuota harian Cloud Firestore (free tier) sedang terlampaui. Database Cloud berisi 24 siswa dan data Anda tetap aman.
              </p>
            </div>
          )}

          {/* Tab Selection */}
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-2xl mb-6">
            <button
              type="button"
              onClick={() => { setActiveTab('parent'); setAuthError(null); }}
              className={`py-2 text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5 ${
                activeTab === 'parent'
                  ? 'bg-white text-blue-950 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <User className="w-3.5 h-3.5" />
              <span>Orang Tua / Wali</span>
            </button>
            <button
              type="button"
              onClick={() => { setActiveTab('admin'); setAuthError(null); }}
              className={`py-2 text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5 ${
                activeTab === 'admin'
                  ? 'bg-white text-blue-950 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Shield className="w-3.5 h-3.5" />
              <span>Admin / Pelatih</span>
            </button>
          </div>

          {authError && (
            <div className="mb-4 p-3 bg-rose-50 border border-rose-200 rounded-2xl flex items-start gap-2.5 text-xs text-rose-800">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="flex-1 leading-relaxed font-medium">{authError}</div>
              <button
                type="button"
                onClick={() => setAuthError(null)}
                className="text-rose-400 hover:text-rose-700 shrink-0"
                aria-label="Tutup pesan error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* TAB 1: ORANG TUA / WALI LOGIN */}
          {activeTab === 'parent' && (
            <form onSubmit={handleParentSubmit} className="space-y-4">
              <div>
                <h2 className="text-base font-black text-slate-900">
                  Masuk Portal Orang Tua
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Pantau presensi biometrik anak, nilai rapor 20 indikator, dan bayar SPP.
                </p>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Nomor WhatsApp Terdaftar *
                </label>
                <div className="relative">
                  <User className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    required
                    value={parentPhone}
                    onChange={(e) => setParentPhone(e.target.value)}
                    placeholder="Contoh: 081234567890"
                    className="w-full bg-slate-50 border border-slate-300 rounded-xl pl-9.5 pr-3 py-2.5 text-xs text-slate-900 focus:outline-none focus:border-blue-600 font-medium"
                  />
                </div>
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Nomor WhatsApp orang tua yang terdaftar (diawali 08...).
                </span>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  ID Siswa / NIS * (Contoh: BFA-001)
                </label>
                <div className="relative">
                  <Shield className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    required
                    value={parentStudentId}
                    onChange={(e) => setParentStudentId(e.target.value)}
                    placeholder="Contoh: BFA-001"
                    className="w-full bg-slate-50 border border-slate-300 rounded-xl pl-9.5 pr-3 py-2.5 text-xs text-slate-900 focus:outline-none focus:border-blue-600 font-mono uppercase"
                  />
                </div>
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Wajib diisi. Untuk keluarga multi-anak, masukkan NIS salah satu ananda lalu beralih anak di dalam dashboard setelah masuk.
                </span>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Password Akun (Jika Diatur)
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type={showParentPassword ? 'text' : 'password'}
                    value={parentPassword}
                    onChange={(e) => setParentPassword(e.target.value)}
                    placeholder="Kosongkan jika belum mengatur password"
                    className="w-full bg-slate-50 border border-slate-300 rounded-xl pl-9.5 pr-10 py-2.5 text-xs text-slate-900 focus:outline-none focus:border-blue-600 font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setShowParentPassword(!showParentPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-1"
                    aria-label="Tampilkan atau sembunyikan password"
                  >
                    {showParentPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Wajib diisi apabila akun ananda memiliki password khusus.
                </span>
              </div>



              <div className="flex items-center justify-between text-xs pt-1">
                <label className="flex items-center space-x-2 cursor-pointer text-slate-600">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="accent-blue-600 rounded"
                  />
                  <span>Ingat akun saya</span>
                </label>
                <button
                  type="button"
                  onClick={() => setIsForgotPasswordOpen(true)}
                  className="text-blue-700 hover:underline font-bold text-[11px]"
                >
                  Bantuan / Lupa Password?
                </button>
              </div>

              <button
                type="submit"
                disabled={isVerifyingParent}
                className="w-full py-3 bg-orange-600 hover:bg-orange-700 text-white font-black rounded-xl text-xs shadow-md shadow-orange-500/25 transition active:scale-95 flex items-center justify-center space-x-2 tracking-wide disabled:opacity-75 disabled:cursor-not-allowed"
              >
                {isVerifyingParent ? (
                  <>
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    <span>MEMERIKSA DATABASE CLOUD...</span>
                  </>
                ) : (
                  <>
                    <span>MASUK SEBAGAI ORANG TUA</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>

              {onOpenRegister && (
                <div className="pt-2 text-center border-t border-slate-100 mt-3">
                  {isRegistrationEnabled ? (
                    <>
                      <div className="flex items-center justify-center gap-2 mb-2">
                        <span className="text-[11px] text-slate-500 font-semibold">
                          Belum memiliki akun siswa?
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={onOpenRegister}
                        className="w-full py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-black rounded-xl text-xs shadow-md shadow-emerald-600/20 transition active:scale-95 flex items-center justify-center space-x-2 tracking-wide"
                      >
                        <UserPlus className="w-4 h-4 text-emerald-100" />
                        <span>REGISTRASI NEW MEMBER</span>
                      </button>
                      <p className="text-[10px] text-slate-400 mt-1.5">
                        Daftar siswa baru BFA Karawang secara online & otomatis terhubung ke sistem.
                      </p>
                    </>
                  ) : (
                    <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-left space-y-1">
                      <div className="flex items-center gap-1.5 text-amber-900 font-extrabold text-[11px]">
                        <Lock className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                        <span>Pendaftaran Siswa Baru Dikunci Sementara</span>
                      </div>
                      <p className="text-[10px] text-amber-800 leading-relaxed">
                        Pendaftaran online dinonaktifkan sementara hingga koneksi Firestore live dan counter NIS resmi diverifikasi. Login orang tua & portal siswa terdaftar tetap aktif normal.
                      </p>
                    </div>
                  )}
                </div>
              )}
            </form>
          )}

          {/* TAB 2: ADMIN / PELATIH LOGIN */}
          {activeTab === 'admin' && (
            <form onSubmit={handleAdminSubmit} className="space-y-4">
              <div>
                <h2 className="text-base font-black text-slate-900">
                  Masuk Portal Manajemen & Pelatih
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Akses kontrol penuh data siswa, hardware scanner, e-rapport, & pembukuan kas.
                </p>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Username atau Email Admin *
                </label>
                <div className="relative">
                  <User className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    required
                    value={adminUsername}
                    onChange={(e) => setAdminUsername(e.target.value)}
                    placeholder="Contoh: admin atau admin@domain-akademi.id"
                    className="w-full bg-slate-50 border border-slate-300 rounded-xl pl-9.5 pr-3 py-2.5 text-xs text-slate-900 focus:outline-none focus:border-blue-600 font-medium"
                  />
                </div>
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Gunakan username admin atau alamat email resmi yang terdaftar di Firebase Auth.
                </span>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-bold text-slate-700">Password Admin *</label>
                  <button
                    type="button"
                    onClick={() => setIsForgotPasswordOpen(true)}
                    className="text-xs font-bold text-blue-600 hover:text-blue-800 hover:underline transition"
                  >
                    Lupa Password?
                  </button>
                </div>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type={showAdminPassword ? 'text' : 'password'}
                    required
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    placeholder="Masukkan password admin"
                    className="w-full bg-slate-50 border border-slate-300 rounded-xl pl-9.5 pr-10 py-2.5 text-xs text-slate-900 focus:outline-none focus:border-blue-600 font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setShowAdminPassword(!showAdminPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-1"
                  >
                    {showAdminPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between text-xs pt-1">
                <label className="flex items-center space-x-2 cursor-pointer text-slate-600">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="accent-blue-600 rounded"
                  />
                  <span>Ingat sesi browser ini</span>
                </label>
                <span className="text-[11px] text-slate-400">Enkripsi 256-bit</span>
              </div>

              <button
                type="submit"
                className="w-full py-3 bg-[#0F274E] hover:bg-blue-950 text-white font-black rounded-xl text-xs shadow-md shadow-blue-950/25 transition active:scale-95 flex items-center justify-center space-x-2 tracking-wide"
              >
                <Shield className="w-4 h-4 text-amber-300" />
                <span>MASUK SEBAGAI ADMIN / PELATIH</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          )}

        </div>

        {/* Footer Information */}
        <div className="mt-6 text-center text-xs text-slate-400 space-y-1">
          <p className="flex items-center justify-center gap-1.5 font-medium">
            <CheckCircle2 className="w-4 h-4 text-emerald-500" />
            <span>Sistem Absensi Biometrik & Keuangan Resmi BFA</span>
          </p>
          <p className="text-[11px]">
            © {new Date().getFullYear()} Bintang Futsal Academy Karawang. All rights reserved.
          </p>
        </div>
      </div>

      {/* Forgot Password Modal */}
      <ForgotPasswordModal
        isOpen={isForgotPasswordOpen}
        students={students}
        onClose={() => setIsForgotPasswordOpen(false)}
        onResetStudentPassword={handleResetStudentPasswordInternal}
        onResetAdminPassword={handleResetAdminPasswordInternal}
        onSuccess={(msg) => onShowToast(msg, 'success')}
      />
    </div>
  );
};
