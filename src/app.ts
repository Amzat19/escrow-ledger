import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { z } from 'zod';
import type { Db } from './db.js';
import { ApiError } from './errors.js';
import { idempotent } from './idempotency.js';
import * as ledger from './ledger.js';

const id = z.uuid();
const amount = z.number().int().positive().max(1_000_000_000_000);
const accountBody = z.strictObject({ ownerRef: z.string().min(1).max(200), currency: z.string().regex(/^[A-Z]{3}$/) });
const depositBody = z.strictObject({ amount });
const escrowBody = z.strictObject({ buyerAccountId: id, sellerAccountId: id, amount });
const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.coerce.number().int().positive().optional(),
});

const sha256 = (s: string) => createHash('sha256').update(s).digest();

function requireApiKey(apiKey: string): RequestHandler {
  const expected = sha256(`Bearer ${apiKey}`);
  return (req, _res, next) => {
    // Hashing gives equal lengths, which timingSafeEqual needs.
    if (!timingSafeEqual(sha256(req.get('authorization') ?? ''), expected)) {
      throw new ApiError(401, 'unauthorized', 'Missing or wrong API key');
    }
    next();
  };
}

function toApiError(err: any): ApiError | undefined {
  if (err instanceof ApiError) return err;
  if (err instanceof z.ZodError) {
    return new ApiError(400, 'invalid_request', err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  if (err?.constraint === 'accounts_no_overdraft') {
    return new ApiError(422, 'insufficient_funds', 'The account balance is too low');
  }
  // Errors raised by express.json(), such as malformed JSON or a body that is too large.
  if (err?.expose && err.status >= 400 && err.status < 500) return new ApiError(err.status, 'invalid_request', err.message);
  return undefined;
}

export function createApp(deps: { db: Db; apiKey: string; logger: Logger }) {
  const { db } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.use(pinoHttp({ logger: deps.logger, redact: ['req.headers.authorization'] }));

  app.get('/healthz', (_req, res) => void res.json({ status: 'ok' }));
  app.get('/readyz', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ready' });
  });

  const v1 = express.Router();
  v1.use(requireApiKey(deps.apiKey), express.json({ limit: '10kb' }));

  v1.post('/accounts', async (req, res) => {
    const body = accountBody.parse(req.body);
    await idempotent(db, req, res, 201, (tx) => ledger.createAccount(tx, body));
  });
  v1.get('/accounts/:id', async (req, res) => {
    res.json(await ledger.getAccount(db, id.parse(req.params.id)));
  });
  v1.get('/accounts/:id/entries', async (req, res) => {
    const page = pageQuery.parse(req.query);
    res.json(await ledger.listEntries(db, id.parse(req.params.id), page.limit, page.before));
  });
  v1.post('/accounts/:id/deposits', async (req, res) => {
    const accountId = id.parse(req.params.id);
    const body = depositBody.parse(req.body);
    await idempotent(db, req, res, 201, (tx) => ledger.deposit(tx, accountId, body.amount));
  });

  v1.post('/escrows', async (req, res) => {
    const body = escrowBody.parse(req.body);
    await idempotent(db, req, res, 201, (tx) => ledger.createEscrow(tx, body));
  });
  v1.get('/escrows/:id', async (req, res) => {
    res.json(await ledger.getEscrow(db, id.parse(req.params.id)));
  });
  v1.post('/escrows/:id/release', async (req, res) => {
    const escrowId = id.parse(req.params.id);
    await idempotent(db, req, res, 200, (tx) => ledger.settleEscrow(tx, escrowId, 'released'));
  });
  v1.post('/escrows/:id/refund', async (req, res) => {
    const escrowId = id.parse(req.params.id);
    await idempotent(db, req, res, 200, (tx) => ledger.settleEscrow(tx, escrowId, 'refunded'));
  });

  app.use('/v1', v1);
  app.use(() => {
    throw new ApiError(404, 'not_found', 'Route not found');
  });

  const onError: ErrorRequestHandler = (err, req, res, _next) => {
    const known = toApiError(err);
    if (!known) req.log.error({ err }, 'unhandled error');
    const e = known ?? new ApiError(500, 'internal_error', 'Something went wrong');
    res.status(e.status).json({ error: { code: e.code, message: e.message } });
  };
  app.use(onError);
  return app;
}
