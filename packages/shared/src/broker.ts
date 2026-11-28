import amqp from 'amqplib';
import type { EventEnvelope } from './events.js';
import type { Logger } from './logger.js';

export type Handler = (e: EventEnvelope) => Promise<void>;

export interface Broker {
  publish(e: EventEnvelope): Promise<void>;
  subscribe(queue: string, types: string[], handler: Handler): Promise<void>;
  status(): 'connected' | 'disconnected';
  close(): Promise<void>;
}

const EXCHANGE = 'algohire.events';
const MAX_ATTEMPTS = 8;

/** RabbitMQ topic-exchange broker with publisher confirms, auto-reconnect, retry and DLQ. */
export class AmqpBroker implements Broker {
  private conn: amqp.ChannelModel | null = null;
  private pubCh: amqp.ConfirmChannel | null = null;
  private connecting: Promise<void> | null = null;
  private subs: { queue: string; types: string[]; handler: Handler }[] = [];
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(private url: string, private log: Logger) {}

  status() { return this.conn && this.pubCh ? 'connected' as const : 'disconnected' as const; }

  private async ensure(): Promise<void> {
    if (this.conn && this.pubCh) return;
    if (!this.connecting) {
      this.connecting = (async () => {
        const conn = await amqp.connect(this.url);
        conn.on('error', (err) => this.log.warn({ err: err.message }, 'amqp connection error'));
        conn.on('close', () => {
          this.log.warn('amqp connection closed; will reconnect');
          this.conn = null; this.pubCh = null;
          this.scheduleReconnect(2000);
        });
        const ch = await conn.createConfirmChannel();
        ch.on('error', () => undefined);
        await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
        this.conn = conn; this.pubCh = ch;
        for (const s of this.subs) await this.bindConsumer(s.queue, s.types, s.handler);
        this.log.info('amqp connected');
      })().finally(() => { this.connecting = null; });
    }
    await this.connecting;
  }

  private scheduleReconnect(ms: number) {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try { await this.ensure(); } catch (e) {
        this.log.warn({ err: (e as Error).message }, 'amqp reconnect failed; retrying');
        this.scheduleReconnect(3000);
      }
    }, ms);
  }

  async publish(e: EventEnvelope) {
    await this.ensure();
    const ch = this.pubCh!;
    ch.publish(EXCHANGE, e.type, Buffer.from(JSON.stringify(e)), {
      persistent: true, messageId: e.eventId, contentType: 'application/json',
      headers: { 'x-correlation-id': e.correlationId },
    });
    await ch.waitForConfirms();
  }

  async subscribe(queue: string, types: string[], handler: Handler) {
    this.subs.push({ queue, types, handler });
    if (this.conn) { await this.bindConsumer(queue, types, handler); return; }
    try { await this.ensure(); } catch (e) {
      this.log.warn({ err: (e as Error).message }, 'amqp not reachable yet; retrying in background');
      this.scheduleReconnect(3000);
    }
  }

  private async bindConsumer(queue: string, types: string[], handler: Handler) {
    const ch = await this.conn!.createChannel();
    ch.on('error', () => undefined);
    await ch.assertQueue(`${queue}.dlq`, { durable: true });
    await ch.assertQueue(queue, { durable: true });
    for (const t of types) await ch.bindQueue(queue, EXCHANGE, t);
    await ch.prefetch(10);
    await ch.consume(queue, async (msg: amqp.ConsumeMessage | null) => {
      if (!msg) return;
      const attempts = Number(msg.properties.headers?.['x-attempts'] ?? 0);
      try {
        await handler(JSON.parse(msg.content.toString()));
        ch.ack(msg);
      } catch (err) {
        this.log.error({ err: (err as Error).message, queue, attempts }, 'handler failed; scheduling retry');
        const delay = Math.min(30000, 500 * 2 ** attempts);
        setTimeout(() => {
          try {
            const target = attempts + 1 >= MAX_ATTEMPTS ? `${queue}.dlq` : queue;
            ch.sendToQueue(target, msg.content, { ...msg.properties, headers: { ...msg.properties.headers, 'x-attempts': attempts + 1 } });
            ch.ack(msg);
          } catch { /* channel gone: unacked message is redelivered automatically */ }
        }, delay);
      }
    });
  }

  async close() { this.closed = true; await this.conn?.close().catch(() => undefined); }
}

/** In-process broker used by automated tests. Delivers synchronously with bounded retries. */
export class MemoryBroker implements Broker {
  private subs: { queue: string; types: string[]; handler: Handler }[] = [];
  public published: EventEnvelope[] = [];
  public down = false;
  status() { return this.down ? 'disconnected' as const : 'connected' as const; }
  async publish(e: EventEnvelope) {
    if (this.down) throw new Error('broker unavailable');
    this.published.push(e);
    for (const s of this.subs.filter((s) => s.types.includes(e.type))) {
      let lastErr: unknown;
      for (let i = 0; i < 5; i++) {
        try { await s.handler(e); lastErr = undefined; break; } catch (err) { lastErr = err; }
      }
      if (lastErr) throw lastErr;
    }
  }
  async subscribe(queue: string, types: string[], handler: Handler) { this.subs.push({ queue, types, handler }); }
  async close() {}
}
