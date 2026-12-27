import { randomUUID } from 'node:crypto';

// The browser never sees the API key. It can only reach the four actions below.
const START_BALANCE = 50_000_000; // 500,000 naira in kobo
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

class BadInput extends Error {}
class Upstream extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const uuid = (value: unknown): string => {
  if (typeof value !== 'string' || !UUID.test(value)) throw new BadInput('Invalid id');
  return value;
};

async function api(method: 'GET' | 'POST', path: string, body?: object, key: string = randomUUID()) {
  const res = await fetch(`${process.env.API_URL}/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env.API_KEY}`,
      ...(method === 'POST' && { 'idempotency-key': key, 'content-type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  const data: any = await res.json();
  if (!res.ok) throw new Upstream(res.status, data.error.code, data.error.message);
  return { status: res.status, data, replayed: res.headers.has('idempotent-replayed') };
}

async function start() {
  const open = async (role: string) =>
    (await api('POST', '/accounts', { ownerRef: `demo-${role}-${randomUUID()}`, currency: 'NGN' })).data.id as string;
  const [buyer, seller] = await Promise.all([open('buyer'), open('seller')]);
  await api('POST', `/accounts/${buyer}/deposits`, { amount: START_BALANCE });
  return { status: 201, buyer, seller };
}

async function state(query: URLSearchParams) {
  const load = async (role: string) => {
    const id = uuid(query.get(role));
    const [account, entries] = await Promise.all([api('GET', `/accounts/${id}`), api('GET', `/accounts/${id}/entries?limit=20`)]);
    return {
      balance: account.data.balance as number,
      entries: entries.data.items.map((e: any) => ({
        type: e.type, amount: e.amount, balanceAfter: e.balanceAfter,
        escrowId: e.escrowId, transactionId: e.transactionId, createdAt: e.createdAt,
      })),
    };
  };
  const [buyer, seller] = await Promise.all([load('buyer'), load('seller')]);
  return { status: 200, buyer, seller };
}

async function hold(body: any) {
  const input = { buyerAccountId: uuid(body.buyer), sellerAccountId: uuid(body.seller), amount: body.amount };
  const { status, data, replayed } = await api('POST', '/escrows', input, uuid(body.key));
  return { status, escrow: { id: data.id, amount: data.amount }, replayed };
}

async function settle(body: any) {
  if (body.outcome !== 'release' && body.outcome !== 'refund') throw new BadInput('Invalid outcome');
  const { status, data } = await api('POST', `/escrows/${uuid(body.escrow)}/${body.outcome}`);
  return { status, result: data.status, settledAt: data.settledAt };
}

const fail = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });

export default async function handler(req: Request): Promise<Response> {
  const { pathname, searchParams } = new URL(req.url);
  try {
    let result: { status: number };
    if (req.method === 'GET' && pathname === '/api/state') {
      result = await state(searchParams);
    } else if (req.method === 'POST' && pathname === '/api/start') {
      result = await start();
    } else if (req.method === 'POST' && (pathname === '/api/hold' || pathname === '/api/settle')) {
      const body = await req.json().catch(() => null);
      if (body === null || typeof body !== 'object') throw new BadInput('Send a JSON body');
      result = await (pathname === '/api/hold' ? hold(body) : settle(body));
    } else {
      return fail(404, 'not_found', 'Not found');
    }
    return Response.json(result, { status: result.status, headers: { 'cache-control': 'no-store' } });
  } catch (err) {
    if (err instanceof BadInput) return fail(400, 'invalid_request', err.message);
    // A 401 here means this site is misconfigured, which is not the visitor's problem to see.
    if (err instanceof Upstream && err.status < 500 && err.status !== 401) return fail(err.status, err.code, err.message);
    console.error('demo request failed', err instanceof Error ? err.message : err);
    return fail(502, 'unavailable', 'The payments API is not answering');
  }
}

export const config = {
  path: '/api/*',
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
