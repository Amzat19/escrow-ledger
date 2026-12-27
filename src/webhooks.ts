import { createHmac } from 'node:crypto';
import type { Logger } from 'pino';
import type { Db } from './db.js';

const BATCH = 10;
const MAX_ATTEMPTS = 8;
const TIMEOUT_MS = 5_000;
const LEASE = '30 seconds'; // Must be longer than TIMEOUT_MS.

export interface WebhookTarget {
  url: string;
  secret: string;
}

interface OutboxRow {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
  created_at: Date;
}

/** The receiver recomputes this over `${timestamp}.${rawBody}` and rejects old timestamps. */
export const sign = (secret: string, timestamp: number, body: string) =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

export const backoffSeconds = (attempts: number) => Math.min(10 * 2 ** (attempts - 1), 3600);

async function send(target: WebhookTarget, row: OutboxRow): Promise<string | null> {
  const body = JSON.stringify({ id: row.id, type: row.type, createdAt: row.created_at, data: row.payload });
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${timestamp},v1=${sign(target.secret, timestamp, body)}` },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.ok ? null : `HTTP ${res.status}`;
  } catch (err) {
    return String(err);
  }
}

/**
 * Delivers one batch of due events and returns its size. Delivery is at least once.
 *
 * Claiming pushes next_attempt_at forward, which works as a lease: SKIP LOCKED keeps workers off each
 * other's rows, and if a worker dies the event becomes due again. No row lock is held during HTTP calls.
 */
export async function deliverBatch(db: Db, target: WebhookTarget): Promise<number> {
  const { rows } = await db.query<OutboxRow>(
    `UPDATE outbox SET attempts = attempts + 1, next_attempt_at = now() + $2::interval
     WHERE id IN (SELECT id FROM outbox WHERE status = 'pending' AND next_attempt_at <= now()
                  ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id, type, payload, attempts, created_at`,
    [BATCH, LEASE],
  );
  await Promise.all(
    rows.map(async (row) => {
      const error = await send(target, row);
      const status = error === null ? 'delivered' : row.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
      // Matching on attempts ignores a late result from a worker that already lost its lease.
      await db.query(
        `UPDATE outbox SET status = $3, last_error = $4, next_attempt_at = now() + make_interval(secs => $5)
         WHERE id = $1 AND attempts = $2`,
        [row.id, row.attempts, status, error, backoffSeconds(row.attempts)],
      );
    }),
  );
  return rows.length;
}

/** Polls until stopped. The returned function resolves once the current batch has finished. */
export function startWebhookWorker(db: Db, target: WebhookTarget, logger: Logger, pollMs = 1_000) {
  const stop = new AbortController();
  const loop = (async () => {
    while (!stop.signal.aborted) {
      const sent = await deliverBatch(db, target).catch((err) => {
        logger.error({ err }, 'webhook batch failed');
        return 0;
      });
      if (sent > 0) continue;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          stop.signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, pollMs);
        stop.signal.addEventListener('abort', done);
      });
    }
  })();
  return async () => {
    stop.abort();
    await loop;
  };
}
