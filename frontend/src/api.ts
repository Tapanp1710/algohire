export type Service = 'workflow' | 'issuance' | 'verification';

export interface Session { token: string; user: { sub: string; username: string; role: string; centreId?: string; district?: string; displayName: string } }

export function getSession(): Session | null {
  try { const s = localStorage.getItem('algohire.session'); return s ? JSON.parse(s) : null; } catch { return null; }
}
export function setSession(s: Session | null) {
  try { s ? localStorage.setItem('algohire.session', JSON.stringify(s)) : localStorage.removeItem('algohire.session'); } catch { /* ignore */ }
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public body: any) { super(message); }
}

export async function api<T = any>(service: Service, path: string, opts: { method?: string; body?: unknown; csv?: string; headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const s = getSession();
  if (s) headers.Authorization = `Bearer ${s.token}`;
  let body: BodyInit | undefined;
  if (opts.csv !== undefined) { headers['Content-Type'] = 'text/csv'; body = opts.csv; }
  else if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
  const res = await fetch(`/api/${service}${path}`, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`, data);
  return data as T;
}

export const pdfUrl = (id: string) => `/api/issuance/certificates/${id}/pdf`;
