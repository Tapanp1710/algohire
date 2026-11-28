/**
 * Configurable eligibility engine. Rules are JSON criteria stored per course version,
 * so qualifying rules change without code changes.
 */
export const CRITERION_FIELDS = ['attendance', 'marks', 'practical'] as const;
export type CriterionField = (typeof CRITERION_FIELDS)[number];
export const OPERATORS = ['>=', '>', '<=', '<', '=='] as const;
export type Operator = (typeof OPERATORS)[number];

export interface Criterion { field: CriterionField; op: Operator; value: number; label?: string }
export interface CandidateScores { attendance: number; marks: number; practical?: number | null }
export interface CriterionResult { field: CriterionField; op: Operator; required: number; actual: number | null; passed: boolean; label?: string }
export interface Evaluation { eligible: boolean; reasons: CriterionResult[] }

export function validateCriteria(input: unknown): { ok: true; criteria: Criterion[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(input) || input.length === 0) return { ok: false, errors: ['criteria must be a non-empty array'] };
  input.forEach((c: any, i) => {
    if (!CRITERION_FIELDS.includes(c?.field)) errors.push(`criteria[${i}].field must be one of ${CRITERION_FIELDS.join(', ')}`);
    if (!OPERATORS.includes(c?.op)) errors.push(`criteria[${i}].op must be one of ${OPERATORS.join(' ')}`);
    if (typeof c?.value !== 'number' || !Number.isFinite(c.value) || c.value < 0 || c.value > 100) errors.push(`criteria[${i}].value must be a number 0-100`);
  });
  if (errors.length) return { ok: false, errors };
  return { ok: true, criteria: (input as any[]).map((c) => ({ field: c.field, op: c.op, value: c.value, ...(c.label ? { label: String(c.label) } : {}) })) };
}

function compare(actual: number, op: Operator, required: number): boolean {
  switch (op) {
    case '>=': return actual >= required;
    case '>': return actual > required;
    case '<=': return actual <= required;
    case '<': return actual < required;
    case '==': return actual === required;
  }
}

export function evaluate(c: CandidateScores, criteria: Criterion[]): Evaluation {
  const reasons = criteria.map((cr): CriterionResult => {
    const raw = c[cr.field];
    const actual = raw === null || raw === undefined ? null : Number(raw);
    return { field: cr.field, op: cr.op, required: cr.value, actual, passed: actual !== null && compare(actual, cr.op, cr.value), ...(cr.label ? { label: cr.label } : {}) };
  });
  return { eligible: reasons.every((r) => r.passed), reasons };
}
