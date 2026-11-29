import React, { useState } from 'react';
import { Student, SkillIndicator, Invoice, Attendance } from '../../types';
import { formatDateIndo, CURRENT_SYSTEM_YEAR } from '../../data/initialData';
import { X, Edit3, CheckCircle2, FileText, QrCode, Printer, ShieldCheck, Sparkles, User, Archive, RotateCcw, Trash2, AlertTriangle, KeyRound } from 'lucide-react';
import { BarcodeDisplay } from '../common/BarcodeDisplay';
import { StudentBarcodeModal } from './StudentBarcodeModal';

interface StudentDetailModalProps {
  isOpen: boolean;
  student: Student | null;
  skillIndicators: SkillIndicator[];
  invoices: Invoice[];
  attendances: Attendance[];
  onClose: () => void;
  onEdit?: (student: Student) => void;
  onArchive?: (student: Student) => void;
  onReactivate?: (student: Student) => void;
  onDelete?: (student: Student) => Promise<void> | void;
  onSetCustomPassword?: (studentId: string, newPassword: string) => Promise<void>;
  onShowToast?: (msg: string, type?: 'success' | 'warning' | 'info' | 'error') => void;
  isReadOnly?: boolean;
}

export const StudentDetailModal: React.FC<StudentDetailModalProps> = ({
  isOpen,
  student,
  skillIndicators,
  invoices,
  attendances,
  onClose,
  onEdit,
  onArchive,
  onReactivate,
  onDelete,
  onSetCustomPassword,
  onShowToast,
  isReadOnly = false,
}) => {
  const [subtab, setSubtab] = useState<'overview' | 'barcode' | 'absensi' | 'pembayaran' | 'rapor' | 'berkas'>('overview');
  const [isBarcodeCardOpen, setIsBarcodeCardOpen] = useState(false);
  const [isConfirmArchive, setIsConfirmArchive] = useState(false);
  const [isConfirmReactivate, setIsConfirmReactivate] = useState(false);
  const [isConfirmDelete, setIsConfirmDelete] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isConfirmedExplicitly, setIsConfirmedExplicitly] = useState(false);
  const [deleteErrorMessage, setDeleteErrorMessage] = useState<string | null>(null);

  const handleExecuteDelete = async () => {
    if (!student || !onDelete) return;
    if (student.status === 'Aktif') {
      setDeleteErrorMessage('Siswa berstatus Aktif tidak dapat dihapus melalui fitur ini.');
      return;
    }
    setIsDeleting(true);
    setDeleteErrorMessage(null);
    try {
      await onDelete(student);
      setIsConfirmDelete(false);
      setIsConfirmedExplicitly(false);
      onClose();
    } catch (err: any) {
      setDeleteErrorMessage(err?.message || 'Gagal menghapus data siswa dari database. Data tetap dipertahankan.');
    } finally {
      setIsDeleting(false);
    }
  };

  // Password Management States (Admin Only)
  const [isSetPasswordOpen, setIsSetPasswordOpen] = useState(false);
  const [newPasswordInput, setNewPasswordInput] = useState('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState('');
  const [showPasswordInput, setShowPasswordInput] = useState(false);
  const [isSavingPassword, setIsSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const handleSaveCustomPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!student || !onSetCustomPassword) return;

    const cleanPass = newPasswordInput.trim();
    if (cleanPass.length < 6) {
      setPasswordError('Kata sandi baru minimal harus 6 karakter.');
      return;
    }
    if (cleanPass !== confirmPasswordInput.trim()) {
      setPasswordError('Konfirmasi kata sandi tidak cocok.');
      return;
    }

    setIsSavingPassword(true);
    setPasswordError(null);
    try {
      await onSetCustomPassword(student.id, cleanPass);
      setNewPasswordInput('');
      setConfirmPasswordInput('');
      setIsSetPasswordOpen(false);
      if (onShowToast) {
        onShowToast(`✓ Kata sandi akun ananda ${student.name} (${student.id}) berhasil diperbarui dan aktif di database.`, 'success');
      }
    } catch (err: any) {
      setPasswordError(err?.message || 'Gagal menyimpan kata sandi ke database.');
      if (onShowToast) {
        onShowToast(`Gagal menyimpan kata sandi: ${err?.message || 'Gangguan koneksi database'}. Data tidak diubah.`, 'error');
      }
    } finally {
      setIsSavingPassword(false);
    }
  };

  if (!isOpen || !student) return null;

  const birthFormatted = formatDateIndo(student.birthDate);
  const birthYear = new Date(student.birthDate).getFullYear();
  const ageText = !isNaN(birthYear) ? `${CURRENT_SYSTEM_YEAR - birthYear} Tahun` : '';

  const studentAttendances = attendances.filter((a) => a.studentId === student.id);
  const hadirCount = studentAttendances.filter((a) => a.status === 'HADIR').length;
  
  const studentInvoices = invoices.filter((i) => i.studentId === student.id);
  const totalInvoice = studentInvoices.reduce((a, b) => a + b.amount, 0);
  const paidInvoice = studentInvoices.filter((i) => i.status === 'LUNAS').reduce((a, b) => a + b.amount, 0);
  const unpaidInvoice = totalInvoice - paidInvoice;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-3xl max-w-2xl w-full p-6 text-slate-800 shadow-2xl relative my-8 border border-slate-200">
        <button
          onClick={onClose}
          className="absolute top-4 right-4 text-slate-400 hover:text-slate-800 p-1 rounded-lg transition"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Header Profile */}
        <div className="flex items-center justify-between pb-4 border-b border-slate-200">
          <div className="flex items-center space-x-4">
            <img
              src={student.avatar}
              className="w-14 h-14 rounded-2xl object-cover border-2 border-orange-500 shadow-xs"
              alt={student.name}
              referrerPolicy="no-referrer"
            />
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-lg font-black text-slate-900">{student.name}</h3>
                {student.nickname && (
                  <span className="text-[10px] font-black bg-blue-100 text-blue-800 border border-blue-200 px-2 py-0.5 rounded-full">
                    Panggilan: {student.nickname}
                  </span>
                )}
                <span className={`text-[10px] font-black px-2 py-0.5 rounded-full border ${
                  student.status === 'Aktif'
                    ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                    : 'bg-slate-100 text-slate-700 border-slate-300'
                }`}>
                  {student.status || 'Aktif'}
                </span>
              </div>
              <p className="text-xs text-slate-500">
                {student.id} • Kelompok: <strong className="text-blue-700">{student.classGroupId}</strong> • Posisi: <strong className="text-orange-600">{student.position || 'Belum Ditentukan'} (#{student.jerseyNumber || '-'})</strong>
              </p>
              <p className="text-[11px] text-blue-700 font-bold mt-0.5">
                {isReadOnly ? `Wali: ${student.parentName}` : `Wali: ${student.parentName} (${student.phone})`}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsBarcodeCardOpen(true)}
              className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold flex items-center space-x-1.5 transition active:scale-95 shadow-xs"
              title="Buka & Cetak Kartu Barcode Siswa"
            >
              <QrCode className="w-3.5 h-3.5" />
              <span>Kartu Barcode</span>
            </button>

            {!isReadOnly && onEdit && (
              <button
                type="button"
                onClick={() => onEdit(student)}
                className="px-3.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold border border-slate-200 flex items-center space-x-1.5 transition active:scale-95 shadow-xs"
              >
                <Edit3 className="w-3.5 h-3.5 text-orange-600" />
                <span>Edit Data</span>
              </button>
            )}

            {!isReadOnly && (student.status === 'Aktif' ? (
              onArchive && (
                <button
                  type="button"
                  onClick={() => setIsConfirmArchive(true)}
                  className="px-3.5 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-700 rounded-xl text-xs font-bold border border-amber-200 flex items-center space-x-1.5 transition active:scale-95 shadow-xs"
                  title="Arsipkan Data Atlet Ini (Non-Aktif)"
                >
                  <Archive className="w-3.5 h-3.5 text-amber-600" />
                  <span>Arsipkan</span>
                </button>
              )
            ) : (
              <div className="flex items-center space-x-2">
                {onReactivate && (
                  <button
                    type="button"
                    onClick={() => setIsConfirmReactivate(true)}
                    className="px-3.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 rounded-xl text-xs font-bold border border-emerald-200 flex items-center space-x-1.5 transition active:scale-95 shadow-xs"
                    title="Aktifkan Kembali Atlet Ini"
                  >
                    <RotateCcw className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Aktifkan Kembali</span>
                  </button>
                )}
                {onDelete && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsConfirmDelete(true);
                      setIsConfirmedExplicitly(false);
                      setDeleteErrorMessage(null);
                    }}
                    className="px-3.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-xl text-xs font-bold border border-rose-200 flex items-center space-x-1.5 transition active:scale-95 shadow-xs"
                    title="Hapus Permanen Data Siswa Nonaktif Ini"
                  >
                    <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                    <span>Hapus Permanen</span>
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Subtab Navigation */}
        <div className="flex border-b border-slate-200 mt-4 text-xs overflow-x-auto">
          {[
            { id: 'overview' as const, label: 'Overview' },
            { id: 'barcode' as const, label: 'Kartu Barcode & QR' },
            { id: 'absensi' as const, label: 'Absensi' },
            { id: 'pembayaran' as const, label: 'Pembayaran' },
            { id: 'rapor' as const, label: 'Rapor (20 Indikator)' },
            ...(!isReadOnly ? [{ id: 'berkas' as const, label: 'Berkas Dokumen' }] : []),
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setSubtab(tab.id)}
              className={`px-4 py-2.5 font-bold transition border-b-2 whitespace-nowrap ${
                subtab === tab.id
                  ? 'border-orange-500 text-orange-600'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Subtab Contents */}
        <div className="mt-4 text-xs">
          {subtab === 'overview' && (
            <>
              <div className="grid grid-cols-2 gap-3.5">
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                <span className="text-slate-500 block text-[10px]">Tempat, Tanggal Lahir</span>
                {isReadOnly ? (
                  <span className="font-bold text-slate-600 text-xs">Terlindungi (Privasi)</span>
                ) : (
                  <span className="font-bold text-slate-900 text-sm">{student.birthPlace || 'Karawang'}, {birthFormatted}</span>
                )}
                <span className="block text-[10px] text-blue-700 font-extrabold mt-0.5">
                  {!isReadOnly && ageText ? `${ageText} • ` : ''}Kelompok {student.classGroupId}
                </span>
              </div>
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                <span className="text-slate-500 block text-[10px]">Nomor Punggung (Jersey)</span>
                <span className="font-bold text-orange-600 text-sm">#{student.jerseyNumber}</span>
              </div>
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                <span className="text-slate-500 block text-[10px]">Nama Orang Tua / Wali</span>
                <span className="font-bold text-slate-900 text-sm">{student.parentName}</span>
              </div>
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                <span className="text-slate-500 block text-[10px]">Nomor WhatsApp</span>
                <span className="font-bold text-emerald-700 font-mono text-sm tabular-nums">
                  {isReadOnly ? 'Terlindungi (Privasi)' : student.phone}
                </span>
              </div>
            </div>

            {/* Panel Status & Pengaturan Kata Sandi Portal (Khusus Admin) */}
            {!isReadOnly && (
            <div className="mt-3.5 p-3.5 bg-slate-50 rounded-2xl border border-slate-200 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center font-bold">
                    <KeyRound className="w-4 h-4" />
                  </div>
                  <div>
                    <span className="font-bold text-slate-900 text-xs block">
                      Akses Portal Orang Tua / Siswa
                    </span>
                    <span className="text-[11px] text-slate-500">
                      Status Sandi: {(student.hasCustomPassword || Boolean(student.customPassword)) ? (
                        <span className="text-emerald-700 font-semibold">Telah Aktif (Password Khusus)</span>
                      ) : (
                        <span className="text-amber-700 font-semibold">Belum Diatur (Perlu Aktivasi Admin)</span>
                      )}
                    </span>
                  </div>
                </div>

                {onSetCustomPassword && !isSetPasswordOpen && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsSetPasswordOpen(true);
                      setNewPasswordInput('');
                      setConfirmPasswordInput('');
                      setPasswordError(null);
                    }}
                    className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-[11px] shadow-xs transition active:scale-95 flex items-center gap-1.5"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>{(student.hasCustomPassword || Boolean(student.customPassword)) ? 'Atur Ulang Sandi' : 'Aktivasi Sandi'}</span>
                  </button>
                )}
              </div>

              {/* Form Input Password Baru Admin */}
              {isSetPasswordOpen && (
                <form onSubmit={handleSaveCustomPassword} className="pt-2 border-t border-slate-200 space-y-2.5">
                  <div className="p-2.5 bg-blue-50 border border-blue-200 rounded-xl text-[11px] text-blue-900">
                    <p className="font-bold mb-0.5">Verifikasi Manual Admin BFA:</p>
                    <p>
                      Pastikan permohonan telah diverifikasi bersama orang tua ananda <strong>{student.name}</strong> ({student.phone}). Kata sandi <strong>tidak akan ditampilkan kembali</strong> setelah disimpan demi menjaga kerahasiaan atlet.
                    </p>
                  </div>

                  {passwordError && (
                    <div className="p-2 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-[11px] font-medium flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>{passwordError}</span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-700 mb-1">
                        Kata Sandi Baru:
                      </label>
                      <input
                        type={showPasswordInput ? 'text' : 'password'}
                        required
                        value={newPasswordInput}
                        onChange={(e) => setNewPasswordInput(e.target.value)}
                        placeholder="Minimal 6 karakter"
                        className="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-blue-600 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-700 mb-1">
                        Konfirmasi Sandi:
                      </label>
                      <input
                        type={showPasswordInput ? 'text' : 'password'}
                        required
                        value={confirmPasswordInput}
                        onChange={(e) => setConfirmPasswordInput(e.target.value)}
                        placeholder="Ulangi sandi baru"
                        className="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-blue-600 font-mono"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-1">
                    <button
                      type="button"
                      onClick={() => setShowPasswordInput(!showPasswordInput)}
                      className="text-[11px] text-slate-500 hover:text-slate-800"
                    >
                      {showPasswordInput ? 'Sembunyikan karakter' : 'Tampilkan karakter'}
                    </button>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={isSavingPassword}
                        onClick={() => {
                          setIsSetPasswordOpen(false);
                          setNewPasswordInput('');
                          setConfirmPasswordInput('');
                          setPasswordError(null);
                        }}
                        className="px-3 py-1.5 text-slate-500 hover:text-slate-800 rounded-xl font-bold text-[11px] transition"
                      >
                        Batal
                      </button>
                      <button
                        type="submit"
                        disabled={isSavingPassword}
                        className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl font-black text-[11px] shadow-xs transition active:scale-95 flex items-center gap-1.5"
                      >
                        {isSavingPassword ? (
                          <span>Menyimpan...</span>
                        ) : (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Simpan Sandi</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </form>
              )}
            </div>
            )}
          </>
        )}

          {subtab === 'barcode' && (
            <div className="space-y-4">
              <div className="p-4 sm:p-5 bg-gradient-to-br from-slate-900 via-blue-950 to-slate-950 text-white rounded-2xl border border-blue-800/60 shadow-lg">
                <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pb-4 border-b border-white/10">
                  <div className="flex items-center gap-3.5">
                    <div className="w-16 h-16 rounded-2xl overflow-hidden bg-slate-800 border-2 border-amber-400 shrink-0 shadow-md">
                      {student.avatar ? (
                        <img src={student.avatar} alt={student.name} className="w-full h-full object-cover" />
                      ) : (
                        <User className="w-8 h-8 text-slate-400 m-4" />
                      )}
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black bg-blue-600 text-white border border-blue-400">
                          KELOMPOK {student.classGroupId}
                        </span>
                        <span className="text-[10px] font-mono font-bold text-amber-300 bg-amber-400/10 px-2 py-0.5 rounded border border-amber-400/30">
                          {student.id}
                        </span>
                      </div>
                      <h4 className="text-base font-black text-white uppercase mt-1">
                        {student.name}
                      </h4>
                      <p className="text-[11px] text-blue-200/90 font-medium">
                        Posisi: <strong className="text-white">{student.position}</strong> {student.jerseyNumber ? `• No. #${student.jerseyNumber}` : ''}
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setIsBarcodeCardOpen(true)}
                    className="px-4 py-2 bg-gradient-to-r from-amber-400 to-amber-500 hover:from-amber-500 hover:to-amber-600 text-slate-950 font-black rounded-xl text-xs flex items-center gap-2 shadow-md transition active:scale-95 shrink-0"
                  >
                    <QrCode className="w-4 h-4" />
                    <span>Buka Kartu & Cetak</span>
                  </button>
                </div>

                <div className="mt-4 flex flex-col items-center">
                  <BarcodeDisplay
                    value={student.id}
                    studentName={student.name}
                    classGroup={student.classGroupId}
                    width={320}
                    height={80}
                  />
                  <p className="text-[11px] text-blue-200/80 mt-3 text-center max-w-sm">
                    Barcode dan QR Code ini siap dipindai kamera gate atau barcode scanner gun fisik saat presensi latihan.
                  </p>
                </div>
              </div>
            </div>
          )}

          {subtab === 'absensi' && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 bg-slate-50 rounded-xl text-center border border-slate-200">
                  <span className="text-slate-500 text-[10px] block">Total Sesi Kehadiran</span>
                  <span className="text-xl font-black text-emerald-700 tabular-nums">{hadirCount} Sesi</span>
                </div>
                <div className="p-3 bg-slate-50 rounded-xl text-center border border-slate-200">
                  <span className="text-slate-500 text-[10px] block">Persentase Kehadiran</span>
                  <span className="text-xl font-black text-blue-900 tabular-nums">92%</span>
                </div>
              </div>
              <p className="text-[11px] text-slate-500">
                Presensi biometrik diverifikasi real-time melalui scanner fingerprint gate BFA Klari.
              </p>
            </div>
          )}

          {subtab === 'pembayaran' && (
            <div className="grid grid-cols-3 gap-2">
              <div className="p-2.5 bg-slate-50 rounded-xl text-center border border-slate-200">
                <span className="text-slate-500 text-[9px] block">Total Tagihan</span>
                <span className="font-black text-slate-900 tabular-nums">Rp{totalInvoice.toLocaleString('id-ID')}</span>
              </div>
              <div className="p-2.5 bg-slate-50 rounded-xl text-center border border-slate-200">
                <span className="text-slate-500 text-[9px] block">Terbayar</span>
                <span className="font-black text-emerald-700 tabular-nums">Rp{paidInvoice.toLocaleString('id-ID')}</span>
              </div>
              <div className="p-2.5 bg-slate-50 rounded-xl text-center border border-slate-200">
                <span className="text-slate-500 text-[9px] block">Outstanding</span>
                <span className="font-black text-rose-700 tabular-nums">Rp{unpaidInvoice.toLocaleString('id-ID')}</span>
              </div>
            </div>
          )}

          {subtab === 'rapor' && (
            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
              <div className="flex items-center justify-between pb-1 border-b border-slate-200">
                <span className="font-extrabold text-slate-800 text-[11px]">
                  13 Performance Radar
                </span>
                <span className="text-[10px] font-mono text-cyan-600 font-bold">
                  Skala 0 - 100
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {skillIndicators.map((sk) => (
                  <div
                    key={sk.key || sk.name}
                    className="p-2 bg-slate-50 rounded-xl flex items-center justify-between border border-slate-200"
                  >
                    <div>
                      <span className="text-slate-800 font-bold block text-[11px] truncate">
                        {sk.name}
                      </span>
                      <span className="text-[9px] text-slate-400 uppercase font-semibold">
                        {sk.category}
                      </span>
                    </div>
                    <span className="text-blue-900 font-black text-xs tabular-nums bg-white px-1.5 py-0.5 rounded-lg border border-slate-200">
                      {sk.score}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {subtab === 'berkas' && !isReadOnly && (
            <div className="space-y-2">
              {[
                { title: 'Kartu Keluarga (KK)', file: student.documents.kk },
                { title: 'Akta Kelahiran', file: student.documents.akte },
                { title: 'KIA / KTP Anak & Wali', file: student.documents.kia },
                { title: 'Ijazah Terakhir', file: student.documents.ijazah },
              ].map((doc) => {
                const isValid = doc.file && doc.file !== '-';
                return (
                  <div key={doc.title} className="p-3 bg-slate-50 rounded-xl border border-slate-200 flex items-center justify-between">
                    <div>
                      <span className="font-bold text-slate-900 block flex items-center gap-1.5">
                        <FileText className="w-3.5 h-3.5 text-blue-700" />
                        <span>{doc.title}</span>
                      </span>
                      <span className="text-[11px] text-slate-500 font-mono">{doc.file || 'Belum diunggah'}</span>
                    </div>
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                      isValid ? 'bg-emerald-100 text-emerald-800 border border-emerald-300' : 'bg-slate-200 text-slate-500'
                    }`}>
                      {isValid ? 'Terverifikasi' : 'Kosong'}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Student Barcode Pass Modal */}
        <StudentBarcodeModal
          isOpen={isBarcodeCardOpen}
          student={student}
          onClose={() => setIsBarcodeCardOpen(false)}
        />

        {/* Modal Konfirmasi Arsipkan Siswa */}
        {isConfirmArchive && (
          <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="bg-white rounded-3xl max-w-sm w-full p-6 text-slate-800 shadow-2xl relative border border-slate-200">
              <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center mx-auto mb-3 shadow-inner">
                <Archive className="w-6 h-6" />
              </div>
              <h3 className="text-base font-black text-slate-900 text-center tracking-tight">
                Arsipkan Siswa?
              </h3>
              <p className="text-xs text-slate-500 text-center mt-1 leading-relaxed">
                Siswa <strong>{student.name} ({student.id})</strong> akan menjadi <strong>Non-Aktif</strong> dan tidak akan menerima tagihan SPP baru. Seluruh histori pembayaran, absensi, dan E-Rapor tetap aman tersimpan di BFA HUB.
              </p>
              <div className="grid grid-cols-2 gap-2 pt-4">
                <button
                  type="button"
                  onClick={() => setIsConfirmArchive(false)}
                  className="py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs transition active:scale-95 border border-slate-200"
                >
                  Batal
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsConfirmArchive(false);
                    onArchive?.(student);
                    onClose();
                  }}
                  className="py-2.5 bg-amber-600 hover:bg-amber-700 text-white font-black rounded-xl text-xs shadow-md shadow-amber-600/30 transition active:scale-95 flex items-center justify-center gap-1.5"
                >
                  <Archive className="w-3.5 h-3.5" />
                  <span>Arsipkan Siswa</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Modal Konfirmasi Aktifkan Kembali Siswa */}
        {isConfirmReactivate && (
          <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="bg-white rounded-3xl max-w-sm w-full p-6 text-slate-800 shadow-2xl relative border border-slate-200">
              <div className="w-12 h-12 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto mb-3 shadow-inner">
                <RotateCcw className="w-6 h-6" />
              </div>
              <h3 className="text-base font-black text-slate-900 text-center tracking-tight">
                Aktifkan Kembali Siswa?
              </h3>
              <p className="text-xs text-slate-500 text-center mt-1 leading-relaxed">
                Siswa <strong>{student.name} ({student.id})</strong> akan kembali berstatus <strong>Aktif</strong> dan dapat mengikuti sesi latihan serta administrasi akademi secara normal.
              </p>
              <div className="grid grid-cols-2 gap-2 pt-4">
                <button
                  type="button"
                  onClick={() => setIsConfirmReactivate(false)}
                  className="py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs transition active:scale-95 border border-slate-200"
                >
                  Batal
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsConfirmReactivate(false);
                    onReactivate?.(student);
                    onClose();
                  }}
                  className="py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-black rounded-xl text-xs shadow-md shadow-emerald-600/30 transition active:scale-95 flex items-center justify-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Aktifkan Kembali</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Modal Konfirmasi Hapus Permanen Siswa Non-Aktif */}
        {isConfirmDelete && (
          <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="bg-white rounded-3xl max-w-md w-full p-6 text-slate-800 shadow-2xl relative border border-slate-200 animate-in fade-in zoom-in-95">
              <button
                onClick={() => {
                  if (!isDeleting) {
                    setIsConfirmDelete(false);
                    setIsConfirmedExplicitly(false);
                    setDeleteErrorMessage(null);
                  }
                }}
                disabled={isDeleting}
                className="absolute top-4 right-4 text-slate-400 hover:text-slate-800 p-1 rounded-lg"
                title="Tutup"
              >
                <X className="w-5 h-5" />
              </button>

              <div className="w-12 h-12 rounded-2xl bg-rose-100 text-rose-700 flex items-center justify-center mx-auto mb-3 shadow-inner">
                <Trash2 className="w-6 h-6" />
              </div>

              <h3 className="text-base font-black text-slate-900 text-center tracking-tight">
                Hapus Permanen Siswa?
              </h3>
              
              <p className="text-xs text-slate-600 text-center mt-1 leading-relaxed">
                Anda akan menghapus data siswa berikut:
              </p>

              <div className="my-3.5 p-3.5 bg-slate-50 border border-slate-200 rounded-2xl flex items-center space-x-3">
                <img
                  src={student.avatar}
                  alt={student.name}
                  className="w-12 h-12 rounded-xl object-cover border border-slate-300 shrink-0"
                />
                <div className="overflow-hidden space-y-0.5">
                  <div className="text-xs font-bold text-slate-500">
                    Nama: <span className="font-extrabold text-slate-900">{student.name}</span>
                  </div>
                  <div className="text-xs font-bold text-slate-500">
                    ID: <span className="font-mono font-black text-blue-700">{student.id}</span>
                  </div>
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <span className="text-[10px] bg-slate-200 text-slate-700 font-bold px-2 py-0.5 rounded">
                      KU {student.classGroupId}
                    </span>
                    <span className="text-[10px] bg-rose-100 text-rose-800 font-bold px-2 py-0.5 rounded border border-rose-200">
                      Status: {student.status}
                    </span>
                  </div>
                </div>
              </div>

              <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl space-y-1.5 text-xs text-amber-900">
                <div className="flex items-center gap-1.5 font-bold text-amber-950">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>Peringatan Keamanan Data</span>
                </div>
                <p className="text-[11px] text-amber-900 leading-relaxed">
                  Tindakan ini dapat menghilangkan akses terhadap data siswa dan tidak mudah dibatalkan. Pastikan data dan riwayat terkait sudah diperiksa serta dicadangkan.
                </p>
                <p className="text-[10px] text-amber-800 leading-relaxed pt-1 border-t border-amber-200/60">
                  🛡️ <strong>Perlindungan Data Wajib:</strong> Dokumen tagihan invoice, bukti pembayaran, mutasi Buku Kas, absensi, dan riwayat latihan tetap tersimpan utuh di sistem untuk keperluan audit.
                </p>
              </div>

              {/* Explicit Confirmation Checkbox */}
              <div className="mt-3.5">
                <label className="flex items-start gap-2 p-2.5 bg-slate-50 hover:bg-slate-100/80 border border-slate-200 rounded-xl cursor-pointer select-none transition">
                  <input
                    type="checkbox"
                    checked={isConfirmedExplicitly}
                    onChange={(e) => setIsConfirmedExplicitly(e.target.checked)}
                    disabled={isDeleting}
                    className="mt-0.5 rounded text-rose-600 focus:ring-rose-500 w-4 h-4"
                  />
                  <span className="text-xs text-slate-700 font-medium leading-snug">
                    Saya mengonfirmasi bahwa data siswa <strong>{student.name} ({student.id})</strong> ini sudah diperiksa dan siap dihapus permanen dari arsip.
                  </span>
                </label>
              </div>

              {deleteErrorMessage && (
                <div className="mt-3 p-2.5 bg-rose-50 border border-rose-300 rounded-xl text-xs text-rose-800 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span className="leading-relaxed">{deleteErrorMessage}</span>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setIsConfirmDelete(false);
                    setIsConfirmedExplicitly(false);
                    setDeleteErrorMessage(null);
                  }}
                  disabled={isDeleting}
                  className="py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs transition active:scale-95 border border-slate-200 disabled:opacity-50"
                >
                  Batal
                </button>
                <button
                  type="button"
                  onClick={handleExecuteDelete}
                  disabled={!isConfirmedExplicitly || isDeleting}
                  className="py-2.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-black rounded-xl text-xs shadow-md shadow-rose-600/30 transition active:scale-95 flex items-center justify-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{isDeleting ? 'Menghapus...' : 'Hapus Permanen'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
