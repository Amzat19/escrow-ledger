import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Set TEST_DATABASE_URL to an empty database. The tests delete all data in it.');

export const db = createPool(url);
export const API_KEY = 'test-only-api-key';
export const app = createApp({ db, apiKey: API_KEY, logger: pino({ level: 'silent' }) });

export async function resetDb() {
  await migrate(db);
  await db.query('TRUNCATE accounts, escrows, transactions, entries, idempotency_keys, outbox');
}

export const get = (path: string) => request(app).get(path).set('authorization', `Bearer ${API_KEY}`);
export const post = (path: string, body?: object, key: string = randomUUID()) =>
  request(app).post(path).set('authorization', `Bearer ${API_KEY}`).set('idempotency-key', key).send(body);

export async function account(balance = 0, currency = 'NGN'): Promise<string> {
  const { body } = await post('/v1/accounts', { ownerRef: randomUUID(), currency }).expect(201);
  if (balance > 0) await post(`/v1/accounts/${body.id}/deposits`, { amount: balance }).expect(201);
  return body.id;
}
export const balanceOf = async (id: string) => (await get(`/v1/accounts/${id}`).expect(200)).body.balance as number;

/** Every stored balance must equal the sum of its entries, and all money must add up to zero. */
export async function ledgerProblems() {
  const { rows } = await db.query(
    `SELECT a.id FROM accounts a LEFT JOIN entries e ON e.account_id = a.id
     GROUP BY a.id HAVING a.balance <> COALESCE(sum(e.amount), 0)`,
  );
  const total = await db.query('SELECT COALESCE(sum(balance), 0)::bigint AS total FROM accounts');
  return { mismatched: rows.length, total: total.rows[0].total };
}
