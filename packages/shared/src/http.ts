import express, { type NextFunction, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { authenticate } from './auth.js';
import type { Logger } from './logger.js';

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}

/** Express app with JSON/CSV parsing, CORS, correlation IDs, structured request logs and JWT parsing. */
export function createApp(log: Logger) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '5mb' }));
  app.use((req, res, next) => {
    const id = req.header('x-correlation-id') ?? randomUUID();
    (req as any).correlationId = id;
    res.setHeader('x-correlation-id', id);
    const start = Date.now();
    res.on('finish', () => log.info({ correlationId: id, method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - start }, 'request'));
    next();
  });
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, X-Correlation-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(authenticate);
  return app;
}

export function errorHandler(log: Logger) {
  return (err: any, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, details: err.details });
    log.error({ err: err?.message, stack: err?.stack, correlationId: (req as any).correlationId }, 'unhandled error');
    res.status(500).json({ error: 'internal error', correlationId: (req as any).correlationId });
  };
}

export const cid = (req: Request): string => (req as any).correlationId;

/** Wraps async handlers so rejections reach the error handler (Express 4). */
export const ah = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };
