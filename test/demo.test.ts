import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import handler from '../web/functions/demo.js';
import { API_KEY, app, db, resetDb } from './helpers.js';

let server: Server;
beforeAll(async () => {
  await new Promise<void>((resolve) => (server = app.listen(0, '127.0.0.1', () => resolve())));
});
beforeEach(async () => {
  await resetDb();
  process.env.API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.API_KEY = API_KEY;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await db.end();
});

async function call(path: string, body?: object) {
  const res = await handler(
    new Request(`http://demo.test/api/${path}`, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body) }),
  );
  const text = await res.text();
  expect(text).not.toContain(process.env.API_KEY);
  return { status: res.status, body: JSON.parse(text) };
}

it('runs a full hold and release', async () => {
  const { buyer, seller } = (await call('start', {})).body;
  const held = await call('hold', { buyer, seller, amount: 200_000, key: randomUUID() });
  expect(held.status).toBe(201);
  expect((await call('settle', { escrow: held.body.escrow.id, outcome: 'release' })).body.result).toBe('released');
  const { body } = await call(`state?buyer=${buyer}&seller=${seller}`);
  expect([body.buyer.balance, body.seller.balance]).toEqual([49_800_000, 200_000]);
  expect(body.buyer.entries.map((e: any) => e.amount)).toEqual([-200_000, 50_000_000]);
  expect(body.seller.entries).toMatchObject([{ type: 'escrow_release', amount: 200_000, escrowId: held.body.escrow.id }]);
});

it('marks a repeated request as replayed', async () => {
  const { buyer, seller } = (await call('start', {})).body;
  const request = { buyer, seller, amount: 100, key: randomUUID() };
  const [a, b] = [await call('hold', request), await call('hold', request)];
  expect([a.body.replayed, b.body.replayed]).toEqual([false, true]);
  expect(b.body.escrow.id).toBe(a.body.escrow.id);
});

it('passes on business errors', async () => {
  const { buyer, seller } = (await call('start', {})).body;
  const res = await call('hold', { buyer, seller, amount: 50_000_001, key: randomUUID() });
  expect([res.status, res.body.error.code]).toEqual([422, 'insufficient_funds']);
});

it('rejects bad input before calling the API', async () => {
  expect((await call('settle', { escrow: '../accounts', outcome: 'release' })).status).toBe(400);
  expect((await call('settle', { escrow: randomUUID(), outcome: 'delete' })).status).toBe(400);
  expect((await call('state?buyer=x&seller=y')).status).toBe(400);
  expect((await call('accounts', {})).status).toBe(404);
});

it('hides configuration problems and outages', async () => {
  process.env.API_KEY = 'a-wrong-key-for-this-test';
  expect(await call('start', {})).toMatchObject({ status: 502, body: { error: { code: 'unavailable' } } });
  process.env.API_URL = 'http://127.0.0.1:1';
  expect((await call('start', {})).status).toBe(502);
});
