# Escrow Ledger

A small payments API that holds a buyer's money until a job is done, then releases it to the seller or refunds it.
Every movement of money is recorded in a double-entry ledger in PostgreSQL.

**Stack:** Node.js 22, TypeScript, Express 5, PostgreSQL 18, Vitest, Docker, GitHub Actions

This is a demo. Deposits are simulated and no real money moves.

## What it guarantees

| Risk | How it is handled |
| --- | --- |
| A client retries and pays twice | Every write needs an `Idempotency-Key`. The key is saved in the same database transaction as the work. |
| Two requests spend the same balance | The balance update takes a row lock, and a `CHECK` constraint rejects a negative balance. |
| Release and refund arrive together | `UPDATE ... WHERE status = 'held'` lets only one of them win. |
| Money appears or disappears | A trigger checks at commit that each transaction's entries add up to zero. |
| History is edited | Triggers block row updates and deletes on ledger tables. |
| Money moves but the event is lost | The event is written to an outbox table in the same transaction, then sent by a worker with retries. |

## Run it

```sh
docker compose up --build
```

The API listens on `http://localhost:3000`. The local API key is in `compose.yaml`.

```sh
curl -X POST http://localhost:3000/v1/accounts \
  -H "Authorization: Bearer local-dev-api-key-change-me" \
  -H "Idempotency-Key: demo-1" \
  -H "Content-Type: application/json" \
  -d '{"ownerRef":"buyer-1","currency":"NGN"}'
```

To work on the code, copy `.env.example` to `.env`, then run `docker compose up db -d`, `npm install` and `npm run dev`.

## Endpoints

Amounts are whole numbers in the smallest unit of the currency (kobo, cents). `POST` requests need an `Idempotency-Key`.

| Method and path | Purpose |
| --- | --- |
| `POST /v1/accounts` | Open an account: `ownerRef`, `currency` |
| `GET /v1/accounts/:id` | Account and balance |
| `GET /v1/accounts/:id/entries` | History, newest first: `limit`, `before` |
| `POST /v1/accounts/:id/deposits` | Simulated deposit: `amount` |
| `POST /v1/escrows` | Hold money: `buyerAccountId`, `sellerAccountId`, `amount` |
| `GET /v1/escrows/:id` | Escrow status |
| `POST /v1/escrows/:id/release` | Pay the seller |
| `POST /v1/escrows/:id/refund` | Return the money to the buyer |
| `GET /healthz`, `GET /readyz` | Process is up, database is reachable |

Errors look like `{"error":{"code":"insufficient_funds","message":"..."}}`.

## Webhooks

Set `WEBHOOK_URL` and `WEBHOOK_SECRET` to receive `escrow.held`, `escrow.released` and `escrow.refunded`.
Each request has the header `X-Signature: t=<unix time>,v1=<hex>`, where `v1` is the HMAC-SHA256 of `<t>.<raw body>`.

Delivery is at least once and order is not guaranteed, so receivers should ignore an event `id` they have already seen.
An event is tried up to 8 times with growing delays.

## Demo page

`web/` is a small page that lets anyone hold, release and refund pretend money, and try to break the rules above.
A Netlify function in `web/functions/demo.ts` keeps the API key on the server and allows only four actions, limited to 60 requests a minute per visitor.

```sh
docker compose up -d   # the API
npm run dev:web        # the page, on http://localhost:8888
```

## Tests

The tests use a real PostgreSQL database and delete everything in it, so point them at an empty one.

```sh
docker compose up db -d
docker compose exec db createdb -U escrow escrow_test
TEST_DATABASE_URL=postgres://escrow:escrow@localhost:5433/escrow_test npm test
```

## Deployment

Every push to `main` that passes the tests is deployed to one EC2 server in Stockholm.

- `infra/stack.yaml` is the CloudFormation template: server, fixed IP, firewall and IAM roles. `infra/budget.yaml` adds a budget alert.
- GitHub Actions builds the image, then signs in to AWS with OIDC. No AWS key is stored, and the role can only run one deploy command on one server.
- `deploy/compose.yaml` runs the API, PostgreSQL and Caddy, which handles HTTPS.
- If the new version is not healthy, the server goes back to the previous one.
- There is no SSH port. Access is through AWS Session Manager.

## Known limits

- The database runs on the same server and has no backups. Real money would need a managed database such as RDS.

- One API key has full access. There are no per-user permissions.
- All escrows in a currency update one shared holding account, so they queue on its row lock.
- Idempotency keys are never deleted. A real system would expire them.
- There are no withdrawals, fees or partial releases.
