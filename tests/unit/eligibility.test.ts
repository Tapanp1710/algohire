import { describe, expect, it } from 'vitest';
import { evaluate, validateCriteria } from '../../services/workflow/src/eligibility.js';
import { parseCsv, validateCandidateCsv } from '../../services/workflow/src/csv.js';

const rule = [
  { field: 'attendance', op: '>=', value: 75 },
  { field: 'marks', op: '>=', value: 60 },
] as const;

describe('eligibility engine', () => {
  it('passes a candidate meeting all criteria (boundary inclusive)', () => {
    const r = evaluate({ attendance: 75, marks: 60 }, [...rule]);
    expect(r.eligible).toBe(true);
    expect(r.reasons.every((x) => x.passed)).toBe(true);
  });
  it('fails with per-criterion reasons', () => {
    const r = evaluate({ attendance: 90, marks: 59.5 }, [...rule]);
    expect(r.eligible).toBe(false);
    expect(r.reasons.find((x) => x.field === 'marks')).toMatchObject({ passed: false, actual: 59.5, required: 60 });
  });
  it('treats a missing optional score as failing a criterion that needs it', () => {
    const r = evaluate({ attendance: 90, marks: 90, practical: null }, [...rule, { field: 'practical', op: '>=', value: 50 }]);
    expect(r.eligible).toBe(false);
  });
  it('validates rule definitions', () => {
    expect(validateCriteria([{ field: 'marks', op: '>=', value: 65 }]).ok).toBe(true);
    expect(validateCriteria([{ field: 'height', op: '>=', value: 65 }]).ok).toBe(false);
    expect(validateCriteria([]).ok).toBe(false);
    expect(validateCriteria([{ field: 'marks', op: '~', value: 500 }]).ok).toBe(false);
  });
});

describe('CSV validation', () => {
  it('parses quoted fields', () => {
    expect(parseCsv('a,b\n"x, y","he said ""hi"""\n')).toEqual([['a', 'b'], ['x, y', 'he said "hi"']]);
  });
  it('accepts a valid file', () => {
    const { rows, errors } = validateCandidateCsv('enrollment_no,name,phone,attendance,marks\nEN-001,Asha Rao,9876543210,80,72\n');
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(1);
  });
  it('reports row-level errors and returns no rows when any row is invalid', () => {
    const csv = [
      'enrollment_no,name,phone,attendance,marks,email',
      'EN-001,Asha Rao,9876543210,80,72,asha@example.com',
      'EN-002,B,12345,120,abc,not-an-email',
      'EN-001,Dup Person,9876543211,80,72,',
    ].join('\n');
    const { rows, errors } = validateCandidateCsv(csv);
    expect(rows).toEqual([]);
    const row3 = errors.filter((e) => e.row === 3).map((e) => e.column).sort();
    expect(row3).toEqual(['attendance', 'email', 'marks', 'name', 'phone']);
    expect(errors.find((e) => e.row === 4)?.message).toMatch(/duplicate of row 2/);
  });
  it('rejects missing and unknown columns', () => {
    const { errors } = validateCandidateCsv('enrollment_no,name,foo\nA1,x,y');
    expect(errors.map((e) => e.message)).toEqual(expect.arrayContaining([expect.stringMatching(/missing required column "phone"/), expect.stringMatching(/unknown column "foo"/)]));
  });
});
