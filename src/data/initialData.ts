import { Student, CashMutation, Invoice, Attendance, SkillIndicator, StudentReport, TrainingSchedule } from '../types';

export const CURRENT_SYSTEM_YEAR = 2026;

// Public-safe empty initial collections (zero hardcoded student/parent/coach/venue data)
export const INITIAL_STUDENTS: Student[] = [];

export const INITIAL_CASH_MUTATIONS: CashMutation[] = [];

export const INITIAL_SCHEDULES: TrainingSchedule[] = [];

export const INITIAL_INVOICES: Invoice[] = [];

export const INITIAL_ATTENDANCES: Attendance[] = [];

export const INITIAL_SKILL_INDICATORS: SkillIndicator[] = [
  // 1. TEKNIK (SKILLS)
  { key: 'pass', name: 'Passing', shortName: 'Passing', score: 0, category: 'Teknik' },
  { key: 'ctrl', name: 'Ball Control', shortName: 'Ball Control', score: 0, category: 'Teknik' },
  { key: 'drib', name: 'Dribbling', shortName: 'Dribbling', score: 0, category: 'Teknik' },
  { key: 'shoot', name: 'Shooting', shortName: 'Shooting', score: 0, category: 'Teknik' },

  // 2. FISIK & MOTORIK
  { key: 'stamina', name: 'Stamina', shortName: 'Stamina', score: 0, category: 'Fisik' },
  { key: 'kelincahan', name: 'Kelincahan', shortName: 'Kelincahan', score: 0, category: 'Fisik' },
  { key: 'koordinasi', name: 'Koordinasi', shortName: 'Koordinasi', score: 0, category: 'Fisik' },
  { key: 'keseimbangan', name: 'Keseimbangan', shortName: 'Keseimbangan', score: 0, category: 'Fisik' },

  // 3. MENTAL & SIKAP
  { key: 'p_diri', name: 'Percaya Diri', shortName: 'Percaya Diri', score: 0, category: 'Mental' },
  { key: 'fokus', name: 'Fokus', shortName: 'Fokus', score: 0, category: 'Mental' },
  { key: 'disiplin', name: 'Disiplin', shortName: 'Disiplin', score: 0, category: 'Mental' },
  { key: 'k_sama', name: 'Kerja Sama', shortName: 'Kerja Sama', score: 0, category: 'Mental' },
  { key: 'sportif', name: 'Sportivitas', shortName: 'Sportivitas', score: 0, category: 'Mental' },
];

export const INITIAL_COACH_NOTES =
  'Belum ada evaluasi nilai untuk periode berjalan. Silakan klik tombol Edit Nilai untuk memasukkan penilaian riil atlet.';

export function createDefaultReport(studentId: string, _studentName?: string, _position?: string): StudentReport {
  const indicators = INITIAL_SKILL_INDICATORS.map((item) => ({ ...item, score: 0 }));

  return {
    studentId,
    skillIndicators: indicators,
    coachNotes: INITIAL_COACH_NOTES,
    evaluationDate: '2026-10-01',
    attendancePercent: 0,
    totalSessions: 0,
  };
}

export const INITIAL_STUDENT_REPORTS: Record<string, StudentReport> = {};

export const ALL_KU_CATEGORIES: string[] = Array.from({ length: 38 }, (_, i) => `U${i + 3}`); // U3 to U40

export interface KUCategoryInfo {
  code: string;
  age: number;
  birthYear: number;
  bracket: 'Usia Dini' | 'Grassroots' | 'Remaja' | 'Senior';
}

export function getKUCategoryInfo(code: string, currentYear = CURRENT_SYSTEM_YEAR): KUCategoryInfo | null {
  const ageNum = parseInt(code.replace('U', ''), 10);
  if (isNaN(ageNum)) return null;
  let bracket: 'Usia Dini' | 'Grassroots' | 'Remaja' | 'Senior' = 'Grassroots';
  if (ageNum <= 7) bracket = 'Usia Dini';
  else if (ageNum <= 12) bracket = 'Grassroots';
  else if (ageNum <= 17) bracket = 'Remaja';
  else bracket = 'Senior';

  return {
    code: `U${ageNum}`,
    age: ageNum,
    birthYear: currentYear - ageNum,
    bracket,
  };
}

export function calculateAgeAndGroup(birthDateStr: string, currentYear = CURRENT_SYSTEM_YEAR): { age: number; group: string } {
  if (!birthDateStr) return { age: 0, group: 'U10' };
  const birthYear = new Date(birthDateStr).getFullYear();
  if (isNaN(birthYear)) return { age: 0, group: 'U10' };
  
  const calculatedAge = currentYear - birthYear;
  const clampedAge = Math.max(3, Math.min(40, calculatedAge));
  const groupKey = 'U' + clampedAge;
  return { age: calculatedAge, group: groupKey };
}

export function formatDateIndo(dateStr: string): string {
  if (!dateStr) return '-';
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  const months = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const year = parts[0];
  const monthIndex = parseInt(parts[1], 10) - 1;
  const day = parseInt(parts[2], 10);
  if (monthIndex < 0 || monthIndex >= 12) return dateStr;
  return `${day} ${months[monthIndex]} ${year}`;
}

/**
 * Automatically calculates the next student ID by finding the maximum numerical suffix
 * among all existing IDs and adding 1 (e.g. if BFA-001 ... BFA-010 exist, returns BFA-011).
 */
export function getNextStudentId(existingStudents: { id?: string }[]): string {
  let maxNum = 83; // Ground-truth baseline from production Firestore (never suggests below BFA-084)
  for (const s of existingStudents) {
    if (!s || !s.id || typeof s.id !== 'string') continue;
    const match = s.id.match(/\d+/g);
    if (match && match.length > 0) {
      const num = parseInt(match[match.length - 1], 10);
      if (!isNaN(num) && num > maxNum) {
        maxNum = num;
      }
    }
  }
  const nextNum = maxNum + 1;
  return `BFA-${String(nextNum).padStart(3, '0')}`;
}

/**
 * Sanitizes students list ensuring every student has a valid non-empty ID.
 * If any student has an empty or missing ID, sequentially generates one.
 */
export function sanitizeStudentsList(studentsList: Student[]): { list: Student[]; changed: boolean } {
  let maxNum = 0;
  for (const s of studentsList) {
    if (s && s.id && typeof s.id === 'string' && s.id.trim() !== '') {
      const match = s.id.match(/\d+/g);
      if (match && match.length > 0) {
        const num = parseInt(match[match.length - 1], 10);
        if (!isNaN(num) && num > maxNum) {
          maxNum = num;
        }
      }
    }
  }

  let changed = false;
  const list = studentsList.map((st) => {
    let item = st;
    if (!item.id || typeof item.id !== 'string' || item.id.trim() === '') {
      changed = true;
      maxNum += 1;
      const assignedId = `BFA-${String(maxNum).padStart(3, '0')}`;
      item = {
        ...item,
        id: assignedId,
      };
    }
    // Clean up placeholder phone '08' or '0' so it never falsely matches parent logins
    if (item.phone && (item.phone.trim() === '08' || item.phone.trim() === '0')) {
      changed = true;
      item = {
        ...item,
        phone: '',
      };
    }
    return item;
  });

  return { list, changed };
}
