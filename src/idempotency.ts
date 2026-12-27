import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { type Db, type Tx, withTransaction } from './db.js';
import { ApiError } from './errors.js';

/**
 * Runs a write at most once per Idempotency-Key and replays the saved response on retries.
 *
 * The key is inserted in the same transaction as the work. A concurrent request with the same key
 * blocks on that insert until the first one commits (then it replays) or rolls back (then it runs).
 * Failed requests roll back, so the client can fix the problem and reuse the key.
 */
export async function idempotent(
  db: Db,
  req: Request,
  res: Response,
  status: number,
  work: (tx: Tx) => Promise<unknown>,
): Promise<void> {
  const key = req.get('idempotency-key');
  if (!key || key.length > 200) {
    throw new ApiError(400, 'idempotency_key_required', 'Send an Idempotency-Key header of 1 to 200 characters');
  }
  const hash = createHash('sha256')
    .update(JSON.stringify([req.method, req.path, req.body ?? null]))
    .digest('hex');

  const result = await withTransaction(db, async (tx) => {
    const claimed = await tx.query(
      'INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [key, hash],
    );
    if (claimed.rowCount === 0) {
      const { rows } = await tx.query('SELECT request_hash, status_code, response FROM idempotency_keys WHERE key = $1', [key]);
      if (rows[0].request_hash !== hash) {
        throw new ApiError(422, 'idempotency_key_reused', 'This Idempotency-Key was used for a different request');
      }
      return { status: rows[0].status_code as number, body: rows[0].response, replayed: true };
    }
    const body = await work(tx);
    await tx.query('UPDATE idempotency_keys SET status_code = $2, response = $3 WHERE key = $1', [key, status, JSON.stringify(body)]);
    return { status, body, replayed: false };
  });

  if (result.replayed) res.set('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
}
