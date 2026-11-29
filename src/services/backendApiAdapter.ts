/**
 * BFA HUB — FRONTEND BACKEND API ADAPTER
 * Mode: STAGING-FIRST · FAIL-CLOSED · NO SILENT FALLBACK
 * 
 * Adapter frontend untuk berkomunikasi dengan Trusted Backend API Staging (/api/*).
 * Melarang keras fallback semu ke direct Firestore write jika backend gagal.
 */

export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
  };
  [key: string]: any;
}

const API_BASE = '/api';

function getAuthHeaders(token?: string): HeadersInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export async function callBackendApi<T = any>(
  endpoint: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'POST',
  body?: any,
  token?: string
): Promise<T> {
  const url = `${API_BASE}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;

  try {
    const response = await fetch(url, {
      method,
      headers: getAuthHeaders(token),
      body: body ? JSON.stringify(body) : undefined,
    });

    const contentType = response.headers.get('content-type') || '';
    const rawText = await response.text();
    let data: any = null;

    if (rawText && rawText.trim().length > 0) {
      if (contentType.includes('application/json') || rawText.trim().startsWith('{') || rawText.trim().startsWith('[')) {
        try {
          data = JSON.parse(rawText);
        } catch (parseErr) {
          console.warn(`[BackendApiAdapter] Tanggapan bukan format JSON valid dari ${endpoint}:`, parseErr);
        }
      }
    }

    if (!response.ok) {
      const serverMsg =
        data?.error?.message ||
        data?.message ||
        (typeof data?.error === 'string' ? data.error : null) ||
        (rawText && rawText.length < 200 && !rawText.includes('<html') ? rawText.trim() : null) ||
        `Layanan backend memberikan status HTTP ${response.status} (${response.statusText || 'Error'}).`;
      throw new Error(serverMsg);
    }

    if (!data) {
      const trimmed = rawText.trim().toLowerCase();
      if (trimmed.startsWith('<!doctype') || trimmed.startsWith('<html')) {
        throw new Error(`Endpoint ${endpoint} mengembalikan halaman HTML bukan JSON (HTTP ${response.status}). Pastikan server backend Express aktif atau muat ulang halaman.`);
      }
      throw new Error(`Tanggapan dari backend tidak berupa format JSON yang valid (HTTP ${response.status}).`);
    }

    return data as T;
  } catch (err: any) {
    console.error(`[BackendApiAdapter] Error calling ${endpoint}:`, err);
    throw new Error(err.message || 'Koneksi ke backend staging gagal. Transaksi dibatalkan (Fail-Closed).');
  }
}

function assertTokenPresent(token: string | undefined, actionLabel: string): string {
  if (!token || !token.trim()) {
    throw new Error(`Token autentikasi Firebase wajib aktif untuk operasi ${actionLabel} (Fail-Closed).`);
  }
  return token.trim();
}

/**
 * API Methods
 */
export const backendApi = {
  healthCheck: () => callBackendApi('/health', 'GET'),
  
  loginAdmin: (email: string, password: string, isActive: boolean = true) => 
    callBackendApi('/auth/login-admin', 'POST', { email, password, isActive }),

  loginParent: (phone: string, studentId?: string, password?: string) => 
    callBackendApi('/auth/login-parent', 'POST', { phone, studentId, password }),

  switchParentStudent: (studentId: string, token: string) => {
    const validToken = assertTokenPresent(token, 'beralih akun anak');
    return callBackendApi('/parent/switch-student', 'POST', { studentId }, validToken);
  },

  registerStudent: (payload: any, token?: string) => 
    callBackendApi('/students/register', 'POST', payload, token),

  registerStudentByAdmin: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'mendaftarkan siswa baru');
    return callBackendApi('/admin/students/register', 'POST', payload, validToken);
  },

  updateStudentByAdmin: (studentId: string, payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'pembaruan profil siswa');
    return callBackendApi(`/admin/students/${encodeURIComponent(studentId.trim())}`, 'PUT', payload, validToken);
  },

  deleteStudentByAdmin: (studentId: string, token: string) => {
    const validToken = assertTokenPresent(token, 'penghapusan arsip siswa');
    return callBackendApi(`/admin/students/${encodeURIComponent(studentId.trim())}`, 'DELETE', undefined, validToken);
  },

  saveScheduleByAdmin: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'penyimpanan jadwal latihan');
    return callBackendApi('/admin/schedules/save', 'POST', payload, validToken);
  },

  deleteScheduleByAdmin: (scheduleId: string, token: string) => {
    const validToken = assertTokenPresent(token, 'penghapusan jadwal latihan');
    return callBackendApi(`/admin/schedules/${encodeURIComponent(scheduleId.trim())}`, 'DELETE', undefined, validToken);
  },

  getCoachStudents: (token: string) => {
    const validToken = assertTokenPresent(token, 'memuat daftar operasional siswa');
    return callBackendApi('/coach/students', 'GET', undefined, validToken);
  },

  getCoachCoaches: (token: string) => {
    const validToken = assertTokenPresent(token, 'memuat daftar operasional pelatih');
    return callBackendApi('/coach/coaches', 'GET', undefined, validToken);
  },

  getAdminCoaches: (token: string) => {
    const validToken = assertTokenPresent(token, 'memuat daftar pelatih');
    return callBackendApi('/admin/coaches', 'GET', undefined, validToken);
  },

  saveCoachByAdmin: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'penyimpanan data pelatih');
    return callBackendApi('/admin/coaches/save', 'POST', payload, validToken);
  },

  toggleCoachStatusByAdmin: (coachId: string, status: 'Aktif' | 'Non-Aktif', token: string) => {
    const validToken = assertTokenPresent(token, 'pembaruan status pelatih');
    return callBackendApi(
      `/admin/coaches/${encodeURIComponent(coachId.trim())}/status`,
      'POST',
      { status },
      validToken
    );
  },

  recordAttendance: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'pencatatan presensi');
    return callBackendApi('/attendance/record', 'POST', payload, validToken);
  },

  deleteAttendance: (attendanceId: string, token: string) => {
    const validToken = assertTokenPresent(token, 'penghapusan presensi');
    return callBackendApi(`/attendance/${encodeURIComponent(attendanceId.trim())}`, 'DELETE', undefined, validToken);
  },

  saveInvoice: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'penyimpanan tagihan');
    return callBackendApi('/invoices/save', 'POST', payload, validToken);
  },

  batchCreateInvoices: (invoices: any[], token: string) => {
    const validToken = assertTokenPresent(token, 'penerbitan tagihan massal');
    return callBackendApi('/invoices/batch', 'POST', { invoices }, validToken);
  },

  deleteInvoice: (invoiceId: string, token: string) => {
    const validToken = assertTokenPresent(token, 'penghapusan tagihan');
    return callBackendApi(`/invoices/${encodeURIComponent(invoiceId.trim())}`, 'DELETE', undefined, validToken);
  },

  payInvoice: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'pembayaran tagihan');
    return callBackendApi('/invoices/pay', 'POST', payload, validToken);
  },

  cancelInvoicePayment: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'pembatalan pembayaran tagihan');
    return callBackendApi('/invoices/cancel-payment', 'POST', payload, validToken);
  },

  approvePaymentVerification: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'persetujuan verifikasi transfer');
    return callBackendApi('/payment-verifications/approve', 'POST', payload, validToken);
  },

  rejectPaymentVerification: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'penolakan verifikasi transfer');
    return callBackendApi('/payment-verifications/reject', 'POST', payload, validToken);
  },

  saveCashMutation: (payload: any, token: string) => {
    const validToken = assertTokenPresent(token, 'pencatatan mutasi kas');
    return callBackendApi('/cash-mutations', 'POST', payload, validToken);
  },

  deleteCashMutation: (mutationId: string, token: string) => {
    const validToken = assertTokenPresent(token, 'penghapusan mutasi kas');
    return callBackendApi(`/cash-mutations/${encodeURIComponent(mutationId.trim())}`, 'DELETE', undefined, validToken);
  },

  setStudentPassword: (studentId: string, password: string, staffName: string | undefined, token: string) => {
    const validToken = assertTokenPresent(token, 'pengaturan kata sandi siswa');
    return callBackendApi(`/students/${encodeURIComponent(studentId.trim())}/password`, 'POST', { password, staffName }, validToken);
  },

  changeParentStudentPassword: (studentId: string, currentPassword: string, newPassword: string, token: string) => {
    const validToken = assertTokenPresent(token, 'pembaruan kata sandi portal');
    return callBackendApi(
      `/parent/students/${encodeURIComponent(studentId.trim())}/password`,
      'POST',
      { currentPassword, newPassword },
      validToken
    );
  },
};
