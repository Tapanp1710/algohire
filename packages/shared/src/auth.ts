import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';

export type Role = 'centre' | 'district_officer' | 'state_officer' | 'admin';
export interface AuthUser { sub: string; username: string; role: Role; centreId?: string | null; district?: string | null }

const secret = () => process.env.JWT_SECRET ?? 'dev-only-secret-change-me';

export function signToken(u: AuthUser): string { return jwt.sign(u, secret(), { expiresIn: '12h' }); }

export function authenticate(req: Request, _res: Response, next: NextFunction) {
  const h = req.header('authorization');
  if (h?.startsWith('Bearer ')) {
    try {
      const { sub, username, role, centreId, district } = jwt.verify(h.slice(7), secret()) as AuthUser;
      (req as any).user = { sub, username, role, centreId, district };
    } catch { /* invalid token: treated as anonymous */ }
  }
  next();
}

export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const u = (req as any).user as AuthUser | undefined;
    if (!u) return res.status(401).json({ error: 'authentication required' });
    if (roles.length && !roles.includes(u.role)) return res.status(403).json({ error: `requires role: ${roles.join(' or ')}` });
    next();
  };
}

export const userOf = (req: Request) => (req as any).user as AuthUser;
