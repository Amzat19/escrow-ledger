-- All money is stored as integer minor units (kobo, cents).
CREATE TABLE accounts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('user', 'escrow', 'external')),
  owner_ref  text,
  currency   char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  balance    bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- "external" stands for the outside world, so it goes negative as money comes in.
  CONSTRAINT accounts_no_overdraft CHECK (kind = 'external' OR balance >= 0),
  -- Keeps every balance exactly representable as a JavaScript number.
  CONSTRAINT accounts_safe_balance CHECK (balance BETWEEN -9007199254740991 AND 9007199254740991),
  CONSTRAINT accounts_owner CHECK ((kind = 'user') = (owner_ref IS NOT NULL))
);
CREATE UNIQUE INDEX accounts_user_key ON accounts (owner_ref, currency) WHERE kind = 'user';
CREATE UNIQUE INDEX accounts_system_key ON accounts (kind, currency) WHERE kind <> 'user';

CREATE TABLE escrows (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_account_id  uuid NOT NULL REFERENCES accounts (id),
  seller_account_id uuid NOT NULL REFERENCES accounts (id),
  amount            bigint NOT NULL CHECK (amount > 0),
  currency          char(3) NOT NULL,
  status            text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'refunded')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  settled_at        timestamptz,
  CHECK (buyer_account_id <> seller_account_id),
  CHECK ((status = 'held') = (settled_at IS NULL))
);

CREATE TABLE transactions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type       text NOT NULL CHECK (type IN ('deposit', 'escrow_hold', 'escrow_release', 'escrow_refund')),
  escrow_id  uuid REFERENCES escrows (id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE entries (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES transactions (id),
  account_id     uuid NOT NULL REFERENCES accounts (id),
  amount         bigint NOT NULL CHECK (amount <> 0),
  balance_after  bigint NOT NULL
);
CREATE INDEX entries_account_idx ON entries (account_id, id DESC);
CREATE INDEX entries_transaction_idx ON entries (transaction_id);

-- Checked at COMMIT: the entries of every transaction must add up to zero.
CREATE FUNCTION assert_transaction_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT sum(amount) FROM entries WHERE transaction_id = NEW.transaction_id) <> 0 THEN
    RAISE EXCEPTION 'transaction % is not balanced', NEW.transaction_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER entries_balanced AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_transaction_balanced();

-- History is append-only. Mistakes are corrected with a new transaction.
CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
CREATE TRIGGER entries_append_only BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER transactions_append_only BEFORE UPDATE OR DELETE ON transactions
  FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE idempotency_keys (
  key          text PRIMARY KEY,
  request_hash text NOT NULL,
  status_code  int,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type            text NOT NULL,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_due_idx ON outbox (next_attempt_at) WHERE status = 'pending';
