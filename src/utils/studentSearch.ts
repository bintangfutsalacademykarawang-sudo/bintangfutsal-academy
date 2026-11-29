import { Student } from '../types';

export function matchesStudentSearch(st: Partial<Student>, query: string): boolean {
  const q = (query || '').trim().toLowerCase();
  if (!q) return true;
  const qDigits = q.replace(/\D/g, '');
  const phoneStr = (st.phone || '').toLowerCase();
  const phoneDigits = (st.phone || '').replace(/\D/g, '');

  return (
    (st.name || '').toLowerCase().includes(q) ||
    (st.nickname || '').toLowerCase().includes(q) ||
    (st.id || '').toLowerCase().includes(q) ||
    (st.parentName || '').toLowerCase().includes(q) ||
    (st.birthPlace || '').toLowerCase().includes(q) ||
    phoneStr.includes(q) ||
    (qDigits.length >= 3 && phoneDigits.includes(qDigits))
  );
}
