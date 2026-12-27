import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { backoffSeconds, deliverBatch, sign } from '../src/webhooks.js';
import { account, db, post, resetDb } from './helpers.js';

const secret = 'test-webhook-secret';
let server: Server;
let target: { url: string; secret: string };
let received: { headers: IncomingHttpHeaders; body: string }[];
let reply: number;

beforeEach(async () => {
  await resetDb();
  received = [];
  reply = 200;
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ headers: req.headers, body });
    res.writeHead(reply).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  target = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, secret };
  const [buyer, seller] = [await account(100), await account()];
  await post('/v1/escrows', { buyerAccountId: buyer, sellerAccountId: seller, amount: 100 }).expect(201);
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
afterAll(() => db.end());

const event = async () => (await db.query('SELECT * FROM outbox')).rows[0];

it('delivers a signed event once', async () => {
  expect(await deliverBatch(db, target)).toBe(1);
  expect(await deliverBatch(db, target)).toBe(0);
  expect(received).toHaveLength(1);
  const { headers, body } = received[0]!;
  const [, t, v1] = /^t=(\d+),v1=(\w+)$/.exec(headers['x-signature'] as string)!;
  expect(v1).toBe(sign(secret, Number(t), body));
  expect(JSON.parse(body)).toMatchObject({ type: 'escrow.held', data: { amount: 100, status: 'held' } });
  expect((await event()).status).toBe('delivered');
});

it('waits before retrying a failure, then succeeds', async () => {
  reply = 500;
  await deliverBatch(db, target);
  expect(await event()).toMatchObject({ status: 'pending', attempts: 1, last_error: 'HTTP 500' });
  expect(await deliverBatch(db, target)).toBe(0);
  reply = 200;
  await db.query('UPDATE outbox SET next_attempt_at = now()');
  await deliverBatch(db, target);
  expect(await event()).toMatchObject({ status: 'delivered', attempts: 2 });
});

it('gives up after the last attempt', async () => {
  reply = 500;
  await db.query('UPDATE outbox SET attempts = 7');
  await deliverBatch(db, target);
  expect((await event()).status).toBe('failed');
});

it('does not send an event twice when workers run together', async () => {
  await Promise.all(Array.from({ length: 5 }, () => deliverBatch(db, target)));
  expect(received).toHaveLength(1);
});

it('doubles the delay up to one hour', () => {
  expect([1, 2, 3, 20].map(backoffSeconds)).toEqual([10, 20, 40, 3600]);
});
