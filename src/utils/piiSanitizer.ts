import { Role, Student } from '../types';
import { Coach } from '../types/coach';

/**
 * Memisahkan dan menyembunyikan PII sensitif & customPassword dari state tampilan client
 * sesuai prinsip least-privilege per peran (Coach, Parent, Admin).
 */

export function sanitizeStudentForClient(student: Student, role: Role | string): Student {
  const hasCustomPassword = Boolean(
    student.hasCustomPassword ||
      (typeof student.customPassword === 'string' && student.customPassword.trim().length > 0)
  );

  // Strip plaintext customPassword from client memory (preserve boolean indicator)
  const baseWithoutSecret: Student = {
    ...student,
    hasCustomPassword,
    customPassword: hasCustomPassword ? '********' : undefined,
  };

  if (role === 'coach') {
    // Pelatih hanya membutuhkan profil operasional latihan (tanpa WA, TTL/NIK/KK/Akte/KIA/Ijazah, atau sandi)
    return {
      ...baseWithoutSecret,
      phone: '-',
      birthPlace: '-',
      birthDate: '',
      documents: {},
      customPassword: undefined,
      hasCustomPassword: false,
    };
  }

  return baseWithoutSecret;
}

export function sanitizeStudentsForRole(students: Student[], role: Role | string): Student[] {
  return students.map((st) => sanitizeStudentForClient(st, role));
}

export function stripStudentSecretFieldsForPublicDoc(student: Partial<Student>): {
  publicStudent: Partial<Student>;
  piiSubdoc: Record<string, any>;
  securitySubdoc: Record<string, any>;
} {
  const {
    customPassword,
    documents,
    phone,
    birthPlace,
    birthDate,
    ...rest
  } = student;

  const hasCustomPassword = Boolean(
    student.hasCustomPassword ||
      (typeof customPassword === 'string' && customPassword.trim().length > 0)
  );

  const piiSubdoc: Record<string, any> = {
    ...(phone !== undefined ? { phone } : {}),
    ...(birthPlace !== undefined ? { birthPlace } : {}),
    ...(birthDate !== undefined ? { birthDate } : {}),
    ...(documents !== undefined ? { documents } : {}),
  };

  const securitySubdoc: Record<string, any> = {
    ...(typeof customPassword === 'string' && customPassword.trim().length > 0
      ? { customPassword: customPassword.trim() }
      : {}),
  };

  return {
    publicStudent: {
      ...rest,
      ...(hasCustomPassword ? { hasCustomPassword: true } : {}),
    },
    piiSubdoc,
    securitySubdoc,
  };
}

export function sanitizeCoachForClient(coach: Coach, role: Role | string): Coach {
  if (role !== 'admin') {
    return {
      ...coach,
      phone: '-',
      licenseNumber: undefined,
    };
  }
  return coach;
}

/**
 * Memisahkan field sensitif pelatih (phone, licenseNumber) dari dokumen root /coaches/{id}
 * ke subdokumen /coaches/{id}/private/contact (H-01).
 */
export function stripCoachSecretFieldsForPublicDoc(coach: Partial<Coach>): {
  publicCoach: Partial<Coach>;
  privateContact: Record<string, any>;
} {
  const { phone, licenseNumber, ...rest } = coach;
  const privateContact: Record<string, any> = {
    ...(phone !== undefined ? { phone } : {}),
    ...(licenseNumber !== undefined ? { licenseNumber } : {}),
  };
  return {
    publicCoach: rest,
    privateContact,
  };
}

/**
 * Strict allowlist operational projection for Coach API (H-01).
 * NEVER includes phone, birthPlace, birthDate, documents, customPassword, or hasCustomPassword.
 */
export function projectStudentForCoachApi(student: Partial<Student> & { id: string }): Record<string, any> {
  const projected: Record<string, any> = {
    id: student.id,
    name: student.name || '',
    gender: student.gender === 'P' ? 'P' : 'L',
    parentName: student.parentName || '',
    classGroupId: student.classGroupId || '',
    status: student.status === 'Non-Aktif' ? 'Non-Aktif' : 'Aktif',
    joinedDate: student.joinedDate || '',
    jerseyNumber: typeof student.jerseyNumber === 'number' ? student.jerseyNumber : 0,
    avatar: student.avatar || '',
  };
  if (student.nickname !== undefined) projected.nickname = student.nickname;
  if (student.position !== undefined) projected.position = student.position;
  if (student.registrationStatus !== undefined) projected.registrationStatus = student.registrationStatus;
  return projected;
}

/**
 * Strict allowlist operational projection for Coach list exposed to non-admin staff (H-01).
 * NEVER includes phone or licenseNumber.
 */
export function projectCoachForStaffApi(coach: Partial<Coach> & { id: string }): Record<string, any> {
  const projected: Record<string, any> = {
    id: coach.id,
    name: coach.name || '',
    status: coach.status === 'Non-Aktif' ? 'Non-Aktif' : 'Aktif',
    classGroups: Array.isArray(coach.classGroups) ? coach.classGroups : [],
    joinedDate: coach.joinedDate || '',
  };
  if (coach.photoUrl !== undefined) projected.photoUrl = coach.photoUrl;
  if (coach.specialization !== undefined) projected.specialization = coach.specialization;
  if (coach.license !== undefined) projected.license = coach.license;
  if (coach.licenseYear !== undefined) projected.licenseYear = coach.licenseYear;
  return projected;
}

