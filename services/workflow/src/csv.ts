/** Minimal RFC-4180 CSV parser + candidate row validation with row-level errors. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

export interface CandidateRow { enrollment_no: string; name: string; phone: string; email: string | null; attendance: number; marks: number; practical: number | null }
export interface RowError { row: number; column?: string; value?: string; message: string }

const REQUIRED = ['enrollment_no', 'name', 'phone', 'attendance', 'marks'];
const OPTIONAL = ['email', 'practical'];
export const MAX_ROWS = 5000;

function pct(v: string): number | null {
  if (!/^\d+(\.\d{1,2})?$/.test(v.trim())) return null;
  const n = Number(v);
  return n >= 0 && n <= 100 ? n : null;
}

export function validateCandidateCsv(text: string): { rows: CandidateRow[]; errors: RowError[] } {
  const errors: RowError[] = [];
  const table = parseCsv(text ?? '');
  if (table.length === 0) return { rows: [], errors: [{ row: 1, message: 'CSV is empty' }] };
  const header = table[0].map((h) => h.trim().toLowerCase());
  for (const col of REQUIRED) if (!header.includes(col)) errors.push({ row: 1, column: col, message: `missing required column "${col}"` });
  for (const col of header) if (!REQUIRED.includes(col) && !OPTIONAL.includes(col)) errors.push({ row: 1, column: col, message: `unknown column "${col}"` });
  if (errors.length) return { rows: [], errors };
  if (table.length < 2) return { rows: [], errors: [{ row: 1, message: 'CSV has no candidate rows' }] };
  if (table.length - 1 > MAX_ROWS) return { rows: [], errors: [{ row: 1, message: `too many rows (max ${MAX_ROWS})` }] };

  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  const seen = new Map<string, number>();
  const rows: CandidateRow[] = [];
  table.slice(1).forEach((cells, i) => {
    const rowNo = i + 2;
    const get = (c: string) => (idx[c] === undefined ? '' : (cells[idx[c]] ?? '').trim());
    const err = (column: string, message: string) => errors.push({ row: rowNo, column, value: get(column), message });
    if (cells.length !== header.length) errors.push({ row: rowNo, message: `expected ${header.length} columns, found ${cells.length}` });

    const enrollment = get('enrollment_no');
    if (!/^[A-Za-z0-9-]{3,30}$/.test(enrollment)) err('enrollment_no', 'must be 3-30 letters, digits or dashes');
    else if (seen.has(enrollment.toUpperCase())) err('enrollment_no', `duplicate of row ${seen.get(enrollment.toUpperCase())}`);
    else seen.set(enrollment.toUpperCase(), rowNo);

    const name = get('name');
    if (name.length < 2 || name.length > 100) err('name', 'must be 2-100 characters');

    const phone = get('phone').replace(/[\s-]/g, '');
    if (!/^(\+91)?[6-9]\d{9}$/.test(phone)) err('phone', 'must be a valid 10-digit mobile number');

    const email = get('email');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) err('email', 'invalid email address');

    const attendance = pct(get('attendance'));
    if (attendance === null) err('attendance', 'must be a number between 0 and 100');
    const marks = pct(get('marks'));
    if (marks === null) err('marks', 'must be a number between 0 and 100');
    const practicalRaw = get('practical');
    const practical = practicalRaw === '' ? null : pct(practicalRaw);
    if (practicalRaw !== '' && practical === null) err('practical', 'must be a number between 0 and 100');

    rows.push({ enrollment_no: enrollment.toUpperCase(), name, phone: phone.replace(/^\+91/, ''), email: email || null, attendance: attendance ?? 0, marks: marks ?? 0, practical });
  });
  return { rows: errors.length ? [] : rows, errors };
}
