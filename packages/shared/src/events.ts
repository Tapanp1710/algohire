import { randomUUID } from 'node:crypto';

export interface EventEnvelope<T = any> {
  eventId: string;
  type: string;
  aggregateId: string;
  occurredAt: string;
  correlationId?: string;
  source: string;
  payload: T;
}

/** Event catalogue — see docs/EVENTS.md */
export const EventTypes = {
  BatchApproved: 'batch.approved',
  CorrectionApproved: 'correction.approved',
  CertificateIssued: 'certificate.issued',
  CertificateRevoked: 'certificate.revoked',
  CertificateReplaced: 'certificate.replaced',
  NotificationDelivered: 'notification.delivered',
} as const;

export function makeEvent<T>(source: string, type: string, aggregateId: string, payload: T, correlationId?: string): EventEnvelope<T> {
  return { eventId: randomUUID(), type, aggregateId, occurredAt: new Date().toISOString(), correlationId, source, payload };
}
