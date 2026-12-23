import { DatabaseSync } from 'node:sqlite';

// The one system account: money that has arrived from banks. It is the only
// account allowed to go negative, and its balance is always minus the total
// of all user balances (because every ledger entry has an opposite entry).
export const BANK_ACCOUNT_ID = 'acc_bank_settlement';

const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  -- Public handle people pay to (like a UPI id). Stored lowercase.
  handle               TEXT NOT NULL UNIQUE,
  pin_salt             TEXT NOT NULL,
  pin_hash             TEXT NOT NULL,
  failed_pin_attempts  INTEGER NOT NULL DEFAULT 0,
  locked_until         TEXT,
  created_at           TEXT NOT NULL
);

-- One row per signed-in device. Only a hash of the token is stored.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id       TEXT PRIMARY KEY,
  user_id  TEXT UNIQUE REFERENCES users(id),
  kind     TEXT NOT NULL CHECK (kind IN ('USER', 'SYSTEM')),
  -- Money is always an integer number of paise. Never floats.
  balance  INTEGER NOT NULL DEFAULT 0,
  -- Safety net: the database itself refuses a negative user balance.
  CHECK (kind = 'SYSTEM' OR balance >= 0)
);

-- "Please pay me" requests. No money moves until the payer pays.
CREATE TABLE IF NOT EXISTS payment_requests (
  id               TEXT PRIMARY KEY,
  requester_id     TEXT NOT NULL REFERENCES users(id),
  payer_id         TEXT NOT NULL REFERENCES users(id),
  amount           INTEGER NOT NULL CHECK (amount > 0),
  note             TEXT,
  status           TEXT NOT NULL CHECK (status IN ('PENDING', 'PAID', 'DECLINED', 'CANCELLED')),
  transaction_id   TEXT,
  idempotency_key  TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (requester_id, idempotency_key),
  CHECK (requester_id <> payer_id)
);

-- One row per money movement the client asked for. UNIQUE (user_id,
-- idempotency_key) is what makes "a request sent twice runs once".
CREATE TABLE IF NOT EXISTS transactions (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  idempotency_key  TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  type             TEXT NOT NULL CHECK (type IN ('TOPUP', 'TRANSFER', 'REFUND')),
  from_account     TEXT NOT NULL REFERENCES accounts(id),
  to_account       TEXT NOT NULL REFERENCES accounts(id),
  amount           INTEGER NOT NULL CHECK (amount > 0),
  status           TEXT NOT NULL CHECK (status IN ('COMPLETED', 'FAILED')),
  failure_code     TEXT,
  note             TEXT,
  request_id       TEXT REFERENCES payment_requests(id),
  refund_of        TEXT REFERENCES transactions(id),
  response_status  INTEGER NOT NULL,
  response_body    TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key),
  CHECK (from_account <> to_account),
  CHECK (type <> 'REFUND' OR refund_of IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_txn_daily     ON transactions(from_account, type, status, created_at);
CREATE INDEX IF NOT EXISTS idx_txn_refund_of ON transactions(refund_of);

-- Double-entry ledger: every completed transaction writes one debit (-) and
-- one credit (+) of the same size, so all entries always sum to zero.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id  TEXT NOT NULL REFERENCES transactions(id),
  account_id      TEXT NOT NULL REFERENCES accounts(id),
  amount          INTEGER NOT NULL CHECK (amount <> 0),
  balance_after   INTEGER NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_account ON ledger_entries(account_id, id);
CREATE INDEX IF NOT EXISTS idx_ledger_txn     ON ledger_entries(transaction_id);
CREATE INDEX IF NOT EXISTS idx_requests_payer ON payment_requests(payer_id, status);
CREATE INDEX IF NOT EXISTS idx_requests_req   ON payment_requests(requester_id, status);

-- The ledger is append-only: history can never be rewritten.
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;
`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;     -- readers never block the writer
    PRAGMA synchronous = FULL;     -- a committed payment survives a power cut
    PRAGMA busy_timeout = 10000;   -- wait for the write lock instead of failing
    PRAGMA foreign_keys = ON;
  `);
  return db;
}

export function migrate(db) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  const hasTables = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'users'").get();
  if (hasTables && version !== SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${version} is older than ${SCHEMA_VERSION}. ` +
      'Delete the database file (wallet.db*) to start fresh in development.');
  }
  db.exec(SCHEMA);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  db.prepare(
    `INSERT OR IGNORE INTO accounts (id, user_id, kind, balance) VALUES (?, NULL, 'SYSTEM', 0)`
  ).run(BANK_ACCOUNT_ID);
}
