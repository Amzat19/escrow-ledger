import type { Db, Tx } from './db.js';
import { ApiError } from './errors.js';

type Queryable = Pick<Db | Tx, 'query'>;

export interface Account {
  id: string;
  ownerRef: string;
  currency: string;
  balance: number;
  createdAt: Date;
}

export interface Escrow {
  id: string;
  buyerAccountId: string;
  sellerAccountId: string;
  amount: number;
  currency: string;
  status: 'held' | 'released' | 'refunded';
  createdAt: Date;
  settledAt: Date | null;
}

const ACCOUNT = `id, owner_ref AS "ownerRef", currency, balance, created_at AS "createdAt"`;
const ESCROW = `id, buyer_account_id AS "buyerAccountId", seller_account_id AS "sellerAccountId",
  amount, currency, status, created_at AS "createdAt", settled_at AS "settledAt"`;

export async function createAccount(tx: Tx, input: { ownerRef: string; currency: string }): Promise<Account> {
  const { rows } = await tx.query<Account>(
    `INSERT INTO accounts (kind, owner_ref, currency) VALUES ('user', $1, $2)
     ON CONFLICT DO NOTHING RETURNING ${ACCOUNT}`,
    [input.ownerRef, input.currency],
  );
  if (!rows[0]) throw new ApiError(409, 'account_exists', 'This owner already has an account in this currency');
  return rows[0];
}

export async function getAccount(db: Queryable, id: string): Promise<Account> {
  const { rows } = await db.query<Account>(`SELECT ${ACCOUNT} FROM accounts WHERE id = $1 AND kind = 'user'`, [id]);
  if (!rows[0]) throw new ApiError(404, 'account_not_found', 'Account not found');
  return rows[0];
}

export async function listEntries(db: Queryable, accountId: string, limit: number, before?: number) {
  await getAccount(db, accountId);
  const { rows } = await db.query(
    `SELECT e.id, e.transaction_id AS "transactionId", t.type, t.escrow_id AS "escrowId", e.amount,
            e.balance_after AS "balanceAfter", t.created_at AS "createdAt"
     FROM entries e JOIN transactions t ON t.id = e.transaction_id
     WHERE e.account_id = $1 AND ($2::bigint IS NULL OR e.id < $2)
     ORDER BY e.id DESC LIMIT $3`,
    [accountId, before ?? null, limit + 1],
  );
  const items = rows.slice(0, limit);
  return { items, nextBefore: rows.length > limit ? (items.at(-1).id as number) : null };
}

async function systemAccountId(tx: Tx, kind: 'escrow' | 'external', currency: string): Promise<string> {
  await tx.query('INSERT INTO accounts (kind, currency) VALUES ($1, $2) ON CONFLICT DO NOTHING', [kind, currency]);
  const { rows } = await tx.query<{ id: string }>('SELECT id FROM accounts WHERE kind = $1 AND currency = $2', [kind, currency]);
  return rows[0]!.id;
}

/** The only function that moves money. Takes from one account and gives the same amount to another. */
async function transfer(
  tx: Tx,
  t: { type: string; from: string; to: string; amount: number; escrowId?: string },
): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    'INSERT INTO transactions (type, escrow_id) VALUES ($1, $2) RETURNING id',
    [t.type, t.escrowId ?? null],
  );
  const legs = [
    { account: t.from, amount: -t.amount },
    { account: t.to, amount: t.amount },
  ];
  // Every transfer locks accounts in the same order, so two transfers cannot deadlock each other.
  legs.sort((a, b) => (a.account < b.account ? -1 : 1));
  for (const leg of legs) {
    // The UPDATE takes the row lock. The accounts_no_overdraft constraint rejects a negative balance.
    const updated = await tx.query<{ balance: number }>(
      'UPDATE accounts SET balance = balance + $2 WHERE id = $1 RETURNING balance',
      [leg.account, leg.amount],
    );
    await tx.query(
      'INSERT INTO entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, $3, $4)',
      [rows[0]!.id, leg.account, leg.amount, updated.rows[0]!.balance],
    );
  }
}

// Written in the same database transaction as the money movement, so neither can exist without the other.
const emit = (tx: Tx, type: string, payload: unknown) =>
  tx.query('INSERT INTO outbox (type, payload) VALUES ($1, $2)', [type, JSON.stringify(payload)]);

export async function deposit(tx: Tx, accountId: string, amount: number): Promise<Account> {
  const account = await getAccount(tx, accountId);
  const external = await systemAccountId(tx, 'external', account.currency);
  await transfer(tx, { type: 'deposit', from: external, to: account.id, amount });
  return getAccount(tx, accountId);
}

export async function createEscrow(
  tx: Tx,
  input: { buyerAccountId: string; sellerAccountId: string; amount: number },
): Promise<Escrow> {
  if (input.buyerAccountId === input.sellerAccountId) {
    throw new ApiError(422, 'same_account', 'Buyer and seller must be different accounts');
  }
  const buyer = await getAccount(tx, input.buyerAccountId);
  const seller = await getAccount(tx, input.sellerAccountId);
  if (buyer.currency !== seller.currency) {
    throw new ApiError(422, 'currency_mismatch', 'Buyer and seller accounts must use the same currency');
  }
  const { rows } = await tx.query<Escrow>(
    `INSERT INTO escrows (buyer_account_id, seller_account_id, amount, currency)
     VALUES ($1, $2, $3, $4) RETURNING ${ESCROW}`,
    [buyer.id, seller.id, input.amount, buyer.currency],
  );
  const escrow = rows[0]!;
  const holding = await systemAccountId(tx, 'escrow', buyer.currency);
  await transfer(tx, { type: 'escrow_hold', from: buyer.id, to: holding, amount: escrow.amount, escrowId: escrow.id });
  await emit(tx, 'escrow.held', escrow);
  return escrow;
}

export async function getEscrow(db: Queryable, id: string): Promise<Escrow> {
  const { rows } = await db.query<Escrow>(`SELECT ${ESCROW} FROM escrows WHERE id = $1`, [id]);
  if (!rows[0]) throw new ApiError(404, 'escrow_not_found', 'Escrow not found');
  return rows[0];
}

export async function settleEscrow(tx: Tx, id: string, outcome: 'released' | 'refunded'): Promise<Escrow> {
  // The status condition makes this safe under concurrency: a second caller waits, then matches no row.
  const { rows } = await tx.query<Escrow>(
    `UPDATE escrows SET status = $2, settled_at = now() WHERE id = $1 AND status = 'held' RETURNING ${ESCROW}`,
    [id, outcome],
  );
  const escrow = rows[0];
  if (!escrow) {
    const current = await getEscrow(tx, id);
    throw new ApiError(409, 'escrow_already_settled', `Escrow is already ${current.status}`);
  }
  const holding = await systemAccountId(tx, 'escrow', escrow.currency);
  await transfer(tx, {
    type: outcome === 'released' ? 'escrow_release' : 'escrow_refund',
    from: holding,
    to: outcome === 'released' ? escrow.sellerAccountId : escrow.buyerAccountId,
    amount: escrow.amount,
    escrowId: escrow.id,
  });
  await emit(tx, `escrow.${outcome}`, escrow);
  return escrow;
}
