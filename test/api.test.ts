import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { account, app, balanceOf, db, get, ledgerProblems, post, resetDb } from './helpers.js';

beforeEach(resetDb);
afterEach(async () => expect(await ledgerProblems()).toEqual({ mismatched: 0, total: 0 }));
afterAll(() => db.end());

describe('requests', () => {
  it('rejects a missing or wrong API key', async () => {
    await request(app).get(`/v1/accounts/${randomUUID()}`).expect(401);
    await request(app).get(`/v1/accounts/${randomUUID()}`).set('authorization', 'Bearer nope').expect(401);
  });

  it('serves health checks without a key', async () => {
    await request(app).get('/healthz').expect(200);
    await request(app).get('/readyz').expect(200);
  });

  it.each([0, -5, 1.5, '100', 1_000_000_000_001])('rejects the amount %s', async (amount) => {
    const id = await account();
    const res = await post(`/v1/accounts/${id}/deposits`, { amount }).expect(400);
    expect(res.body.error.code).toBe('invalid_request');
  });

  it('answers malformed JSON with 400 and unknown routes with 404', async () => {
    await post('/v1/accounts').set('content-type', 'application/json').send('{"a":').expect(400);
    await get('/v1/nothing').expect(404);
  });
});

describe('accounts', () => {
  it('allows one account per owner and currency', async () => {
    await post('/v1/accounts', { ownerRef: 'u1', currency: 'NGN' }).expect(201);
    await post('/v1/accounts', { ownerRef: 'u1', currency: 'USD' }).expect(201);
    const res = await post('/v1/accounts', { ownerRef: 'u1', currency: 'NGN' }).expect(409);
    expect(res.body.error.code).toBe('account_exists');
  });

  it('pages through entries, newest first', async () => {
    const id = await account();
    for (const amount of [1, 2, 3]) await post(`/v1/accounts/${id}/deposits`, { amount }).expect(201);
    const first = (await get(`/v1/accounts/${id}/entries?limit=2`).expect(200)).body;
    expect(first.items.map((e: any) => [e.amount, e.balanceAfter])).toEqual([[3, 6], [2, 3]]);
    const second = (await get(`/v1/accounts/${id}/entries?limit=2&before=${first.nextBefore}`).expect(200)).body;
    expect(second.items.map((e: any) => e.amount)).toEqual([1]);
    expect(second.nextBefore).toBeNull();
  });

  it('does not expose system accounts', async () => {
    await account(100);
    const { rows } = await db.query("SELECT id FROM accounts WHERE kind = 'external'");
    await get(`/v1/accounts/${rows[0].id}`).expect(404);
  });
});

describe('escrow', () => {
  it('holds the money, then releases it to the seller', async () => {
    const [buyer, seller] = [await account(1000), await account()];
    const { body } = await post('/v1/escrows', { buyerAccountId: buyer, sellerAccountId: seller, amount: 400 }).expect(201);
    expect([body.status, await balanceOf(buyer), await balanceOf(seller)]).toEqual(['held', 600, 0]);
    await post(`/v1/escrows/${body.id}/release`).expect(200);
    expect([await balanceOf(buyer), await balanceOf(seller)]).toEqual([600, 400]);
    expect((await get(`/v1/escrows/${body.id}`)).body.status).toBe('released');
  });

  it('refunds the buyer, and cannot settle twice', async () => {
    const [buyer, seller] = [await account(1000), await account()];
    const { body } = await post('/v1/escrows', { buyerAccountId: buyer, sellerAccountId: seller, amount: 400 }).expect(201);
    await post(`/v1/escrows/${body.id}/refund`).expect(200);
    const again = await post(`/v1/escrows/${body.id}/release`).expect(409);
    expect(again.body.error.code).toBe('escrow_already_settled');
    expect([await balanceOf(buyer), await balanceOf(seller)]).toEqual([1000, 0]);
  });

  it('rejects low balance, same account and mixed currencies, and leaves nothing behind', async () => {
    const [buyer, seller, dollars] = [await account(100), await account(), await account(0, 'USD')];
    const attempt = async (sellerAccountId: string, amount: number) =>
      (await post('/v1/escrows', { buyerAccountId: buyer, sellerAccountId, amount }).expect(422)).body.error.code;
    expect(await attempt(seller, 101)).toBe('insufficient_funds');
    expect(await attempt(buyer, 50)).toBe('same_account');
    expect(await attempt(dollars, 50)).toBe('currency_mismatch');
    const { rows } = await db.query('SELECT (SELECT count(*) FROM escrows) AS escrows, (SELECT count(*) FROM outbox) AS events');
    expect(rows[0]).toEqual({ escrows: 0, events: 0 });
  });
});

describe('idempotency', () => {
  it('requires a key', async () => {
    await post('/v1/accounts', { ownerRef: 'u1', currency: 'NGN' }).unset('idempotency-key').expect(400);
  });

  it('replays the first response', async () => {
    const id = await account();
    const first = await post(`/v1/accounts/${id}/deposits`, { amount: 50 }, 'k1').expect(201);
    const second = await post(`/v1/accounts/${id}/deposits`, { amount: 50 }, 'k1').expect(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(await balanceOf(id)).toBe(50);
  });

  it('rejects the same key with a different body', async () => {
    const id = await account();
    await post(`/v1/accounts/${id}/deposits`, { amount: 50 }, 'k1').expect(201);
    await post(`/v1/accounts/${id}/deposits`, { amount: 51 }, 'k1').expect(422);
  });

  it('lets a key be reused after a failed request', async () => {
    const [buyer, seller] = [await account(), await account()];
    const body = { buyerAccountId: buyer, sellerAccountId: seller, amount: 10 };
    await post('/v1/escrows', body, 'k1').expect(422);
    await post(`/v1/accounts/${buyer}/deposits`, { amount: 10 }).expect(201);
    await post('/v1/escrows', body, 'k1').expect(201);
  });
});

describe('concurrency', () => {
  it('never overspends an account', async () => {
    const [buyer, seller] = [await account(500), await account()];
    const results = await Promise.all(
      Array.from({ length: 20 }, () => post('/v1/escrows', { buyerAccountId: buyer, sellerAccountId: seller, amount: 100 })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(5);
    expect(results.filter((r) => r.status === 422)).toHaveLength(15);
    expect(await balanceOf(buyer)).toBe(0);
  });

  it('runs once when the same key arrives many times together', async () => {
    const id = await account();
    const results = await Promise.all(Array.from({ length: 15 }, () => post(`/v1/accounts/${id}/deposits`, { amount: 10 }, 'k1')));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(await balanceOf(id)).toBe(10);
  });

  it('settles once when release and refund race', async () => {
    const [buyer, seller] = [await account(100), await account()];
    const { body } = await post('/v1/escrows', { buyerAccountId: buyer, sellerAccountId: seller, amount: 100 }).expect(201);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => post(`/v1/escrows/${body.id}/${i % 2 ? 'release' : 'refund'}`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await balanceOf(buyer)) + (await balanceOf(seller))).toBe(100);
  });

  it('does not deadlock when two accounts pay each other', async () => {
    const [a, b] = [await account(1000), await account(1000)];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        post('/v1/escrows', { buyerAccountId: i % 2 ? a : b, sellerAccountId: i % 2 ? b : a, amount: 10 }),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
  });
});

describe('database guarantees', () => {
  it('refuses an unbalanced transaction at commit', async () => {
    const id = await account();
    const tx = await db.connect();
    try {
      await tx.query('BEGIN');
      const { rows } = await tx.query("INSERT INTO transactions (type) VALUES ('deposit') RETURNING id");
      await tx.query('INSERT INTO entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, 5, 5)', [rows[0].id, id]);
      await expect(tx.query('COMMIT')).rejects.toThrow(/not balanced/);
    } finally {
      tx.release();
    }
  });

  it('refuses to edit or delete history', async () => {
    await account(100);
    await expect(db.query('UPDATE entries SET amount = 1')).rejects.toThrow(/append-only/);
    await expect(db.query('DELETE FROM transactions')).rejects.toThrow(/append-only/);
  });
});
